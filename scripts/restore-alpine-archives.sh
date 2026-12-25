#!/usr/bin/env bash
# Restore the newest retained set of pinned Alpine packages into <directory>.
# Needs GH_TOKEN with actions: read. alpine-archives.yml uploads the set; only runs of
# this repository's main branch count. The importer and retain_alpine_archives.py check
# every file against the pinned SHA256s, so nothing here is trusted.
set -euo pipefail

destination="${1:?usage: restore-alpine-archives.sh <directory>}"
mkdir -p "$destination"

newest_run() {
  gh api "repos/${GITHUB_REPOSITORY}/actions/artifacts?name=alpine-archives&per_page=100" --jq '
    [.artifacts[]
      | select(.expired | not)
      | select(.workflow_run.head_branch == "main")
      | select(.workflow_run.head_repository_id == .workflow_run.repository_id)]
    | sort_by(.created_at) | last | .workflow_run.id // empty'
}

restore() {
  local run_id partial
  run_id="$(newest_run)" || return 1
  if [[ -z "$run_id" ]]; then
    echo "::warning::No retained Alpine archives found; every package must come from a mirror."
    return 0
  fi
  # gh refuses to overwrite files, so every attempt unpacks into a new directory.
  partial="$(mktemp -d "${destination%/}.XXXXXX")" || return 1
  if ! gh run download "$run_id" --repo "$GITHUB_REPOSITORY" --name alpine-archives --dir "$partial"; then
    rm -rf "$partial"
    return 1
  fi
  find "$partial" -name '*.apk' -exec mv -t "$destination" {} + || return 1
  rm -rf "$partial"
  echo "Restored $(find "$destination" -name '*.apk' | wc -l) Alpine archives from run ${run_id}."
}

for attempt in 1 2 3; do
  if restore; then exit 0; fi
  echo "Restoring the retained Alpine archives failed (attempt ${attempt} of 3)." >&2
  if ((attempt < 3)); then sleep $((attempt * 15)); fi
done
exit 1
