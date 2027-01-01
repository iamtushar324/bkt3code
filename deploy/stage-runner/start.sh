#!/usr/bin/env bash
# T3-CUSTOM(stage): Starts the hub's test runner: stage's build on its own empty state.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SERVER_BUNDLE="$REPO_DIR/apps/server/dist/bin.mjs"
BASE_DIR="/home/ubuntu/.t3/stage-runner"

if [[ ! -f "$SERVER_BUNDLE" ]]; then
  echo "ERROR: T3 server bundle is missing: $SERVER_BUNDLE" >&2
  exit 1
fi

export NODE_ENV="production"
export PATH="/home/ubuntu/.nvm/versions/node/v24.16.0/bin:/home/ubuntu/.local/bin:/home/ubuntu/.opencode/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
# /tmp is a small RAM disk with a quota; see deploy/stage/start.sh.
export TMPDIR="$BASE_DIR/tmp"
mkdir -p "$TMPDIR"

exec node "$SERVER_BUNDLE" serve \
  --mode web \
  --host "10.31.39.131" \
  --port "18088" \
  --base-dir "$BASE_DIR" \
  --no-browser \
  "$BASE_DIR"
