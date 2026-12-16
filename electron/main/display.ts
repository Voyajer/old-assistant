import { ChildProcess, execFile, execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CompositorKind,
  DisplayBackend,
  DisplayCapabilities,
  DisplayProbe,
  UinputBackendProbe,
  UinputProbe,
} from '../shared/types';
import { UinputMouseBackend } from './uinput';

/**
 * M3: Wayland display backend.
 *
 * Screenshots:
 *   - wlroots (Sway/Hyprland/labwc): `grim <file>` (native screencopy).
 *   - GNOME/KDE: the installed `grim` (1.5.0) only speaks the wlroots
 *     screencopy protocol and fails with "compositor doesn't support the
 *     screen capture protocol". We therefore go through xdg-desktop-portal
 *     (org.freedesktop.portal.Screenshot) via a small python3-gi helper
 *     (scripts/portal-screenshot.py). The KDE portal ignores
 *     working_directory/destination and saves to ~/Pictures, returning a
 *     `uri`; the helper copies that file to the requested path.
 *
 * Mouse/keyboard:
 *   - `ydotool` (client) + `ydotoold` (daemon). The daemon is started on
 *     demand if not already running. It requires /dev/uinput access; if that
 *     is missing we report a clear, actionable diagnostic (the udev rule /
 *     ACL setup is M9 onboarding).
 *
 * All external commands run through child_process with hard timeouts so a
 * hung binary can never wedge the agent loop.
 */

const GRIM_TIMEOUT_MS = 15_000;
const PORTAL_TIMEOUT_MS = 40_000;
const YDOTOOL_TIMEOUT_MS = 8_000;
const CAPS_CACHE_MS = 5_000;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Run a command (no shell) with a timeout. Never throws; returns a result. */
function run(cmd: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        let code = 0;
        if (err) {
          const c = (err as NodeJS.ErrnoException & { code?: number | string }).code;
          code = typeof c === 'number' ? c : 1;
        }
        resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
      }
    );
  });
}

/** Read width/height from a PNG buffer's IHDR chunk (null when not a PNG). */
function pngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

export class DisplayBackendImpl implements DisplayBackend {
  private compositor: CompositorKind;
  private capsCache: { at: number; value: DisplayCapabilities } | null = null;
  /** M4: in-flight child processes (ydotool/grim/portal), killed by cancel(). */
  private inFlight = new Set<ChildProcess>();
  /** Phase 7: in-process /dev/uinput mouse backend (preferred). */
  private uinput: UinputMouseBackend;
  /**
   * Phase 7: circuit breaker. Once the uinput backend fails at runtime we stop
   * trying it for the rest of the session and use ydotool, so a broken device
   * cannot wedge every mouse action.
   */
  private uinputBroken = false;
  private uinputBrokenReason = '';

  constructor() {
    this.compositor = this.detectCompositorSync();
    this.uinput = new UinputMouseBackend();
  }

  type(): CompositorKind {
    return this.compositor;
  }

  isAvailable(): boolean {
    const c = this.capabilities();
    return c.screenshot || c.input;
  }

  capabilities(): DisplayCapabilities {
    if (this.capsCache && Date.now() - this.capsCache.at < CAPS_CACHE_MS) {
      return this.capsCache.value;
    }
    const value = this.computeCapabilities();
    this.capsCache = { at: Date.now(), value };
    return value;
  }

  /** Human-readable summary (for logs / M5 system context). */
  describe(): string {
    const c = this.capabilities();
    return [
      `compositor=${this.compositor}`,
      `screenshot=${c.screenshot}${c.screenshotDetail ? ` (${c.screenshotDetail})` : ''}`,
      `input=${c.input}${c.inputDetail ? ` (${c.inputDetail})` : ''}`,
    ].join(', ');
  }

  /**
   * M4: run a command like `run()` but track the child process so
   * `cancel()` can kill it mid-flight (emergency stop).
   */
  private runTracked(cmd: string, args: string[], timeoutMs: number): Promise<RunResult> {
    return new Promise((resolve) => {
      const child = execFile(
        cmd,
        args,
        { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout, stderr) => {
          this.inFlight.delete(child);
          let code = 0;
          if (err) {
            const c = (err as NodeJS.ErrnoException & { code?: number | string }).code;
            code = typeof c === 'number' ? c : 1;
          }
          resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
        }
      );
      this.inFlight.add(child);
      child.on('error', () => {
        // ENOENT etc. — the callback still fires, but make sure we don't leak.
        this.inFlight.delete(child);
      });
    });
  }

  /**
   * M4: kill every in-flight external command (ydotool/grim/portal).
   * Returns the number of processes killed.
   */
  cancel(): number {
    let killed = 0;
    for (const child of [...this.inFlight]) {
      try {
        child.kill('SIGKILL');
        killed += 1;
      } catch {
        // already gone
      }
      this.inFlight.delete(child);
    }
    return killed;
  }

  /**
   * M9: raw probe of the Wayland toolchain. Synchronous and side-effect free
   * (no commands are started, no files written) — it only inspects PATH,
   * /dev/uinput, the ACL, and the udev rules so the setup checker can build a
   * structured report. The display backend owns these checks; the setup
   * checker (setup.ts) interprets them.
   */
  probe(): DisplayProbe {
    return {
      compositor: this.compositor,
      sessionType: (process.env.XDG_SESSION_TYPE || '').toLowerCase(),
      grimPath: this.which('grim'),
      grimVersion: this.grimVersionSync(),
      ydotoolPath: this.which('ydotool'),
      ydotooldPath: this.which('ydotoold'),
      python3Path: this.which('python3'),
      pythonGi: this.pythonGiSync(),
      dbusSessionBus: Boolean(process.env.DBUS_SESSION_BUS_ADDRESS),
      portalProcessRunning: this.portalAvailable(),
      ydotooldRunning: this.ydotooldRunningSync(),
      uinput: this.uinputProbeSync(),
      uinputBackend: this.uinputBackendProbe(),
    };
  }

  /** M9: is the ydotoold daemon currently running? */
  private ydotooldRunningSync(): boolean {
    if (!this.which('pgrep')) return false;
    try {
      const out = execFileSync('pgrep', ['ydotoold'], { timeout: 3000, encoding: 'utf8' });
      return out.trim().length > 0;
    } catch {
      return false;
    }
  }

  /**
   * M9: best-effort grim version. `grim` has no `--version` flag, so we read
   * the package version from the package manager when available (pacman on
   * Arch), falling back to null. Never throws.
   */
  private grimVersionSync(): string | null {
    const candidates: Array<[string, string[]]> = [
      ['pacman', ['-Q', 'grim']],
      ['dnf', ['list', '--installed', 'grim']],
      ['apt', ['list', '--installed', 'grim']],
    ];
    for (const [cmd, args] of candidates) {
      if (!this.which(cmd)) continue;
      try {
        const out = execFileSync(cmd, args, { timeout: 3000, encoding: 'utf8' });
        const m = out.match(/grim\s+([\d][\w.+-]*)/);
        if (m) return m[1];
      } catch {
        // not installed / no such command — try the next package manager
      }
    }
    return null;
  }

  /** M9: can python3 import gi (needed by the portal screenshot helper)? */
  private pythonGiSync(): boolean {
    if (!this.which('python3')) return false;
    try {
      execFileSync('python3', ['-c', 'import gi'], { timeout: 5000, encoding: 'utf8' });
      return true;
    } catch {
      return false;
    }
  }

  /** M9: full /dev/uinput probe (existence, access, ACL, group, udev rules). */
  private uinputProbeSync(): UinputProbe {
    const p = '/dev/uinput';
    let exists = false;
    let accessible = false;
    let detail = '';
    try {
      fs.accessSync(p, fs.constants.F_OK);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      try {
        const fd = fs.openSync(p, fs.constants.O_RDWR);
        fs.closeSync(fd);
        accessible = true;
      } catch (e) {
        const err = e as NodeJS.ErrnoException;
        if (err.code === 'EACCES' || err.code === 'EPERM') {
          detail = `No permission to open /dev/uinput (${err.code}).`;
        } else {
          detail = `Cannot open /dev/uinput: ${err.message}`;
        }
      }
    } else {
      detail = '/dev/uinput does not exist (kernel uinput module not loaded).';
    }

    const acl = this.getfaclSync(p);
    const hasNamedUserAcl = /(^|\n)user:[^:/]+:/.test(acl);
    const group = this.deviceGroupSync(p);
    const groupMembers = group ? this.groupMembersSync(group) : [];
    const user = this.currentUserName();
    const userInGroup = groupMembers.includes(user);

    return {
      exists,
      accessible,
      detail,
      acl,
      hasNamedUserAcl,
      group,
      groupMembers,
      userInGroup,
      udevRules: this.findUdevRules(),
    };
  }

  /** M9: raw getfacl output for a device ('' when getfacl is unavailable). */
  private getfaclSync(p: string): string {
    if (!this.which('getfacl')) return '';
    try {
      return execFileSync('getfacl', ['-p', p], { timeout: 3000, encoding: 'utf8' });
    } catch {
      return '';
    }
  }

  /** M9: the group owning a device node (e.g. 'input'), '' when unknown. */
  private deviceGroupSync(p: string): string {
    try {
      const st = fs.statSync(p);
      const gid = st.gid;
      const out = execFileSync('getent', ['group', String(gid)], {
        timeout: 3000,
        encoding: 'utf8',
      });
      const name = out.split(':')[0].trim();
      return name || '';
    } catch {
      return '';
    }
  }

  /** M9: the member list of a group (from /etc/group), [] when unknown. */
  private groupMembersSync(group: string): string[] {
    try {
      const line = fs
        .readFileSync('/etc/group', 'utf8')
        .split('\n')
        .find((l) => l.startsWith(`${group}:`));
      if (!line) return [];
      const members = line.split(':')[3] || '';
      return members
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /** M9: the current user's name (for group-membership checks). */
  private currentUserName(): string {
    try {
      return execFileSync('id', ['-un'], { timeout: 3000, encoding: 'utf8' }).trim();
    } catch {
      return process.env.USER || process.env.LOGNAME || '';
    }
  }

  /**
   * M9: udev rules in /etc/udev/rules.d and /usr/lib/udev/rules.d that mention
   * uinput (the persistent-access mechanism). Read-only.
   */
  private findUdevRules(): { path: string; content: string }[] {
    const dirs = ['/etc/udev/rules.d', '/usr/lib/udev/rules.d'];
    const found: { path: string; content: string }[] = [];
    for (const dir of dirs) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of entries) {
        if (!name.endsWith('.rules')) continue;
        const full = path.join(dir, name);
        try {
          const content = fs.readFileSync(full, 'utf8');
          if (/uinput/i.test(content)) found.push({ path: full, content });
        } catch {
          // unreadable — skip
        }
      }
    }
    return found;
  }

  async screenshot(): Promise<Buffer> {
    const caps = this.capabilities();
    if (!caps.screenshot) {
      throw new Error(caps.screenshotDetail || 'Screenshot unavailable on this system.');
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-shot-'));
    const file = path.join(tmp, 'shot.png');
    try {
      let ok = false;
      if (this.compositor === 'gnome' || this.compositor === 'kde') {
        ok = await this.screenshotPortal(file);
        if (!ok) ok = await this.screenshotGrim(file);
      } else {
        // wlroots / unknown: grim is fast and native; portal as fallback.
        ok = await this.screenshotGrim(file);
        if (!ok) ok = await this.screenshotPortal(file);
      }
      if (!ok) {
        throw new Error(
          'Screenshot failed: neither grim nor the xdg-desktop-portal succeeded. ' +
            'On GNOME/KDE the portal may show a permission prompt — allow it and retry.'
        );
      }
      const buf = fs.readFileSync(file);
      if (buf.length === 0) throw new Error('Screenshot produced an empty file.');
      // Precision aiming (§9 task 10): the capture PNG is the source of truth
      // for the screen size — push its real dimensions into the uinput backend
      // so the ABS_X/ABS_Y ranges match the actual (possibly multi-monitor)
      // virtual desktop instead of the xrandr/1920x1080 fallback. Internal
      // hook only; the DisplayBackend interface is unchanged.
      try {
        const dims = pngDimensions(buf);
        if (dims) this.uinput.setScreenSize(dims.width, dims.height);
      } catch {
        /* never block a capture on the size update */
      }
      return buf;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  async moveMouse(x: number, y: number): Promise<void> {
    // Phase 7: prefer the in-process uinput backend; fall back to ydotool.
    if (await this.tryUinput(() => this.uinput.moveMouse(x, y))) return;
    await this.ensureYdotoold();
    const r = await this.runTracked(
      'ydotool',
      ['mousemove', '--absolute', String(Math.round(x)), String(Math.round(y))],
      YDOTOOL_TIMEOUT_MS
    );
    this.checkYdotool(r, 'mousemove');
  }

  async click(x: number, y: number, button: 'left' | 'right' = 'left'): Promise<void> {
    // Phase 7: prefer the in-process uinput backend; fall back to ydotool.
    if (await this.tryUinput(() => this.uinput.click(x, y, button))) return;
    await this.moveMouse(x, y);
    const code = button === 'right' ? '0x01' : '0x00';
    const r = await this.runTracked('ydotool', ['click', code], YDOTOOL_TIMEOUT_MS);
    this.checkYdotool(r, 'click');
  }

  async scroll(dy: number): Promise<void> {
    // Phase 7: prefer the in-process uinput backend; fall back to ydotool.
    if (await this.tryUinput(() => this.uinput.scroll(dy))) return;
    await this.ensureYdotoold();
    const r = await this.runTracked(
      'ydotool',
      ['mousemove', '--wheel', String(Math.round(dy))],
      YDOTOOL_TIMEOUT_MS
    );
    this.checkYdotool(r, 'scroll');
  }

  async typeText(text: string): Promise<void> {
    await this.ensureYdotoold();
    const r = await this.runTracked('ydotool', ['type', text], 15_000);
    this.checkYdotool(r, 'type');
  }

  async key(keycodes: number[]): Promise<void> {
    await this.ensureYdotoold();
    const r = await this.runTracked('ydotool', ['key', ...keycodes.map(String)], 10_000);
    this.checkYdotool(r, 'key');
  }

  // --- internals ---------------------------------------------------------

  private async screenshotGrim(file: string): Promise<boolean> {
    const r = await this.runTracked('grim', [file], GRIM_TIMEOUT_MS);
    return r.code === 0 && this.nonEmpty(file);
  }

  private async screenshotPortal(file: string): Promise<boolean> {
    const script = this.portalScriptPath();
    if (!fs.existsSync(script)) return false;
    const r = await this.runTracked('python3', [script, file, 'background'], PORTAL_TIMEOUT_MS);
    return r.code === 0 && this.nonEmpty(file);
  }

  private nonEmpty(file: string): boolean {
    try {
      return fs.existsSync(file) && fs.statSync(file).size > 0;
    } catch {
      return false;
    }
  }

  /** Locate the portal helper (built into dist/, or the source scripts/ dir). */
  private portalScriptPath(): string {
    const candidates = [
      path.join(__dirname, '..', 'portal-screenshot.py'), // dist/portal-screenshot.py
      path.join(__dirname, '..', '..', 'scripts', 'portal-screenshot.py'), // <root>/scripts/
    ];
    for (const c of candidates) if (fs.existsSync(c)) return c;
    return candidates[0];
  }

  /**
   * Phase 7: run a mouse action on the in-process uinput backend. Returns true
   * when the action succeeded (the caller should NOT fall back to ydotool).
   * On failure it records the reason, trips the circuit breaker, and returns
   * false so the caller falls back to ydotool.
   */
  private async tryUinput(action: () => Promise<void>): Promise<boolean> {
    if (this.uinputBroken) return false;
    const avail = this.uinput.isAvailable();
    if (!avail.ok) {
      this.uinputBroken = true;
      this.uinputBrokenReason = avail.detail;
      return false;
    }
    try {
      await action();
      return true;
    } catch (e) {
      this.uinputBroken = true;
      this.uinputBrokenReason = (e as Error)?.message ?? String(e);
      return false;
    }
  }

  /** Phase 7: probe the in-process uinput backend for the setup checker. */
  private uinputBackendProbe(): UinputBackendProbe {
    const avail = this.uinput.isAvailable();
    if (!avail.ok) {
      return { available: false, verified: false, detail: avail.detail };
    }
    // Available — run the full round-trip self-check (no input events sent).
    const v = this.uinput.verify();
    return { available: true, verified: v.ok, detail: v.detail };
  }

  private computeCapabilities(): DisplayCapabilities {
    const grim = this.which('grim');
    const ydotool = this.which('ydotool');
    const python3 = this.which('python3');
    const portalOk = python3 !== null && this.portalAvailable();
    const screenshot = grim !== null || portalOk;

    // Phase 7: input works via the in-process uinput backend OR ydotool.
    const uinputAvail = this.uinput.isAvailable();
    const ydotoolUinput = this.uinputAccess();
    const input = uinputAvail.ok || (ydotool !== null && ydotoolUinput.ok);

    return {
      screenshot,
      input,
      screenshotDetail: screenshot
        ? undefined
        : 'No screenshot backend: install grim (sudo pacman -S grim) or ensure xdg-desktop-portal + python3-gi are available.',
      inputDetail: input
        ? undefined
        : ydotool === null
          ? `No input backend: the in-process uinput backend is unavailable (${uinputAvail.detail}) and ydotool is not installed — run: sudo pacman -S ydotool`
          : `No input backend: the in-process uinput backend is unavailable (${uinputAvail.detail}) and ydotool has no /dev/uinput access (${ydotoolUinput.detail})`,
    };
  }

  /** Resolve a binary on PATH (no external `which` dependency). */
  private which(cmd: string): string | null {
    const dirs = (process.env.PATH || '').split(':');
    for (const d of dirs) {
      if (!d) continue;
      const p = path.join(d, cmd);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        return p;
      } catch {
        /* keep looking */
      }
    }
    return null;
  }

  /** Is xdg-desktop-portal reachable on the session bus? */
  private portalAvailable(): boolean {
    if (!process.env.DBUS_SESSION_BUS_ADDRESS) return false;
    try {
      const out = execFileSync('pgrep', ['-f', 'xdg-desktop-portal'], {
        timeout: 3000,
        encoding: 'utf8',
      });
      return out.trim().length > 0;
    } catch {
      return false;
    }
  }

  /** Can the current user open /dev/uinput for read/write? */
  private uinputAccess(): { ok: boolean; detail: string } {
    const p = '/dev/uinput';
    try {
      const fd = fs.openSync(p, fs.constants.O_RDWR);
      fs.closeSync(fd);
      return { ok: true, detail: '' };
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === 'ENOENT') {
        return { ok: false, detail: '/dev/uinput does not exist (kernel uinput module not loaded).' };
      }
      if (err.code === 'EACCES' || err.code === 'EPERM') {
        return {
          ok: false,
          detail:
            `No permission to open /dev/uinput (${err.code}). ` +
            'Grant access with: sudo setfacl -m u:$USER:rw /dev/uinput ' +
            '(a persistent udev rule is set up by M9 onboarding).',
        };
      }
      return { ok: false, detail: `Cannot access /dev/uinput: ${err.message}` };
    }
  }

  private detectCompositorSync(): CompositorKind {
    const desktop = (process.env.XDG_CURRENT_DESKTOP || '').toLowerCase();
    if (desktop.includes('gnome')) return 'gnome';
    if (desktop.includes('kde') || desktop.includes('plasma')) return 'kde';
    if (/(sway|hyprland|labwc|river|wayfire)/.test(desktop)) return 'wlroots';
    // Fallback: inspect running processes.
    const procs = this.runningProcesses();
    if (procs.some((p) => /kwin_wayland|plasma/.test(p))) return 'kde';
    if (procs.some((p) => /gnome-shell/.test(p))) return 'gnome';
    if (procs.some((p) => /\b(sway|hyprland|labwc|river|wayfire)\b/.test(p))) return 'wlroots';
    return 'unknown';
  }

  private runningProcesses(): string[] {
    try {
      const out = execFileSync('ps', ['-eo', 'comm='], { timeout: 3000, encoding: 'utf8' });
      return out
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /** Ensure ydotoold is running (start it if not), then wait for its socket. */
  private async ensureYdotoold(): Promise<void> {
    const caps = this.capabilities();
    if (!caps.input) {
      throw new Error(caps.inputDetail || 'Input (ydotool) is unavailable on this system.');
    }
    const pgrep = await run('pgrep', ['ydotoold'], 3000);
    if (pgrep.code === 0 && pgrep.stdout.trim()) {
      return; // already running
    }
    this.startYdotooldDetached();
    await this.waitForSocket(5000);
  }

  /**
   * Start ydotoold in the background. We detach it ourselves instead of
   * relying on the `--daemon` flag (which only exists in ydotool >= 1.1.0),
   * so this works across versions: the daemon is reparented to init and keeps
   * running after this call returns.
   */
  private startYdotooldDetached(): void {
    const child = spawn('ydotoold', [], { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // ENOENT etc. — the next ydotool command surfaces a clear error.
    });
    child.unref();
  }

  private async waitForSocket(timeoutMs: number): Promise<void> {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const socket = path.join(
      process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`,
      '.ydotool_socket'
    );
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (fs.existsSync(socket)) return;
      await sleep(100);
    }
    // Don't throw here — the next ydotool command will fail with a clear error.
  }

  private checkYdotool(r: RunResult, op: string): void {
    if (r.code === 0) return;
    const err = (r.stderr || r.stdout).trim();
    if (/uinput|permission|denied|socket|no such file/i.test(err)) {
      const detail = this.capabilities().inputDetail ?? '';
      throw new Error(`ydotool ${op} failed: ${err}. ${detail}`.trim());
    }
    throw new Error(`ydotool ${op} failed (exit ${r.code}): ${err || 'no output'}`);
  }
}
