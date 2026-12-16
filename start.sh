#!/usr/bin/env bash
# Launch the assistant: checks LM Studio (if it is the active provider), builds, and starts the app.
set -euo pipefail
cd "$(dirname "$0")"

# --- 1. LM Studio check (only when the active provider is LM Studio) ------
# Startup must never block: no interactive prompt, no exit. If LM Studio is
# down we warn once and continue — per-request errors surface in chat if the
# user actually tries to use a dead local model. Remote providers skip this
# check entirely. Provider resolution mirrors electron/main/providers.ts
# (resolveLlmConfig): explicit `llm.provider` in config.json, else inferred
# from `llm.baseUrl`.
CFG=$(node -p 'const c=require("./config.json")||{};const l=c.llm||{};[l.provider||"",l.baseUrl||""].join("\n")' 2>/dev/null || printf '\n')
PROVIDER=$(printf '%s\n' "$CFG" | sed -n 1p)
# Mirror config.ts DEFAULTS: a missing/empty baseUrl means the LM Studio default.
BASE_URL=$(printf '%s\n' "$CFG" | sed -n 2p)
[ -n "$BASE_URL" ] || BASE_URL="http://localhost:1234/v1"
CHECK_LMSTUDIO=0
if [ "$PROVIDER" = "lmstudio" ]; then
  CHECK_LMSTUDIO=1
elif [ -z "$PROVIDER" ] && printf '%s' "$BASE_URL" | tr '[:upper:]' '[:lower:]' | grep -qE 'localhost:1234|127\.0\.0\.1:1234'; then
  CHECK_LMSTUDIO=1
fi
if [ "$CHECK_LMSTUDIO" -eq 1 ]; then
  LLM_BASE_URL="$BASE_URL"
  if ! curl -s --max-time 3 "$LLM_BASE_URL/models" >/dev/null 2>&1; then
    echo "⚠  LM Studio is not reachable at $LLM_BASE_URL"
    echo "   Start LM Studio, load a model, and start the Local Server to use it."
    echo "   Continuing anyway — local-model requests will fail until it is up."
  else
    echo "✓  LM Studio reachable at $LLM_BASE_URL"
  fi
fi

# --- 2. Build ------------------------------------------------------------
echo "→  Building (tsc + renderer assets)..."
npm run build

# --- 3. Launch ------------------------------------------------------------
# ELECTRON_RUN_AS_NODE must be unset, or Electron silently runs as plain Node.
# If the Chromium sandbox fails in this environment, retry with --no-sandbox.
if ! env -u ELECTRON_RUN_AS_NODE npx electron .; then
  echo "→  Launch failed — retrying with --no-sandbox..."
  env -u ELECTRON_RUN_AS_NODE npx electron . --no-sandbox
fi
