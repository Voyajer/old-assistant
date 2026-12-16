// Multi-agent (agent pool): the 3 agent_* tools.
//
// Registered in createAgent() (index.ts), following the exact factory pattern
// of tools/chats.ts and tools/tasks.ts: createAgentTools(deps) returns Tool
// objects with name/description/inputSchema/approval/execute.
//
//   agent_spawn(agent_name, handoff_message, task_id?) -> spawned_chat_id
//     GATED (kind 'new-chat', self-gated like start_new_chat). Validates the
//     agent is in the pool and spawnable, enforces maxActiveSpawnedChats,
//     creates a 3-participant chat (user, main, subagent) whose FIRST message
//     is the HANDOFF block, sets the task owner/status, starts the subagent's
//     first turn via the MultiAgentManager (Phase 3), and returns the id.
//   agent_end(chat_id?) -> {status}
//     Parses the subagent's last REPORT block, marks the task
//     done/blocked/failed (clearing the owner), closes the spawned chat,
//     injects the REPORT verbatim into the main chat, and hands the floor to
//     the main agent via the MultiAgentManager (Phase 3).
//   agent_status(chat_id?) -> 'running' | 'ended' | 'failed'
//     Returns the spawned chat's current status.
//
// HANDOFF / REPORT block formats (exact text shape) are defined in
// buildHandoffBlock() / parseReportBlock() below and match the spec.

import * as fs from 'fs';
import * as path from 'path';
import {
  AgentDefinition,
  CharacterRecord,
  ChatMeta,
  ChatMessage,
  GateDecisionResult,
  PermissionRequest,
  SamplingPreset,
  Task,
  Tool,
  RawUIEvent,
} from '../../shared/types';
import { AgentStore, SUBAGENT_DEFAULT_TOOLS } from '../agents';
import { CharacterStore } from '../characters';
import { ChatStore } from '../chat-store';
import { TaskStore } from '../tasks';
import { MultiAgentManager } from '../multi-agent';
import { APPROVAL_WAIT_SECONDS_PROPERTY } from '../permissions';

/** D9 (item 27): the LLM's optional per-call approval wait (undefined = global default). */
function requestedWait(input: Record<string, unknown>): number | undefined {
  const v = input?.approval_wait_seconds;
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export interface AgentToolsDeps {
  /** The agent pool store (agents + sampling presets). */
  agents: AgentStore;
  /** The chat store (create/load/save spawned + main chats). */
  chats: ChatStore;
  /** The task store (set owner/status on spawn/end). */
  tasks: TaskStore;
  /** The main agent's display name (the 'From' in HANDOFF, 'Floor' in REPORT). */
  mainAgentName: string;
  /**
   * The id of the main chat the calling agent is in (the spawn source). For
   * now the active main chat; Phase 3 resolves it per spawned chat.
   */
  getMainChatId: () => string | null;
  /**
   * The projectId the tools operate on: the main chat's projectId (spawned
   * chats inherit it, so the shared task list is the same).
   */
  getProjectId: () => string;
  /**
   * Suspend until the user decides on a new-chat (spawn) request (wired to
   * the PermissionGate in index.ts). Returns the decision; 'always' is
   * persisted by the gate for the request's rememberKey.
   */
  requestNewChat: (req: PermissionRequest) => Promise<GateDecisionResult>;
  /**
   * Suspend until the user decides on an agent-creation request (item 3, D11).
   * Wired to the PermissionGate in index.ts. There is NO 'always' for this kind
   * (rememberKey is null) — every new agent is individually approved; the gate
   * maps any 'always' answer back to a plain 'allow'.
   */
  requestAgentCreate: (req: PermissionRequest) => Promise<'allow' | 'deny'>;
  /**
   * Append a message to the MAIN agent's live history (so the next turn sees
   * the injected HANDOFF/REPORT). Wired to Agent.appendHistoryMessage.
   */
  appendToMainHistory: (msg: ChatMessage) => void;
  /** Emit a UIEvent to the renderer (wired to index.ts's emit). */
  emit: (e: RawUIEvent) => void;
  /**
   * The max active spawned chats per main chat (config multiAgent.
   * maxActiveSpawnedChats, default 3). Read fresh so a settings change
   * applies without a restart.
   */
  getMaxActiveSpawnedChats: () => number;
  /**
   * Phase 3: the multi-agent turn-protocol manager. agent_spawn starts the
   * subagent's first turn via manager.startSubagentTurn(); agent_end hands the
   * floor to the main agent via manager.handFloorToMain().
   */
  manager: MultiAgentManager;
  /**
   * Item 19: the Settings>agent auto-approved tool defaults — what NEW agents
   * created via agent_create start with in `autoApprovedTools`. Wired in
   * index.ts to config.agent (autonomousMode + autonomousToolKinds). Omitted
   * = no defaults (empty list).
   */
  getDefaultAutoApproved?: () => string[];
  /**
   * ST rework: the unified character store. When set, agent_list lists stored
   * characters (with an in_chat flag) and agent_create writes a CharacterRecord
   * via CharacterStore.upsert instead of the legacy AgentPool. Omitted = the
   * legacy agents.json behavior is kept unchanged.
   */
  characters?: CharacterStore;
  /**
   * ST rework: sampling presets for validating agent_create's `preset` arg
   * (wired to PresetStore.load()). When omitted, falls back to the legacy
   * AgentStore.getPresets().
   */
  getPresets?: () => SamplingPreset[];
}

/** A tool result: plain text content, flagged as an error when `error`. */
function result(content: string, error?: string): { content: string; isError?: boolean } {
  return error ? { content: error, isError: true } : { content };
}

/**
 * Build the HANDOFF block (exact text shape). Posted in the main chat AND as
 * the first message of the spawned chat (authored by the main agent).
 *
 *   ## HANDOFF
 *   - **From:** <main agent name>
 *   - **To:** <subagent name>
 *   - **Task:** <task title> (id: <task_id>)
 *   - **Context:** <context>
 *   - **Deliverable:** <deliverable>
 *   - **Constraints:** <constraints, optional>
 *   - **Floor:** <subagent name>
 *
 * `handoffMessage` is the free-text context/deliverable the main agent
 * composed; it is placed under Context (the subagent has no other history).
 * `task` (optional) supplies the title + id line; when absent the Task line
 * is omitted.
 */
export function buildHandoffBlock(opts: {
  from: string;
  to: string;
  task?: Task;
  handoffMessage: string;
  constraints?: string;
}): string {
  const lines: string[] = ['## HANDOFF'];
  lines.push(`- **From:** ${opts.from}`);
  lines.push(`- **To:** ${opts.to}`);
  if (opts.task) {
    lines.push(`- **Task:** ${opts.task.title} (id: ${opts.task.id})`);
  }
  lines.push(`- **Context:** ${opts.handoffMessage.trim()}`);
  lines.push('- **Deliverable:** (see Context — complete the task and post a REPORT)');
  if (opts.constraints && opts.constraints.trim()) {
    lines.push(`- **Constraints:** ${opts.constraints.trim()}`);
  }
  lines.push(`- **Floor:** ${opts.to}`);
  return lines.join('\n');
}

/** The REPORT status values (done | blocked | failed). */
export type ReportStatus = 'done' | 'blocked' | 'failed';

/** A parsed REPORT block. */
export interface ParsedReport {
  status: ReportStatus;
  /** The raw REPORT block text (verbatim, for injection into the main chat). */
  raw: string;
  taskId?: string;
  taskTitle?: string;
}

/**
 * Parse the REPORT block out of a message's text. The REPORT is the last
 * "## REPORT" section in the text (the subagent's final message). Returns null
 * when no REPORT block is present.
 *
 *   ## REPORT
 *   - **Task:** <task title> (id: <task_id>)
 *   - **Status:** done | blocked | failed
 *   - **Summary:** <2-5 sentence summary>
 *   - **Artifacts:** <paths, optional>
 *   - **Open Questions:** <optional>
 *   - **Cost:** <turns/tokens>
 *   - **Floor:** <main agent name>
 */
export function parseReportBlock(text: string): ParsedReport | null {
  if (!text) return null;
  // Find the LAST "## REPORT" header (the subagent's final report).
  const idx = text.lastIndexOf('## REPORT');
  if (idx === -1) return null;
  const raw = text.slice(idx).trim();

  const statusMatch = raw.match(/\*\*Status:\*\*\s*(done|blocked|failed)/i);
  const status: ReportStatus = statusMatch
    ? (statusMatch[1].toLowerCase() as ReportStatus)
    : 'failed'; // no explicit status → treat as failed (no silent deaths)

  const taskMatch = raw.match(/\*\*Task:\*\*\s*(.+?)\s*\(id:\s*([^)]+)\)/);
  return {
    status,
    raw,
    taskTitle: taskMatch ? taskMatch[1].trim() : undefined,
    taskId: taskMatch ? taskMatch[2].trim() : undefined,
  };
}

/** The text of a message (string or ContentPart[]; image parts are skipped). */
function messageText(m: ChatMessage): string {
  if (typeof m.content === 'string') return m.content;
  return m.content
    .filter((p) => p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text as string)
    .join(' ');
}

/**
 * Find the subagent's last REPORT block in a spawned chat: scan the messages
 * from the end for the last assistant message (named after the subagent, or
 * any assistant message) that contains a "## REPORT" block.
 */
function findLastReport(chat: ChatMeta): ParsedReport | null {
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const m = chat.messages[i];
    if (m.role !== 'assistant') continue;
    const report = parseReportBlock(messageText(m));
    if (report) return report;
  }
  return null;
}

/**
 * Count the active (not closed) spawned chats for a main chat. A spawned chat
 * is one whose `spawnedBy` equals the main chat id and whose `closed` is not
 * true.
 */
function countActiveSpawned(chats: ChatStore, mainChatId: string): number {
  let n = 0;
  for (const c of chats.listChats()) {
    if (c.spawnedBy === mainChatId && !c.closed) n++;
  }
  return n;
}

/** Build the agent_* tools (multi-agent agent pool). */
export function createAgentTools(deps: AgentToolsDeps): {
  agentSpawnTool: Tool;
  agentEndTool: Tool;
  agentStatusTool: Tool;
  agentListTool: Tool;
  agentCreateTool: Tool;
} {
  const { agents, chats, tasks, mainAgentName } = deps;

  const agentSpawnTool: Tool = {
    name: 'agent_spawn',
    description:
      'Spawns a named subagent from the agent pool to work on a task in a new ' +
      '3-participant chat (you, the subagent, and the user) — a BACKGROUND ' +
      'chat separate from this one. First create the task with task_add (if it ' +
      'does not exist), then call agent_spawn(agent_name, handoff_message, ' +
      'task_id). The handoff_message is the free-text context/deliverable the ' +
      'subagent needs (it has no other history). Returns the spawned chat id. ' +
      "Requires the user's permission (allow / deny / always). NOTE: to have a " +
      'character join THIS chat instead of a new background chat, use ' +
      'character_add(name) — it pulls them in here directly.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_name: {
          type: 'string',
          description: 'The subagent\'s name from the agent pool (must be spawnable).',
        },
        handoff_message: {
          type: 'string',
          description:
            'Free-text context + deliverable for the subagent (it has no other history).',
        },
        task_id: {
          type: 'string',
          description:
            'Optional task id (from task_add/task_list) to assign to the subagent. ' +
            'When provided, the task\'s owner is set to the subagent and its status to in_progress.',
        },
        constraints: {
          type: 'string',
          description:
            'Optional constraints for the subagent (scope limits, things to avoid, ' +
            'format requirements). Rendered as the Constraints line of the HANDOFF block.',
        },
        approval_wait_seconds: APPROVAL_WAIT_SECONDS_PROPERTY,
      },
      required: ['agent_name', 'handoff_message'],
      additionalProperties: false,
    },
    // Self-gated in execute() with kind 'new-chat' (see file header).
    approval: 'none',
    async execute(input: {
      agent_name?: string;
      handoff_message?: string;
      task_id?: string;
      constraints?: string;
      approval_wait_seconds?: number;
    }): Promise<{ content: string; isError?: boolean }> {
      const agentName = (input?.agent_name ?? '').trim();
      const handoffMessage = (input?.handoff_message ?? '').trim();
      const taskId = (input?.task_id ?? '').trim() || undefined;
      const constraints = (input?.constraints ?? '').trim() || undefined;

      if (!agentName) {
        return result('', 'Missing required argument: agent_name.');
      }
      if (!handoffMessage) {
        return result('', 'Missing required argument: handoff_message.');
      }

      // Validate the agent is in the pool and spawnable.
      const agent = agents.get(agentName);
      if (!agent) {
        const names = agents.list().map((a) => a.name).join(', ');
        return result(
          '',
          `Unknown agent "${agentName}". Available agents: ${names || '(none)'}.`
        );
      }
      if (!agent.spawnable) {
        return result(
          '',
          `Agent "${agentName}" is not spawnable (it is the main agent). ` +
            'Choose a spawnable subagent from the pool.'
        );
      }

      const mainChatId = deps.getMainChatId();
      if (!mainChatId) {
        return result('', 'No main chat is open to spawn from.');
      }

      // Enforce the max active spawned chats per main chat.
      const max = deps.getMaxActiveSpawnedChats();
      const active = countActiveSpawned(chats, mainChatId);
      if (active >= max) {
        return result(
          '',
          `Cannot spawn: the main chat already has ${active} active spawned chat(s) ` +
            `(max ${max}). Close one with agent_end first.`
        );
      }

      // Gate: ask the user for permission to spawn (kind 'new-chat'). A
      // remembered 'always' (per agent name) resolves immediately with no prompt.
      const req: PermissionRequest = {
        id: `agent-spawn-${agentName}-${Date.now().toString(36)}`,
        kind: 'new-chat',
        toolName: 'agent_spawn', // Item 19: per-agent auto-approve matching
        summary: `Spawn subagent "${agentName}"`,
        requestedWaitSeconds: requestedWait(input), // D9 (item 27)
        detail:
          `The assistant wants to spawn the subagent "${agentName}" in a new chat ` +
          `to work on: ${handoffMessage.slice(0, 300)}`,
        agentId: 'main',
        rememberKey: `agent-spawn:${agentName}`,
      };
      const decision = await deps.requestNewChat(req);
      if (decision === 'deny') {
        return result(
          '',
          `The user denied spawning "${agentName}". Continue in the current chat.`
        );
      }

      // Resolve the task (to set owner/status + the HANDOFF Task line).
      const projectId = deps.getProjectId();
      let task: Task | undefined;
      if (taskId) {
        const list = tasks.load(projectId);
        task = list.tasks.find((t) => t.id === taskId);
        if (!task) {
          return result(
            '',
            `Task "${taskId}" not found. Use task_list to see valid ids.`
          );
        }
      }

      // Create the spawned chat: 3 participants (user is implicit; the agent
      // names are main + subagent), inheriting the main chat's projectId so it
      // shares the task list.
      const mainChat = chats.loadChat(mainChatId);
      const spawned = chats.createChat(
        agentName,
        mainChat?.projectId,
        {
          participants: ['main', agentName],
          spawnedBy: mainChatId,
          spawnedAgent: agentName,
        }
      );

      // The HANDOFF block is the spawned chat's FIRST message (authored by the
      // main agent, role assistant, name 'main').
      const handoff = buildHandoffBlock({
        from: mainAgentName,
        to: agentName,
        task,
        handoffMessage,
        constraints,
      });
      const handoffMsg: ChatMessage = {
        role: 'assistant',
        content: handoff,
        name: 'main',
      };
      spawned.messages.push(handoffMsg);
      chats.saveChat(spawned);

      // Also post the HANDOFF in the main chat (so the user sees the
      // delegation) and into the main agent's live history (so the next turn
      // sees it).
      if (mainChat) {
        mainChat.messages.push(handoffMsg);
        chats.saveChat(mainChat);
      }
      deps.appendToMainHistory(handoffMsg);

      // If a task_id was provided, set its owner to the subagent and status to
      // in_progress.
      if (task) {
        tasks.edit(projectId, task.id, { owner: agentName, status: 'in_progress' });
        deps.emit({ type: 'task-updated', chatId: mainChatId, projectId, summary: tasks.summary(projectId) });
      }

      // Emit agent-spawned so the renderer shows a live indicator (routed to
      // the SPAWNED chat — the renderer opens its tab from this event).
      deps.emit({
        type: 'agent-spawned',
        chatId: spawned.id,
        mainChatId,
        spawnedChatId: spawned.id,
        agentName,
      });

      // Phase 3: start the subagent's first turn. The MultiAgentManager builds
      // the subagent's Agent instance (its own LLMClient with its model +
      // sampling preset, a filtered ToolRegistry of allowedTools, its own
      // StopFlag, and subagentMaxSteps as the step budget) and runs the
      // turn-protocol loop: the subagent reads the HANDOFF (the chat's first
      // message), does the work, updates the shared task list, posts a REPORT
      // block, and calls agent_end(). The loop runs in the background (never
      // blocks this tool) and handles routing, the ping-pong guard, user
      // preemption, and the failure path.
      deps.manager.startSubagentTurn(spawned.id);

      return result(
        `Spawned "${agentName}" in chat ${spawned.id}. ` +
          (task
            ? `Task ${task.id} is now owned by ${agentName} (in_progress). `
            : '') +
          'The subagent will read the HANDOFF and report back via agent_end. ' +
          'Continue with other work or wait for its REPORT.'
      );
    },
  };

  const agentEndTool: Tool = {
    name: 'agent_end',
    description:
      'Ends a spawned subagent chat. Parses the subagent\'s last REPORT block, ' +
      'marks the associated task done/blocked/failed (clearing the owner), ' +
      'closes the spawned chat (still readable via read_chat), and injects the ' +
      'REPORT verbatim into the main chat. Call this when the subagent\'s work ' +
      'is complete (or has failed). Returns {status}.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: {
          type: 'string',
          description:
            'Optional spawned chat id (from agent_spawn). When omitted, the most ' +
            'recent active spawned chat of the main chat is used.',
        },
      },
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: { chat_id?: string }): Promise<{ content: string; isError?: boolean }> {
      const mainChatId = deps.getMainChatId();
      if (!mainChatId) {
        return result('', 'No main chat is open.');
      }

      // Resolve the spawned chat: the given id, or the most recent active
      // spawned chat of the main chat.
      let spawned: ChatMeta | null = null;
      const chatId = (input?.chat_id ?? '').trim();
      if (chatId) {
        spawned = chats.loadChat(chatId);
        if (!spawned) {
          return result('', `No chat found with id "${chatId}".`);
        }
      } else {
        const candidates = chats
          .listChats()
          .filter((c) => c.spawnedBy === mainChatId && !c.closed)
          .sort((a, b) => b.updatedAt - a.updatedAt);
        spawned = candidates[0] ?? null;
        if (!spawned) {
          return result('', 'No active spawned chat to end.');
        }
      }

      // Parse the subagent's last REPORT block.
      const report = findLastReport(spawned);
      const status: ReportStatus = report?.status ?? 'failed';
      const reportText = report?.raw ??
        `## REPORT\n- **Status:** failed\n- **Summary:** The subagent ended without posting a REPORT block.\n- **Floor:** ${mainAgentName}`;

      // Mark the associated task done/blocked/failed and clear the owner.
      const projectId = deps.getProjectId();
      const list = tasks.load(projectId);
      const task = report?.taskId
        ? list.tasks.find((t) => t.id === report.taskId)
        : list.tasks.find((t) => t.owner === spawned!.spawnedAgent);
      if (task) {
        // Map the REPORT status to a TaskStatus: done → done; blocked/failed →
        // blocked (TaskStatus has no 'failed' — a failed task is blocked with
        // the failure noted in the REPORT, which is injected into the main chat).
        const newStatus: Task['status'] = status === 'done' ? 'done' : 'blocked';
        tasks.edit(projectId, task.id, { status: newStatus, owner: '' });
        deps.emit({ type: 'task-updated', chatId: mainChatId, projectId, summary: tasks.summary(projectId) });
      }

      // Close the spawned chat (still readable via read_chat afterwards).
      spawned.closed = true;
      chats.saveChat(spawned);

      // Inject the REPORT verbatim into the main chat (as an assistant message
      // named after the subagent) and into the main agent's live history.
      const mainChat = chats.loadChat(mainChatId);
      const reportMsg: ChatMessage = {
        role: 'assistant',
        content: reportText,
        name: spawned.spawnedAgent ?? 'subagent',
      };
      if (mainChat) {
        mainChat.messages.push(reportMsg);
        chats.saveChat(mainChat);
      }
      deps.appendToMainHistory(reportMsg);

      // Emit agent-ended so the renderer shows a live indicator (routed to
      // the SPAWNED chat — its tab closes/collapses from this event).
      deps.emit({
        type: 'agent-ended',
        chatId: spawned.id,
        mainChatId,
        spawnedChatId: spawned.id,
        agentName: spawned.spawnedAgent ?? 'subagent',
        status,
      });

      // Phase 3: hand the floor to the main agent. The REPORT is already in
      // the main agent's live history (injected above via appendToMainHistory),
      // so the manager gives the main agent a turn to respond to it: if the
      // main agent is mid-task (it called agent_spawn), the nudge is delivered
      // via its loop-boundary inbox; otherwise a turn is started immediately.
      deps.manager.handFloorToMain(mainChatId, spawned.spawnedAgent ?? 'subagent');

      return result(
        `Ended "${spawned.spawnedAgent ?? 'subagent'}" (chat ${spawned.id}) with status: ${status}. ` +
          'The REPORT has been injected into the main chat.'
      );
    },
  };

  const agentStatusTool: Tool = {
    name: 'agent_status',
    description:
      'Returns the current status of a spawned subagent chat: ' +
      '"running" (open), "ended" (agent_end completed), or "failed" (failure ' +
      'path). Call this to check whether a subagent has finished.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: {
          type: 'string',
          description:
            'Optional spawned chat id (from agent_spawn). When omitted, the most ' +
            'recent spawned chat of the main chat is used.',
        },
      },
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: { chat_id?: string }): Promise<{ content: string; isError?: boolean }> {
      const mainChatId = deps.getMainChatId();
      if (!mainChatId) {
        return result('', 'No main chat is open.');
      }

      let spawned: ChatMeta | null = null;
      const chatId = (input?.chat_id ?? '').trim();
      if (chatId) {
        spawned = chats.loadChat(chatId);
        if (!spawned) {
          return result('', `No chat found with id "${chatId}".`);
        }
      } else {
        const candidates = chats
          .listChats()
          .filter((c) => c.spawnedBy === mainChatId)
          .sort((a, b) => b.updatedAt - a.updatedAt);
        spawned = candidates[0] ?? null;
        if (!spawned) {
          return result('', 'No spawned chat to check.');
        }
      }

      // Status: 'running' while open; 'ended'/'failed' after agent_end (the
      // REPORT status is remembered on the chat via a marker message). For
      // now: closed → 'ended' (the failure path in Phase 3 will mark 'failed').
      const status: 'running' | 'ended' | 'failed' = spawned.closed ? 'ended' : 'running';

      deps.emit({
        type: 'agent-status',
        chatId: spawned.id,
        spawnedChatId: spawned.id,
        status,
      });

      return result(
        `Chat ${spawned.id} ("${spawned.spawnedAgent ?? 'subagent'}") status: ${status}.`
      );
    },
  };

  const agentListTool: Tool = {
    name: 'agent_list',
    description:
      'Lists every character in the store with its FULL profile: name, whether ' +
      'it is joinable (spawnable), whether it is already in THIS chat, its tags, ' +
      'and the complete card text fields — description, personality, scenario, ' +
      'example dialogue, system prompt, post-history instructions and creator ' +
      'notes. Each field is shown only when present, with full untruncated text, ' +
      'so you can judge quality and fit. Use this before agent_spawn or ' +
      'character_add to pick the best agent, or when the user asks who the ' +
      'agents are.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    approval: 'none',
    async execute(): Promise<{ content: string }> {
      // ST rework: when the unified character store is wired, list stored
      // characters (the LLM's source of truth for who can join a chat) with an
      // in_chat flag so it knows who is already here. Each entry renders the
      // FULL card fields (description/personality/scenario/mesExample/
      // systemPrompt/postHistoryInstructions/creatorNotes) untruncated, so the
      // spawner can judge quality and fit; a missing/unreadable card falls back
      // to the legacy one-line summary.
      if (deps.characters) {
        const store = deps.characters;
        const summaries = store.list();
        const mainChatId = deps.getMainChatId();
        const participants = new Set(
          mainChatId ? (chats.loadChat(mainChatId)?.participants ?? []) : []
        );
        if (!summaries.length) return { content: 'No characters are stored yet.' };
        const lines = summaries.map((c) => {
          // Full card via the same loader renderPersonalityBlock's callers use
          // (CharacterStore.get → loadCharacterCard; creator_notes ↔ creatorNotes).
          const rec = store.get(c.name);
          if (!rec) {
            // Fallback: the legacy one-line summary (list() already skips
            // corrupt files, so this is just belt-and-braces).
            const role = c.description.replace(/\s+/g, ' ').slice(0, 160);
            const inChat = participants.has(c.name) ? ' (in this chat)' : '';
            const tags = c.tags.length ? ` [${c.tags.join(', ')}]` : '';
            return `- ${c.name}${inChat} — ${c.spawnable ? 'joinable' : 'NOT joinable'}${tags}. ${role}`;
          }
          const card = rec.card;
          const inChat = participants.has(c.name) ? ' [in this chat]' : '';
          const tags = c.tags.length ? ` — tags: ${c.tags.join(', ')}` : '';
          const header = `### ${c.name} (${c.spawnable ? 'joinable' : 'NOT joinable'})${inChat}${tags}`;
          // Field lines only when non-empty; full text, never truncated.
          const fields: string[] = [];
          if (card.description) fields.push(`Description: ${card.description}`);
          if (card.personality) fields.push(`Personality: ${card.personality}`);
          if (card.scenario) fields.push(`Scenario: ${card.scenario}`);
          if (card.mesExample) fields.push(`Example dialogue: ${card.mesExample}`);
          if (card.systemPrompt) fields.push(`System prompt: ${card.systemPrompt}`);
          if (card.postHistoryInstructions) fields.push(`Post-history instructions: ${card.postHistoryInstructions}`);
          if (card.creatorNotes) fields.push(`Creator notes: ${card.creatorNotes}`);
          return [header, ...fields].join('\n');
        });
        return {
          content:
            `Characters (use character_add to pull one into THIS chat, agent_spawn for a background chat):\n` +
            lines.join('\n\n'),
        };
      }
      // Legacy fallback: the agents.json pool.
      const pool = agents.list();
      // The main agent entry is always included, even if a hand-edited pool
      // dropped it.
      const hasMain = pool.some((a) => a.name === mainAgentName);
      const all = hasMain
        ? pool
        : [{ name: mainAgentName, persona: 'The main assistant the user talks to.', spawnable: false }, ...pool];
      if (all.length === 0) return { content: 'The agent pool is empty.' };
      const lines = all.map((a) => {
        const role = a.persona.trim().replace(/\s+/g, ' ');
        const model = a.model ? `${a.model} ` : '';
        const preset = a.samplingPreset ? `(preset: ${a.samplingPreset})` : '(default sampling)';
        const tools = a.allowedTools?.length
          ? `${a.allowedTools.length} tools allowed`
          : 'default subagent toolset';
        const avatar = a.avatar || a.avatarPath ? ', has avatar' : '';
        return (
          `- ${a.name}${a.spawnable ? '' : ' (main agent)'} — ${model}${preset}, ` +
          `${a.spawnable ? 'spawnable' : 'NOT spawnable'}, ${tools}${avatar}. Role: ${role}`
        );
      });
      return { content: `Agents in the pool:\n${lines.join('\n')}` };
    },
  };

  const agentCreateTool: Tool = {
    name: 'agent_create',
    description:
      'Creates a NEW agent from scratch and adds it to the agent pool (its ' +
      'character card). Use this when the user asks for a new assistant/agent, ' +
      'or when you need a specialist that does not exist yet. The USER must ' +
      'approve every creation (there is no "always") — if they deny it, do not ' +
      'retry with the same name. Defaults when fields are omitted: spawnable, ' +
      'the default sampling preset, and the standard subagent toolset. ' +
      'The full character-card profile can be set at creation time via the ' +
      'optional personality, scenario, example_dialogue, system_prompt, ' +
      'post_history_instructions, creator_notes, and tags parameters (omitted ' +
      'or empty fields stay unset). avatar_path must be an existing image file on disk.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'The new agent\'s unique name (no other agent may use it).',
        },
        description: {
          type: 'string',
          description: 'The agent\'s persona/role — what it is and how it behaves.',
        },
        model: {
          type: 'string',
          description: 'Optional model name override (defaults to the main model).',
        },
        preset: {
          type: 'string',
          description: 'Optional sampling preset name from the pool (default: "default").',
        },
        avatar_path: {
          type: 'string',
          description: 'Optional path to an existing image file for the agent\'s portrait.',
        },
        voice: {
          type: 'string',
          description:
            "Optional TTS voice for this agent's spoken replies — a piper .onnx voice name " +
            "(e.g. 'en_US-lessac-medium') or an OpenAI voice name (e.g. 'nova'). Leave empty to " +
            'use the global default TTS voice from Settings.',
        },
        first_message: {
          type: 'string',
          description: 'Optional character-card greeting (what the agent says when first addressed).',
        },
        personality: {
          type: 'string',
          description:
            "Optional short text with the agent's core traits and tone (chara_card_v2 'personality').",
        },
        scenario: {
          type: 'string',
          description:
            "Optional setting/context in which the agent operates (chara_card_v2 'scenario').",
        },
        example_dialogue: {
          type: 'string',
          description:
            "Optional example dialogue in <<USER>>/<<CHAR>> format to anchor the agent's tone " +
            "(maps to chara_card_v2 'mes_example').",
        },
        system_prompt: {
          type: 'string',
          description:
            'Optional card-level system prompt injected as an additional instruction block ' +
            "(chara_card_v2 'system_prompt').",
        },
        post_history_instructions: {
          type: 'string',
          description:
            "Optional instructions appended after the chat history (chara_card_v2 'post_history_instructions').",
        },
        creator_notes: {
          type: 'string',
          description:
            'Notes for the human editor only — never shown to the agent in chat ' +
            "(chara_card_v2 'creator_notes').",
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional free-form tags for the character card (chara_card_v2 data.tags).',
        },
        approval_wait_seconds: APPROVAL_WAIT_SECONDS_PROPERTY,
      },
      required: ['name'],
      additionalProperties: false,
    },
    // Self-gated in execute() with kind 'new-agent' (D11 — no 'always').
    approval: 'none',
    async execute(input: {
      name?: string;
      description?: string;
      model?: string;
      preset?: string;
      avatar_path?: string;
      voice?: string;
      first_message?: string;
      personality?: string;
      scenario?: string;
      example_dialogue?: string;
      system_prompt?: string;
      post_history_instructions?: string;
      creator_notes?: string;
      tags?: string[];
      approval_wait_seconds?: number;
    }): Promise<{ content: string; isError?: boolean }> {
      const name = (input?.name ?? '').trim();
      if (!name) return result('', 'Missing required argument: name.');

      // D11: the name must be unique-ish — reject duplicates with a clear error.
      if (deps.characters) {
        const existing = deps.characters.list().find((c) => c.name.toLowerCase() === name.toLowerCase());
        if (existing) {
          return result(
            '',
            `A character named "${existing.name}" already exists. Choose a different name, ` +
              'or use the Characters panel to edit that character.'
          );
        }
      } else {
        const existing = agents.list().find((a) => a.name.toLowerCase() === name.toLowerCase());
        if (existing) {
          return result(
            '',
            `An agent named "${existing.name}" already exists in the pool. Choose a different ` +
              'name, or use the Agents panel to edit that agent.'
          );
        }
      }

      const persona = (input?.description ?? '').trim() ||
        'A new specialist agent created by the assistant on the user\'s request.';
      const presetName = (input?.preset ?? '').trim() || 'default';
      // ST rework: presets come from the PresetStore when wired (the character
      // world); otherwise the legacy AgentPool presets.
      const presetList = deps.getPresets ? deps.getPresets() : agents.getPresets();
      if (!presetList.some((p) => p.name === presetName)) {
        const presets = presetList.map((p) => p.name).join(', ') || '(none)';
        return result('', `Unknown sampling preset "${presetName}". Available presets: ${presets}.`);
      }

      // D11: avatar — the model may specify an image file path; validate it
      // exists. Store the absolute path in avatarPath and a data URL in avatar
      // (the same convention as the character-card avatar picker).
      let avatar: string | undefined;
      let avatarPath: string | undefined;
      const rawAvatar = (input?.avatar_path ?? '').trim();
      if (rawAvatar) {
        const abs = path.isAbsolute(rawAvatar) ? rawAvatar : path.resolve(process.cwd(), rawAvatar);
        try {
          if (!fs.statSync(abs).isFile()) throw new Error('not a file');
        } catch {
          return result('', `avatar_path "${rawAvatar}" is not an existing file.`);
        }
        avatarPath = abs;
        try {
          const buf = fs.readFileSync(abs);
          const ext = path.extname(abs).toLowerCase().replace('.', '') || 'png';
          const mime =
            ext === 'jpg' ? 'image/jpeg' :
            ext === 'svg' ? 'image/svg+xml' :
            `image/${ext}`;
          avatar = `data:${mime};base64,${buf.toString('base64')}`;
        } catch (e) {
          return result('', `Could not read avatar file "${rawAvatar}": ${(e as Error).message}`);
        }
      }

      // D11: gated — the user approves EACH new agent individually. No
      // rememberKey → no 'always' option is offered for this kind.
      const summary = `Create agent "${name}"`;
      // Which optional card-profile fields are being set (names only — the
      // full contents are NOT dumped into the approval dialog).
      const cardFieldsSet = [
        (input?.personality ?? '').trim() ? 'personality' : '',
        (input?.scenario ?? '').trim() ? 'scenario' : '',
        (input?.example_dialogue ?? '').trim() ? 'example_dialogue' : '',
        (input?.system_prompt ?? '').trim() ? 'system_prompt' : '',
        (input?.post_history_instructions ?? '').trim() ? 'post_history_instructions' : '',
        (input?.creator_notes ?? '').trim() ? 'creator_notes' : '',
        Array.isArray(input?.tags) && input.tags.some((t) => typeof t === 'string' && t.trim())
          ? 'tags'
          : '',
      ].filter(Boolean);
      const detail =
        `Name: ${name}\nRole: ${persona.slice(0, 400)}` +
        (input?.model ? `\nModel: ${input.model}` : '') +
        `\nPreset: ${presetName}` +
        ((input?.voice ?? '').trim() ? `\nTTS voice: ${(input?.voice ?? '').trim()}` : '') +
        (avatarPath ? `\nAvatar: ${avatarPath}` : '\nAvatar: none') +
        (input?.first_message ? `\nGreeting: ${(input.first_message ?? '').slice(0, 200)}` : '') +
        (cardFieldsSet.length ? `\nCard fields set: ${cardFieldsSet.join(', ')}` : '');
      const req: PermissionRequest = {
        id: `agent-create-${name}-${Date.now().toString(36)}`,
        kind: 'new-agent',
        summary,
        detail,
        agentId: 'main',
        rememberKey: undefined, // D11: no 'always' — every creation is approved fresh.
        requestedWaitSeconds: requestedWait(input), // D9 (item 27)
      };
      const decision = await deps.requestAgentCreate(req);
      if (decision === 'deny') {
        return result(
          '',
          `The user denied creating the agent "${name}". Do not retry with the same name.`
        );
      }

      // ST rework: write a CharacterRecord into the unified store (the card's
      // description carries the persona; the assistant ext keeps the per-
      // character tool permissions — standard subagent toolset + the Settings
      // auto-approve defaults). upsert validates the name again and persists.
      if (deps.characters) {
        // Optional full-profile card fields — only non-empty values are set, so
        // omitted/empty params leave the card sparse. Maps to chara_card_v2
        // keys via saveCharacterCard (personality.ts): mes_example, system_prompt,
        // post_history_instructions, creator_notes, tags.
        const tags = Array.isArray(input?.tags)
          ? input.tags.filter((t): t is string => typeof t === 'string' && t.trim() !== '')
          : [];
        const rec: CharacterRecord = {
          name,
          card: {
            name,
            description: persona,
            ...(avatar ? { avatar } : {}),
            ...((input?.first_message ?? '').trim() ? { firstMessage: (input.first_message as string).trim() } : {}),
            ...((input?.personality ?? '').trim() ? { personality: (input.personality as string).trim() } : {}),
            ...((input?.scenario ?? '').trim() ? { scenario: (input.scenario as string).trim() } : {}),
            ...((input?.example_dialogue ?? '').trim() ? { mesExample: (input.example_dialogue as string).trim() } : {}),
            ...((input?.system_prompt ?? '').trim() ? { systemPrompt: (input.system_prompt as string).trim() } : {}),
            ...((input?.post_history_instructions ?? '').trim()
              ? { postHistoryInstructions: (input.post_history_instructions as string).trim() }
              : {}),
            ...((input?.creator_notes ?? '').trim() ? { creatorNotes: (input.creator_notes as string).trim() } : {}),
            ...(tags.length ? { tags } : {}),
          },
          assistant: {
            spawnable: true,
            model: input?.model?.trim() || undefined,
            allowedTools: [...SUBAGENT_DEFAULT_TOOLS],
            samplingPreset: presetName,
            // Item 19: new characters inherit the Settings>agent auto-approve defaults.
            autoApprovedTools: [...(deps.getDefaultAutoApproved?.() ?? [])],
            // Fix 4: optional per-agent TTS voice (empty = global default).
            ...(input?.voice?.trim() ? { voice: input.voice.trim() } : {}),
          },
        };
        const saved = deps.characters.upsert(rec);
        if (!saved) {
          return result('', `Could not save character "${name}" (invalid name?).`);
        }
        // The renderer refreshes the Characters panel + avatars from this event.
        deps.emit({ type: 'character-updated', name });

        return result(
          `Created character "${name}" (joinable, preset "${presetName}", standard subagent toolset). ` +
          'It is now in the character store — pull it into THIS chat with character_add(name), ' +
          'spawn a background chat with agent_spawn, or let the user manage it in the Characters panel.'
        );
      }

      // Legacy fallback: the agents.json pool.
      const def: AgentDefinition = {
        name,
        persona,
        model: input?.model?.trim() || undefined,
        allowedTools: [...SUBAGENT_DEFAULT_TOOLS],
        spawnable: true,
        samplingPreset: presetName,
        // Item 19: new agents inherit the Settings>agent auto-approve defaults.
        autoApprovedTools: [...(deps.getDefaultAutoApproved?.() ?? [])],
        ...(avatar ? { avatar } : {}),
        ...(avatarPath ? { avatarPath } : {}),
        ...((input?.first_message ?? '').trim() ? { firstMessage: (input.first_message as string).trim() } : {}),
      };
      agents.upsert(def);
      // The renderer refreshes the Agents panel + avatars from this event.
      deps.emit({ type: 'agent-updated', agent: def });

      return result(
        `Created agent "${name}" (spawnable, preset "${presetName}", standard subagent toolset). ` +
        'It is now available in the pool — spawn it with agent_spawn or let the user manage it in the Agents panel.'
      );
    },
  };

  return { agentSpawnTool, agentEndTool, agentStatusTool, agentListTool, agentCreateTool };
}
