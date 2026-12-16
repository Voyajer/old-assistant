// Timers: named countdowns / reminders.
//
// A dedicated module that owns the timer lifecycle so the timer_* tools and the
// startup/quit wiring stay thin:
//  - set / list / cancel (called from the timer_* tools in tools/timers.ts)
//  - persistence to Storage.timersPath (timers.json) — survives restarts
//  - re-arm on startup: not-yet-fired timers are re-armed; a timer that was due
//    while the app was closed fires promptly (flagged `missed`) instead of being
//    silently dropped
//  - auto-trigger: when a timer fires, `deps.onFire(timer, missed)` is called.
//    The caller (index.ts) decides whether to run a task (agent idle) or queue
//    via the agent inbox (agent busy), and emits the `timer-fired` UIEvent.
//
// Recurring timers (recurringMs set) re-arm themselves after firing; one-shot
// timers are removed after firing.

import * as fs from 'fs';
import { Storage } from './storage';

/** A single named countdown / reminder. */
export interface TimerEntry {
  /** 'timer-<base36ts>-<rand>' */
  id: string;
  /** Human-readable name (e.g. "standup"). */
  name: string;
  /**
   * The projectId of the chat that created this timer. Timers are app-global
   * but OWNERSHIP is per-chat: when it fires, index.ts routes the fired prompt
   * + linked-task side effects to a chat with THIS projectId (the active chat
   * if it matches, else any open chat in the same project, else the active
   * chat as fallback). Entries persisted before this field existed load as
   * `undefined` and keep the old "fire into the active chat" behavior.
   */
  projectId?: string;
  /** Epoch ms when the timer fires. */
  firesAt: number;
  /** Optional recurring interval in ms. When set, the timer re-arms after firing. */
  recurringMs?: number;
  /** Optional task id the timer is tied to (the fired message references it). */
  taskId?: string;
  /**
   * D5 (item 13): when true, the linked task is marked done automatically
   * when the timer fires (the fired message notes it).
   */
  markDoneOnFire?: boolean;
  /** The message delivered when the timer fires (may be empty). */
  message: string;
  /** Epoch ms when the timer was created. */
  createdAt: number;
}

export interface TimerStoreDeps {
  /**
   * Called when a timer fires. `missed` is true when the timer was due while
   * the app was closed and fired promptly on startup. The caller (index.ts)
   * builds the message, emits the `timer-fired` UIEvent, and triggers the
   * agent (runTask when idle, enqueueInboxMessage when busy).
   */
  onFire: (timer: TimerEntry, missed: boolean) => void;
}

let idCounter = 0;

/** Generate a fresh timer id. */
function nextTimerId(): string {
  return 'timer-' + Date.now().toString(36) + '-' + (++idCounter).toString(36) + Math.random().toString(36).slice(2, 6);
}

/**
 * Item 13: format an epoch ms as LOCAL time (not UTC/ISO) for user-facing
 * surfaces. Same-day times render as "HH:MM"; times on another day include the
 * date ("Mon Nov 17, 05:07"). Used by the timer_* tools and the index.ts
 * fire handler; agent-facing precision (the exact epoch) is kept separately.
 */
export function formatLocalTime(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  if (sameDay) return time;
  const date = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  return `${date}, ${time}`;
}

export class TimerStore {
  private timers = new Map<string, TimerEntry>();
  private handles = new Map<string, NodeJS.Timeout>();
  private started = false;

  constructor(private deps: TimerStoreDeps) {}

  /**
   * Load persisted timers and arm them. Call once at startup (after the agent
   * exists, so onFire can reach it). Not-yet-fired timers are re-armed; a timer
   * already due (missed while closed) fires promptly with `missed: true`.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.load();
    const now = Date.now();
    for (const t of [...this.timers.values()]) {
      if (t.firesAt <= now) {
        this.fire(t, true);
      } else {
        this.arm(t);
      }
    }
  }

  /** Stop all pending timers and clear handles. Call on quit. */
  stop(): void {
    for (const h of this.handles.values()) clearTimeout(h);
    this.handles.clear();
    this.started = false;
  }

  /** Create a timer and arm it. Returns the created entry. */
  set(
    name: string,
    delaySeconds: number,
    recurringSeconds: number | undefined,
    taskId: string | undefined,
    message: string,
    markDoneOnFire?: boolean,
    projectId?: string
  ): TimerEntry {
    const entry: TimerEntry = {
      id: nextTimerId(),
      name,
      // Per-chat ownership: the firing is routed to a chat in this project.
      projectId: projectId || undefined,
      firesAt: Date.now() + Math.max(0, delaySeconds) * 1000,
      recurringMs: recurringSeconds && recurringSeconds > 0 ? recurringSeconds * 1000 : undefined,
      taskId: taskId || undefined,
      message: message ?? '',
      // D5 (item 13): defaults to false — old persisted entries without the
      // field load as `undefined`, which behaves identically.
      markDoneOnFire: markDoneOnFire === true ? true : undefined,
      createdAt: Date.now(),
    };
    this.timers.set(entry.id, entry);
    this.persist();
    this.arm(entry);
    return entry;
  }

  /** All timers, soonest-firing first. */
  list(): TimerEntry[] {
    return [...this.timers.values()].sort((a, b) => a.firesAt - b.firesAt);
  }

  /** Look up a timer by id. */
  get(id: string): TimerEntry | undefined {
    return this.timers.get(id);
  }

  /** Cancel a timer by id. Returns true if it existed. */
  cancel(id: string): boolean {
    if (!this.timers.has(id)) return false;
    this.timers.delete(id);
    const h = this.handles.get(id);
    if (h) {
      clearTimeout(h);
      this.handles.delete(id);
    }
    this.persist();
    return true;
  }

  /** Schedule (or reschedule) a timer's fire. */
  private arm(t: TimerEntry): void {
    const existing = this.handles.get(t.id);
    if (existing) clearTimeout(existing);
    const delay = Math.max(0, t.firesAt - Date.now());
    const h = setTimeout(() => {
      this.handles.delete(t.id);
      this.fire(t, false);
    }, delay);
    this.handles.set(t.id, h);
  }

  /** Fire a timer: re-arm (recurring) or remove (one-shot), then notify. */
  private fire(t: TimerEntry, missed: boolean): void {
    const h = this.handles.get(t.id);
    if (h) {
      clearTimeout(h);
      this.handles.delete(t.id);
    }
    if (t.recurringMs) {
      // Re-arm: the next fire is now + the interval (re-arms after firing).
      t.firesAt = Date.now() + t.recurringMs;
      this.persist();
      this.arm(t);
    } else {
      this.timers.delete(t.id);
      this.persist();
    }
    this.deps.onFire(t, missed);
  }

  /** Load timers from timers.json (no-op on first run / corrupt file). */
  private load(): void {
    try {
      const raw = fs.readFileSync(Storage.timersPath, 'utf8');
      const arr = JSON.parse(raw) as TimerEntry[];
      if (Array.isArray(arr)) {
        for (const t of arr) {
          if (t && typeof t.id === 'string' && typeof t.firesAt === 'number' && typeof t.name === 'string') {
            this.timers.set(t.id, t);
          }
        }
      }
    } catch {
      /* no file yet (first run) or unreadable — start empty */
    }
  }

  /** Persist all timers to timers.json. */
  private persist(): void {
    try {
      fs.writeFileSync(Storage.timersPath, JSON.stringify([...this.timers.values()], null, 2));
    } catch (e) {
      console.warn('[timers] could not persist timers:', (e as Error).message);
    }
  }
}
