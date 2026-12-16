import * as os from 'os';
import * as pty from 'node-pty';
import { PtyManager, PtySessionInfo } from '../shared/types';

/**
 * M2: PTY session manager. Each session is one persistent shell (one tab in
 * the renderer). Sessions live for the app lifetime so the LLM's terminal
 * tool can run commands in a shell whose state (cwd, env vars) carries
 * across calls.
 */

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 30;

interface Session {
  id: string;
  shell: string;
  cwd: string;
  createdAt: number;
  proc: pty.IPty;
  listeners: Set<(data: string) => void>;
  /**
   * Active completion marker (terminal tool). While set, the renderer stream
   * is filtered to strip any line containing the marker, so the sentinel is
   * never visible in xterm.js. Null when no command is running.
   */
  marker: string | null;
  /** Sliding buffer for the renderer filter (holds back a marker split across chunks). */
  filterBuf?: string;
}

export interface PtyManagerOptions {
  /** Called once when a session is created (used to auto-open a renderer tab). */
  onSessionCreated?: (info: PtySessionInfo) => void;
  /** Called for every chunk of PTY output, for every session (renderer stream). */
  onSessionData?: (id: string, data: string) => void;
  /** Called when a session's shell exits. */
  onSessionExited?: (id: string) => void;
}

export class PtyManagerImpl implements PtyManager {
  private sessions = new Map<string, Session>();
  private opts: PtyManagerOptions;

  constructor(opts: PtyManagerOptions = {}) {
    this.opts = opts;
  }

  private shellPath(): string {
    return process.env.SHELL || '/bin/sh';
  }

  private info(s: Session): PtySessionInfo {
    return { id: s.id, cwd: s.cwd, shell: s.shell, createdAt: s.createdAt };
  }

  createSession(id: string, cwd?: string): void {
    if (this.sessions.has(id)) {
      throw new Error(`PTY session already exists: ${id}`);
    }
    const shell = this.shellPath();
    const startCwd = cwd || os.homedir();
    const proc = pty.spawn(shell, [], {
      name: 'xterm-256color',
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      cwd: startCwd,
      env: { ...process.env, TERM: 'xterm-256color' } as { [key: string]: string },
    });

    const session: Session = {
      id,
      shell,
      cwd: startCwd,
      createdAt: Date.now(),
      proc,
      listeners: new Set(),
      marker: null,
    };

    proc.onData((data) => {
      // Global stream (renderer) first, then per-session listeners (tool capture).
      // The renderer stream is filtered to hide the terminal tool's completion
      // marker (see setMarker); the tool's own listener gets the raw data so it
      // can still detect the sentinel.
      try {
        this.opts.onSessionData?.(id, this.filterForRenderer(session, data));
      } catch {
        // Never let a stream error kill the PTY.
      }
      for (const cb of session.listeners) {
        try {
          cb(data);
        } catch {
          // A listener error must never kill the PTY stream.
        }
      }
    });

    proc.onExit(() => {
      this.sessions.delete(id);
      this.opts.onSessionExited?.(id);
    });

    this.sessions.set(id, session);
    this.opts.onSessionCreated?.(this.info(session));
  }

  write(id: string, data: string): void {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`No PTY session: ${id}`);
    s.proc.write(data);
  }

  onData(id: string, cb: (data: string) => void): () => void {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`No PTY session: ${id}`);
    s.listeners.add(cb);
    return () => {
      s.listeners.delete(cb);
    };
  }

  resize(id: string, cols: number, rows: number): void {
    const s = this.sessions.get(id);
    if (!s) return;
    try {
      s.proc.resize(Math.max(2, cols), Math.max(1, rows));
    } catch {
      // Resize can fail transiently; ignore.
    }
  }

  kill(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    try {
      s.proc.kill();
    } catch {
      // Already dead.
    }
  }

  list(): PtySessionInfo[] {
    return [...this.sessions.values()].map((s) => this.info(s));
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  setMarker(id: string, marker: string | null): void {
    const s = this.sessions.get(id);
    if (!s) return;
    s.marker = marker;
  }

  /**
   * Strip the active completion marker from the renderer stream. The marker
   * is random per command and can be split across PTY data chunks, so we keep
   * a small sliding buffer per session (s.filterBuf): on each call we prepend
   * the held-back tail to the new data, then emit everything except (a) any
   * line containing the marker (dropped entirely — this also removes the
   * echoed command line, which contains the marker) and (b) a trailing tail
   * that could be the start of a marker split across chunks. When no marker
   * is active, data passes through unchanged.
   *
   * Invariant: on every return, s.filterBuf holds exactly the unconsumed
   * suffix of the combined buffer, so nothing is lost or duplicated.
   */
  private filterForRenderer(s: Session, data: string): string {
    if (!s.marker) return data;
    const m = s.marker;
    const buf = (s.filterBuf ?? '') + data;
    let out = '';
    let i = 0; // start of the unprocessed region
    while (i < buf.length) {
      const idx = buf.indexOf(m, i);
      if (idx === -1) {
        // No full marker from i onward. Emit up to the hold-back tail (a
        // suffix that could be the start of a marker split across chunks).
        const hold = this.holdBackLen(buf, i, m);
        out += buf.slice(i, buf.length - hold);
        s.filterBuf = buf.slice(buf.length - hold);
        return out;
      }
      // Drop the whole line containing the marker: back up to the previous
      // newline (or the start of the buffer) and skip past the marker's line.
      // (Guard idx === 0: lastIndexOf with a negative fromIndex would search
      // the whole string and could find a newline *after* the marker start.)
      const lineStart = idx > 0 ? buf.lastIndexOf('\n', idx - 1) + 1 : 0;
      out += buf.slice(i, lineStart);
      const lineEnd = buf.indexOf('\n', idx + m.length);
      if (lineEnd === -1) {
        // The marker's line is not complete yet; hold back from lineStart so
        // we can drop the full line once it arrives.
        s.filterBuf = buf.slice(lineStart);
        return out;
      }
      i = lineEnd + 1;
    }
    // Consumed the entire buffer (it ended right after a marker line).
    s.filterBuf = '';
    return out;
  }

  /**
   * How many trailing characters of `buf` (from position `from`) must be held
   * back because they could be the start of a marker occurrence split across
   * chunks. Returns 0 when nothing needs to be held back.
   */
  private holdBackLen(buf: string, from: number, m: string): number {
    const maxHold = Math.min(m.length - 1, buf.length - from);
    for (let n = maxHold; n >= 1; n--) {
      if (buf.endsWith(m.slice(0, n))) return n;
    }
    return 0;
  }
}
