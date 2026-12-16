// Multi-agent (Phase 3): the turn-protocol runtime for spawned (group) chats.
//
// A spawned chat has three participants — the user, the main agent, and a
// subagent — and shares the main chat's task list (projectId). The
// MultiAgentManager owns the turn protocol for each spawned chat:
//
//   1. User posts → floor goes to the user, ping-pong resets. Routing: in a
//      spawned chat the user's message goes to the SUBAGENT unless the user
//      names the main agent (detected by name in the text) — then the main
//      agent responds.
//   2. Agent turn = load the shared chat history → runTurn(queryHint) → merge
//      the new messages back. The agent outputs exactly `[PASS]` to pass (a
//      pass is logged, NOT merged as a normal message). Anything else is a
//      real post (increments ping-pong UNLESS a task changed during the turn).
//   3. After an agent posts, the OTHER agents get the floor in fixed order.
//      When all agents pass, the floor returns to the user.
//   4. Ping-pong guard: cap consecutive agent→agent exchanges without user
//      input or task progress at config multiAgent.pingPongCap (default 5);
//      when hit, yield the floor to the user (system notice).
//   5. User preempts everything: at every turn boundary the manager checks for
//      a pending user message; if present, it stops the agent loop and routes
//      to the user first.
//   6. Silence is not passing: only an explicit `[PASS]` passes. A stall (no
//      output / step exhaustion / error) hits the failure path.
//   7. Failure path (no silent deaths): if a subagent dies, stalls, or
//      exhausts its budget without task_done, the manager marks the task
//      `blocked`, injects a partial REPORT (Status: failed) into the main
//      chat, posts a system notice in both chats, closes the spawned chat,
//      and nothing hangs.
//
// Per-agent runtime: each agent in a chat is a distinct Agent instance. The
// main agent holds one instance per chat it participates in (the REPORT
// bridges chats); subagents get their own instance with their persona, model
// + sampling preset (LLMOverrides), a filtered toolset (SUBAGENT_DEFAULT_
// TOOLS — no terminal/mouse/screenshot), and subagentMaxSteps (15) as the step
// budget. The main agent keeps its full toolset and maxSteps (25).

import { Agent } from './agent';
import { AimState } from './aim/state';
import { AgentStore, SUBAGENT_DEFAULT_TOOLS } from './agents';
import { ChatStore } from './chat-store';
import { CharacterStore, PresetStore } from './characters';
import { TaskStore } from './tasks';
import { LLMClient, LLMOverrides } from './llm';
import { ToolRegistry } from './registry';
import { AppConfig } from './config';
import { createTaskTools } from './tools/tasks';
import { createCharacterTools } from './tools/character-tools';
import { messageText } from './tools/chats';
import { SubagentPermissionManager } from './subagent-perm';
import {
  AgentDefinition,
  ApprovalDecision,
  ChatMeta,
  ChatMessage,
  CharacterRecord,
  ContentPart,
  DisplayBackend,
  GateDecisionResult,
  MemoryClient,
  PermissionRequest,
  PtyManager,
  StopFlag,
  SamplingPreset,
  SubagentPermissionRequest,
  ToolCall,
  RawUIEvent,
} from '../shared/types';
import { renderPersonalityBlock } from './personality';

/** A per-agent stop flag (each Agent instance has its own). */
class AgentStopFlag implements StopFlag {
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
 * The turn-protocol state for one spawned chat (plan §6.1). `order` is the
 * fixed agent order (participant names, e.g. ['main', 'researcher']); the user
 * is implicit and never in the queue. `floorHolder` is 'user' or an agent name.
 * `pingPong` counts consecutive agent→agent exchanges without user input or
 * task progress. `passesSincePost` counts consecutive passes since the last
 * real post (when it reaches order.length - 1, all agents have passed and the
 * floor returns to the user). `pendingUserMessage` is set when the user
 * preempts (the loop picks it up at the next turn boundary).
 */
interface TurnState {
  chatId: string;
  order: string[];
  floorHolder: string;
  pingPong: number;
  passesSincePost: number;
  pendingUserMessage: string | null;
  /** ST rework: participant names that have posted since the user's last message (pooled). */
  spokenSinceUser?: string[];
  /** ST rework: the participant who spoke most recently (excluded from random rolls unless allowSelfResponses). */
  lastSpeaker?: string | null;
  /** ST rework: turns taken since the user's last message ('list' strategy ends at order.length). */
  turnsSinceUser?: number;
}
/** The per-spawned-chat runtime: turn state + the Agent instances in the chat. */
interface SpawnedChatRuntime {
  chatId: string;
  state: TurnState;
  /** agent participant name ('main' or the subagent name) → Agent instance. */
  agents: Map<string, Agent>;
  /** True while the group loop is running (prevents concurrent loops). */
  running: boolean;
  /**
   * Item 22 (D2): the parent chat's projectId CAPTURED at spawn time. The
   * spawned chat's own ChatMeta.projectId can drift if the parent rotates
   * mid-group (start_new_chat), so the group participants' task tools + prompt
   * pin this id for the lifetime of the group.
   */
  groupTaskProjectId?: string;
  /**
   * B.4 (ST rework): set when a membership change (character_add/remove, the
   * group popover, chat:add-member IPC) happens while a loop may be in flight.
   * The loop top clears it and re-syncs the order via getOrCreateRuntime.
   */
  pendingMembership?: { add?: string[]; remove?: string[] } | null;
}

export interface MultiAgentDeps {
  /** The agent pool store (agent definitions + sampling presets). */
  agents: AgentStore;
  /** The task store (shared checklist; mark blocked on failure). */
  tasks: TaskStore;
  /** The chat store (spawned + main chats). */
  chats: ChatStore;
  /** The full tool registry (filtered per subagent). */
  registry: ToolRegistry;
  /** A fresh-config getter (so settings changes apply without a restart). */
  config: () => AppConfig;
  /** Emit a UIEvent to the renderer. */
  emit: (e: RawUIEvent) => void;
  /**
   * Suspend until the user decides on a tool approval (the PermissionGate).
   * `chatId` is the chat whose agent is asking — stamped onto the request so
   * the approval banner routes to THAT chat's view (a background group chat's
   * approvals must not appear on the active tab).
   */
  requestApproval: (call: ToolCall, chatId?: string) => Promise<ApprovalDecision>;
  /** Resolve every pending approval as 'deny' (interrupt path). */
  denyPendingApprovals?: () => void;
  /**
   * D8 (item 38): the subagent permission escalation manager. When set, a
   * SUBAGENT's gated tool call is routed to its parent chat's main agent for a
   * decision (subagent_permission_grant/deny) instead of prompting the user.
   */
  subagentPerm?: SubagentPermissionManager;
  /** PTY manager (threaded into the Agent ToolContext). */
  pty: PtyManager;
  /** Display backend (threaded into the Agent ToolContext). */
  display: DisplayBackend;
  /** Memory client (main agent only; subagents have no memory tools). */
  memory?: MemoryClient;
  /** True when a registry tool name belongs to the memory server. */
  isMemoryTool?: (name: string) => boolean;
  /** Item 36: the memory scope a tool name belongs to (for the chip). */
  memoryScopeForTool?: (name: string) => string | null;
  /** The main agent's display name (MAIN_AGENT_NAME, e.g. 'Assistant'). */
  mainAgentName: string;
  /**
   * The main participant's persona block, resolved PER CHAT (ST rework): the
   * chat's current main character card when it has one, else the legacy global
   * card ('' when none).
   */
  getMainPersona: (chat: ChatMeta) => string;
  /**
   * ST rework: resolve a participant name to a stored character (the unified
   * CharacterStore, characters/*.json). Returns null when the name is not a
   * stored character — legacy agent-pool names then fall through to AgentStore.
   */
  resolveCharacter?: (name: string) => CharacterRecord | null;
  /**
   * ST rework: the unified preset store (presets.json). Sampling presets now
   * live here — the legacy agent-pool presets are only a pre-migration
   * fallback.
   */
  presets?: PresetStore;
  /**
   * ST rework: THIS chat's current main character name (chat.characterId ??
   * defaultCharacter). Used for the 'main' participant of a group so its
   * model/preset/permissions follow the selected character, not a global.
   */
  mainCharacterFor?: (chat: ChatMeta) => string;
  /**
   * ST rework: the default main character for new chats (config.ui.defaultCharacter,
   * or the first card on disk). Used when a chat has no explicit characterId.
   */
  defaultCharacter?: () => string;
  /**
   * ST rework (C.1): the unified character store, for rebinding the character_*
   * tools into each group participant's registry (the master-registry copies
   * are bound to a throwaway chat id and would report "no chat is open").
   */
  characters?: CharacterStore;
  /**
   * ST rework (C.1): suspend until the user decides on a character_* tool call
   * of a group participant (wired to the PermissionGate in index.ts; the caller
   * stamps the GROUP chat's id so the approval banner routes to ITS tab).
   */
  requestCharPermission?: (req: PermissionRequest) => Promise<GateDecisionResult>;
  /**
   * ST rework (C.1): switch a chat's main character (index.ts setChatCharacter)
   * — the target of the participant's character_set_main tool.
   */
  setChatCharacter?: (chatId: string, name: string) => ChatMeta | null;
  /**
   * D1: the parent chat's main agent — resolved per-chat via the ChatRuntime
   * registry (the old global agent is gone). Returns undefined when the
   * runtime has not been built yet (e.g. the main chat was never opened).
   */
  getMainAgent: (chatId: string) => Agent | undefined;
  /**
   * Item 22 (D2): the per-chat task store for a chat (the ChatRuntime's own —
   * so parent + spawned children share one list). Used to rebind the
   * task_* tools into each group participant's registry.
   */
  taskStoreForChat: (chatId: string) => TaskStore;
  /**
   * Issue 4: a chat just completed an exchange that may deserve an LLM summary
   * title (first real post in a group/spawned chat). Fire-and-forget; the
   * implementation no-ops once the chat has a generated title.
   */
  onTitleCandidate?: (chat: ChatMeta) => void;
}

/** The result of a single agent turn in the group loop. */
type TurnResult = 'pass' | 'post' | 'stall';

/**
 * The multi-agent turn-protocol manager. One instance for the app; it tracks a
 * SpawnedChatRuntime per spawned chat. All public entry points are safe to call
 * concurrently (the per-chat `running` flag serializes the group loop).
 */
export class MultiAgentManager {
  private deps: MultiAgentDeps;
  private runtimes = new Map<string, SpawnedChatRuntime>();

  constructor(deps: MultiAgentDeps) {
    this.deps = deps;
  }

  // --- Agent construction ---------------------------------------------------

  /** The display name for a participant ('main' → the main agent's name). */
  private displayName(name: string): string {
    return name === 'main' ? this.deps.mainAgentName : name;
  }

  /**
   * Normalize a participant name (as stored in chat.participants, which uses
   * display names) to the manager's internal key: the main agent's display
   * name → 'main'; subagent names are unchanged. This keeps the turn state
   * (order, floorHolder) and the Agent-instance map keyed consistently.
   */
  private normalizeParticipant(name: string): string {
    return name === this.deps.mainAgentName ? 'main' : name;
  }

  /**
   * Build the filtered tool registry for a subagent: only the tools in its
   * allowedTools (default SUBAGENT_DEFAULT_TOOLS — no terminal/mouse/
   * screenshot). Unknown/hallucinated tools fail safely via the Agent loop's
   * existing "Unknown tool" path. The main agent uses the full registry.
   */
  private filteredRegistry(name: string, def?: AgentDefinition): ToolRegistry {
    const allowed = def?.allowedTools ?? SUBAGENT_DEFAULT_TOOLS;
    const reg = new ToolRegistry();
    for (const toolName of allowed) {
      const tool = this.deps.registry.get(toolName);
      if (tool) reg.register(tool);
      // Tools not in the full registry (e.g. memory__* not yet connected) are
      // skipped — the subagent simply cannot call them.
    }
    return reg;
  }

  /**
   * ST rework: resolve a participant to its profile. 'main' is the main agent
   * of a spawned chat; anything else is a stored character first, then a
   * legacy agent-pool definition (agents.json) as a fallback.
   */
  private participantProfile(
    name: string
  ): { kind: 'main' | 'character' | 'agent'; rec?: CharacterRecord; def?: AgentDefinition } {
    if (name === 'main') return { kind: 'main' };
    const rec = this.deps.resolveCharacter?.(name) ?? null;
    if (rec) return { kind: 'character', rec };
    return { kind: 'agent', def: this.deps.agents.get(name) };
  }

  /**
   * ST rework: build a registry clone restricted to exactly the given tool
   * names (a character's AssistantExt.allowedTools — undefined/empty means the
   * FULL registry, so characters are NOT filtered by default). Unknown tools
   * are skipped; they simply cannot be called.
   */
  private filterByNames(allowed: string[]): ToolRegistry {
    const reg = new ToolRegistry();
    for (const toolName of allowed) {
      const tool = this.deps.registry.get(toolName);
      if (tool) reg.register(tool);
    }
    return reg;
  }

  /**
   * Item 22 (D2): rebind the task_* tools inside a group participant's
   * registry to THIS group's shared list. The master-registry instances are
   * bound to a throwaway (empty) project — they exist only for schemas and
   * subagent filtering, so executing them would write to / read from nowhere.
   * Replacing them here means the orchestrator + subagents operate on the
   * SAME list as the parent chat (the spawned chat inherits the parent's
   * projectId at spawn time), while every other chat keeps its own.
   */
  private rebindGroupTaskTools(registry: ToolRegistry, runtime: SpawnedChatRuntime): void {
    const store = this.deps.taskStoreForChat(runtime.chatId) ?? this.deps.tasks;
    const tools = createTaskTools({
      getTaskStore: () => store,
      getProjectId: () => runtime.groupTaskProjectId ?? '',
      getChatId: () => runtime.state.chatId,
      emit: this.deps.emit,
    });
    const all = [
      tools.taskAddTool,
      tools.taskDoneTool,
      tools.taskUndoneTool,
      tools.taskEditTool,
      tools.taskMoveTool,
      tools.taskDelTool,
      tools.taskListTool,
      tools.taskSummaryTool,
      tools.taskClearTool,
    ];
    for (const t of all) {
      if (registry.has(t.name)) registry.remove(t.name);
      registry.register(t);
    }
  }

  /**
   * ST rework (C.1): rebind the character_* tools inside a group participant's
   * registry to THIS group chat. The master-registry instances are bound to a
   * throwaway (empty) chat id — they exist only for schemas and allowedTools
   * filtering, so executing them would report "no chat is open". Replacing them
   * here means a character can pull another character into its own group chat
   * (character_add), remove one, or switch the main — each gated through the
   * PermissionGate stamped with the GROUP chat's id.
   */
  private rebindGroupCharacterTools(registry: ToolRegistry, runtime: SpawnedChatRuntime, name: string): void {
    if (!this.deps.characters || !this.deps.requestCharPermission) return;
    const tools = createCharacterTools({
      characters: this.deps.characters,
      chats: this.deps.chats,
      getChatId: () => runtime.chatId,
      // B4: stamp the GROUP chat's id so a background group chat's approval
      // banner routes to ITS tab (never the active one).
      requestPermission: (req) => this.deps.requestCharPermission!({ ...req, chatId: runtime.chatId }),
      emit: this.deps.emit,
      manager: this,
      setMain: (chatId, n) => this.deps.setChatCharacter?.(chatId, n) ?? null,
      // Item 19: the CALLING participant's name — the gate's auto-approve hook
      // matches it against that character's own card (per-character permissions).
      agentName: name === 'main' ? undefined : name,
    });
    const all = [tools.characterAddTool, tools.characterRemoveTool, tools.characterSetMainTool];
    for (const t of all) {
      if (registry.has(t.name)) registry.remove(t.name);
      registry.register(t);
    }
  }

  /**
   * Build (or reuse) the Agent instance for a participant in a spawned chat.
   * The main agent ('main') gets the full registry, the main LLM client (no
   * overrides), the main persona, and the default maxSteps (25). A subagent
   * gets a filtered registry, an LLM client with its model + sampling preset
   * (LLMOverrides), its persona, and subagentMaxSteps (15).
   */
  /** Clone a registry (shallow — tool instances are stateless). */
  private cloneRegistry(src: ToolRegistry): ToolRegistry {
    const reg = new ToolRegistry();
    for (const tool of src.list()) reg.register(tool);
    return reg;
  }

  private getOrCreateAgent(runtime: SpawnedChatRuntime, name: string, chat: ChatMeta): Agent {
    let agent = runtime.agents.get(name);
    if (agent) return agent;

    const cfg = this.deps.config();
    const isMain = name === 'main';
    // ST rework: a participant is the main agent ('main', spawned chats only),
    // a stored character (CharacterStore, characters/*.json), or a legacy
    // agent-pool definition (agents.json fallback).
    const profile = this.participantProfile(name);
    const def = profile.def;

    // LLM client: the main agent uses the global config (no overrides); a
    // character/subagent uses its model + sampling preset (LLMOverrides). The
    // pseudo AgentDefinition carries only the samplingPreset so resolveSampling
    // merges the character's preset over the config defaults.
    let llm: LLMClient;
    if (isMain) {
      llm = new LLMClient(cfg, this.deps.config);
    } else {
      const overrides: LLMOverrides = {};
      // ST rework: the 'main' participant of a group follows THIS chat's main
      // character (its card's model/preset), not a global default.
      let mainRec: CharacterRecord | null = null;
      if (isMain) {
        const mainName = this.deps.mainCharacterFor?.(chat) ?? this.deps.defaultCharacter?.() ?? '';
        mainRec = mainName ? (this.deps.resolveCharacter?.(mainName) ?? null) : null;
      }
      if (mainRec?.assistant.model) overrides.model = mainRec.assistant.model;
      else if (profile.rec?.assistant.model) overrides.model = profile.rec.assistant.model;
      else if (def?.model) overrides.model = def.model;
      const pseudo: AgentDefinition = {
        name,
        persona: '',
        spawnable: true,
        samplingPreset: mainRec?.assistant.samplingPreset ?? profile.rec?.assistant.samplingPreset ?? def?.samplingPreset,
      };
      // ST rework: presets resolve from the unified PresetStore first (the
      // legacy pool is a pre-migration fallback only).
      const presetName = pseudo.samplingPreset;
      if (presetName) {
        const mine = this.deps.presets?.load() ?? [];
        const legacy = this.deps.agents.getPresets();
        const preset: SamplingPreset | undefined =
          mine.find((p) => p.name === presetName) ?? legacy.find((p) => p.name === presetName);
        if (preset) {
          overrides.sampling = { ...this.deps.agents.resolveSampling(undefined, cfg), ...(Object.fromEntries(
            (['temperature', 'topP', 'presencePenalty', 'frequencyPenalty', 'maxTokens'] as const)
              .filter((k) => typeof preset[k] === 'number')
              .map((k) => [k, preset[k]]),
          ) as Partial<Record<'temperature' | 'topP' | 'presencePenalty' | 'frequencyPenalty' | 'maxTokens', number>>), };
        } else {
          overrides.sampling = this.deps.agents.resolveSampling(undefined, cfg);
        }
      }
      llm = new LLMClient(cfg, this.deps.config, overrides);
    }

    // Registry: a CLONE of the master (full) registry for the main agent —
    // the master itself is never mutated (its task_* instances are
    // throwaway-bound; see rebindGroupTaskTools). A character gets the FULL
    // registry unless its AssistantExt.allowedTools restricts it (undefined/
    // empty = full, per the user-chats semantics); a legacy subagent gets a
    // filtered clone (SUBAGENT_DEFAULT_TOOLS default). The task_* tools in
    // either clone are rebound to this group's shared list below.
    let registry: ToolRegistry;
    if (isMain) {
      registry = this.cloneRegistry(this.deps.registry);
    } else if (profile.rec) {
      const allowed = profile.rec.assistant.allowedTools;
      registry =
        allowed && allowed.length > 0 ? this.filterByNames(allowed) : this.cloneRegistry(this.deps.registry);
    } else {
      registry = this.filteredRegistry(name, def);
    }
    this.rebindGroupTaskTools(registry, runtime);
    this.rebindGroupCharacterTools(registry, runtime, name);

    // Per-agent stop flag + step budget (subagentMaxSteps for legacy subagents;
    // characters keep the default budget like the main agent).
    const stop = new AgentStopFlag();
    const maxSteps = isMain || profile.rec ? undefined : cfg.multiAgent.subagentMaxSteps;

    agent = new Agent({
      llm,
      registry,
      config: cfg,
      maxSteps,
      stop,
      // B4: stamp THIS group chat's id on every raw event the participant
      // emits (the Agent is chat-agnostic; without this a background group
      // chat's stream/approvals would route to whatever tab is active).
      emit: (e) => this.deps.emit({ ...e, chatId: runtime.chatId } as RawUIEvent),
      // Item 15: stamp each participant's display name on its `thinking`
      // events so the group chat's thinking bubble shows WHO is thinking.
      agentName: this.displayName(name),
      pty: this.deps.pty,
      display: this.deps.display,
      // Precision aiming: each participant gets its OWN aim state (frame stack
      // + capture cache) — group participants must not share zoom stacks with
      // the main chat or with each other.
      aim: new AimState(),
      // Memory: the main agent (in a spawned chat) keeps its memory tools; a
      // subagent has no memory tools (SUBAGENT_DEFAULT_TOOLS excludes them).
      memory: isMain ? this.deps.memory : undefined,
      isMemoryTool: isMain ? this.deps.isMemoryTool : undefined,
      memoryScopeForTool: isMain ? this.deps.memoryScopeForTool : undefined,
      // The group-chat system prompt (persona + group context + turn protocol
      // + shared task list). Built fresh each turn so the task list stays live.
      buildSystemPrompt: (userMessage) =>
        this.buildGroupSystemPrompt(name, runtime, chat, userMessage),
      // D8 (item 38): a SUBAGENT's gated tool call is escalated to the main
      // agent of its parent chat (never the user). The main agent keeps the
      // normal user-approval path unchanged.
      requestApproval: isMain
        ? (call) => this.deps.requestApproval(call, runtime.chatId)
        : (call) => this.subagentRequestApproval(call, name, runtime),
      // Item 19: per-agent auto-approved tools (the character-card tree). The
      // main participant gets the pool 'Assistant' agent's list; a character
      // its AssistantExt.autoApprovedTools; legacy subagents their own.
      // Undefined = no per-agent auto-approval.
      // ST rework: the main participant's per-agent auto-approval follows its
      // chat's main character card (post-migration that is where the legacy
      // pool 'Assistant' entry's list was moved to).
      autoApprovedTools: isMain
        ? (this.deps.mainCharacterFor?.(chat)
            ? (this.deps.resolveCharacter?.(this.deps.mainCharacterFor(chat)) ?? null)?.assistant.autoApprovedTools
              ?? this.deps.agents.get(this.deps.mainAgentName)?.autoApprovedTools
            : this.deps.agents.get(this.deps.mainAgentName)?.autoApprovedTools)
        : (profile.rec?.assistant.autoApprovedTools ?? def?.autoApprovedTools),
      // Item 21: context items are scoped to the spawned chat (the group's
      // own chat id — participants never see another chat's context).
      chatId: () => runtime.chatId,
      getConfig: this.deps.config,
      denyPendingApprovals: this.deps.denyPendingApprovals,
      // The manager persists the spawned chat explicitly (after each turn); the
      // Agent's onHistoryChange is left unwired to avoid double-persisting.
    });
    runtime.agents.set(name, agent);
    return agent;
  }

  /**
   * Build the group-chat system prompt for a participant (plan §6.4): base
   * rules + the agent's persona + the group context (who's in the chat) + the
   * turn-protocol rules (post a message or reply exactly [PASS]) + the
   * instruction to update the shared task list + the compact task block. The
   * main agent's prompt notes it is the orchestrator and the subagent is doing
   * the work.
   */
  private async buildGroupSystemPrompt(
    name: string,
    runtime: SpawnedChatRuntime,
    chat: ChatMeta,
    _userMessage: string
  ): Promise<string> {
    const isMain = name === 'main';
    const displayName = this.displayName(name);
    const subName = chat.spawnedAgent ?? 'subagent';
    const others = (chat.participants ?? [])
      .map((p) => this.normalizeParticipant(p))
      .filter((p) => p !== name)
      .map((p) => this.displayName(p));

    const base = [
      "You are a helpful desktop assistant that can control the user's computer.",
      'You have access to tools. Use them when they help accomplish the user\'s task.',
      'Explain what you are doing briefly before and after using tools.',
    ].join('\n');

    // Persona: the main agent's character card (per-chat), a stored
    // character's card (renderPersonalityBlock), or a legacy subagent's
    // AgentDefinition.
    const profile = this.participantProfile(name);
    const persona = isMain
      ? this.deps.getMainPersona(chat)
      : profile.rec
        ? renderPersonalityBlock(profile.rec.card)
        : (profile.def?.persona ?? '');

    // The compact shared-task-list block (live; survives rotation). Item 22
    // (D2): use the group's PINNED projectId (captured at spawn — the parent's
    // list), not chat.projectId, which could drift if the parent rotates.
    const pinnedProjectId = runtime.groupTaskProjectId ?? chat.projectId;
    const tasksBlock = pinnedProjectId ? this.deps.tasks.compact(pinnedProjectId) : '';

    const groupContext = [
      `You are ${displayName}. You are the ONLY one named ${displayName} in this chat; never write as, imitate, or continue another participant's voice.`,
      `GROUP CHAT: You are in a group chat with: ${others.join(', ')} (and the user).`,
      chat.spawnedBy
        ? isMain
          ? `You are the ORCHESTRATOR. The subagent ${subName} is doing the work. Coordinate, review its progress, and answer the user's questions.`
          : `You are the SUBAGENT doing the work. The orchestrator is ${this.deps.mainAgentName}.`
        : 'Stay in your own character and do not speak for, imitate, or continue another participant.',
      'TURN PROTOCOL: When it is your turn, either post a message to the chat, or reply exactly [PASS] (nothing else) if you have nothing to add. Silence is NOT a pass — only an explicit [PASS] passes.',
      // TASK LIST instruction: included ONLY when a checklist actually exists
      // (compact() returns '' otherwise). A standing "update the list as you
      // work" line made agents re-check task_list every turn even in unrelated
      // conversations. When present, it is scoped to the tracked tasks and
      // notes that the state is already visible — no need to re-list each turn.
      ...(tasksBlock
        ? [
            'TASK LIST: The shared checklist shown in your context is this group\'s progress dashboard. Keep it current while working on these tracked tasks (task_done/task_edit as steps finish), but do not call task_list to re-check it every turn — its state is already in your context.',
          ]
        : []),
    ].join('\n');

    return [base, tasksBlock, persona, groupContext].filter(Boolean).join('\n\n');
  }

  /**
   * D8 (item 38): route a subagent's gated tool call to the parent chat's main
   * agent instead of the user. Builds the SubagentPermissionRequest (subagent
   * name, tool name, args, and the subagent's most recent message as its
   * justification) and suspends until the main agent grants/denies via the
   * subagent_permission_grant / subagent_permission_deny tools. On deny the
   * Agent loop feeds "Denied by user." back to the subagent as a tool error —
   * so it proceeds without that tool (the D8 behavior). When no manager is
   * wired (or the request cannot be resolved) it falls back to the normal user
   * gate, so a subagent can never hang.
   */
  private async subagentRequestApproval(
    call: ToolCall,
    subagentName: string,
    runtime: SpawnedChatRuntime
  ): Promise<ApprovalDecision> {
    const manager = this.deps.subagentPerm;
    if (!manager) return this.deps.requestApproval(call, runtime.chatId);

    let args: Record<string, unknown> = {};
    try {
      args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
    } catch {
      /* unparseable args — the request still carries the tool name */
    }

    // The deciding chat is this spawned chat's PARENT (the main chat). It is
    // not in the ChatRuntime registry (spawned chats run under this manager),
    // so resolve it from the chat record.
    const parentChatId = this.deps.chats.loadChat(runtime.chatId)?.spawnedBy;
    if (!parentChatId) return this.deps.requestApproval(call, runtime.chatId); // no parent — user gate

    const req: SubagentPermissionRequest = {
      id: `sp-${call.id}`,
      chatId: parentChatId,
      subagentName,
      toolName: call.function.name,
      args,
      justification: this.lastAssistantText(runtime.agents.get(subagentName)),
    };

    try {
      const decision = await manager.request(req);
      return decision === 'allow' ? 'allow' : 'deny';
    } catch {
      // The escalation path failed (e.g. the parent chat was deleted) — fall
      // back to the user gate rather than hanging the subagent.
      return this.deps.requestApproval(call, runtime.chatId);
    }
  }

  /**
   * D8: the subagent's stated justification for a gated call — its most recent
   * assistant message (the reasoning it posted just before calling the tool).
   */
  private lastAssistantText(agent: Agent | undefined): string {
    if (!agent) return '';
    const history = agent.getHistory();
    for (let i = history.length - 1; i >= 0; i--) {
      const m = history[i];
      if (m.role !== 'assistant' || typeof m.content !== 'string') continue;
      const text = m.content.trim().replace(/\s+/g, ' ');
      if (text) return text.slice(0, 400);
    }
    return '';
  }

  // --- Spawn / end entry points --------------------------------------------

  /**
   * Start the subagent's first turn (called from agent_spawn after the chat +
   * HANDOFF + task owner/status are set). The subagent reads the HANDOFF (the
   * chat's first message), does the work, updates the shared task list, posts
   * a REPORT, and calls agent_end. Fire-and-forget: the group loop runs in the
   * background and never blocks the calling (main agent's) tool.
   */
  startSubagentTurn(spawnedChatId: string): void {
    const chat = this.deps.chats.loadChat(spawnedChatId);
    if (!chat) return;
    const runtime = this.getOrCreateRuntime(chat);
    // The HANDOFF says "Floor: <subagent>", so the subagent gets the floor first.
    runtime.state.floorHolder = chat.spawnedAgent ?? runtime.state.order[1] ?? 'main';
    runtime.state.pingPong = 0;
    runtime.state.passesSincePost = 0;
    this.emitFloor(runtime.state);
    void this.runGroupLoop(runtime, 'first');
  }

  /**
   * Hand the floor to the main agent (called from agent_end after the REPORT is
   * injected into the main chat). The main agent gets a turn to respond to the
   * REPORT. If the main agent is mid-task (it called agent_spawn), the nudge is
   * delivered via its loop-boundary inbox so it responds at the next boundary;
   * otherwise a turn is started immediately.
   */
  handFloorToMain(mainChatId: string, subagentName: string): void {
    const mainAgent = this.deps.getMainAgent(mainChatId);
    if (!mainAgent) return; // the main chat's runtime was never built — nothing to nudge
    const hint =
      `The subagent ${subagentName} has ended and posted a REPORT (see above). ` +
      'Respond to the REPORT: acknowledge the result, update the task list if needed, ' +
      'and tell the user what happened.';
    if (mainAgent.isRunning) {
      // The main agent is mid-task (it called agent_spawn). Nudge it via the
      // inbox so it responds to the REPORT at the next loop boundary.
      mainAgent.enqueueInboxMessage('harness', hint);
    } else {
      // The main agent is free: run a turn so it responds to the REPORT now.
      // The REPORT is already in the main agent's history (injected by
      // agent_end via appendHistoryMessage), so runTurn sees it.
      void mainAgent.runTurn(hint);
    }
  }

  /**
   * Handle a user message posted in a spawned chat (routed here by index.ts
   * when the active chat is a spawned chat). The message is appended to the
   * shared chat, then: if a group loop is running, it is queued as a
   * preemption (the loop picks it up at the next turn boundary); otherwise a
   * new group loop is started with the message routed to the appropriate agent.
   */
  handleUserMessage(spawnedChatId: string, text: string): void {
    const chat = this.deps.chats.loadChat(spawnedChatId);
    if (!chat) return;
    // Append the user message to the shared chat (the agents will see it).
    chat.messages.push({ role: 'user', content: text });
    this.deps.chats.saveChat(chat);

    const runtime = this.getOrCreateRuntime(chat);
    if (runtime.running) {
      // A group loop is running: queue the message as a preemption. The loop
      // checks pendingUserMessage at every turn boundary and routes to the user
      // first (stopping the agent→agent sequence).
      runtime.state.pendingUserMessage = text;
    } else {
      // No loop running: pick the responder and start a loop (or yield to the
      // user when no one should respond — e.g. 'manual' with no @mention).
      const state = runtime.state;
      const responder = this.selectResponder(chat, text, state);
      if (!responder) {
        state.floorHolder = 'user';
        this.emitFloor(state);
        return;
      }
      this.resetTurnCounters(state);
      state.floorHolder = responder;
      this.emitFloor(state);
      void this.runGroupLoop(runtime, 'user');
    }
  }

  /**
   * ST rework: reset the per-user-message counters (ping-pong, pass streak,
   * who-has-spoken tracking) when a new user message starts a turn sequence.
   */
  private resetTurnCounters(state: TurnState): void {
    state.pingPong = 0; // user input resets ping-pong
    state.passesSincePost = 0;
    state.spokenSinceUser = [];
    state.lastSpeaker = null;
    state.turnsSinceUser = 0;
  }

  /**
   * ST rework: pick who responds to the user's message. Spawned chats keep the
   * legacy routing (subagent unless the main agent is named). User groups use
   * the chat's activation strategy (group.strategy, default 'natural-order').
   * Returns null when no one should respond (manual without a mention) — the
   * floor stays with the user.
   */
  private selectResponder(
    chat: ChatMeta,
    text: string,
    state: TurnState
  ): string | null {
    if (chat.spawnedBy) return this.routeUserMessage(chat, text);
    return this.pickGroupSpeaker(chat, text, state);
  }

  /** The participants of a group chat in their fixed turn order. */
  private orderedParticipants(chat: ChatMeta): string[] {
    return this.buildOrder(chat);
  }

  /** Case-insensitive word-boundary match for a participant name in the text. */
  private mentions(name: string, text: string): boolean {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`@?\\b${escaped}\\b`, 'i').test(text);
  }

  /** ST talkativeness (0..1, default 0.5) for a participant. */
  private talkativeness(chat: ChatMeta, name: string): number {
    const rec = this.deps.resolveCharacter?.(name);
    const t = rec?.assistant.talkativeness;
    if (typeof t !== 'number' || Number.isNaN(t)) return 0.5;
    return Math.min(1, Math.max(0, t));
  }

  /**
   * ST rework: the group activation strategy (B.3). Returns the participant
   * that gets the floor for the user's message, or null when none should
   * respond ('manual' with no @mention). The last speaker is excluded from
   * random rolls unless group.allowSelfResponses is set.
   */
  private pickGroupSpeaker(
    chat: ChatMeta,
    text: string,
    state: TurnState
  ): string | null {
    const order = this.orderedParticipants(chat);
    if (!order.length) return null;
    const g = chat.group;
    const strategy = g?.strategy ?? 'natural-order';
    const allowSelf = !!g?.allowSelfResponses;
    const last = state.lastSpeaker ?? null;

    const mentioned = order.filter((n) => this.mentions(n, text));
    if (mentioned.length > 0) return mentioned[0];

    switch (strategy) {
      case 'list':
        return order[0];
      case 'pooled': {
        // Every participant gets a turn before anyone repeats; exclude the last
        // speaker from the roll (no immediate ping-pong unless allowed).
        const spoken = new Set(state.spokenSinceUser ?? []);
        let pool = order.filter((n) => !spoken.has(n));
        if (!pool.length) pool = order.slice();
        if (!allowSelf && last) pool = pool.filter((n) => n !== last);
        if (!pool.length) return null;
        return pool[Math.floor(Math.random() * pool.length)];
      }
      case 'manual':
        // Only @mentions trigger a response — the floor stays with the user.
        return null;
      case 'natural-order':
      default: {
        // In order, each candidate rolls against its talkativeness (ST). The
        // last speaker's roll is skipped unless allowSelfResponses.
        const candidates = order.filter((n) => allowSelf || n !== last);
        for (const n of candidates) {
          if (Math.random() < this.talkativeness(chat, n)) return n;
        }
        // No one rolled in: the anchor (main character) speaks.
        const anchor = chat.characterId ?? (this.deps.defaultCharacter?.() ?? null);
        if (anchor && candidates.includes(anchor)) return anchor;
        return candidates[0] ?? order[0];
      }
    }
  }

  /**
   * Routing (rule 1): in a spawned chat, the user's message goes to the
   * SUBAGENT unless the user names the main agent (detected by the main agent's
   * name appearing in the text, e.g. "Assistant:", "@Assistant", or the name).
   * Returns the participant name ('main' or the subagent name) that responds.
   */
  private routeUserMessage(chat: ChatMeta, text: string): string {
    const mainName = this.deps.mainAgentName;
    // Detect the main agent's name in the text (case-insensitive, word
    // boundary, optional @ prefix). Covers "Assistant:", "@Assistant", and the
    // bare name. A real message that merely mentions the name is routed to the
    // main agent — that is the intended override (the user is addressing it).
    const escaped = mainName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const namesMain = new RegExp(`@?\\b${escaped}\\b`, 'i').test(text);
    if (namesMain) return 'main';
    return chat.spawnedAgent ?? 'main';
  }

  // --- Turn protocol --------------------------------------------------------

  /**
   * Compute the fixed turn order for a spawned chat from its participants,
   * honoring the UI's group settings (Phase 4, SillyTavern pattern): an
   * explicit `group.order` (display names) overrides the participant order,
   * and `group.muted` members are excluded (they never get the floor).
   * Falls back to the participant order when no group settings are set.
   * Never returns an empty order (the pass loop would never end).
   */
  private buildOrder(chat: ChatMeta): string[] {
    const base = chat.participants && chat.participants.length > 0
      ? chat.participants
      : [this.deps.mainAgentName, chat.spawnedAgent ?? 'subagent'];
    const g = chat.group;
    let names: string[];
    if (g?.order && g.order.length) {
      // Explicit UI order (display names); keep only members still in the
      // chat, then append any participants missing from it (safety).
      const inChat = new Set(base);
      names = g.order.filter((n) => inChat.has(n));
      for (const n of base) if (!names.includes(n)) names.push(n);
    } else {
      names = base.slice();
    }
    const muted = new Set(g?.muted ?? []);
    const order = names
      .filter((n) => !muted.has(n))
      .map((p) => this.normalizeParticipant(p));
    if (!order.length) {
      // Everything muted — fall back to the full participant order.
      return base.map((p) => this.normalizeParticipant(p));
    }
    return order;
  }

  /** Get (or create) the runtime for a spawned chat. */
  private getOrCreateRuntime(chat: ChatMeta): SpawnedChatRuntime {
    let runtime = this.runtimes.get(chat.id);
    if (!runtime) {
      // Normalize participant display names to internal keys (the main agent's
      // display name → 'main'). chat.participants stores display names
      // (e.g. ['Assistant', 'researcher']); the turn state is keyed by 'main'.
      const order = this.buildOrder(chat);
      runtime = {
        chatId: chat.id,
        // Item 22 (D2): pin the group's task list to the projectId the spawned
        // chat was created with (the parent's — agent_spawn copies it). The
        // tools rebind + prompt use this for the group's lifetime.
        groupTaskProjectId: chat.projectId,
        state: {
          chatId: chat.id,
          order,
          floorHolder: 'user',
          pingPong: 0,
          passesSincePost: 0,
          pendingUserMessage: null,
          spokenSinceUser: [],
          lastSpeaker: null,
          turnsSinceUser: 0,
        },
        agents: new Map(),
        running: false,
      };
      this.runtimes.set(chat.id, runtime);
      return runtime;
    }
    // Phase 4 (group controls): the UI may have reordered or muted members
    // since the runtime was created — sync the fixed turn order. The floor
    // resets to the user when its holder is no longer in the order.
    const order = this.buildOrder(chat);
    if (order.join('\u0000') !== runtime.state.order.join('\u0000')) {
      runtime.state.order = order;
      if (!order.includes(runtime.state.floorHolder)) {
        runtime.state.floorHolder = 'user';
      }
      // Membership/order changed: the cached Agent instances closed over a stale
      // participant list (their group prompt's "others" is now wrong). Clear them
      // so the next turn rebuilds fresh prompts. In-flight turns keep their local
      // instance; only future getOrCreateAgent calls are affected.
      runtime.agents.clear();
    }
    return runtime;
  }

  /** Emit the group-floor UIEvent (who may speak next). */
  private emitFloor(state: TurnState): void {
    this.deps.emit({ type: 'group-floor', chatId: state.chatId, holder: state.floorHolder });
  }

  /**
   * The queryHint (system-level nudge) for an agent's turn. It is injected into
   * the per-turn messages array only (never the shared chat). `context`
   * distinguishes the subagent's first turn (read the HANDOFF) from later turns.
   */
  private queryHintFor(name: string, chat: ChatMeta, context: 'first' | 'user' | 'agent'): string {
    const displayName = this.displayName(name);
    const subName = chat.spawnedAgent ?? 'subagent';
    if (name === 'main') {
      return (
        `You are ${displayName} (the orchestrator). The subagent ${subName} is doing the work ` +
        'in this group chat. The floor is yours. Post a message if you have something to add, ' +
        'or reply exactly [PASS] if you have nothing to add.'
      );
    }
    if (context === 'first') {
      return (
        `You are ${displayName}. You have just received a HANDOFF (the first message in this chat). ` +
        'Read it, do the work, and update the shared task list (task tools) as you go. ' +
        'Post a message to report progress, or reply exactly [PASS] if you have nothing to add.'
      );
    }
    return (
      `You are ${displayName}. The floor is yours. Post a message, ` +
      'or reply exactly [PASS] if you have nothing to add.'
    );
  }

  /**
   * The group loop: runs turns for the floor holder until the floor returns to
   * the user (all agents passed), the ping-pong cap is hit, the user preempts,
   * a subagent fails, or the chat is closed (agent_end). `initialContext`
   * labels the first turn ('first' = the subagent's HANDOFF turn, 'user' = a
   * user-initiated loop).
   */
  private async runGroupLoop(
    runtime: SpawnedChatRuntime,
    initialContext: 'first' | 'user'
  ): Promise<void> {
    runtime.running = true;
    let firstTurn = true;
    try {
      while (true) {
        const state = runtime.state;
        const chat = this.deps.chats.loadChat(state.chatId);
        if (!chat) break; // chat deleted
        if (chat.closed) break; // agent_end closed it

        // B.4 (ST rework): a membership change (character_add/remove, the group
        // popover, the chat:add-member IPC) may have landed while we were in
        // flight — re-sync the turn order + cached agents at the turn boundary
        // (getOrCreateRuntime rebuilds the order, clears stale agent instances,
        // and resets the floor if its holder is gone).
        if (runtime.pendingMembership) {
          runtime.pendingMembership = null;
          this.getOrCreateRuntime(chat);
        }

        // (5) User preemption: at every turn boundary, check for a pending user
        // message. If present, stop the agent→agent loop and route to the user
        // first (the message is already in the shared chat).
        if (state.pendingUserMessage !== null) {
          const text = state.pendingUserMessage;
          state.pendingUserMessage = null;
          const responder = this.selectResponder(chat, text, state);
          if (!responder) {
            // No one should respond (e.g. 'manual' with no @mention) — the
            // floor returns to the user and the loop ends.
            state.floorHolder = 'user';
            this.emitFloor(state);
            break;
          }
          this.resetTurnCounters(state);
          state.floorHolder = responder;
          this.emitFloor(state);
          const hint = this.queryHintFor(responder, chat, 'user');
          const taskBefore = this.deps.tasks.load(chat.projectId).updatedAt;
          const result = await this.runAgentTurn(runtime, responder, chat, hint);
          if (result === 'stall') {
            await this.handleStall(runtime, responder, chat);
            break;
          }
          if (this.advanceAfterTurn(state, chat, result, taskBefore)) break;
          firstTurn = false;
          continue;
        }

        // (4) Ping-pong guard: cap consecutive agent→agent exchanges without
        // user input or task progress. When hit, yield the floor to the user.
        const cap = this.deps.config().multiAgent.pingPongCap;
        if (state.pingPong >= cap) {
          this.postSystemNotice(
            chat,
            `Ping-pong cap (${cap}) reached — yielding the floor to the user.`
          );
          state.floorHolder = 'user';
          this.emitFloor(state);
          break;
        }

        // The floor is the user (all agents passed) → end the loop. The user's
        // next message will start a new loop.
        if (state.floorHolder === 'user') break;

        // (2) Run the floor holder's turn.
        const agentName = state.floorHolder;
        const context = firstTurn && initialContext === 'first' ? 'first' : 'agent';
        const hint = this.queryHintFor(agentName, chat, context);
        firstTurn = false;

        // Capture the task list's updatedAt before the turn (to detect task
        // progress, which resets the ping-pong counter).
        const taskBefore = this.deps.tasks.load(chat.projectId).updatedAt;
        const result = await this.runAgentTurn(runtime, agentName, chat, hint);

        if (result === 'stall') {
          await this.handleStall(runtime, agentName, chat);
          break;
        }

        if (this.advanceAfterTurn(state, chat, result, taskBefore)) break;
      }
    } finally {
      runtime.running = false;
    }
  }

  /**
   * Build a per-turn copy of the shared history with each assistant message's
   * content prefixed by its speaker's display name (e.g. "researcher: …"), so
   * the model can tell participants apart in a group chat. The stored
   * chat.messages is NOT mutated — this returns a transformed copy used only
   * for the LLM call. User messages are left unprefixed; assistant messages
   * without a name fall back to the role label.
   */
  private speakerPrefixedHistory(chat: ChatMeta): ChatMessage[] {
    return chat.messages.map((m) => {
      if (m.role !== 'assistant') return m;
      const speaker = m.name
        ? this.displayName(this.normalizeParticipant(m.name))
        : 'assistant';
      if (typeof m.content === 'string') {
        return { ...m, content: `${speaker}: ${m.content}` };
      }
      if (Array.isArray(m.content)) {
        const prefix: ContentPart = { type: 'text', text: `${speaker}:` };
        return { ...m, content: [prefix, ...m.content] };
      }
      return m;
    });
  }

  /**
   * Run ONE agent turn on the shared chat (rule 2): load the shared history
   * into the agent, runTurn(queryHint), then merge the new messages back.
   * Returns 'pass' (the agent replied exactly [PASS] — not merged), 'post' (a
   * real message — merged), or 'stall' (no final output — failure path).
   */
  private async runAgentTurn(
    runtime: SpawnedChatRuntime,
    agentName: string,
    chat: ChatMeta,
    queryHint: string
  ): Promise<TurnResult> {
    const agent = this.getOrCreateAgent(runtime, agentName, chat);
    const preLength = chat.messages.length;
    // Sync the agent's history to the shared chat — with each assistant message
    // prefixed by its speaker's display name (group identity), so the model can
    // distinguish voices. The stored chat.messages is NOT mutated; only this
    // per-turn copy carries the prefixes (kept clean for display/restore).
    agent.loadHistory(this.speakerPrefixedHistory(chat));
    this.deps.emit({
      type: 'agent-turn',
      chatId: chat.id,
      agentName: this.displayName(agentName),
      kind: 'start',
    });
    await agent.runTurn(queryHint);

    // Merge the new messages back into the shared chat (slice from the pre-turn
    // length). In the normal flow the agent's history gains at most one message
    // per turn (the final assistant text; tool calls are transient).
    const agentHistory = agent.getHistory();
    const newMsgs = agentHistory.slice(preLength);
    const last = newMsgs[newMsgs.length - 1];
    const finalText =
      last && last.role === 'assistant' && !last.tool_calls
        ? messageText(last).trim()
        : '';

    if (finalText.length > 0) {
      // (2) Pass detection: the agent replied exactly [PASS] (case-insensitive,
      // trimmed). A pass is logged (agent-turn 'pass') and NOT merged as a
      // normal message. Anything else is a real post (merged).
      if (finalText.toLowerCase() === '[pass]') {
        this.deps.emit({
          type: 'agent-turn',
          chatId: chat.id,
          agentName: this.displayName(agentName),
          kind: 'pass',
        });
        return 'pass';
      }
      // Tag the final assistant message with the agent's display name so the
      // UI can attribute the bubble (per-agent avatar + name) on restore.
      // (The name field is display-only — it does not affect the LLM context.)
      if (last && last.role === 'assistant') {
        last.name = this.displayName(agentName);
      }
      chat.messages.push(...newMsgs);
      // Silent per-turn tool-use note (group chat only): when the turn used
      // ≥1 tool AND a final post was committed, append ONE compact note so
      // OTHER agents (and this agent on later turns) can see what tool work
      // happened. It is marked hiddenFromUI — the renderer never renders it
      // and TTS never speaks it; it exists purely in LLM context (it rides
      // speakerPrefixedHistory() with the same display-name attribution as
      // real posts). Stall/error/max-steps turns commit nothing → no note.
      const toolUse = agent.getToolUse();
      if (toolUse.length > 0) {
        const MAX_NOTE_CALLS = 10; // keep the note ≤ ~120 tokens
        const listed = toolUse.slice(0, MAX_NOTE_CALLS);
        const used = listed.map((u) => `${u.toolName}(${u.argSummary})`).join('; ');
        const extra = toolUse.length - listed.length;
        chat.messages.push({
          role: 'assistant',
          content: `[tool-use note] used: ${used}${extra > 0 ? `; +${extra} more` : ''}`,
          name: this.displayName(agentName),
          hiddenFromUI: true,
        });
      }
      this.deps.chats.saveChat(chat);
      // Issue 4: group/spawned chats have no ChatRuntime, so the task-done hook
      // in index.ts never sees them — trigger title generation from the first
      // real post instead (no-ops once a summary exists).
      this.deps.onTitleCandidate?.(chat);
      this.deps.emit({
        type: 'agent-turn',
        chatId: chat.id,
        agentName: this.displayName(agentName),
        kind: 'post',
      });
      return 'post';
    }

    // (6) Silence is not passing: no final output (empty / step exhaustion /
    // error) is a stall → the failure path.
    return 'stall';
  }

  /** Move the floor to the next agent in the fixed order (after the current). */
  private advanceFloor(state: TurnState): void {
    const idx = state.order.indexOf(state.floorHolder);
    const next = (idx + 1) % state.order.length;
    state.floorHolder = state.order[next];
    this.emitFloor(state);
  }

  /**
   * After an agent's turn (post or pass), update the ping-pong / pass counters
   * and advance the floor to the next agent in fixed order. Returns true when
   * the loop should end (all agents have passed → the floor returns to the
   * user).
   *
   * (2) A real post increments ping-pong UNLESS a task changed during the turn
   * (task progress resets it). A pass does not increment ping-pong but does
   * count toward "all agents passed".
   */
  private advanceAfterTurn(
    state: TurnState,
    chat: ChatMeta,
    result: TurnResult,
    taskBefore: number
  ): boolean {
    if (result === 'post') {
      const taskAfter = this.deps.tasks.load(chat.projectId).updatedAt;
      const taskChanged = taskAfter !== taskBefore;
      state.pingPong = taskChanged ? 0 : state.pingPong + 1;
      state.passesSincePost = 0;
      // ST rework: track who has spoken since the user's last message.
      if (state.spokenSinceUser && !state.spokenSinceUser.includes(state.floorHolder)) {
        state.spokenSinceUser.push(state.floorHolder);
      }
      state.lastSpeaker = state.floorHolder;
    } else {
      // pass
      state.passesSincePost += 1;
    }
    state.turnsSinceUser = (state.turnsSinceUser ?? 0) + 1;

    const strategy = chat.group?.strategy ?? 'natural-order';

    // ST rework: 'manual' — one response per user message; the floor returns
    // to the user immediately after the responder's turn.
    if (strategy === 'manual') {
      state.floorHolder = 'user';
      this.emitFloor(state);
      return true;
    }

    // ST rework: 'list' — each participant gets exactly one turn per user
    // message, in order; the floor returns to the user after the last.
    if (strategy === 'list') {
      if ((state.turnsSinceUser ?? 0) >= state.order.length) {
        state.floorHolder = 'user';
        this.emitFloor(state);
        return true;
      }
      this.advanceFloor(state);
      return false;
    }

    // 'natural-order' (default — including all spawned chats) + 'pooled':
    // (3) After the turn, the OTHER agents get the floor in fixed order.
    this.advanceFloor(state);

    // When every agent OTHER than the last poster has passed, the floor
    // returns to the user and the loop ends — a pass-only response must NOT
    // hand the floor back to the same agent for another turn. After a post,
    // passesSincePost is 0 and there are order.length - 1 other agents, so
    // that many passes means everyone else passed. (Acceptance scenario 4:
    // both agents pass once before the floor settles.)
    if (state.passesSincePost >= Math.max(1, state.order.length - 1)) {
      state.floorHolder = 'user';
      this.emitFloor(state);
      return true;
    }
    return false;
  }

  // --- Failure path (no silent deaths) -------------------------------------

  /**
   * Handle a stalled agent in the group loop. For the subagent (the task
   * owner), this is the full failure path (plan §6.3): mark the task blocked,
   * inject a partial REPORT (Status: failed) into the main chat, post a system
   * notice in both chats, close the spawned chat, and emit agent-ended
   * (failed). For the main agent (no task), it logs a notice and yields the
   * floor to the user.
   */
  private async handleStall(
    runtime: SpawnedChatRuntime,
    agentName: string,
    chat: ChatMeta
  ): Promise<void> {
    if (!chat.spawnedBy) {
      // ST rework: a user group chat — no task to block, no REPORT. Log and
      // yield the floor to the user (the chat stays open).
      this.postSystemNotice(
        chat,
        `⚠️ ${this.displayName(agentName)} stalled (no output). The floor returns to you.`
      );
      runtime.state.floorHolder = 'user';
      this.emitFloor(runtime.state);
      return;
    }
    if (agentName === 'main') {
      // The main agent stalled — log and yield to the user (no task to block).
      this.postSystemNotice(
        chat,
        'The main agent stalled (no output). Yielding the floor to the user.'
      );
      runtime.state.floorHolder = 'user';
      this.emitFloor(runtime.state);
      return;
    }
    await this.handleFailure(runtime, agentName, chat, 'stalled or exhausted its step budget');
  }

  /**
   * The full failure path for a subagent (plan §6.3): mark the task `blocked`,
   * synthesize a partial REPORT (Status: failed, with whatever artifacts
   * exist), inject it into the main chat, post a system notice in both chats,
   * close the spawned chat, and emit agent-ended (failed). Nothing hangs: the
   * subagent's turn has already ended (max-steps / error), and its per-agent
   * StopFlag + AbortController are no longer in flight.
   */
  private async handleFailure(
    runtime: SpawnedChatRuntime,
    agentName: string,
    chat: ChatMeta,
    reason: string
  ): Promise<void> {
    const mainChatId = chat.spawnedBy ?? '';
    const projectId = chat.projectId;
    const subName = chat.spawnedAgent ?? agentName;

    // (a) Mark the task blocked (clear the owner).
    const list = this.deps.tasks.load(projectId);
    const task = list.tasks.find((t) => t.owner === subName);
    if (task) {
      this.deps.tasks.edit(projectId, task.id, { status: 'blocked', owner: '' });
      this.deps.emit({
        type: 'task-updated',
        chatId: mainChatId,
        projectId,
        summary: this.deps.tasks.summary(projectId),
      });
    }

    // (b) Synthesize a partial REPORT (Status: failed).
    const report = [
      '## REPORT',
      task
        ? `- **Task:** ${task.title} (id: ${task.id})`
        : '- **Task:** (unknown)',
      '- **Status:** failed',
      `- **Summary:** The subagent ${subName} ${reason} before completing the task. ` +
        'No final REPORT was posted; this is a partial report generated by the harness.',
      '- **Artifacts:** none',
      `- **Floor:** ${this.deps.mainAgentName}`,
    ].join('\n');

    // (c) Inject the REPORT verbatim into the main chat (as an assistant message
    // named after the subagent) and into the main agent's live history.
    if (mainChatId) {
      const mainChat = this.deps.chats.loadChat(mainChatId);
      if (mainChat) {
        const reportMsg = { role: 'assistant' as const, content: report, name: subName };
        mainChat.messages.push(reportMsg);
        this.deps.chats.saveChat(mainChat);
        this.deps.getMainAgent(mainChatId)?.appendHistoryMessage(reportMsg);
      }
    }

    // (d) Post a system notice in both chats.
    this.postSystemNotice(
      chat,
      `⚠️ Subagent ${subName} ${reason}. The task is marked blocked and a REPORT was sent to the main chat.`
    );
    if (mainChatId) {
      const mainChat = this.deps.chats.loadChat(mainChatId);
      if (mainChat) {
        this.postSystemNotice(
          mainChat,
          `⚠️ Subagent ${subName} (chat ${chat.id}) ${reason}. See the REPORT above.`
        );
      }
    }

    // (e) Close the spawned chat (still readable via read_chat).
    chat.closed = true;
    this.deps.chats.saveChat(chat);

    // (f) Emit agent-ended (failed) so the renderer shows the indicator
    // (routed to the SPAWNED chat).
    this.deps.emit({
      type: 'agent-ended',
      chatId: chat.id,
      mainChatId,
      spawnedChatId: chat.id,
      agentName: subName,
      status: 'failed',
    });
  }

  // --- Helpers --------------------------------------------------------------

  /**
   * B.4 (ST rework): flag a membership change (character_add/remove, the group
   * popover, the chat:add-member IPC) for a chat. When a group loop is running,
   * the runtime is marked so the loop re-syncs its turn order + cached agents
   * at the next turn boundary (getOrCreateRuntime). No-op when no runtime
   * exists yet — the next getOrCreateRuntime reads the fresh chat state anyway.
   */
  noteMembershipChange(chatId: string): void {
    const runtime = this.runtimes.get(chatId);
    if (runtime) runtime.pendingMembership = {};
  }

  /**
   * Post a system notice to a chat (a persistent assistant message named
   * 'system'). Phase 4 renders messages with name 'system' as dim notices.
   * Also emits a log event so the notice is visible in the console. Public so
   * the D8 subagent-permission manager can post its request/decision notices
   * to the main chat (wired via MultiAgentDeps).
   */
  postSystemNotice(chat: ChatMeta, text: string): void {
    chat.messages.push({ role: 'assistant', content: text, name: 'system' });
    this.deps.chats.saveChat(chat);
    this.deps.emit({ type: 'log', level: 'info', message: `[${chat.id}] ${text}` });
  }
}
