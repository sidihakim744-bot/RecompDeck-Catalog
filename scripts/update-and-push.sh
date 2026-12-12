#!/usr/bin/env bash
# Refresh the catalog locally (resolve + build + validate), commit the
# generated data when it changed, rebase onto origin/main and push.
#
#   npm run update-push        (or: bash scripts/update-and-push.sh)
#
# Guards:
# - Refuses to start when data/projects.json, data/catalog.json,
#   data/releases/ or data/test-source.json already carry uncommitted
#   changes: commit or stash them first, so this script never sweeps up
#   unrelated work-in-progress.
# - data/test-source.json is NEVER staged by this script.
# - The hourly update-catalog workflow can land commits in between:
#   fetch + pull --rebase before pushing keeps the race explicit (a
#   conflict stops the script for a human to resolve, nothing is forced).

set -euo pipefail

cd "$(dirname "$0")/.."

guarded_paths=(
  data/projects.json
  data/catalog.json
  data/releases
  data/test-source.json
)

dirty="$(git status --porcelain -- "${guarded_paths[@]}")"
if [[ -n "$dirty" ]]; then
  {
    echo "error: uncommitted changes under data/projects.json, data/catalog.json, data/releases/ or data/test-source.json."
    echo "Commit or stash them first, then re-run: npm run update-push"
    printf '%s\n' "$dirty"
  } >&2
  exit 1
fi

npm run update

git add data/catalog.json data/releases data/projects.json
if git diff --cached --quiet; then
  echo "Catalog already up to date."
  exit 0
fi

git commit -m "Catalog: refresh releases and rebuild catalog.json"

git fetch origin
git pull --rebase origin main
git push origin main
