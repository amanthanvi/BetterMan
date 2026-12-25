import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('heavy.py', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'heavy-'))
after(() => rmSync(root, { recursive: true, force: true }))
let n = 0
const fresh = (name) => join(root, `${name}-${n++}`)
function heavy(slots, args, env = {}) {
  const child = spawn('python3', [script, ...args], { env: { ...process.env, GITHUB_ACTIONS: '', BETTERMAN_HEAVY_ACTIVE: '', BETTERMAN_HEAVY_DIR: slots, BETTERMAN_HEAVY_GRACE_SECONDS: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  const job = { child, output: '' }
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { job.output += chunk })
  job.done = new Promise((resolve) => child.on('exit', (code, signal) => resolve(code ?? signal)))
  return job
}
const py = (code) => ['python3', '-c', code]
const until = async (check, what = 'condition') => { for (let i = 0; i < 400; i++) { if (await check()) return; await sleep(50) } throw new Error(`timed out: ${what}`) }
// A stopped orphan stays listed for a moment, until init collects it; `until` allows for that.
const gone = (pid) => { try { process.kill(pid, 0); return false } catch { return true } }
const written = (file) => existsSync(file) && readFileSync(file, 'utf8').endsWith('\n')
const pidIn = (file) => Number(readFileSync(file, 'utf8'))
const mark = (file) => `open(${JSON.stringify(file)}, "w").write(str(os.getpid()) + "\\n")`
// A grandchild in its own session that ignores SIGTERM and whose parent has already ended.
const orphan = (file) => `
import os, signal, sys, time
if os.fork() == 0:
    os.setsid()
    if os.fork(): time.sleep(1.5); os._exit(0)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    os.close(1); os.close(2)
    ${mark(file)}
    time.sleep(600)
`
// ps is what macOS uses; Linux reads /proc unless told otherwise.
const readers = process.platform === 'linux' ? { proc: {}, ps: { BETTERMAN_HEAVY_PS: '1' } } : { ps: {} }

// Mostly waiting on timers, so they run side by side.
describe('pnpm heavy', { concurrency: 8, timeout: 90_000 }, () => {
test('passes output, arguments and the exit code through', async () => {
  for (const args of [['--slots', '1', '--memory-gb', '2', '--', ...py('import sys; print(sys.argv[1:]); sys.exit(3)'), '--slots', '9'], ['--', ...py('import sys; print(sys.argv[1:]); sys.exit(3)'), '--slots', '9']]) {
    const job = heavy(fresh('slots'), args)
    assert.equal(await job.done, 3)
    assert.match(job.output, /\['--slots', '9'\]/)
  }
  assert.equal(await heavy(fresh('slots'), py('import os; os.kill(os.getpid(), 9)')).done, 137)
  assert.equal(await heavy(fresh('slots'), ['no-such-command-here']).done, 127)
  for (const bad of [[], ['--slots', '0', 'x'], ['--slots', '1.5', 'x'], ['--minutes', 'nan', 'x'], ['--memory-gb', 'inf', 'x'], ['--nope', 'x']]) assert.equal(await heavy(fresh('slots'), bad).done, 2, bad.join(' '))
})
test('never runs more commands at once than there are slots', async () => {
  const slots = fresh('slots'), log = fresh('log')
  const code = `import time\nf = open(${JSON.stringify(log)}, "a", buffering=1)\nf.write("+\\n"); time.sleep(0.4); f.write("-\\n")`
  // Different time zones must not matter: agents and terminals rarely share an environment.
  const jobs = [0, 1, 2, 3, 4, 5].map((i) => heavy(slots, ['--slots', '2', ...py(code)], { TZ: i % 2 ? 'Asia/Tokyo' : 'UTC' }))
  assert.deepEqual(await Promise.all(jobs.map((job) => job.done)), [0, 0, 0, 0, 0, 0])
  let running = 0, most = 0
  for (const line of readFileSync(log, 'utf8').trim().split('\n')) { running += line === '+' ? 1 : -1; most = Math.max(most, running) }
  assert.equal(running, 0)
  assert.equal(most, 2)
  assert.ok(jobs.some((job) => /waiting: 2 of 2 slots busy/.test(job.output)))
})
test('a suspended or killed waiter does not block the others', async () => {
  const slots = fresh('slots'), file = fresh('pid')
  const first = heavy(slots, ['--slots', '1', ...py(`import os, time; ${mark(file)}; time.sleep(2)`)])
  await until(() => written(file), 'first command')
  const stuck = heavy(slots, ['--slots', '1', ...py('pass')]), killed = heavy(slots, ['--slots', '1', ...py('pass')])
  await until(() => /waiting/.test(stuck.output) && /waiting/.test(killed.output), 'waiters')
  stuck.child.kill('SIGSTOP')
  killed.child.kill('SIGKILL')
  assert.equal(await heavy(slots, ['--slots', '1', ...py('pass')]).done, 0)
  assert.equal(await first.done, 0)
  stuck.child.kill('SIGCONT')
  assert.equal(await stuck.done, 0)
})
test('a command whose owner was killed keeps its slot until it ends', async () => {
  const slots = fresh('slots'), file = fresh('pid')
  const first = heavy(slots, ['--slots', '1', ...py(`import os, time; ${mark(file)}; time.sleep(3)`)])
  await until(() => written(file), 'first command')
  first.child.kill('SIGKILL')
  await first.done
  assert.equal(gone(pidIn(file)), false)
  assert.equal(await heavy(slots, ['--slots', '1', ...py('pass')]).done, 0)
  assert.equal(gone(pidIn(file)), true, 'the next command started beside the first')
})
for (const [name, env] of Object.entries(readers)) {
  test(`${name}: over the memory cap it stops everything the command started`, async () => {
    const file = fresh('pid')
    const job = heavy(fresh('slots'), ['--memory-gb', '0.3', ...py(`${orphan(file)}\nkeep = []\nwhile True: keep.append(b"x" * 40_000_000); time.sleep(0.15)`)], env)
    assert.equal(await job.done, 137)
    assert.match(job.output, /over the 0\.3 GB cap/)
    await until(() => gone(pidIn(file)), 'the process to end')
  })
  test(`${name}: the time limit stops an orphan that ignores SIGTERM`, async () => {
    const file = fresh('pid')
    const job = heavy(fresh('slots'), ['--minutes', '0.06', ...py(`${orphan(file)}\ntime.sleep(600)`)], env)
    assert.equal(await job.done, 124)
    await until(() => gone(pidIn(file)), 'the process to end')
  })
  test(`${name}: processes left behind by a finished command are stopped before the slot frees`, async () => {
    const file = fresh('pid')
    const job = heavy(fresh('slots'), py(`${orphan(file)}\ntime.sleep(3); sys.exit(5)`), env)
    assert.equal(await job.done, 5)
    assert.match(job.output, /left processes running/)
    await until(() => gone(pidIn(file)), 'the process to end')
  })
}
test('the time limit does not count waiting', async () => {
  const slots = fresh('slots'), file = fresh('pid')
  const first = heavy(slots, ['--slots', '1', ...py(`import os, time; ${mark(file)}; time.sleep(5)`)])
  await until(() => written(file), 'first command')
  const second = heavy(slots, ['--slots', '1', '--minutes', '0.05', ...py('print("ran")')])
  assert.equal(await second.done, 0, second.output)
  assert.match(second.output, /waiting[^]*ran/)
  assert.equal(await first.done, 0)
})
// The parent ends at once, long before the first look at the process list.
const quickOrphan = (file) => `import os, subprocess, time\nsubprocess.run(["sh", "-c", "setsid sleep 60 & echo $! > ${file}"])\n`
if (process.platform === 'linux') {
  test('an orphan nobody saw start is stopped with a finished command', async () => {
    const slots = fresh('slots'), file = fresh('pid')
    assert.equal(await heavy(slots, ['--slots', '1', ...py(quickOrphan(file))]).done, 0)
    await until(() => gone(pidIn(file)), 'the process to end')
    assert.equal(await heavy(slots, ['--slots', '1', ...py('pass')]).done, 0)
  })
  test('an orphan nobody saw start is stopped by the time limit', async () => {
    const file = fresh('pid')
    assert.equal(await heavy(fresh('slots'), ['--minutes', '0.03', ...py(`${quickOrphan(file)}time.sleep(600)`)]).done, 124)
    await until(() => gone(pidIn(file)), 'the process to end')
  })
  test('orphans that end are collected while the command runs on', async () => {
    const file = fresh('zombies')
    const code = `import os, subprocess, time
for _ in range(5): subprocess.run(["sh", "-c", "sleep 0.2 &"])
time.sleep(3)
states = [open(f"/proc/{p}/stat").read().rsplit(")", 1)[1].split()[:2] for p in os.listdir("/proc") if p.isdigit() and os.path.exists(f"/proc/{p}/stat")]
open(${JSON.stringify(file)}, "w").write(str(sum(s[0] == "Z" and int(s[1]) == os.getppid() for s in states)) + "\\n")`
    assert.equal(await heavy(fresh('slots'), py(code)).done, 0)
    assert.equal(readFileSync(file, 'utf8'), '0\n')
  })
  test('children it had before the command are left alone', async () => {
    const file = fresh('pid')
    const line = `sleep 60 & echo $! > ${file}; exec python3 ${script} python3 -c pass`
    assert.equal(await heavy(fresh('slots'), []).done, 2) // Warm the interpreter; the next one is not run through heavy().
    const child = spawn('sh', ['-c', line], { env: { ...process.env, GITHUB_ACTIONS: '', BETTERMAN_HEAVY_ACTIVE: '', BETTERMAN_HEAVY_DIR: fresh('slots') }, stdio: 'ignore' })
    assert.equal(await new Promise((resolve) => child.on('exit', resolve)), 0)
    const pid = pidIn(file)
    assert.equal(gone(pid), false)
    process.kill(pid)
  })
  test('a process whose name is not valid text does not end the watch', async () => {
    const file = fresh('pid')
    const code = `import ctypes, os, time\nctypes.CDLL(None).prctl(15, b"abcdefghijklm\\xc3", 0, 0, 0)\n${mark(file)}\ntime.sleep(600)`
    assert.equal(await heavy(fresh('slots'), ['--minutes', '0.04', ...py(code)]).done, 124)
    await until(() => gone(pidIn(file)), 'the process to end')
  })
  test('without orphan adoption, as on macOS, a missed orphan still does not hold the slot', async () => {
    const slots = fresh('slots'), file = fresh('pid')
    const env = { BETTERMAN_HEAVY_PS: '1' }
    assert.equal(await heavy(slots, ['--slots', '1', ...py(quickOrphan(file))], env).done, 0)
    const next = heavy(slots, ['--slots', '1', ...py('pass')], env)
    assert.equal(await next.done, 0)
    assert.doesNotMatch(next.output, /waiting/)
    if (!gone(pidIn(file))) process.kill(pidIn(file))
  })
}
test('nohup keeps working', async () => {
  const file = fresh('pid')
  const child = spawn('nohup', ['python3', script, ...py(`import os, time; ${mark(file)}; time.sleep(2)`)], { env: { ...process.env, GITHUB_ACTIONS: '', BETTERMAN_HEAVY_ACTIVE: '', BETTERMAN_HEAVY_DIR: fresh('slots') }, stdio: 'ignore' })
  await until(() => written(file), 'command')
  child.kill('SIGHUP')
  assert.equal(await new Promise((resolve) => child.on('exit', resolve)), 0)
})
test('interrupting it stops the command', async () => {
  const file = fresh('pid')
  const job = heavy(fresh('slots'), py(`import os, time; ${mark(file)}; time.sleep(600)`))
  await until(() => written(file), 'command')
  job.child.kill('SIGTERM')
  assert.equal(await job.done, 143)
  await until(() => gone(pidIn(file)), 'the process to end')
})
test('when ps keeps failing it stops the command instead of running it unwatched', async () => {
  const file = fresh('pid')
  // A PATH without ps; the command itself needs an absolute path.
  const python = await new Promise((resolve) => { let out = ''; const c = spawn('python3', ['-c', 'import sys; print(sys.executable)']); c.stdout.on('data', (d) => { out += d }); c.on('close', () => resolve(out.trim())) })
  const child = spawn(python, [script, python, '-c', `import os, time; ${mark(file)}; time.sleep(600)`], { env: { PATH: root, HOME: root, BETTERMAN_HEAVY_PS: '1', BETTERMAN_HEAVY_DIR: fresh('slots'), BETTERMAN_HEAVY_GRACE_SECONDS: '1' }, stdio: 'ignore' })
  assert.equal(await new Promise((resolve) => child.on('exit', resolve)), 137)
  await until(() => gone(pidIn(file)), 'the process to end')
})
test('in GitHub Actions and inside another pnpm heavy it runs the command directly', async () => {
  const slots = fresh('slots')
  assert.equal(await heavy(slots, py('raise SystemExit(4)'), { GITHUB_ACTIONS: 'true' }).done, 4)
  assert.equal(existsSync(slots), false)
  const nested = heavy(slots, ['--slots', '1', 'python3', script, '--slots', '1', ...py('print("inner")')])
  assert.equal(await nested.done, 0)
  assert.match(nested.output, /inner/)
})
})
