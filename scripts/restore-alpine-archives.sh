#!/usr/bin/env bash
# Restore the newest retained set of pinned Alpine packages into <directory>.
# Needs GH_TOKEN with actions: read. alpine-archives.yml uploads the set; only runs of
# this repository's main branch count. The importer and retain_alpine_archives.py check
# every file against the pinned SHA256s, so nothing here is trusted.
set -euo pipefail

destination="${1:?usage: restore-alpine-archives.sh <directory>}"
mkdir -p "$destination"

run_id="$(gh api "repos/${GITHUB_REPOSITORY}/actions/artifacts?name=alpine-archives&per_page=100" --jq '
  [.artifacts[]
    | select(.expired | not)
    | select(.workflow_run.head_branch == "main")
    | select(.workflow_run.head_repository_id == .workflow_run.repository_id)]
  | sort_by(.created_at) | last | .workflow_run.id // empty')"

if [[ -z "$run_id" ]]; then
  echo "::warning::No retained Alpine archives found; every package must come from a mirror."
  exit 0
fi

gh run download "$run_id" --repo "$GITHUB_REPOSITORY" --name alpine-archives --dir "$destination"
echo "Restored $(find "$destination" -name '*.apk' | wc -l) Alpine archives from run ${run_id}."
