import { AppConfig } from './config';
import { LLMClient } from './llm';
import { ToolRegistry } from './registry';
// Shared context-budget ledger (plans/shared-context-ledger.md): the pure
// ledger + error classifier live in their own module; the heavy deps
// (attachments/storage/providers) are injected near the bottom of this file so
// unit tests can run the loop logic without Electron's storage layer.
import {
  ContextLedger,
  isContextOverflowError,
  parseOverflowContextSize,
  DEFAULT_POOL_TOKENS,
  DEFAULT_CONDENSE_THRESHOLD,
  DEFAULT_RESERVED_OUTPUT,
} from './context-ledger';
import { ContextManager, SUMMARIZE_PROMPT } from './context-manager';
import { AimState } from './aim/state';
import { estimateTokens, estimateImageBytes, IMAGE_TOKENS } from './tokens';
import {
  ApprovalDecision,
  ApprovalOutcome,
  AttachmentRef,
  ChatAttachmentRef,
  ChatMessage,
  ContentPart,
  DisplayBackend,
  MemoryClient,
  PtyManager,
  QueuedMessage,
  StopFlag,
  Tool,
  ToolCall,
  ToolContext,
  ToolResult,
  RawUIEvent,
} from '../shared/types';
import * as realAttachments from './attachments';
import {
  getContextWindow as realGetContextWindow,
  recordOverflowContextWindow as realRecordOverflowContextWindow,
} from './providers';

// --- Injected host deps (default = the real modules; tests swap them) --------
// agent.ts must stay loadable under plain `node --test` (no Electron), but
// attachments.ts / providers.ts pull in Electron's storage layer at module
// load. The indirection keeps production behavior identical while tests can
// replace these via __setAgentDepsForTest().
interface AgentHostDeps {
  /** The process-lifetime ledger singleton (index.ts wires the same one). */
  ledger: ContextLedger;
  getContextWindow: (cfg: AppConfig) => number;
  recordOverflowContextWindow: (model: string, tokens: number) => number | null;
  attachments: typeof realAttachments;
}

const host: AgentHostDeps = {
  // Default: a private ledger. index.ts calls setSharedLedger() at startup so
  // every agent + the delete/rotate hooks share ONE process-lifetime ledger.
  ledger: new ContextLedger(),
  getContextWindow: realGetContextWindow,
  recordOverflowContextWindow: realRecordOverflowContextWindow,
  attachments: realAttachments,
};

/** Test seam: swap the injected host deps (ledger, providers, attachments). */
export function __setAgentDepsForTest(deps: Partial<AgentHostDeps>): void {
  Object.assign(host, deps);
}

/** index.ts: use the process-lifetime ledger singleton (default: private). */
export function setSharedLedger(ledger: ContextLedger): void {
  host.ledger = ledger;
}

/** The shared ledger accessor used throughout the loop. */
function ledger(): ContextLedger {
  return host.ledger;
}

export interface AgentDeps {
  llm: LLMClient;
  registry: ToolRegistry;
  config: AppConfig;
  /**
   * Multi-agent (Phase 3): the step budget for this agent's turns. When set
   * (subagents), it overrides `config.agent.maxSteps` for every runLoop. When
   * omitted (the main agent), `config.agent.maxSteps` is used — so the
   * single-agent path is byte-identical to before.
   */
  maxSteps?: number;
  stop: StopFlag;
  emit: (e: RawUIEvent) => void;
  /**
   * Item 15: the agent's display name, stamped on `thinking` events so the
   * renderer can label the thinking bubble (which agent is thinking). The
   * Agent is chat-agnostic; the runtime that creates it supplies the name.
   */
  agentName?: string;
  /** PTY manager for the terminal tool (M2). */
  pty: PtyManager;
  /** Display backend for screenshot/mouse tools (M3). */
  display: DisplayBackend;
  /**
   * Precision aiming: the per-chat aim state (frame stack + capture cache)
   * threaded into ToolContext. Created once per chat by the runtime that owns
   * this agent, so concurrent chats never share zoom stacks and a
   * start_new_chat rotation gets a fresh one automatically.
   */
  aim?: AimState;
  /** M6: memory client (MCP memory server) threaded into ToolContext. */
  memory?: MemoryClient;
  /**
   * Memory panel: true when a registry tool name belongs to the memory server
   * (MCP tools are namespaced `${server}__${tool}`) or to the scoped factory
   * tools (item 36: `memory_*` / `memory_global_*`). When set, the loop emits
   * a 'memory-access' UIEvent for every memory tool call so the renderer can
   * show a transient indicator.
   */
  isMemoryTool?: (toolName: string) => boolean;
  /**
   * Item 36: the memory SCOPE a tool name belongs to ('global' or an agent
   * name), or null when it is not a memory tool. Stamped on the 'memory-access'
   * event so the chip can label which graph was touched.
   */
  memoryScopeForTool?: (toolName: string) => string | null;
  /**
   * Suspend the loop until the user makes an approval decision. The optional
   * second field is the terminal approval rework's RICH outcome (blocked /
   * deferred / queue-full / always-rejected) — the index.ts wiring carries it
   * off the gate's PermissionDecision. Undefined for non-terminal requests.
   */
  requestApproval: (call: ToolCall) => Promise<ApprovalDecision | { decision: ApprovalDecision; outcome?: ApprovalOutcome }>;
  /**
   * Item 19: the agent's per-agent auto-approved tool names (the character-
   * card tree). When a gated tool call matches one of these, it runs WITHOUT
   * an approval prompt for this agent only. Omitted/undefined = no per-agent
   * auto-approval (the Settings>agent autonomous mode still applies).
   */
  autoApprovedTools?: string[];
  /**
   * Phase 2: return the FRESH config (re-read from disk) so runtime
   * changes made in the settings window (e.g. toggling autonomous mode) apply
   * to the next tool-call decision without a restart. When omitted, the
   * startup snapshot (`config`) is used.
   */
  getConfig?: () => AppConfig;
  /**
   * Phase 2 (Part B): resolve every pending approval as 'deny'. Used by
   * interruptAndRun() so a loop suspended on the approval gate is unblocked
   * when the task is interrupted (aborting the LLM request alone would not
   * wake it). Mirrors the emergency-stop path.
   */
  denyPendingApprovals?: () => void;
  /**
   * Build the system prompt (base + system context + character card + memory).
   * M6: async — it may recall memories from the MCP memory server. The current
   * user message is passed so recall can be query-relevant.
   */
  buildSystemPrompt: (userMessage: string) => Promise<string>;
  /**
   * Phase 5: called whenever the conversation history changes
   * (a user/assistant/tool message is committed, or the history is
   * loaded/cleared). The caller (index.ts) uses this to persist the current
   * chat (debounced) so a chat is saved as it progresses.
   */
  onHistoryChange?: () => void;
  /**
   * Item 10: resolve an `@name` attachment reference to the chat's attachment
   * record (so the agent can re-load the attachment into context when the
   * user references it but it is no longer in context). Wired to index.ts
   * (looks up currentChat.attachments by name). Returns null when unknown.
   */
  resolveAttachmentRef?: (name: string) => ChatAttachmentRef | null;
  /**
   * Item 21: the agent's CURRENT chat id (dynamic — a start_new_chat rotation
   * re-points it). Context items recorded/looked up by this agent are scoped
   * to this chat, so agents never see context from other (or deleted) chats.
   */
  chatId?: () => string;
  /**
   * ST-style rework: resolve the agent's CURRENT display name at emit time
   * (dynamic — a per-chat main-character switch must relabel the thinking
   * bubble without rebuilding the Agent). Falls back to `agentName`.
   */
  resolveAgentName?: () => string;
  /**
   * ST-style rework: per-character tool permission. When set, only tools for
   * which this returns true are offered to the LLM and dispatched — a call to
   * a filtered-out tool is treated as unknown. Read LIVE at each loop step so
   * index.ts can swap it in place when the chat's main character changes.
   */
  toolFilter?: (toolName: string) => boolean;
  /**
   * Shared context-budget ledger (plans/shared-context-ledger.md): when set,
   * condense the given chat IN PLACE (its runtime must be idle). Wired by
   * index.ts to the chat-runtime registry so an agent can free pool space by
   * condensing the largest idle chat. Returns true when something was freed.
   * Omitted (subagents / tests) = the ledger only accounts, never condenses
   * other chats.
   */
  condenseOtherChat?: (chatId: string) => Promise<boolean>;
  /** True when the given chat's runtime exists and is idle (ledger scheduling). */
  isChatIdle?: (chatId: string) => boolean;
}

interface AutoApproveRule {
  tool: string;
  match: string; // exact command string, or '*' for the whole tool
}

/** True if `p` looks like a ContentPart (text or image_url). */
function isContentPart(p: unknown): p is ContentPart {
  if (typeof p !== 'object' || p === null) return false;
  const t = (p as { type?: unknown }).type;
  if (t === 'text') return typeof (p as ContentPart).text === 'string';
  if (t === 'image_url') {
    const iu = (p as ContentPart).image_url;
    return !!iu && typeof iu.url === 'string';
  }
  return false;
}

/**
 * Phase 2 (Part B): the in-flight state of the current task, captured as it
 * progresses so an interrupt can preserve (or discard) it.
 *  - `text`: the in-flight assistant text of the CURRENT turn (reset to ''
 *    whenever a turn is committed, so it only ever holds uncommitted text).
 *  - `intermediate`: the ordered assistant tool-call messages + tool result
 *    messages of this task (kept even on a discard-interrupt, since executed
 *    tools are real side effects).
 */
interface PartialState {
  text: string;
  intermediate: ChatMessage[];
}

export class Agent {
  private deps: AgentDeps;
  private history: ChatMessage[] = [];
  private autoApprove: AutoApproveRule[] = [];
  private active: { controller: AbortController } | null = null;
  /** Phase 2 (Part B): FIFO of messages to run after the current task. */
  private queue: QueuedMessage[] = [];
  private queueCounter = 0;
  /**
   * loop-boundary inbox. Replaces the old `pendingGuidance` (the
   * in-flight guidance feature, removed). Messages are drained at the top of
   * each loop iteration (before the next LLM call) and injected as user
   * messages. Today nothing populates it; the subagent design will use it as
   * the mailbox for async subagent reports and send_message.
   */
  private inbox: { from: string; text: string }[] = [];
  /** Phase 2 (Part B): in-flight partial state of the current task. */
  private partial: PartialState | null = null;
  /**
   * Phase 2 (Part B): when true, the current task's finally block will NOT
   * auto-start the next queued message. Set by interruptAndRun() so the
   * interrupting message takes priority over the queue.
   */
  private suppressDrain = false;
  /**
   * Phase 5 (Subtask 6): context-overflow manager (evict/summarize/truncate).
   * Shared across tasks (stateless).
   */
  private contextManager = new ContextManager();
  /**
   * Phase 5 (Subtask 6): maps a context-item id (from attachments.ts) to the
   * message object holding its parts + the part indices, so the context
   * panel's ✕ button can replace them with a placeholder. Keyed by item id.
   * (Object reference, not index — the per-task `messages` array is rebuilt
   * each task, but the history message objects are shared by reference.)
   */
  private contextItemParts = new Map<string, { msg: ChatMessage; partIndices: number[] }>();
  /** Phase 5 (Subtask 6): last built system prompt (for usage estimates between tasks). */
  private lastSystemPrompt = '';
  /**
   * Phase 6: set by the start_new_chat tool (via ctx.onChatRotated)
   * when the agent rotates to a fresh chat mid-task. The loop checks it after
   * each tool call and ends the current task cleanly (no further LLM call,
   * nothing appended to the now-cleared history). The new chat begins with
   * the user's next message.
   */
  private chatRotated = false;
  /**
   * Terminal approval rework (spec §6): set when a gated call this task ended
   * on a DEFERRED request (outcome 'deferred' / 'queue-full'). When the task
   * then finishes normally ('done'), finish() reports 'waiting-approval' so
   * the renderer can show the task as parked on a pending approval instead of
   * completed. Cleared at the top of every runLoop.
   */
  private endedWaitingApproval = false;
  /**
   * Group chat (silent per-turn tool-use note): the tool calls executed
   * during the CURRENT runLoop, in order. Cleared at the top of every
   * runLoop so a turn's note reflects only that turn. The MultiAgentManager
   * reads it after runTurn() to build a compact LLM-context note; the
   * single-agent path ignores it. Never committed to history.
   */
  private toolUseThisTurn: { toolName: string; argSummary: string }[] = [];

  constructor(deps: AgentDeps) {
    this.deps = deps;
  }

  /**
   * Phase 2: the FRESH config (re-read from disk via getConfig),
   * falling back to the startup snapshot. Used for every config-driven
   * decision (autonomous mode, context strategy, image limit, timeouts,
   * maxSteps) so changes made in the settings window apply to the next
   * decision without a restart.
   */
  private cfg(): AppConfig {
    return this.deps.getConfig?.() ?? this.deps.config;
  }

  /**
   * Multi-agent (Phase 3): the step budget for this agent's turns. A
   * subagent carries its own budget (config multiAgent.subagentMaxSteps,
   * default 15) via `deps.maxSteps`; the main agent (no override) uses
   * `config.agent.maxSteps` (default 25) — read fresh so a settings change
   * applies without a restart.
   */
  private maxSteps(): number {
    return this.deps.maxSteps ?? this.cfg().agent.maxSteps;
  }

  get isRunning(): boolean {
    return this.active !== null;
  }

  /** The current conversation history (a copy — callers must not mutate it). */
  getHistory(): ChatMessage[] {
    return [...this.history];
  }

  /**
   * Shared context-budget ledger (plan §3.2): condense THIS agent's history in
   * place (forced cascade, transcript-capped). Called on another chat's Agent
   * by the ledger's "condense the largest idle chat" path (wired via
   * deps.condenseOtherChat in index.ts). Must only be called when the agent
   * is idle (no in-flight turn) so the history mutation cannot race a runLoop.
   * Returns true when something was freed.
   */
  async condenseOnce(): Promise<boolean> {
    if (this.isRunning || this.history.length === 0) return false;
    const messages: ChatMessage[] = [...this.history];
    const before = estimateTokens(messages);
    await this.forceCondense(messages);
    const after = estimateTokens(messages);
    if (after >= before) return false;
    // Commit the condensed history (same in-place replace manageContext uses).
    this.history.length = 0;
    this.history.push(...messages);
    this.deps.onHistoryChange?.();
    return true;
  }

  /**
   * Group chat (silent per-turn tool-use note): the tool calls executed
   * during the most recent runLoop, in order. The MultiAgentManager reads
   * this after runTurn() to append one compact, hiddenFromUI note to the
   * shared chat so other agents can see what tool work happened.
   */
  getToolUse(): { toolName: string; argSummary: string }[] {
    return [...this.toolUseThisTurn];
  }

  /**
   * ST-style rework: the agent's CURRENT display name, resolved dynamically at
   * emit time. A per-chat main-character switch must relabel the thinking
   * bubble and message stamps WITHOUT rebuilding the Agent — so this prefers
   * the live `resolveAgentName` dep (which reads the chat's current
   * characterId) and falls back to the static `agentName` dep.
   */
  private currentAgentName(): string {
    return this.deps.resolveAgentName?.() ?? this.deps.agentName ?? 'main';
  }

  /**
   * Phase 5: replace the conversation history with a loaded chat's
   * messages (restoring a past chat). The next task continues from this
   * history. Fires onHistoryChange so the caller can persist the switch.
   */
  loadHistory(messages: ChatMessage[]): void {
    this.history = [...messages];
    this.deps.onHistoryChange?.();
  }

  /**
   * Phase 5: clear the conversation history (a new chat). Fires
   * onHistoryChange so the caller can persist the switch.
   */
  clearHistory(): void {
    this.history = [];
    this.deps.onHistoryChange?.();
  }

  /**
   * Multi-agent (agent pool): append a message to the conversation history
   * WITHOUT running a task (no LLM call, no task-start event). Used by the
   * agent tools to inject the HANDOFF block (agent_spawn) and the REPORT
   * block (agent_end) into the main chat so the next turn sees them. Fires
   * onHistoryChange so the caller can persist the chat.
   */
  appendHistoryMessage(message: ChatMessage): void {
    this.history.push(message);
    this.deps.onHistoryChange?.();
  }

  /**
   * Item 17: replace the in-memory history with the given messages (the
   * caller has already applied an edit/delete to the persisted chat). The
   * next LLM turn uses the updated history — no re-run of the LLM. Fires
   * onHistoryChange so the caller can persist.
   */
  syncHistory(messages: ChatMessage[]): void {
    this.history = [...messages];
    this.deps.onHistoryChange?.();
  }

  /** Stop the current task (called by the emergency-stop hotkey). */
  interrupt(): void {
    if (this.active) {
      this.active.controller.abort();
    }
  }

  // --- Phase 2 (Part B): message queue -------------------------------------

  /** The current FIFO of queued messages (oldest first). */
  getQueue(): QueuedMessage[] {
    return [...this.queue];
  }

  /** Enqueue a message to run after the current task finishes. */
  queueMessage(text: string): QueuedMessage {
    const msg: QueuedMessage = {
      id: `q-${Date.now().toString(36)}-${++this.queueCounter}`,
      text,
      enqueuedAt: Date.now(),
    };
    this.queue.push(msg);
    this.deps.emit({ type: 'queue-updated', queued: this.getQueue() });
    return msg;
  }

  /** Remove a queued message by id. Returns true if it was found. */
  cancelQueued(id: string): boolean {
    const before = this.queue.length;
    this.queue = this.queue.filter((m) => m.id !== id);
    if (this.queue.length !== before) {
      this.deps.emit({ type: 'queue-updated', queued: this.getQueue() });
      return true;
    }
    return false;
  }

  // --- loop-boundary inbox ------------------------------------------
  // Replaces the removed in-flight guidance feature. The injection point at
  // the top of each loop iteration is preserved (the subagent design reuses
  // it as its mailbox); today the inbox is simply never populated.

  /**
   * Enqueue a message to be injected at the next loop boundary of the
   * running task (before the next LLM call). Called by the subagent manager
   * / future features. No-op if nothing is running.
   */
  enqueueInboxMessage(from: string, text: string): void {
    if (!this.isRunning) return;
    this.inbox.push({ from, text });
  }

  // --- Phase 2 (Part B): interrupt-and-run ---------------------------------

  /**
   * Interrupt the running task and start `message` next.
   *
   * `preserve` controls what happens to the in-flight partial assistant text:
   *  - true: the partial text (plus already-executed tool calls/results) is
   *    appended to the conversation history so the new task has that context.
   *  - false: the partial text is dropped, but already-executed tool
   *    calls/results are still kept (they are real side effects).
   *
   * The old task's finally block is suppressed from draining the queue (the
   * new message takes priority); queued messages run after the new message.
   */
  async interruptAndRun(message: string, preserve: boolean): Promise<void> {
    if (!this.isRunning) {
      // Nothing to interrupt — just run it.
      return this.runTask(message);
    }
    const oldActive = this.active!;
    // Capture the partial state BEFORE aborting (the abort path ends the task).
    const partial = this.partial;
    this.suppressDrain = true;
    // Signal the loop to stop at the next boundary (the new runTask clears it).
    this.deps.stop.set();
    // Unblock a loop suspended on the approval gate (aborting the LLM request
    // alone would not wake it) — mirrors the emergency-stop path.
    this.deps.denyPendingApprovals?.();
    // Abort the SPECIFIC old controller (not this.interrupt(), which would
    // abort whatever is active — a queued task could have started in the
    // window between the isRunning check and here).
    oldActive.controller.abort();
    // Wait for the OLD task to fully finish (its finally clears `active`).
    while (this.active === oldActive) {
      await new Promise((r) => setTimeout(r, 25));
    }
    this.suppressDrain = false;
    // Apply the preserve/discard policy to the captured partial state.
    if (partial) {
      // Executed tool calls/results are always kept (real side effects), in
      // the order they occurred.
      for (const m of partial.intermediate) this.history.push(m);
      // The in-flight partial text is kept only when preserving.
      if (preserve && partial.text.trim()) {
        this.history.push({
          role: 'assistant',
          content: partial.text,
          name: this.currentAgentName(),
        });
      }
    }
    return this.runTask(message);
  }

  // --- The agent loop -------------------------------------------------------

  async runTask(
    userMessage: string,
    attachments?: AttachmentRef[],
    referencedNames?: string[]
  ): Promise<void> {
    // Phase 2: no longer auto-interrupts a running task. The renderer shows a
    // busy prompt (interrupt / queue / wait) and calls
    // interruptAndRun() or queueMessage() accordingly, so a task only starts
    // here when it is safe to do so.
    const { stop, emit } = this.deps;
    const controller = new AbortController();
    this.active = { controller };
    stop.clear();
    // Phase 6: a fresh task starts with no pending rotation.
    this.chatRotated = false;

    // Phase 2 (Part A): tell the renderer a task started (turn on the busy
    // indicator). Always precedes the first 'delta'/'tool-start' of the task.
    // carry the attachment metadata (id, name, kind, previewUrl) so
    // the renderer can render thumbnails above the sent text in the user
    // bubble. (The plain text is still used for the UI bubble body.)
    const taskAttachments = (attachments ?? []).map((ref) => {
      const previewUrl = host.attachments.peekAttachmentPreview(ref.id);
      return previewUrl
        ? { id: ref.id, name: ref.name, kind: ref.kind, previewUrl }
        : { id: ref.id, name: ref.name, kind: ref.kind };
    });
    emit({
      type: 'task-start',
      message: userMessage,
      attachments: taskAttachments.length > 0 ? taskAttachments : undefined,
    });

    // Phase 2 (Part B): reset the partial-state capture for this task.
    const partial: PartialState = { text: '', intermediate: [] };
    this.partial = partial;

    try {
      // Phase 4 (Subtask 5): fold any picked attachments into the user message
      // as ContentPart[] (text part + image/text parts). The store entries are
      // consumed (cleared) and recorded in the contextItems list.
      const userMsg: ChatMessage = { role: 'user', content: userMessage };
      if (attachments && attachments.length > 0) {
        // Item 11 (dedup): skip re-folding parts that are already in context
        // (e.g. the user re-attaches a file attached earlier) — the parts stay
        // in context exactly once. The LLM still sees the name + path header.
        const consumed = host.attachments.consumeAttachments(userMessage, attachments, {
          isInContext: (id) => this.isAttachmentInContext(id),
          // Item 21: scope the recorded items to this chat.
          chatId: this.chatIdNow(),
        });
        userMsg.content = consumed.parts;
        // Phase 5 (Subtask 6): record where each attachment's parts landed in
        // the user message (by object reference), for the context panel's ✕.
        for (const r of consumed.ranges) {
          this.contextItemParts.set(r.id, {
            msg: userMsg,
            partIndices: Array.from({ length: r.count }, (_, k) => r.start + k),
          });
        }
      }
      // Item 10: `@name` references — make sure every referenced attachment is
      // in context (re-loading it from the durable copy when it was unloaded,
      // evicted, or came from a previous session).
      if (referencedNames && referencedNames.length > 0) {
        await this.ensureReferencedAttachments(userMsg, referencedNames);
      }
      this.history.push(userMsg);
      // Phase 5: the user message is committed — persist the chat.
      this.deps.onHistoryChange?.();

      await this.runLoop({
        controller,
        partial,
        userMessage,
        drainQueue: true,
      });
    } finally {
      this.active = null;
      // Phase 2 (Part B): automatically start the next queued message, if any.
      this.drainQueue();
    }
  }

  /**
   * Multi-agent (Phase 3): run ONE turn on the EXISTING history — no new user
   * message is pushed. This is what group-chat turns use: the manager loads
   * the shared chat history into the agent (loadHistory), calls runTurn with
   * an optional system-level nudge (queryHint), and merges the new messages
   * back into the shared chat.
   *
   * `queryHint` (optional) is injected as a user-role nudge message for this
   * turn only (e.g. "You are <name>. The floor is yours. Post a message, or
   * reply exactly [PASS] if you have nothing to add."). It is NOT pushed to
   * the persistent history — it lives only in the per-turn `messages` array,
   * so the shared chat never accumulates nudge noise.
   *
   * Unlike runTask, runTurn does NOT emit task-start (the manager emits
   * agent-turn events instead) and does NOT drain the queue (group turns are
   * driven by the manager, not the FIFO).
   */
  async runTurn(queryHint?: string): Promise<void> {
    const controller = new AbortController();
    this.active = { controller };
    this.deps.stop.clear();
    // Phase 6: a fresh turn starts with no pending rotation.
    this.chatRotated = false;

    // Phase 2 (Part B): reset the partial-state capture for this turn.
    const partial: PartialState = { text: '', intermediate: [] };
    this.partial = partial;

    try {
      await this.runLoop({
        controller,
        partial,
        queryHint,
        drainQueue: false,
      });
    } finally {
      this.active = null;
      // Group turns do NOT auto-start queued messages (the manager drives the
      // turn protocol; the queue is a single-agent concern).
    }
  }

  /**
   * Multi-agent (Phase 3): the core agent loop, extracted from runTask so it
   * can be shared by runTask (user message → task) and runTurn (group-chat
   * turn on existing history). Behavior for the single-agent path is
   * byte-identical to the pre-refactor runTask: same events, same history
   * mutations, same tool execution, same finish reasons.
   *
   * `opts.userMessage` (runTask) is the text passed to buildSystemPrompt (for
   * memory recall). `opts.queryHint` (runTurn) is an optional per-turn nudge
   * injected into the messages array only. When neither is set, the system
   * prompt is built with an empty query (a pure continuation turn).
   */
  private async runLoop(opts: {
    controller: AbortController;
    partial: PartialState;
    userMessage?: string;
    queryHint?: string;
    drainQueue: boolean;
  }): Promise<void> {
    const { llm, registry, stop, emit, pty, display } = this.deps;
    const { controller, partial } = opts;
    // Silent per-turn tool-use note (group chat): start each turn with an
    // empty capture list (the manager reads it after runTurn).
    this.toolUseThisTurn = [];
    // Terminal approval rework (spec §6): each task starts fresh — the
    // waiting-approval flag is per-task.
    this.endedWaitingApproval = false;

    // M6: thread the memory client into the tool context so tools can use it.
    // thread the context-management callbacks (unload/reload) so the
    // model's context tools can manipulate this agent's context.
    const ctx: ToolContext = {
      stop,
      emit,
      pty,
      display,
      memory: this.deps.memory,
      // Precision aiming: the per-chat aim state (frame stack + capture cache)
      // used by screenshot / zoom_region / resolve_cell / mouse.
      aim: this.deps.aim,
      contextTools: {
        unloadAttachment: (id) => this.unloadAttachment(id),
        reloadAttachment: (id) => this.reloadAttachment(id),
      },
      // Phase 6: the start_new_chat tool calls this after a
      // successful rotation so the loop ends the current task cleanly.
      onChatRotated: () => {
        this.chatRotated = true;
      },
    };

    try {
      // M6: build the system prompt (async — it may recall memories).
      const systemPrompt = await this.deps.buildSystemPrompt(opts.userMessage ?? '');
      this.lastSystemPrompt = systemPrompt;

      const messages: ChatMessage[] = [
        { role: 'system', content: systemPrompt },
        ...this.history,
      ];

      // Multi-agent (Phase 3): a group-chat turn nudge (runTurn only). It is
      // appended to the per-turn messages array so the model sees it, but it
      // is never pushed to this.history (the shared chat stays clean).
      if (opts.queryHint) {
        messages.push({ role: 'user', content: opts.queryHint });
      }

      // Phase 5 (Subtask 6): report the initial context usage (system + history).
      this.emitContextUsage(messages);

      // Multi-agent (Phase 3): the step budget — the agent's own maxSteps
      // (subagents) or config.agent.maxSteps (main agent), read fresh so a
      // settings-window change applies to the next task without a restart.
      for (let step = 0; step < this.maxSteps(); step++) {
        if (stop.isSet() || controller.signal.aborted) {
          return this.finish('stopped');
        }

        // drain the loop-boundary inbox at the top of each iteration,
        // before the next LLM call. Today the inbox is never populated (the
        // guidance feature is gone); the subagent design will use it as the
        // mailbox for async subagent reports and send_message.
        const drained = this.inbox.splice(0, this.inbox.length);
        for (const m of drained) {
          messages.push({ role: 'user', content: `[message from ${m.from}] ${m.text}` });
        }

        // Phase 5 (Subtask 6): before each LLM call, estimate usage and, if the
        // context window is about to fill, apply the configured overflow strategy
        // (evict-images / summarize / truncate / cascade). Replaces `messages`
        // in place and emits a 'context-action' notice when something changed.
        await this.manageContext(messages, controller.signal);

        // Shared context-budget ledger (plan §3.2): reserve the pool budget for
        // this request BEFORE it goes out — condense (self → largest idle chat)
        // or queue rather than letting the server reject with an overflow 400.
        const reserved = await this.ensurePoolBudget(messages, controller.signal);

        // ST-style rework: per-character tool permission — offer the LLM only
        // the tools the current main character is allowed (the filter is read
        // LIVE so a mid-chat character switch applies from the next step).
        const visibleTools = this.deps.toolFilter
          ? registry.list().filter((t) => this.deps.toolFilter!(t.name))
          : registry.list();
        // Shared context-budget ledger: report the request's real usage into
        // the ledger as the final usage chunk streams in.
        const onUsage = (u: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }): void => {
          const chatId = this.chatIdNow();
          if (chatId) ledger().report(chatId, {
            promptTokens: u.prompt_tokens,
            completionTokens: u.completion_tokens,
            totalTokens: u.total_tokens,
          });
        };
        let res: Awaited<ReturnType<typeof llm.chat>>;
        try {
          res = await llm.chat(
            messages,
            visibleTools,
            controller.signal,
            (text) => {
              // Phase 2 (Part B): accumulate the in-flight assistant text so an
              // interrupt can preserve or discard it.
              partial.text += text;
              emit({ type: 'delta', text });
            },
            (ms) => emit({ type: 'first-token', ms }),
            // Phase 3 (Part C): stream the model's reasoning/thinking output to
            // the renderer (displayed by a later phase). The full text is also
            // returned in res.thinking — it is NOT pushed to the history.
            (text) => emit({ type: 'thinking', agentName: this.currentAgentName(), text }),
            onUsage
          );
        } catch (e) {
          // Shared context-budget ledger (plan §3.5): overflow retry-once —
          // force-condense this chat and retry; a second failure surfaces.
          if (!reserved || !isContextOverflowError(e)) throw e;
          // The server's error names the real available context size — use it
          // to correct the cached context window for next time.
          const realCtx = parseOverflowContextSize(e);
          if (realCtx !== null) host.recordOverflowContextWindow(this.cfg().llm.model, realCtx);
          emit({ type: 'context-action', action: 'condensed after context overflow — retrying', freed: 0 });
          await this.forceCondense(messages);
          await this.ensurePoolBudget(messages, controller.signal);
          res = await llm.chat(
            messages,
            visibleTools,
            controller.signal,
            (text) => {
              partial.text += text;
              emit({ type: 'delta', text });
            },
            (ms) => emit({ type: 'first-token', ms }),
            (text) => emit({ type: 'thinking', agentName: this.currentAgentName(), text }),
            onUsage
          );
        } finally {
          // Plan §3.7: release the reservation even on error/abort.
          if (reserved) ledger().release(this.chatIdNow() ?? '');
        }

        if (res.toolCalls.length > 0) {
          // Phase 2 (Part B): record the assistant tool-call message (and, as
          // they execute, the tool results) in order, so an interrupt can keep
          // them. They are also pushed to `messages` for the LLM to see.
          const assistantMsg: ChatMessage = {
            role: 'assistant',
            content: res.text || '',
            tool_calls: res.toolCalls,
          };
          partial.intermediate.push(assistantMsg);
          messages.push(assistantMsg);
          // The text of this turn is now committed to `intermediate`; clear
          // the in-flight accumulator so it only holds the NEXT turn's text.
          partial.text = '';

          for (const call of res.toolCalls) {
            if (stop.isSet() || controller.signal.aborted) {
              return this.finish('stopped');
            }

            const tool = registry.get(call.function.name);
            // ST-style rework: a tool the current main character is NOT allowed
            // is treated as unknown (it was never offered to the LLM, but a
            // stale call from before a mid-chat character switch can arrive).
            if (!tool || (this.deps.toolFilter && !this.deps.toolFilter(tool.name))) {
              const m = this.toolResultMsg(call, `Unknown tool: ${call.function.name}`, true);
              partial.intermediate.push(m);
              messages.push(m);
              continue;
            }

            let args: any = {};
            try {
              args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
            } catch {
              const m = this.toolResultMsg(call, 'Invalid JSON arguments', true);
              partial.intermediate.push(m);
              messages.push(m);
              continue;
            }

            if (tool.approval === 'gated' && !this.isAutoApproved(tool.name, args)) {
              // Phase 0: the PermissionGate (wired via requestApproval) emits
              // the approval-request / approval-resolved UIEvents itself, so
              // the loop no longer emits them here. The gate also handles the
              // remembered 'always' fast-path (no prompt) and the timeout.
              //
              // Terminal approval rework (spec §3/§5/§6): the wiring returns
              // { decision, outcome } for terminal requests. 'blocked' /
              // 'deferred' / 'queue-full' outcomes are terminal tool results
              // (the command does NOT run); 'always-rejected' runs the command
              // but tells the agent no rule was saved. 'deny' carries the
              // spec's exact denied message.
              const res = await this.deps.requestApproval(call);
              const decision: ApprovalDecision =
                typeof res === 'string' ? res : res.decision;
              const outcome: ApprovalOutcome | undefined =
                typeof res === 'string' ? undefined : res.outcome;

              if (outcome && outcome.kind === 'always-rejected') {
                // §4: the Always button on an always-prompt segment — the command
                // still runs this time, but no rule can be saved for it.
                const note = `[approval] ${outcome.message}`;
                const m = this.toolResultMsg(call, note, true);
                partial.intermediate.push(m);
                messages.push(m);
                // Fall through: the tool runs anyway (decision 'allow').
              } else if (decision === 'deny') {
                // The outcome.message is the spec's exact text (denied / blocked
                // / deferred / queue-full); fall back to the legacy message.
                const m = this.toolResultMsg(
                  call,
                  outcome?.message ?? 'Denied by user.',
                  true
                );
                partial.intermediate.push(m);
                messages.push(m);
                if (outcome && (outcome.kind === 'deferred' || outcome.kind === 'queue-full')) {
                  // §6: remember that this task ended on a deferred request so
                  // finish() can report 'waiting-approval' instead of 'done'.
                  this.endedWaitingApproval = true;
                }
                continue;
              } else if (decision === 'never') {
                // §5: a NEVER rule was just saved — refuse with the blocked
                // message (the command does not run).
                const m = this.toolResultMsg(
                  call,
                  outcome?.message ?? 'Blocked by a user rule.',
                  true
                );
                partial.intermediate.push(m);
                messages.push(m);
                continue;
              }
              // Phase 0: 'always' is persisted by the PermissionGate (survives
              // restarts). We also add it to the in-session auto-approve list so
              // isAutoApproved() fast-paths subsequent calls without a gate round-trip.
              // Terminal approval rework: NEVER for the terminal tool — its
              // 'always' saves a token RULE, and the rule engine (not this
              // exact-string list) must decide every future call.
              if (decision === 'always' && tool.name !== 'terminal') {
                this.autoApprove.push({ tool: tool.name, match: this.commandKey(args) });
              }
            }

            emit({ type: 'tool-start', call });
            // Memory panel: flag memory tool calls so the renderer can show a
            // transient "🧠" indicator (item 36: labeled with the scope).
            if (this.deps.isMemoryTool?.(call.function.name)) {
              emit({
                type: 'memory-access',
                tool: call.function.name,
                args,
                scope: this.deps.memoryScopeForTool?.(call.function.name) ?? undefined,
              });
            }
            // Silent per-turn tool-use note (group chat): record the call as it
            // executes so runAgentTurn can build the LLM-context note. Unknown
            // / invalid-JSON / denied calls never reach this point.
            this.toolUseThisTurn.push({
              toolName: call.function.name,
              argSummary: this.argSummaryFor(args),
            });
            const result = await this.executeWithTimeout(tool, args, ctx, controller.signal);
            emit({ type: 'tool-end', call, result });
            const m = this.toolResultMsg(call, result.content, result.isError);
            partial.intermediate.push(m);
            messages.push(m);
            // Phase 4 (Subtask 5): record tool results that carry images
            // (e.g. the screenshot tool) in the contextItems list so the
            // "context panel" can show them. Phase 5 (Subtask 6): also record
            // where the image parts landed (for the panel's ✕ button) and the
            // estimated size (for the size-based image limit).
            if (
              !result.isError &&
              Array.isArray(result.content) &&
              result.content.some((p) => p.type === 'image_url')
            ) {
              const isShot = call.function.name === 'screenshot';
              const imageParts = (result.content as ContentPart[]).filter(
                (p) => p.type === 'image_url'
              );
              const sizeBytes = imageParts.reduce((sum, p) => sum + estimateImageBytes(p), 0);
              // the first image is the context-panel thumbnail; the image
              // parts are kept so reload_attachment can restore them.
              const previewUrl = imageParts[0]?.type === 'image_url' ? imageParts[0].image_url?.url : undefined;
              const itemId = host.attachments.recordContextItem(
                isShot ? 'screenshot' : call.function.name,
                'image',
                isShot ? 'screenshot' : 'tool',
                sizeBytes,
                previewUrl,
                imageParts,
                // Item 21: scope the item to this chat.
                this.chatIdNow()
              );
              // Map the image part indices within the tool message (by object
              // reference — `m` is the same object pushed to `messages`).
              const partIndices: number[] = [];
              (m.content as ContentPart[]).forEach((p, pi) => {
                if (p.type === 'image_url') partIndices.push(pi);
              });
              this.contextItemParts.set(itemId, { msg: m, partIndices });
            }
            // Phase 5 (Subtask 6): report usage after appending the tool result.
            this.emitContextUsage(messages);
            // Phase 6: if this tool rotated the chat (start_new_chat),
            // end the current task cleanly — no further LLM call, and nothing is
            // appended to the (now cleared) history. The new chat begins with the
            // user's next message.
            if (this.chatRotated) {
              return this.finish('done');
            }
          }
          // Loop continues: the LLM sees the results and decides the next step.
        } else {
          // ST-style rework: stamp the CURRENT main character's name so the
          // renderer attributes the bubble (and restore) to the right voice.
          this.history.push({
            role: 'assistant',
            content: res.text,
            name: this.currentAgentName(),
          });
          // Phase 5: the assistant reply is committed — persist the chat.
          this.deps.onHistoryChange?.();
          return this.finish('done');
        }
      }
      return this.finish('max-steps');
    } catch (e: any) {
      if (controller.signal.aborted || stop.isSet()) {
        return this.finish('stopped');
      }
      emit({ type: 'log', level: 'error', message: `Agent error: ${e?.message ?? e}` });
      return this.finish('error', e?.message ?? String(e));
    }
  }

  /**
   * Phase 2 (Part B): if the queue is non-empty and nothing is running (and
   * draining is not suppressed), start the next queued message. Called from
   * runTask's finally block (after `active` is cleared) so queued messages run
   * automatically after the current task.
   */
  private drainQueue(): void {
    if (this.suppressDrain || this.isRunning) return;
    const next = this.queue.shift();
    if (!next) return;
    this.deps.emit({ type: 'queue-updated', queued: this.getQueue() });
    void this.runTask(next.text);
  }

  // --- Phase 5 (Subtask 6): context management -------------------------------

  /** The effective context window (tokens) for the configured model. */
  private contextMax(): number {
    return host.getContextWindow(this.cfg());
  }

  /** Emit a 'context-usage' event for the current message list. */
  private emitContextUsage(messages: ChatMessage[]): void {
    const max = this.contextMax();
    this.deps.emit({ type: 'context-usage', used: estimateTokens(messages), max });
  }

  /**
   * Before each LLM call: estimate usage and, if the context window is about to
   * fill (used > max * warnThreshold), apply the configured overflow strategy.
   * Replaces `messages` in place (splicing the array) and emits a
   * 'context-action' notice when something changed. Also applies the image
   * auto-limit (count/size) when enabled.
   */
  private async manageContext(messages: ChatMessage[], signal: AbortSignal): Promise<void> {
    const cfg = this.cfg();
    const max = this.contextMax();
    const target = max * cfg.context.warnThreshold;

    // (a) Image auto-limit (independent of the overflow threshold): when
    // enabled, evict the oldest images until under the count/size limit.
    const evicted = this.enforceImageLimit(messages, target);
    if (evicted > 0) {
      this.deps.emit({ type: 'context-action', action: `evicted ${evicted} image(s) to stay under the image limit`, freed: evicted * IMAGE_TOKENS });
    }

    // (b) Overflow strategy (evict-images / summarize / truncate / cascade).
    const used = estimateTokens(messages);
    if (used > target) {
      const result = await this.contextManager.manage(messages, used, max, cfg.context.strategy, {
        warnThreshold: cfg.context.warnThreshold,
        summarizeKeepRecent: cfg.context.summarizeKeepRecent,
        imageEvictKeepRecent: cfg.context.imageEvictKeepRecent,
        summarize: (transcript) =>
          this.deps.llm.complete(
            [
              { role: 'system', content: SUMMARIZE_PROMPT },
              { role: 'user', content: transcript },
            ],
            signal,
            // Shared context-budget ledger: the summarize call's real usage
            // counts toward the pool too.
            (u) => {
              const chatId = this.chatIdNow();
              if (chatId && u) ledger().report(chatId, u);
            }
          ),
      });
      if (result.action !== 'none') {
        // Replace the contents of `messages` in place (the caller's array).
        messages.length = 0;
        messages.push(...result.messages);
        this.deps.emit({ type: 'context-action', action: result.action, freed: result.freed });
      }
    }

    // Report the (post-management) usage.
    this.emitContextUsage(messages);
  }

  // --- Shared context-budget ledger (plans/shared-context-ledger.md) --------

  /** The ledger limits from the fresh config (defaults match context-ledger.ts). */
  private ledgerLimits(): { poolTokens: number; condenseThreshold: number; reservedOutputTokens: number } {
    const c = this.cfg().context;
    return {
      poolTokens: c.poolTokens ?? DEFAULT_POOL_TOKENS,
      condenseThreshold: c.condenseThreshold ?? DEFAULT_CONDENSE_THRESHOLD,
      reservedOutputTokens: c.reservedOutputTokens ?? DEFAULT_RESERVED_OUTPUT,
    };
  }

  /**
   * Shared context-budget ledger (plan §3.2): reserve this chat's pool budget
   * before the LLM call. When the projection is over the condense threshold:
   *  1. condense THIS chat (forced cascade),
   *  2. else condense the largest idle chat (via deps.condenseOtherChat),
   *  3. else queue — release the reservation and poll with backoff (honoring
   *     the abort signal) with a UI notice until the projection fits.
   * Returns true when a reservation is held (the caller must release() it in a
   * finally block); false when the ledger is unwired (no chatId).
   */
  private async ensurePoolBudget(
    messages: ChatMessage[],
    signal: AbortSignal
  ): Promise<boolean> {
    const chatId = this.chatIdNow();
    if (!chatId) return false;
    const limits = this.ledgerLimits();
    let ownInput = estimateTokens(messages);

    let budget = ledger().reserve(chatId, ownInput, limits);
    if (budget.projected <= budget.condenseThreshold) return true;

    // (1) Condense this chat first — often the cheapest fix.
    await this.forceCondense(messages);
    ownInput = estimateTokens(messages);
    budget = ledger().reserve(chatId, ownInput, limits);
    if (budget.projected <= budget.condenseThreshold) return true;

    // (2) Condense the largest idle chat (one pass; re-reserve to re-check).
    const condensedOther = await this.condenseLargestIdleChat(chatId);
    if (condensedOther) {
      budget = ledger().reserve(chatId, ownInput, limits);
      if (budget.projected <= budget.condenseThreshold) return true;
    }

    // (3) Queue: release, notify, poll with backoff until it fits or aborted.
    this.deps.emit({
      type: 'context-action',
      action: 'pool full — waiting for an idle chat to condense',
      freed: 0,
    });
    ledger().release(chatId);
    let waitMs = 250;
    while (!signal.aborted) {
      await new Promise<void>((r) => setTimeout(r, waitMs));
      waitMs = Math.min(waitMs * 2, 4000);
      const peek = ledger().peek(chatId, ownInput, limits);
      if (peek.projected <= peek.condenseThreshold) break;
      // Retry the idle-condense pass while waiting — another chat may have gone idle.
      await this.condenseLargestIdleChat(chatId);
    }
    if (signal.aborted) return false;
    ledger().reserve(chatId, ownInput, limits);
    return true;
  }

  /**
   * Shared context-budget ledger (plan §3.2 step 2): find the largest idle
   * chat (max ledger totalTokens, runtime idle, not this chat) and condense it
   * in place via deps.condenseOtherChat. Returns true when one was condensed.
   */
  private async condenseLargestIdleChat(selfChatId: string): Promise<boolean> {
    if (!this.deps.condenseOtherChat || !this.deps.isChatIdle) return false;
    const entries = ledger().entries().filter(
      (e) => e.chatId !== selfChatId && e.totalTokens > 0
    );
    entries.sort((a, b) => b.totalTokens - a.totalTokens);
    for (const e of entries) {
      if (!this.deps.isChatIdle(e.chatId)) continue;
      const ok = await this.deps.condenseOtherChat(e.chatId);
      if (ok) {
        this.deps.emit({
          type: 'context-action',
          action: `condensed idle chat ${e.chatId} to free pool space`,
          freed: 0,
        });
        return true;
      }
    }
    return false;
  }

  /**
   * Shared context-budget ledger (plan §3.3/§3.5): force the overflow cascade
   * on `messages` regardless of the warn threshold (forcedTarget well above
   * the current usage), with a transcript cap so the summarize request itself
   * cannot overflow. Replaces `messages` contents in place. Never splits tool
   * calls from results — the existing cascade guarantees that.
   */
  private async forceCondense(messages: ChatMessage[]): Promise<void> {
    const cfg = this.cfg();
    const max = this.contextMax();
    const used = estimateTokens(messages);
    const { condenseThreshold, reservedOutputTokens } = this.ledgerLimits();
    // Force past the current usage: target = the condense threshold, but
    // ALWAYS above the current usage (a history already over the threshold
    // must still be condensable — the cascade no-ops on `used <= target`).
    // `max` is widened to the target so the cascade's internal target math
    // (max * warnThreshold) does not clamp it back down.
    const forcedTarget = Math.max(used + 1, condenseThreshold);
    const maxForCascade = Math.max(max, forcedTarget);
    // Leave room for the summary request itself (plan §3.3).
    const transcriptCapTokens = Math.max(
      1024,
      condenseThreshold - reservedOutputTokens - estimateTokens([messages[0]])
    );
    const result = await this.contextManager.manage(messages, used, maxForCascade, cfg.context.strategy, {
      warnThreshold: cfg.context.warnThreshold,
      summarizeKeepRecent: cfg.context.summarizeKeepRecent,
      imageEvictKeepRecent: cfg.context.imageEvictKeepRecent,
      forcedTarget,
      transcriptCapTokens,
      summarize: (transcript) =>
        this.deps.llm.complete(
          [
            { role: 'system', content: SUMMARIZE_PROMPT },
            { role: 'user', content: transcript },
          ],
          new AbortController().signal,
          // Shared context-budget ledger: the summarize call's real usage
          // counts toward the pool too.
          (u) => {
            const chatId = this.chatIdNow();
            if (chatId && u) ledger().report(chatId, u);
          }
        ),
    });
    if (result.action !== 'none') {
      messages.length = 0;
      messages.push(...result.messages);
      this.deps.emit({ type: 'context-action', action: `force-${result.action}`, freed: result.freed });
      // Report the post-condense estimate so the ledger reflects it immediately.
      const chatId = this.chatIdNow();
      if (chatId) {
        const est = estimateTokens(messages);
        ledger().report(chatId, { promptTokens: est, totalTokens: est });
      }
    }
  }

  /**
   * Image auto-limit (Part C): when `context.imageLimit.enabled`, evict the
   * oldest image parts (keeping the most-recent ones) until the count or total
   * size is under the limit. Returns the number of images evicted. Reuses the
   * same placeholder as evict-images.
   */
  private enforceImageLimit(messages: ChatMessage[], _target: number): number {
    const limit = this.cfg().context.imageLimit;
    if (!limit.enabled) return 0;

    // Collect image parts oldest→newest with their byte sizes.
    const locs: { msg: ChatMessage; pi: number; bytes: number }[] = [];
    for (const m of messages) {
      if (Array.isArray(m.content)) {
        m.content.forEach((p, pi) => {
          if (p.type === 'image_url') locs.push({ msg: m, pi, bytes: estimateImageBytes(p) });
        });
      }
    }
    if (locs.length === 0) return 0;

    let evicted = 0;
    if (limit.mode === 'count') {
      // Keep the most-recent `value` images; evict the rest (oldest first).
      const keep = Math.max(0, Math.floor(limit.value));
      const toEvict = locs.slice(0, Math.max(0, locs.length - keep));
      for (const loc of toEvict) {
        (loc.msg.content as ContentPart[])[loc.pi] = {
          type: 'text',
          text: '[image removed to save context: screenshot]',
        };
        evicted += 1;
      }
    } else {
      // size mode: evict oldest images until total <= value MB.
      const maxBytes = limit.value * 1024 * 1024;
      let total = locs.reduce((s, l) => s + l.bytes, 0);
      for (const loc of locs) {
        if (total <= maxBytes) break;
        (loc.msg.content as ContentPart[])[loc.pi] = {
          type: 'text',
          text: '[image removed to save context: screenshot]',
        };
        total -= loc.bytes;
        evicted += 1;
      }
    }
    return evicted;
  }

  /**
   * Phase 5 (Subtask 6): remove a context item (the context panel's ✕ button).
   * Replaces the item's parts in the history with a text placeholder (images →
   * the evict-images placeholder; text/PDF → a short placeholder), then emits a
   * 'context-usage' update. Returns true if the item was found and removed.
   */
  /** Item 21: the agent's current chat id (undefined when unwired). */
  private chatIdNow(): string | undefined {
    try {
      return this.deps.chatId?.() ?? undefined;
    } catch {
      return undefined;
    }
  }

  removeContextItem(id: string): boolean {
    const item = host.attachments.removeContextItem(id, this.chatIdNow());
    if (!item) return false;
    const loc = this.contextItemParts.get(id);
    if (loc && Array.isArray(loc.msg.content)) {
      const parts = loc.msg.content as ContentPart[];
      const placeholder =
        item.kind === 'image'
          ? '[image removed to save context: ' + (item.name || 'screenshot') + ']'
          : '[' + (item.kind === 'pdf' ? 'PDF' : 'file') + ' removed: ' + (item.name || item.id) + ']';
      for (const pi of loc.partIndices) {
        if (pi >= 0 && pi < parts.length) parts[pi] = { type: 'text', text: placeholder };
      }
    }
    this.contextItemParts.delete(id);
    // Emit an updated usage estimate (system + history).
    const messages: ChatMessage[] = [
      { role: 'system', content: this.lastSystemPrompt },
      ...this.history,
    ];
    this.emitContextUsage(messages);
    return true;
  }

  // --- model-controlled attachment unload/reload -------------------
  // The model's `unload_attachment` / `reload_attachment` tools call these.
  // They swap a context item's parts in/out of the LLM context (the parts are
  // kept in the attachments store so reload can restore them) and emit a
  // 'context-notification' UIEvent so the renderer shows a transient chip.

  /**
   * unload a context item — replace its parts in the message with a
   * placeholder (freeing context) but keep the original parts so it can be
   * reloaded. Returns a human-readable result string for the tool.
   */
  unloadAttachment(id: string): string {
    const item = host.attachments.getContextItem(id, this.chatIdNow());
    if (!item) {
      return `Unknown context item id: ${id}. Use list_context to see the current items.`;
    }
    if (item.unloaded) {
      return `Context item "${item.name}" is already unloaded.`;
    }
    const loc = this.contextItemParts.get(id);
    if (loc && Array.isArray(loc.msg.content)) {
      const parts = loc.msg.content as ContentPart[];
      const placeholder =
        item.kind === 'image'
          ? '[image unloaded from context: ' + (item.name || 'screenshot') + ' — call reload_attachment to restore it]'
          : '[' + (item.kind === 'pdf' ? 'PDF' : 'file') + ' unloaded from context: ' + (item.name || item.id) + ' — call reload_attachment to restore it]';
      for (const pi of loc.partIndices) {
        if (pi >= 0 && pi < parts.length) parts[pi] = { type: 'text', text: placeholder };
      }
    }
    host.attachments.markContextItemUnloaded(id, true);
    this.deps.emit({ type: 'context-notification', action: 'unloaded', name: item.name });
    // Report the (post-unload) usage so the context meter updates.
    const messages: ChatMessage[] = [
      { role: 'system', content: this.lastSystemPrompt },
      ...this.history,
    ];
    this.emitContextUsage(messages);
    return `Unloaded "${item.name}" from context (id ${id}). Its content is no longer in the LLM context; call reload_attachment("${id}") to restore it.`;
  }

  /**
   * reload a previously unloaded context item — restore its original
   * parts back into the message. Returns a human-readable result string.
   */
  reloadAttachment(id: string): string {
    const item = host.attachments.getContextItem(id, this.chatIdNow());
    if (!item) {
      return `Unknown context item id: ${id}. Use list_context to see the current items.`;
    }
    if (!item.unloaded) {
      return `Context item "${item.name}" is already loaded (not unloaded).`;
    }
    const loc = this.contextItemParts.get(id);
    const original = host.attachments.getOriginalParts(id);
    if (loc && Array.isArray(loc.msg.content) && original && original.length > 0) {
      const parts = loc.msg.content as ContentPart[];
      // Restore the original parts at the recorded indices (the placeholder
      // occupies the same indices). If the part count differs (shouldn't
      // happen), replace the first recorded index and drop the rest.
      for (let k = 0; k < loc.partIndices.length; k++) {
        const pi = loc.partIndices[k];
        if (pi >= 0 && pi < parts.length) {
          parts[pi] = original[k] ?? { type: 'text', text: '' };
        }
      }
    }
    host.attachments.markContextItemUnloaded(id, false);
    this.deps.emit({ type: 'context-notification', action: 'reloaded', name: item.name });
    const messages: ChatMessage[] = [
      { role: 'system', content: this.lastSystemPrompt },
      ...this.history,
    ];
    this.emitContextUsage(messages);
    return `Reloaded "${item.name}" into context (id ${id}). Its content is back in the LLM context.`;
  }

  /**
   * Item 10: true when the attachment's parts are currently in the LLM
   * context — the context item exists, is not marked unloaded, its message is
   * still in the history, and at least one of its recorded parts is real
   * content (an image, or a text part that is not a placeholder — all
   * placeholders start with '['). Used for dedup (do not fold the same parts
   * into a message twice) and for the @-reference re-load decision.
   */
  isAttachmentInContext(id: string): boolean {
    const item = host.attachments.getContextItem(id, this.chatIdNow());
    if (!item || item.unloaded) return false;
    const loc = this.contextItemParts.get(id);
    if (!loc || !this.history.includes(loc.msg)) return false;
    if (!Array.isArray(loc.msg.content)) return false;
    const parts = loc.msg.content as ContentPart[];
    return loc.partIndices.some((pi) => {
      const p = parts[pi];
      if (!p) return false;
      if (p.type === 'image_url') return true;
      if (p.type === 'text') return typeof p.text === 'string' && !p.text.startsWith('[');
      return false;
    });
  }

  /**
   * Item 10: make sure every `@name`-referenced attachment is in context for
   * this turn. For each referenced name (resolved against the chat's
   * attachments, then the pending attachment store):
   *  - already in context → nothing to do (the parts are there once);
   *  - a recorded location still in the history → restore the original parts
   *    in place (unloaded: via reloadAttachment(); evicted by the overflow
   *    strategy: the placeholder is swapped back directly);
   *  - otherwise (previous session, or the message was summarized away) →
   *    re-inject the parts (originalParts → durable copy → original path) and
   *    append them to the current user message, recording the part location so
   *    unload/reload and dedup work with the same id.
   * Unknown names are ignored (the renderer leaves unmatched @text as-is).
   */
  private async ensureReferencedAttachments(userMsg: ChatMessage, names: string[]): Promise<void> {
    const seen = new Set<string>();
    for (const name of names) {
      const ref = this.deps.resolveAttachmentRef?.(name) ?? null;
      const stored = ref ? host.attachments.getStoredAttachment(ref.id) : null;
      const id = ref?.id ?? '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const attName = ref?.name ?? name;
      const kind = ref?.kind ?? stored?.kind ?? 'text';
      if (this.isAttachmentInContext(id)) continue; // parts already in context
      const loc = this.contextItemParts.get(id);
      // The parts are already in the CURRENT message (a pending chip folded in
      // by consumeAttachments this same turn — userMsg is not in history yet,
      // so isAttachmentInContext above is false). Nothing to do.
      if (loc && loc.msg === userMsg) continue;
      // A recorded location whose message is still in the history: restore the
      // original parts in place (the placeholder occupies the same indices).
      if (loc && this.history.includes(loc.msg) && Array.isArray(loc.msg.content)) {
        const item = host.attachments.getContextItem(id, this.chatIdNow());
        if (item?.unloaded) {
          // Unloaded by the model: restore via the normal path (it emits the
          // 'reloaded' context notification).
          this.reloadAttachment(id);
        } else {
          // Evicted by the overflow strategy (a placeholder was left but the
          // item is not marked unloaded) — swap the original parts back.
          const original = host.attachments.getOriginalParts(id);
          if (original && original.length > 0) {
            const parts = loc.msg.content as ContentPart[];
            for (let k = 0; k < loc.partIndices.length; k++) {
              const pi = loc.partIndices[k];
              if (pi >= 0 && pi < parts.length) {
                parts[pi] = original[k] ?? { type: 'text', text: '' };
              }
            }
          }
        }
        continue;
      }
      // No usable location (previous session, or the message was summarized
      // away): re-inject the parts into this message.
      const parts = await host.attachments.reinjectAttachmentParts(id, attName, kind, ref?.path, this.chatIdNow());
      if (!parts || parts.length === 0) continue;
      if (!Array.isArray(userMsg.content)) {
        userMsg.content = [{ type: 'text', text: userMsg.content as string }];
      }
      const arr = userMsg.content as ContentPart[];
      const start = arr.length;
      arr.push(...parts);
      // Item 11: an LLM-visible note that this referenced attachment was
      // (re)loaded, with its name + path (the renderer does not render this
      // text part, so it is invisible in the chat UI).
      const p = ref?.path;
      arr.push({
        type: 'text',
        text:
          'Attachment re-loaded into context for this turn: ' +
          attName +
          (p ? ' (path: ' + p + ')' : '') +
          '.',
      });
      this.contextItemParts.set(id, {
        msg: userMsg,
        partIndices: Array.from({ length: parts.length }, (_, k) => start + k),
      });
    }
  }

  private finish(reason: 'done' | 'stopped' | 'max-steps' | 'error', error?: string): void {
    // Terminal approval rework (spec §6): a task that ended with a deferred
    // request and then completed normally reports 'waiting-approval' instead
    // of 'done' — the task is parked on a pending approval, not finished.
    // (interrupted / error / max-steps finishes keep their own reasons.)
    const effective =
      reason === 'done' && this.endedWaitingApproval ? 'waiting-approval' : reason;
    this.deps.emit({ type: 'task-done', reason: effective, error });
  }

  private async executeWithTimeout(
    tool: { execute(input: any, ctx: ToolContext): Promise<ToolResult> },
    args: any,
    ctx: ToolContext,
    signal: AbortSignal
  ): Promise<ToolResult> {
    const timeout = this.cfg().agent.toolTimeoutMs;
    try {
      const exec = tool.execute(args, ctx);
      // The race can settle via the timeout/abort while tool.execute is still
      // running; if it rejects afterwards, that rejection would be unhandled
      // and crash the process (Node 15+). Attach a no-op handler so the
      // losing branch is always observed.
      exec.catch(() => {});
      return await Promise.race([
        exec,
        new Promise<ToolResult>((_, reject) => {
          const t = setTimeout(
            () => reject(new Error(`Tool timed out after ${timeout}ms`)),
            timeout
          );
          signal.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new Error('Aborted'));
          });
        }),
      ]);
    } catch (e: any) {
      return { content: `Tool error: ${e?.message ?? e}`, isError: true };
    }
  }

  private isAutoApproved(toolName: string, args: any): boolean {
    const key = this.commandKey(args);
    if (
      this.autoApprove.some(
        (r) => r.tool === toolName && (r.match === '*' || r.match === key)
      )
    ) {
      return true;
    }
    // Phase 2: autonomous mode. When `agent.autonomousMode` is on,
    // tools whose name is in `agent.autonomousToolKinds` are auto-approved
    // (no prompt) so the agent can chain routine actions without waiting.
    // Genuinely dangerous tools (e.g. terminal, mouse) that are NOT in the
    // list still prompt. The config is re-read fresh (cfg()) so a toggle
    // made in the settings window applies to the next decision without a
    // restart.
    // Item 19: per-agent auto-approved tools (the character-card tree). These
    // apply to THIS agent only, regardless of the global autonomous mode.
    const perAgent = this.deps.autoApprovedTools ?? [];
    if (perAgent.includes(toolName)) return true;
    const cfg = this.cfg();
    if (cfg.agent.autonomousMode) {
      const kinds = cfg.agent.autonomousToolKinds ?? [];
      if (kinds.includes(toolName)) return true;
    }
    return false;
  }

  /** Stable key for auto-approve matching: the command string for terminal, else JSON. */
  private commandKey(args: any): string {
    if (typeof args?.command === 'string') return args.command;
    return JSON.stringify(args);
  }

  /**
   * Compact one-line summary of a tool call's arguments for the silent
   * per-turn tool-use note (~50 chars max, truncated with …). The terminal
   * command string is used as-is (it is already compact); everything else is
   * JSON. No result payloads — the note stays ≤ ~120 tokens.
   */
  private argSummaryFor(args: any): string {
    const raw = typeof args?.command === 'string' ? args.command : JSON.stringify(args ?? {});
    return raw.length > 50 ? `${raw.slice(0, 49)}…` : raw;
  }

  private toolResultMsg(call: ToolCall, content: string | any[], isError?: boolean): ChatMessage {
    return {
      role: 'tool',
      tool_call_id: call.id,
      content: this.normalizeToolContent(content),
      ...(isError ? {} : {}),
    };
  }

  /**
   * Tool results may be a plain string, a ContentPart[] (e.g. a screenshot's
   * image_url part), or some other structured value. The OpenAI API accepts
   * image_url parts directly in tool messages, so pass ContentPart[] through
   * unchanged; only stringify values that are neither a string nor parts.
   */
  private normalizeToolContent(content: string | any[]): string | ContentPart[] {
    if (typeof content === 'string') return content;
    if (Array.isArray(content) && content.every((p) => isContentPart(p))) return content as ContentPart[];
    return JSON.stringify(content);
  }
}
