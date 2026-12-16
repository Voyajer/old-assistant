// Shared types used across main and renderer.

// Memory graph panel: a node is one memory (entity); an edge is a relation
// between two memories. `id` is the entity name (unique in the graph).
export interface MemoryNode {
  id: string;
  /** Short title shown on the node (the entity name). */
  label: string;
  /** The entity type (e.g. 'Memory', 'Person'); '' when unknown. */
  type: string;
  /** The full editable text (observations joined with newlines). */
  text: string;
}

export interface MemoryEdge {
  source: string;
  target: string;
  /** The relation type (e.g. 'related to'); '' when unknown. */
  label: string;
}

/**
 * Result of the `memory:graph` / `memory:refresh` IPC. `status` tells the
 * UI what to show: 'ok' (render the graph), 'not-connected' (memory server
 * is down or not configured), 'no-tools' (connected but no usable
 * list/search tool), 'error' (a call failed — see `message`).
 */
export interface MemoryGraphResult {
  status: 'ok' | 'not-connected' | 'no-tools' | 'error';
  message?: string;
  nodes: MemoryNode[];
  edges: MemoryEdge[];
  /** True when the node list was capped (see MAX_NODES in memory-graph.ts). */
  truncated: boolean;
  totalNodes: number;
  totalEdges: number;
}

// MCP servers panel: a read-only status snapshot of every MCP server the
// app knows about (the internal host + the external stdio servers from
// config.json). `state` drives the status dot: 'connected' (green),
// 'error' (red), 'not-started' (gray).
export interface McpToolInfo {
  name: string;
  /** The tool's description ('' when the server did not provide one). */
  description: string;
}

export interface McpServerStatus {
  /** Display name (e.g. 'memory', 'assistant (internal)'). */
  name: string;
  /** 'internal' (the app's own MCP host) or 'external' (config.json server). */
  kind: 'internal' | 'external';
  /** Transport summary (e.g. 'stdio: npx -y @modelcontextprotocol/server-memory' or 'http://127.0.0.1:8790/mcp'). */
  transport: string;
  /** 'connected' | 'error' | 'not-started' (drives the status dot). */
  state: 'connected' | 'error' | 'not-started';
  /** Error message when state is 'error' (e.g. spawn failure, bind failure). */
  error?: string;
  /** Number of tools the server exposes (0 when not connected). */
  toolCount: number;
  /** The tool names (with descriptions when available). */
  tools: McpToolInfo[];
}

export interface McpStatus {
  servers: McpServerStatus[];
  /** The internal host's endpoint (e.g. 'http://127.0.0.1:8790/mcp'). */
  internalUrl: string;
  /** The bearer token, MASKED (first 4 chars + '••••'); never the full token. */
  internalTokenMasked: string;
  /** True when the internal host is enabled in config (it may still fail to bind). */
  internalEnabled: boolean;
}

export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface ContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
}

export interface ChatMessage {
  /**
   * Item 17: stable per-message id (assigned by the main process when the
   * message is created / backfilled on load). Lets the UI edit/delete a
   * specific bubble. Optional for forward/back compat (old files backfill on
   * load); the LLM provider ignores it.
   */
  id?: string;
  role: Role;
  content: string | ContentPart[];
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  /**
   * Group chat only: true for internal LLM-context notes (e.g. the silent
   * per-turn tool-use note) that must NEVER be rendered as a bubble, restored
   * into the UI, or read aloud by TTS. The renderer filters on this marker in
   * every path that turns chat.messages into UI/speech.
   */
  hiddenFromUI?: boolean;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  approval: 'none' | 'gated';
  execute(input: any, ctx: ToolContext): Promise<ToolResult>;
}

/**
 * Item 11/19: a tool's registry entry without its (non-serializable) execute
 * function — what the `tools:list` IPC returns so the renderer can build the
 * per-agent allowed-tools checklist + auto-approved tree. `gated` is true when
 * the tool normally prompts for approval (registry `approval === 'gated'`);
 * self-gated tools (read_chat, agent_spawn, …) are NOT flagged — they gate
 * themselves in execute() with a richer prompt kind.
 */
export interface ToolInfo {
  name: string;
  description: string;
  /** True when the tool's registry approval is 'gated' (the generic "Run tool" prompt). */
  gated: boolean;
}

export interface ToolContext {
  stop: StopFlag;
  emit: (e: UIEvent) => void;
  // Populated as modules come online (M2+).
  pty?: PtyManager;
  display?: DisplayBackend;
  memory?: MemoryClient;
  /**
   * Precision aiming: the per-chat aim state (frame stack + capture cache)
   * used by screenshot / zoom_region / resolve_cell / mouse. One instance per
   * chat, threaded through AgentDeps so concurrent chats never share stacks.
   */
  aim?: import('../main/aim/state').AimState;
  /**
   * Phase 6: called by the `start_new_chat` tool after a successful
   * rotation so the agent loop ends the current task cleanly — no further LLM
   * call, and nothing is appended to the (now cleared) history. The new chat
   * begins with the user's next message.
   */
  onChatRotated?: () => void;
  /**
   * context-management callbacks wired to the calling agent's
   * context-item machinery. The model's `unload_attachment` /
   * `reload_attachment` tools use these to swap a context item's parts in/out
   * of the LLM context (and emit the `context-notification` UIEvent).
   */
  contextTools?: {
    /** Unload a context item (replace its parts with a placeholder). Returns a human-readable result. */
    unloadAttachment: (id: string) => string;
    /** Reload a previously unloaded context item (restore its parts). Returns a human-readable result. */
    reloadAttachment: (id: string) => string;
  };
}

export interface ToolResult {
  content: string | ContentPart[];
  isError?: boolean;
}

export interface StopFlag {
  isSet(): boolean;
  set(): void;
  clear(): void;
}

// UI events emitted from the main process to the renderer.
// UI events emitted from the main process to the renderer.
//
// D1 (multi-chat): every chat-scoped event carries `chatId` so the renderer
// can route it to the right ChatView. The main process wraps `emit` so the
// runtime's chatId is stamped automatically. Global events (`log`,
// `emergency-stop`) carry no chatId.
export type UIEvent =
  | { type: 'delta'; chatId: string; text: string }
  // Phase 3 (Part C): a reasoning/thinking delta from a thinking model.
  // Emitted as it streams in (before the turn's 'delta' events). Item 15:
  // `agentName` labels the thinking bubble (which agent is thinking).
  | { type: 'thinking'; chatId: string; agentName: string; text: string }
  // Time-to-first-token for the current assistant turn (ms from request start
  // to the first content delta). Always precedes the first 'delta' of the turn.
  | { type: 'first-token'; chatId: string; ms: number }
  | { type: 'tool-start'; chatId: string; call: ToolCall }
  | { type: 'tool-end'; chatId: string; call: ToolCall; result: ToolResult }
  | { type: 'approval-request'; chatId: string; request: PermissionRequest }
  | { type: 'approval-resolved'; chatId: string; id: string; decision: ApprovalDecision; request?: PermissionRequest }
  // Terminal approval rework (spec §5/§6): the four-button + deferred/queued
  // contract. `approval-request` now carries the terminal fields below; these
  // events drive the pending-approvals badge + the settings rule lists.
  // A NEW pending (deferred) request was created (badge + OS notification).
  | { type: 'approval-pending'; chatId: string; request: PendingApprovalInfo }
  // A pending request was RESOLVED (answered by the user, or expired).
  | { type: 'approval-pending-resolved'; chatId: string; id: string; status: 'approved' | 'denied' | 'blocked' | 'expired'; reason?: string }
  // The command-rule lists changed (settings UI refresh).
  | { type: 'command-rules-changed'; chatId?: string }
  | { type: 'task-done'; chatId: string; reason: 'done' | 'stopped' | 'max-steps' | 'error' | 'waiting-approval'; error?: string }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  // M4: emitted when the emergency stop fires (global hotkey or the Stop button).
  | { type: 'emergency-stop' }
  // Phase 2: emitted when a task starts (the renderer turns on its busy
  // indicator). Always precedes the first 'delta'/'tool-start' of the task.
  // `attachments` carries the metadata of the files folded into this
  // message (id, name, kind, previewUrl?) so the renderer can render
  // thumbnails above the sent text in the user bubble.
  | { type: 'task-start'; chatId: string; message: string; attachments?: AttachmentMeta[] }
  // Phase 2: the FIFO of queued messages changed (queued or cancelled).
  // `queued` is the current list, oldest first.
  | { type: 'queue-updated'; chatId: string; queued: QueuedMessage[] }
  // Phase 5 (Subtask 6): current context-window usage (estimated tokens).
  // Emitted after building messages and after appending tool results.
  | { type: 'context-usage'; chatId: string; used: number; max: number }
  // Phase 5 (Subtask 6): a context-overflow strategy was applied (the renderer
  // shows a brief notice, e.g. "Context: evicted 3 images to save space").
  | { type: 'context-action'; chatId: string; action: string; freed: number }
  // Memory panel: the agent called a memory tool (the renderer shows a
  // transient "🧠" chip in the chat status area). `tool` is the full tool
  // name (MCP 'memory__search_nodes', or the scoped factory tools
  // 'memory_save' / 'memory_global_save'); `scope` (item 36) is the memory
  // scope it belongs to ('global' or an agent name); `args` is the parsed
  // argument object ({} when unparseable).
  | { type: 'memory-access'; chatId: string; tool: string; args: Record<string, unknown>; scope?: string }
  // the model unloaded/reloaded an attachment from context (the
  // renderer shows a transient "📦" chip in the chat, like the memory chip).
  | { type: 'context-notification'; chatId: string; action: 'unloaded' | 'reloaded'; name: string }
  // Phase 6: the agent started a fresh chat via the start_new_chat
  // tool (the old chat was saved, the agent's history cleared, and the UI
  // rotated to the new chat). `reason` is the agent's stated reason (may be
  // empty); `chatId` is the new chat's id. The renderer clears the visible
  // chat and shows a "🔄 Started a new chat (reason: …)" system notice.
  // `fromChatId` is the rotated chat's id (the tab to replace); `chatId` is
  // the fresh chat's id. P1.5: the renderer swaps the tab using both.
  | { type: 'chat-rotated'; reason: string; chatId: string; fromChatId: string }
  // Multi-agent (task system): the shared task list for a project changed
  // (add/done/undone/edit/move/del). The renderer refreshes the Tasks panel
  // (and any in-chat checklist) from the main process. `summary` is the
  // one-line progress (e.g. "5/9 done, 1 in progress, 1 blocked") so the
  // panel header can update without a second round-trip.
  | { type: 'task-updated'; chatId: string; projectId: string; summary: string }
  // Multi-agent (agent pool): a subagent chat was spawned by the main agent.
  // The renderer shows a live "🤖 <agent> spawned" indicator. `mainChatId` is
  // the chat that called agent_spawn; `spawnedChatId` is the new 3-participant
  // chat; `agentName` is the subagent's pool name. `chatId` = spawnedChatId
  // (the event is about the spawned chat; the renderer opens its tab).
  | { type: 'agent-spawned'; chatId: string; mainChatId: string; spawnedChatId: string; agentName: string }
  // Multi-agent (agent pool): a spawned chat was closed via agent_end (or the
  // failure path). `status` is the REPORT's status (done/blocked/failed). The
  // renderer shows a live "🏁 <agent> ended (status)" indicator.
  | { type: 'agent-ended'; chatId: string; mainChatId: string; spawnedChatId: string; agentName: string; status: 'done' | 'blocked' | 'failed' }
  // Multi-agent (agent pool): the current status of a spawned chat, polled by
  // the renderer's live indicator. 'running' (open), 'ended' (agent_end done),
  // or 'failed' (failure path).
  | { type: 'agent-status'; chatId: string; spawnedChatId: string; status: 'running' | 'ended' | 'failed' }
  // Multi-agent (Phase 3, turn protocol): a group-chat turn trace. Emitted by
  // the MultiAgentManager at each turn boundary so the renderer can show a
  // live "who's speaking" indicator (Phase 4). `kind`: 'start' (the agent
  // began its turn), 'pass' (the agent explicitly passed — the manager logs
  // a dim system notice; the [PASS] text is NOT merged into the chat), or
  // 'post' (the agent posted a real message, merged into the shared chat).
  | { type: 'agent-turn'; chatId: string; agentName: string; kind: 'start' | 'pass' | 'post' }
  // Multi-agent (Phase 3, turn protocol): the floor (who may speak next)
  // changed in a group chat. `holder` is 'user' or an agent name. The
  // renderer renders this as the live floor indicator (Phase 4).
  | { type: 'group-floor'; chatId: string; holder: string }
  // Timers: a named countdown/reminder fired. The renderer shows a transient
  // "⏰ <name>" chip. `message` is the timer's payload (may be empty);
  // `taskId` is set when the timer was tied to a task; `taskTitle` (D5) is the
  // linked task's title; `markedDone` (item 13/D5) is true when the linked
  // task was automatically marked done on fire; `missed` is true when the
  // timer was due while the app was closed and fired promptly on startup.
  | { type: 'timer-fired'; chatId: string; name: string; message: string; taskId?: string; taskTitle?: string; markedDone?: boolean; missed: boolean }
  // D1: a chat was deleted (item 18). The renderer closes its tab; the main
  // process follows with `chat:opened` for the next most-recent chat.
  | { type: 'chat-deleted'; chatId: string }
  // Item 34: a chat's attachment list changed (file_read / screenshot /
  // user-pick). The renderer refreshes the @-menu suggestions for that chat.
  | { type: 'chat-attachments-updated'; chatId: string; attachments: ChatAttachmentRef[] }
  // Item 30: an agent definition changed (created/edited/removed). The
  // renderer re-renders the agents list (portraits) and any in-flight bubbles.
  | { type: 'agent-updated'; agent: AgentDefinition }
  // ST-style rework: a character card changed (created/edited). The renderer
  // re-renders the Characters panel grid + any avatars/name labels for `name`.
  | { type: 'character-updated'; name: string }
  // ST-style rework: a character was deleted. `referencedBy` lists chat ids
  // that still reference it (their stamped names remain; avatars fall back).
  | { type: 'character-removed'; name: string; referencedBy: string[] }
  // ST-style rework: a chat's membership or group settings changed (member
  // added/removed, muted, reordered, renamed, strategy changed). The renderer
  // refreshes the chat header + group popover for that chat.
  | { type: 'group-updated'; chatId: string }
  // ST-style rework: a chat's main character was switched (the user is now
  // talking to `name`). The renderer updates the header selector, title and
  // thinking-bubble label for that chat.
  | { type: 'character-changed'; chatId: string; name: string }
  // D8: a subagent's gated tool call was routed to the main agent for a
  // decision (the user is NOT prompted). `request` carries the subagent's
  // tool call + justification. The main agent decides via the
  // subagent_permission_grant/deny tools.
  | { type: 'subagent-perm-request'; chatId: string; request: SubagentPermissionRequest }
  // D8: the main agent decided a subagent's permission request. `byAgent` is
  // the main agent's name (the decider).
  | { type: 'subagent-perm-decision'; chatId: string; requestId: string; decision: 'allow' | 'deny'; byAgent: string };

// The raw event shape the Agent emits (before the ChatRuntime stamps chatId).
// Identical to UIEvent but with `chatId` optional on every variant, because the
// Agent is chat-agnostic: it emits raw events and the runtime it is bound to
// stamps the chatId on the way to the renderer. (The multi-agent manager and
// index.ts know their chatId and emit full UIEvents directly.)
type MakeChatIdOptional<T> = T extends { type: string }
  ? Omit<T, 'chatId'> & { chatId?: string }
  : T;
export type RawUIEvent = MakeChatIdOptional<UIEvent>;

/** Phase 2: a message waiting in the FIFO queue to run after the current task. */
export interface QueuedMessage {
  id: string;
  text: string;
  enqueuedAt: number;
}

/**
 * The user's approval decision. 'allow' | 'deny' | 'always' are the classic
 * three; the terminal approval rework adds the four-button 'never' (see
 * PermissionDecision.outcome for how blocked/deferred/expired are modelled
 * WITHOUT widening this union — keeping every existing consumer intact).
 */
export type ApprovalDecision = 'allow' | 'deny' | 'always' | 'never';

/**
 * Non-terminal approval adapters (chat-access, skill-write, setup, character,
 * new-chat) map the gate's full ApprovalDecision onto their own narrower
 * contract — these kinds have no four-button terminal prompt, so 'never'
 * degrades to a plain 'deny' here (the gate never returns it for them).
 */
export type GateDecisionResult = Exclude<ApprovalDecision, 'never'>;

// Phase 0: generic permission system (shared abstractions).
// A permission request of any kind. `kind` distinguishes the action type so
// the UI can render the right prompt and the policy can be per-kind.
export type PermissionKind =
  | 'tool'            // a gated tool call (existing behavior)
  | 'chat-access'     // model wants to read another chat
  | 'skill-write'     // model wants to create/modify a skill
  | 'new-chat'        // model wants to start a fresh chat
  | 'attachment'      // model wants to unload/reload an attachment
  | 'autonomous'      // model wants to continue autonomously
  | 'setup'           // Phase 8: model wants to run a setup script
  | 'new-agent'       // item 3 (D11): model wants to create a new agent (gated; no 'always')
  | 'join-chat'       // ST rework: model wants to add a character to the CURRENT chat
  | 'leave-chat'      // ST rework: model wants to remove a character from the CURRENT chat
  | 'set-main';       // ST rework: model wants to switch the CURRENT chat's main character

/**
 * Terminal approval rework: the parse/evaluation detail for a `terminal`
 * approval prompt (spec §1–§4). Carried on PermissionRequest.terminalInfo so
 * the renderer can show every segment + the editable proposed rules (one per
 * segment, with checkboxes) and gray out the Always option for segments in the
 * always-prompt list (redirection / env vars / wrappers / unparseable).
 */
export interface TerminalApprovalInfo {
  /** The full command string. */
  command: string;
  /** Every segment of the command (split on &&, ||, ;, |, newlines + subshells). */
  segments: string[];
  /** One proposed ALWAYS rule (leading tokens) per segment, aligned with segments. */
  proposedRules: string[][];
  /** Per segment: true when it is in the always-prompt list (no Always rule possible). */
  alwaysPrompt: boolean[];
  /** True when the command could not be parsed cleanly (always prompts). */
  unparseable: boolean;
}

export interface PermissionRequest {
  id: string;                 // unique; used to resolve
  kind: PermissionKind;
  // For kind === 'tool': the ToolCall. For others: a human-readable summary.
  call?: ToolCall;
  /**
   * Item 19: the tool name for SELF-gated requests (kind 'chat-access',
   * 'skill-write', 'setup', …) that carry no ToolCall. Lets the gate's
   * per-agent auto-approve hook match them against `autoApprovedTools`.
   */
  toolName?: string;
  summary: string;            // e.g. "Read chat 'Fix the login bug'"
  detail?: string;            // optional longer text (e.g. skill body)
  // The agent that is asking (for multi-agent labeling; 'main' today).
  agentId: string;
  // The key to remember when the user chooses 'always' (tool name+arg-key,
  // chat id, skill id…). Used by the PermissionGate to persist the allowlist.
  rememberKey?: string;
  // D1: the chat that is requesting (the renderer routes the approval UI into
  // that chat's ChatView). Set by the per-chat agent's requestApproval.
  chatId?: string;
  // D9 (item 27): the RAW per-call wait requested by the LLM via the gated
  // tool's optional `approval_wait_seconds` argument (-1 = wait indefinitely).
  // The PermissionGate clamps it against config.agent.approvalWaitSeconds and
  // publishes the resolved value on `waitSeconds` before emitting.
  requestedWaitSeconds?: number;
  // D9 (item 27): the countdown (seconds) the renderer shows before the
  // request auto-resolves, as RESOLVED by the PermissionGate: the global
  // default (config.agent.approvalWaitSeconds) unless the LLM requested a
  // longer wait; -1 = indefinite (no countdown). The renderer pauses the
  // countdown on hover (approvalPause/approvalResume IPC); the main-side
  // timer is authoritative.
  waitSeconds?: number;
  // Terminal approval rework (spec §1–§4): the parse/evaluation detail for a
  // `terminal` prompt — every segment, the editable proposed rules (one per
  // segment, with checkboxes), and which segments are in the always-prompt
  // list. Only set for terminal tool requests.
  terminalInfo?: TerminalApprovalInfo;
}

/**
 * Terminal approval rework: the pending (deferred) approval record as the
 * renderer sees it (mirrors main/pending-approvals.ts PendingApproval). Carried
 * by the `approval-pending` UIEvent (badge + OS notification) and returned by
 * the `pending-approvals:list` / `pending-approvals:get` IPC.
 */
export interface PendingApprovalInfo {
  id: string;
  chatId: string;
  tool: string;
  args: Record<string, unknown>;
  cwd?: string;
  agentName: string;
  command?: string;
  proposedRules: string[][];
  created: number;
  status: 'pending' | 'approved' | 'denied' | 'blocked' | 'expired';
  reason?: string;
  resolvedAt?: number;
}

/**
 * Terminal approval rework: a persisted command rule (whole tokens) as the
 * renderer sees it (mirrors main/command-parser.ts CommandRule). Returned by
 * the `command-rules:list` IPC and the settings UI edits these.
 */
export interface CommandRuleInfo {
  tool: string;
  type: 'always' | 'never';
  tokens: string[];
  reason?: string;
  created: number;
  isDefault?: boolean;
}

/**
 * D8 (item 38): a subagent's gated tool call, routed to the MAIN agent for a
 * decision instead of prompting the user. The main agent's runtime receives it
 * (idle → a turn with a system message; busy → an inbox nudge) and decides via
 * the subagent_permission_grant / subagent_permission_deny tools. The user
 * sees two system notices in the main chat (request + decision).
 */
export interface SubagentPermissionRequest {
  /** Unique id; used to resolve the subagent's pending approval promise. */
  id: string;
  /** The MAIN chat that decides (the subagent's parent). */
  chatId: string;
  /** The subagent's pool name (the requester). */
  subagentName: string;
  /** The gated tool name (e.g. 'terminal'). */
  toolName: string;
  /** The parsed tool arguments. */
  args: Record<string, unknown>;
  /** The subagent's stated justification for the call. */
  justification: string;
}

/**
 * Terminal approval rework: the RICH outcome of a terminal approval, carried on
 * PermissionDecision.outcome so the agent loop can build the exact tool-result
 * message the spec requires (deny / blocked / deferred / queue-full / never)
 * without knowing the rule mechanics — WITHOUT widening the ApprovalDecision
 * union (which every existing `Promise<ApprovalDecision>` consumer depends on).
 *  - `kind` is the system outcome: 'blocked' (NEVER rule), 'deferred'
 *    (countdown expired → pending queue), 'queue-full' (per-chat cap),
 *    'always-rejected' (Always clicked on an always-prompt segment — no rule
 *    saved, command still runs).
 *  - `message` is the tool-result text the agent sees.
 */
export interface ApprovalOutcome {
  kind: 'blocked' | 'deferred' | 'queue-full' | 'always-rejected';
  /** Tool-result text for the agent (spec §5/§6 messages). */
  message: string;
  /** The pending-request id (deferred outcomes). */
  requestId?: string;
  /** The matched/saved rule tokens (blocked outcome). */
  ruleTokens?: string[];
  /** Reason text (blocked / expired). */
  reason?: string;
}

export interface PermissionDecision {
  decision: ApprovalDecision;  // 'allow' | 'deny' | 'always' | 'never'
  // For 'always', the key to remember. Defaults to the request's rememberKey.
  rememberKey?: string;
  // D9 (item 27): true when the gate auto-resolved this request because its
  // approval countdown expired (the user never answered). Under the terminal
  // approval rework the expiry DEFERS the request (never denies) unless
  // config.agent.approvalOnTimeout === 'deny'.
  timedOut?: boolean;
  // D9 (item 27): the effective wait (seconds) that was in force when this
  // decision landed (the countdown the banner showed). Set on timeout so the
  // agent's tool result can state how long it waited.
  waitSeconds?: number;
  // Terminal approval rework (spec §3/§5/§6): the rich outcome for terminal
  // requests — 'blocked' (NEVER rule matched), 'deferred' (countdown expired →
  // pending queue), 'queue-full' (per-chat cap), or 'always-rejected' (Always
  // clicked on an always-prompt segment — no rule saved, command still runs).
  // `outcome.message` is the exact tool-result text the agent sees, so the
  // agent loop needs no rule mechanics. Undefined for non-terminal requests.
  outcome?: ApprovalOutcome;
}

// Phase 4 (Subtask 5): file attachments (images, PDFs, text/code files).
/** The kind of an attached file (drives how it is processed and previewed). */
export type AttachmentKind = 'image' | 'pdf' | 'text';

/**
 * attachment metadata carried by the `task-start` UIEvent so the
 * renderer can render thumbnails above the sent text in the user bubble.
 * `previewUrl` is a data URL (images: the image; PDFs: the rendered page-1
 * thumbnail) — undefined for text files (rendered as a file chip).
 */
export interface AttachmentMeta {
  id: string;
  name: string;
  kind: AttachmentKind;
  previewUrl?: string;
  /** The original file path the attachment was loaded from (when known). */
  path?: string;
}

/**
 * Metadata for a picked file, returned by the `attachments:pick` IPC.
 * `previewUrl` is a data URL (images only) for the chip thumbnail.
 * `error` is set when the file could not be processed (e.g. poppler-utils
 * missing for a PDF) — such attachments are shown red and NOT sent.
 */
export interface AttachmentInfo {
  id: string;
  name: string;
  kind: AttachmentKind;
  size: number;
  previewUrl?: string;
  error?: string;
  /** The original file path the attachment was loaded from (when known). */
  path?: string;
}

/**
 * A reference to a processed attachment, sent with a task so the main
 * process can fold its ContentPart[] into the user message.
 */
export interface AttachmentRef {
  id: string;
  name: string;
  kind: AttachmentKind;
  /** The original file path the attachment was loaded from (when known). */
  path?: string;
}

// Phase 5: chat persistence.
/**
 * A reference to a durable attachment stored under `attachments/<id>/`
 * (Phase 4). ChatMeta stores ONLY these references — the durable files
 * (original + meta.json + pages/) live in the attachment store, and previews
 * are rehydrated from `meta.json` when a chat is loaded.
 */
export interface ChatAttachmentRef {
  id: string;
  name: string;
  kind: AttachmentKind;
  /**
   * The original file path the attachment was loaded from (set for
   * tool-loaded files like file_read / screenshot_region so the chat record
   * carries where the content came from). Optional — user-picked attachments
   * are stored without it (the durable copy under attachments/<id>/ is the
   * source of truth).
   */
  path?: string;
  /**
   * The file size in bytes at attach time. Used as part of the dedup key
   * (same name + same size ⇒ same file) when the path is not available.
   */
  size?: number;
}

/**
 * One persisted chat: metadata + the full message history. Stored as a single
 * JSON file per chat at `chats/<id>.json` (see chat-store.ts). `messages`
 * reuses the LLM ChatMessage shape (user/assistant/tool turns, including
 * tool_calls and ContentPart[] bodies with data-URL images).
 */
export interface ChatMeta {
  id: string;
  /** The agent that owns this chat ('main' today; per-agent scoping later). */
  agentId: string;
  /**
   * ST-style rework: the character the user is talking to (the "main" /
   * primary participant). Backfilled on load for pre-existing chats. In a
   * group chat this is the anchor — listed first in default order, used as
   * the natural-order fallback speaker, and what the `'main'` alias resolves
   * to. Changeable at runtime via `chat:set-character`.
   */
  characterId?: string;
  /**
   * Multi-agent (task system): the stable project id this chat belongs to.
   * It scopes the shared task list (tasks/<projectId>.json) and SURVIVES
   * start_new_chat rotation — a rotated chat inherits the same projectId so
   * the checklist keeps working across rotations. Backfilled on load for
   * chats created before this field existed.
   */
  projectId: string;
  /** Display title (agent-generated; first user message until then). */
  title: string;
  /**
   * Phase 5 (issue 4): true once an LLM summary title has been generated for
   * this chat. Absent/false on older chats — they get a summary the next time
   * a turn completes. The derived first-message title stands as fallback.
   */
  titleGenerated?: boolean;
  /** Epoch ms when the chat was created. */
  createdAt: number;
  /** Epoch ms of the last message (drives list ordering). */
  updatedAt: number;
  messages: ChatMessage[];
  /** References to the attachments used in this chat (durable files live under attachments/<id>/). */
  attachments: ChatAttachmentRef[];
  // --- Multi-agent (agent pool): spawned/group chat fields (Phase 2/3) ---
  /**
   * Multi-agent: the agent names participating in this chat (e.g.
   * ['main', 'researcher']). The user is implicit. Defaults to [agentId] for
   * pre-existing single-agent chats (backfilled on load).
   */
  participants?: string[];
  /** The chat id of the main chat that spawned this one (spawned chats only). */
  spawnedBy?: string;
  /** The subagent's pool name (spawned chats only). */
  spawnedAgent?: string;
  /** True once agent_end() closed a spawned chat (it stays readable via read_chat). */
  closed?: boolean;
  /**
   * Multi-agent (Phase 4, group controls): per-chat group settings, persisted
   * by the UI (SillyTavern pattern). `strategy` is the reply strategy
   * (default 'natural-order'), `handling` the generation handling mode
   * (default 'swap-cards'), `muted` the muted member names, and `order` the
   * explicit member order (display names). v1 persists/displays these; the
   * runtime reads `order`/`muted` when building the fixed turn order.
   */
  group?: {
    /**
     * ST reply-strategy mapping (SillyTavern NATURAL/LIST/POOLED/MANUAL =
     * 0/1/2/3). Default 'natural-order'. See multi-agent.ts activation.
     */
    strategy?: 'natural-order' | 'list' | 'pooled' | 'manual';
    handling?: string;
    /** Muted member names (ST disabled_members) — they never speak. */
    muted?: string[];
    /** Explicit member order (character names). */
    order?: string[];
    /** ST group.name: the group's display name. */
    name?: string;
    /** ST avatar_url: the group avatar (data URL). */
    avatar?: string;
    /** ST allow_self_responses: a speaker may speak twice in a row. */
    allowSelfResponses?: boolean;
  };
}

// ST-style rework: characters are chara_card_v2 files (one per character at
// characters/<name>.json, see main/characters.ts) with app-specific runtime
// settings in the card's `extensions.assistant` block — exactly how
// SillyTavern uses `extensions`.
/**
 * App-specific per-character runtime settings, stored at
 * `card.data.extensions.assistant`. All fields optional except `spawnable`
 * (defaults applied by CharacterStore.get()). Per-character tool permissions
 * are KEPT: `allowedTools` restricts the registry for this character only,
 * and `autoApprovedTools` auto-approves gated tools for this character only.
 */
export interface AssistantExt {
  /** Model name; optional → defaults to the main model. */
  model?: string;
  /** Restricted toolset; undefined/empty = full registry (user chats). */
  allowedTools?: string[];
  /** Whether the main agent may pull this character into a chat / spawn it. */
  spawnable: boolean;
  /** Name of a SamplingPreset (see presets.json, PresetStore). */
  samplingPreset?: string;
  /** Tool names this character runs WITHOUT an approval prompt. Default []. */
  autoApprovedTools?: string[];
  /** ST talkativeness 0..1 (default 0.5) — natural-order activation odds. */
  talkativeness?: number;
  /**
   * Fix 4: optional per-agent TTS voice — a piper .onnx file name (or path) or
   * an OpenAI voice name. Empty/undefined = use the global default
   * (speech.tts.defaultVoice), then the provider fallback.
   */
  voice?: string;
}

/** Cheap list/grid row for the Characters panel (one per card file). */
export interface CharacterSummary {
  name: string;
  /** First ~140 chars of data.description (or personality as fallback). */
  description: string;
  tags: string[];
  /** Data URL of the character's avatar, if any. */
  avatar?: string;
  spawnable: boolean;
}

/** Full record for the editor + runtime: card + assistant ext (defaults applied). */
export interface CharacterRecord {
  /** == file stem == participants[] key. Reserved names: 'main', 'user'. */
  name: string;
  card: CharacterCard;
  assistant: AssistantExt;
}

/** A file asset referenced by a character card. */
export interface CharacterAsset {
  /** The asset's name (used as the file name in the card's assets dir). */
  name: string;
  /** The source path or URL the asset was copied from. */
  src: string;
}

/**
 * Normalized character card (chara_card_v2, SillyTavern format). Only fields
 * that are present are set. Defined in shared (was main/personality.ts) so
 * both the main process and the renderer can reference it without a circular
 * import through personality.ts.
 */
export interface CharacterCard {
  name?: string;
  /** Main personality/behavior text. */
  description?: string;
  personality?: string;
  scenario?: string;
  /** Shown as the character's opening chat message (ST first_mes). */
  firstMessage?: string;
  /** Example dialogue (<<USER>>/<<CHAR>> format) — helps the LLM match tone. */
  mesExample?: string;
  creatorNotes?: string;
  /** Card-level system prompt — injected as an ADDITIONAL instruction block. */
  systemPrompt?: string;
  postHistoryInstructions?: string;
  spec?: string;
  specVersion?: string;
  /** ST data.tags: free-form tags for the character. */
  tags?: string[];
  /** ST data.creator. */
  creator?: string;
  /** ST data.character_version. */
  characterVersion?: string;
  /** ST data.extensions — app-specific settings live at extensions.assistant. */
  extensions?: Record<string, unknown>;
  /**
   * files the card references (e.g. an avatar image). Each `src` that
   * is a local file is copied into the card's safe storage dir
   * (`Storage.characterAssetsDir(name)`) so it survives the source being
   * deleted. `src` may also be a data URL (written to `assets/<name>`).
   */
  assets?: CharacterAsset[];
  /**
   * the card's avatar as a data URL or local path. When set, it is
   * copied to `assets/avatar.<ext>` in the card's assets dir so it is durable.
   */
  avatar?: string;
}

// Multi-agent (task system): the shared per-main-chat checklist.
/** A task's lifecycle status. */
export type TaskStatus = 'pending' | 'in_progress' | 'done' | 'blocked';

/**
 * One checklist item. `parent` is the parent task's id (null = top-level);
 * the flat array order in TaskList is the sibling order. The hierarchical
 * display number (e.g. "1.1.2") is COMPUTED from array position — it is
 * never stored — so siblings are always contiguous (1, 2, 3 — never 1, 3, 4).
 */
export interface Task {
  /** 't-<base36ts>-<rand>' */
  id: string;
  title: string;
  status: TaskStatus;
  /** Parent task id (null = top-level). */
  parent: string | null;
  note?: string;
  tags?: string[];
  /** Agent name (set to the subagent on spawn, cleared on end). */
  owner?: string;
  createdAt: number;
  updatedAt: number;
  /**
   * True when the status was set manually (task_edit) — parent auto-derive
   * must not clobber a manually-set status.
   */
  manuallySet?: boolean;
}

/**
 * The shared task list for one project (main-chat lineage). Stored as a
 * single JSON file at `tasks/<projectId>.json`. `tasks` is a flat array;
 * array order = sibling order (drives the computed numbering).
 */
export interface TaskList {
 /** Stable project id (main-chat lineage) — survives rotation. */
 projectId: string;
 tasks: Task[];
 updatedAt: number;
}

// Multi-agent (agent pool): sampling presets + agent definitions.
/**
 * The resolved sampling parameters for an agent (the effective values after
 * merging the agent's preset over the global config defaults). All fields are
 * optional — only the ones that are set are sent to the provider. Used by
 * AgentStore.resolveSampling() and the LLMClient per-agent overrides.
 */
export interface SamplingParams {
  temperature?: number;
  topP?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  maxTokens?: number;
}

/**
 * A user-made sampling preset. Each field is optional — only the
 * ones that are set override the global config defaults (see
 * AgentStore.resolveSampling). This plus per-agent model selection is what
 * makes each character unique.
 */
export interface SamplingPreset {
 /** Unique preset name (referenced by AgentDefinition.samplingPreset). */
 name: string;
 temperature?: number;
 topP?: number;
 presencePenalty?: number;
 frequencyPenalty?: number;
 maxTokens?: number;
}

/**
* One agent in the pool. The main agent (the one the user talks to) has
* `spawnable: false`; subagents have `spawnable: true` and may be spawned by
* the main agent via agent_spawn. Stored in agents.json (see AgentStore).
*/
export interface AgentDefinition {
 /** Unique human-readable name (e.g. 'Assistant', 'researcher'). */
 name: string;
 /** System-prompt fragment (the agent's persona). */
 persona: string;
 /** Model name; optional → defaults to the main model. */
 model?: string;
 /** Restricted toolset; default = SUBAGENT_DEFAULT_TOOLS (see agents.ts). */
 allowedTools?: string[];
 /** Whether the main agent may spawn this agent. */
 spawnable: boolean;
 /** Name of a SamplingPreset (see SamplingPreset). */
 samplingPreset?: string;
 /** Optional avatar (data URL or path). */
 avatar?: string;
 /**
  * Item 19: tool names this agent runs WITHOUT an approval prompt (the
  * PermissionGate auto-allows them for this agent only). Set from the
  * character-card auto-approve tree; new agents default to [] (D11).
  */
 autoApprovedTools?: string[];
 /**
  * Item 30: the avatar's file path (set by the character-card avatar picker;
  * `avatar` holds the data URL for rendering). Kept separate so the picker
  * can re-read the file without re-encoding.
  */
 avatarPath?: string;
 /**
  * Item 3: the character-card greeting — what the agent says when first
  * addressed. Set by agent_create (optional); undefined for seeded agents.
  */
 firstMessage?: string;
}

/**
* The static agent pool: the agents the main agent can spawn from, plus the
* sampling presets they reference. Stored as a single JSON file at
* `agents.json` in the storage root (see Storage.agentsPath).
*/
export interface AgentPool {
 agents: AgentDefinition[];
 presets: SamplingPreset[];
}

/**
 * Phase 4 (Subtask 5): an item currently in the conversation context
 * (a later phase renders these in a "context panel" with delete buttons).
 * Recorded when attachments are folded into a sent message and when the
 * screenshot tool's image enters the conversation.
 */
export interface ContextItem {
  id: string;
  name: string;
  kind: AttachmentKind;
  addedAt: number;
  source: 'attachment' | 'screenshot' | 'tool';
  /**
   * Item 21: the chat this item belongs to. Context items are strictly
   * per-chat — list_context / the context panel only ever see the current
   * chat's items, and deleting a chat purges its items (no cross-chat leak).
   * Absent on legacy in-memory items from before item 21 (treated as
   * unscoped until they are re-recorded).
   */
  chatId?: string;
  /** Phase 5 (Subtask 6): estimated size in bytes (for the size-based image limit). */
  sizeBytes?: number;
  /**
   * a preview data URL for the context panel's thumbnail (images:
   * the image; PDFs: the rendered page-1 thumbnail; screenshots: the image).
   * Undefined for text files.
   */
  previewUrl?: string;
  /**
   * true when the model has unloaded this item from context (its
   * parts are replaced with a placeholder but kept for reload). The context
   * panel shows unloaded items dimmed with a "reload" affordance.
   */
  unloaded?: boolean;
}

/**
 * Phase 5 (Subtask 6): auto-limit settings for images in the context window
 * (persisted in the `context.imageLimit` config section, edited in the context panel).
 */
export interface ContextImageLimit {
  enabled: boolean;
  mode: 'count' | 'size';
  /** count: max number of images; size: max total MB. */
  value: number;
}

// Minimal interfaces for modules that come online in later milestones.
export interface PtySessionInfo {
  id: string;
  cwd: string;
  shell: string;
  createdAt: number;
}

export interface PtyManager {
  createSession(id: string, cwd?: string): void;
  write(id: string, data: string): void;
  /** Subscribe to a session's output. Returns an unsubscribe function. */
  onData(id: string, cb: (data: string) => void): () => void;
  /** Resize the PTY (called when the xterm.js view is fitted). */
  resize(id: string, cols: number, rows: number): void;
  /** Kill a session and free its resources. */
  kill(id: string): void;
  /** List all live sessions. */
  list(): PtySessionInfo[];
  /** True if a session with this id exists. */
  has(id: string): boolean;
  /**
   * Set the active completion marker for a session. While a marker is set,
   * the renderer stream is filtered to strip any line containing the marker
   * (so the terminal tool's sentinel is not visible in xterm.js). Pass null
   * to clear the marker.
   */
  setMarker(id: string, marker: string | null): void;
}

export type CompositorKind = 'gnome' | 'kde' | 'wlroots' | 'unknown';

export interface DisplayCapabilities {
  /** Screenshot via grim (wlroots) or xdg-desktop-portal (GNOME/KDE). */
  screenshot: boolean;
  /** Mouse/keyboard via ydotool (requires ydotoold + /dev/uinput access). */
  input: boolean;
  /** Human-readable reason a capability is unavailable (for tool errors). */
  screenshotDetail?: string;
  inputDetail?: string;
}

export interface DisplayBackend {
  /** Detected compositor (used by M5 system context). */
  type(): CompositorKind;
  /** Overall availability (any capability usable). */
  isAvailable(): boolean;
  /** Per-capability checks so tools can return helpful errors. */
  capabilities(): DisplayCapabilities;
  /** Capture the whole desktop as a PNG. */
  screenshot(): Promise<Buffer>;
  moveMouse(x: number, y: number): Promise<void>;
  click(x: number, y: number, button?: 'left' | 'right'): Promise<void>;
  /** Scroll the wheel: dy > 0 scrolls down, dy < 0 scrolls up. */
  scroll(dy: number): Promise<void>;
  /** Type a string (ydotool type). */
  typeText(text: string): Promise<void>;
  /** Press raw keycodes (Linux input-event-codes, e.g. 1=ESC, 28=Enter). */
  key(keycodes: number[]): Promise<void>;
  /**
   * M4: cancel any in-flight external command (ydotool/grim/portal).
   * Returns the number of child processes killed.
   */
  cancel(): number;
  /** M9: raw probe of the Wayland toolchain (used by the setup checker). */
  probe(): DisplayProbe;
}

export interface MemoryClient {
  recall(query: string): Promise<string>;
  save(content: string): Promise<void>;
}

// M8: character card persona (what the renderer needs from the card).
export interface PersonaSummary {
  /** Character name (shown in the window title). */
  name?: string;
  /** The card's first_mes — shown as the assistant's opening chat message. */
  firstMessage?: string;
}

// M9: Wayland setup/onboarding (setup checker report).
export type SetupCheckStatus = 'ok' | 'warn' | 'fail';

export interface SetupCheck {
  id: string;
  label: string;
  status: SetupCheckStatus;
  detail: string;
  /** Exact command to fix the issue (shown with a copy button in the UI). */
  fix?: string;
}

export interface SetupReport {
  checks: SetupCheck[];
  generatedAt: number;
  allOk: boolean;
  anyFail: boolean;
}

/**
 * Phase 7: raw probe of the in-process /dev/uinput backend.
 * `available` = koffi FFI loadable + /dev/uinput openable (cheap check).
 * `verified` = a full round-trip (register + confirm + destroy a throwaway
 * device) succeeded — the strongest signal the backend actually works.
 */
export interface UinputBackendProbe {
  /** The in-process uinput backend is available (FFI loadable + /dev/uinput openable). */
  available: boolean;
  /** A full register/verify/destroy round-trip succeeded. */
  verified: boolean;
  /** Why it is not available/verified (empty when ok). */
  detail: string;
}

/** M9: raw /dev/uinput probe (for the setup checker). */
export interface UinputProbe {
  exists: boolean;
  /** The current user can open it for read/write. */
  accessible: boolean;
  /** Why it is not accessible (empty when accessible). */
  detail: string;
  /** Raw getfacl output ('' when getfacl is unavailable). */
  acl: string;
  /** True when the ACL has a named-user entry (a temporary setfacl grant). */
  hasNamedUserAcl: boolean;
  /** The group owning the device (e.g. 'input'), '' when unknown. */
  group: string;
  /** Members of the owning group, [] when unknown. */
  groupMembers: string[];
  /** True when the user is a member of the owning group. */
  userInGroup: boolean;
  /** udev rules (in /etc or /usr/lib) that mention uinput. */
  udevRules: { path: string; content: string }[];
}

/** M9: raw probe of the Wayland toolchain (for the setup checker). */
export interface DisplayProbe {
  compositor: CompositorKind;
  /** XDG_SESSION_TYPE ('wayland' | 'x11' | '' when headless). */
  sessionType: string;
  grimPath: string | null;
  grimVersion: string | null;
  ydotoolPath: string | null;
  ydotooldPath: string | null;
  python3Path: string | null;
  /** python3 can `import gi` (needed by the portal screenshot helper). */
  pythonGi: boolean;
  /** DBUS_SESSION_BUS_ADDRESS is set (the portal needs the session bus). */
  dbusSessionBus: boolean;
  /** An xdg-desktop-portal process is running. */
  portalProcessRunning: boolean;
  /** The ydotoold daemon is currently running. */
  ydotooldRunning: boolean;
  uinput: UinputProbe;
  /** Phase 7: in-process uinput backend probe. */
  uinputBackend: UinputBackendProbe;
}
