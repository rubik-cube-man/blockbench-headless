#!/bin/bash
# Smoke test: starts the image locked down (arbitrary UID, read-only root, no network) and runs
# test/smoke.mjs inside it, so anything that needs a download or a GPU at runtime fails.
# Usage: test/smoke.sh <image>      ENGINE=podman uses podman instead of docker.
set -euo pipefail
image=${1:?usage: test/smoke.sh <image>}
read -ra engine <<< "${ENGINE:-docker}"
name=blockbench-headless-smoke-$$

"${engine[@]}" run -d --name "$name" --user 12345:0 --network none \
  --read-only --tmpfs /tmp:rw,mode=1777 --tmpfs /models:rw,mode=1777 \
  --cap-drop ALL --security-opt no-new-privileges -e BB_LOG_LEVEL=info "$image" > /dev/null

finish() {
  status=$?
  if [ "$status" -ne 0 ]; then "${engine[@]}" logs "$name" 2>&1 | cut -c1-500 | tail -40; fi
  "${engine[@]}" rm -f "$name" > /dev/null
  exit "$status"
}
trap finish EXIT

"${engine[@]}" exec -i "$name" node --input-type=module - < "$(dirname "$0")/smoke.mjs"
