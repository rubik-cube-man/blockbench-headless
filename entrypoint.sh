#!/bin/sh
# Runs supergateway (Streamable HTTP) in front of the headless Blockbench MCP server (stdio).
# Settings: BB_HOST, BB_PORT, BB_ROOT, BB_EXTRA_ARGS, BB_SESSION_TIMEOUT_MS, BB_LOG_LEVEL.
set -eu

# /tmp may be an empty volume in the pod, so HOME has to be made at start.
mkdir -p "$HOME"

# supergateway runs this string through a shell, once per MCP session.
root_quoted=$(printf '%s' "$BB_ROOT" | sed "s/'/'\\\\''/g")
command="exec bun /opt/blockbench-mcp/headless/index.ts --root '$root_quoted' $BB_EXTRA_ARGS"

exec node /opt/supergateway/node_modules/supergateway/dist/index.js \
  --stdio "$command" \
  --outputTransport streamableHttp --stateful \
  --sessionTimeout "$BB_SESSION_TIMEOUT_MS" \
  --healthEndpoint /healthz \
  --logLevel "$BB_LOG_LEVEL" \
  --host "$BB_HOST" --port "$BB_PORT"
