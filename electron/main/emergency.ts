import { globalShortcut } from 'electron';
import { AppConfig } from './config';
import { RawUIEvent } from '../shared/types';

/**
 * M4: Emergency stop.
 *
 * A single `emergencyStop()` (exposed as `stop()`) is the one place that
 * halts the agent no matter what it is doing:
 *   1. sets the StopFlag (the agent loop checks it at every boundary),
 *   2. aborts the in-flight LLM HTTP request (AbortController),
 *   3. kills any in-flight display command (ydotool/grim/portal),
 *   4. resolves every pending approval as 'deny' (so a loop suspended on an
 *      approval gate cannot resume and continue),
 *   5. reports task-done('stopped') if a task was running, and
 *   6. emits a distinct `emergency-stop` UI event so the renderer can flash a
 *      prominent banner.
 *
 * It is wired to a global hotkey (works even if the UI is frozen) and to the
 * in-UI Stop button (same code path).
 *
 * The hotkey is registered via Electron's `globalShortcut`. On KDE/Wayland
 * this goes through the xdg-desktop-portal global-shortcut protocol. We verify
 * registration at runtime with `isRegistered()` and fall back through a small
 * candidate list; if none register we tell the user the in-UI Stop button
 * still works.
 */

/** Hooks the host (index.ts) provides so this module stays decoupled/testable. */
export interface EmergencyStopHooks {
  /** Set the agent's StopFlag. */
  setStopFlag: () => void;
  /** Abort the in-flight LLM request. */
  interrupt: () => void;
  /** Kill in-flight display commands. Returns the number of processes killed. */
  cancelDisplay: () => number;
  /** Resolve all pending approvals as 'deny'. Returns the number resolved. */
  denyPendingApprovals: () => number;
  /** True if a task is currently running. */
  isTaskRunning: () => boolean;
  /** Report task-done('stopped') (deduped against the agent's own report). */
  reportTaskStopped: () => void;
  /** Emit a UI event to the renderer. */
  emit: (e: RawUIEvent) => void;
}

/**
 * Candidate hotkeys tried in order. The configured hotkey is always tried
 * first; these are the fallbacks if it fails to register (e.g. the portal
 * rejects it or it is already taken by the compositor).
 */
const FALLBACK_HOTKEYS = [
  'CommandOrControl+Shift+Escape',
  'Super+Escape',
  'CommandOrControl+Alt+Escape',
];

/** Ignore a second stop() within this window (hotkey + button double-fire). */
const DEBOUNCE_MS = 500;

function ts(): string {
  return new Date().toISOString();
}

export class EmergencyStop {
  private hooks: EmergencyStopHooks;
  private registered: string | null = null;
  private lastStopAt = 0;

  constructor(hooks: EmergencyStopHooks) {
    this.hooks = hooks;
  }

  /** The hotkey currently registered, or null if none could be registered. */
  get activeHotkey(): string | null {
    return this.registered;
  }

  /**
   * Register the emergency-stop hotkey. Tries the configured hotkey first,
   * then the fallback candidates. Returns the hotkey that registered, or null
   * if none could be registered (a `log` UI event is emitted in that case).
   */
  register(config: AppConfig): string | null {
    this.unregister();
    const configured = (config.emergency?.hotkey || '').trim();
    const candidates = [configured, ...FALLBACK_HOTKEYS].filter(
      (h, i, a) => h.length > 0 && a.indexOf(h) === i
    );

    for (const hotkey of candidates) {
      let ok = false;
      try {
        ok = globalShortcut.register(hotkey, () => this.stop());
      } catch (e: any) {
        console.warn(`[${ts()}] [emergency] register threw for "${hotkey}": ${e?.message ?? e}`);
        continue;
      }
      // Runtime verification is required: isRegistered() is the source of truth.
      const verified = ok && globalShortcut.isRegistered(hotkey);
      if (verified) {
        this.registered = hotkey;
        console.log(`[${ts()}] [emergency] hotkey registered: ${hotkey} (isRegistered=true)`);
        return hotkey;
      }
      console.warn(
        `[${ts()}] [emergency] hotkey registration failed: ${hotkey} (isRegistered=${verified})`
      );
      if (ok) globalShortcut.unregister(hotkey);
    }

    console.error(`[${ts()}] [emergency] no emergency-stop hotkey could be registered`);
    this.hooks.emit({
      type: 'log',
      level: 'warn',
      message:
        'Emergency-stop hotkey is unavailable on this system (global shortcut registration ' +
        'failed for all candidates). The in-UI Stop button still works.',
    });
    return null;
  }

  /** Unregister the current hotkey (called on quit / before re-registering). */
  unregister(): void {
    if (this.registered) {
      try {
        globalShortcut.unregister(this.registered);
      } catch {
        // ignore
      }
      this.registered = null;
    }
  }

  /**
   * The emergency stop. Idempotent within a short debounce window. Safe to
   * call when nothing is running (it still flashes the banner).
   */
  stop(): void {
    const now = Date.now();
    if (now - this.lastStopAt < DEBOUNCE_MS) return;
    this.lastStopAt = now;

    const running = this.hooks.isTaskRunning();
    this.hooks.setStopFlag();
    this.hooks.interrupt();
    const killed = this.hooks.cancelDisplay();
    const denied = this.hooks.denyPendingApprovals();

    console.log(
      `[${ts()}] [emergency] EMERGENCY STOP ` +
        `(task running: ${running}, in-flight procs killed: ${killed}, approvals denied: ${denied})`
    );

    if (running) this.hooks.reportTaskStopped();
    this.hooks.emit({ type: 'emergency-stop' });
  }
}
