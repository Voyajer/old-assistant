// Phase 8: setup runner.
//
// Runs a setup script (scripts/setup-wayland.sh or scripts/setup-speech.sh)
// via child_process, captures its output, and parses the machine-readable
// result block the scripts emit:
//
//   === SETUP-RESULT ===
//   status: pass|fail|needs-sudo
//   summary: <one line>
//   [whisper_bin: <path>]   (speech only)
//   [piper_bin: <path>]     (speech only)
//   details:
//   - <line>
//   === END-SETUP-RESULT ===
//
// The runner is used by:
//  - the `setup` agent tool (tools/setup.ts) — the AI offers to run setup and
//    actually runs it (gated by the PermissionGate);
//  - the first-run wizard (renderer) — the "Run setup" buttons per feature.
//
// It is a thin, side-effect-free wrapper around the scripts: all the real
// work (package installs, udev rule, model downloads) lives in the scripts,
// which are idempotent and safe to re-run.

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { Storage } from './storage';

/** The setup targets the runner knows about. */
export type SetupTarget = 'wayland' | 'speech';
/** The mode to run the script in. */
export type SetupMode = 'install' | 'verify';

/** The parsed, structured result of a setup run. */
export interface SetupRunResult {
  /** The target that was run. */
  target: SetupTarget;
  /** The mode that was run. */
  mode: SetupMode;
  /** The absolute path of the script that was run (for "run in terminal"). */
  script: string;
  /** True when the script reported status 'pass'. */
  ok: boolean;
  /** The script's reported status. */
  status: 'pass' | 'fail' | 'needs-sudo' | 'unknown';
  /** One-line human summary (from the script's `summary:` line). */
  summary: string;
  /** Per-check detail lines (from the script's `details:` block). */
  details: string[];
  /** Resolved whisper binary path (speech target only; '' when not found). */
  whisperBin?: string;
  /** Resolved piper binary path (speech target only; '' when not found). */
  piperBin?: string;
  /** The full captured output (stdout + stderr), capped to the last N chars. */
  output: string;
  /** The process exit code (null when it timed out / failed to spawn). */
  exitCode: number | null;
  /** True when the run exceeded its timeout and was killed. */
  timedOut: boolean;
  /** Wall-clock duration in ms. */
  durationMs: number;
}

/** How much of the raw output to keep in the result (the tail is most useful). */
const MAX_OUTPUT_CHARS = 20000;
/** Default timeout for an install run (whisper.cpp can build for minutes). */
const INSTALL_TIMEOUT_MS = 20 * 60 * 1000;
/** Default timeout for a verify run (read-only, should be fast). */
const VERIFY_TIMEOUT_MS = 60 * 1000;

/** Absolute path to a setup script (the compiled module is at <root>/dist/main/). */
function scriptPath(target: SetupTarget): string {
  const root = path.join(__dirname, '..', '..');
  return path.join(root, 'scripts', `setup-${target}.sh`);
}

/**
 * Run a setup script and return its structured result.
 *
 * @param target  'wayland' (mouse/uinput + screenshot) or 'speech' (STT + TTS).
 * @param mode    'install' (apply fixes) or 'verify' (read-only readiness check).
 * @param onOutput  optional callback receiving output chunks as they arrive
 *                  (the wizard streams them into a live log).
 * @param timeoutMs optional timeout override (defaults: 20 min install / 60 s verify).
 */
export function runSetupScript(
  target: SetupTarget,
  mode: SetupMode,
  onOutput?: (chunk: string) => void,
  timeoutMs?: number
): Promise<SetupRunResult> {
  const script = scriptPath(target);
  const args = ['bash', script, mode === 'verify' ? '--verify' : '--install', '--yes'];

  // The speech script installs models into the app's speech-models dir; pass
  // it explicitly so the script and the app always agree on the location.
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (target === 'speech') {
    env.SPEECH_DIR = Storage.speechModelsDir;
  }

  const started = Date.now();
  return new Promise<SetupRunResult>((resolve) => {
    let child;
    try {
      child = spawn(args[0], args.slice(1), { env });
    } catch (e: any) {
      resolve({
        target,
        mode,
        script,
        ok: false,
        status: 'fail',
        summary: `Failed to start the setup script: ${e?.message ?? e}`,
        details: [],
        output: '',
        exitCode: null,
        timedOut: false,
        durationMs: Date.now() - started,
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, timeoutMs ?? (mode === 'verify' ? VERIFY_TIMEOUT_MS : INSTALL_TIMEOUT_MS));
    if (typeof timer.unref === 'function') timer.unref();

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const output = (stdout + (stderr ? `\n[stderr]\n${stderr}` : '')).slice(-MAX_OUTPUT_CHARS);
      const parsed = parseResultBlock(output);
      resolve({
        target,
        mode,
        script,
        ok: parsed.status === 'pass',
        status: parsed.status,
        summary: parsed.summary,
        details: parsed.details,
        whisperBin: parsed.whisperBin,
        piperBin: parsed.piperBin,
        output,
        exitCode,
        timedOut,
        durationMs: Date.now() - started,
      });
    };

    child.stdout.on('data', (d: Buffer) => {
      const s = d.toString('utf8');
      stdout += s;
      onOutput?.(s);
    });
    child.stderr.on('data', (d: Buffer) => {
      const s = d.toString('utf8');
      stderr += s;
      onOutput?.(s);
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        target,
        mode,
        script,
        ok: false,
        status: 'fail',
        summary: err.code === 'ENOENT' ? `bash not found (cannot run ${script})` : `Setup script failed to start: ${err.message}`,
        details: [],
        output: '',
        exitCode: null,
        timedOut: false,
        durationMs: Date.now() - started,
      });
    });
    child.on('close', (code) => finish(code));
  });
}

/**
 * Parse the `=== SETUP-RESULT ===` block from a script's output. Returns
 * defaults (status 'unknown') when the block is absent (e.g. the script
 * crashed before emitting it).
 */
export function parseResultBlock(output: string): {
  status: 'pass' | 'fail' | 'needs-sudo' | 'unknown';
  summary: string;
  details: string[];
  whisperBin?: string;
  piperBin?: string;
} {
  const start = output.indexOf('=== SETUP-RESULT ===');
  const end = output.indexOf('=== END-SETUP-RESULT ===');
  if (start === -1 || end === -1 || end < start) {
    return { status: 'unknown', summary: '', details: [] };
  }
  const block = output.slice(start + '=== SETUP-RESULT ==='.length, end);
  const lines = block.split(/\r?\n/);

  let status: 'pass' | 'fail' | 'needs-sudo' | 'unknown' = 'unknown';
  let summary = '';
  let whisperBin: string | undefined;
  let piperBin: string | undefined;
  const details: string[] = [];
  let inDetails = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('status:')) {
      const v = line.slice('status:'.length).trim();
      if (v === 'pass' || v === 'fail' || v === 'needs-sudo') status = v;
      inDetails = false;
    } else if (line.startsWith('summary:')) {
      summary = line.slice('summary:'.length).trim();
      inDetails = false;
    } else if (line.startsWith('whisper_bin:')) {
      whisperBin = line.slice('whisper_bin:'.length).trim();
      inDetails = false;
    } else if (line.startsWith('piper_bin:')) {
      piperBin = line.slice('piper_bin:'.length).trim();
      inDetails = false;
    } else if (line === 'details:') {
      inDetails = true;
    } else if (inDetails && line.startsWith('- ')) {
      details.push(line.slice(2));
    }
  }

  return { status, summary, details, whisperBin, piperBin };
}

/** True when the setup script for `target` exists on disk. */
export function setupScriptExists(target: SetupTarget): boolean {
  try {
    return fs.existsSync(scriptPath(target));
  } catch {
    return false;
  }
}
