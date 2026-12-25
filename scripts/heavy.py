"""Run one heavy local command at a time per slot, with a memory cap and a time limit.

  pnpm heavy pnpm perf:check
  pnpm heavy --slots 1 --memory-gb 4 --minutes 10 pnpm -C nextjs build

Agents often work in several worktrees on one machine. Their builds and test suites pushed load
averages past 100, and one unbounded test harness took a 64 GB machine down.

Slots are kernel file locks (flock) in ~/.cache/betterman/heavy, shared by all worktrees of this
user. The command inherits its lock, so a slot frees itself when the command is gone, however it or
this script ended. Nothing has to be cleaned up and no process ID is trusted to hold a place.
Waiting uses almost no CPU, and the time limit starts when the command does. The longer a command
has waited, the more often it looks for a slot, so older ones usually go first; order is not
guaranteed.

The command stays in this script's process group, so Ctrl-C or killing the group stops both. If only
this script is killed with SIGKILL, the command runs on without the two limits, and keeps its slot
while the process started here lives.

Every second the script adds up the resident memory of the command and everything it has started.
Over a limit, or when the command ends and leaves something running, it stops exactly those
processes: each is recorded with its start time, which must still match before a signal is sent.
On Linux orphans are handed to this script, so none escape. macOS has no such call: a process whose
parent ends within a second of starting it can be missed there, and then runs on without the limits.

Ctrl-Z suspends the command and this script together. It keeps its slot, because it keeps its memory.

Exit code: the command's own (128 + n for signal n), 124 for the time limit, 137 for the memory cap.
In GitHub Actions, and inside another `pnpm heavy`, the command runs directly.
"""

import argparse
import ctypes
import fcntl
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

GB = 1024**3
GRACE_SECONDS = max(0.5, float(os.environ.get("BETTERMAN_HEAVY_GRACE_SECONDS") or 5))
# Tests set BETTERMAN_HEAVY_PS to run the macOS code on Linux.
LINUX = sys.platform == "linux" and not os.environ.get("BETTERMAN_HEAVY_PS")
PR_SET_CHILD_SUBREAPER = 36
# Fixed zone and language: lstart is compared as text.
PS_ENV = {**os.environ, "TZ": "UTC", "LC_ALL": "C"}


def log(message):
    print(f"[heavy] {message}", file=sys.stderr, flush=True)


def memory_default():
    total = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / GB
    return min(8, max(2, total // 4))


def positive(kind):
    def parse(text):
        value = kind(text)
        if not value > 0 or value == float("inf"):
            raise argparse.ArgumentTypeError("must be a positive number")
        return value

    return parse


def parse(argv):
    env = os.environ.get
    parser = argparse.ArgumentParser(prog="pnpm heavy", description="Queue and cap one heavy local command.")
    # One command per 8 cores: 2 on a 16-core machine.
    slots = env("BETTERMAN_HEAVY_SLOTS") or str(max(1, (os.cpu_count() or 1) // 8))
    memory = env("BETTERMAN_HEAVY_MEMORY_GB") or str(memory_default())
    parser.add_argument("--slots", type=positive(int), default=slots)
    parser.add_argument("--memory-gb", type=positive(float), default=memory)
    parser.add_argument("--minutes", type=positive(float), default=env("BETTERMAN_HEAVY_MINUTES") or "30")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    # `pnpm heavy -- command` passes the "--" through.
    args = parser.parse_args(argv[1:] if argv[:1] == ["--"] else argv)
    if args.command[:1] == ["--"]:
        args.command = args.command[1:]
    if not args.command:
        parser.error("no command given")
    return args


def take_slot(slots, folder):
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    started = time.monotonic()
    told = False
    while True:
        for number in range(slots):
            slot = os.open(folder / f"slot-{number}.lock", os.O_RDWR | os.O_CREAT, 0o600)
            try:
                fcntl.flock(slot, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return slot
            except BlockingIOError:
                os.close(slot)
        if not told:
            log(f"waiting: {slots} of {slots} slots busy")
            told = True
        time.sleep(max(0.2, 2 - (time.monotonic() - started) / 60))


def snapshot_proc(command=None):
    """Linux: start times in clock ticks since boot, which never drift as ps's dates can."""
    rows = {}
    page = os.sysconf("SC_PAGE_SIZE")
    for entry in os.listdir("/proc"):
        if entry.isdigit():
            try:
                # Names are cut at 15 bytes, which can split a character.
                stat = Path("/proc", entry, "stat").read_text(errors="replace")
            except OSError:
                continue  # It ended meanwhile.
            # The name in parentheses may hold spaces; fields count from the state after it.
            fields = stat[stat.rindex(")") + 2 :].split()
            if fields[0] != "Z":
                rows[int(entry)] = (int(fields[1]), fields[19], int(fields[21]) * page)
            elif int(fields[1]) == os.getpid() and int(entry) != command:
                # An adopted orphan that ended. Popen collects the command itself.
                try:
                    os.waitpid(int(entry), os.WNOHANG)
                except ChildProcessError:
                    pass  # Already collected.
    return rows


def snapshot(command):
    """Every process as {pid: (parent, start time, resident bytes)}, or None when that fails."""
    if LINUX:
        return snapshot_proc(command)
    try:
        listing = subprocess.run(
            ["ps", "-axo", "pid=,ppid=,rss=,stat=,lstart="],
            env=PS_ENV,
            capture_output=True,
            text=True,
            errors="replace",
            timeout=20,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    rows = {}
    for line in listing.stdout.splitlines():
        pid, parent, rss, state, start = line.split(None, 4)
        if not state.startswith("Z"):  # A zombie has already ended.
            rows[int(pid)] = (int(parent), start.strip(), int(rss) * 1024)
    return rows if listing.returncode == 0 and rows else None


class Tree:
    """The command and everything it was seen to start, also after a parent in between ended."""

    def __init__(self, root, before):
        self.root = root
        self.before = before  # Children this process already had, when a shell replaced itself with it.
        self.seen = {}

    def update(self):
        """Current members as {pid: resident bytes}, or None when ps fails."""
        rows = snapshot(self.root)
        if rows is None:
            return None
        members = {pid for pid, start in self.seen.items() if pid in rows and rows[pid][1] == start}
        children = {pid for pid, (parent, start, _) in rows.items() if parent == os.getpid()}
        children = {pid for pid in children if self.before.get(pid) != rows[pid][1]}
        # On Linux every other child is an orphan of the command. Elsewhere ps itself is one too.
        members |= children if LINUX else children & {self.root}
        size = -1
        while size != len(members):
            size = len(members)
            members.update(pid for pid, (parent, _, _) in rows.items() if parent in members)
        members.discard(os.getpid())
        self.seen = {pid: rows[pid][1] for pid in members}
        return {pid: rows[pid][2] for pid in members}

    def stop(self, child):
        """SIGTERM, a grace period, then SIGKILL, each only to processes that are still the same."""
        for number, seconds in ((signal.SIGTERM, GRACE_SECONDS), (signal.SIGKILL, GRACE_SECONDS)):
            deadline = time.monotonic() + seconds
            first = True
            while time.monotonic() < deadline:
                members = self.update()
                if members == {}:
                    return
                if first or number == signal.SIGKILL:
                    # Popen never signals a process it has already reaped, so this is safe without ps.
                    child.send_signal(number)
                    for pid in members or ():
                        if pid != self.root:
                            try:
                                os.kill(pid, number)
                            except (ProcessLookupError, PermissionError):
                                pass  # It ended just now, or runs as another user.
                    first = False
                child.poll()
                time.sleep(0.1)
        log("some processes would not stop")


def supervise(args, slot):
    before = {}
    if LINUX:
        ctypes.CDLL(None, use_errno=True).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
        before = {pid: start for pid, (parent, start, _) in snapshot_proc().items() if parent == os.getpid()}
    try:
        child = subprocess.Popen(
            args.command,
            pass_fds=(slot,),
            env={**os.environ, "BETTERMAN_HEAVY_ACTIVE": "1"},
            preexec_fn=lambda: os.nice(10),
        )
    except OSError as error:
        log(f"cannot run {args.command[0]}: {error.strerror}")
        return 127
    tree = Tree(child.pid, before)
    try:
        return watch(args, child, tree)
    finally:
        # Also after an unexpected error: never leave the command running without its limits.
        tree.stop(child)
        # Frees the slot even if a process that was missed still holds a copy of the lock.
        fcntl.flock(slot, fcntl.LOCK_UN)
        os.close(slot)


def watch(args, child, tree):
    received = []
    for name in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        if signal.getsignal(name) != signal.SIG_IGN:  # nohup asks for SIGHUP to stay ignored.
            signal.signal(name, lambda number, _frame: received.append(number))
    deadline = time.monotonic() + args.minutes * 60
    peak = blind = 0
    outcome = None
    while child.poll() is None:
        members = tree.update()
        blind = 0 if members is not None else blind + 1
        used = sum((members or {}).values())
        peak = max(peak, used)
        if received:
            outcome = 128 + received[0], f"received signal {received[0]}"
        elif used > args.memory_gb * GB:
            outcome = 137, f"memory reached {used / GB:.1f} GB, over the {args.memory_gb:g} GB cap"
        elif time.monotonic() > deadline:
            outcome = 124, f"ran for {args.minutes:g} minutes"
        elif blind == 5:
            outcome = 137, "cannot read memory use (ps failed 5 times in a row)"
        if outcome:
            break
        try:
            child.wait(timeout=min(1, max(0.01, deadline - time.monotonic())))
        except subprocess.TimeoutExpired:
            pass  # Still running: look at it again.
    if outcome:
        log(f"{outcome[1]}; stopping the command and everything it started")
    elif tree.update():
        log("the command ended but left processes running; stopping them")
    tree.stop(child)
    child.poll()
    code = child.returncode if child.returncode is not None else 1
    code = outcome[0] if outcome else code if code >= 0 else 128 - code
    log(f"exit {code}, peak memory {peak / GB:.1f} GB")
    return code


def main():
    args = parse(sys.argv[1:])
    if os.environ.get("GITHUB_ACTIONS") or os.environ.get("BETTERMAN_HEAVY_ACTIVE"):
        try:
            os.execvp(args.command[0], args.command)
        except OSError as error:
            log(f"cannot run {args.command[0]}: {error.strerror}")
            return 127
    folder = os.environ.get("BETTERMAN_HEAVY_DIR") or Path.home() / ".cache" / "betterman" / "heavy"
    return supervise(args, take_slot(args.slots, Path(folder)))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
