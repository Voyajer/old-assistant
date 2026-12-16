// Timers: named countdowns / reminders.
//
// Registered in createAgent() (index.ts), following the factory pattern of
// tools/chats.ts + tools/tasks.ts. All are approval: 'none' (low-risk) with
// strict JSON schemas (additionalProperties: false).
//
//   timer_set(name, delay_seconds, recurring_seconds?, task_id?, mark_done_on_fire?, message?) -> {id, fires_at}
//   timer_list() -> rendered list (name, local fire time, time remaining, recurring?, linked task, id)
//   timer_cancel(id) -> {ok}
//
// Behavior:
//  - Named countdowns/reminders. `delay_seconds` is the countdown; an optional
//    `recurring_seconds` makes it re-arm after each fire.
//  - `task_id` optionally ties the timer to a task (the fired message references
//    the task's title + id; timer_list shows the linked task).
//  - Persistence + re-arm + missed-while-closed handling live in the TimerStore
//    (timers.ts); the auto-trigger (runTask when idle, enqueueInboxMessage when
//    busy) is wired in index.ts via the store's onFire callback.
//  - timer_list renders each timer with its time remaining (fires_at - now).

import { Task, Tool } from '../../shared/types';
import { TaskStore } from '../tasks';
import { TimerEntry, TimerStore, formatLocalTime } from '../timers';

export interface TimerToolsDeps {
  /** The timer store (data source + persistence + arming). */
  store: TimerStore;
  /** The task store (to resolve a linked task's title for the fired message). */
  tasks: TaskStore;
  /** Resolve the projectId the tools operate on (the current main chat's). */
  getProjectId: () => string;
}

/** A tool result: plain text content, flagged as an error when `error`. */
function result(content: string, error?: string): { content: string; isError?: boolean } {
  return error ? { content: error, isError: true } : { content };
}

/** Human-readable remaining time (e.g. "2m 05s", "1h 03m", "45s"). */
function formatRemaining(ms: number): string {
  if (ms <= 0) return 'now';
  const totalSec = Math.ceil(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

/** Look up a task by id in the project (for the linked-task label). */
function findTask(tasks: TaskStore, projectId: string, id: string | undefined): Task | undefined {
  if (!projectId || !id) return undefined;
  return tasks.load(projectId).tasks.find((t) => t.id === id);
}

/** Build the timer_set / timer_list / timer_cancel tools. */
export function createTimerTools(deps: TimerToolsDeps): {
  timerSetTool: Tool;
  timerListTool: Tool;
  timerCancelTool: Tool;
} {
  const { store, tasks } = deps;

  const timerSetTool: Tool = {
    name: 'timer_set',
    description:
      'Set a named countdown/reminder. `delay_seconds` is how long until it fires; ' +
      'an optional `recurring_seconds` makes it re-fire on that interval (re-arms after each fire). ' +
      'Optionally tie it to a task with `task_id` (the fired message references the task) and/or a `message`. ' +
      '`mark_done_on_fire` (default false): when true AND task_id is set, the linked task is automatically ' +
      'marked done when the timer fires. When it fires, the assistant is triggered with the message ' +
      '(queued if the assistant is busy). Returns {id, fires_at} — the id is for YOU to use with ' +
      'timer_cancel/timer_list; never show raw ids to the user. Use timer_list to see pending timers.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short name for the timer (e.g. "standup", "water plants").' },
        delay_seconds: { type: 'number', description: 'Seconds until the timer fires (>= 1).' },
        recurring_seconds: {
          type: 'number',
          description: 'Optional: re-fire on this interval (seconds) after each fire. Omit for a one-shot timer.',
        },
        task_id: { type: 'string', description: 'Optional task id (from task_list) to tie the timer to.' },
        mark_done_on_fire: {
          type: 'boolean',
          description:
            'Optional (default false): when true and task_id is set, automatically mark that task done when the timer fires.',
        },
        message: { type: 'string', description: 'Optional message delivered when the timer fires.' },
      },
      required: ['name', 'delay_seconds'],
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: {
      name?: string;
      delay_seconds?: number;
      recurring_seconds?: number;
      task_id?: string;
      mark_done_on_fire?: boolean;
      message?: string;
    }): Promise<{ content: string; isError?: boolean }> {
      const name = input?.name;
      const delay = input?.delay_seconds;
      if (!name || typeof name !== 'string' || !name.trim()) {
        return result('', 'timer_set requires a "name".');
      }
      if (typeof delay !== 'number' || !isFinite(delay) || delay < 1) {
        return result('', 'timer_set requires "delay_seconds" (a number >= 1).');
      }
      const recurring = input?.recurring_seconds;
      if (recurring !== undefined && (typeof recurring !== 'number' || !isFinite(recurring) || recurring < 1)) {
        return result('', '"recurring_seconds" must be a number >= 1 when provided.');
      }
      // Validate the linked task (if given) so the fired message can reference it.
      const taskId = input?.task_id;
      if (taskId) {
        const task = findTask(tasks, deps.getProjectId(), taskId);
        if (!task) return result('', `No task with id "${taskId}" in the current project.`);
      }
      const markDoneOnFire = input?.mark_done_on_fire === true;
      // Per-chat ownership: stamp THIS chat's projectId so the fire is routed
      // back to a chat in this project (index.ts onFire), not whatever chat
      // happens to be active.
      const entry = store.set(
        name.trim(),
        delay,
        recurring,
        taskId,
        input?.message ?? '',
        markDoneOnFire,
        deps.getProjectId()
      );
      // Item 13: local time for user-facing surfaces (the renderer shows this
      // text verbatim in the tool-result bubble). The id is AGENT-facing (item
      // 25/D13) — the renderer strips timer-… tokens before it reaches the user.
      return result(
        `Timer "${entry.name}" set — fires at ${formatLocalTime(entry.firesAt)} ` +
          `(in ${formatRemaining(entry.firesAt - Date.now())})` +
          `${entry.recurringMs ? `, recurring every ${entry.recurringMs / 1000}s` : ''}` +
          `${markDoneOnFire && entry.taskId ? ', linked task will be marked done when it fires' : ''}. ` +
          `id: ${entry.id}`
      );
    },
  };

  const timerListTool: Tool = {
    name: 'timer_list',
    description:
      'Lists all pending timers with their name, local fire time, time remaining, recurring interval (if any), ' +
      'linked task (if any), and the timer id. Use this to check what is scheduled before setting or cancelling a timer.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    approval: 'none',
    async execute(): Promise<{ content: string }> {
      const timers = store.list();
      if (timers.length === 0) {
        return { content: 'No pending timers.' };
      }
      const now = Date.now();
      const projectId = deps.getProjectId();
      // Item 13: local time rendering; item 25/D13: ids are AGENT-facing (the
      // renderer strips timer-… tokens from the user-facing bubble).
      const lines = timers.map((t: TimerEntry) => {
        const remaining = formatRemaining(t.firesAt - now);
        const recurring = t.recurringMs ? `, every ${t.recurringMs / 1000}s` : '';
        const task = findTask(tasks, projectId, t.taskId);
        const linked = task
          ? `, task: ${task.title} (${task.id})${t.markDoneOnFire ? ' [auto-done on fire]' : ''}`
          : t.taskId
            ? `, task: (unknown ${t.taskId})`
            : '';
        return `- ${t.name}: fires at ${formatLocalTime(t.firesAt)} (${remaining} remaining)${recurring}${linked} — id: ${t.id}`;
      });
      return {
        content: `Pending timers (${timers.length}), soonest first:\n${lines.join('\n')}`,
      };
    },
  };

  const timerCancelTool: Tool = {
    name: 'timer_cancel',
    description:
      'Cancels a pending timer by id (see timer_list). Returns {ok}. Use this to remove a timer that is no longer needed.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The timer id (from timer_set or timer_list).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: { id?: string }): Promise<{ content: string; isError?: boolean }> {
      const id = input?.id;
      if (!id || typeof id !== 'string') {
        return result('', 'timer_cancel requires an "id".');
      }
      const ok = store.cancel(id);
      if (!ok) return result('', `No timer with id "${id}".`);
      return result(`Timer ${id} cancelled.`);
    },
  };

  return { timerSetTool, timerListTool, timerCancelTool };
}
