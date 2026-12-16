import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import { CompositorKind, DisplayBackend } from '../shared/types';

/**
 * M5: system context collector.
 *
 * Collects a compact, factual snapshot of the machine (OS, kernel, CPU, RAM,
 * disk, display, package manager, user) once at app startup and caches it —
 * the system doesn't change mid-session. The rendered text block is appended
 * to the system prompt so the LLM knows what machine it is controlling without
 * running discovery commands every session.
 *
 * Every external command runs through child_process with a hard timeout
 * (2-5s). If a command fails or times out, that field is simply omitted —
 * collection never throws. Collection is async and cached: the app does not
 * wait for it to become ready; the system prompt includes the block as soon
 * as it is available (a task started before collection finishes just gets the
 * base prompt, which is fine).
 */

const FAST_TIMEOUT_MS = 2_000;
const CMD_TIMEOUT_MS = 5_000;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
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

export interface SystemInfo {
  /** PRETTY_NAME (or NAME) from /etc/os-release, e.g. "Arch Linux". */
  os?: string;
  /** VERSION from /etc/os-release (absent on rolling releases). */
  osVersion?: string;
  /** Kernel release, e.g. "7.2.11-1-cachyos". */
  kernel?: string;
  /** Machine architecture, e.g. "x86_64". */
  arch?: string;
  /** CPU model name from /proc/cpuinfo. */
  cpuModel?: string;
  /** Logical core count (nproc). */
  cpuCores?: number;
  /** Total RAM in GB (rounded). */
  ramGb?: number;
  /** Root filesystem size as reported by `df -h /` (e.g. "1.8T"). */
  diskTotal?: string;
  /** Root filesystem free space as reported by `df -h /` (e.g. "142G"). */
  diskFree?: string;
  /** Detected compositor (from the DisplayBackend). */
  compositor?: CompositorKind;
  /** XDG_SESSION_TYPE, e.g. "wayland" or "x11". */
  sessionType?: string;
  /** Total desktop resolution from xrandr, e.g. "7680x2160". */
  resolution?: string;
  /** Detected package manager: "dnf" | "apt" | "pacman". */
  packageManager?: string;
  /** Installed package count (approximate). */
  packageCount?: number;
  /** Command the LLM can use to list installed packages. */
  packageQuery?: string;
  /** Current user name. */
  user?: string;
  /** Home directory. */
  home?: string;
  /** Login shell. */
  shell?: string;
}

// --- collectors (each returns a partial; none of them throw) ---------------

async function collectUname(): Promise<Partial<SystemInfo>> {
  const r = await run('uname', ['-a'], FAST_TIMEOUT_MS);
  if (r.code !== 0) return {};
  // "Linux host 7.2.11-1-cachyos #1 SMP ... x86_64 GNU/Linux"
  const parts = r.stdout.trim().split(/\s+/);
  if (parts.length < 3) return {};
  return { kernel: parts[2], arch: parts[parts.length - 2] };
}

function collectOsRelease(): Partial<SystemInfo> {
  try {
    const raw = fs.readFileSync('/etc/os-release', 'utf8');
    const kv: Record<string, string> = {};
    for (const line of raw.split('\n')) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m) kv[m[1]] = m[2].replace(/^"|"$/g, '');
    }
    return { os: kv.PRETTY_NAME || kv.NAME, osVersion: kv.VERSION };
  } catch {
    return {};
  }
}

async function collectCpu(): Promise<Partial<SystemInfo>> {
  let model: string | undefined;
  try {
    const raw = fs.readFileSync('/proc/cpuinfo', 'utf8');
    const m = raw.match(/^model name\s*:\s*(.+)$/m);
    if (m) model = m[1].trim();
  } catch {
    // not Linux (or /proc unavailable) — model stays undefined
  }
  const r = await run('nproc', [], FAST_TIMEOUT_MS);
  const cores = r.code === 0 ? parseInt(r.stdout.trim(), 10) : NaN;
  return { cpuModel: model, cpuCores: Number.isFinite(cores) ? cores : undefined };
}

function collectRam(): Partial<SystemInfo> {
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf8');
    const m = raw.match(/^MemTotal:\s+(\d+)\s+kB/m);
    if (!m) return {};
    return { ramGb: Math.round(parseInt(m[1], 10) / 1024 / 1024) };
  } catch {
    return {};
  }
}

async function collectDisk(): Promise<Partial<SystemInfo>> {
  const r = await run('df', ['-h', '/'], FAST_TIMEOUT_MS);
  if (r.code !== 0) return {};
  const lines = r.stdout.trim().split('\n');
  const last = lines[lines.length - 1]?.split(/\s+/);
  if (!last || last.length < 4) return {};
  return { diskTotal: last[1], diskFree: last[3] };
}

/** Fallback compositor detection from env (used when no DisplayBackend is passed). */
function detectCompositorFromEnv(): CompositorKind {
  const desktop = (process.env.XDG_CURRENT_DESKTOP || '').toLowerCase();
  if (desktop.includes('gnome')) return 'gnome';
  if (desktop.includes('kde') || desktop.includes('plasma')) return 'kde';
  if (/(sway|hyprland|labwc|river|wayfire)/.test(desktop)) return 'wlroots';
  return 'unknown';
}

async function collectDisplay(display?: DisplayBackend): Promise<Partial<SystemInfo>> {
  const compositor: CompositorKind = display ? display.type() : detectCompositorFromEnv();
  const session = (process.env.XDG_SESSION_TYPE || '').toLowerCase();
  // xrandr works on Wayland via Xwayland (it prints a warning to stderr but
  // still reports the current resolution). If it is unavailable, we simply
  // omit the resolution and keep the compositor.
  const r = await run('xrandr', [], CMD_TIMEOUT_MS);
  let resolution: string | undefined;
  if (r.code === 0) {
    const m = r.stdout.match(/current\s+(\d+)\s*x\s*(\d+)/);
    if (m) resolution = `${m[1]}x${m[2]}`;
  }
  return { compositor, sessionType: session || undefined, resolution };
}

const PKG_MANAGERS: { name: string; bin: string; countCmd: [string, string[]]; query: string }[] = [
  { name: 'dnf', bin: 'dnf', countCmd: ['rpm', ['-qa']], query: 'dnf list installed' },
  { name: 'apt', bin: 'apt', countCmd: ['dpkg', ['-l']], query: 'apt list --installed' },
  { name: 'pacman', bin: 'pacman', countCmd: ['pacman', ['-Q']], query: 'pacman -Q' },
];

/** Is a binary on PATH? (no external `which` dependency) */
function hasBinary(cmd: string): boolean {
  const dirs = (process.env.PATH || '').split(':');
  for (const d of dirs) {
    if (!d) continue;
    try {
      fs.accessSync(`${d}/${cmd}`, fs.constants.X_OK);
      return true;
    } catch {
      /* keep looking */
    }
  }
  return false;
}

async function collectPackages(): Promise<Partial<SystemInfo>> {
  for (const pm of PKG_MANAGERS) {
    if (!hasBinary(pm.bin)) continue;
    const r = await run(pm.countCmd[0], pm.countCmd[1], CMD_TIMEOUT_MS);
    if (r.code !== 0) continue;
    const count = r.stdout.split('\n').filter((l) => l.trim()).length;
    return { packageManager: pm.name, packageCount: count, packageQuery: pm.query };
  }
  return {};
}

function collectUser(): Partial<SystemInfo> {
  try {
    const u = os.userInfo();
    return { user: u.username, home: u.homedir, shell: u.shell ?? undefined };
  } catch {
    return {};
  }
}

// --- public API -------------------------------------------------------------

/**
 * Collect the full system snapshot. All collectors run in parallel; each
 * failure is swallowed (the field is omitted). Never rejects.
 */
export async function collectSystemInfo(display?: DisplayBackend): Promise<SystemInfo> {
  const safe = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch {
      return {} as T;
    }
  };
  const [uname, cpu, disk, displayInfo, packages] = await Promise.all([
    safe(collectUname),
    safe(collectCpu),
    safe(collectDisk),
    safe(() => collectDisplay(display)),
    safe(collectPackages),
  ]);
  return {
    ...collectOsRelease(),
    ...collectRam(),
    ...collectUser(),
    ...uname,
    ...cpu,
    ...disk,
    ...displayInfo,
    ...packages,
  };
}

const COMPOSITOR_NAMES: Record<CompositorKind, string> = {
  kde: 'KDE Plasma',
  gnome: 'GNOME',
  wlroots: 'wlroots',
  unknown: 'unknown compositor',
};

/**
 * Render the compact, LLM-friendly text block (target < 1500 chars).
 * Fields that could not be collected are omitted.
 */
export function renderSystemContext(info: SystemInfo): string {
  const lines: string[] = ['SYSTEM CONTEXT'];
  if (info.os) {
    lines.push(
      `OS: ${info.os}${info.osVersion ? ` ${info.osVersion}` : ''}` +
        `${info.packageManager ? ` (${info.packageManager})` : ''}`
    );
  }
  if (info.kernel) lines.push(`Kernel: ${info.kernel}${info.arch ? ` ${info.arch}` : ''}`);
  if (info.cpuModel) {
    lines.push(`CPU: ${info.cpuModel}${info.cpuCores ? ` (${info.cpuCores} threads)` : ''}`);
  }
  if (info.ramGb) lines.push(`RAM: ${info.ramGb} GB`);
  if (info.diskTotal) lines.push(`Disk: ${info.diskTotal} total, ${info.diskFree ?? '?'} free (/)`);
  if (info.compositor) {
    const session =
      info.sessionType === 'wayland' ? 'Wayland' : info.sessionType === 'x11' ? 'X11' : '';
    lines.push(
      `Display: ${COMPOSITOR_NAMES[info.compositor]}` +
        `${session ? ` (${session})` : ''}${info.resolution ? `, ${info.resolution}` : ''}`
    );
  }
  if (info.user) {
    lines.push(`User: ${info.user} (home: ${info.home ?? '?'}, shell: ${info.shell ?? '?'})`);
  }
  if (info.packageCount) {
    lines.push(
      `Packages: ~${info.packageCount} installed (query with: ${info.packageQuery ?? 'package manager list'})`
    );
  }
  return lines.join('\n');
}

let cachedInfo: SystemInfo | null = null;
let readyPromise: Promise<SystemInfo> | null = null;

/**
 * Start collection once (cached). Call at app startup without awaiting — the
 * app must not delay becoming ready. Resolves with the collected snapshot.
 */
export function initSystemInfo(display?: DisplayBackend): Promise<SystemInfo> {
  if (!readyPromise) {
    readyPromise = collectSystemInfo(display).then((info) => {
      cachedInfo = info;
      return info;
    });
  }
  return readyPromise;
}

/**
 * Synchronous accessor for the system prompt builder: returns the rendered
 * block once collection has finished, or '' until then (the prompt then just
 * contains the base instructions).
 */
export function getSystemContext(): string {
  return cachedInfo ? renderSystemContext(cachedInfo) : '';
}
