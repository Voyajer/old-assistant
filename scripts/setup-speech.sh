#!/usr/bin/env bash
#
# setup-speech.sh — Phase 8 (item 12): install local speech tooling for the
# Assistant app, fully self-contained (no external manual work).
#
# Installs (idempotently):
#   1. whisper.cpp  (STT)  — prebuilt binary on PATH, or cloned + built,
#      plus the ggml-base.en model.
#   2. piper-tts    (TTS)  — the piper binary (PATH / pipx / pip),
#      plus the en_US-lessac-medium voice model.
#
# Everything lands in:  $SPEECH_DIR
#   (default: ~/.config/assistant/speech-models — the app passes its
#    Storage.speechModelsDir via the SPEECH_DIR environment variable)
#
# Usage:
#   bash scripts/setup-speech.sh                # install (idempotent)
#   bash scripts/setup-speech.sh --verify       # check readiness only; exit 0 ready / 1 not
#   bash scripts/setup-speech.sh --yes          # install, skip any prompts
#
# Machine-readable result (parsed by the app's setup-runner):
#   === SETUP-RESULT ===
#   status: pass|fail
#   summary: <one line>
#   whisper_bin: <absolute path or empty>
#   piper_bin: <absolute path or empty>
#   details:
#   - <line>
#   === END-SETUP-RESULT ===
# Exit codes: 0 = pass, 1 = fail, 2 = usage error.

set -uo pipefail

VERIFY=0
ASSUME_YES=0
for arg in "$@"; do
  case "$arg" in
    --verify) VERIFY=1 ;;
    --install) : ;; # accepted for symmetry with setup-wayland.sh (default is install)
    --yes|-y) ASSUME_YES=1 ;;
    -h|--help)
      sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "Unknown option: $arg (see --help)" >&2; exit 2 ;;
  esac
done

# --- Configuration -------------------------------------------------------------

# Where the app keeps its speech models. The Electron app passes its
# Storage.speechModelsDir via SPEECH_DIR; the default matches the unpackaged
# app's userData dir (~/.config/assistant) on Linux.
SPEECH_DIR="${SPEECH_DIR:-$HOME/.config/assistant/speech-models}"

# whisper.cpp
WHISPER_REPO="https://github.com/ggml-org/whisper.cpp.git"
WHISPER_BUILD_DIR="${SPEECH_DIR}/whisper.cpp"
WHISPER_MODEL_URL="https://huggingface.co/ggml-org/whisper.cpp/resolve/main/ggml-base.en.bin"
WHISPER_MODEL="${SPEECH_DIR}/ggml-base.en.bin"

# piper
PIPER_VOICE="en_US-lessac-medium"
PIPER_VOICE_URL="https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx"
PIPER_VOICE_JSON_URL="https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx.json"
PIPER_MODEL="${SPEECH_DIR}/${PIPER_VOICE}.onnx"
PIPER_MODEL_JSON="${SPEECH_DIR}/${PIPER_VOICE}.onnx.json"

# User bin dir (where pip --user / symlinks land so the app finds the binaries).
USER_BIN="${HOME}/.local/bin"

log()  { printf '[speech-setup] %s\n' "$*"; }
warn() { printf '[speech-setup] WARN: %s\n' "$*" >&2; }
have() { command -v "$1" >/dev/null 2>&1; }

DETAILS=()
note() { DETAILS+=("$1"); }

emit_result() {
  local status="$1" summary="$2" whisper_bin="$3" piper_bin="$4"
  echo ""
  echo "=== SETUP-RESULT ==="
  echo "status: $status"
  echo "summary: $summary"
  echo "whisper_bin: ${whisper_bin}"
  echo "piper_bin: ${piper_bin}"
  echo "details:"
  local d
  for d in "${DETAILS[@]}"; do
    echo "- $d"
  done
  echo "=== END-SETUP-RESULT ==="
}

# Download a URL to a path (skip if the file already exists and is non-empty).
fetch() {
  local url="$1" dest="$2"
  if [[ -s "$dest" ]]; then
    log "exists, skipping: $dest"
    return 0
  fi
  log "downloading: $url"
  if have curl; then
    curl -fL --retry 3 -o "${dest}.part" "$url" && mv "${dest}.part" "$dest"
  elif have wget; then
    wget -O "${dest}.part" "$url" && mv "${dest}.part" "$dest"
  else
    return 1
  fi
}

# --- 0. Prep -------------------------------------------------------------------
mkdir -p "$SPEECH_DIR"
log "speech models dir: $SPEECH_DIR"

# --- 1. whisper.cpp (STT) -------------------------------------------------------

# Resolve the whisper binary: PATH first, then a previous build.
resolve_whisper_bin() {
  if have whisper-cli; then
    command -v whisper-cli
    return 0
  fi
  if [[ -x "${WHISPER_BUILD_DIR}/build/bin/whisper-cli" ]]; then
    echo "${WHISPER_BUILD_DIR}/build/bin/whisper-cli"
    return 0
  fi
  return 1
}

install_whisper() {
  local bin
  if bin="$(resolve_whisper_bin)"; then
    log "whisper-cli: $bin"
  else
    have git    || { note "FAIL git is required to build whisper.cpp"; return 1; }
    have cmake  || { note "FAIL cmake is required to build whisper.cpp"; return 1; }
    have make   || { note "FAIL make is required to build whisper.cpp"; return 1; }
    have g++    || { note "FAIL g++ is required to build whisper.cpp"; return 1; }

    if [[ -d "${WHISPER_BUILD_DIR}/.git" ]]; then
      log "updating whisper.cpp source"
      git -C "$WHISPER_BUILD_DIR" pull --ff-only || warn "git pull failed — using existing source"
    else
      log "cloning whisper.cpp"
      git clone --depth 1 "$WHISPER_REPO" "$WHISPER_BUILD_DIR" || { note "FAIL could not clone whisper.cpp"; return 1; }
    fi

    log "building whisper.cpp (this can take a few minutes)"
    cmake -S "$WHISPER_BUILD_DIR" -B "${WHISPER_BUILD_DIR}/build" \
      -DCMAKE_BUILD_TYPE=Release \
      -DWHISPER_CCACHE=OFF >/dev/null 2>&1 \
      || { note "FAIL cmake configure failed for whisper.cpp"; return 1; }
    cmake --build "${WHISPER_BUILD_DIR}/build" --config Release -j"$(nproc)" >/dev/null 2>&1 \
      || { note "FAIL whisper.cpp build failed"; return 1; }

    [[ -x "${WHISPER_BUILD_DIR}/build/bin/whisper-cli" ]] \
      || { note "FAIL whisper.cpp build did not produce build/bin/whisper-cli"; return 1; }
    bin="${WHISPER_BUILD_DIR}/build/bin/whisper-cli"
    log "built whisper-cli: $bin"
  fi

  # Make the binary discoverable on PATH (the app probes for 'whisper-cli').
  if [[ "$bin" != "$(command -v whisper-cli 2>/dev/null || true)" ]]; then
    mkdir -p "$USER_BIN"
    if ln -sf "$bin" "${USER_BIN}/whisper-cli" 2>/dev/null; then
      note "PASS linked whisper-cli into ${USER_BIN} (on PATH)"
    else
      warn "could not link whisper-cli into ${USER_BIN} — set speech.stt.whisperBin to $bin"
    fi
  fi

  # Model: ggml-base.en (~142 MB).
  if fetch "$WHISPER_MODEL_URL" "$WHISPER_MODEL"; then
    note "PASS whisper model present: $WHISPER_MODEL"
  else
    note "FAIL could not download the whisper model (ggml-base.en.bin)"
    return 1
  fi
  WHISPER_BIN="$bin"
  return 0
}

# --- 2. piper (TTS) -------------------------------------------------------------

install_piper() {
  if have piper; then
    log "piper already on PATH: $(command -v piper)"
  elif have pipx; then
    log "installing piper-tts via pipx"
    pipx install piper-tts || pipx install piper-tts --force || { note "FAIL pipx install piper-tts failed"; return 1; }
  elif have pip3; then
    log "installing piper-tts via pip3 --user"
    pip3 install --user piper-tts || { note "FAIL pip3 install piper-tts failed"; return 1; }
  elif have python3; then
    log "installing piper-tts via python3 -m pip --user"
    python3 -m pip install --user piper-tts || { note "FAIL pip install piper-tts failed"; return 1; }
  else
    note "FAIL python3/pip is required to install piper"
    return 1
  fi

  # Refresh PATH with the user bin dir so a just-installed piper is found.
  export PATH="${USER_BIN}:${PATH}"
  if ! have piper; then
    note "FAIL piper binary not found after install (expected in ${USER_BIN})"
    return 1
  fi

  # Voice model: en_US-lessac-medium (~60 MB) + its config JSON.
  if fetch "$PIPER_VOICE_URL" "$PIPER_MODEL" && fetch "$PIPER_VOICE_JSON_URL" "$PIPER_MODEL_JSON"; then
    note "PASS piper voice model present: $PIPER_MODEL"
  else
    note "FAIL could not download the piper voice model (en_US-lessac-medium)"
    return 1
  fi
  PIPER_BIN="$(command -v piper)"
  return 0
}

# --- VERIFY mode ----------------------------------------------------------------
if [ "$VERIFY" -eq 1 ]; then
  fails=0
  WHISPER_BIN="$(resolve_whisper_bin || true)"
  if [[ -n "$WHISPER_BIN" && -x "$WHISPER_BIN" ]]; then
    note "PASS whisper binary: $WHISPER_BIN"
  else
    note "FAIL whisper binary not found (whisper-cli on PATH or in $WHISPER_BUILD_DIR/build/bin)"
    fails=$((fails+1))
  fi
  if [[ -s "$WHISPER_MODEL" ]]; then
    note "PASS whisper model: $WHISPER_MODEL"
  else
    note "FAIL whisper model missing: $WHISPER_MODEL"
    fails=$((fails+1))
  fi

  PIPER_BIN=""
  if have piper; then
    PIPER_BIN="$(command -v piper)"
    note "PASS piper binary: $PIPER_BIN"
  else
    note "FAIL piper binary not found on PATH"
    fails=$((fails+1))
  fi
  if [[ -s "$PIPER_MODEL" && -s "$PIPER_MODEL_JSON" ]]; then
    note "PASS piper voice model: $PIPER_MODEL"
  else
    note "FAIL piper voice model missing: $PIPER_MODEL"
    fails=$((fails+1))
  fi

  if [ "$fails" -gt 0 ]; then
    emit_result fail "Speech setup NOT ready ($fails missing piece(s))." "$WHISPER_BIN" "$PIPER_BIN"
    exit 1
  fi
  emit_result pass "Speech setup ready (STT whisper + TTS piper)." "$WHISPER_BIN" "$PIPER_BIN"
  exit 0
fi

# --- INSTALL mode ----------------------------------------------------------------
log "=== whisper.cpp (STT) ==="
WHISPER_BIN=""
install_whisper || true

log "=== piper (TTS) ==="
PIPER_BIN=""
install_piper || true

# --- summary ---------------------------------------------------------------------
fails=0
for d in "${DETAILS[@]}"; do
  case "$d" in FAIL*) fails=$((fails+1)) ;; esac
done

if [ "$fails" -gt 0 ]; then
  emit_result fail "Speech setup finished with $fails failing step(s)." "$WHISPER_BIN" "$PIPER_BIN"
  exit 1
fi

echo
log "Done. Speech tooling installed into: $SPEECH_DIR"
echo
echo "  STT:  ${WHISPER_BIN}"
echo "        model: $WHISPER_MODEL"
echo "  TTS:  ${PIPER_BIN}"
echo "        model: $PIPER_MODEL"
echo
echo "In the app (Settings → Speech), set the STT and TTS providers to 'local'."

emit_result pass "Speech setup complete (STT whisper + TTS piper installed)." "$WHISPER_BIN" "$PIPER_BIN"
exit 0
