// Phase 1 (D1): per-chat Agent runtime + registry.
//
// The old design had a single global `agent` + `currentChat` + global FIFO in
// index.ts, so only one chat could run at a time and switching chats clobbered
// in-flight state. This module replaces that with one `ChatRuntime` per chat:
// each owns its own `Agent` (built by a per-chat factory supplied by index.ts),
// a per-chat stop flag, and a per-chat save chain (item 26). Runtimes stay
// alive when their tab is closed (D1) — a background chat keeps running.
//
// The `Agent` itself already owns the per-chat FIFO queue, the loop-boundary
// inbox, and the in-flight AbortController, so `ChatRuntime` delegates those
// rather than duplicating them. What the runtime adds is: the chatId, the
// ChatMeta, the per-chat stop flag, save serialization, and the D7/D10
// interrupt/stop/queue entry points.

import { Agent } from './agent';
import { TaskStore } from './tasks';
import { ToolRegistry } from './registry';
import {
  ChatAttachmentRef,
  ChatMeta,
  QueuedMessage,
  StopFlag,
} from '../shared/types';

/**
 * Per-chat context handed to the agent factory (index.ts `createChatAgent`).
 * The factory closes over these so every tool it registers resolves the
 * CURRENT chat's id / projectId / attachments / history instead of the old
 * global `currentChat`.
 */
export interface ChatAgentContext {
  /** The chat this agent belongs to. */
  chatId: string;
  /** The chat's metadata (title, attachments, projectId, ...). */
  chat: ChatMeta;
  /** Per-chat stop flag (set by stopChat / interrupt). */
  stopFlag: StopFlag;
  /** Persist the chat as it progresses (debounced by the caller). */
  onHistoryChange: () => void;
  /** Add an attachment ref to THIS chat (dedup by id/path/name+size). */
  addAttachment: (ref: ChatAttachmentRef) => ChatAttachmentRef | null;
  /** Find an attachment ref in THIS chat. */
  findAttachment: (opts: {
    path?: string;
    name?: string;
    size?: number;
  }) => ChatAttachmentRef | null;
  /** Rotate THIS chat to a fresh one (start_new_chat tool). */
  rotateChat: (reason: string) => string;
  /** Hook for title generation on task completion. */
  onTaskDone: () => void;
  /**
   * Lazy accessor for the agent being built. Tool closures (agent_spawn's
   * appendToMainHistory, summarize_chat's getCurrentMessages) call this at
   * execution time — by then `runtime.agent` is assigned.
   */
  getAgent: () => Agent;
  /**
   * Item 22 (D2): the runtime's per-chat TaskStore. Factory-built tools
   * (task_*, agent_*, timer_*) close over this so every chat — and any
   * subagent spawned from it — operates on THIS chat's list.
   */
  getTaskStore: () => TaskStore;
}

/**
 * Per-chat callbacks supplied by index.ts. These close over the module-level
 * stores (chatStore, emit, ...) so chat-runtime.ts stays free of store
 * imports (no circular dependency).
 */
export interface ChatRuntimeDeps {
  /**
   * Build the per-chat Agent (index.ts `createChatAgent`). Returns the agent
   * plus the per-chat ToolRegistry it was built against (the runtime keeps it
   * so MCP tools can be synced in as servers come up).
   */
  agentFactory: (ctx: ChatAgentContext) => { agent: Agent; registry: ToolRegistry };
  /** Persist the chat (called through the save chain). */
  save: (chatId: string, chat: ChatMeta, agent: Agent) => Promise<void>;
  /** Add an attachment to the chat (dedup). Returns the stored ref or null. */
  addAttachment: (
    chatId: string,
    chat: ChatMeta,
    ref: ChatAttachmentRef
  ) => ChatAttachmentRef | null;
  /** Find an attachment in the chat. */
  findAttachment: (
    chatId: string,
    chat: ChatMeta,
    opts: { path?: string; name?: string; size?: number }
  ) => ChatAttachmentRef | null;
  /** Rotate the chat to a fresh one; returns the new chat id. */
  rotateChat: (chatId: string, chat: ChatMeta, reason: string) => string;
  /** Title-generation hook on task completion. */
  onTaskDone: (chatId: string, chat: ChatMeta) => void;
  /**
   * The master tool registry (native + MCP tools). Its MCP tools are copied
   * into each newly-created runtime (a chat created before a server came up
   * still gets the tools once the server connects).
   */
  getMasterRegistry?: () => ToolRegistry;
}

/** Minimal StopFlag (same shape as index.ts's StopFlagImpl). */
class ChatStopFlag implements StopFlag {
  private flag = false;
  isSet(): boolean {
    return this.flag;
  }
  set(): void {
    this.flag = true;
  }
  clear(): void {
    this.flag = false;
  }
}

/**
 * One per open chat. Owns the chat's Agent + stop flag + save chain.
 *
 * D1: the runtime is NOT torn down when the tab closes — `chatClose` only
 * hides the panel. The runtime (and any in-flight turn) keeps running in the
 * background until the chat is deleted (`purge`) or the app quits (`stopAll`).
 */
export class ChatRuntime {
  /**
   * The chat this runtime is bound to. Mutable: a start_new_chat rotation
   * re-points the runtime at the fresh chat (the old one was already saved).
   */
  chatId: string;
  chat: ChatMeta;
  agent: Agent;
  /** The per-chat tool registry (native + MCP tools for this chat). */
  registry: ToolRegistry;
  /**
   * Item 22 (D2): the task store for THIS chat's list. One instance per chat,
   * keyed by the chat's projectId. The start_new_chat TOOL rotation re-points
   * it at the fresh chat (same projectId — TaskStore is stateless/disk-backed,
   * so a fresh instance still reads/writes the SAME list → the list survives
   * the rotation). A brand-new chat (File → New Chat) gets its own runtime +
   * store + fresh projectId → a clean empty list. Subagents spawned from this
   * chat resolve the SAME store via their parent runtime, so parent and
   * children share one list — while every other chat gets its own.
   */
  taskStore: TaskStore;
  private stopFlag: ChatStopFlag;
  private deps: ChatRuntimeDeps;
  /** The agent factory context (kept so rebuildAgent() can re-run the factory). */
  private ctx: ChatAgentContext;
  /** Per-chat save serialization (item 26): saves never interleave. */
  private saveChain: Promise<void> = Promise.resolve();
  /** Number of user bubbles sent but not yet answered (renderer bookkeeping). */
  pendingUserBubbles = 0;
  /**
   * True once the chat's stored history has been loaded into the agent. A
   * second openChat() for a LIVE runtime must NOT reload (it would clobber an
   * in-flight turn's context); only a fresh runtime loads from disk.
   */
  hasLoadedHistory = false;
  /** True once dispose() has run (purge / quit) — saves become no-ops. */
  private disposed = false;

  constructor(chatId: string, chat: ChatMeta, deps: ChatRuntimeDeps) {
    this.chatId = chatId;
    this.chat = chat;
    this.deps = deps;
    this.stopFlag = new ChatStopFlag();
    // Item 22 (D2): a fresh store bound to THIS chat's task list.
    this.taskStore = new TaskStore();

    const rt = this;
    const ctx: ChatAgentContext = {
      // (assigned to this.ctx below — rebuildAgent() reuses the same context)
      // Dynamic accessors: a rotation re-points the runtime at the fresh
      // chat, so tool closures must resolve the CURRENT (not original) chat.
      get chatId() {
        return rt.chatId;
      },
      get chat() {
        return rt.chat;
      },
      stopFlag: this.stopFlag,
      onHistoryChange: () => {
        void this.save();
      },
      addAttachment: (ref) => this.deps.addAttachment(this.chatId, this.chat, ref),
      findAttachment: (opts) => this.deps.findAttachment(this.chatId, this.chat, opts),
      rotateChat: (reason) => this.deps.rotateChat(this.chatId, this.chat, reason),
      onTaskDone: () => this.deps.onTaskDone(this.chatId, this.chat),
      getAgent: () => this.agent,
      // Item 22 (D2): the per-chat task store (shared with spawned children).
      getTaskStore: () => rt.taskStore,
    };
    this.ctx = ctx;
    const built = deps.agentFactory(ctx);
    this.agent = built.agent;
    this.registry = built.registry;
  }

  /**
   * Re-point the runtime at a fresh chat (start_new_chat tool rotation). Item
   * 22 (D2): the fresh chat INHERITS the projectId (the list survives the
   * rotation) — re-bind the per-chat store to it so tool closures resolve the
   * current chat's store. TaskStore is stateless/disk-backed, so a fresh
   * instance still reads/writes the same list file.
   */
  rebind(chatId: string, chat: ChatMeta): void {
    this.chatId = chatId;
    this.chat = chat;
    this.taskStore = new TaskStore();
  }

  /**
   * ST-style rework: rebuild the Agent for a mid-chat main-character switch.
   * The factory's deps resolve the CURRENT chat (ctx.chat is a live accessor),
   * so a fresh Agent picks up the new character's persona, display name and
   * per-character permissions automatically. History is rehydrated from the
   * OLD agent's in-memory history (the authoritative one — it may be ahead of
   * the persisted chat while saves are debounced) and MCP tools are re-synced
   * into the fresh per-chat registry. Must only be called when the agent is
   * NOT mid-turn (the caller checks `busy`).
   */
  rebuildAgent(): void {
    const oldHistory = this.agent.getHistory();
    const built = this.deps.agentFactory(this.ctx);
    this.agent = built.agent;
    this.registry = built.registry;
    // The fresh registry starts with only the native tools — copy the MCP
    // tools back in (same path as runtime creation).
    if (this.deps.getMasterRegistry) this.syncMcpTools(this.deps.getMasterRegistry());
    // Rehydrate the conversation (fires onHistoryChange → save chain; the
    // content is identical to what was already queued, so it is harmless).
    this.agent.loadHistory(oldHistory);
  }

  /** Item 22 (D2): the runtime's per-chat task store. */
  getTaskStore(): TaskStore {
    return this.taskStore;
  }

  /**
   * Copy the MCP tools (stateless `${server}__${tool}` wrappers) from the
   * master registry into this chat's registry. Called at runtime creation and
   * again as each MCP server comes up, so a chat created before a server
   * connected still gets its tools.
   */
  syncMcpTools(master: ToolRegistry): void {
    for (const tool of master.list()) {
      if (!this.registry.has(tool.name)) {
        this.registry.register(tool);
      }
    }
  }

  /** True while the chat's agent is mid-turn. */
  get busy(): boolean {
    return this.agent.isRunning;
  }

  /**
   * Persist the chat through the per-chat save chain (item 26). Returns a
   * promise that resolves once THIS save (and any earlier queued saves) have
   * completed — `chatNew`/`chatOpen`/`chatDelete` await this before switching.
   */
  save(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    // Capture the CURRENT binding at queue time: a rotation may rebind the
    // runtime before a queued save runs, and that save must still write the
    // OLD chat (its final state), not the fresh one.
    const id = this.chatId;
    const chat = this.chat;
    const agent = this.agent;
    this.saveChain = this.saveChain.then(() => this.deps.save(id, chat, agent));
    return this.saveChain;
  }

  /** Wait for all pending saves to complete (flush before switching/deleting). */
  flushSaves(): Promise<void> {
    return this.saveChain;
  }

  /**
   * D10: stop this chat's main agent. Subagents spawned from this chat are
   * stopped separately by the registry (which knows the spawnedBy links).
   */
  stop(): void {
    this.stopFlag.set();
    this.agent.interrupt();
  }

  /** D7: interrupt the current turn and run the given message. */
  interruptAndRun(message: string, preserve: boolean): Promise<void> {
    return this.agent.interruptAndRun(message, preserve);
  }

  /** D7: append a message to the chat's FIFO (runs when the turn ends). */
  queueMessage(text: string): QueuedMessage {
    return this.agent.queueMessage(text);
  }

  /** Cancel a queued message by id. */
  cancelQueued(id: string): boolean {
    return this.agent.cancelQueued(id);
  }

  /** Loop-boundary nudge (timers, subagent handoff, D8 permission nudges). */
  deliverInbox(from: string, text: string): void {
    this.agent.enqueueInboxMessage(from, text);
  }

  /** Run a user task (the normal send path). */
  runTask(
    message: string,
    attachments?: import('../shared/types').AttachmentRef[],
    referencedAttachments?: string[]
  ): Promise<void> {
    return this.agent.runTask(message, attachments, referencedAttachments);
  }

  /** Append a message to history without running a turn (HANDOFF/REPORT). */
  appendHistoryMessage(msg: import('../shared/types').ChatMessage): void {
    this.agent.appendHistoryMessage(msg);
  }

  /** Replace history (edit/delete message). */
  syncHistory(messages: import('../shared/types').ChatMessage[]): void {
    this.agent.syncHistory(messages);
  }

  /** Load a chat's stored messages into the agent. */
  loadHistory(messages: import('../shared/types').ChatMessage[]): void {
    this.agent.loadHistory(messages);
  }

  /** Clear history (new chat). */
  clearHistory(): void {
    this.agent.clearHistory();
  }

  /** Remove a context item (context panel ✕). */
  removeContextItem(id: string): boolean {
    return this.agent.removeContextItem(id);
  }

  /** Tear down: stop the agent; further history changes will not be saved. */
  dispose(): void {
    this.disposed = true;
    this.stop();
  }
}

/**
 * The per-chat runtime map. index.ts replaces the old global `agent` /
 * `currentChat` with this registry.
 */
export class ChatRuntimeRegistry {
  private runtimes = new Map<string, ChatRuntime>();
  private deps: ChatRuntimeDeps;

  constructor(deps: ChatRuntimeDeps) {
    this.deps = deps;
  }

  /** Lazy-build (or return) the runtime for a chat. */
  getOrCreate(chatId: string, chat: ChatMeta): ChatRuntime {
    let rt = this.runtimes.get(chatId);
    if (!rt) {
      rt = new ChatRuntime(chatId, chat, this.deps);
      // A chat created before an MCP server came up still gets its tools.
      if (this.deps.getMasterRegistry) rt.syncMcpTools(this.deps.getMasterRegistry());
      this.runtimes.set(chatId, rt);
    } else {
      // Keep the ChatMeta fresh (title/attachments may have changed).
      rt.chat = chat;
    }
    return rt;
  }

  get(chatId: string): ChatRuntime | undefined {
    return this.runtimes.get(chatId);
  }

  /**
   * Item 22 (D2): the per-chat task store for a chat — i.e. the runtime's own
   * store, so every participant of THAT chat (main agent + subagents spawned
   * from it) shares one list. The caller passes the MAIN chat id when it wants
   * the shared parent list (a spawned chat resolves through its `spawnedBy`).
   * Falls back to a throwaway store when no live runtime exists.
   */
  taskStoreForChat(chatId: string): TaskStore {
    return this.runtimes.get(chatId)?.taskStore ?? new TaskStore();
  }

  has(chatId: string): boolean {
    return this.runtimes.has(chatId);
  }

  all(): ChatRuntime[] {
    return [...this.runtimes.values()];
  }

  /**
   * D10: stop the chat's main agent AND every subagent runtime spawned from
   * it. `spawnedChatIds` are the spawned (group) chats whose `spawnedBy` is
   * `chatId` — the caller (index.ts) resolves them from the chat store so
   * this module stays store-free.
   */
  stopChat(chatId: string, spawnedChatIds: string[] = []): void {
    this.get(chatId)?.stop();
    for (const id of spawnedChatIds) {
      this.get(id)?.stop();
    }
  }

  /**
   * Re-key a runtime after a start_new_chat rotation (the runtime's chatId
   * changed in place). `oldId` is the key it was stored under; `newId` is its
   * fresh id. No-op when the old key is unknown.
   */
  rekey(oldId: string, newId: string): void {
    const rt = this.runtimes.get(oldId);
    if (!rt) return;
    this.runtimes.delete(oldId);
    this.runtimes.set(newId, rt);
  }

  /**
   * Copy MCP tools from the master registry into EVERY open runtime (called
   * when a server comes up, so pre-existing chats get its tools too).
   */
  syncMcpTools(master: ToolRegistry): void {
    for (const rt of this.runtimes.values()) {
      rt.syncMcpTools(master);
    }
  }

  /** Global hotkey path: stop every runtime. */
  stopAll(): void {
    for (const rt of this.runtimes.values()) {
      rt.stop();
    }
  }

  /** D7: interrupt the chat's current turn and run the message. */
  interruptAndRun(chatId: string, message: string, preserve: boolean): Promise<void> {
    const rt = this.get(chatId);
    if (!rt) return Promise.resolve();
    return rt.interruptAndRun(message, preserve);
  }

  /** D7: queue a message for the chat. */
  queueMessage(chatId: string, text: string): QueuedMessage | null {
    return this.get(chatId)?.queueMessage(text) ?? null;
  }

  /** D7: cancel a queued message for the chat by id. */
  cancelQueued(chatId: string, id: string): boolean {
    return this.get(chatId)?.cancelQueued(id) ?? false;
  }

  /** Wait for every runtime's pending saves (app quit). */
  async flushAllSaves(): Promise<void> {
    await Promise.all([...this.runtimes.values()].map((rt) => rt.flushSaves()));
  }

  /**
   * Item 21: on chat delete — stop the runtime, drop it from the map. The
   * caller purges context items + the chat file separately (store concerns).
   */
  purge(chatId: string): void {
    const rt = this.runtimes.get(chatId);
    if (rt) {
      rt.dispose();
      this.runtimes.delete(chatId);
    }
  }

  /** Stop + drop every runtime (app quit). */
  disposeAll(): void {
    for (const rt of this.runtimes.values()) {
      rt.dispose();
    }
    this.runtimes.clear();
  }
}
