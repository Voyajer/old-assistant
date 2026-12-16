import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { app } from 'electron';
import { AppConfig } from './config';

/**
 * Speech: local-first STT (whisper.cpp) + TTS (piper), with OpenAI as a
 * secondary option.
 *
 *  - STT: the renderer records audio (MediaRecorder → audio/webm) and sends it
 *    to main as base64. Main writes it to a temp file, (best-effort) converts
 *    it to 16 kHz mono WAV, runs the whisper.cpp binary, and returns the
 *    transcription text.
 *  - TTS: main runs the piper binary (text on stdin → WAV on a temp file) or
 *    calls the OpenAI TTS endpoint, and returns the audio as a data URL.
 *
 * All public functions return structured results ({ ok, ... , error }) and
 * never throw to the IPC caller — a missing binary/model surfaces as a clear,
 * actionable error message (see the "not found" strings below).
 */

// --- Result types -------------------------------------------------------------

export interface SpeechStatus {
  stt: { provider: string; ready: boolean; detail: string };
  tts: { provider: string; ready: boolean; detail: string };
}

export interface TranscribeResult {
  ok: boolean;
  text?: string;
  error?: string;
}

export interface SynthesizeResult {
  ok: boolean;
  /** Audio as a data URL (e.g. "data:audio/wav;base64,..."). */
  audio?: string;
  error?: string;
}

// --- Defaults / paths ---------------------------------------------------------

/** Directory under the app's userData where speech models live. */
export function speechModelsDir(): string {
  return path.join(app.getPath('userData'), 'speech-models');
}

/** Default whisper.cpp ggml model path. */
export function defaultWhisperModel(): string {
  return path.join(speechModelsDir(), 'ggml-base.en.bin');
}

/** Default piper voice model path. */
export function defaultPiperModel(): string {
  return path.join(speechModelsDir(), 'en_US-lessac-medium.onnx');
}

/** Fallback binary names probed on PATH when no explicit path is configured. */
const WHISPER_BIN_NAMES = ['whisper-cli', 'whisper-cpp', 'main'];
const PIPER_BIN_NAMES = ['piper'];

/** OpenAI TTS model used by the 'openai' TTS provider. */
const OPENAI_TTS_MODEL = 'tts-1';
/** The voice names OpenAI tts-1 accepts (for the Settings default-voice selector). */
export const OPENAI_TTS_VOICES = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'] as const;
/** OpenAI STT model used by the 'openai' STT provider. */
const OPENAI_STT_MODEL = 'whisper-1';

/** Timeouts (ms). */
const WHISPER_TIMEOUT_MS = 120_000;
const PIPER_TIMEOUT_MS = 60_000;
const FFMPEG_TIMEOUT_MS = 60_000;
const OPENAI_TIMEOUT_MS = 60_000;

// --- Small helpers ------------------------------------------------------------

/** True if the file exists and is executable (POSIX). */
function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Find the first of `names` that exists and is executable on PATH. */
function findOnPath(names: string[]): string | null {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate) && isExecutable(candidate)) return candidate;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

/**
 * Resolve a binary: an explicit configured path (absolute or relative-with-slash
 * is checked for existence; a bare name is probed on PATH) with fallback names.
 * Returns the resolved absolute path or null (with a human-readable detail).
 */
function resolveBinary(
  configured: string | undefined,
  fallbackNames: string[]
): { bin: string | null; detail: string } {
  const names: string[] = [];
  const c = (configured ?? '').trim();
  if (c) {
    if (c.includes('/') || c.includes('\\')) {
      // Treated as a path (absolute or relative).
      const abs = path.isAbsolute(c) ? c : path.join(process.cwd(), c);
      if (fs.existsSync(abs) && isExecutable(abs)) return { bin: abs, detail: abs };
      return { bin: null, detail: `configured path not found: ${abs}` };
    }
    names.push(c);
  }
  names.push(...fallbackNames);
  const found = findOnPath(names);
  if (found) return { bin: found, detail: found };
  return { bin: null, detail: `none of [${names.join(', ')}] found on PATH` };
}

/** Run a command, capturing stdout/stderr. Rejects on non-zero exit or timeout. */
function runCmd(
  cmd: string,
  args: string[],
  timeoutMs: number,
  stdinData?: string
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e: any) {
      reject(new Error(`failed to spawn ${cmd}: ${e?.message ?? e}`));
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(new Error(`${cmd} not found`));
      } else {
        reject(new Error(`${cmd} failed to start: ${err.message}`));
      }
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`${cmd} exited with code ${code}: ${stderr.trim() || stdout.trim() || 'no output'}`));
      }
    });

    // If the child dies before we finish writing, stdin emits 'error'
    // (EPIPE). With no 'error' listener that would be thrown as an uncaught
    // exception and crash the app — the promise is already settled by then,
    // so a no-op handler is the correct response.
    child.stdin.on('error', () => {
      /* ignore: the child is gone; 'close'/'error' already settled the promise */
    });
    if (stdinData != null) {
      child.stdin.write(stdinData);
    }
    child.stdin.end();
  });
}

/** Best-effort conversion of an audio file to 16 kHz mono WAV via ffmpeg. */
async function convertToWav16k(inputPath: string): Promise<string | null> {
  const outPath = inputPath.replace(/\.[^.]+$/, '') + '.16k.wav';
  try {
    await runCmd(
      'ffmpeg',
      ['-y', '-i', inputPath, '-ar', '16000', '-ac', '1', '-f', 'wav', outPath],
      FFMPEG_TIMEOUT_MS
    );
    if (fs.existsSync(outPath)) return outPath;
  } catch {
    /* ffmpeg unavailable or failed — fall back to the original file */
  }
  return null;
}

/** Read a file as a base64 data URL with the given MIME type. */
function fileToDataUrl(filePath: string, mime: string): string {
  const buf = fs.readFileSync(filePath);
  return `data:${mime};base64,${buf.toString('base64')}`;
}

/** Create a fresh temp dir for one speech operation. */
function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Best-effort recursive delete of a temp dir. */
function rmrf(p: string): void {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

// --- STT ----------------------------------------------------------------------

/**
 * Transcribe an audio file (already written to disk by the caller) using the
 * configured STT provider. Returns the transcription text or a clear error.
 */
export async function transcribeAudio(cfg: AppConfig, audioPath: string): Promise<TranscribeResult> {
  const stt = cfg.speech?.stt;
  const provider = stt?.provider ?? 'off';

  if (provider === 'off') {
    return { ok: false, error: 'STT is disabled — enable it in Settings (speech.stt.provider).' };
  }

  if (provider === 'openai') {
    return transcribeOpenAI(cfg, audioPath);
  }

  // provider === 'local' (whisper.cpp)
  const binRes = resolveBinary(stt?.whisperBin, WHISPER_BIN_NAMES);
  if (!binRes.bin) {
    return {
      ok: false,
      error: `whisper.cpp not found — set speech.stt.whisperBin or run scripts/setup-speech.sh (${binRes.detail}).`,
    };
  }
  const model = (stt?.whisperModel ?? '').trim() || defaultWhisperModel();
  if (!fs.existsSync(model)) {
    return {
      ok: false,
      error: `whisper.cpp model not found at ${model} — run scripts/setup-speech.sh or set speech.stt.whisperModel.`,
    };
  }

  const workDir = makeTempDir('assistant-stt-');
  try {
    // whisper.cpp wants 16 kHz mono WAV. Best-effort convert; if ffmpeg is
    // unavailable, pass the original (whisper.cpp built with ffmpeg support
    // will convert it itself).
    const wavPath = (await convertToWav16k(audioPath)) ?? audioPath;
    // whisper.cpp's -of is an output PREFIX: with -otxt it writes <prefix>.txt.
    const outPrefix = path.join(workDir, 'out');
    const outFile = outPrefix + '.txt';

    const args = ['-m', model, '-f', wavPath, '-of', outPrefix, '-otxt', '--no-prints'];
    const lang = (stt?.language ?? '').trim();
    if (lang) args.push('-l', lang);

    let stdout = '';
    let runError: string | null = null;
    try {
      const res = await runCmd(binRes.bin, args, WHISPER_TIMEOUT_MS);
      stdout = res.stdout;
    } catch (e: any) {
      // A non-zero exit is common when the audio is empty/unintelligible;
      // remember the error but still try to read any partial output.
      runError = String(e?.message ?? e);
      if (/not found/.test(runError)) {
        return { ok: false, error: `whisper.cpp not found — set speech.stt.whisperBin or run scripts/setup-speech.sh.` };
      }
    }

    let text = '';
    if (fs.existsSync(outFile)) {
      text = fs.readFileSync(outFile, 'utf8');
    }
    // Fallback: some builds print the transcription to stdout.
    if (!text.trim() && stdout.trim()) {
      text = parseWhisperStdout(stdout);
    }
    text = text.trim();
    if (!text) {
      return {
        ok: false,
        error: runError
          ? `whisper.cpp failed: ${runError}`
          : 'No speech detected (empty transcription).',
      };
    }
    return { ok: true, text };
  } finally {
    rmrf(workDir);
  }
}

/**
 * Parse a whisper.cpp stdout dump for the final transcription. With
 * `--no-prints` stdout is normally empty (the text goes to the output file),
 * but some builds/flags print segments; this extracts the spoken lines.
 */
function parseWhisperStdout(stdout: string): string {
  const lines = stdout.split(/\r?\n/);
  const spoken: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    // Skip progress/timestamp lines like "[00:00:00.000 --> 00:00:02.000]".
    if (/^\[.*-->.*\]$/.test(line)) continue;
    if (/^(whisper_|system info|model |main |load|decode|render)/i.test(line)) continue;
    spoken.push(line);
  }
  return spoken.join(' ').replace(/\s+/g, ' ').trim();
}

/** OpenAI STT: POST the audio to /v1/audio/transcriptions. */
async function transcribeOpenAI(cfg: AppConfig, audioPath: string): Promise<TranscribeResult> {
  const key = (cfg.speech?.openaiApiKey ?? '').trim();
  if (!key) {
    return { ok: false, error: 'OpenAI STT needs an API key — set speech.openaiApiKey in Settings.' };
  }
  const buf = fs.readFileSync(audioPath);
  const ext = path.extname(audioPath).replace('.', '') || 'webm';
  const mime = ext === 'wav' ? 'audio/wav' : ext === 'mp3' ? 'audio/mpeg' : 'audio/webm';

  const form = new FormData();
  form.append('model', OPENAI_STT_MODEL);
  form.append('file', new Blob([buf], { type: mime }), `recording.${ext}`);
  const lang = (cfg.speech?.stt?.language ?? '').trim();
  if (lang) form.append('language', lang);

  try {
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { ok: false, error: `OpenAI STT failed (${res.status}): ${body.slice(0, 300)}` };
    }
    const json = (await res.json()) as { text?: string };
    const text = (json.text ?? '').trim();
    if (!text) return { ok: false, error: 'No speech detected (empty transcription).' };
    return { ok: true, text };
  } catch (e: any) {
    return { ok: false, error: `OpenAI STT request failed: ${e?.message ?? e}` };
  }
}

// --- TTS ----------------------------------------------------------------------

/**
 * The voices available for the configured TTS provider — piper's installed
 * .onnx models (by file name) or OpenAI's fixed voice list. Used by the
 * Settings "Default TTS voice" selector and the character editor's per-agent
 * voice field.
 */
export function listAvailableVoices(cfg: AppConfig): string[] {
  const provider = cfg.speech?.tts?.provider ?? 'off';
  if (provider === 'local') {
    try {
      return fs
        .readdirSync(speechModelsDir())
        .filter((f) => f.endsWith('.onnx'))
        .map((f) => f.slice(0, -'.onnx'.length))
        .sort();
    } catch {
      return [];
    }
  }
  return [...OPENAI_TTS_VOICES];
}

/**
 * Resolve a piper voice reference to a model file: an absolute/existing path
 * wins; otherwise treat it as a .onnx file name in the speech-models dir.
 */
function resolvePiperVoicePath(voice: string): string {
  const v = voice.trim();
  if (v && fs.existsSync(v)) return v;
  const base = v ? path.basename(v) : '';
  const candidate = base.endsWith('.onnx') ? base : `${base}.onnx`;
  return path.join(speechModelsDir(), candidate);
}

/**
 * Synthesize text to speech using the configured TTS provider. Returns the
 * audio as a data URL or a clear error. `voiceOverride` (per-agent / per-
 * character voice) takes priority over the global default — see resolveVoice.
 */
export async function synthesizeSpeech(
  cfg: AppConfig,
  text: string,
  voiceOverride?: string
): Promise<SynthesizeResult> {
  const tts = cfg.speech?.tts;
  const provider = tts?.provider ?? 'off';
  const clean = (text ?? '').trim();
  if (!clean) {
    return { ok: false, error: 'Nothing to speak (empty text).' };
  }

  if (provider === 'off') {
    return { ok: false, error: 'TTS is disabled — enable it in Settings (speech.tts.provider).' };
  }

  // Fix 4: voice resolution chain — per-agent/character override → global
  // default (speech.tts.defaultVoice) → OpenAI-specific voice → provider fallback.
  const voice =
    (voiceOverride ?? '').trim() ||
    (tts?.defaultVoice ?? '').trim() ||
    (tts?.voice ?? '').trim();

  if (provider === 'openai') {
    return synthesizeOpenAI(cfg, clean, voice);
  }

  // provider === 'local' (piper)
  const binRes = resolveBinary(tts?.piperBin, PIPER_BIN_NAMES);
  if (!binRes.bin) {
    return {
      ok: false,
      error: `piper not found — set speech.tts.piperBin or run scripts/setup-speech.sh (${binRes.detail}).`,
    };
  }
  // A piper voice override (a .onnx file name or path) replaces the configured
  // model; otherwise fall back to the configured/default model as before.
  const model = voice ? resolvePiperVoicePath(voice) : (tts?.piperModel ?? '').trim() || defaultPiperModel();
  if (!fs.existsSync(model)) {
    return {
      ok: false,
      error: `piper voice model not found at ${model} — run scripts/setup-speech.sh or set speech.tts.piperModel.`,
    };
  }

  const workDir = makeTempDir('assistant-tts-');
  const outWav = path.join(workDir, 'out.wav');
  try {
    await runCmd(
      binRes.bin,
      ['-m', model, '-f', outWav],
      PIPER_TIMEOUT_MS,
      clean
    );
    if (!fs.existsSync(outWav) || fs.statSync(outWav).size === 0) {
      return { ok: false, error: 'piper produced no audio.' };
    }
    return { ok: true, audio: fileToDataUrl(outWav, 'audio/wav') };
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    if (/not found/.test(msg)) {
      return { ok: false, error: 'piper not found — set speech.tts.piperBin or run scripts/setup-speech.sh.' };
    }
    return { ok: false, error: `piper failed: ${msg}` };
  } finally {
    rmrf(workDir);
  }
}

/** OpenAI TTS: POST to /v1/audio/speech, return the audio as a data URL. */
async function synthesizeOpenAI(cfg: AppConfig, text: string, voice?: string): Promise<SynthesizeResult> {
  const key = (cfg.speech?.openaiApiKey ?? '').trim();
  if (!key) {
    return { ok: false, error: 'OpenAI TTS needs an API key — set speech.openaiApiKey in Settings.' };
  }
  const tts = cfg.speech?.tts;
  const body: Record<string, unknown> = {
    model: OPENAI_TTS_MODEL,
    voice: (voice ?? '').trim() || 'alloy',
    input: text,
  };
  const rate = tts?.rate;
  if (typeof rate === 'number' && rate > 0) body.speed = rate;

  try {
    const res = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      return { ok: false, error: `OpenAI TTS failed (${res.status}): ${errBody.slice(0, 300)}` };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) return { ok: false, error: 'OpenAI TTS returned no audio.' };
    // Default response format is mp3.
    return { ok: true, audio: `data:audio/mpeg;base64,${buf.toString('base64')}` };
  } catch (e: any) {
    return { ok: false, error: `OpenAI TTS request failed: ${e?.message ?? e}` };
  }
}

// --- Status -------------------------------------------------------------------

/**
 * Report whether each speech provider is ready (binary + model present, or an
 * API key for OpenAI). Used by the Settings overlay's status line.
 */
export function getSpeechStatus(cfg: AppConfig): SpeechStatus {
  const stt = cfg.speech?.stt;
  const tts = cfg.speech?.tts;
  const sttProvider = stt?.provider ?? 'off';
  const ttsProvider = tts?.provider ?? 'off';

  let sttReady = false;
  let sttDetail = 'disabled';
  if (sttProvider === 'local') {
    const bin = resolveBinary(stt?.whisperBin, WHISPER_BIN_NAMES);
    const model = (stt?.whisperModel ?? '').trim() || defaultWhisperModel();
    if (!bin.bin) {
      sttDetail = `binary not found (${bin.detail})`;
    } else if (!fs.existsSync(model)) {
      sttDetail = `model not found: ${model}`;
    } else {
      sttReady = true;
      sttDetail = `${bin.bin} + ${model}`;
    }
  } else if (sttProvider === 'openai') {
    if ((cfg.speech?.openaiApiKey ?? '').trim()) {
      sttReady = true;
      sttDetail = 'OpenAI whisper-1 (API key set)';
    } else {
      sttDetail = 'missing speech.openaiApiKey';
    }
  }

  let ttsReady = false;
  let ttsDetail = 'disabled';
  if (ttsProvider === 'local') {
    const bin = resolveBinary(tts?.piperBin, PIPER_BIN_NAMES);
    const model = (tts?.piperModel ?? '').trim() || defaultPiperModel();
    if (!bin.bin) {
      ttsDetail = `binary not found (${bin.detail})`;
    } else if (!fs.existsSync(model)) {
      ttsDetail = `model not found: ${model}`;
    } else {
      ttsReady = true;
      ttsDetail = `${bin.bin} + ${model}`;
    }
  } else if (ttsProvider === 'openai') {
    if ((cfg.speech?.openaiApiKey ?? '').trim()) {
      ttsReady = true;
      ttsDetail = `OpenAI ${OPENAI_TTS_MODEL} (API key set)`;
    } else {
      ttsDetail = 'missing speech.openaiApiKey';
    }
  }

  return {
    stt: { provider: sttProvider, ready: sttReady, detail: sttDetail },
    tts: { provider: ttsProvider, ready: ttsReady, detail: ttsDetail },
  };
}
