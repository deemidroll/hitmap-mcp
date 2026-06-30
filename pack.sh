#!/usr/bin/env bash
# Build the Hitmap MCP .mcpb bundle for one-click install in Claude Desktop.
# Bundles dependencies so end users need no Node toolchain / npm install.
set -euo pipefail
cd "$(dirname "$0")"

# mcpb + the MCP SDK need Node ≥18; prefer an nvm-installed v22 if the default node is older.
if [ "$(node -v 2>/dev/null | sed 's/v\([0-9]*\).*/\1/')" -lt 18 ] 2>/dev/null; then
  n22="$(ls -d "$HOME"/.nvm/versions/node/v22* 2>/dev/null | sort -V | tail -1)"
  [ -n "$n22" ] && PATH="$n22/bin:$PATH"
fi

# Reproducible deps from the committed lockfile, off the public registry (the SDK isn't mirrored).
NPM_CONFIG_REGISTRY=https://registry.npmjs.org/ npm ci --no-audit --no-fund
NPM_CONFIG_REGISTRY=https://registry.npmjs.org/ npx --yes @anthropic-ai/mcpb@latest validate manifest.json
NPM_CONFIG_REGISTRY=https://registry.npmjs.org/ npx --yes @anthropic-ai/mcpb@latest pack . hitmap.mcpb

echo "→ hitmap.mcpb ready. Host it (e.g. hitmap.io/hitmap.mcpb) or attach to a GitHub release."
