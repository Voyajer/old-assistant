// Item 37: self_docs — a tool that injects knowledge of the assistant program
// itself into the agent's context, so the agent can answer user questions about
// how the program works (its tools, the multi-agent system, tasks, timers,
// memory, permissions, settings, and storage layout).
//
// The document is static (it describes the app, not its runtime state), so it
// lives here as a constant. The tool is approval 'none' — it only returns text
// into the model's own context.

import { Tool } from '../shared/types';

/** The self-documentation markdown returned by self_docs(). */
export const SELF_DOCS: string = [
  '# The Assistant program — self documentation',
  '',
  'You are running inside "Assistant", a local-LLM desktop assistant (an Electron app).',
  'It runs the user\'s local LLM model and gives it tools to read/write files, run a',
  'terminal, take screenshots, control the mouse, manage chats/tasks/timers, keep a',
  'knowledge-graph memory, and delegate work to subagents. The UI is a chat window with',
  'dockable panels (chats, tasks, timers, agents, character card, MCP servers, memory).',
  '',
  '## LLM providers',
  '- The model endpoint is configured in Settings > LLM. Supported providers: LM Studio,',
  '  Ollama, llama.cpp, vLLM, Unsloth Studio (all local, OpenAI-compatible), plus any',
  '  OpenAI-compatible server (OpenAI, xAI, custom). The provider is inferred from the',
  '  base URL unless set explicitly.',
  '- The context window is auto-detected at startup (asked from the provider\'s model',
  '  endpoint, with a binary-search completion probe as fallback for unknown local',
  '  models) and cached per model in config.json; an explicit value in Settings wins.',
  '- The "Load models" button in Settings > LLM fetches the server\'s /v1/models list',
  '  into the model-name dropdown (with context lengths when reported).',
  '',
  '## Chats',
  '- Every chat has its OWN agent runtime: its own conversation history, task list,',
  '  context items, and approval state. Multiple chats can be open at once (tabs), and a',
  '  background chat keeps running while you work in another tab.',
  '- "Start a new chat" (start_new_chat) rotates the current chat to a fresh one;',
  '  old chats remain in the Previous Chats list.',
  '- A chat\'s task list is shared with any subagent chats spawned from it.',
  '- Timers are owned by the chat that created them: when one fires, its message runs in',
  '  THAT chat (even if it is a background tab), and a linked task is resolved in that',
  '  chat\'s project — not in whatever tab happens to be active.',
  '',
  '## Multi-agent system',
  '- The agent pool (agents.json) holds named agents: the main agent ("Assistant", not',
  '  spawnable) plus spawnable subagents, each with a persona, optional model override,',
  '  sampling preset, toolset, and avatar.',
  '- agent_spawn creates a 3-participant group chat (user + main + subagent) whose first',
  '  message is a HANDOFF block. The subagent works, updates the shared task list, posts',
  '  a REPORT block, and calls agent_end; the REPORT is injected into the main chat and',
  '  the floor returns to the main agent.',
  '- Subagents run with a smaller step budget and a restricted toolset (no terminal/',
  '  mouse/screenshot by default). GUI control stays with the main agent.',
  '- If a subagent needs a gated tool, it is NOT shown to the user: the request is routed',
  '  to the main agent, which decides via subagent_permission_grant /',
  '  subagent_permission_deny (the user sees system notices in the main chat).',
  '- The main agent can create new agents with agent_create — each creation requires a',
  '  fresh user approval (there is no "always" for it).',
  '',
  '## Tools (by category)',
  '- Time: get_time.',
  '- System: terminal (gated), screenshot, screenshot_region, mouse (gated), file_read,',
  '  summarize_chat, setup (gated).',
  '- Context: list_context, unload_attachment, reload_attachment.',
  '- Chats: list_chats, read_chat (gated per chat), start_new_chat.',
  '- Tasks: task_add, task_done, task_undone, task_edit, task_move, task_del,',
  '  task_list, task_summary, task_clear. Task ids are shown in list output; use them',
  '  to reference tasks.',
  '- Timers: timer_set, timer_list, timer_cancel — named one-shot or recurring',
  '  countdowns that wake the agent when they fire (a fired timer can be tied to a task).',
  '- Agents: agent_spawn (gated), agent_end, agent_status, agent_list, agent_create',
  '  (gated).',
  '- Subagent permissions: subagent_permission_grant, subagent_permission_deny.',
  '- Skills: list_skills, load_skill, create_skill, modify_skill, delete_skill (writes',
  '  gated). Skills are reusable instruction files the model can load on demand.',
  '- Memory: memory_save / memory_search / memory_list / memory_update / memory_delete',
  '  write to YOUR OWN graph (scoped to the main agent), and memory_global_save /',
  '  memory_global_search / memory_global_list / memory_global_update /',
  '  memory_global_delete write to the shared GLOBAL graph. Both are persistent',
  '  knowledge graphs of entities/relations/observations. The raw MCP memory__* tools',
  '  (global scope) also exist but prefer the scoped memory_* names.',
  '',
  '## Permissions',
  '- Gated tools (terminal, mouse, chat access, skill writes, setup, spawning, agent',
  '  creation) pause the agent until the user answers the approval banner: Allow /',
  '  Deny / Always. "Always" remembers the choice for that tool+argument pattern',
  '  (permissions.json). The banner shows a live countdown to auto-deny (default from',
  '  Settings > Agent; hovering pauses it); a gated tool may also request a longer wait',
  '  via its approval_wait_seconds argument. On timeout the agent proceeds without the',
  '  tool. Approvals are routed to the chat that requested them — a background chat\'s',
  '  banner appears on ITS tab, not the active one.',
  '- Auto-approved tools (per character card) skip the prompt entirely for their agent.',
  '',
  '## UI conveniences (for the user)',
  '- Slash commands in a chat input: /tasks, /timers, /time, /context, /agents, /chats',
  '  open the matching panel or show quick info.',
  '- The character card (Settings > Character) sets the persona, avatar, and the',
  '  per-agent auto-approved tool list. A first-run setup wizard walks through',
  '  dependencies (uinput, speech models, MCP host).',
  '',
  '## Settings & storage',
  '- All data lives in the user\'s config dir under "assistant" (~/.config/assistant):',
  '  config.json (settings), permissions.json (remembered approvals), chats/ (one JSON',
  '  file per chat, full message history), tasks/<projectId>.json (task lists),',
  '  agents.json (agent pool + sampling presets), timers.json, skills/ (one file per',
  '  skill), characters/ (character card: persona + avatar + auto-approved tools),',
  '  attachments/ (durable attachment files).',
  '- Settings are edited in the settings window; most apply live without a restart.',
  '',
  'When answering questions about this program, prefer these facts over guessing; for',
  'live state (current tasks/timers/chats), use the corresponding tools.',
].join('\n');

/**
 * Build the self_docs tool (item 37). approval 'none' — it only returns static
 * text into the calling agent's context.
 */
export function createSelfDocsTools(): { selfDocsTool: Tool } {
  const selfDocsTool: Tool = {
    name: 'self_docs',
    description:
      'Returns documentation about THIS assistant program itself: what it is, its ' +
      'tools, the multi-agent system (spawning, HANDOFF/REPORT, subagent permission ' +
      'escalation), tasks, timers, memory, skills, permissions, settings, and where ' +
      'its data is stored. Call this when the user asks how the program works or ' +
      'about its features — it injects accurate knowledge into your context.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    approval: 'none',
    async execute(): Promise<{ content: string }> {
      return { content: SELF_DOCS };
    },
  };
  return { selfDocsTool };
}
