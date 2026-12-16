// Multi-agent (task system): the shared per-main-chat checklist.
//
// One JSON file per project (main-chat lineage) at `tasks/<projectId>.json`
// (see Storage.taskPath). The list is a FLAT array; array order = sibling
// order. The hierarchical display number (e.g. "1.1.2") is COMPUTED from
// array position — it is never stored — so siblings are always contiguous
// (1, 2, 3 — never 1, 3, 4) and renumbering on delete/move is automatic.
//
// Operations: add / done / undone / edit / move / del / clear / list /
// summary, plus a compact renderer for re-injection at the top of context
// after a chat rotation. Parent auto-derive: a parent with subtasks is
// 'done' only when
// ALL subtasks are 'done' (unless manuallySet); when a child changes, the
// ancestors are re-derived up the chain.
//
// The store is deliberately simple and synchronous (task files are small),
// matching chat-store.ts. All methods are safe to call before
// Storage.ensureDirs() has run (each write creates the dir).

import * as fs from 'fs';
import { Task, TaskList, TaskStatus } from '../shared/types';
import { Storage } from './storage';
import type { TimerStore } from './timers';

/** Maximum task nesting depth (top-level = 1). Default per the spec. */
export const TASK_MAX_DEPTH = 3;

/** The valid task statuses (used to validate/backfill loaded files). */
const TASK_STATUSES: TaskStatus[] = ['pending', 'in_progress', 'done', 'blocked'];

/** Cap on the number of checklist lines in the compact block (context safety). */
const MAX_COMPACT_LINES = 60;

/** Generate a fresh task id (timestamp + random suffix, filesystem-safe). */
function nextTaskId(): string {
  return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * The status glyph for rendering: `[ ]` pending, `[x]` done, `[~]`
 * in_progress, `[!]` blocked.
 */
export function statusGlyph(status: TaskStatus): string {
  switch (status) {
    case 'done':
      return '[x]';
    case 'in_progress':
      return '[~]';
    case 'blocked':
      return '[!]';
    default:
      return '[ ]';
  }
}

/**
 * Compute the hierarchical display numbers for a flat task array. Walks the
 * array in order, tracking a per-parent sibling counter, and produces "1",
 * "1.1", "1.1.2", … A child always appears after its parent in the array, so
 * the parent's number is already known when the child is numbered.
 *
 * Returns a Map of task id → number string.
 */
export function computeNumbers(tasks: Task[]): Map<string, string> {
  const nums = new Map<string, string>();
  const counters = new Map<string | null, number>(); // parent id (null = top) → next index
  for (const t of tasks) {
    const key = t.parent ?? null;
    const idx = (counters.get(key) ?? 0) + 1;
    counters.set(key, idx);
    const parentNum = t.parent ? nums.get(t.parent) : undefined;
    nums.set(t.id, parentNum ? `${parentNum}.${idx}` : String(idx));
  }
  return nums;
}

/** The depth of a task given its computed number ("1.1.2" → 3). */
function depthOf(num: string): number {
  return num.split('.').length;
}

/**
 * Render one checklist line: `<indent>- <glyph> <num>. <title> (id: X) (owner: Y)
 * (timer: timer-…)`. Indent is 2 spaces per level (top-level = 0). The owner
 * suffix is appended only when set. Item 25 (D13): the task id is appended only
 * when `showId` is true — agent-facing renderings (the task_list tool, the
 * system-prompt block) include it so the model can reference tasks; user-facing
 * renderings (the Tasks panel IPC) omit it. Item 13: `timerSuffixes` maps a task
 * id to a `(timer: …)` suffix — the ids of pending timers linked to that task —
 * appended only when provided (agent-facing renderings; the renderer strips
 * timer-… tokens from user-facing text, so the panel is safe either way).
 */
function renderLine(
  level: number,
  num: string,
  t: Task,
  showId = false,
  timerSuffixes?: Map<string, string>
): string {
  const id = showId ? ` (id: ${t.id})` : '';
  const owner = t.owner ? ` (owner: ${t.owner})` : '';
  const timers = timerSuffixes?.get(t.id) ?? '';
  return `${'  '.repeat(level)}- ${statusGlyph(t.status)} ${num}. ${t.title}${id}${owner}${timers}`;
}

/**
 * The task store: load / save / mutate the shared checklist for a project.
 *
 * Mutating methods (add/done/undone/edit/move/del/clear) each: load → mutate →
 * run parent auto-derive → save → return a small result object. They never
 * throw for expected failures (unknown id, depth exceeded, …) — they return
 * `{ error }` so the tool layer can surface a clear message to the model.
 */
export class TaskStore {
  /**
   * Item 13: the global timer store (app-wide, set once at startup). Used by
   * the agent-facing renderings (list/compact) to show each task's linked
   * pending timers — `(timer: timer-…)` suffixes. Optional; when unset (unit
   * tests, pre-wiring) no timer suffixes are rendered.
   */
  timerStore?: TimerStore;

  /**
   * Item 13: build the per-task `(timer: …)` suffixes from the pending timers
   * linked to tasks in this list. A task with several linked timers gets one
   * comma-separated entry per timer. Tasks with no linked timers get nothing.
   *
   * `mode`: 'agent' renders the timer IDS (the model needs them to cancel a
   * timer — item 25); 'user' renders the timer NAMES (item 25-timer/D13: ids
   * must never reach user-facing surfaces, so the Tasks panel shows names).
   */
  private linkedTimerSuffixes(projectId: string, mode: 'agent' | 'user'): Map<string, string> {
    const out = new Map<string, string>();
    const store = this.timerStore;
    if (!store) return out;
    const byTask = new Map<string, string[]>();
    for (const t of store.list()) {
      if (!t.taskId) continue;
      const arr = byTask.get(t.taskId) ?? [];
      arr.push(mode === 'agent' ? t.id : `"${t.name}"`);
      byTask.set(t.taskId, arr);
    }
    for (const [taskId, labels] of byTask) {
      out.set(taskId, ` (timer: ${labels.join(', ')})`);
    }
    return out;
  }

  /**
   * Load the task list for a project. Returns an empty list when the file is
   * missing or corrupt (a fresh project). Backfills/validates each task so a
   * hand-edited or older file is safe to use.
   */
  load(projectId: string): TaskList {
    const p = Storage.taskPath(projectId);
    try {
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, 'utf8');
        const list = JSON.parse(raw) as TaskList;
        if (list && Array.isArray(list.tasks)) {
          list.tasks = list.tasks.filter(
            (t) => t && typeof t.id === 'string' && typeof t.title === 'string'
          );
          for (const t of list.tasks) {
            if (!TASK_STATUSES.includes(t.status)) t.status = 'pending';
            t.parent = typeof t.parent === 'string' ? t.parent : null;
            t.createdAt = t.createdAt ?? t.updatedAt ?? Date.now();
            t.updatedAt = t.updatedAt ?? t.createdAt;
          }
          list.updatedAt = list.updatedAt ?? Date.now();
          return list;
        }
      }
    } catch (e) {
      console.warn(`[tasks] failed to load ${p}:`, (e as Error).message);
    }
    return { projectId, tasks: [], updatedAt: Date.now() };
  }

  /** Save the task list (atomic write: temp file + rename). */
  save(projectId: string, list: TaskList): void {
    list.updatedAt = Date.now();
    const p = Storage.taskPath(projectId);
    try {
      fs.mkdirSync(Storage.tasksDir, { recursive: true });
      const tmp = `${p}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, p);
    } catch (e) {
      console.warn(`[tasks] failed to save ${p}:`, (e as Error).message);
    }
  }

  /** Find a task by id in a list (undefined when absent). */
  private find(list: TaskList, id: string): Task | undefined {
    return list.tasks.find((t) => t.id === id);
  }

  /**
   * Re-derive the status of every ancestor of `changedId` (up to the root).
   * A parent (not manuallySet) becomes 'done' when ALL its subtasks are
   * 'done'; if it was 'done' but is no longer fully done, it reverts to
   * 'in_progress'. Parents with no subtasks are left untouched.
   */
  private deriveAncestors(list: TaskList, changedId: string): void {
    const byId = new Map(list.tasks.map((t) => [t.id, t]));
    let cur = byId.get(changedId);
    while (cur && cur.parent) {
      const parent = byId.get(cur.parent);
      if (!parent) break;
      if (!parent.manuallySet) {
        const children = list.tasks.filter((t) => t.parent === parent.id);
        if (children.length > 0) {
          const allDone = children.every((c) => c.status === 'done');
          if (allDone && parent.status !== 'done') {
            parent.status = 'done';
            parent.updatedAt = Date.now();
          } else if (!allDone && parent.status === 'done') {
            parent.status = 'in_progress';
            parent.updatedAt = Date.now();
          }
        }
      }
      cur = parent;
    }
  }

  /**
   * Append a new task (status 'pending'). `parent` (optional) is the parent
   * task's id; when given it must exist and the new task's depth must be ≤
   * TASK_MAX_DEPTH. The task is inserted after the parent's last child (or
   * right after the parent if it has none); a top-level task is appended at
   * the end. Returns `{ id, num }` on success or `{ error }` on failure.
   */
  add(
    projectId: string,
    title: string,
    parent?: string,
    note?: string,
    tags?: string[]
  ): { id: string; num: string } | { error: string } {
    const trimmed = (title ?? '').trim();
    if (!trimmed) {
      return { error: 'task_add requires a non-empty title.' };
    }
    const list = this.load(projectId);
    const now = Date.now();
    const id = nextTaskId();

    let insertAt = list.tasks.length; // default: append at the end (top-level)
    if (parent) {
      const parentTask = this.find(list, parent);
      if (!parentTask) {
        return { error: `Parent task "${parent}" not found. Use task_list to see valid ids.` };
      }
      // Depth check: the new task's depth = parent's depth + 1.
      const nums = computeNumbers(list.tasks);
      const parentNum = nums.get(parent);
      if (parentNum && depthOf(parentNum) >= TASK_MAX_DEPTH) {
        return {
          error: `Cannot add a subtask under "${parentTask.title}" (${parentNum}): max depth is ${TASK_MAX_DEPTH}.`,
        };
      }
      // Insert after the parent's last child, or right after the parent.
      let lastChildIdx = -1;
      for (let i = 0; i < list.tasks.length; i++) {
        if (list.tasks[i].parent === parent) lastChildIdx = i;
      }
      if (lastChildIdx === -1) {
        const parentIdx = list.tasks.findIndex((t) => t.id === parent);
        insertAt = parentIdx + 1;
      } else {
        insertAt = lastChildIdx + 1;
      }
    }

    const task: Task = {
      id,
      title: trimmed,
      status: 'pending',
      parent: parent ?? null,
      createdAt: now,
      updatedAt: now,
    };
    if (note && note.trim()) task.note = note.trim();
    if (tags && tags.length > 0) task.tags = tags.map((t) => String(t).trim()).filter(Boolean);

    list.tasks.splice(insertAt, 0, task);
    this.save(projectId, list);
    const num = computeNumbers(list.tasks).get(id) ?? '';
    return { id, num };
  }

  /**
   * Mark a task 'done', then re-derive its ancestors. Returns `{ ok, num }`
   * or `{ error }`.
   */
  done(projectId: string, id: string): { ok: boolean; num: string } | { error: string } {
    const list = this.load(projectId);
    const task = this.find(list, id);
    if (!task) return { error: `Task "${id}" not found. Use task_list to see valid ids.` };
    task.status = 'done';
    task.updatedAt = Date.now();
    this.deriveAncestors(list, id);
    this.save(projectId, list);
    const num = computeNumbers(list.tasks).get(id) ?? '';
    return { ok: true, num };
  }

  /**
   * Mark a task 'pending' (undo), then re-derive its ancestors (so any
   * auto-derived 'done' parent that is no longer fully done reverts).
   * Returns `{ ok, num }` or `{ error }`.
   */
  undone(projectId: string, id: string): { ok: boolean; num: string } | { error: string } {
    const list = this.load(projectId);
    const task = this.find(list, id);
    if (!task) return { error: `Task "${id}" not found. Use task_list to see valid ids.` };
    task.status = 'pending';
    task.updatedAt = Date.now();
    this.deriveAncestors(list, id);
    this.save(projectId, list);
    const num = computeNumbers(list.tasks).get(id) ?? '';
    return { ok: true, num };
  }

  /**
   * Update a task's fields (title/note/tags/status/owner). Setting `status`
   * marks the task `manuallySet` so parent auto-derive does not clobber it.
   * Returns `{ ok }` or `{ error }`.
   */
  edit(
    projectId: string,
    id: string,
    fields: { title?: string; note?: string; tags?: string[]; status?: TaskStatus; owner?: string }
  ): { ok: boolean } | { error: string } {
    const list = this.load(projectId);
    const task = this.find(list, id);
    if (!task) return { error: `Task "${id}" not found. Use task_list to see valid ids.` };

    if (fields.title !== undefined) {
      const t = fields.title.trim();
      if (!t) return { error: 'title cannot be empty.' };
      task.title = t;
    }
    if (fields.note !== undefined) {
      if (fields.note === null || fields.note.trim() === '') {
        delete task.note;
      } else {
        task.note = fields.note.trim();
      }
    }
    if (fields.tags !== undefined) {
      if (fields.tags === null || fields.tags.length === 0) {
        delete task.tags;
      } else {
        task.tags = fields.tags.map((t) => String(t).trim()).filter(Boolean);
      }
    }
    if (fields.owner !== undefined) {
      if (fields.owner === null || fields.owner.trim() === '') {
        delete task.owner;
      } else {
        task.owner = fields.owner.trim();
      }
    }
    if (fields.status !== undefined) {
      if (!TASK_STATUSES.includes(fields.status)) {
        return { error: `Invalid status "${fields.status}". Use one of: ${TASK_STATUSES.join(', ')}.` };
      }
      task.status = fields.status;
      task.manuallySet = true; // manual override — auto-derive must not clobber it
    }
    task.updatedAt = Date.now();
    this.deriveAncestors(list, id);
    this.save(projectId, list);
    return { ok: true };
  }

  /**
   * Collect the ids of a task and ALL of its descendants (its subtree), in
   * array order. Used by move (to relocate the whole subtree as a block) and
   * del (to remove it).
   */
  private collectSubtree(list: TaskList, id: string): string[] {
    const children = new Map<string | null, Task[]>();
    for (const t of list.tasks) {
      const key = t.parent ?? null;
      const arr = children.get(key) ?? [];
      arr.push(t);
      children.set(key, arr);
    }
    const out: string[] = [];
    const stack = [id];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const cur = stack.pop() as string;
      if (seen.has(cur)) continue;
      seen.add(cur);
      out.push(cur);
      for (const c of children.get(cur) ?? []) stack.push(c.id);
    }
    return out;
  }

  /**
   * Reorder a task within its siblings (the flat array). `before`/`after`
   * reference a SIBLING task id (same parent); cross-parent moves are
   * rejected. The task's ENTIRE subtree moves with it as a contiguous block,
   * so the parent-before-children invariant (which computeNumbers relies on)
   * is preserved. Returns `{ ok, num }` or `{ error }`.
   */
  move(
    projectId: string,
    id: string,
    before?: string,
    after?: string
  ): { ok: boolean; num: string } | { error: string } {
    if (before && after) {
      return { error: 'Provide only one of before/after, not both.' };
    }
    const ref = before ?? after;
    if (!ref) {
      return { error: 'Provide before (a sibling id) or after (a sibling id) to move the task.' };
    }
    const list = this.load(projectId);
    const task = this.find(list, id);
    if (!task) return { error: `Task "${id}" not found. Use task_list to see valid ids.` };
    const refTask = this.find(list, ref);
    if (!refTask) return { error: `Reference task "${ref}" not found. Use task_list to see valid ids.` };
    if (task.parent !== refTask.parent) {
      return {
        error: `Cannot move "${task.title}" relative to "${refTask.title}": they have different parents (moves are within siblings only).`,
      };
    }
    if (id === ref) {
      // Moving a task before/after itself is a no-op.
      const num = computeNumbers(list.tasks).get(id) ?? '';
      return { ok: true, num };
    }

    // Move the task's whole subtree as a contiguous block (preserves the
    // parent-before-children invariant). The reference is a sibling, so it is
    // never inside the subtree being moved.
    const subtreeIds = new Set(this.collectSubtree(list, id));
    const block = list.tasks.filter((t) => subtreeIds.has(t.id));
    list.tasks = list.tasks.filter((t) => !subtreeIds.has(t.id));
    const refIdx = list.tasks.findIndex((t) => t.id === ref);
    const insertAt = before ? refIdx : refIdx + 1;
    list.tasks.splice(insertAt, 0, ...block);
    task.updatedAt = Date.now();
    this.save(projectId, list);
    const num = computeNumbers(list.tasks).get(id) ?? '';
    return { ok: true, num };
  }

  /**
   * Remove a task AND its entire subtree. Siblings renumber contiguously
   * automatically (numbers are computed). Returns `{ ok }` or `{ error }`.
   */
  del(projectId: string, id: string): { ok: boolean } | { error: string } {
    const list = this.load(projectId);
    const task = this.find(list, id);
    if (!task) return { error: `Task "${id}" not found. Use task_list to see valid ids.` };

    // Remove the task and its entire subtree (the task + all descendants).
    const toDelete = new Set(this.collectSubtree(list, id));
    list.tasks = list.tasks.filter((t) => !toDelete.has(t.id));
    this.save(projectId, list);
    return { ok: true };
  }

  /**
   * Item 31: wipe the ENTIRE task list (every task + subtree). Returns
   * `{ ok, count }` with the number of removed tasks.
   */
  clear(projectId: string): { ok: boolean; count: number } {
    const list = this.load(projectId);
    const count = list.tasks.length;
    list.tasks = [];
    this.save(projectId, list);
    return { ok: true, count };
  }

  /**
   * Render the checklist. `filter` is optional: 'open' (not done), 'blocked',
   * or a tag (only tasks carrying that tag). Numbers are always computed from
   * the FULL list so they stay stable across filters. Returns the rendered
   * text (a friendly note when there is nothing to show). Item 25 (D13):
   * `showId` includes each task's id in the lines — true for agent-facing
   * output (the task_list tool), false for user-facing output (the Tasks
   * panel IPC).
   */
  list(projectId: string, filter?: string, showId = false): string {
    const list = this.load(projectId);
    if (list.tasks.length === 0) {
      return 'No tasks yet. Use task_add(title) to create the first one.';
    }
    const nums = computeNumbers(list.tasks);
    const depth = new Map<string, number>();
    for (const t of list.tasks) {
      const num = nums.get(t.id) ?? '1';
      depth.set(t.id, depthOf(num));
    }
    const matches = (t: Task): boolean => {
      if (!filter) return true;
      if (filter === 'open') return t.status !== 'done';
      if (filter === 'blocked') return t.status === 'blocked';
      return Array.isArray(t.tags) && t.tags.includes(filter);
    };
    const lines: string[] = [];
    // Item 13: linked-timer suffixes in BOTH modes — agent-facing (showId)
    // carries the timer ids; user-facing (the Tasks panel) carries the timer
    // NAMES, since ids must never reach the user (item 25-timer/D13).
    const timerSuffixes = this.linkedTimerSuffixes(projectId, showId ? 'agent' : 'user');
    for (const t of list.tasks) {
      if (!matches(t)) continue;
      lines.push(renderLine((depth.get(t.id) ?? 1) - 1, nums.get(t.id) ?? '', t, showId, timerSuffixes));
    }
    if (lines.length === 0) {
      return `No tasks match filter "${filter}".`;
    }
    return lines.join('\n');
  }

  /**
   * One-line progress summary, e.g. "5/9 done, 1 in progress, 1 blocked".
   * Pending tasks are implicit (total − done − in_progress − blocked).
   */
  summary(projectId: string): string {
    const list = this.load(projectId);
    const total = list.tasks.length;
    if (total === 0) return 'No tasks yet.';
    let done = 0;
    let inProgress = 0;
    let blocked = 0;
    for (const t of list.tasks) {
      if (t.status === 'done') done++;
      else if (t.status === 'in_progress') inProgress++;
      else if (t.status === 'blocked') blocked++;
    }
    const parts = [`${done}/${total} done`];
    if (inProgress > 0) parts.push(`${inProgress} in progress`);
    if (blocked > 0) parts.push(`${blocked} blocked`);
    return parts.join(', ');
  }

  /**
   * A compact block for re-injection at the top of context after a chat
   * rotation (so the assistant keeps working the same list). A short header
   * + the summary line + the checklist (capped at MAX_COMPACT_LINES). Returns
   * '' when the list is empty (nothing to inject). Item 25 (D13): this is
   * AGENT-facing (system prompt / context re-injection), so task ids are
   * included.
   */
  compact(projectId: string): string {
    const list = this.load(projectId);
    if (list.tasks.length === 0) return '';
    const nums = computeNumbers(list.tasks);
    const depth = new Map<string, number>();
    for (const t of list.tasks) {
      depth.set(t.id, depthOf(nums.get(t.id) ?? '1'));
    }
    const lines: string[] = [];
    // Item 13: agent-facing — include each task's linked pending timers (ids).
    const timerSuffixes = this.linkedTimerSuffixes(projectId, 'agent');
    for (const t of list.tasks) {
      if (lines.length >= MAX_COMPACT_LINES) {
        lines.push(`… (${list.tasks.length - MAX_COMPACT_LINES} more — call task_list for the full list)`);
        break;
      }
      lines.push(renderLine((depth.get(t.id) ?? 1) - 1, nums.get(t.id) ?? '', t, true, timerSuffixes));
    }
    return (
      `SHARED TASK LIST (shared across this chat's rotations — keep it current as you work on these tasks, and only when relevant):\n` +
      `${this.summary(projectId)}\n` +
      lines.join('\n')
    );
  }
}
