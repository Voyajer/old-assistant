import { app, BrowserWindow, Notification, dialog, ipcMain, shell } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AppConfig, deepMerge, loadConfig, saveConfig, resetConfigToDefaults } from './config';
import { PermissionGate, toolPermissionRequest } from './permissions';
import { ensureStorageDirs, Storage } from './storage';
import { buildAppMenu, setPanelVisibility, DEFAULT_PANEL_IDS } from './menu';
import { openSettingsWindow, setMainWindow, setSettingsQuitting } from './settings-window';
import { LLMClient } from './llm';
// Shared context-budget ledger: process-lifetime singleton (plan §3.1).
import { contextLedger } from './context-ledger';
// Wire the singleton into the Agent loop (the Agent keeps a private default
// ledger so it stays loadable without Electron; production uses THIS one).
import { setSharedLedger } from './agent';
setSharedLedger(contextLedger);
import { ToolRegistry } from './registry';
import { Agent } from './agent';
import { timeTool } from './tools/time';
import { terminalTool } from './tools/terminal';
import { createScreenshotTool } from './tools/screenshot';
import { mouseTool } from './tools/mouse';
import { resolveCellTool } from './tools/resolve-cell';
import { zoomRegionTool } from './tools/zoom-region';
import { AimState } from './aim/state';
import { createListContextTools, unloadAttachmentTool, reloadAttachmentTool } from './tools/context';
import { PtyManagerImpl } from './pty';
import { DisplayBackendImpl } from './display';
import { EmergencyStop } from './emergency';
import { getSystemContext, initSystemInfo } from './systeminfo';
import { McpClientManager } from './mcp-client';
import { McpHost } from './mcp-host';
import { GLOBAL_MEMORY_SCOPE, MemoryGraphManager } from './memory-manager';
import {
  CharacterCard,
  copyCharacterAssets,
  getPersonaSummary,
  loadCharacterCard,
  renderPersonalityBlock,
  resolveCardPathWithDefault,
  saveCharacterCard,
} from './personality';
import { runSetupChecks } from './setup';
import { probeContextWindow, getProviderInfo, PROVIDERS, listModels } from './providers';
import {
  AgentDefinition,
  ApprovalDecision,
  ApprovalOutcome,
  AttachmentInfo,
  CharacterRecord,
  CharacterSummary,
  GateDecisionResult,
  PermissionRequest,
  AttachmentRef,
  ChatAttachmentRef,
  ChatMeta,
  ChatMessage,
  PersonaSummary,
  PtySessionInfo,
  SamplingPreset,
  SetupReport,
  StopFlag,
  ToolCall,
  ToolInfo,
  UIEvent,
  RawUIEvent,
} from '../shared/types';
import {
  findPendingAttachmentByPath,
  listContextItems,
  purgeChatContext,
  pickAndProcessFiles,
  processFileWithId,
  processPastedContent,
  removeAttachment,
} from './attachments';
import { getSpeechStatus, listAvailableVoices, synthesizeSpeech, transcribeAudio } from './speech';
import { ChatStore, rehydrateAttachmentPreviews } from './chat-store';
import { createChatTools, messageText } from './tools/chats';
import { TaskStore } from './tasks';
import { createTaskTools } from './tools/tasks';
import { AgentStore, MAIN_AGENT_NAME, SUBAGENT_DEFAULT_TOOLS } from './agents';
import { createAgentTools } from './tools/agent-tools';
import { createCharacterTools } from './tools/character-tools';
import { MultiAgentManager } from './multi-agent';
import { SkillStore } from './skills';
import { createSkillTools } from './tools/skills';
import { createSetupTool } from './tools/setup';
import { runSetupScript, SetupTarget, SetupMode } from './setup-runner';
import { TimerStore, TimerEntry } from './timers';
import { createFileReadTools } from './tools/file-read';
import { createTimerTools } from './tools/timers';
import { createScreenshotRegionTools } from './tools/screenshot-region';
import { createSummarizeChatTools } from './tools/summarize-chat';
import { createSelfDocsTools } from './self-docs';
import { SubagentPermissionManager, createSubagentPermTools } from './subagent-perm';
import { ChatRuntime, ChatRuntimeRegistry, ChatAgentContext } from './chat-runtime';
import { CharacterStore, PresetStore, isValidCharacterName } from './characters';
import { runAgentPoolMigration } from './migrate';
import { initLaunchShellDetection, signalLaunchShell } from './launch-shell';
// Terminal approval rework (spec §1–§6): the terminal-tool approval policy.
import { CommandRuleStore } from './command-rules';
import { PendingApprovalStore } from './pending-approvals';
import { TerminalApprovalService } from './terminal-approval';

let win: BrowserWindow | null = null;

// --- Stop flag (M4 will wire the global hotkey to this) ---
class StopFlagImpl implements StopFlag {
  private flag = false;
  isSet() {
    return this.flag;
  }
  set() {
    this.flag = true;
  }
  clear() {
    this.flag = false;
  }
}
const stop: StopFlag = new StopFlagImpl();

/**
 * Non-terminal approval adapters (chat-access, skill-write, setup, character,
 * new-chat) map the gate's full ApprovalDecision onto their narrower contract:
 * 'never' degrades to a plain 'deny' (the gate never returns 'never' for these
 * kinds — only the terminal flow can).
 */
function gateDecision(d: ApprovalDecision): GateDecisionResult {
  return d === 'never' ? 'deny' : d;
}

// --- Terminal approval rework (spec §1–§6): the policy services ---
// The whole terminal-tool approval flow lives in these three collaborators,
// owned by the PermissionGate's hooks (preEvaluate / consumeGrant / onExpire)
// and the terminal-aware requestApproval wrappers below:
//  - commandRules: the persisted whole-token ALWAYS/NEVER rules (command-rules.json)
//  - pendingApprovals: the deferred-request store (pending-approvals.json)
//  - terminalApproval: the service implementing §3/§4/§5/§6 on top of both
const commandRules = new CommandRuleStore();
const pendingApprovals = new PendingApprovalStore();
const terminalApproval = new TerminalApprovalService({
  rules: commandRules,
  pending: pendingApprovals,
  emit: (e) => emit(e),
  getConfig: () => loadConfig().agent,
  getRuntime: (chatId) => {
    const rt = chatRuntimes.get(chatId);
    return rt
      ? {
          busy: rt.busy,
          deliverInbox: (from, text) => rt.deliverInbox(from, text),
          runTask: (text) => rt.runTask(text),
        }
      : undefined;
  },
  notify: (title, body) => {
    try {
      if (Notification.isSupported()) {
        new Notification({ title, body }).show();
      }
    } catch {
      /* best-effort desktop notification */
    }
  },
  // The cwd a terminal call would run in (the PTY session's start cwd —
  // part of the one-time-grant match key, spec §6).
  resolveCwd: (args) => {
    const sid = typeof args?.session === 'string' && args.session.trim() ? args.session.trim() : 'main';
    return pty.list().find((s) => s.id === sid)?.cwd;
  },
});

// --- Approval gate: the generic PermissionGate (Phase 0) ---
// Suspend the loop until the renderer replies. The gate is shared by the agent
// loop and the MCP host; it emits the approval-request / approval-resolved
// UIEvents and persists an allowlist (permissions.json) for 'always' answers.
const gate = new PermissionGate({
  // B4: the chatId is stamped HERE from the request — every chat-scoped
  // requester stamps req.chatId before calling gate.request(). The fallback in
  // emit() would otherwise route a BACKGROUND chat's banner to the active tab.
  onRequest: (req) => emit({ type: 'approval-request', chatId: req.chatId, request: req }),
  onResolved: (id, decision, req) =>
    emit({ type: 'approval-resolved', chatId: req?.chatId, id, decision: decision.decision, request: req }),
  // Terminal approval rework (spec §3/§6): the rule engine / pending queue /
  // grant table resolve terminal requests WITHOUT a prompt where possible,
  // consume one-time grants on the agent's re-issued call, and DEFER (never
  // auto-deny) on countdown expiry. Non-terminal requests return undefined
  // everywhere and keep the legacy gate behavior (plus the defer-on-expiry).
  preEvaluate: (req) => terminalApproval.preEvaluate(req),
  consumeGrant: (req) => terminalApproval.consumeGrant(req),
  onExpire: (req) => terminalApproval.onExpire(req),
  // Item 19: per-agent auto-approved tools (the character-card tree). Covers
  // the SELF-gated kinds (chat-access, skill-write, setup, new-chat) that the
  // Agent loop's isAutoApproved does not see. `req.agentId` is the requesting
  // agent's pool name ('main' → the 'Assistant' pool agent). Read at call
  // time, long after agentStore is initialized.
  isToolAutoApproved: (req) => {
    const toolName = req.toolName ?? req.call?.function.name;
    if (!toolName) return false;
    // ST-style rework: for the main agent, use the requesting chat's CURRENT
    // main character's auto-approved tools (per-character permissions are kept).
    if (req.agentId === 'main' && req.chatId) {
      const chat = chatRuntimes.get(req.chatId)?.chat ?? chatStore.loadChat(req.chatId);
      if (chat?.characterId && characterStore.has(chat.characterId)) {
        return !!characterStore.get(chat.characterId)?.assistant.autoApprovedTools?.includes(toolName);
      }
    }
    // ST rework (C.1): a GROUP participant stamps its own name as agentId when
    // calling a self-gated character_* tool — match it against that character's
    // OWN card (per-character permissions for non-main participants).
    if (req.agentId !== 'main' && characterStore.has(req.agentId)) {
      return !!characterStore.get(req.agentId)?.assistant.autoApprovedTools?.includes(toolName);
    }
    const def = agentStore.get(req.agentId === 'main' ? MAIN_AGENT_NAME : req.agentId);
    return !!def?.autoApprovedTools?.includes(toolName);
  },
});

function emit(e: RawUIEvent): void {
  // D1: stamp the chatId on chat-scoped events that don't already carry one.
  // The per-chat ChatRuntime stamps its own chatId explicitly (P1.2c); this
  // fallback covers the global emitters (approval gate, timers, chat rotation)
  // which target the active chat.
  const chatId = 'chatId' in e && e.chatId ? e.chatId : currentChat?.id ?? '';
  win?.webContents.send('ui-event', { ...e, chatId } as UIEvent);
}

// --- Crash guard -------------------------------------------------------------
// Node 15+ exits the process on an unhandled promise rejection by default, and
// an uncaught exception always crashes. Register loggers so a failure is (a)
// written to the console and (b) surfaced in the UI as an error 'log' event,
// instead of a silent crash. Logging (not rethrowing) keeps the app alive so
// the user can see what went wrong and recover.
process.on('unhandledRejection', (reason: unknown) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  console.error('[crash-guard] Unhandled promise rejection:', err.stack ?? err.message);
  try {
    emit({ type: 'log', level: 'error', message: `Unhandled promise rejection: ${err.message}` });
  } catch {
    /* emit may be unavailable before the window exists */
  }
});
process.on('uncaughtException', (err: Error) => {
  console.error('[crash-guard] Uncaught exception:', err.stack ?? err.message);
  try {
    emit({ type: 'log', level: 'error', message: `Uncaught exception: ${err.message}` });
  } catch {
    /* emit may be unavailable before the window exists */
  }
});

// --- M6: MCP client (memory + external servers) ---
// Module-level so buildSystemPrompt() can recall memories and createAgent()
// can register the wrapped tools. Servers connect in the background at
// startup; a failing server is logged and skipped (it never crashes the app).
const registry = new ToolRegistry();
const mcp = new McpClientManager(loadConfig().mcp, emit);

// --- M2: PTY manager (terminal sessions) ---
// Streams every session's output to the renderer and auto-opens a tab when a
// session is created (e.g. by the LLM's terminal tool).
const pty = new PtyManagerImpl({
  onSessionCreated: (info) => sendPty('pty:session-created', info),
  onSessionData: (id, data) => sendPty('pty:data', { id, data }),
  onSessionExited: (id) => sendPty('pty:session-exited', { id }),
});

// --- M3: display backend (grim/portal screenshots, ydotool input) ---
const display = new DisplayBackendImpl();

// --- M7: MCP host (expose the assistant's tools to other apps) ---
// Module-level so it can be started at app-ready (after the registry is
// populated and the MCP client has connected, so memory tools are present)
// and shut down on quit. Host-side calls to gated tools (terminal, mouse)
// reuse the SAME PermissionGate as the agent loop (gate above).
const mcpHost = new McpHost({
  registry,
  config: loadConfig().mcpHost,
  emit,
  // D9 (item 27): the wait is resolved inside the gate from the tool's
  // optional approval_wait_seconds arg + config.agent.approvalWaitSeconds.
  // Terminal approval rework: terminal host-side calls get terminalInfo
  // stamped + no rememberKey (same treatment as the agent-loop wrapper).
  requestApproval: (call: ToolCall) => {
    const req = toolPermissionRequest(call);
    if (call.function.name === 'terminal') {
      delete req.rememberKey;
      let args: Record<string, unknown> = {};
      try {
        args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
      } catch {
        args = {};
      }
      req.terminalInfo = terminalApproval.buildTerminalInfo(args);
    }
    return gate.request(req).then((d) => d.decision);
  },
  stop,
  pty,
  display,
  memory: mcp.getMemoryClient(),
});

// --- M4: emergency stop (global hotkey + Stop button share this path) ---
// Resolves every pending approval as 'deny' so a loop suspended on the
// approval gate cannot resume after the stop. Returns the count resolved.
// D8 (item 38): also resolves every pending SUBAGENT permission escalation
// (the subagentPerm manager is declared below — the reference is captured in
// this closure and only read at call time, long after initialization).
// Terminal approval rework (spec §6): ALSO resolves every QUEUED (deferred)
// request in pending-approvals.json as denied, and wakes those chats with the
// denial notice (the service emits approval-pending-resolved for each).
function denyPendingApprovals(): number {
  return gate.denyAll() + subagentPerm.denyAll() + terminalApproval.denyAll();
}

const emergencyStop = new EmergencyStop({
  // Phase 1 (D1): the global stop flag is gone — each ChatRuntime owns its own
  // stop flag, set by stopAll() below. This hook is a no-op.
  setStopFlag: () => {},
  // D10: the global hotkey stops EVERY chat's main agent (and, via the
  // per-chat Stop button, a single chat's agents incl. its subagents).
  interrupt: () => chatRuntimes.stopAll(),
  cancelDisplay: () => display.cancel(),
  denyPendingApprovals,
  isTaskRunning: () => chatRuntimes.all().some((rt) => rt.busy),
  // Each per-chat agent emits its own task-done('stopped') with the correct
  // chatId, so the global report is a no-op (avoids a duplicate/empty-chatId
  // event).
  reportTaskStopped: () => {},
  emit,
});

function sendPty(channel: string, payload: unknown): void {
  win?.webContents.send(channel, payload);
}

// --- M9: Wayland setup/onboarding ------------------------------------------
// First-run marker: when absent, the renderer opens the Setup view on launch.
// Written once the user closes it, so it never nags again.
function setupMarkerPath(): string {
  const dir =
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(dir, 'assistant', '.setup-done');
}

function isFirstRun(): boolean {
  try {
    return !fs.existsSync(setupMarkerPath());
  } catch {
    return false;
  }
}

function markSetupDone(): void {
  try {
    const p = setupMarkerPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `setup done at ${new Date().toISOString()}\n`);
  } catch (e) {
    console.warn('[setup] could not write the first-run marker:', (e as Error).message);
  }
}

/**
 * M9: open a new terminal tab and run a fix command in it (so the user can
 * apply a fix without leaving the app). The command is written to the PTY
 * after a short delay so the shell has started; a sudo command will prompt
 * for the password in the terminal (expected). Returns the new session id.
 */
function openTerminalWithCommand(command: string): string {
  const id = `setup-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  if (!pty.has(id)) pty.createSession(id);
  // Give the shell a moment to start before writing the command.
  setTimeout(() => {
    if (pty.has(id)) pty.write(id, `${command}\n`);
  }, 400);
  return id;
}

/**
 * Build the system prompt. Phase 1 (D1/D2): `chat` scopes the compact task
 * block to THAT chat's projectId (per-chat task lists) — the main agent of a
 * chat passes its own ChatMeta, so two concurrent chats never see each other's
 * checklists. When omitted (legacy/global callers), the active chat is used.
 */
async function buildSystemPrompt(userMessage: string, chat?: ChatMeta | null): Promise<string> {
  // Order (M8): base instructions → persona → memory policy → RELEVANT
  // MEMORIES → SYSTEM CONTEXT. The persona comes before the memories so the
  // voice is established first; the base instructions always come first (they
  // carry the safety/tool guidance and are never replaced by a card).
  const base = [
    'You are a helpful desktop assistant that can control the user\'s computer.',
    'You have access to tools. Use them when they help accomplish the user\'s task.',
    'Explain what you are doing briefly before and after using tools.',
    // Phase 6: the agent may rotate to a fresh chat when the current
    // context is no longer relevant (gated; the old chat is saved).
    'If the conversation has moved on and the current context is no longer relevant to what the user is asking, you may call start_new_chat(reason) to begin a fresh chat (this requires the user\'s permission). The old chat is saved. After a successful rotation, stop — the new chat begins with the user\'s next message.',
    // Item 10: the user can reference attachments with @name in their message.
    'The user can reference an attached file by typing @<file name> in their message. When they do, the file\'s content is (re)loaded into your context for that turn — an "Attachments in this message" note lists each attachment\'s name and path. Use the referenced file\'s content to answer; if a referenced file is not in context, call reload_attachment with its id.',
    // Precision aiming: the grid/zoom/cell workflow (design §7).
    'AIMING (click accuracy): Every screenshot you take has a grid around its edges: column letters A..Z, AA.. across the top; row numbers 1..N down the left. Each cell covers about 50-100 screen pixels. Workflow for any click: 1. Call screenshot to see the screen with its grid. 2. Identify the target\'s rough cell (e.g. "B3"). If unsure, zoom in first instead of guessing. 3. Call zoom_region(region:"B3") to get a magnified view with its own grid (each new grid maps back to the screen automatically). Repeat up to 4 levels until the target is clearly inside one small cell. 4. Aim: call mouse(action:"click", cell:"<cell>", at:"current") — or resolve_cell(ref:"<cell>") first if you want to see/verify the exact pixel rectangle before clicking. You may also pass raw x/y from resolve_cell\'s output. 5. Always take another screenshot after a click to verify the result; if it missed, zoom into the same area and retry with a finer cell. Rules: never invent coordinates — every x/y you use must come from resolve_cell or a prior tool result. Cells at the grid edge are partial; prefer cells fully inside the image. If a region is too small to zoom (error), click the cell center instead. Use at:"base" to refer back to the full-screen grid at any time.',
  ].join('\n');
  // Phase 2: autonomous mode. When enabled, the agent may proceed
  // with successive steps without waiting for the user after each one (the
  // routine tools in agent.autonomousToolKinds are auto-approved by the
  // agent loop; dangerous tools still prompt). The config is read fresh so a
  // settings-window toggle applies to the next task without a restart.
  const autonomy = loadConfig().agent.autonomousMode
    ? 'You are in autonomous mode: work through multi-step tasks without stopping to ask the user after each step. Only stop to ask when you need a decision that changes direction or when a dangerous action requires approval.'
    : '';
  // ST-style rework: the persona is PER-CHAT — rendered LIVE from the card of
  // the chat's CURRENT main character (chat.characterId) in the character
  // store, so a mid-chat switch applies to the very next message. Falls back
  // to the legacy global card block when no characters exist yet
  // (pre-migration) or the character is unknown.
  const persona = mainPersonaFor(chat);
  // M6: memory policy — the LLM can save durable facts and recall prior context.
  const memoryPolicy =
    'You have long-term memory tools (prefixed `memory__`). Use them to save durable facts about the user\'s preferences, system layout, and workflows when you learn them. Use them to recall before acting when the task relates to prior context.';

  // M6: recall relevant memories from the MCP memory server (async). If the
  // server is down or nothing matches, this is '' and the section is omitted —
  // it never blocks or crashes the task.
  const memories = await mcp.recall(userMessage);
  const memoriesBlock = memories
    ? `RELEVANT MEMORIES\n${memories}\n(These are memories recalled from long-term storage that may be relevant to the current task. Use them as context; verify with tools if a fact may be stale.)`
    : '';

  // M5: the cached system context block (collected once at startup; empty
  // until collection finishes, so an early task just gets the base prompt).
  const context = getSystemContext();
  const contextBlock = context
    ? `${context}\n(The SYSTEM CONTEXT block above is factual information about this machine, collected at startup. Trust it over your assumptions; re-verify with tools only if a task depends on a value that may have changed.)`
    : '';

  // Phase 5: the list of this agent's saved chats (titles + ids),
  // so the model knows what it can recall. list_chats refreshes it; read_chat
  // (gated) reads a chat's content. Omitted when there are no saved chats.
  const savedChats = chatStore.listChats('main');
  const chatsBlock =
    savedChats.length > 0
      ? `AVAILABLE CHATS (this agent):\n${savedChats
          .map((c) => `- ${c.id}: "${c.title}"`)
          .join('\n')}\nYou can call list_chats to refresh this list, and read_chat(id) to read another chat's content (this requires the user's permission).`
      : '';

  // Phase 6: the list of available skills (name + description), so
  // the model knows what it can load. Omitted when skills are disabled in the
  // config or no skills exist yet. The config is read fresh so a settings
  // toggle applies to the next task without a restart.
  const skillsBlock =
    loadConfig().skills.enabled
      ? (() => {
          const skills = skillStore.listSkills();
          if (skills.length === 0) return '';
          return `AVAILABLE SKILLS:\n${skills
            .map((s) => `- ${s.name}: ${s.description || '(no description)'}`)
            .join('\n')}\nYou can load_skill(name) to read a skill's full instructions before following it, and create_skill/modify_skill/delete_skill to author or update skills (these require the user's permission).`;
        })()
      : '';

  // Multi-agent (task system): the compact shared-task-list block. Injected
  // near the top of context whenever the current chat's task list is
  // non-empty — in particular right after a start_new_chat rotation, so the
  // assistant keeps working the same checklist in the fresh chat. Kept short
  // (a header + summary line + capped checklist).
  // D2: scope the checklist to THIS chat's projectId (per-chat task lists).
  const scopedChat = chat ?? currentChat;
  const tasksBlock = scopedChat ? taskStore.compact(scopedChat.projectId) : '';

  return [base, tasksBlock, autonomy, persona, memoryPolicy, memoriesBlock, chatsBlock, skillsBlock, contextBlock].filter(Boolean).join('\n\n');
}

// --- M8: character card V2 personality (loaded ONCE at startup) ---
// Cached at module level so buildSystemPrompt() can append the persona block
// without re-reading the file on every task. Null until initPersonality()
// runs (or when no card is configured / the file is missing/invalid — the
// app then runs with the default neutral personality).
let characterCard: CharacterCard | null = null;
let personaBlock = '';

/**
 * Load a card from `resolved`, copy its referenced assets into the card's
 * safe storage dir, and render the persona block. Returns the loaded
 * card (or null). The card's asset/avatar references are rewritten to the
 * durable copied paths.
 */
function loadCardWithAssets(resolved: string): CharacterCard | null {
  const card = loadCharacterCard(resolved);
  if (!card) return null;
  // copy referenced assets (avatar, etc.) into the card's safe
  // storage dir so they survive the source being deleted.
  const cardName = path.basename(resolved, path.extname(resolved));
  const copied = copyCharacterAssets(cardName, card);
  if (copied.length > 0) {
    console.log(`[personality] copied ${copied.length} asset(s) for card "${cardName}" into safe storage`);
  }
  personaBlock = renderPersonalityBlock(card);
  return card;
}

function initPersonality(): void {
  const config = loadConfig();
  const cardPath = config.characterCardPath;
  // fall back to the seeded default card when none is configured (or
  // the configured path is missing).
  const resolved = resolveCardPathWithDefault(
    cardPath ? (path.isAbsolute(cardPath) ? cardPath : path.join(process.cwd(), cardPath)) : null
  );
  if (!resolved) {
    console.log('[personality] no character card available — running with the default neutral personality');
    return;
  }
  characterCard = loadCardWithAssets(resolved);
  if (!characterCard) {
    console.warn(`[personality] no usable character card at ${resolved} — running with the default neutral personality`);
    return;
  }
  console.log('--- M8 character card (injected into the system prompt) ---');
  console.log(personaBlock || '(card loaded but produced no persona block)');
  console.log(`--- end character card (${personaBlock.length} chars) ---`);
}

/**
 * Resolve the character-card path to use: the configured path when it exists,
 * otherwise the seeded default card. Returns null when no usable
 * card exists.
 */
function resolveCardPath(): string | null {
  const cardPath = loadConfig().characterCardPath;
  const configured = cardPath
    ? path.isAbsolute(cardPath) ? cardPath : path.join(process.cwd(), cardPath)
    : null;
  return resolveCardPathWithDefault(configured);
}

/**
 * Re-read the character card from disk and re-render the persona block. This
 * is what makes a saved card apply LIVE: buildSystemPrompt() reads the
 * module-level `personaBlock` on every task, so updating it here means the
 * next message uses the new system prompt with no restart. Returns the
 * (possibly null) freshly-loaded card.
 */
function reloadPersonality(): CharacterCard | null {
  const resolved = resolveCardPath();
  if (!resolved) {
    characterCard = null;
    personaBlock = '';
    return null;
  }
  characterCard = loadCardWithAssets(resolved);
  if (!characterCard) personaBlock = '';
  return characterCard;
}

// --- Phase 1 (D1/D2): per-chat agent factory -------------------------
// One Agent + one ToolRegistry per chat. The old single global agent is gone:
// every ChatRuntime builds its own via createChatAgent(). Tools that used to
// close over the global `currentChat` now take a ToolBind — a bag of per-chat
// accessors (chatId, projectId, attachments, rotation, history) — so each
// chat's tools resolve THAT chat, not whichever was active. Stateless tools
// (time/terminal/mouse/context) are shared singletons registered into every
// registry; MCP tools are copied in by the ChatRuntime from the master
// registry as servers connect.

/** Per-chat bindings for the factory-built tools (replaces global currentChat). */
interface ToolBind {
  /** The chat's id (D2: its task list is scoped to it). */
  chatId: string;
  /** The chat's projectId (live — a rotation re-points it via ctx.chat). */
  projectId: () => string;
  /**
   * Item 22 (D2): the runtime's per-chat TaskStore (shared with subagents
   * spawned from this chat; re-pointed on a start_new_chat rotation).
   */
  getTaskStore: () => TaskStore;
  /** Add an attachment ref to this chat (dedup by id/path/name+size). */
  addAttachment: (ref: ChatAttachmentRef) => ChatAttachmentRef | null;
  /** Find an attachment in this chat. */
  findAttachment: (opts: { path?: string; name?: string; size?: number }) => ChatAttachmentRef | null;
  /** Rotate this chat to a fresh one (start_new_chat); returns the new id. */
  rotateChat: (reason: string) => string;
  /** Append to this chat's agent history (HANDOFF/REPORT blocks). */
  appendToMainHistory: (msg: ChatMessage) => void;
  /** This chat's live message history (summarize_chat default scope). */
  getCurrentMessages: () => ChatMessage[];
}

/**
 * Register the per-chat tools into `reg`: the shared stateless singletons +
 * the factory tools bound to THIS chat. MCP tools are NOT registered here —
 * they live in the master registry and are copied in by the ChatRuntime as
 * servers connect (see syncMcpTools).
 */
function buildToolRegistry(reg: ToolRegistry, bind: ToolBind, llm: LLMClient): void {
  reg.register(timeTool); // M1 demo tool (stateless — shared across chats)
  reg.register(terminalTool); // M2: persistent PTY terminal (approval-gated; uses ctx.pty)
  // M3: desktop screenshot (read-only). Item 11: factory — the capture is
  // recorded in THIS chat's attachments (name + path + size).
  const screenshotTools = createScreenshotTool({ addAttachment: bind.addAttachment });
  reg.register(screenshotTools.screenshotTool);
  reg.register(mouseTool); // M3: real mouse/keyboard (approval-gated; uses ctx.display)
  // Precision aiming: grid-aware tools. resolve_cell is pure math over the
  // per-chat AimState (ctx.aim); zoom_region captures + crops in-process and
  // pushes a frame onto the same stack. Both approval 'none' (read-only).
  reg.register(resolveCellTool);
  reg.register(zoomRegionTool);
  // model-controlled context management (not approval-gated — they only affect
  // the model's own context via ctx.contextTools; each posts a chat notice).
  // Item 21: list_context is per-chat — bound to THIS chat's id (dynamic, so a
  // start_new_chat rotation re-scopes it automatically).
  reg.register(createListContextTools({ getChatId: () => bind.chatId }).listContextTool);
  reg.register(unloadAttachmentTool);
  reg.register(reloadAttachmentTool);
  // Phase 5: chat-access tools. list_chats is ungated (titles only);
  // read_chat is SELF-gated in execute() with kind 'chat-access' (see
  // tools/chats.ts) — it routes through the same PermissionGate, so 'always'
  // is remembered per chat id in permissions.json. start_new_chat rotates
  // THIS chat (bind.rotateChat).
  const chatTools = createChatTools({
    store: chatStore,
    agentId: 'main',
    // D9 (item 27): wait resolved inside the gate (approval_wait_seconds + global default).
    // B4: stamp THIS chat's id so the approval UI routes to the owning ChatView.
    // Terminal approval rework: non-terminal kinds degrade 'never' → 'deny'
    // (the gate never returns 'never' for these kinds — see GateDecisionResult).
    requestChatAccess: (req) => gate.request({ ...req, chatId: bind.chatId }).then((d) => gateDecision(d.decision)),
    requestNewChat: (req) => gate.request({ ...req, chatId: bind.chatId }).then((d) => gateDecision(d.decision)),
    rotateChat: (reason) => bind.rotateChat(reason),
  });
  reg.register(chatTools.listChatsTool);
  reg.register(chatTools.readChatTool);
  reg.register(chatTools.startNewChatTool);
  // Multi-agent (task system): the 9 task_* tools (all approval 'none'). They
  // operate on THIS chat's per-chat TaskStore (D2: per-chat task lists — a
  // start_new_chat rotation re-points it at a clean list; subagents spawned
  // from this chat resolve the SAME store through their parent runtime).
  // Every mutation emits `task-updated` so the renderer's Tasks panel +
  // in-chat checklist stay live.
  const taskTools = createTaskTools({
    getTaskStore: bind.getTaskStore,
    getProjectId: bind.projectId,
    getChatId: () => bind.chatId,
    emit,
  });
  reg.register(taskTools.taskAddTool);
  reg.register(taskTools.taskDoneTool);
  reg.register(taskTools.taskUndoneTool);
  reg.register(taskTools.taskEditTool);
  reg.register(taskTools.taskMoveTool);
  reg.register(taskTools.taskDelTool);
  reg.register(taskTools.taskListTool);
  reg.register(taskTools.taskSummaryTool);
  reg.register(taskTools.taskClearTool); // item 31
  // Multi-agent (agent pool): the 3 agent_* tools. agent_spawn is SELF-gated
  // in execute() with kind 'new-chat'; agent_end / agent_status are ungated.
  // They operate on THIS chat (bind.chatId) and its projectId. The HANDOFF/
  // REPORT blocks are injected into this chat's live history so the next turn
  // sees them.
  const agentTools = createAgentTools({
    agents: agentStore,
    chats: chatStore,
    tasks: taskStore,
    mainAgentName: MAIN_AGENT_NAME,
    getMainChatId: () => bind.chatId,
    getProjectId: bind.projectId,
    // D9 (item 27): wait resolved inside the gate (approval_wait_seconds + global default).
    // B4: stamp THIS chat's id so the approval UI routes to the owning ChatView.
    requestNewChat: (req) => gate.request({ ...req, chatId: bind.chatId }).then((d) => gateDecision(d.decision)),
    // Item 3 (D11): agent_create is gated per-creation — no 'always' option.
    // The request carries no rememberKey, so an 'always' answer would have
    // nothing to persist; map it to a plain allow just in case.
    requestAgentCreate: (req) =>
      gate.request({ ...req, chatId: bind.chatId }).then((d) =>
        d.decision === 'always' || d.decision === 'never' ? 'allow' : d.decision
      ),
    appendToMainHistory: (msg) => bind.appendToMainHistory(msg),
    emit,
    getMaxActiveSpawnedChats: () => loadConfig().multiAgent.maxActiveSpawnedChats,
    // Phase 3: the turn-protocol manager (starts the subagent's first turn on
    // spawn; hands the floor to the main agent on end).
    manager: multiAgent,
    // Item 19: new agents seed autoApprovedTools from the Settings>agent
    // defaults (autonomous mode + its tool list). Read fresh so a settings
    // change applies to the next creation without a restart.
    getDefaultAutoApproved: () => {
      const a = loadConfig().agent;
      return a.autonomousMode ? [...(a.autonomousToolKinds ?? [])] : [];
    },
    // ST rework (C.2): agent_list lists stored characters (+ in_chat flag) and
    // agent_create writes CharacterRecords via the unified store; presets come
    // from PresetStore (presets.json).
    characters: characterStore,
    getPresets: () => presetStore.load(),
  });
  reg.register(agentTools.agentSpawnTool);
  reg.register(agentTools.agentEndTool);
  reg.register(agentTools.agentStatusTool);
  // Item 2: agent_list (read-only pool listing) + item 3: agent_create
  // (D11-gated; creates a new agent in the pool, each creation user-approved).
  reg.register(agentTools.agentListTool);
  reg.register(agentTools.agentCreateTool);
  // ST rework (C.1): the 3 character_* tools — in-chat group management (add /
  // remove a character to THIS chat, switch the main). All SELF-gated in
  // execute() (kinds 'join-chat' / 'leave-chat' / 'set-main'), routed through
  // the same PermissionGate. In group chats the manager rebinds these per
  // participant with the GROUP chat's id (the copies below are throwaway-
  // bound, like every other factory tool here).
  const characterTools = createCharacterTools({
    characters: characterStore,
    chats: chatStore,
    getChatId: () => bind.chatId,
    // D9/B4: wait resolved inside the gate; stamp THIS chat's id so the
    // approval banner routes to the owning ChatView.
    requestPermission: (req) => gate.request({ ...req, chatId: bind.chatId }).then((d) => gateDecision(d.decision)),
    emit,
    manager: multiAgent,
    setMain: setChatCharacter,
  });
  reg.register(characterTools.characterAddTool);
  reg.register(characterTools.characterRemoveTool);
  reg.register(characterTools.characterSetMainTool);
  // Item 37: self_docs — injects documentation about this program into the
  // agent's context (approval 'none'; read-only text).
  reg.register(createSelfDocsTools().selfDocsTool);
  // D8 (item 38): subagent permission escalation decision tools. These go in
  // EVERY main-agent registry (per-chat) but NOT in any subagent's filtered
  // registry (SUBAGENT_DEFAULT_TOOLS excludes them), so only the main agent
  // can grant/deny a subagent's gated-tool request.
  const subagentPermTools = createSubagentPermTools(subagentPerm);
  reg.register(subagentPermTools.subagentPermGrantTool);
  reg.register(subagentPermTools.subagentPermDenyTool);
  // Phase 6: skill tools. list_skills / load_skill are ungated (read-only);
  // create/modify/delete are SELF-gated with kind 'skill-write'. The config is
  // read fresh so a settings toggle applies to the next agent creation without
  // a restart.
  if (loadConfig().skills.enabled) {
    const skillTools = createSkillTools({
      store: skillStore,
      agentId: 'main',
      // D9 (item 27): wait resolved inside the gate. B4: stamp this chat's id.
      requestSkillWrite: (req) => gate.request({ ...req, chatId: bind.chatId }).then((d) => gateDecision(d.decision)),
    });
    reg.register(skillTools.listSkillsTool);
    reg.register(skillTools.loadSkillTool);
    reg.register(skillTools.createSkillTool);
    reg.register(skillTools.modifySkillTool);
    reg.register(skillTools.deleteSkillTool);
  }
  // Phase 8: the setup tool. SELF-gated with kind 'setup'; 'verify' is
  // read-only and skips the gate.
  reg.register(
    createSetupTool({
      agentId: 'main',
      // D9 (item 27): wait resolved inside the gate. B4: stamp this chat's id.
      requestSetup: (req) => gate.request({ ...req, chatId: bind.chatId }).then((d) => gateDecision(d.decision)),
    })
  );
  // file_read: load a supported file into THIS chat (reuses the attachment
  // pipeline). approval 'none' (read-only). Item 11 (dedup): a re-read of an
  // already-attached file reuses the existing record.
  const fileReadTools = createFileReadTools({
    addAttachment: bind.addAttachment,
    findExisting: (p, name, size) => bind.findAttachment({ path: p, name, size }),
  });
  reg.register(fileReadTools.fileReadTool);
  // Timers: named countdowns/reminders (timer_set / timer_list / timer_cancel).
  // All approval 'none'. This chat's timers are scoped to its projectId.
  const timerTools = createTimerTools({
    store: timerStore,
    tasks: taskStore,
    getProjectId: bind.projectId,
  });
  reg.register(timerTools.timerSetTool);
  reg.register(timerTools.timerListTool);
  reg.register(timerTools.timerCancelTool);
  // screenshot_region: capture a specific area/window (reuses the display
  // capture mechanism, then crops). approval 'none' (read-only). The cropped
  // image is added to THIS chat's attachments (name + path).
  const screenshotRegionTools = createScreenshotRegionTools({ addAttachment: bind.addAttachment });
  reg.register(screenshotRegionTools.screenshotRegionTool);
  // summarize_chat: compress the older part of THIS chat into a short digest
  // (LLM call with a deterministic fallback). approval 'none' (read-only — it
  // does not mutate the chat history).
  const summarizeChatTools = createSummarizeChatTools({
    store: chatStore,
    getChatId: () => bind.chatId,
    getCurrentMessages: () => bind.getCurrentMessages(),
    llm,
  });
  reg.register(summarizeChatTools.summarizeChatTool);
  // Item 36 (D12): scoped memory tools — memory_* (the main agent's OWN graph)
  // + memory_global_* (the shared global graph). Stateless factory instances
  // (the scope is baked in), so the same copies are safe in every registry.
  // The raw MCP `memory__*` tools (all 'global') arrive via syncMcpTools.
  memoryManager.registerTools(reg, MAIN_AGENT_NAME);
  // M6: MCP-client tools (memory + any other configured servers) are copied
  // into this registry by the ChatRuntime from the master registry as each
  // server comes up (syncMcpTools).
}

/**
 * Build the per-chat Agent for a ChatRuntime. The runtime supplies the chatId,
 * ChatMeta, stop flag and callbacks via ctx (all dynamic — a rotation re-points
 * them at the fresh chat). Returns the agent + its per-chat registry so the
 * runtime can sync MCP tools in as servers connect.
 */
function createChatAgent(ctx: ChatAgentContext): { agent: Agent; registry: ToolRegistry } {
  const bind: ToolBind = {
    // Live (ctx.chatId is a dynamic accessor): a start_new_chat rotation
    // re-points the runtime, and tool closures must see the CURRENT chat.
    get chatId() {
      return ctx.chatId;
    },
    projectId: () => ctx.chat.projectId ?? '',
    // Item 22 (D2): the runtime's per-chat task store.
    getTaskStore: () => ctx.getTaskStore(),
    addAttachment: (ref) => ctx.addAttachment(ref),
    findAttachment: (opts) => ctx.findAttachment(opts),
    rotateChat: (reason) => ctx.rotateChat(reason),
    appendToMainHistory: (msg) => ctx.getAgent().appendHistoryMessage(msg),
    getCurrentMessages: () => ctx.getAgent().getHistory(),
  };
  const config = loadConfig();
  // Phase 2: a fresh-config getter so the client re-resolves the endpoint /
  // credentials / sampling params on every request — settings changes apply
  // live without a restart. Declared up front so summarize_chat can reuse it.
  const llm = new LLMClient(config, () => loadConfig());
  // Phase 5: the title generator reuses an LLM client (any chat's works).
  titleLlm = llm;

  // A fresh per-chat registry: stateless singletons + factory tools bound to
  // THIS chat. MCP tools are copied in from the master registry by the
  // ChatRuntime as servers connect (syncMcpTools).
  // Precision aiming: ONE aim state per chat — the frame stack + capture cache
  // are shared by this chat's screenshot/zoom_region/resolve_cell/mouse tools.
  // A start_new_chat rotation builds a fresh Agent (and thus a fresh AimState)
  // automatically; concurrent chats never share stacks.
  const aim = new AimState();

  const registry = new ToolRegistry();
  buildToolRegistry(registry, bind, llm);

  // D1: stamp this runtime's chatId onto every raw event the agent emits. The
  // ChatMeta is resolved live (ctx.chat) so a rotated chat's events carry the
  // NEW chat's id. Task-done('done') also triggers title generation for that
  // chat (fire-and-forget — never delays the loop).
  const agentEmit = (e: RawUIEvent): void => {
    emit({ ...e, chatId: ctx.chatId } as UIEvent);
    if (e.type === 'task-done' && e.reason === 'done') maybeGenerateTitle(ctx.chat);
  };

  // Route this chat's approvals through the shared PermissionGate, stamping
  // the requesting chat's id onto the request so the renderer's approval UI
  // can route it to the right ChatView (the gate emits approval-request /
  // approval-resolved with req.chatId).
  // D9 (item 27): the wait is resolved inside the gate from the tool's
  // optional approval_wait_seconds arg + config.agent.approvalWaitSeconds.
  //
  // Terminal approval rework (spec §1–§6): terminal requests are stamped with
  // their terminalInfo (segments + editable proposed rules + always-prompt
  // flags) and carry NO rememberKey — the terminal flow never persists the
  // legacy exact-string allowlist ('always' saves a token rule instead, via
  // the service's respondToPrompt). The RICH outcome is carried through to
  // the agent loop so it can build the spec's exact tool-result messages.
  const requestApproval = (call: ToolCall): Promise<ApprovalDecision | { decision: ApprovalDecision; outcome?: ApprovalOutcome }> => {
    const req = toolPermissionRequest(call, 'main', (name, args) => aim.mouseApprovalSummary(name, args));
    req.chatId = ctx.chatId;
    let args: Record<string, unknown> = {};
    try {
      args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
    } catch {
      args = {};
    }
    if (call.function.name === 'terminal') {
      // The rule engine decides everything for terminal — no legacy rememberKey.
      delete req.rememberKey;
      req.terminalInfo = terminalApproval.buildTerminalInfo(args);
    }
    return gate.request(req).then((d) =>
      d.outcome ? { decision: d.decision, outcome: d.outcome } : d.decision
    );
  };

  const agent = new Agent({
    llm,
    registry,
    config,
    // Shared context-budget ledger (plans/shared-context-ledger.md): this
    // chat's agent can condense ANOTHER idle chat in place (largest-first)
    // when the pool projection is over the condense threshold, and knows
    // which chats are idle via the runtime registry.
    condenseOtherChat: async (chatId) => {
      const rt = chatRuntimes.get(chatId);
      if (!rt || rt.busy) return false;
      return rt.agent.condenseOnce();
    },
    isChatIdle: (chatId) => {
      const rt = chatRuntimes.get(chatId);
      return !!rt && !rt.busy;
    },
    stop: ctx.stopFlag,
    emit: agentEmit,
    // ST-style rework: per-character permissions, read LIVE from the chat's
    // CURRENT main character (setChatCharacter swaps characterId; these getters
    // resolve it on every access — no Agent rebuild). Falls back to the legacy
    // 'Assistant' pool agent when the chat has no valid character.
    get autoApprovedTools() {
      return mainCharPermsFor(ctx.chat).autoApprovedTools;
    },
    get toolFilter() {
      return mainCharPermsFor(ctx.chat).toolFilter;
    },
    // ST-style rework: the display name, resolved LIVE so a mid-chat character
    // switch relabels the thinking bubble and stamps new messages (falls back
    // to the static agentName dep = MAIN_AGENT_NAME).
    resolveAgentName: () => chatCharacterName(ctx.chat),
    // Item 15: fallback display name (used only when resolveAgentName is absent).
    agentName: MAIN_AGENT_NAME,
    pty,
    display,
    aim,
    memory: mcp.getMemoryClient(),
    // Item 36: flag ANY memory tool call (the MCP `memory__*` tools + the
    // scoped factory tools memory_* / memory_global_*) so the loop emits
    // 'memory-access' UIEvents for the chat status chip.
    isMemoryTool: (name: string) => memoryManager.isMemoryTool(name, MAIN_AGENT_NAME),
    memoryScopeForTool: (name: string) => memoryManager.memoryScopeForTool(name, MAIN_AGENT_NAME),
    buildSystemPrompt: (userMessage) => buildSystemPrompt(userMessage, ctx.chat),
    // Phase 0: route tool approvals through the generic PermissionGate. The
    // gate emits the approval-request/resolved UIEvents and persists 'always'
    // answers; a remembered 'allow' resolves with no prompt.
    requestApproval,
    // Phase 2: the agent re-reads the config fresh for the autonomous-mode
    // check so a settings-window toggle applies without a restart.
    getConfig: () => loadConfig(),
    // Phase 2 (Part B): let interruptAndRun() unblock a loop suspended on the
    // approval gate (same deny-all path the emergency stop uses).
    denyPendingApprovals: () => {
      denyPendingApprovals();
    },
    // D1: persist THIS chat as it progresses (the runtime's save chain
    // serializes per-chat writes — item 26).
    onHistoryChange: () => ctx.onHistoryChange(),
    // Item 10: resolve an `@name` reference to this chat's attachment record.
    resolveAttachmentRef: (name) => ctx.findAttachment({ name }),
    // Item 21: context items are scoped to this chat (dynamic — survives a
    // start_new_chat rotation).
    chatId: () => ctx.chatId,
  });

  return { agent, registry };
}

/**
 * Populate the MASTER tool registry (the module-level `registry`) with the
 * shared stateless singletons + factory tools bound to a throwaway context.
 * Its purpose is twofold: (1) subagents filter their allowedTools from it
 * (multi-agent.ts), and (2) each ChatRuntime copies its MCP tools into the
 * per-chat registry (syncMcpTools). The factory-tool instances in it are never
 * executed by a real agent (each chat has its own bound copies) — only their
 * schemas matter for subagent filtering. Called once at startup, before
 * mcp.connectAll() registers the MCP tools into the same registry.
 */
function buildMasterTools(): void {
  const throwaway: ToolBind = {
    chatId: '',
    projectId: () => '',
    // Never executed (schemas only) — group participants rebind their own
    // copies (multi-agent.ts), each ChatRuntime builds bound copies.
    getTaskStore: () => taskStore,
    addAttachment: () => null,
    findAttachment: () => null,
    rotateChat: () => '',
    appendToMainHistory: () => {},
    getCurrentMessages: () => [],
  };
  buildToolRegistry(registry, throwaway, new LLMClient(loadConfig(), () => loadConfig()));
}

// --- Phase 5: chat persistence ------------------------------------
// One ChatMeta per active chat. The agent's history IS the chat's messages:
// onHistoryChange (wired in createAgent) schedules a debounced save so a chat
// is persisted as it progresses, and will-quit flushes any pending save.
const chatStore = new ChatStore();
// Phase 6: the skill store (file-per-skill under Storage.skillsDir).
// Module-level so buildSystemPrompt() can list skills and createAgent() can
// register the skill tools.
const skillStore = new SkillStore();
// Multi-agent (task system): the shared per-main-chat checklist store
// (tasks/<projectId>.json). Module-level so buildSystemPrompt() can inject
// the compact task block and createAgent() can register the task_* tools.
const taskStore = new TaskStore();
// Multi-agent (agent pool): the agent pool store (agents.json). Module-level
// so createAgent() can register the agent_* tools and the IPC handlers can
// list/save the pool + presets. Seed the default pool on first run — but
// NEVER after the ST-style rework migration has retired agents.json (it would
// re-create the file on every start; migrated installs get their characters
// from the character store instead).
const agentStore = new AgentStore();
if (!loadConfig().migrations?.agentsToCharacters) {
  agentStore.seedAgents();
}
// ST-style rework: the unified character store (one chara_card_v2 file per
// character under characters/) + the sampling presets (presets.json). Module-
// level so buildSystemPrompt()/createChatAgent() can resolve the per-chat main
// character LIVE and the IPC handlers can list/save characters.
const characterStore = new CharacterStore();
const presetStore = new PresetStore();

/**
 * ST-style rework: the default main character for NEW chats — config.ui.
 * defaultCharacter when it names an existing character, else the first stored
 * character (sorted), else null (no characters yet → legacy neutral behavior).
 */
function defaultCharacterName(): string | null {
  const cfgName = loadConfig().ui?.defaultCharacter;
  if (cfgName && characterStore.has(cfgName)) return cfgName;
  const list = characterStore.list();
  return list.length > 0 ? list[0].name : null;
}

/**
 * ST-style rework: resolve a chat's CURRENT main character name, live. A valid
 * chat.characterId wins; otherwise the default character; otherwise 'main'
 * (the legacy alias — callers treat it as "no character" → fallback behavior).
 */
function chatCharacterName(chat?: ChatMeta | null): string {
  if (chat?.characterId && characterStore.has(chat.characterId)) return chat.characterId;
  return defaultCharacterName() ?? MAIN_AGENT_NAME;
}

/**
 * ST-style rework: the LIVE persona block for a chat's CURRENT main character
 * — rendered from its card in the character store (so a mid-chat switch, or
 * an edited card, applies to the very next turn). Includes the default main
 * character (post-migration it is a stored card named 'Assistant'). Falls back
 * to the legacy global card block when no characters exist yet (pre-migration)
 * or the character is unknown.
 */
function mainPersonaFor(chat?: ChatMeta | null): string {
  const rec = characterStore.get(chatCharacterName(chat));
  if (rec) return renderPersonalityBlock(rec.card);
  return personaBlock;
}

/**
 * ST-style rework: the per-character permissions of a chat's CURRENT main
 * character, computed live (the Agent reads these on every gated call / LLM
 * step, so a mid-chat switch applies without rebuilding the Agent). Falls back
 * to the legacy 'Assistant' pool agent when the chat has no valid character.
 */
function mainCharPermsFor(chat: ChatMeta): { autoApprovedTools?: string[]; toolFilter?: (t: string) => boolean } {
  const name = chatCharacterName(chat);
  // ST rework: the character store is the source of truth for EVERY name —
  // post-migration the default main character is a stored card named
  // 'Assistant' whose ext holds its auto-approved tools. The legacy pool
  // entry is only a fallback (pre-migration, or an unknown name).
  const rec = characterStore.get(name);
  if (!rec && name === MAIN_AGENT_NAME) {
    return { autoApprovedTools: agentStore.get(MAIN_AGENT_NAME)?.autoApprovedTools };
  }
  const allowed = rec?.assistant.allowedTools;
  return {
    autoApprovedTools: rec?.assistant.autoApprovedTools,
    // undefined/empty = full registry (characters in user chats are agents, not
    // roleplay-only sprites — spec A.5).
    toolFilter: allowed && allowed.length > 0 ? (t) => allowed.includes(t) : undefined,
  };
}
// Item 36 (D12): per-agent memory graphs + the shared 'global' graph. The
// manager owns one MemoryGraphService per scope ('global' reuses the shared
// MCP memory server; each agent gets a lazily-spawned dedicated server),
// persists snapshots to memory/<scope>.json, and builds the LLM-facing
// memory_* / memory_global_* factory tools. Declared after agentStore (it
// lists the pool for the scope dropdown) and before buildToolRegistry uses it.
const memoryManager = new MemoryGraphManager(mcp, agentStore, emit);
/** Item 36: an IPC scope arg -> a valid scope ('global' when missing/unknown). */
function normalizeMemoryScope(scope?: string): string {
  const s = typeof scope === 'string' && scope.trim() ? scope.trim() : GLOBAL_MEMORY_SCOPE;
  return memoryManager.isValidScope(s) ? s : GLOBAL_MEMORY_SCOPE;
}
// Multi-agent (Phase 3): the turn-protocol manager for spawned (group) chats.
// Module-level so createAgent() can pass it to the agent_* tools and the
// task:run IPC can route spawned-chat user messages through it. It builds
// per-agent Agent instances (persona/model/preset/toolset/steps) and owns the
// turn protocol (routing, ping-pong guard, user preemption, failure path).
// D8 (item 38): the subagent permission escalation manager. Declared BEFORE
// multiAgent so the manager can route a subagent's gated tool call to its
// parent chat's main agent (the tools it decides with —
// subagent_permission_grant/deny — are registered in every main-agent registry
// via buildToolRegistry, which reads this const through closure).
const subagentPerm = new SubagentPermissionManager({
  emit,
  mainAgentName: MAIN_AGENT_NAME,
  getMainAgent: (chatId) => chatRuntimes.get(chatId)?.agent,
  postNotice: (chatId, text) => {
    const chat = chatStore.loadChat(chatId);
    if (chat) multiAgent.postSystemNotice(chat, text);
    else emit({ type: 'log', level: 'info', message: `[subagent-perm] (no chat ${chatId}) ${text}` });
  },
  // Terminal approval rework (spec §7): the legacy agent.approvalTimeoutMs is
  // gone — the subagent escalation countdown now follows the global approval
  // wait (approvalWaitSeconds, seconds → ms).
  timeoutMs: () => (loadConfig().agent.approvalWaitSeconds ?? 120) * 1000,
});
const multiAgent = new MultiAgentManager({
  agents: agentStore,
  tasks: taskStore,
  chats: chatStore,
  // The MASTER registry (native + factory + MCP tools). Subagents filter their
  // allowedTools from it; each chat's own registry carries the bound copies.
  registry,
  config: () => loadConfig(),
  emit,
  // D9 (item 27): wait resolved inside the gate. B4: stamp the SPAWNED chat's
  // id (not the active one) so a background group chat's approval banner shows
  // on ITS tab.
  // Terminal approval rework: terminal requests get terminalInfo stamped + no
  // rememberKey (same treatment as the per-chat requestApproval above).
  requestApproval: (call, chatId?: string) => {
    const req = toolPermissionRequest(call);
    req.chatId = chatId ?? currentChat?.id;
    if (call.function.name === 'terminal') {
      delete req.rememberKey;
      let args: Record<string, unknown> = {};
      try {
        args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
      } catch {
        args = {};
      }
      req.terminalInfo = terminalApproval.buildTerminalInfo(args);
    }
    return gate.request(req).then((d) => d.decision);
  },
  denyPendingApprovals: () => {
    denyPendingApprovals();
  },
  // D8 (item 38): subagents escalate gated tool calls to the main agent.
  subagentPerm,
  pty,
  display,
  memory: mcp.getMemoryClient(),
  // Item 36: the scoped factory tools also flash the chip (with their scope).
  isMemoryTool: (name: string) => memoryManager.isMemoryTool(name, MAIN_AGENT_NAME),
  memoryScopeForTool: (name: string) => memoryManager.memoryScopeForTool(name, MAIN_AGENT_NAME),
  mainAgentName: MAIN_AGENT_NAME,
  // ST rework: per-chat — the group's main participant uses THAT chat's main
  // character card (resolved live), not the stale startup block.
  getMainPersona: (chat) => mainPersonaFor(chat),
  // D1: the parent chat's main agent — resolved per-chat via the registry
  // (the old global agent is gone).
  getMainAgent: (chatId: string) => chatRuntimes.get(chatId)?.agent,
  // Item 22 (D2): the per-chat task store (the ChatRuntime's own — so group
  // participants resolve the SAME list as the parent chat). Falls back to the
  // module-level store when no runtime is open for the chat (TaskStore is
  // stateless/disk-backed, so both read/write the same file per projectId).
  taskStoreForChat: (chatId: string) => chatRuntimes.get(chatId)?.getTaskStore() ?? taskStore,
  // Issue 4: group/spawned chats get LLM summary titles too (their turns never
  // hit the ChatRuntime's task-done hook).
  onTitleCandidate: (chat) => maybeGenerateTitle(chat),
  // ST rework (B.3): resolve group participants to stored characters + the
  // default main character for chats without an explicit characterId.
  resolveCharacter: (name) => characterStore.get(name),
  defaultCharacter: () => defaultCharacterName() ?? MAIN_AGENT_NAME,
  // ST rework (C.1): the character store, the permission gate (the manager
  // stamps the GROUP chat's id before requesting), and the main-character
  // switch — so group participants get their own bound character_* tools with
  // per-character auto-approval (rebindGroupCharacterTools).
  characters: characterStore,
  requestCharPermission: (req) => gate.request(req).then((d) => gateDecision(d.decision)),
  setChatCharacter,
  // ST rework: the unified preset store (presets.json — agents.json is retired
  // by the migration) + this chat's main character name, so a group's 'main'
  // participant follows the selected character's model/preset/permissions.
  presets: presetStore,
  mainCharacterFor: (chat) => chatCharacterName(chat),
});
// Timers: named countdowns/reminders. Module-level so createAgent() can register
// the timer_* tools and the startup/quit wiring can start/stop the store. The
// onFire callback triggers the assistant when a timer fires: it runs a task when
// the agent is idle, or queues via the agent inbox when it is busy, and emits the
// `timer-fired` UIEvent for the renderer toast. Persistence + re-arm + missed-
// while-closed handling live in the TimerStore (timers.ts).
//
// Item 13: when a timer fires it also (a) sends a SILENT OS notification
// (Electron Notification, no sound — the in-app chime below is the audible cue;
// falls back to a console note when notifications are unavailable), (b) plays a
// short chime in the main window (Web Audio oscillator — no binary assets), and
// (c) with markDoneOnFire + task_id set, marks the linked task done first so the
// fired prompt + event carry that fact.
function fireTimerSideEffects(timer: TimerEntry): void {
  // (a) OS notification — silent (no sound), per item 13 wording.
  try {
    if (Notification.isSupported()) {
      const n = new Notification({
        title: `⏰ ${timer.name}`,
        body: timer.message || undefined,
        silent: true,
        urgency: 'normal',
      });
      n.on('click', () => win?.show());
      n.show();
    } else {
      console.log(`[timers] notification not supported — "${timer.name}" fired`);
    }
  } catch (e) {
    console.warn('[timers] OS notification failed:', (e as Error).message);
  }
  // (b) In-app chime: a short two-tone sine beep via Web Audio in the main
  // window (no binary assets — an oscillator, per item 13). Main is the single
  // source of audio so exactly one chime plays per fire; if the window or its
  // webContents is unavailable we simply skip (the OS notification still fires).
  try {
    if (win && !win.isDestroyed()) {
      void win.webContents
        .executeJavaScript(
          `(function(){try{var C=window.AudioContext||window.webkitAudioContext;if(!C)return;` +
            `var ctx=window.__chimeCtx||(window.__chimeCtx=new C());if(ctx.state==='suspended')ctx.resume();` +
            `var t0=ctx.currentTime;[880,1318.5].forEach(function(f,i){var o=ctx.createOscillator(),g=ctx.createGain();` +
            `o.type='sine';o.frequency.value=f;o.connect(g);g.connect(ctx.destination);` +
            `var st=t0+i*0.18;g.gain.setValueAtTime(0,st);g.gain.linearRampToValueAtTime(0.25,st+0.02);` +
            `g.gain.exponentialRampToValueAtTime(0.001,st+0.3);o.start(st);o.stop(st+0.32);});}catch(e){}})();`
        )
        .catch((e) => console.warn('[timers] chime failed:', (e as Error).message));
    }
  } catch (e) {
    console.warn('[timers] chime dispatch failed:', (e as Error).message);
  }
}

const timerStore = new TimerStore({
onFire: (timer: TimerEntry, missed: boolean) => {
  // Per-chat ownership (item 13): resolve the chat that OWNS this timer. The
  // projectId was stamped at creation (tools/timers.ts). Prefer the active
  // chat when it matches; else any OPEN runtime in the same project (a
  // background tab); else fall back to the active chat — which also covers
  // legacy timers persisted before ownership existed.
  let ownerChat: ChatMeta | null = null;
  if (timer.projectId) {
    if (currentChat?.projectId === timer.projectId) {
      ownerChat = currentChat;
    } else {
      const rt = chatRuntimes.all().find((r) => r.chat.projectId === timer.projectId);
      if (rt) ownerChat = rt.chat;
    }
  }
  if (!ownerChat) ownerChat = currentChat;
  // Item 13/D5: mark the linked task done BEFORE building the text so the fired
  // prompt + UIEvent can say so. Tasks are per-project (tasks/<projectId>.json);
  // resolve in the OWNING project's list (the same list timer_set validated).
  let taskTitle: string | undefined;
  let markedDone = false;
  if (timer.taskId) {
    const projectId = ownerChat?.projectId ?? '';
    const list = taskStore.load(projectId);
    const task = list.tasks.find((t) => t.id === timer.taskId);
    if (task) {
      taskTitle = task.title;
      if (timer.markDoneOnFire && task.status !== 'done') {
        const res = taskStore.done(projectId, task.id);
        markedDone = 'ok' in res && res.ok;
        // Keep the Tasks panel live: a timer-driven mutation is still one.
        if (markedDone) {
          emit({ type: 'task-updated', chatId: ownerChat?.id ?? '', projectId, summary: taskStore.summary(projectId) });
        }
      }
    }
  }
  // Item 13: local time in the fired message (agent-facing text — ids are fine
  // here, the agent needs them; the user sees the notice/chip instead).
  const at = new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  let text = `⏰ Timer "${timer.name}" fired at ${at}`;
  if (timer.message) text += `: ${timer.message}`;
  if (taskTitle) {
    text += markedDone
      ? ` — linked task "${taskTitle}" was automatically marked done`
      : ` (linked task: ${taskTitle})`;
  }
  if (missed) text += ' [missed while the app was closed — firing now]';
  // D1 + item 13: fire into the OWNING chat's runtime — a background tab's
  // timer runs in THAT chat (the UIEvent below routes its chip/notice there),
  // not whatever happens to be active. Legacy timers without projectId resolve
  // to the active chat, as before.
  const rt = ownerChat ? chatRuntimes.getOrCreate(ownerChat.id, ownerChat) : undefined;
  fireTimerSideEffects(timer);
  emit({ type: 'timer-fired', chatId: ownerChat?.id ?? '', name: timer.name, message: timer.message ?? '', taskId: timer.taskId, taskTitle, markedDone, missed });
  if (!rt) return;
  if (rt.busy) {
    rt.deliverInbox('timer', text);
  } else {
    void rt.runTask(text);
  }
},
});
let currentChat: ChatMeta | null = null;

/** Persist a chat (no-op when it has no messages). Sync — call from the save chain. */
function persistChat(chat: ChatMeta, agent: Agent): void {
  const history = agent.getHistory();
  if (history.length === 0) return;
  chat.messages = history;
  chatStore.saveChat(chat);
}

/** Persist through the runtime's per-chat save chain (item 26). */
function scheduleChatSave(rt: ChatRuntime): void {
  void rt.save().catch((e) => console.warn('[chats] save failed:', e));
}

/** Flush pending saves (on quit / before switching/deleting chats). */
async function flushChatSave(rt: ChatRuntime | undefined): Promise<void> {
  if (!rt) return;
  await rt.flushSaves();
}

/**
 * Add an attachment ref (name + path) to a chat so the chat record carries
 * where content (user attach / file_read / screenshot) came from. Saves that
 * chat's runtime.
 *
 * Item 11 (dedup): the ref is matched against the chat's existing attachments
 * by id, then by path, then by name + size. When a match is found the EXISTING
 * ref is returned (the caller reuses its id — no duplicate record). Otherwise
 * the ref is added and returned. Returns null when the chat is unknown.
 */
function addChatAttachment(chatId: string, ref: ChatAttachmentRef): ChatAttachmentRef | null {
  const rt = chatRuntimes.get(chatId);
  if (!rt) return null;
  const chat = rt.chat;
  if (!chat.attachments) chat.attachments = [];
  const existing =
    chat.attachments.find((a) => a.id === ref.id) ??
    (ref.path ? chat.attachments.find((a) => a.path === ref.path) : undefined) ??
    (ref.size !== undefined
      ? chat.attachments.find((a) => a.name === ref.name && a.size === ref.size)
      : undefined);
  if (existing) return existing;
  chat.attachments.push(ref);
  scheduleChatSave(rt);
  // Item 34: the chat's attachment list changed (file_read, pick/drop,
  // screenshot, …) — tell the renderer so its @ menu immediately suggests
  // the newly attached file. The handler in chat-view.js already updates
  // meta.attachments + re-renders an open @ menu.
  emit({ type: 'chat-attachments-updated', chatId, attachments: chat.attachments });
  return ref;
}

/**
 * Item 11: find a chat's attachment for a file (same path, or same name +
 * size). Used by file_read's dedup and by the @-reference resolver.
 */
function findChatAttachment(chatId: string, opts: { path?: string; name?: string; size?: number }): ChatAttachmentRef | null {
  const list = chatRuntimes.get(chatId)?.chat.attachments ?? [];
  if (opts.path) {
    const byPath = list.find((a) => a.path === opts.path);
    if (byPath) return byPath;
  }
  if (opts.name && opts.size !== undefined) {
    const byNameSize = list.find((a) => a.name === opts.name && a.size === opts.size);
    if (byNameSize) return byNameSize;
  }
  if (opts.name) {
    const byName = list.find((a) => a.name === opts.name);
    if (byName) return byName;
  }
  return null;
}

/**
 * Item 6 + 11: process user-provided files (drag & drop / pick) through the
 * SAME pipeline as the existing attach flow (name + path + kind + durable
 * copy), with dedup: a file already attached to this chat (same path, or same
 * name + size) reuses the existing record/id — no duplicate record, and the
 * pending store entry is refreshed under the existing id so the parts are
 * folded into the next message exactly once.
 */
async function processUserFiles(chatId: string, filePaths: string[]): Promise<AttachmentInfo[]> {
  const results: AttachmentInfo[] = [];
  for (const filePath of filePaths) {
    const name = path.basename(filePath);
    let size: number | undefined;
    try {
      size = (await fs.promises.stat(filePath)).size;
    } catch {
      /* unreadable — the pipeline will report the error */
    }
    // Dedup against the pending (unsent) store first (the same file attached
    // twice before sending reuses the first pending entry's id).
    const pending = findPendingAttachmentByPath(filePath);
    if (pending) {
      const info = await processFileWithId(filePath, pending.id, 'user');
      results.push(info.error ? info : { ...info, id: pending.id, path: filePath });
      continue;
    }
    // Dedup against the chat's existing attachments (path, then name + size).
    const existing = findChatAttachment(chatId, { path: filePath, name, size });
    if (existing) {
      // Reuse the existing id: re-process the file into the pending store
      // under that id (the durable copy already exists — processAndCopy
      // overwrites it, which is harmless and keeps the copy fresh).
      const info = await processFileWithId(filePath, existing.id, 'user');
      if (info.error) {
        results.push(info);
      } else {
        results.push({ ...info, id: existing.id, path: filePath });
      }
      continue;
    }
    // Dedup against other files in this same batch (e.g. the same path
    // dropped twice in one gesture).
    const dupInBatch = results.find((r) => r.path === filePath && !r.error);
    if (dupInBatch) {
      results.push({ ...dupInBatch });
      continue;
    }
    const infos = await pickAndProcessFiles([filePath]);
    const info = infos[0];
    if (info && !info.error) {
      // Item 11: user attachments are recorded in the chat too (name + path).
      const ref = addChatAttachment(chatId, { id: info.id, name: info.name, kind: info.kind, size: info.size, path: filePath });
      results.push({ ...info, id: ref?.id ?? info.id, path: filePath });
    } else {
      results.push(info ?? { id: '', name, kind: 'text', size: 0, error: 'Could not process file.', path: filePath });
    }
  }
  return results;
}

/**
 * The chat:opened / chat:open / chat:current payload: the chat plus
 * rehydrated attachment previews (id → previewUrl, read from the durable
 * `attachments/<id>/meta.json` files written in Phase 4).
 */
function chatPayload(chat: ChatMeta | null): { chat: ChatMeta | null; previews: Record<string, string> } {
  return {
    chat,
    previews: chat ? Object.fromEntries(rehydrateAttachmentPreviews(chat.attachments)) : {},
  };
}

/**
 * D1: the per-chat runtime registry. Replaces the old single global agent +
 * currentChat + FIFO. Runtimes stay alive when their tab closes (D1) — a
 * background chat keeps running until deleted or the app quits.
 */
const chatRuntimes = new ChatRuntimeRegistry({
  agentFactory: createChatAgent,
  save: (chatId, chat, agent) => Promise.resolve().then(() => persistChat(chat, agent)),
  addAttachment: (_chatId, _chat, ref) => addChatAttachment(_chatId, ref),
  findAttachment: (chatId, _chat, opts) => findChatAttachment(chatId, opts),
  rotateChat: (chatId, _chat, reason) => rotateChat(chatId, reason),
  onTaskDone: (_chatId, chat) => maybeGenerateTitle(chat),
  getMasterRegistry: () => registry,
});

/**
 * Start a fresh chat: a new ChatMeta + a runtime with an empty history.
 * `notify` (default true) sends chat:opened so the renderer activates the tab.
 * Pass false when the chat is only being made current in main (e.g. after a
 * deletion) and the user must stay on the Chats tab.
 */
async function startNewChat(notify = true): Promise<ReturnType<typeof chatPayload>> {
  // Item 26: the outgoing chat's saves complete before the switch. The old
  // runtime keeps running in the background (D1) — this only flushes its disk
  // writes so a crash/switch cannot lose the last message.
  await flushChatSave(currentChat ? chatRuntimes.get(currentChat.id) : undefined);
  // Item 22 (D2): a BRAND-NEW chat (File → New Chat / new tab) gets a CLEAN
  // task list — a fresh projectId, NOT the current chat's. (The in-chat
  // start_new_chat TOOL is a different path — rotateChat() inherits the
  // projectId so the list survives an agent rotation within the same chat.)
  // ST-style rework: a fresh chat starts with the default main character
  // selected (no auto-injected greeting — the user's first message opens it).
  const defChar = defaultCharacterName();
  const chat = chatStore.createChat('main', undefined, {
    characterId: defChar ?? undefined,
  });
  currentChat = chat;
  const rt = chatRuntimes.getOrCreate(chat.id, chat);
  if (notify) win?.webContents.send('chat:opened', chatPayload(chat));
  return chatPayload(chat);
}

/**
 * Phase 6: rotate a chat to a fresh one from within the agent loop (the
 * start_new_chat tool). Persists the old chat's final state SYNCHRONOUSLY
 * (item 26 — a clearHistory must never race the last save), creates a new
 * ChatMeta, re-binds the runtime to it, and emits the `chat-rotated` UIEvent.
 * Returns the new chat's id. Per-chat: only THIS chat rotates (D1).
 */
function rotateChat(chatId: string, reason: string): string {
  const rt = chatRuntimes.get(chatId);
  if (!rt) return '';
  // Sync final persist of the OLD chat (its queued chain saves capture it at
  // queue time; this guarantees the last message is on disk before rebind).
  persistChat(rt.chat, rt.agent);
  const oldProjectId = rt.chat.projectId;
  // Multi-agent (task system): inherit the projectId so the shared task list
  // survives the rotation (the compact block is re-injected into the new
  // chat's system prompt on its first task).
  // ST-style rework: rotation keeps the SAME main character (no first_mes
  // reseed — it posts once, at creation). The live getters in createChatAgent
  // read chat.characterId, so nothing else changes here.
  const chat = chatStore.createChat('main', oldProjectId, {
    characterId: rt.chat.characterId,
  });
  rt.rebind(chat.id, chat);
  chatRuntimes.rekey(chatId, chat.id);
  // Shared context-budget ledger (plan §3.6): the OLD chat's history is gone —
  // drop its ledger entry + any reservation (the new chat starts empty).
  contextLedger.free(chatId);
  if (currentChat?.id === chatId) currentChat = chat;
  rt.clearHistory(); // fires onHistoryChange (harmless: empty chats are not persisted)
  // P1.5: carry the OLD chat's id (fromChatId) so the renderer can replace the
  // rotated tab in place (the runtime was re-keyed to the fresh chat).
  emit({ type: 'chat-rotated', reason, chatId: chat.id, fromChatId: chatId });
  return chat.id;
}

/**
 * Open a persisted chat: build/restore its runtime (so the next task continues
 * from it) and tell the renderer to render it. Returns null when the chat does
 * not exist. The caller awaits this before clearing its view (item 26).
 */
async function openChat(id: string, notify = true): Promise<ReturnType<typeof chatPayload> | null> {
  const chat = chatStore.loadChat(id);
  if (!chat) return null;
  currentChat = chat;
  const rt = chatRuntimes.getOrCreate(chat.id, chat);
  // Only load the stored history into a FRESH runtime (a live runtime already
  // has it in memory — reloading would clobber an in-flight turn's context).
  if (!rt.hasLoadedHistory) {
    rt.loadHistory(chat.messages);
    rt.hasLoadedHistory = true;
  }
  if (notify) win?.webContents.send('chat:opened', chatPayload(chat));
  return chatPayload(chat);
}

/**
 * Phase 5: honor `chats.openMode` at startup:
 *  - 'always-new' → always start a fresh chat.
 *  - 'most-recent' (default) → open the most recent chat.
 *  - 'specific' → open `chats.defaultChatId` (fall back to fresh if missing).
 * Must run after createWindow() (it sends chat:opened to the renderer).
 */
async function openChatAtStartup(): Promise<void> {
  const cfg = loadConfig();
  const mode = cfg.chats?.openMode ?? 'most-recent';
  let chat: ChatMeta | null = null;
  if (mode === 'always-new') {
    chat = null;
  } else if (mode === 'specific') {
    const id = cfg.chats?.defaultChatId;
    chat = id ? chatStore.loadChat(id) : null;
    if (!chat) console.warn(`[chats] defaultChatId "${id}" not found — starting a fresh chat`);
  } else {
    chat = chatStore.getMostRecent('main');
  }
  if (!chat) {
    // ST-style rework: a fresh startup chat gets the default character
    // selected (no auto-injected greeting), exactly like startNewChat.
    const defChar = defaultCharacterName();
    chat = chatStore.createChat('main', undefined, {
      characterId: defChar ?? undefined,
    });
  }
  currentChat = chat;
  const rt = chatRuntimes.getOrCreate(currentChat.id, currentChat);
  if (!rt.hasLoadedHistory) {
    rt.loadHistory(chat.messages);
    rt.hasLoadedHistory = true;
  }
  win?.webContents.send('chat:opened', chatPayload(currentChat));
}

/**
 * ST-style rework (A.4): switch a chat's main character at runtime. The
 * persona, display name and per-character permissions all resolve LIVE from
 * chat.characterId (createChatAgent getters), so the NEXT turn uses the new
 * character without any rebuild; when the runtime is idle we rebuild the Agent
 * anyway (spec B.1) to keep its baked-in fallbacks in sync. A 1-on-1 chat's
 * single participant is swapped to the new character. Returns the updated
 * chat, or null when the chat/character is unknown.
 */
function setChatCharacter(chatId: string, name: string): ChatMeta | null {
  const chat = chatRuntimes.get(chatId)?.chat ?? chatStore.loadChat(chatId);
  if (!chat) return null;
  const rec = characterStore.get(name);
  if (!rec || !isValidCharacterName(name)) return null;
  chat.characterId = name;
  // A 1-on-1 chat's only participant becomes the new character (spec A.4).
  const parts = chat.participants ?? [];
  if (parts.length === 1 && parts[0] !== name) {
    chat.participants = [name];
  }
  chatStore.saveChat(chat);
  emit({ type: 'character-changed', chatId, name });
  emit({ type: 'group-updated', chatId });
  const rt = chatRuntimes.get(chatId);
  if (rt && !rt.busy) rt.rebuildAgent();
  // The window title tracks the ACTIVE chat's character.
  if (currentChat?.id === chatId) {
    win?.setTitle(`Assistant — ${name}`);
  }
  return chat;
}

// --- Phase 5: agent-generated chat titles (issue 4) -----------------------
// After the first exchange completes (task-done with reason 'done', or a group
// post — see multi-agent.ts), a fire-and-forget LLM call summarizes the first
// user/assistant exchange into a concise title. It runs once per chat: chats
// that never got a summary (older saved chats) are titled on their next
// completed turn; the flag is set afterwards so it never re-runs. The derived
// first-message title (set eagerly by saveChat) stands as the fallback. The
// LLM client is the agent's own (assigned in createChatAgent).
let titleLlm: LLMClient | null = null;
/** Chat ids with a title generation in flight (prevents duplicate calls). */
const titleGenerationInFlight = new Set<string>();

/** The first user/assistant exchange, as a short transcript for the prompt. */
function firstExchangeTranscript(messages: ChatMessage[]): string {
  const lines: string[] = [];
  let userSeen = false;
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    // Silent per-turn tool-use notes (group chat) are LLM-context only — they
    // should not count as conversation content for titles.
    if (m.hiddenFromUI) continue;
    const text = messageText(m).trim();
    if (!text) continue;
    lines.push(`${m.role === 'user' ? 'User' : 'Assistant'}: ${text.slice(0, 1000)}`);
    if (m.role === 'user') userSeen = true;
    if (userSeen && m.role === 'assistant') break; // first complete exchange
  }
  return lines.join('\n\n');
}

/**
 * Generate (and persist) a title for a chat from its first exchange.
 * Fire-and-forget: called from the task-done hook (and the group-post path in
 * multi-agent.ts), never awaited by the agent loop. Safe to call repeatedly —
 * it no-ops once `titleGenerated` is set (the LLM summary already ran) or a
 * generation is in flight for that chat (D1: per-chat, so background chats get
 * titled too). Works WITHOUT a live ChatRuntime: group/spawned chats are owned
 * by the MultiAgentManager and save straight through the store.
 */
function maybeGenerateTitle(chat: ChatMeta): void {
  if (!chat || chat.titleGenerated) return; // already summarized — never re-run
  if (!titleLlm) return;
  const rt = chatRuntimes.get(chat.id);
  // Prefer the live agent history (always current mid-turn); fall back to the
  // persisted messages for group chats, which have no ChatRuntime.
  const transcript = firstExchangeTranscript(rt ? rt.agent.getHistory() : chat.messages);
  if (!transcript) return;
  // Per-chat in-flight guard: two background chats can finish their first
  // exchange at the same time (D1).
  if (titleGenerationInFlight.has(chat.id)) return;
  titleGenerationInFlight.add(chat.id);
  const controller = new AbortController();
  // A title call should not outlive the app; unref so it never blocks quit.
  const timer = setTimeout(() => controller.abort(), 30000);
  if (typeof timer.unref === 'function') timer.unref();
  void (async () => {
    try {
      const raw = await titleLlm!.complete(
        [
          {
            role: 'system',
            content:
              'Given this conversation, produce a concise title (3-6 words) for it. Output only the title — no quotes, no trailing punctuation.',
          },
          { role: 'user', content: transcript },
        ],
        controller.signal
      );
      // Clean up: first line, strip quotes/leading bullets, cap at 60 chars,
      // strip trailing punctuation.
      let title = raw.trim().split('\n')[0]?.trim() ?? '';
      title = title.replace(/^["'`]+|["'`]+$/g, '').replace(/^[-•*]\s*/, '').trim();
      title = title.replace(/[.!?…]+$/, '').trim();
      if (title.length > 60) title = title.slice(0, 57).trimEnd() + '…';
      if (!title) return; // empty completion — keep the derived title, retry next turn
      chat.title = title;
      chat.titleGenerated = true; // issue 4: never re-generate for this chat
      // Persist via the runtime's save chain when one is alive (it syncs messages
      // from the agent's history first); group chats have no runtime, so they
      // write straight through the store.
      if (rt) void rt.save().catch((e) => console.warn('[chats] save failed:', e));
      else chatStore.saveChat(chat);
      // Tell the renderer so an open chat list reflects the new title.
      win?.webContents.send('chat:title-changed', { id: chat.id, title: chat.title });
    } catch (e) {
      // Never surface a title failure to the user — the derived title stands.
      console.warn('[chats] title generation failed:', (e as Error).message);
    } finally {
      clearTimeout(timer);
      titleGenerationInFlight.delete(chat.id);
    }
  })();
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // Phase 2: remember the main window so the settings window can be
  // parented to it.
  setMainWindow(win);
}

app.whenReady().then(() => {
  // Phase 0: ensure all app data directories exist (chats/, skills/,
  // characters/, attachments/, speech-models/ under the storage root).
  ensureStorageDirs();

  // Launch-shell: remember whether we were started from an interactive
  // terminal so the real quit (will-quit below) can close that terminal.
  // Detection is best-effort and never affects startup.
  initLaunchShellDetection();

  // ST-style rework (spec E): one-time migration of the legacy agent pool
  // (agents.json) + global character card into the unified character store
  // (characters/*.json + presets.json). Idempotent — a no-op once the config
  // marker is set. Must run BEFORE initPersonality() so the default-card
  // seeding gate sees the marker, and before openChatAtStartup() so fresh
  // chats pick up config.ui.defaultCharacter. (Inside whenReady: it reads the
  // storage root, which needs app.getPath('userData').)
  runAgentPoolMigration();

  // Item 13: prune stale empty chat files (leftovers from the old
  // title-only-chat bug) and any leftover .tmp files from interrupted
  // atomic writes.
  chatStore.pruneEmptyChats();

  // M8: load the character card once (cached; the system prompt picks it up
  // immediately). A missing/invalid card is logged and ignored.
  initPersonality();

  // M5: collect the system context once, without delaying app-ready. The
  // system prompt picks it up as soon as it is cached.
  void initSystemInfo(display).then(() => {
    const block = getSystemContext();
    console.log('--- M5 system context (injected into the system prompt) ---');
    console.log(block || '(collection produced no fields)');
    console.log(`--- end system context (${block.length} chars) ---`);
  });

  // Phase 3 (Part B) + item 29: best-effort resolution of the model's context
  // window — provider endpoint first, binary-search completion probe as a
  // fallback for unknown local models; the result is cached per model in
  // config.json so startup does not re-probe. Fire-and-forget — it never
  // blocks app-ready; on failure the known-models table/default is used.
  void probeContextWindow(loadConfig(), (r) => {
    const sourceLabel =
      r.source === 'provider' ? getProviderInfo(r.provider).displayName : 'completion probe';
    emit({
      type: 'log',
      level: 'info',
      message: `Context limit for ${r.model}: ${r.tokens.toLocaleString()} tokens (source: ${sourceLabel})`,
    });
  });

  // Phase 1 (D1): open the startup chat — this builds its per-chat runtime
  // (the old single global agent is gone; every chat gets its own).
  void openChatAtStartup();

  // Terminal approval rework (spec §6): load the rule store (runs the one-time
  // legacy permissions.json migration) and start the pending-approvals expiry
  // sweep — requests deferred before a restart are expired/answered on the
  // 10-minute cadence and at startup (immediate first sweep).
  commandRules.list();
  terminalApproval.start();

  // Item 13: expose the global timer store to the task store so agent-facing
  // renderings (task_list / compact) can show each task's linked pending
  // timers — `(timer: …)` suffixes.
  taskStore.timerStore = timerStore;

  // Timers: load persisted timers and re-arm them (a timer due while the app
  // was closed fires promptly, flagged `missed`). onFire resolves the active
  // chat's runtime lazily, so this can run before the startup chat is built.
  timerStore.start();

  // Populate the MASTER registry (native + factory tools, throwaway-bound) —
  // group participants clone/filter their toolsets from it (multi-agent.ts),
  // and each ChatRuntime copies its MCP tools into per-chat registries as
  // servers connect. Called once at startup, before mcp.connectAll() adds the
  // MCP tools to the same registry.
  buildMasterTools();

  // M6: connect MCP servers in the background (memory + others). Tools are
  // registered as each server comes up; a failing server is logged and skipped.
  void mcp.connectAll(registry).then(() => {
    // Log the full tool list (native + MCP) so the startup console shows what
    // the LLM can call.
    const names = registry.list().map((t) => t.name);
    console.log(`[tools] registered (${names.length}): ${names.join(', ')}`);

    // Phase 1 (D1): sync the MCP tools into every ALREADY-OPEN chat's registry
    // (a chat created before a server came up still gets its tools). New
    // runtimes pick them up from the master registry at creation.
    chatRuntimes.syncMcpTools(registry);

    // Item 36 (D12): register the scoped memory factory tools into the MASTER
    // registry (subagents filter their allowedTools from it; per-chat
    // registries get their own copies in buildToolRegistry) and run the
    // one-time migration of the legacy single graph to the 'global' scope.
    memoryManager.registerTools(registry, MAIN_AGENT_NAME);
    void memoryManager.migrateLegacyGlobal();

    // M7: start the MCP host now that the registry is populated (native tools
    // + MCP-client tools, so memory__* are present). A bind failure is logged
    // inside the host and never crashes the app.
    void mcpHost.start();
  });

  // M4: register the emergency-stop global hotkey (verified at runtime; falls
  // back through candidates; emits a log event if none register).
  emergencyStop.register(loadConfig());

  // M8: report the persona (name + first message) to the renderer. The window
  // is created below, so this is also exposed as an invoke for the renderer's
  // startup query (in case it loads after this send).
  const persona = getPersonaSummary(characterCard);
  if (persona?.name) {
    win?.setTitle(`Assistant — ${persona.name}`);
  }
  if (persona) {
    win?.webContents.send('persona', persona);
  }

  // M9: on first launch (no marker file) tell the renderer to open the Setup
  // view. The renderer writes the marker (setup:mark-done) when the user
  // closes it, so it never nags again.
  if (isFirstRun()) {
    win?.webContents.send('setup:first-run');
  }
ipcMain.handle(
  'task:run',
  (
    _e,
    message: string,
    chatId?: string,
    attachments?: AttachmentRef[],
    referencedAttachments?: string[]
  ) => {
  // D1: the renderer sends the chatId it is typing in — the message goes to
  // THAT chat's runtime (never the "active" one; any number of chats may be
  // running at once). A missing/unknown chat id falls back to the active
  // chat (defensive — the renderer always stamps its own id).
  const target =
    (chatId ? chatStore.loadChat(String(chatId)) : null) ?? currentChat;
  if (!target) return false;
  // Multi-agent (Phase 3 + ST rework): when the chat is a GROUP chat —
  // spawned (user, main, subagent) or user-built (participants.length >= 2
  // with real character names) — route the user message through the
  // MultiAgentManager: it appends the message to the shared chat and runs
  // the turn protocol (the activation strategy picks the responder; ping-
  // pong guard, user preemption). Otherwise the normal single-agent path
  // (user message → runTask) is unchanged.
  const isGroup = (target.participants?.length ?? 0) >= 2;
  if (isGroup) {
    multiAgent.handleUserMessage(target.id, message);
    return true;
  }
  const rt = chatRuntimes.getOrCreate(target.id, target);
  void rt.runTask(message, attachments, referencedAttachments);
  return true;
});

// --- Phase 5: chat persistence (new / open / list / delete) ---

// Start a fresh chat (File → New Chat, or the renderer's new-chat button).
// Item 26: awaits the outgoing chat's saves before switching.
ipcMain.handle('chat:new', async () => {
  return startNewChat();
});

// Open a persisted chat by id (the chat list's rows). Returns null when the
// chat does not exist (the renderer shows a friendly message). Item 26: the
// caller awaits this before clearing its view.
ipcMain.handle('chat:open', (_e, id: string) => {
  return openChat(String(id ?? ''));
});

  // The chat list (most recent first) for the chat-list tab. Returns ALL chats
  // (not just agentId 'main') so spawned (group) chats — which carry the
  // subagent's agentId — and their closed/readable states appear in the list.
  ipcMain.handle('chat:list', (): ChatMeta[] => chatStore.listChats());

  // Multi-agent (Phase 4, group controls): persist a chat's group settings
  // (reply strategy, generation handling, muted members, member order) and,
  // when provided, the participant list (the UI's add/remove member). Returns
  // the updated chat (or null when the chat is unknown). The runtime reads
  // group.order/group.muted when it (re)builds the turn order. D1: keyed by
  // the chatId the panel belongs to — never "current".
  //
  // Resolve the target chat for a membership/group-settings change. Disk is
  // authoritative when a file exists (the multi-agent group loop and the
  // character_add/remove tools all read-modify-write it directly), so keep the
  // old disk-first behavior for saved chats. A brand-new (blank) chat has zero
  // messages and is therefore NEVER written to disk (see persistChat /
  // saveChat), so loadChat(chatId) returns null for it — the old code then fell
  // back to currentChat and silently operated on the WRONG chat (or a stale
  // copy). For an unsaved chat, fall back to the LIVE runtime's in-memory chat:
  // the authoritative object the open view corresponds to.
  const resolveMembershipChat = (chatId?: string): ChatMeta | null => {
    if (chatId) {
      const disk = chatStore.loadChat(String(chatId));
      if (disk) return disk;
      const rtChat = chatRuntimes.get(String(chatId))?.chat;
      if (rtChat) return rtChat;
    }
    return currentChat;
  };

  ipcMain.handle(
    'chat:group-set',
    (
      _e,
      p: { chatId?: string; group?: ChatMeta['group']; participants?: string[] }
    ): ChatMeta | null => {
      const chat = resolveMembershipChat(p?.chatId);
      if (!chat) return null;
      if (p?.group) chat.group = p.group;
      if (Array.isArray(p?.participants)) chat.participants = p.participants;
      // Item 13: persist via the runtime's save chain (syncs messages from the
      // agent's history; a brand-new chat with no messages is not written).
      const rt = chatRuntimes.get(chat.id);
      if (rt) void rt.save().catch((e) => console.warn('[chats] save failed:', e));
      else chatStore.saveChat(chat);
      return chat;
    }
  );

  // ST rework (C.3): user-initiated membership changes from the group popover
  // — NO approval gate (the user acts directly). Mirrors what the
  // character_add / character_remove tools do, minus the gate. Returns the
  // updated chat (or null when unknown) so the renderer can refresh.
  ipcMain.handle(
    'chat:add-member',
    (_e, p: { chatId?: string; name?: string }): ChatMeta | null => {
      const chat = resolveMembershipChat(p?.chatId);
      const name = String(p?.name ?? '').trim();
      if (!chat || !name) return null;
      if (!characterStore.get(name)) return null; // unknown character — no-op
      const parts = chat.participants ?? [];
      if (parts.includes(name)) return chat; // already a member — no-op
      chat.participants = [...parts, name];
      if (chat.group?.order && !chat.group.order.includes(name)) {
        chat.group.order = [...chat.group.order, name];
      }
      const rt = chatRuntimes.get(chat.id);
      if (rt) void rt.save().catch((e) => console.warn('[chats] save failed:', e));
      else chatStore.saveChat(chat);
      multiAgent.postSystemNotice(chat, `👥 ${name} joined the chat.`);
      emit({ type: 'group-updated', chatId: chat.id });
      multiAgent.noteMembershipChange(chat.id);
      return chat;
    }
  );

  ipcMain.handle(
    'chat:remove-member',
    (_e, p: { chatId?: string; name?: string }): ChatMeta | null => {
      const chat = resolveMembershipChat(p?.chatId);
      const name = String(p?.name ?? '').trim();
      if (!chat || !name) return null;
      const parts = chat.participants ?? [];
      if (!parts.includes(name)) return chat; // not a member — no-op
      if (parts.length <= 1) return chat; // the last member cannot leave
      chat.participants = parts.filter((x) => x !== name);
      if (chat.group?.order) chat.group.order = chat.group.order.filter((x) => x !== name);
      if (chat.characterId === name) chat.characterId = chat.participants[0];
      const rt = chatRuntimes.get(chat.id);
      if (rt) void rt.save().catch((e) => console.warn('[chats] save failed:', e));
      else chatStore.saveChat(chat);
      multiAgent.postSystemNotice(chat, `👋 ${name} left the chat.`);
      emit({ type: 'group-updated', chatId: chat.id });
      multiAgent.noteMembershipChange(chat.id);
      return chat;
    }
  );

  // Delete a chat (the Previous Chats tab's ✕ button). Item 21: stop + drop the
  // runtime BEFORE deleting the file, so an in-flight turn cannot write it back.
  // Item 18: the DELETED chat's tab always closes (the renderer drops it on
  // `chat-deleted`). When it was the active one, main re-points currentChat at
  // the next most recent chat (by updatedAt) WITHOUT notifying the renderer —
  // the user stays on the Chats tab instead of being switched into a chat tab.
  ipcMain.handle('chat:delete', async (_e, id: string) => {
    const chatId = String(id ?? '');
    await flushChatSave(chatRuntimes.get(chatId));
    chatRuntimes.purge(chatId);
    // Shared context-budget ledger (plan §3.6): drop the deleted chat's entry
    // + reservation (same purge-then-delete ordering as the context purge).
    contextLedger.free(chatId);
    // Item 21: delete the chat's context items (the shared attachments store
    // is module-global — without this, other chats' agents would keep seeing
    // this chat's attachments/screenshots via list_context).
    purgeChatContext(chatId);
    const deleted = chatStore.deleteChat(chatId);
    if (!deleted) return false;
    // Always notify the renderer so the deleted chat's tab closes — even when
    // it was NOT the active one (previously the event was only sent for the
    // active chat, leaving its tab open and its view dangling in chatViews;
    // events stamped with the dead chat's id then hit a half-torn-down view).
    emit({ type: 'chat-deleted', chatId });
    if (currentChat?.id === chatId) {
      currentChat = null;
      // Pick the next most-recent NON-EMPTY chat: a just-created chat with no
      // messages is never persisted (and never listed), so `next` may be null
      // even while other open tabs exist. Do NOT send chat:opened — the user
      // stays on the Chats tab after deleting (the renderer's chat-deleted
      // handler closes the tab without activating another one).
      const next = chatStore.getMostRecent('main');
      if (next) {
        await openChat(next.id, false); // sets currentChat + loads history, but notify=false
      } else {
        await startNewChat(false); // no saved chats left — a fresh one, notify=false
      }
    }
    return true;
  });

  // D1/P1: a chat tab was closed (hover-✕ on the tab). The runtime stays alive
  // in the background (the chat keeps running); main drops nothing — the
  // renderer re-opens/re-registers the view when the chat is shown again.
  ipcMain.handle('chat:close', (_e, id: string) => {
    void String(id ?? '');
    return true;
  });

  // The currently open chat (the renderer queries this on startup in case it
  // loads after the chat:opened send).
  ipcMain.handle('chat:current', () => chatPayload(currentChat));

  // Read-only per-chat payload for an OPEN view's reconcile (multi-tab P1.5):
  // returns the persisted chat + rehydrated previews WITHOUT changing which
  // chat is "current" (unlike chat:open). Null when the chat does not exist.
  ipcMain.handle('chat:get', (_e, id: string) => {
    const chat = chatStore.loadChat(String(id ?? ''));
    return chat ? chatPayload(chat) : null;
  });

  // --- Item 17: edit / delete chat bubbles ---
  // The main process is the source of truth: it updates the persisted
  // ChatMeta.messages AND the agent's in-memory history (so the NEXT LLM turn
  // uses the edited/deleted history — the LLM is NOT re-run), persists, and
  // tells the renderer to update/remove the specific bubble.
  ipcMain.handle(
    'chat:edit-message',
    (_e, p: { chatId: string; messageId: string; text: string }): boolean => {
      const chat = chatStore.loadChat(String(p?.chatId ?? ''));
      if (!chat) return false;
      const msg = chat.messages.find((m) => m.id === p?.messageId);
      if (!msg) return false;
      msg.content = String(p?.text ?? '');
      // Update the in-memory history (so the NEXT LLM turn uses the edited
      // text — the LLM is NOT re-run) and persist immediately (a quit right
      // after the edit must not lose it). D1: operates on the chat's own
      // runtime, never "current".
      const rt = chatRuntimes.get(chat.id);
      if (rt) {
        rt.syncHistory(chat.messages);
        void rt.save().catch((e) => console.warn('[chats] save failed:', e));
      } else {
        chatStore.saveChat(chat);
      }
      win?.webContents.send('chat:message-updated', {
        chatId: chat.id,
        messageId: msg.id,
        text: String(p?.text ?? ''),
      });
      return true;
    }
  );

  ipcMain.handle(
    'chat:delete-message',
    (_e, p: { chatId: string; messageId: string }): boolean => {
      const chat = chatStore.loadChat(String(p?.chatId ?? ''));
      if (!chat) return false;
      const idx = chat.messages.findIndex((m) => m.id === p?.messageId);
      if (idx === -1) return false;
      chat.messages.splice(idx, 1);
      const rt = chatRuntimes.get(chat.id);
      if (rt) {
        rt.syncHistory(chat.messages);
        void rt.save().catch((e) => console.warn('[chats] save failed:', e));
      } else {
        chatStore.saveChat(chat);
      }
      win?.webContents.send('chat:message-deleted', {
        chatId: chat.id,
        messageId: p.messageId,
      });
      return true;
    }
  );

  // --- Multi-agent (task system): shared checklist (Tasks panel) ---

  // Item 22 (D2): resolve the projectId for a chatId — the in-memory runtime's
  // chat first (covers UN-SAVED fresh tabs, which have no disk file yet), then
  // the persisted chat, then the active chat. '' when nothing resolves.
  const resolveTaskProjectId = (chatId?: string): string => {
    if (chatId) {
      const rtChat = chatRuntimes.get(String(chatId))?.chat;
      if (rtChat?.projectId) return rtChat.projectId;
      const disk = chatStore.loadChat(String(chatId));
      if (disk?.projectId) return disk.projectId;
    }
    return currentChat?.projectId ?? '';
  };

  // The rendered checklist for a chat's list (the Tasks panel's initial load +
  // Refresh). `filter` is optional ('open' | 'blocked' | tag); `chatId` scopes
  // the request to that tab (item 22/D2 — per-chat lists; tab activation is
  // renderer-local, so main must be told which chat is active) and falls back
  // to the active chat when omitted. Rendered WITHOUT task ids (user-facing;
  // item 25/D13 — showId defaults to false).
  ipcMain.handle('task:list', (_e, filter?: string, chatId?: string): string => {
    const projectId = resolveTaskProjectId(chatId);
    if (!projectId) return 'No tasks yet. Use task_add(title) to create the first one.';
    return taskStore.list(projectId, filter);
  });

  // The one-line progress summary for a chat's list (chatId → active chat).
  ipcMain.handle('task:summary', (_e, chatId?: string): string => {
    const projectId = resolveTaskProjectId(chatId);
    if (!projectId) return 'No tasks yet.';
    return taskStore.summary(projectId);
  });

  // Item 16 (D3): the pending named countdowns/reminders for the Timers panel
  // (the /timers slash command). Same data the timer_* tools read — soonest
  // first. Item 25-timer: USER-facing, so the internal id is NOT sent across
  // the bridge at all (defense in depth — the renderer also strips stray
  // timer-… tokens from any text); item 13: each timer's linked task is
  // resolved to its TITLE (best effort against the active chat's list — timers
  // are app-global, tasks are per-chat) so the panel can show it.
  ipcMain.handle(
    'timers:list',
    (): Array<Omit<TimerEntry, 'id'> & { taskTitle?: string }> => {
      const projectId = currentChat?.projectId ?? '';
      const tasks = projectId ? taskStore.load(projectId).tasks : [];
      return timerStore.list().map(({ id: _id, ...rest }) => ({
        ...rest,
        taskTitle: rest.taskId ? tasks.find((x) => x.id === rest.taskId)?.title : undefined,
      }));
    }
  );

  // --- Multi-agent (agent pool): the Agents panel (pool + presets editor) ---

  // The full agent pool (agents + sampling presets) for the Agents panel.
  ipcMain.handle('agent:list', () => agentStore.getPool());

  // Insert or update an agent in the pool (matched by name). Returns the
  // updated pool so the panel can re-render. Item 30: emit `agent-updated` so
  // every open chat view re-renders its avatars (retroactive portraits).
  ipcMain.handle('agent:save', (_e, agent: AgentDefinition) => {
    const pool = agentStore.upsert(agent);
    const saved = pool.agents.find((a) => a.name === agent?.name);
    if (saved) emit({ type: 'agent-updated', agent: saved });
    return pool;
  });

  // Remove an agent from the pool by name. Returns the updated pool.
  ipcMain.handle('agent:remove', (_e, name: string) => {
    const removed = agentStore.get(String(name ?? ''));
    const pool = agentStore.remove(String(name ?? ''));
    if (removed) emit({ type: 'agent-updated', agent: { ...removed, avatar: undefined, avatarPath: undefined } });
    return pool;
  });

  // The sampling presets for the presets editor. ST rework (spec A.5): the
  // unified PresetStore (presets.json) is the source of truth — agents.json
  // is retired by the migration, so the legacy pool presets are only a
  // fallback for pre-migration installs.
  ipcMain.handle('preset:list', (): SamplingPreset[] => {
    const mine = presetStore.load();
    if (mine.length) return mine;
    return agentStore.getPresets();
  });

  // Insert or update a sampling preset (matched by name). Returns the updated
  // list (the panel re-renders both the presets and the characters' picks).
  ipcMain.handle('preset:save', (_e, preset: SamplingPreset) => {
    const list = presetStore.upsert(preset);
    // The renderer's agent-updated handler refreshes the Agents panel (which
    // now also owns the presets section).
    emit({ type: 'agent-updated', agent: { name: preset.name, persona: '', spawnable: true } });
    return list;
  });

  // Remove a sampling preset by name. Returns the updated list.
  ipcMain.handle('preset:remove', (_e, name: string) => {
    const list = presetStore.remove(String(name ?? ''));
    emit({ type: 'agent-updated', agent: { name, persona: '', spawnable: true } });
    return list;
  });

  // ST rework (Fix 4): import a character card from an external chara_card_v2
  // JSON file. Returns the parsed card + its suggested name so the renderer
  // can create/rename it in the unified store via characters:upsert.
  ipcMain.handle('characters:import-file', async (): Promise<{ ok: boolean; canceled?: boolean; card?: CharacterCard | null; path?: string; message?: string }> => {
    const res = await dialog.showOpenDialog({
      title: 'Import a character card',
      filters: [{ name: 'Character card (JSON)', extensions: ['json'] }],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    const p = res.filePaths[0];
    try {
      const card = loadCharacterCard(p);
      if (!card) return { ok: false, message: 'That file is not a valid character card (chara_card_v2 JSON).' };
      return { ok: true, card, path: p };
    } catch (e) {
      return { ok: false, message: `Could not read the file: ${(e as Error).message}` };
    }
  });

  // ST rework (Fix 4): export a character record to a chara_card_v2 JSON file.
  ipcMain.handle(
    'characters:export-file',
    async (_e, p: { name: string }): Promise<{ ok: boolean; canceled?: boolean; path?: string; message?: string }> => {
      const rec = characterStore.get(String(p?.name ?? ''));
      if (!rec) return { ok: false, message: `Unknown character "${p?.name}".` };
      const res = await dialog.showSaveDialog({
        title: `Export character "${rec.card.name}"`,
        defaultPath: `${String(p.name).replace(/[^\w.-]+/g, '_')}.json`,
        filters: [{ name: 'Character card (JSON)', extensions: ['json'] }],
      });
      if (res.canceled || !res.filePath) return { ok: false, canceled: true };
      saveCharacterCard(res.filePath, rec.card);
      return { ok: true, path: res.filePath };
    },
  );

  // --- Phase 4 (Subtask 5): file attachments + external links ---

  // Open the native file picker, process each selected file, and return
  // metadata (images get a data-URL preview; failures carry an `error`).
  // Item 6 + 11: routed through processUserFiles (same pipeline as drag &
  // drop, with dedup + chat-record of name + path).
  ipcMain.handle('attachments:pick', async (_e, chatId?: string): Promise<AttachmentInfo[]> => {
    const res = await dialog.showOpenDialog(win!, {
      title: 'Attach files',
      properties: ['openFile', 'multiSelections'],
    });
    if (res.canceled || res.filePaths.length === 0) return [];
    // D1: record the attachments in the chat the picker was opened from.
    const target = (chatId ? chatStore.loadChat(String(chatId)) : null) ?? currentChat;
    return processUserFiles(target?.id ?? '', res.filePaths);
  });

  // Item 6: drag & drop files onto the chat. The renderer resolves each
  // dropped File to a path (webUtils.getPathForFile) and sends the paths.
  // Same pipeline as pick (processUserFiles: dedup + name + path + durable
  // copy). Returns the AttachmentInfo[] for the pending chip area.
  ipcMain.handle('attachments:drop', async (_e, filePaths: string[], chatId?: string): Promise<AttachmentInfo[]> => {
    if (!Array.isArray(filePaths) || filePaths.length === 0) return [];
    const target = (chatId ? chatStore.loadChat(String(chatId)) : null) ?? currentChat;
    return processUserFiles(target?.id ?? '', filePaths);
  });

  // Remove a picked-but-unsent attachment (the chip's ✕ button).
  ipcMain.handle('attachments:remove', (_e, id: string) => {
    removeAttachment(id);
    return true;
  });

  // process pasted clipboard content (an image data URL or a file
  // path) through the same pipeline as a picked file, and return metadata.
  // Item 11: file pastes go through processUserFiles (dedup + chat record);
  // image pastes (no path) are recorded in the chat by name + size.
  ipcMain.handle(
    'attachments:paste',
    async (
      _e,
      payload: { type: 'image'; dataUrl: string; name?: string } | { type: 'file'; path: string },
      chatId?: string
    ): Promise<AttachmentInfo> => {
      const target = (chatId ? chatStore.loadChat(String(chatId)) : null) ?? currentChat;
      if (payload.type === 'file') {
        const [info] = await processUserFiles(target?.id ?? '', [payload.path]);
        return info;
      }
      const info = await processPastedContent(payload);
      if (!info.error && target) {
        addChatAttachment(target.id, { id: info.id, name: info.name, kind: info.kind, size: info.size });
      }
      return info;
    }
  );

  // --- Phase 5 (Subtask 6): context panel (list / remove / settings) ---

  // List the items currently in the conversation context (for the panel).
  // Item 21: strictly per-chat — the store is global (attachments.ts) but the
  // result is filtered to the requesting chat (falls back to the active chat
  // when no chatId is passed, e.g. a stale renderer call).
  ipcMain.handle('context:list', (_e, chatId?: string) => {
    const target = (chatId ? chatStore.loadChat(String(chatId)) : null) ?? currentChat;
    return listContextItems(target?.id);
  });

  // Remove a context item (the panel's ✕ button). Replaces its parts in the
  // agent's history with a placeholder and emits a 'context-usage' update.
  ipcMain.handle('context:remove', (_e, id: string, chatId?: string) => {
    const target = (chatId ? chatStore.loadChat(String(chatId)) : null) ?? currentChat;
    if (!target) return false;
    const rt = chatRuntimes.get(target.id);
    return rt ? rt.removeContextItem(id) : false;
  });

  // Phase 2: the context auto-limit settings moved to the settings
  // window (Context section), which uses the generic config:get / config:set
  // IPC. The dedicated context:getSettings / context:saveSettings handlers
  // (used by the old Context-panel form) are removed.

  // --- Memory graph panel (item 36: per-agent scopes + 'global') ---
  // The panel fetches a scope's graph, edits/deletes memories, and refreshes.
  // Every handler takes an optional scope (defaulting to 'global' for stale
  // callers) and returns structured results (never throw) so the UI can show
  // a friendly message when a scope's server is down or lacks usable tools.

  // The selectable scopes ('global' + every agent in the pool).
  ipcMain.handle('memory:scopes', (): string[] => memoryManager.listScopes());

  // The full graph of a scope (nodes + edges), or a clear status when its
  // server is not connected / has no usable tools.
  ipcMain.handle('memory:graph', (_e, scope?: string) => {
    const s = normalizeMemoryScope(scope);
    return memoryManager.getGraph(s);
  });

  // memory:refresh is an explicit re-fetch (same as memory:graph); the panel
  // calls it from its Refresh button and after edits.
  ipcMain.handle('memory:refresh', (_e, scope?: string) => {
    const s = normalizeMemoryScope(scope);
    return memoryManager.getGraph(s);
  });

  // --- MCP servers panel: read-only status of the internal host + external
  // servers (no connection logic is touched — this only reads cached state).
  ipcMain.handle('mcp:status', () => {
    const cfg = loadConfig();
    return {
      servers: [mcpHost.getStatus(), ...mcp.getStatus()],
      internalUrl: mcpHost.endpoint,
      internalTokenMasked: mcpHost.maskedToken,
      internalEnabled: cfg.mcpHost.enabled,
    };
  });

  // Update a memory's text in a scope (id = entity name). Returns { ok, message }.
  ipcMain.handle('memory:update', (_e, id: string, newText: string, scope?: string) => {
    return memoryManager.update(normalizeMemoryScope(scope), String(id ?? ''), String(newText ?? ''));
  });

  // Delete a memory from a scope (id = entity name). Returns { ok, message }.
  ipcMain.handle('memory:delete', (_e, id: string, scope?: string) => {
    return memoryManager.delete(normalizeMemoryScope(scope), String(id ?? ''));
  });

  // --- Settings overlay: generic config get/set (persisted to config.json) ---

  // The full current config (the renderer reads ui.* for the Settings overlay).
  ipcMain.handle('config:get', () => loadConfig());

  // Item 11/19: the full tool list (name + description + gated flag) for the
  // per-agent allowed-tools checklist and auto-approved tree in the character
  // card. `gated` = registry approval 'gated' (the generic "Run tool" prompt);
  // self-gated tools (read_chat, agent_spawn, …) are flagged false — they gate
  // themselves with a richer prompt kind.
  ipcMain.handle('tools:list', (): ToolInfo[] =>
    registry.list().map((t) => ({ name: t.name, description: t.description, gated: t.approval === 'gated' }))
  );

  // Item 11: the default subagent toolset — what an agent WITHOUT an explicit
  // allowedTools actually gets (multi-agent.ts filters from it). The renderer
  // uses this to pre-check the checklist for such agents so the tree reflects
  // reality; unchecking everything still saves as "no explicit list" (default).
  ipcMain.handle('tools:defaults', (): string[] => [...SUBAGENT_DEFAULT_TOOLS]);

  // Phase 2: the provider presets (for the LLM provider dropdown).
  // Single source of truth is PROVIDERS in providers.ts.
  ipcMain.handle('providers:list', () =>
    PROVIDERS.map((p) => ({ id: p.id, displayName: p.displayName, defaultBaseUrl: p.defaultBaseUrl }))
  );
  // OpenAI-compatible model listing for the settings window's "Load models"
  // button (works against any local server: LM Studio, Ollama, Unsloth…).
  // Accepts an optional override so the settings UI can probe UNSAVED form
  // values without persisting them. The llm section is merged (not replaced)
  // so fields the form doesn't expose (e.g. model) survive the probe.
  ipcMain.handle('llm:models', async (_e, override?: Partial<AppConfig>) => {
    const base = loadConfig();
    if (!override) return listModels(base);
    const merged = { ...base, ...override } as AppConfig;
    if (override.llm && base.llm) merged.llm = { ...base.llm, ...override.llm };
    return listModels(merged);
  });

  // Phase 2: the settings window's "Re-open setup wizard" button.
  // Focuses the main window and tells its renderer to open the setup view
  // (the same channel the first-run nag uses).
  ipcMain.handle('setup:reopen', () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.send('setup:first-run');
    }
    return true;
  });

  // Merge a partial config update into the current config and persist it.
  // Only plain-object values are merged (arrays/scalars replace), so the
  // renderer can send e.g. { ui: { thinkingDisplay: 'window' } }.
  ipcMain.handle('config:set', (_e, patch: Record<string, unknown>) => {
    const cfg = loadConfig();
    const merged = deepMerge(cfg, patch);
    const ok = saveConfig(merged);
    // Phase 2: broadcast the change so the main window can live-apply
    // UI/speech settings that were edited in the settings window (the agent +
    // LLMClient already re-read the config fresh, so they need no signal).
    if (ok && win && !win.isDestroyed()) {
      win.webContents.send('config:changed', merged);
    }
    return ok;
  });

  // "Reset to default settings" (settings window). Restores config.json to the
  // brand-new-install defaults, re-seeds agents.json to the default pool, and
  // clears the generated task lists. User data (chats, character cards,
  // attachments, memory, skills, permissions) is PRESERVED — the settings
  // window's confirmation dialog states this explicitly. The main window is
  // told to reload its config so the reset applies live.
  ipcMain.handle('config:reset', () => {
    const ok = resetConfigToDefaults();
    if (ok) {
      agentStore.resetToDefaults();
      try {
        fs.rmSync(Storage.tasksDir, { recursive: true, force: true });
        fs.mkdirSync(Storage.tasksDir, { recursive: true });
      } catch (e) {
        console.warn('[config:reset] could not clear tasks dir:', (e as Error).message);
      }
      const fresh = loadConfig();
      if (win && !win.isDestroyed()) {
        win.webContents.send('config:changed', fresh);
      }
    }
    return ok;
  });

  // --- Speech (STT + TTS): local-first (whisper.cpp / piper), OpenAI optional ---

  // STT: the renderer records audio (MediaRecorder) and sends it as base64.
  // Main writes it to a temp file, transcribes it (whisper.cpp or OpenAI),
  // and returns the text. The temp file is always cleaned up.
  ipcMain.handle('speech:transcribe', async (_e, payload: { base64: string; mime?: string }) => {
    const b64 = typeof payload?.base64 === 'string' ? payload.base64 : '';
    if (!b64) return { ok: false, error: 'No audio received.' };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-stt-'));
    const ext =
      (payload?.mime ?? '').includes('wav') ? 'wav' :
      (payload?.mime ?? '').includes('mp4') || (payload?.mime ?? '').includes('aac') ? 'm4a' : 'webm';
    const audioPath = path.join(dir, `recording.${ext}`);
    try {
      fs.writeFileSync(audioPath, Buffer.from(b64, 'base64'));
      return await transcribeAudio(loadConfig(), audioPath);
    } catch (e: any) {
      return { ok: false, error: `Transcription failed: ${e?.message ?? e}` };
    } finally {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  // TTS: synthesize text to audio (piper or OpenAI) and return a data URL.
  // Fix 4: an optional per-agent/per-character voice override is threaded in —
  // main resolves the chain (override → speech.tts.defaultVoice → provider fallback).
  ipcMain.handle('speech:synthesize', async (_e, text: string, voice?: string) => {
    try {
      return await synthesizeSpeech(loadConfig(), String(text ?? ''), typeof voice === 'string' ? voice : undefined);
    } catch (e: any) {
      return { ok: false, error: `Synthesis failed: ${e?.message ?? e}` };
    }
  });

  // Fix 4: the voices available for the configured TTS provider (Settings +
  // character editor selectors).
  ipcMain.handle('speech:voices', (): string[] => listAvailableVoices(loadConfig()));

  // Speech status for the Settings overlay (provider + ready + detail).
  ipcMain.handle('speech:status', () => getSpeechStatus(loadConfig()));

  // Open a URL in the system's default browser (chat links). Never navigates
  // the app window; only http/https are allowed.
  ipcMain.handle('shell:open-external', (_e, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return true;
  });

  // Phase 0: the renderer replies with a string decision ('allow' | 'deny' |
  // 'always' | 'never') + the terminal approval rework's optional payload
  // (ruleIndices — which proposed rules the user checked; reason — the Never
  // reason). For TERMINAL prompts the decision routes through the approval
  // service (it saves the checked rules and builds the spec's outcome); for
  // everything else the gate resolves directly (legacy rememberKey path).
  ipcMain.handle(
    'approval:respond',
    (_e, id: string, decision: ApprovalDecision, payload?: { ruleIndices?: number[]; reason?: string }) => {
      const pending = gate.listPending().find((r) => r.id === id);
      if (pending?.terminalInfo) {
        // Terminal live prompt — the service owns the four-button semantics.
        const final = terminalApproval.respondToPrompt(pending, decision, payload);
        // A terminal 'always' must NOT persist the legacy rememberKey (the
        // rule was saved by the service instead) — the request carries no
        // rememberKey anyway, but be explicit for safety.
        if (final.decision === 'always') delete final.rememberKey;
        return gate.respond(id, final);
      }
      gate.respond(id, { decision });
      return true;
    }
  );

  // D9 (item 27): the renderer's approval banner pauses its countdown while
  // hovered. These forward to the PermissionGate so the MAIN-side timer (the
  // authoritative one — it auto-denies on expiry) is paused/resumed in lockstep
  // with the renderer's mirrored display. No-op when the id is unknown or not
  // currently counting (indefinite wait / already resolved).
  ipcMain.handle('approval:pause', (_e, id: string) => {
    return gate.pause(String(id ?? ''));
  });
  ipcMain.handle('approval:resume', (_e, id: string) => {
    return gate.resume(String(id ?? ''));
  });

  // --- Terminal approval rework (spec §5/§6): pending approvals + command rules ---
  // The pending-approvals IPC the UI subtask drives: list (optionally scoped
  // to one chat), get one record, and resolve (the four buttons on a DEFERRED
  // request — Allow/Always grant a one-time permission + wake the agent, Deny
  // wakes with the denial, Never saves the rule + wakes with the blocked msg).

  /** List deferred (pending) approval requests, oldest first. */
  ipcMain.handle('pending-approvals:list', (_e, chatId?: string) => {
    const cid = chatId ? String(chatId) : undefined;
    const items = cid
      ? pendingApprovals.listPendingForChat(cid)
      : pendingApprovals.listPending();
    return items.map((r) => ({
      id: r.id,
      chatId: r.chatId,
      tool: r.tool,
      args: r.args,
      cwd: r.cwd,
      agentName: r.agentName,
      command: r.command,
      proposedRules: r.proposedRules,
      created: r.created,
      status: r.status,
      reason: r.reason,
      resolvedAt: r.resolvedAt,
    }));
  });

  /** Get one pending-approval record by id (any status). */
  ipcMain.handle('pending-approvals:get', (_e, id: string) => {
    const r = pendingApprovals.get(String(id ?? ''));
    if (!r) return null;
    return {
      id: r.id,
      chatId: r.chatId,
      tool: r.tool,
      args: r.args,
      cwd: r.cwd,
      agentName: r.agentName,
      command: r.command,
      proposedRules: r.proposedRules,
      created: r.created,
      status: r.status,
      reason: r.reason,
      resolvedAt: r.resolvedAt,
    };
  });

  /**
   * Answer a DEFERRED request (the four buttons). decision: 'allow' | 'always'
   * | 'deny' | 'never'; payload: ruleIndices (checked proposed rules) +
   * reason (Never). Returns false when the id is unknown / already resolved.
   */
  ipcMain.handle(
    'pending-approvals:resolve',
    (_e, id: string, decision: 'allow' | 'always' | 'deny' | 'never', payload?: { ruleIndices?: number[]; reason?: string }) => {
      return terminalApproval.resolveDeferred(String(id ?? ''), decision, payload);
    }
  );

  // The command-rule IPC the settings UI drives: list the persisted ALWAYS /
  // NEVER rules, add (tokens editable before saving), remove.
  ipcMain.handle('command-rules:list', () => commandRules.list());

  ipcMain.handle(
    'command-rules:add',
    (_e, rule: { type: 'always' | 'never'; tokens: string[]; reason?: string }) => {
      if (!rule || rule.type !== 'always' && rule.type !== 'never') return null;
      const tokens = Array.isArray(rule.tokens) ? rule.tokens.map((t) => String(t)) : [];
      if (tokens.length === 0) return null;
      const stored = commandRules.add({
        tool: 'terminal',
        type: rule.type,
        tokens,
        ...(typeof rule.reason === 'string' && rule.reason.trim() ? { reason: rule.reason.trim() } : {}),
      });
      emit({ type: 'command-rules-changed' });
      return stored;
    }
  );

  ipcMain.handle(
    'command-rules:remove',
    (_e, type: 'always' | 'never', tokens: string[]) => {
      if (type !== 'always' && type !== 'never') return false;
      const removed = commandRules.remove('terminal', type, Array.isArray(tokens) ? tokens.map((t) => String(t)) : []);
      if (removed) emit({ type: 'command-rules-changed' });
      return removed;
    }
  );

  // D10: the per-tab Stop button stops THIS chat's runtime + every subagent
  // runtime spawned from it (NOT the global emergency stop — background chats
  // keep running). The global hotkey path still uses emergencyStop.stop().
  ipcMain.handle('agent:interrupt', (_e, chatId?: string) => {
    const target = chatId ? String(chatId) : currentChat?.id ?? '';
    if (!target) return true;
    // Resolve the spawned (group) chats owned by this chat so they stop too.
    const spawned = chatStore
      .listChats()
      .filter((c) => c.spawnedBy === target)
      .map((c) => c.id);
    chatRuntimes.stopChat(target, spawned);
    return true;
  });

  // --- Phase 2: busy-state flow (interrupt / queue) ---
  // The renderer shows a busy prompt when a message is sent mid-task and
  // calls one of these. None of them block the agent loop: the current task
  // keeps running while the user decides.

  // Interrupt the running task (preserving or discarding the partial
  // response) and run the new message. D7/D1: keyed by the chatId the busy
  // prompt belongs to — never the "active" chat.
  ipcMain.handle('task:interrupt-and-run', (_e, message: string, preserve: boolean, chatId?: string) => {
    const target = (chatId ? String(chatId) : currentChat?.id ?? '');
    void chatRuntimes.interruptAndRun(target, message, !!preserve);
    return true;
  });

  // Queue the message to run after the current task finishes. D7/D1: keyed by
  // chatId.
  ipcMain.handle('task:queue', (_e, message: string, chatId?: string) => {
    const target = (chatId ? String(chatId) : currentChat?.id ?? '');
    chatRuntimes.queueMessage(target, message);
    return true;
  });

  // Cancel a queued message by id. D7/D1: keyed by chatId.
  ipcMain.handle('task:queue-cancel', (_e, id: string, chatId?: string) => {
    const target = (chatId ? String(chatId) : currentChat?.id ?? '');
    return chatRuntimes.cancelQueued(target, id);
  });

  // M8: the renderer queries the persona on startup (name for the title,
  // first_mes for the opening chat bubble).
  ipcMain.handle('persona:get', (): PersonaSummary | null => getPersonaSummary(characterCard));

  // --- ST-style rework: unified character store (characters:list/get/upsert/
  // remove/rename) + per-chat main-character switch. The legacy single-card
  // editor below stays for pre-migration cards; the Characters panel uses these. ---

  ipcMain.handle('characters:list', (): CharacterSummary[] => characterStore.list());

  ipcMain.handle('characters:get', (_e, p: { name: string }): CharacterRecord | null =>
    characterStore.get(p?.name ?? '')
  );

  ipcMain.handle(
    'characters:upsert',
    (_e, p: { record: CharacterRecord }): { ok: boolean; message?: string } => {
      const rec = characterStore.upsert(p?.record ?? ({} as CharacterRecord));
      if (!rec) return { ok: false, message: 'Invalid character (bad name or write error).' };
      emit({ type: 'character-updated', name: rec.name });
      return { ok: true };
    }
  );

  ipcMain.handle('characters:remove', (_e, p: { name: string }) => {
    const res = characterStore.remove(p?.name ?? '');
    emit({ type: 'character-removed', name: p?.name ?? '', referencedBy: res.referencedBy });
    return res;
  });

  ipcMain.handle('characters:rename', (_e, p: { oldName: string; newName: string }): boolean => {
    const ok = characterStore.rename(p?.oldName ?? '', p?.newName ?? '');
    if (ok) {
      emit({ type: 'character-updated', name: p.newName });
      // Chats that referenced the old name were rewritten on disk; refresh any
      // open views of them.
      for (const chatId of characterStore.chatsReferencing(p.newName)) {
        emit({ type: 'group-updated', chatId });
      }
    }
    return ok;
  });

  // Switch a chat's main character (the per-chat selector). Returns the
  // updated chat, or null when the chat/character is unknown.
  ipcMain.handle(
    'chat:set-character',
    (_e, p: { chatId: string; name: string }): ChatMeta | null => setChatCharacter(p?.chatId ?? '', p?.name ?? '')
  );

  // --- Character card editor panel (view/edit/save/reload the card) ---

  // The card's file path (absolute, resolved) + whether a card is currently
  // loaded. The panel shows this so the user knows which file is in use.
  ipcMain.handle('character:info', () => {
    const resolved = resolveCardPath();
    return {
      path: resolved,
      configured: !!resolved,
      loaded: !!characterCard,
    };
  });

  // The full normalized card (all editable fields) for the panel's form.
  ipcMain.handle('character:get', (): CharacterCard | null => characterCard);

  // Save the edited card to the configured file path, then re-render the
  // persona block so the change applies to the NEXT task (live, no restart).
  // If no card path is configured, the save is rejected (the panel shows a
  // message telling the user to set characterCardPath in config.json).
  ipcMain.handle('character:save', (_e, card: CharacterCard) => {
    const resolved = resolveCardPath();
    if (!resolved) {
      return { ok: false, message: 'No characterCardPath configured — set it in config.json first.' };
    }
    if (!card || typeof card !== 'object') {
      return { ok: false, message: 'Invalid card data.' };
    }
    const ok = saveCharacterCard(resolved, card);
    if (!ok) {
      return { ok: false, message: `Failed to write ${resolved}.` };
    }
    // Re-read from disk (single source of truth) and re-render the persona
    // block so the next task picks up the new system prompt immediately.
    reloadPersonality();
    // Update the window title if the name changed.
    const persona = getPersonaSummary(characterCard);
    if (persona?.name) win?.setTitle(`Assistant — ${persona.name}`);
    return { ok: true, message: `Saved to ${resolved} — active for the next message.` };
  });

  // Re-read the card from disk (the panel's Reload button). Discards any
  // unsaved edits in the form and re-renders the persona block.
  ipcMain.handle('character:reload', () => {
    const card = reloadPersonality();
    const persona = getPersonaSummary(card);
    if (persona?.name) win?.setTitle(`Assistant — ${persona.name}`);
    return { ok: true, card };
  });

  // Open a native file picker to choose a character card file, then persist
  // the choice to config.json (characterCardPath) and reload it live.
  ipcMain.handle('character:pick-path', async () => {
    const res = await dialog.showOpenDialog(win!, {
      title: 'Choose a character card file',
      properties: ['openFile'],
      filters: [{ name: 'Character card', extensions: ['json'] }],
    });
    if (res.canceled || res.filePaths.length === 0) return { ok: false, canceled: true };
    const chosen = res.filePaths[0];
    const cfg = loadConfig();
    cfg.characterCardPath = chosen;
    const saved = saveConfig(cfg);
    if (!saved) return { ok: false, message: 'Failed to save config.json.' };
    const card = reloadPersonality();
    const persona = getPersonaSummary(card);
    if (persona?.name) win?.setTitle(`Assistant — ${persona.name}`);
    return { ok: true, path: chosen, card };
  });

  // --- Profile pictures (avatars) ---
  // Open a native image file picker, read the file, and return it as a data
  // URL (capped at ~2MB). The renderer stores it in config via config:set.
  const MAX_AVATAR_BYTES = 2 * 1024 * 1024; // ~2MB
  ipcMain.handle('avatar:pick', async () => {
    const res = await dialog.showOpenDialog(win!, {
      title: 'Choose an avatar image',
      properties: ['openFile'],
      filters: [
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'] },
      ],
    });
    if (res.canceled || res.filePaths.length === 0) return { ok: false, canceled: true };
    const file = res.filePaths[0];
    try {
      const buf = fs.readFileSync(file);
      if (buf.length > MAX_AVATAR_BYTES) {
        return { ok: false, message: `Image is ${(buf.length / 1024 / 1024).toFixed(1)}MB — the limit is ~2MB.` };
      }
      const ext = path.extname(file).toLowerCase().replace('.', '') || 'png';
      const mime =
        ext === 'jpg' ? 'image/jpeg' :
        ext === 'svg' ? 'image/svg+xml' :
        `image/${ext}`;
      const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
      return { ok: true, dataUrl, name: path.basename(file) };
    } catch (e: any) {
      return { ok: false, message: `Could not read ${file}: ${e?.message ?? e}` };
    }
  });

  // Item 30: the character-card avatar picker. Opens a native image dialog and
  // returns the file as a data URL (capped at ~2MB) + its absolute path, so the
  // renderer can store `avatar` (data URL) + `avatarPath` on the agent via the
  // existing agent:save IPC. Avatar editing lives ONLY in the character card —
  // this is the single entry point.
  ipcMain.handle('agent:pick-avatar', async () => {
    const res = await dialog.showOpenDialog(win!, {
      title: 'Choose an avatar image',
      properties: ['openFile'],
      filters: [
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'] },
      ],
    });
    if (res.canceled || res.filePaths.length === 0) return { ok: false, canceled: true };
    const file = res.filePaths[0];
    try {
      const buf = fs.readFileSync(file);
      if (buf.length > MAX_AVATAR_BYTES) {
        return { ok: false, message: `Image is ${(buf.length / 1024 / 1024).toFixed(1)}MB — the limit is ~2MB.` };
      }
      const ext = path.extname(file).toLowerCase().replace('.', '') || 'png';
      const mime =
        ext === 'jpg' ? 'image/jpeg' :
        ext === 'svg' ? 'image/svg+xml' :
        `image/${ext}`;
      return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}`, path: file, name: path.basename(file) };
    } catch (e: any) {
      return { ok: false, message: `Could not read ${file}: ${e?.message ?? e}` };
    }
  });

  // --- M2: terminal (PTY) IPC ---
  ipcMain.handle('pty:create', (_e, id: string, cwd?: string) => {
    if (!pty.has(id)) pty.createSession(id, cwd);
    return true;
  });

  ipcMain.handle('pty:write', (_e, id: string, data: string) => {
    if (pty.has(id)) pty.write(id, data);
    return true;
  });

  ipcMain.handle('pty:resize', (_e, id: string, cols: number, rows: number) => {
    pty.resize(id, cols, rows);
    return true;
  });

  ipcMain.handle('pty:kill', (_e, id: string) => {
    pty.kill(id);
    return true;
  });

  ipcMain.handle('pty:list', (): PtySessionInfo[] => pty.list());

  // --- M9: Wayland setup/onboarding IPC ---
  ipcMain.handle('setup:check', (): SetupReport => runSetupChecks(display));

  ipcMain.handle('setup:open-terminal', (_e, command: string): string => {
    const cmd = typeof command === 'string' ? command.trim() : '';
    if (!cmd) return '';
    return openTerminalWithCommand(cmd);
  });

  ipcMain.handle('setup:is-first-run', (): boolean => isFirstRun());

  ipcMain.handle('setup:mark-done', (): boolean => {
    markSetupDone();
    return true;
  });

  // Phase 8: the first-run wizard runs a setup script (wayland /
  // speech) in 'install' or 'verify' mode and returns the structured result.
  // The wizard gates the install runs itself (via the PermissionGate, kind
  // 'setup') before calling this — this handler is the runner only.
  ipcMain.handle(
    'setup:run',
    async (_e, target: SetupTarget, mode: SetupMode) => {
      const bad = (summary: string) => ({
        target: String(target),
        mode: String(mode),
        script: '',
        ok: false,
        status: 'fail' as const,
        summary,
        details: [] as string[],
        output: '',
        exitCode: null,
        timedOut: false,
        durationMs: 0,
      });
      if (target !== 'wayland' && target !== 'speech') {
        return bad(`Unknown setup target: ${target}`);
      }
      if (mode !== 'install' && mode !== 'verify') {
        return bad(`Unknown setup mode: ${mode}`);
      }
      return runSetupScript(target, mode);
    }
  );

  // Phase 8: the first-run wizard asks the PermissionGate for a
  // 'setup' decision before running an install script. This routes the
  // renderer-initiated request through the SAME gate the agent uses, so the
  // approval banner is shown, a remembered 'always' (per target) resolves
  // with no prompt, and 'always' is persisted to permissions.json.
  ipcMain.handle(
    'setup:request-approval',
    async (_e, req: PermissionRequest): Promise<ApprovalDecision> => {
      // D9 (item 27): wait resolved inside the gate (global default — the
      // wizard's request carries no approval_wait_seconds).
      const d = await gate.request(req);
      return d.decision;
    }
  );

  // Phase 3: the renderer reports panel visibility so the Window
  // menu's checkable "Toggle <Panel>" items stay in sync. The renderer sends
  // this after init and after every hide/show/dock/float/reset.
  ipcMain.on('panel:visibility', (_e, map: Record<string, boolean>) => {
    setPanelVisibility(map || {});
  });

  createWindow();

  // Phase 0: build the native application menu (File / Edit / View / Window).
  // The settings window and the docking show/hide come in
  // later phases; for now the menu items are wired to graceful no-ops / IPC
  // that the later phases will fully implement.
  buildAppMenu({
    onOpenSettings: () => {
      // Phase 2: open (or focus) the real settings window.
      openSettingsWindow();
    },
    onTogglePanel: (panelId: string) => {
      // Phase 3: the renderer toggles the panel via
      // Panels.hide/show and reports the new visibility back (panel:visibility),
      // which updates the menu checkmark.
      win?.webContents.send('panel:toggle', { panelId });
    },
    panelIds: DEFAULT_PANEL_IDS,
    onNewChat: () => {
      // Phase 5: start a fresh chat (new ChatMeta + cleared history).
      startNewChat();
    },
    onOpenChat: () => {
      // Phase 5: show the chat list in the renderer.
      win?.webContents.send('chat:show-list');
    },
    onResetLayout: () => {
      // Delegate to the docking manager's resetLayout (already implemented).
      win?.webContents.send('panel:reset-layout');
    },
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
})
  // A synchronous throw anywhere in the startup body (e.g. createAgent,
  // emergencyStop.register) would otherwise be an unhandled rejection.
  .catch((e) => {
    console.error('[startup] app.whenReady() failed:', e);
    try {
      emit({ type: 'log', level: 'error', message: `Startup failed: ${e?.message ?? e}` });
    } catch {
      /* window may not exist yet */
    }
  });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// M4: release the global hotkey on quit.
// D1: there can be MANY running chats, so on quit we flush EVERY runtime's
// save chain (not just the active chat's). The flush is async, so the first
// will-quit defers the real cleanup + re-quit until it completes (bounded by
// a 1.5 s timeout so a stuck write can never wedge shutdown).
let flushingOnQuit = false;
function doQuitCleanup(): void {
  // Timers: stop all pending timers (they are persisted, so they re-arm on the
  // next start; a timer due while closed will fire promptly then).
  timerStore.stop();
  // Terminal approval rework: stop the pending-approvals expiry sweep
  // (deferred requests are persisted, so they survive the restart).
  terminalApproval.stop();
  // Phase 2: allow the settings window to really close on quit
  // (its close handler otherwise hides it).
  setSettingsQuitting();
  emergencyStop.unregister();
  // Item 36: snapshot every live memory scope to disk, then close the
  // per-scope dedicated server processes (the shared one is closed below).
  void memoryManager.shutdown();
  // M6: shut down all MCP server child processes.
  void mcp.shutdown();
  // M7: shut down the MCP host (close the local HTTP endpoint).
  void mcpHost.shutdown();
}
app.on('will-quit', (event) => {
  if (flushingOnQuit) {
    // Second pass: the re-quit below is being processed — finish cleanup and
    // let Electron exit.
    doQuitCleanup();
    return;
  }
  flushingOnQuit = true;
  event.preventDefault();
  const timeout = new Promise<void>((resolve) => setTimeout(resolve, 1500));
  void Promise.race([chatRuntimes.flushAllSaves(), timeout]).finally(() => {
    doQuitCleanup();
    // Launch-shell: the app is really quitting now (flush done, first cleanup
    // done). Close the launching terminal SYNCHRONOUSLY — a timer can never
    // be relied on here: once Electron's native shutdown proceeds, the process
    // exits without running pending Node timers (verified by repro), and
    // Chromium may also defer/swallow the re-quit below, so the second
    // will-quit is not a safe place for this. signalLaunchShell() prefers an
    // emulator-aware D-Bus window close (Konsole/GNOME Terminal) over SIGHUP —
    // a signal-killed shell exits non-zero and Konsole keeps "crashed" tabs
    // open, so SIGHUP alone never closed the window on the user's real system.
    // It also swallows the SIGHUP that closing the terminal sends us
    // mid-teardown, and it is idempotent + guarded — never affects the quit.
    signalLaunchShell();
    app.quit();
  });
});
