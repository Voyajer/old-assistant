/**
 * Launch-shell: close the terminal that launched the app.
 *
 * When the app is started from a terminal (e.g. `./start.sh` in Konsole),
 * quitting Electron leaves the launching shell — and therefore the terminal
 * window — sitting open with a finished command. This module detects, at
 * startup, whether we were launched from an interactive user-shell/terminal
 * session and, on real app quit, closes that terminal window.
 *
 * WHY A PLAIN SIGHUP IS NOT ENOUGH (verified on the user's real system —
 * Konsole 26.08.3 on KDE Plasma Wayland, 2026-11-28):
 *   - SIGHUP DOES kill an interactive bash (it does not ignore SIGHUP), but
 *     bash dies with exit status 129 — a "crash" from the emulator's point of
 *     view. Konsole's default close-on-exit behavior closes a tab only on a
 *     CLEAN exit (status 0); a crashed program leaves the tab open showing
 *     `Warning: Program '/bin/bash' crashed.` So the shell dies and the
 *     window stays — exactly the reported bug.
 *   - Konsole's per-session D-Bus APIs that could type a clean `exit` into
 *     the shell (`sendText`, `runCommand`) are gated behind "security
 *     sensitive DBus API" and are BLOCKED by default on this system.
 *   - What IS available and unblocked: the Qt object model exposed on the bus
 *     as `org.kde.konsole-<pid>`, where each window has a `/konsole/MainWindow_N`
 *     object whose `org.qtproject.Qt.QWidget.close()` closes exactly that
 *     window. Session→window mapping is readable via `/Windows/N`
 *     (`org.kde.konsole.Window.sessionList`) and `/Sessions/N`
 *     (`org.kde.konsole.Session.processId`). Verified: close() on one
 *     window's MainWindow closed only that window, leaving other Konsole
 *     windows untouched.
 *
 * Strategy on quit (first will-quit, synchronous — see signalLaunchShell):
 *   1. Konsole: if our shell's session is the ONLY tab in its window → call
 *      QWidget.close() on that window (clean close, kills the shell cleanly).
 *      If the window has multiple tabs → try `sendText("exit\n")` on our
 *      session (works only when the user has enabled security-sensitive D-Bus
 *      APIs; a clean exit makes Konsole drop just our tab).
 *   2. GNOME Terminal: enumerate `/org/gnome/Terminal/Window*`, match the
 *      window whose screen's child pid is in our launch chain (or shares our
 *      shell's controlling TTY), call `CloseWindow(force=true)`.
 *   3. Fallback for everything else (Alacritty, Kitty, Foot, xterm, … — none
 *      expose a per-window close API): SIGHUP to the shell. Best effort: with
 *      emulators whose default is "close on exit" this closes the window;
 *      with Konsole it at least ends the shell (tab remains, marked crashed).
 *
 * Detection: walk UP from `process.ppid` via /proc/<pid>/cmdline + stat,
 * skipping launcher layers (node/npm/npx/yarn/pnpm/bun, `env`, and
 * `sh -c "script"` — the shell npm spawns to run a script). The target is
 * the FIRST ancestor whose cmdline is a BARE interactive user shell
 * (bash/sh/zsh/fish/… with no script or `-c` argument) that has a
 * controlling TTY (or a terminal-emulator parent). Safety: PID 1,
 * init/systemd and anything not clearly an interactive user shell are NEVER
 * touched. Everything is try/catch — a detection or close failure can never
 * block or crash app shutdown.
 *
 * NOTE: detection is NOT gated on `process.stdin.isTTY`/`TERM_PROGRAM`. In the
 * real launch chain (Konsole → bash → start.sh → env → npx → node → electron)
 * Electron's main process sees `stdin.isTTY === undefined` and Konsole sets no
 * TERM_PROGRAM, so such a gate made detection silently never run — one of the
 * two reasons this feature "failed" on the user's system. The /proc walk above
 * is itself conservative enough to be safe without that gate.
 *
 * Every decision is logged at info level with the [launch-shell] tag to BOTH
 * the console (the launching terminal) and a persistent file
 * `~/.config/assistant/launch-shell.log` so future debugging needs no
 * instrumentation.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';

/** Process names recognized as user shells (basename of argv[0]). */
const SHELL_NAMES = new Set([
  'bash', 'sh', 'dash', 'ash', 'zsh', 'fish', 'ksh', 'csh', 'tcsh',
]);

/** Terminal emulator process names (fallback check when a shell has no TTY). */
const TERMINAL_EMULATORS = new Set([
  'gnome-terminal-server', 'konsole', 'xterm', 'xfce4-terminal', 'alacritty',
  'kitty', 'foot', 'st', 'urxvt', 'rxvt', 'terminator', 'tilix', 'wezterm-gui',
  'ghostty', 'qterminal', 'lxterminal', 'mate-terminal', 'yakuake',
]);

/** How many ancestors we are willing to walk before giving up. */
const MAX_STEPS = 6;

interface ProcInfo {
  pid: number;
  argv0: string;
  args: string[];
  ppid: number;
  /** Controlling-terminal number from /proc/<pid>/stat (0 = none). */
  ttyNr: number;
}

function basename(p: string): string {
  const i = p.lastIndexOf('/');
  return i >= 0 ? p.slice(i + 1) : p;
}

/** Read a process' cmdline + stat. Null when the pid is gone/unreadable. */
function readProc(pid: number): ProcInfo | null {
  try {
    const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      .split('\0')
      .filter((a) => a.length > 0);
    // /proc/<pid>/stat: "pid (comm) state ppid pgrp session tty_nr …" — comm
    // may contain spaces/parens, so anchor on the LAST ')'.
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    // rest: [state, ppid, pgrp, session, ttyNr, …]
    return {
      pid,
      argv0: args[0] ?? '',
      args,
      ppid: parseInt(rest[1], 10) || 0,
      ttyNr: parseInt(rest[4], 10) || 0,
    };
  } catch {
    return null;
  }
}

/** True when argv looks like a BARE interactive shell (no script/-c args). */
function isBareUserShell(info: ProcInfo): boolean {
  if (!SHELL_NAMES.has(basename(info.argv0))) return false;
  // Every arg after argv0 must be an option (covers `-bash`, `bash --login`).
  return info.args.slice(1).every((a) => a.startsWith('-'));
}

/**
 * True for the non-interactive launcher layers we skip over while walking up:
 * node, package runners (npm/npx/yarn/pnpm/bun), `env` wrappers, and shells
 * carrying a command/script argument (e.g. the `sh -c "npm script"` process
 * npm spawns to run a package script).
 *
 * NOTE: npm/npx/yarn rewrite their /proc/<pid>/cmdline (process title) to
 * things like "npm start" or "npm run dev", so we match on the FIRST WORD of
 * argv0, not the whole string — comparing the full title made the walk stop at
 * the npm layer and detection always failed for `npm start` / `npm run dev`.
 */
function isLauncherLayer(info: ProcInfo): boolean {
  const name = basename(info.argv0);
  if (name === 'node' || name === 'env') return true;
  const firstWord = name.split(/\s+/)[0] ?? '';
  if (firstWord === 'npm' || firstWord === 'npx' || firstWord === 'yarn' || firstWord === 'pnpm' || firstWord === 'bun') {
    return true;
  }
  if (SHELL_NAMES.has(name)) {
    // A shell with any non-option arg is running a script/command, not an
    // interactive session (e.g. `sh -c "tsc … && electron ."`).
    return info.args.slice(1).some((a) => !a.startsWith('-'));
  }
  return false;
}

function isTerminalEmulatorParent(pid: number): boolean {
  try {
    const info = readProc(pid);
    return !!info && TERMINAL_EMULATORS.has(basename(info.argv0));
  } catch {
    return false;
  }
}

/**
 * Walk up from the app's parent and return the interactive user shell that
 * owns the launching terminal — or null when nothing clearly qualifies. The
 * result is cached so quit-time signaling never re-reads /proc.
 *
 * IMPORTANT (verified on the user's real system, Konsole/Plasma Wayland):
 * do NOT gate this on `process.stdin.isTTY` or `TERM_PROGRAM`. Electron's main
 * process does not reliably expose a TTY on stdin (it was `undefined`, not
 * false, in the real launch chain), and Konsole does not set TERM_PROGRAM —
 * gating on either made detection silently bail BEFORE the /proc walk ever
 * ran ("not launched from an interactive terminal"), which is why prior fixes
 * never took effect for the user. The walk itself is the safety check: it only
 * accepts a BARE user shell that has a controlling TTY or a terminal-emulator
 * parent, reached through launcher layers (node/npm/env/script-shells) only.
 */
function resolveLaunchShell(): { pid: number; name: string } | null {
  if (process.platform !== 'linux') return null; // /proc-based detection only

  const hint = `stdin.isTTY=${String(process.stdin?.isTTY)} TERM_PROGRAM=${JSON.stringify(process.env.TERM_PROGRAM ?? null)}`;
  let pid = process.ppid;
  for (let step = 0; step < MAX_STEPS && pid > 1; step++) {
    const info = readProc(pid);
    if (!info) {
      logLine(`walk: pid ${pid} vanished at step ${step} (${hint}) — giving up`);
      return null; // vanished — never guess
    }
    if (isBareUserShell(info)) {
      // A bare shell only counts when it is actually attached to a terminal
      // (controlling TTY, or parented by a known terminal emulator). Anything
      // else (services, daemons, PID 1's children) is left alone.
      if (info.ttyNr !== 0 || isTerminalEmulatorParent(info.ppid)) {
        logLine(`walk: found launching shell pid ${info.pid} (${basename(info.argv0)}) at step ${step} — ttyNr=${info.ttyNr}, parented by ${readProc(info.ppid) ? basename(readProc(info.ppid)!.argv0) : '?'} (${hint})`);
        return { pid: info.pid, name: basename(info.argv0) };
      }
      logLine(`walk: bare shell pid ${info.pid} at step ${step} has no TTY and no terminal parent — not a launching shell; giving up`);
      return null;
    }
    if (!isLauncherLayer(info)) {
      logLine(`walk: pid ${pid} (${basename(info.argv0)} ${info.args.slice(1).join(' ').slice(0, 60)}) at step ${step} is not a recognized launcher layer — stopping`);
      return null; // unrecognized type — stop
    }
    logLine(`walk: step ${step}: skipping launcher pid ${pid} (${basename(info.argv0)})`);
    pid = info.ppid;
  }
  logLine(`walk: exhausted ${MAX_STEPS} steps without finding a bare interactive shell (${hint})`);
  return null;
}

/** The detected launching shell (null = do nothing on quit). */
let launchShellTarget: { pid: number; name: string } | null = null;

/**
 * Log a decision to the console AND to ~/.config/assistant/launch-shell.log.
 * The console goes away with the terminal we are closing, so the file is what
 * makes future debugging possible without instrumentation. Never throws.
 */
function logLine(msg: string): void {
  const line = `[launch-shell] ${msg}`;
  try {
    console.log(line);
  } catch {
    /* console may already be torn down — the file below is the durable copy */
  }
  try {
    const dir = path.join(os.homedir(), '.config', 'assistant');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(
      path.join(dir, 'launch-shell.log'),
      `${new Date().toISOString()} ${line}\n`
    );
  } catch {
    /* logging must never affect shutdown */
  }
}

/**
 * Detect the launching terminal shell once at startup and log the result.
 * Safe to call unconditionally — failures are logged and swallowed.
 */
export function initLaunchShellDetection(): void {
  try {
    launchShellTarget = resolveLaunchShell();
    if (launchShellTarget) {
      logLine(
        `launched from a terminal — will close it on quit (shell pid ` +
          `${launchShellTarget.pid}, ${launchShellTarget.name})`
      );
    } else {
      logLine('not launched from an interactive terminal — parent process left alone');
    }
  } catch (e) {
    logLine(`detection failed: ${(e as Error).message}`);
  }
}

/** Controlling-terminal number from /proc/<pid>/stat (0 = none, -1 = unreadable). */
function ttyOf(pid: number): number {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    return parseInt(rest[4], 10) || 0;
  } catch {
    return -1;
  }
}

/** True when `pid` IS shellPid or is a descendant of it (bounded walk up). */
function pidInLaunchChain(pid: number, shellPid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 1) return false;
  let cur = pid;
  for (let step = 0; step < 8 && cur > 1; step++) {
    if (cur === shellPid) return true;
    const info = readProc(cur);
    if (!info || !info.ppid) return false;
    cur = info.ppid;
  }
  return cur === shellPid;
}

/** Walk up from the shell to find the terminal-emulator process (if any). */
function findTerminalEmulator(shellPid: number): { pid: number; name: string } | null {
  let pid = readProc(shellPid)?.ppid ?? 0;
  for (let step = 0; step < 4 && pid > 1; step++) {
    const info = readProc(pid);
    if (!info) return null;
    const name = basename(info.argv0);
    if (TERMINAL_EMULATORS.has(name)) return { pid: info.pid, name };
    pid = info.ppid;
  }
  return null;
}

/**
 * Minimal synchronous D-Bus client via the `gdbus` binary (present on any
 * GNOME/KDE desktop; no npm dependency needed). Returns ok=false when gdbus
 * is missing, times out, or the call errors — callers fall back to SIGHUP.
 */
function gdbus(
  dest: string,
  objectPath: string,
  method: string,
  args: string[] = []
): { ok: boolean; out: string } {
  try {
    const env = { ...process.env };
    if (!env.DBUS_SESSION_BUS_ADDRESS) {
      const xrd = env.XDG_RUNTIME_DIR;
      if (xrd) env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${xrd}/bus`;
    }
    const r = spawnSync(
      'gdbus',
      ['call', '--session', '--dest', dest, '--object-path', objectPath, '--method', method, ...args],
      { timeout: 1500, encoding: 'utf8', env }
    );
    if (r.error) return { ok: false, out: r.error.message };
    if (r.status !== 0) return { ok: false, out: (r.stderr || r.stdout || '').trim().split('\n')[0] || `exit ${r.status}` };
    return { ok: true, out: (r.stdout || '').trim() };
  } catch (e) {
    return { ok: false, out: (e as Error).message };
  }
}

/** First integer found in a gdbus reply like `(['1', '2'],)` or `(428001,)`. */
function firstInt(s: string): number {
  const m = s.match(/\d+/);
  return m ? parseInt(m[0], 10) : NaN;
}

/** All integers in a gdbus reply (e.g. sessionList → `(['1'],)`). */
function allInts(s: string): number[] {
  return [...s.matchAll(/\d+/g)].map((m) => parseInt(m[0], 10));
}

/**
 * Close the Konsole window that owns our shell's session. Returns true when
 * the window was closed (or a clean `exit` was typed into a multi-tab window).
 *
 * Verified API surface (Konsole 26.08.x, org.kde.konsole-<pid>):
 *   /Windows/N        org.kde.konsole.Window.sessionList() → session ids
 *   /Sessions/N       org.kde.konsole.Session.processId()  → foreground child pid
 *                     … .sendText(s) — BLOCKED by default (security-sensitive)
 *   /konsole/MainWindow_N  org.qtproject.Qt.QWidget.close() → closes that window
 */
function closeKonsoleWindow(konsolePid: number, shellPid: number): boolean {
  const dest = `org.kde.konsole-${konsolePid}`;
  logLine(`emulator is Konsole (pid ${konsolePid}) — matching our session on D-Bus`);

  const shellTty = ttyOf(shellPid);

  for (let w = 1; w <= 4; w++) {
    const list = gdbus(dest, `/Windows/${w}`, 'org.kde.konsole.Window.sessionList');
    if (!list.ok) continue; // no such window object
    const sids = allInts(list.out);
    if (sids.length === 0) continue;

    // Match the session whose foreground process shares our shell's
    // controlling TTY. NOTE: Session.processId() is the LIVE FOREGROUND child
    // of the shell (e.g. start.sh / npx while they run, or bash itself), NOT
    // the shell — so PID-chain matching alone misses it. Every Konsole tab has
    // its own pty, so a tty_nr match identifies exactly our tab.
    let ourSession = -1;
    for (const sid of sids) {
      const pr = gdbus(dest, `/Sessions/${sid}`, 'org.kde.konsole.Session.processId');
      if (!pr.ok) continue;
      const fg = firstInt(pr.out);
      const byTty = shellTty !== 0 && ttyOf(fg) === shellTty;
      if (byTty || pidInLaunchChain(fg, shellPid)) {
        ourSession = sid;
        break;
      }
    }
    if (ourSession === -1) continue; // this window has none of our tabs

    if (sids.length === 1) {
      // Single-tab window: close the whole window via Qt — clean, selective,
      // and not gated behind security-sensitive API settings.
      const c = gdbus(dest, `/konsole/MainWindow_${w}`, 'org.qtproject.Qt.QWidget.close');
      if (c.ok) {
        logLine(`Konsole: closed window ${w} (single tab, our session ${ourSession}) via QWidget.close`);
        return true;
      }
      logLine(`Konsole: QWidget.close on window ${w} failed: ${c.out}`);
      return false;
    }

    // Multi-tab window: there is no per-session close in Konsole's D-Bus API,
    // so type a clean `exit` into OUR tab. A clean exit (status 0) makes
    // Konsole drop just that tab. Requires the user to have enabled
    // security-sensitive D-Bus APIs in System Settings → KDE → General;
    // otherwise this call is AccessDenied and we fall back to SIGHUP.
    const s = gdbus(dest, `/Sessions/${ourSession}`, 'org.kde.konsole.Session.sendText', ['exit\n']);
    if (s.ok) {
      logLine(`Konsole: typed 'exit' into our tab ${ourSession} of multi-tab window ${w} (clean exit closes the tab)`);
      return true;
    }
    logLine(
      `Konsole: sendText blocked/unavailable in multi-tab window ${w} (${s.out}) — ` +
        `falling back to SIGHUP; if it was AccessDenied, enable "security sensitive DBus API" ` +
        `(System Settings → KDE → General) for tab-selective close`
    );
    return false;
  }

  logLine('Konsole: no window/session matching our shell found on D-Bus');
  return false;
}

/**
 * Close the GNOME Terminal window that owns our shell's screen. Returns true
 * when a window was closed. (Secondary path — the user's system runs Konsole;
 * kept per spec for GNOME desktops.)
 */
function closeGnomeTerminalWindow(shellPid: number): boolean {
  const dest = 'org.gnome.Terminal';
  logLine('emulator is GNOME Terminal — matching our screen on D-Bus');
  // Match by controlling TTY first (Screen.GetChildPID is the live foreground
  // child, not necessarily the shell — same caveat as Konsole).
  const shellTty = ttyOf(shellPid);

  for (let w = 1; w <= 8; w++) {
    const intro = gdbus(dest, `/org/gnome/Terminal/Window${w}`, 'org.freedesktop.DBus.Introspectable.Introspect');
    if (!intro.ok) continue; // no such window object
    const screens = [...intro.out.matchAll(/\/org\/gnome\/Terminal\/Screen\d+/g)].map((m) => m[0]);

    let matched = false;
    for (const s of screens) {
      const pr = gdbus(dest, s, 'org.gnome.Terminal.Screen.GetChildPID');
      if (!pr.ok) continue;
      const child = firstInt(pr.out);
      const sameTty = shellTty !== 0 && readProc(child)?.ttyNr === shellTty;
      if (pidInLaunchChain(child, shellPid) || sameTty) {
        matched = true;
        break;
      }
    }
    if (!matched) continue;

    const c = gdbus(dest, `/org/gnome/Terminal/Window${w}`, 'org.gnome.Terminal.Window.CloseWindow', ['true']);
    if (c.ok) {
      logLine(`GNOME Terminal: closed window ${w} via CloseWindow(force=true)`);
      return true;
    }
    logLine(`GNOME Terminal: CloseWindow on window ${w} failed: ${c.out}`);
    return false;
  }

  logLine('GNOME Terminal: no window matching our shell found on D-Bus');
  return false;
}

/** Guards against double-signaling. */
let killScheduled = false;

/**
 * Close the launching terminal SYNCHRONOUSLY on real quit. Must be called
 * from the real-quit will-quit handler: once that handler returns, Electron
 * proceeds with its native shutdown and exits WITHOUT running pending Node
 * timers — so everything here is synchronous (spawnSync, no setTimeout).
 * Idempotent and never throws — a failure here must not affect app shutdown.
 */
export function signalLaunchShell(): void {
  if (killScheduled) return;
  killScheduled = true;
  try {
    const target = launchShellTarget ?? resolveLaunchShell(); // lazy fallback
    if (!target) {
      logLine('no launching shell at quit time — nothing to close');
      return;
    }

    // If closing the terminal kills our own pty, we would receive SIGHUP in
    // the middle of shutdown. Swallow it so Electron's teardown can finish
    // undisturbed (the process is exiting anyway — no need to restore).
    try {
      process.on('SIGHUP', () => {});
    } catch {
      /* ignore */
    }

    const emu = findTerminalEmulator(target.pid);
    logLine(`closing launching terminal (shell pid ${target.pid}, ${target.name}; emulator: ${emu ? `${emu.name} pid ${emu.pid}` : 'unknown'})`);

    if (emu?.name === 'konsole') {
      if (closeKonsoleWindow(emu.pid, target.pid)) return;
      logLine('Konsole D-Bus close failed — falling back to SIGHUP');
    } else if (emu?.name === 'gnome-terminal-server') {
      if (closeGnomeTerminalWindow(target.pid)) return;
      logLine('GNOME Terminal D-Bus close failed — falling back to SIGHUP');
    } else if (emu) {
      // Alacritty, Kitty, Foot, xterm, … expose no per-window close API.
      // SIGHUP is the best available option: it ends the shell; whether the
      // window then closes depends on that emulator's close-on-exit setting.
      logLine(`emulator ${emu.name} has no D-Bus close API — using SIGHUP (best effort)`);
    }

    process.kill(target.pid, 'SIGHUP');
    logLine(`SIGHUP → pid ${target.pid} (${target.name})`);
  } catch (e) {
    logLine(`could not close the launching terminal: ${(e as Error).message}`);
  }
}
