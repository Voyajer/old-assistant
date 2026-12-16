import { contextBridge, ipcRenderer, webUtils } from 'electron';
import {
  ApprovalDecision,
  AttachmentInfo,
  AttachmentRef,
  CharacterCard,
  CharacterRecord,
  CharacterSummary,
  ChatMeta,
  CommandRuleInfo,
  ContextItem,
  GateDecisionResult,
  McpStatus,
  MemoryGraphResult,
  PendingApprovalInfo,
  PersonaSummary,
  PtySessionInfo,
  SetupReport,
  UIEvent,
} from '../shared/types';

contextBridge.exposeInMainWorld('assistant', {
  // D1/P1: every task IPC is keyed by the chatId of the view that sends it —
  // any number of chats may be running at once, so the message must go to
  // THAT chat's runtime (never the "active" one). The main handler falls back
  // to the active chat when the id is missing/unknown (defensive).
  runTask: (message: string, chatId?: string, attachments?: AttachmentRef[], referencedAttachments?: string[]) =>
    ipcRenderer.invoke('task:run', message, chatId, attachments, referencedAttachments),
  /**
   * Answer an approval prompt. Terminal approval rework (spec §5): the
   * optional payload carries ruleIndices (which proposed rules the user
   * checked) and reason (the Never reason). For terminal prompts the main
   * process routes the answer through the approval service (it saves the
   * checked rules and resolves with the spec's outcome).
   */
  respondApproval: (id: string, decision: ApprovalDecision, payload?: { ruleIndices?: number[]; reason?: string }) =>
    ipcRenderer.invoke('approval:respond', id, decision, payload),
  /**
   * D9 (item 27): pause the approval countdown for a pending request (the
   * renderer's banner is hovered). The main-side timer is authoritative — on
   * expiry the request is DEFERRED to the pending queue (never denied) under
   * approvalOnTimeout 'defer'. No-op when the id is unknown/indefinite.
   */
  approvalPause: (id: string) => ipcRenderer.invoke('approval:pause', id),
  /** D9 (item 27): resume a paused approval countdown (hover left the banner). */
  approvalResume: (id: string) => ipcRenderer.invoke('approval:resume', id),
  // --- Terminal approval rework (spec §5/§6): pending approvals + rules ---
  /** List deferred (pending) approval requests (optionally scoped to one chat). */
  pendingApprovalsList: (chatId?: string): Promise<PendingApprovalInfo[]> =>
    ipcRenderer.invoke('pending-approvals:list', chatId),
  /** Get one pending-approval record by id (any status), or null. */
  pendingApprovalsGet: (id: string): Promise<PendingApprovalInfo | null> =>
    ipcRenderer.invoke('pending-approvals:get', id),
  /** Answer a DEFERRED request ('allow' | 'always' | 'deny' | 'never' + payload). */
  pendingApprovalsResolve: (
    id: string,
    decision: 'allow' | 'always' | 'deny' | 'never',
    payload?: { ruleIndices?: number[]; reason?: string }
  ): Promise<boolean> => ipcRenderer.invoke('pending-approvals:resolve', id, decision, payload),
  /** List the persisted terminal command rules (ALWAYS / NEVER, whole tokens). */
  commandRulesList: (): Promise<CommandRuleInfo[]> => ipcRenderer.invoke('command-rules:list'),
  /** Add a command rule (tokens are already whole; reason optional for Never). */
  commandRulesAdd: (rule: { type: 'always' | 'never'; tokens: string[]; reason?: string }): Promise<CommandRuleInfo | null> =>
    ipcRenderer.invoke('command-rules:add', rule),
  /** Remove a command rule by type + tokens. */
  commandRulesRemove: (type: 'always' | 'never', tokens: string[]): Promise<boolean> =>
    ipcRenderer.invoke('command-rules:remove', type, tokens),
  interrupt: (chatId?: string) => ipcRenderer.invoke('agent:interrupt', chatId),
  // Phase 2: busy-state flow (interrupt / queue).
  /** Interrupt the running task (preserving or discarding the partial response) and run the new message. */
  interruptAndRun: (message: string, preserve: boolean, chatId?: string) =>
    ipcRenderer.invoke('task:interrupt-and-run', message, preserve, chatId),
  /** Queue a message to run after the current task finishes. */
  queueMessage: (message: string, chatId?: string) => ipcRenderer.invoke('task:queue', message, chatId),
  /** Cancel a queued message by id. */
  cancelQueued: (id: string, chatId?: string) => ipcRenderer.invoke('task:queue-cancel', id, chatId),
  onUIEvent: (cb: (e: UIEvent) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, event: UIEvent) => cb(event);
    ipcRenderer.on('ui-event', listener);
    return () => ipcRenderer.removeListener('ui-event', listener);
  },

  // --- M2: terminal (PTY) ---
  ptyCreate: (id: string, cwd?: string) => ipcRenderer.invoke('pty:create', id, cwd),
  ptyWrite: (id: string, data: string) => ipcRenderer.invoke('pty:write', id, data),
  ptyResize: (id: string, cols: number, rows: number) =>
    ipcRenderer.invoke('pty:resize', id, cols, rows),
  ptyKill: (id: string) => ipcRenderer.invoke('pty:kill', id),
  ptyList: (): Promise<PtySessionInfo[]> => ipcRenderer.invoke('pty:list'),

  // --- M8: character card persona (name for the title, first message) ---
  getPersona: (): Promise<PersonaSummary | null> => ipcRenderer.invoke('persona:get'),
  onPersona: (cb: (p: PersonaSummary) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, p: PersonaSummary) => cb(p);
    ipcRenderer.on('persona', listener);
    return () => ipcRenderer.removeListener('persona', listener);
  },
  onPtySessionCreated: (cb: (info: PtySessionInfo) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, info: PtySessionInfo) => cb(info);
    ipcRenderer.on('pty:session-created', listener);
    return () => ipcRenderer.removeListener('pty:session-created', listener);
  },
  onPtyData: (cb: (id: string, data: string) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, p: { id: string; data: string }) =>
      cb(p.id, p.data);
    ipcRenderer.on('pty:data', listener);
    return () => ipcRenderer.removeListener('pty:data', listener);
  },
  onPtySessionExited: (cb: (id: string) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, p: { id: string }) => cb(p.id);
    ipcRenderer.on('pty:session-exited', listener);
    return () => ipcRenderer.removeListener('pty:session-exited', listener);
  },

  // --- M9: Wayland setup/onboarding ---
  setupCheck: (): Promise<SetupReport> => ipcRenderer.invoke('setup:check'),
  /**
   * Phase 8: run a setup script (wayland/speech) in install or
   * verify mode. Returns the structured result (status, summary, details,
   * output). The wizard gates install runs via the PermissionGate first.
   */
  setupRun: (
    target: 'wayland' | 'speech',
    mode: 'install' | 'verify'
  ): Promise<{
    target: string;
    mode: string;
    script: string;
    ok: boolean;
    status: 'pass' | 'fail' | 'needs-sudo' | 'unknown';
    summary: string;
    details: string[];
    whisperBin?: string;
    piperBin?: string;
    output: string;
    exitCode: number | null;
    timedOut: boolean;
    durationMs: number;
  }> => ipcRenderer.invoke('setup:run', target, mode),
  /**
   * Phase 8: ask the PermissionGate for a 'setup' decision (the
   * first-run wizard gates install runs through the same gate the agent
   * uses). Returns 'allow' | 'deny' | 'always' (no 'never' for this kind).
   */
  setupRequestApproval: (req: {
    id: string;
    kind: 'setup';
    summary: string;
    detail?: string;
    agentId: string;
    rememberKey?: string;
  }): Promise<GateDecisionResult> => ipcRenderer.invoke('setup:request-approval', req),
  /** Open a new terminal tab and run a fix command in it. Returns the session id. */
  setupOpenTerminal: (command: string): Promise<string> =>
    ipcRenderer.invoke('setup:open-terminal', command),
  setupIsFirstRun: (): Promise<boolean> => ipcRenderer.invoke('setup:is-first-run'),
  setupMarkDone: (): Promise<boolean> => ipcRenderer.invoke('setup:mark-done'),
  onSetupFirstRun: (cb: () => void) => {
    const listener = () => cb();
    ipcRenderer.on('setup:first-run', listener);
    return () => ipcRenderer.removeListener('setup:first-run', listener);
  },

  // --- Phase 4 (Subtask 5): file attachments + external links ---
  /** Open the native file picker, process the selected files, return metadata. */
  pickFiles: (): Promise<AttachmentInfo[]> => ipcRenderer.invoke('attachments:pick'),
  /**
   * Item 6: process files dropped onto the chat (paths resolved by the
   * renderer via getPathForFile). Same pipeline as pick (dedup + name +
   * path + durable copy). Returns the AttachmentInfo[] for the chip area.
   */
  dropFiles: (filePaths: string[]): Promise<AttachmentInfo[]> =>
    ipcRenderer.invoke('attachments:drop', filePaths),
  /**
   * Item 6: resolve a dropped File to its real filesystem path (Electron
   * webUtils — works with contextIsolation; File.path is the fallback the
   * renderer uses when this is unavailable).
   */
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  /** Remove a picked-but-unsent attachment (the chip's ✕ button). */
  removeAttachment: (id: string): Promise<boolean> => ipcRenderer.invoke('attachments:remove', id),
  /**
   * process pasted clipboard content (an image data URL or a file
   * path) into a pending attachment. Returns the AttachmentInfo to add to the
   * chip list (with `error` set on failure).
   */
  pasteAttachment: (
    payload: { type: 'image'; dataUrl: string; name?: string } | { type: 'file'; path: string }
  ): Promise<AttachmentInfo> => ipcRenderer.invoke('attachments:paste', payload),
  /** Open a URL in the system's default browser (never navigates the app). */
  openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke('shell:open-external', url),

  // --- Phase 5 (Subtask 6): context panel (list / remove / settings) ---
  /**
   * Item 21: the items currently in THIS chat's conversation context (the
   * panel is per-chat — main filters the global store by chatId, falling back
   * to the active chat when no id is passed).
   */
  contextList: (chatId?: string): Promise<ContextItem[]> => ipcRenderer.invoke('context:list', chatId),
  /** Remove a context item (the panel's ✕ button). Returns true if found. */
  contextRemove: (id: string, chatId?: string): Promise<boolean> => ipcRenderer.invoke('context:remove', id, chatId),

  // --- Phase 5: chat persistence (new / open / list / delete) ---
  /** Start a fresh chat (new ChatMeta + cleared history) — returns the chat + attachment previews. */
  chatNew: (): Promise<{ chat: ChatMeta | null; previews: Record<string, string> }> => ipcRenderer.invoke('chat:new'),
  /**
   * Open a persisted chat by id (restores its history into the agent).
   * Returns { chat, previews } (previews: attachment id → preview data URL),
   * or null when the chat does not exist.
   */
  chatOpen: (id: string): Promise<{ chat: ChatMeta | null; previews: Record<string, string> } | null> =>
    ipcRenderer.invoke('chat:open', id),
  /** The chat list (most recent first) for the chat-list UI. */
  chatList: (): Promise<ChatMeta[]> => ipcRenderer.invoke('chat:list'),
  /** Delete a chat by id. Returns true if it existed. */
  chatDelete: (id: string): Promise<boolean> => ipcRenderer.invoke('chat:delete', id),
  /**
   * D1/P1: a chat tab was closed. The runtime stays alive in the background
   * (the chat keeps running); this only lets main drop per-tab bookkeeping.
   */
  chatClose: (id: string): Promise<boolean> => ipcRenderer.invoke('chat:close', id),
  /** The currently open chat (startup query; may be null for a fresh chat). */
  chatCurrent: (): Promise<{ chat: ChatMeta | null; previews: Record<string, string> }> =>
    ipcRenderer.invoke('chat:current'),
  /**
   * Read-only payload for a specific chat (id → { chat, previews }). Used by
   * the renderer to reconcile an open view's messages against main's copy —
   * unlike chatOpen it does NOT change which chat is "current".
   */
  chatGet: (id: string): Promise<{ chat: ChatMeta | null; previews: Record<string, string> } | null> =>
    ipcRenderer.invoke('chat:get', id),
  /**
   * Multi-agent (Phase 4, group controls): persist a chat's group settings
   * (reply strategy, generation handling, muted members, member order).
   * D1: keyed by the panel's own chatId — never "current". Returns the
   * updated chat, or null when the chat is unknown.
   */
  chatGroupSet: (
    chatId: string,
    group: {
      strategy?: string;
      handling?: string;
      muted?: string[];
      order?: string[];
    },
    participants?: string[]
  ): Promise<ChatMeta | null> =>
    ipcRenderer.invoke('chat:group-set', { chatId, group, participants }),
  /**
   * ST-style rework: switch a chat's main character at runtime (the per-chat
   * selector). Returns the updated chat, or null when unknown. The next turn
   * uses the new persona + per-character permissions; the `character-changed`
   * UIEvent updates all open views of that chat.
   */
  chatSetCharacter: (chatId: string, name: string): Promise<ChatMeta | null> =>
    ipcRenderer.invoke('chat:set-character', { chatId, name }),
  /**
   * ST-style rework: user-initiated group membership (the group popover) —
   * NO approval gate (the user acts directly). Returns the updated chat, or
   * null when the chat/character is unknown (unknown names are a no-op).
   */
  chatAddMember: (chatId: string, name: string): Promise<ChatMeta | null> =>
    ipcRenderer.invoke('chat:add-member', { chatId, name }),
  /** ST-style rework: user-initiated leave (last member cannot leave). */
  chatRemoveMember: (chatId: string, name: string): Promise<ChatMeta | null> =>
    ipcRenderer.invoke('chat:remove-member', { chatId, name }),
  // --- ST-style rework: unified character store (Characters panel) ---
  /** All characters (grid rows), sorted by name. */
  charactersList: (): Promise<CharacterSummary[]> => ipcRenderer.invoke('characters:list'),
  /** Full record for the editor/runtime, or null when unknown. */
  charactersGet: (name: string): Promise<CharacterRecord | null> =>
    ipcRenderer.invoke('characters:get', { name }),
  /** Create or update a character (matched by name). */
  charactersUpsert: (record: CharacterRecord): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke('characters:upsert', { record }),
  /** Delete a character. Returns the chat ids that still reference it. */
  charactersRemove: (name: string): Promise<{ referencedBy: string[] }> =>
    ipcRenderer.invoke('characters:remove', { name }),
  /** Rename a character (card file + assets + chat references rewritten). */
  charactersRename: (oldName: string, newName: string): Promise<boolean> =>
    ipcRenderer.invoke('characters:rename', { oldName, newName }),
  /** ST rework (Fix 4): pick an external chara_card_v2 JSON file to import. */
  charactersImportFile: (): Promise<{ ok: boolean; canceled?: boolean; card?: CharacterCard | null; path?: string; message?: string }> =>
    ipcRenderer.invoke('characters:import-file'),
  /** ST rework (Fix 4): export a character record to a chara_card_v2 JSON file. */
  charactersExportFile: (name: string): Promise<{ ok: boolean; canceled?: boolean; path?: string; message?: string }> =>
    ipcRenderer.invoke('characters:export-file', { name }),
  /**
   * A chat was opened (startup open-mode, File → Open Chat…, or a chat-list
   * row). `chat` is null for a fresh chat; `previews` maps attachment id →
   * preview data URL (rehydrated from durable storage).
   */
  onChatOpened: (cb: (p: { chat: ChatMeta | null; previews: Record<string, string> }) => void) => {
    const listener = (
      _e: Electron.IpcRendererEvent,
      p: { chat: ChatMeta | null; previews: Record<string, string> }
    ) => cb(p);
    ipcRenderer.on('chat:opened', listener);
    return () => ipcRenderer.removeListener('chat:opened', listener);
  },
  // --- Multi-agent (task system): shared checklist (Tasks panel) ---
  /**
   * The rendered checklist for a chat's list (the Tasks panel's initial load +
   * Refresh). `filter` is optional ('open' | 'blocked' | tag); `chatId` scopes
   * the request to that chat (item 22/D2 — per-chat lists) and falls back to
   * the active chat when omitted. The live `task-updated` UIEvent (via
   * onUIEvent) refreshes the panel without a round-trip.
   */
  taskList: (filter?: string, chatId?: string): Promise<string> =>
    ipcRenderer.invoke('task:list', filter, chatId),
  /** The one-line progress summary for a chat's list (chatId → active chat). */
  taskSummary: (chatId?: string): Promise<string> => ipcRenderer.invoke('task:summary', chatId),
  // Item 16 (D3): the pending named countdowns/reminders (Timers panel /
  // the /timers slash command). Shape mirrors TimerEntry in main/timers.ts,
  // MINUS the internal id — item 25-timer (D13): timer ids are agent-facing
  // only and never reach user-facing surfaces. `taskTitle` is the linked
  // task's title (item 13), resolved by main when possible.
  timerList: (): Promise<
    Array<{
      name: string;
      firesAt: number;
      recurringMs?: number;
      taskId?: string;
      taskTitle?: string;
      markDoneOnFire?: boolean;
      message: string;
      createdAt: number;
    }>
  > => ipcRenderer.invoke('timers:list'),

  // Multi-agent (agent pool): the Agents panel (pool + sampling presets).
  /** The full agent pool (agents + sampling presets) for the Agents panel. */
  agentList: (): Promise<unknown> => ipcRenderer.invoke('agent:list'),
  /** Insert or update an agent in the pool (matched by name). */
  agentSave: (agent: unknown): Promise<unknown> => ipcRenderer.invoke('agent:save', agent),
  /** Remove an agent from the pool by name. */
  agentRemove: (name: string): Promise<unknown> => ipcRenderer.invoke('agent:remove', name),
  /** The sampling presets for the presets editor. */
  presetList: (): Promise<unknown> => ipcRenderer.invoke('preset:list'),
  /** Insert or update a sampling preset (matched by name). */
  presetSave: (preset: unknown): Promise<unknown> => ipcRenderer.invoke('preset:save', preset),
  /** Remove a sampling preset by name. */
  presetRemove: (name: string): Promise<unknown> => ipcRenderer.invoke('preset:remove', name),

  /** File → Open Chat…: show the chat list in the renderer. */
  onChatShowList: (cb: () => void) => {
    const listener = () => cb();
    ipcRenderer.on('chat:show-list', listener);
    return () => ipcRenderer.removeListener('chat:show-list', listener);
  },
  /**
   * Phase 5: a chat's title changed (agent-generated after the
   * first exchange). The renderer refreshes the chat list if it is open.
   */
  onChatTitleChanged: (cb: (p: { id: string; title: string }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, p: { id: string; title: string }) => cb(p);
    ipcRenderer.on('chat:title-changed', listener);
    return () => ipcRenderer.removeListener('chat:title-changed', listener);
  },
  // --- Item 17: edit / delete chat bubbles ---
  /**
   * Edit a message's text in the current chat (updates the stored history —
   * what the LLM sees next turn; the LLM is NOT re-run). Returns true if the
   * message was found and updated.
   */
  chatEditMessage: (chatId: string, messageId: string, text: string): Promise<boolean> =>
    ipcRenderer.invoke('chat:edit-message', { chatId, messageId, text }),
  /**
   * Delete a message from the current chat's history. Returns true if the
   * message was found and removed.
   */
  chatDeleteMessage: (chatId: string, messageId: string): Promise<boolean> =>
    ipcRenderer.invoke('chat:delete-message', { chatId, messageId }),
  /** A message's text was edited (the renderer re-renders that bubble). */
  onChatMessageUpdated: (cb: (p: { chatId: string; messageId: string; text: string }) => void) => {
    const listener = (
      _e: Electron.IpcRendererEvent,
      p: { chatId: string; messageId: string; text: string }
    ) => cb(p);
    ipcRenderer.on('chat:message-updated', listener);
    return () => ipcRenderer.removeListener('chat:message-updated', listener);
  },
  /** A message was deleted (the renderer removes that bubble). */
  onChatMessageDeleted: (cb: (p: { chatId: string; messageId: string }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, p: { chatId: string; messageId: string }) =>
      cb(p);
    ipcRenderer.on('chat:message-deleted', listener);
    return () => ipcRenderer.removeListener('chat:message-deleted', listener);
  },
  // Phase 2: the context auto-limit settings moved to the settings
  // window (Context section), which uses the generic config:get / config:set
  // IPC. The dedicated contextGetSettings / contextSaveSettings bridges are
  // removed.

  // --- MCP servers panel (read-only status of internal + external servers) ---
  /** Current state of all MCP servers (internal host + external stdio servers). */
  mcpStatus: (): Promise<McpStatus> => ipcRenderer.invoke('mcp:status'),

  // --- Memory graph panel (item 36: per-agent scopes + 'global') ---
  /** The selectable memory scopes ('global' first, then every agent). */
  memoryScopes: (): Promise<string[]> => ipcRenderer.invoke('memory:scopes'),
  /** The full memory graph of a scope (nodes + edges), or a status when unavailable. */
  memoryGraph: (scope?: string): Promise<MemoryGraphResult> => ipcRenderer.invoke('memory:graph', scope),
  /** Re-fetch the memory graph of a scope (Refresh button / after edits). */
  memoryRefresh: (scope?: string): Promise<MemoryGraphResult> => ipcRenderer.invoke('memory:refresh', scope),
  /** Update a memory's text in a scope (id = entity name). Returns { ok, message }. */
  memoryUpdate: (id: string, newText: string, scope?: string): Promise<{ ok: boolean; message: string }> =>
    ipcRenderer.invoke('memory:update', id, newText, scope),
  /** Delete a memory from a scope (id = entity name). Returns { ok, message }. */
  memoryDelete: (id: string, scope?: string): Promise<{ ok: boolean; message: string }> =>
    ipcRenderer.invoke('memory:delete', id, scope),

  // --- Settings: generic config get/set (persisted to config.json) ---
  /** The full current config (the renderer reads ui.* for the Settings window). */
  configGet: (): Promise<Record<string, unknown>> => ipcRenderer.invoke('config:get'),
  /** Merge a partial config update into config.json and persist it. */
  configSet: (patch: Record<string, unknown>): Promise<boolean> =>
    ipcRenderer.invoke('config:set', patch),
  /**
   * Reset to default settings: restore config.json to the brand-new-install
   * defaults, re-seed agents.json to the default pool, and clear the task
   * lists. User data (chats, characters, attachments, memory, skills) is
   * preserved. Returns true on success.
   */
  configReset: (): Promise<boolean> => ipcRenderer.invoke('config:reset'),
  /**
   * Phase 2: the config changed (e.g. saved from the settings
   * window). The main window uses this to live-apply UI/speech settings.
   */
  onConfigChanged: (cb: (cfg: Record<string, unknown>) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, cfg: Record<string, unknown>) => cb(cfg);
    ipcRenderer.on('config:changed', listener);
    return () => ipcRenderer.removeListener('config:changed', listener);
  },

  // --- Speech (STT + TTS): local-first (whisper.cpp / piper), OpenAI optional ---
  /**
   * Transcribe a recorded audio blob (base64) to text. Main writes it to a
   * temp file, runs whisper.cpp (or OpenAI), and returns the transcription.
   */
  speechTranscribe: (base64: string, mime?: string): Promise<{ ok: boolean; text?: string; error?: string }> =>
    ipcRenderer.invoke('speech:transcribe', { base64, mime }),
  /**
   * Synthesize text to speech; returns the audio as a data URL. `voice` is an
   * optional per-agent/per-character voice override (Fix 4) — when omitted,
   * main resolves the global default from Settings.
   */
  speechSynthesize: (text: string, voice?: string): Promise<{ ok: boolean; audio?: string; error?: string }> =>
    ipcRenderer.invoke('speech:synthesize', text, voice),
  /** Fix 4: the TTS voices available for the configured provider (piper .onnx names / OpenAI voices). */
  speechVoices: (): Promise<string[]> => ipcRenderer.invoke('speech:voices'),
  /** Speech readiness for the Settings overlay (provider + ready + detail). */
  speechStatus: (): Promise<{
    stt: { provider: string; ready: boolean; detail: string };
    tts: { provider: string; ready: boolean; detail: string };
  }> => ipcRenderer.invoke('speech:status'),

  // --- Character card editor panel ---
  /** The card's file path + whether a card is configured/loaded. */
  characterInfo: (): Promise<{ path: string | null; configured: boolean; loaded: boolean }> =>
    ipcRenderer.invoke('character:info'),
  /** The full normalized card (all editable fields), or null. */
  characterGet: (): Promise<Record<string, unknown> | null> => ipcRenderer.invoke('character:get'),
  /** Save the edited card to disk and apply it live (next task). */
  characterSave: (card: Record<string, unknown>): Promise<{ ok: boolean; message: string }> =>
    ipcRenderer.invoke('character:save', card),
  /** Re-read the card from disk (Reload button). */
  characterReload: (): Promise<{ ok: boolean; card: Record<string, unknown> | null }> =>
    ipcRenderer.invoke('character:reload'),
  /** Open a native picker to choose a card file; persists + reloads it. */
  characterPickPath: (): Promise<{ ok: boolean; canceled?: boolean; path?: string; card?: Record<string, unknown> | null; message?: string }> =>
    ipcRenderer.invoke('character:pick-path'),

  // --- Profile pictures (avatars) ---
  /** Open a native image picker; returns the file as a data URL (~2MB cap). */
  avatarPick: (): Promise<{ ok: boolean; canceled?: boolean; dataUrl?: string; name?: string; message?: string }> =>
    ipcRenderer.invoke('avatar:pick'),
  /**
   * Item 30: the character-card avatar picker. Native image dialog; returns
   * the file as a data URL (~2MB cap) + its absolute path so the agent editor
   * can store `avatar` + `avatarPath` via agentSave. Avatars are edited ONLY
   * through the character card (no other entry points).
   */
  agentAvatarPick: (): Promise<{ ok: boolean; canceled?: boolean; dataUrl?: string; path?: string; name?: string; message?: string }> =>
    ipcRenderer.invoke('agent:pick-avatar'),

  // --- Phase 2: settings window ---
  /** Open (or focus) the real settings window (the main window's gear button). */
  settingsOpen: (): Promise<boolean> => ipcRenderer.invoke('settings:open'),
  /** Hide the settings window (the ✕ button). */
  settingsClose: (): Promise<boolean> => ipcRenderer.invoke('settings:close'),
  /**
   * Item 11/19: the full tool list (name + description + gated flag) for the
   * per-agent allowed-tools checklist and auto-approved tree in the character
   * card. `gated` = the tool normally prompts for approval.
   */
  toolsList: (): Promise<Array<{ name: string; description: string; gated: boolean }>> =>
    ipcRenderer.invoke('tools:list'),
  /** Item 11: the default subagent toolset (what an agent with no explicit allowedTools gets). */
  toolsDefaults: (): Promise<string[]> => ipcRenderer.invoke('tools:defaults'),
  /** The LLM provider presets (for the LLM provider dropdown). */
  providersList: (): Promise<{ id: string; displayName: string; defaultBaseUrl: string }[]> =>
    ipcRenderer.invoke('providers:list'),

  /**
   * List models served by the configured OpenAI-compatible endpoint. An
   * optional partial-config override lets the settings UI probe UNSAVED form
   * values (provider/baseUrl/apiKey) without persisting them first.
   */
  llmModels: (override?: Record<string, unknown>): Promise<{ ok: boolean; models?: { id: string; contextLength?: number }[]; error?: string }> =>
    ipcRenderer.invoke('llm:models', override),
  /** Focus the main window and open its setup view (settings → Setup). */
  setupReopen: (): Promise<boolean> => ipcRenderer.invoke('setup:reopen'),

  // --- Phase 0: native menu → renderer (panel show/hide + reset layout) ---
  // The Window/View menu sends these. Phase 3 implements Panels.hide/show;
  // for now the renderer logs the toggle and handles reset-layout.
  /** Window/View menu toggled a panel by id (Phase 3 implements hide/show). */
  onPanelToggle: (cb: (panelId: string) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, p: { panelId: string }) => cb(p.panelId);
    ipcRenderer.on('panel:toggle', listener);
    return () => ipcRenderer.removeListener('panel:toggle', listener);
  },
  /** View → Reset Layout (delegates to the docking manager's resetLayout). */
  onPanelResetLayout: (cb: () => void) => {
    const listener = () => cb();
    ipcRenderer.on('panel:reset-layout', listener);
    return () => ipcRenderer.removeListener('panel:reset-layout', listener);
  },
  /**
   * Phase 3: the renderer reports the current visibility of every
   * panel so the main process can keep the Window/View menu checkmarks in
   * sync. `map` is { [panelId]: boolean } (true = visible).
   */
  reportPanelVisibility: (map: Record<string, boolean>) => {
    ipcRenderer.send('panel:visibility', map);
  },
});
