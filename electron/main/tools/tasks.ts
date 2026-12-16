// Multi-agent (task system): the 9 task_* tools.
//
// Registered in createAgent() (index.ts), following the exact factory pattern
// of tools/chats.ts: createTaskTools(deps) returns Tool objects with
// name/description/inputSchema/approval/execute. All are approval: 'none'
// (low-risk, shared-state edits) with strict JSON schemas
// (additionalProperties: false).
//
// Item 22 (D2): the tools operate on THIS chat's task list — the store is
// resolved lazily via deps.getTaskStore() (the runtime's per-chat TaskStore,
// re-pointed on a start_new_chat rotation), and the projectId via
// deps.getProjectId() (live). A start_new_chat TOOL rotation inherits the
// projectId (the list survives); a brand-new chat gets its own runtime/store/
// fresh projectId (clean empty list). Subagents spawned from the chat resolve
// the SAME store through their parent runtime, so parent + children share one
// list. Every mutation emits a `task-updated` UIEvent so the renderer's Tasks
// panel + in-chat checklist stay live.
//
//   task_add(title, parent?, note?, tags?) -> {id, num}
//   task_done(id) / task_undone(id)
//   task_edit(id, {title?, note?, tags?, status?, owner?})
//   task_move(id, before? | after?)
//   task_del(id)
//   task_list(filter?) -> rendered checklist
//   task_summary() -> one line, e.g. "5/9 done, 1 in progress, 1 blocked"
//   task_clear() -> wipes the whole list (item 31)

import { TaskStatus, Tool, RawUIEvent } from '../../shared/types';
import { TaskStore } from '../tasks';

export interface TaskToolsDeps {
  /**
   * Item 22 (D2): the per-chat task store, resolved LAZILY at execution time
   * (the runtime's own store — a start_new_chat rotation re-points it, and
   * subagents spawned from the chat resolve the same instance via their
   * parent runtime).
   */
  getTaskStore: () => TaskStore;
  /**
   * Resolve the projectId the tools operate on (live — a start_new_chat TOOL
   * rotation inherits it so the list survives; a brand-new chat resolves its
   * own fresh projectId → a clean empty list).
   */
  getProjectId: () => string;
  /** D1: the chat these tools operate on (stamped onto task-updated). */
  getChatId: () => string;
  /** Emit a UIEvent to the renderer (wired to index.ts's emit). */
  emit: (e: RawUIEvent) => void;
}

/**
 * Emit the `task-updated` UIEvent for a project (the renderer refreshes the
 * Tasks panel + any in-chat checklist). `summary` is the one-line progress so
 * the panel header can update without a second round-trip. `chatId` routes the
 * event to the right ChatView (D1: per-chat task lists).
 */
function emitTaskUpdated(deps: TaskToolsDeps, projectId: string): void {
  deps.emit({
    type: 'task-updated',
    chatId: deps.getChatId(),
    projectId,
    summary: deps.getTaskStore().summary(projectId),
  });
}

/** A tool result: plain text content, flagged as an error when `error`. */
function result(content: string, error?: string): { content: string; isError?: boolean } {
  return error ? { content: error, isError: true } : { content };
}

/** Build the 9 task_* tools (multi-agent task system). */
export function createTaskTools(deps: TaskToolsDeps): {
  taskAddTool: Tool;
  taskDoneTool: Tool;
  taskUndoneTool: Tool;
  taskEditTool: Tool;
  taskMoveTool: Tool;
  taskDelTool: Tool;
  taskListTool: Tool;
  taskSummaryTool: Tool;
  taskClearTool: Tool;
} {
  const taskAddTool: Tool = {
    name: 'task_add',
    description:
      'Adds a task to the shared checklist for this chat (the list survives chat rotations). ' +
      'Returns {id, num} where num is the hierarchical display number (e.g. "1" or "1.1"). ' +
      'Optionally pass parent (a task id from task_list) to nest it as a subtask (max depth 3), ' +
      'plus note and tags. Use this to break multi-step work into a checklist, then task_done(id) as items complete. ' +
      'TASKS SHOULD ONLY BE MADE WHEN MULTIPLE STEPS ARE REQUIRED TO COMPLETE THE REQUEST — ' +
      'simple one- or two-step requests do NOT need a task list; making one for trivial work wastes time.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short imperative title for the task.' },
        parent: {
          type: 'string',
          description: 'Optional parent task id (from task_list) to nest this task under it.',
        },
        note: { type: 'string', description: 'Optional longer note with context/details.' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional tags (e.g. ["research", "ui"]).',
        },
      },
      required: ['title'],
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: { title?: string; parent?: string; note?: string; tags?: string[] }): Promise<{ content: string; isError?: boolean }> {
      const projectId = deps.getProjectId();
      const res = deps.getTaskStore().add(projectId, input?.title ?? '', input?.parent, input?.note, input?.tags);
      if ('error' in res) return result('', res.error);
      emitTaskUpdated(deps, projectId);
      return result(`Added task ${res.num} (id ${res.id}).`);
    },
  };

  const taskDoneTool: Tool = {
    name: 'task_done',
    description:
      'Marks a task done (id from task_list). A parent auto-completes when all its subtasks are done. ' +
      'Call this as soon as a task is actually finished — the checklist is the shared progress dashboard.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The task id to mark done (from task_list).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: { id?: string }): Promise<{ content: string; isError?: boolean }> {
      const projectId = deps.getProjectId();
      const res = deps.getTaskStore().done(projectId, input?.id ?? '');
      if ('error' in res) return result('', res.error);
      emitTaskUpdated(deps, projectId);
      return result(`Task ${res.num} marked done.`);
    },
  };

  const taskUndoneTool: Tool = {
    name: 'task_undone',
    description:
      'Reverts a task to pending (id from task_list). Use when a done task turns out to be incomplete; ' +
      'any parent that was auto-completed reverts to in progress.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The task id to revert to pending (from task_list).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: { id?: string }): Promise<{ content: string; isError?: boolean }> {
      const projectId = deps.getProjectId();
      const res = deps.getTaskStore().undone(projectId, input?.id ?? '');
      if ('error' in res) return result('', res.error);
      emitTaskUpdated(deps, projectId);
      return result(`Task ${res.num} reverted to pending.`);
    },
  };

  const taskEditTool: Tool = {
    name: 'task_edit',
    description:
      'Edits a task (id from task_list): title, note, tags, status, and/or owner. ' +
      'Setting status manually (pending | in_progress | done | blocked) overrides the auto-derive for that task. ' +
      'Set owner to an agent name to assign it; pass an empty string to clear note/owner.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The task id to edit (from task_list).' },
        title: { type: 'string', description: 'New title (omit to keep).' },
        note: { type: 'string', description: 'New note (omit to keep; empty string clears it).' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'New tags (omit to keep; empty array clears them).',
        },
        status: {
          type: 'string',
          enum: ['pending', 'in_progress', 'done', 'blocked'],
          description: 'New status (manual override; omit to keep).',
        },
        owner: { type: 'string', description: 'New owner agent name (omit to keep; empty string clears it).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: {
      id?: string;
      title?: string;
      note?: string;
      tags?: string[];
      status?: TaskStatus;
      owner?: string;
    }): Promise<{ content: string; isError?: boolean }> {
      const projectId = deps.getProjectId();
      const res = deps.getTaskStore().edit(projectId, input?.id ?? '', {
        title: input?.title,
        note: input?.note,
        tags: input?.tags,
        status: input?.status,
        owner: input?.owner,
      });
      if ('error' in res) return result('', res.error);
      emitTaskUpdated(deps, projectId);
      return result(`Task updated.`);
    },
  };

  const taskMoveTool: Tool = {
    name: 'task_move',
    description:
      'Reorders a task within its siblings (id + before/after sibling id, all from task_list). ' +
      'Pass before to place it before that sibling, or after to place it after. ' +
      'Display numbers renumber automatically. Cross-parent moves are not allowed.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The task id to move (from task_list).' },
        before: {
          type: 'string',
          description: 'Place the task BEFORE this sibling (same parent). Provide only one of before/after.',
        },
        after: {
          type: 'string',
          description: 'Place the task AFTER this sibling (same parent). Provide only one of before/after.',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: { id?: string; before?: string; after?: string }): Promise<{ content: string; isError?: boolean }> {
      const projectId = deps.getProjectId();
      const res = deps.getTaskStore().move(projectId, input?.id ?? '', input?.before, input?.after);
      if ('error' in res) return result('', res.error);
      emitTaskUpdated(deps, projectId);
      return result(`Task moved (now ${res.num}).`);
    },
  };

  const taskDelTool: Tool = {
    name: 'task_del',
    description:
      'Deletes a task AND all of its subtasks (id from task_list). Siblings renumber contiguously. ' +
      'Use only when the task is obsolete — task_done is the normal way to finish work.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The task id to delete (and its subtree) (from task_list).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: { id?: string }): Promise<{ content: string; isError?: boolean }> {
      const projectId = deps.getProjectId();
      const res = deps.getTaskStore().del(projectId, input?.id ?? '');
      if ('error' in res) return result('', res.error);
      emitTaskUpdated(deps, projectId);
      return result(`Task deleted.`);
    },
  };

  const taskListTool: Tool = {
    name: 'task_list',
    description:
      'Shows the shared checklist for this chat as a rendered list: ' +
      '"[ ] 1. Title (id: t-…)" with 2-space indents per level; glyphs [ ] pending, [x] done, [~] in progress, [!] blocked; ' +
      'owner shown in parens when set. Each line includes the task id — use those ids with task_done/task_edit/' +
      'task_move/task_del and as parent for task_add. Optional filter: "open" (not done), "blocked", or a tag. ' +
      'The current list is already shown in your context (the SHARED TASK LIST block) — do not call this to re-check it every turn; ' +
      'call it only when you need ids for a task operation or the list may have changed.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: {
          type: 'string',
          description: 'Optional filter: "open" (not done), "blocked", or a tag name.',
        },
      },
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: { filter?: string }): Promise<{ content: string }> {
      const projectId = deps.getProjectId();
      // Item 25 (D13): agent-facing — include the task ids so the model can
      // reference tasks in other tool calls.
      return result(deps.getTaskStore().list(projectId, input?.filter, true));
    },
  };

  const taskSummaryTool: Tool = {
    name: 'task_summary',
    description:
      'Returns a one-line progress summary of the shared checklist, e.g. "5/9 done, 1 in progress, 1 blocked". ' +
      'Use it to check overall progress without the full list.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    approval: 'none',
    async execute(): Promise<{ content: string }> {
      const projectId = deps.getProjectId();
      return result(deps.getTaskStore().summary(projectId));
    },
  };

  // Item 31: force-clear the current chat's task list.
  const taskClearTool: Tool = {
    name: 'task_clear',
    description:
      'Forces a clear of the ENTIRE shared checklist for this chat (deletes every task and subtask). ' +
      'Use it to start over when the list is stale or wrong — prefer task_del for removing single tasks. ' +
      'Returns how many tasks were removed.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    approval: 'none',
    async execute(): Promise<{ content: string; isError?: boolean }> {
      const projectId = deps.getProjectId();
      const res = deps.getTaskStore().clear(projectId);
      emitTaskUpdated(deps, projectId);
      return result(
        res.count === 0 ? 'Task list was already empty.' : `Task list cleared (${res.count} task(s) removed).`
      );
    },
  };

  return {
    taskAddTool,
    taskDoneTool,
    taskUndoneTool,
    taskEditTool,
    taskMoveTool,
    taskDelTool,
    taskListTool,
    taskSummaryTool,
    taskClearTool,
  };
}
