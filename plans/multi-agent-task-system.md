# Implementation Plan — Multi-Agent (Character) System + Task System

> **Scope.** This plan covers the two headline features that must be built FIRST:
> 1. The **TASK system** (shared checklist)
> 2. The **MULTI-AGENT (character) system** (named subagents, spawn/turn-protocol, HANDOFF/REPORT)
>
> **Precedence.** Where `multi-agent system.txt` and `dothis-nov8.txt` conflict, `multi-agent system.txt` wins.
> **Planning only.** No implementation code — this is a concrete, file-specific plan a Code-mode subtask can execute directly.

---

## 1. Analysis of the current system

### 1.1 Agent loop — [`electron/main/agent.ts`](electron/main/agent.ts)
- `Agent` class with `runTask(userMessage, attachments?)` (line 308). Flow:
  1. Set up `AbortController`, clear `StopFlag`, reset `chatRotated`.
  2. Emit `task-start` (with attachment metadata).
  3. Push the `userMessage` to `this.history` (line 378).
  4. Build the system prompt via `deps.buildSystemPrompt(userMessage)` (async — may recall memories).
  5. Assemble `messages = [system, ...this.history]`.
  6. Loop up to `cfg().agent.maxSteps` (default 25): check stop → drain the loop-boundary `inbox` → `manageContext` (evict/summarize/truncate/cascade) → `llm.chat(...)` (streaming) → if `toolCalls`: for each, check stop, pass the approval gate if `gated`, `executeWithTimeout`, append the tool result; else push the final assistant message and `finish('done')`.
  7. `finally`: `drainQueue()` (auto-start the next queued message).
- Key hooks already present that we will reuse:
  - **`inbox` + `enqueueInboxMessage(from, text)`** (line 251) — drained at the top of each loop iteration (line 405). The comment explicitly says "the subagent design will use it as the mailbox." We will use it to deliver REPORTs / inter-agent notes at loop boundaries.
  - **`onHistoryChange`** (line 79) — fires on every history mutation so `index.ts` can persist the chat (debounced).
  - **`loadHistory(messages)` / `clearHistory()`** (lines 190/199) — used to restore/switch chats. We will reuse `loadHistory` to sync a subagent's history to a shared chat before each turn.
  - **`chatRotated`** flag (line 159) — set by `start_new_chat` so the loop ends cleanly.
- **Gap:** there is no way to run the agent loop on the *existing* history without pushing a new user message. We need a `runTurn()` for group-chat turns (see §3.2).

### 1.2 Chat storage — [`electron/main/chat-store.ts`](electron/main/chat-store.ts)
- One JSON file per chat in `Storage.chatsDir` (`chats/<chatId>.json`), each a full `ChatMeta` (id, agentId, title, createdAt, updatedAt, messages, attachments).
- `ChatStore` is synchronous, atomic (temp + rename), debounced by the caller (`index.ts` `scheduleChatSave`, 1000 ms).
- `createChat(agentId = 'main')`, `saveChat`, `loadChat`, `listChats(agentId?)`, `getMostRecent`, `deleteChat`.
- **Gap:** `ChatMeta` has a single `agentId` (string). It has no notion of multiple participants, a stable project id that survives rotation, or spawn lineage. We extend it (§2.5).

### 1.3 Tool registration — [`electron/main/registry.ts`](electron/main/registry.ts) + [`electron/main/tools/chats.ts`](electron/main/tools/chats.ts)
- `ToolRegistry` = `Map<string, Tool>`. `Tool = { name, description, inputSchema, approval: 'none'|'gated', execute(input, ctx) }`.
- `tools/chats.ts` is the canonical pattern to copy: `createChatTools(deps)` returns `list_chats` (approval `none`), `read_chat` (self-gated, kind `chat-access`), `start_new_chat` (self-gated, kind `new-chat`). Self-gating = the tool's `execute()` builds a `PermissionRequest` and suspends on the `PermissionGate`.
- New `task_*` and `agent_*` tools follow this exact shape (flat snake_case, `inputSchema`, `approval`, `execute`).

### 1.4 Character / agent definitions — [`electron/main/personality.ts`](electron/main/personality.ts) + [`characters/default.json`](characters/default.json)
- `CharacterCard` (chara_card_v2) loaded once at startup; `renderPersonalityBlock(card)` injects a `PERSONA` block into the system prompt; live reload on save.
- The card is the **main agent's** persona. It is a single card, not a pool.
- **Gap:** there is no agent *pool* (multiple named subagent definitions) and no per-agent model/toolset/sampling-preset. We add an `AgentStore` (§2.3) that is separate from (but composable with) the existing character-card system.

### 1.5 LLM client — [`electron/main/llm.ts`](electron/main/llm.ts)
- `LLMClient` resolves endpoint + sampling params from the global `AppConfig` via `resolveLlmConfig` (providers.ts). `samplingParams()` only includes params that are set.
- **Gap:** sampling params are global; there is no per-agent override. We add an optional constructor override so a subagent's `LLMClient` can use its own model + sampling preset (§3.3).

### 1.6 Context building / rotation — [`electron/main/index.ts`](electron/main/index.ts)
- `buildSystemPrompt(userMessage)` (line 224) order: base → autonomy → persona → memoryPolicy → memoriesBlock → chatsBlock → skillsBlock → contextBlock. **This is where the compact task-list block is injected** (§3.4).
- `rotateChat(reason)` / `startNewChat()` save the current chat, create a new `ChatMeta`, clear the agent history, and emit `chat-rotated`. The new chat currently gets a fresh id and no link to the old one. We make it inherit a stable `projectId` so the task list survives (§3.4).

### 1.7 Renderer — [`electron/renderer/renderer.js`](electron/renderer/renderer.js) + [`index.html`](electron/renderer/index.html) + [`docking.js`](electron/renderer/docking.js)
- Dockable panels via `window.Panels.register({ id, title, icon, defaultLocation, defaultSize, content, onActivate, ... })`. Existing panels: terminal, chat, context, thinking, memory, character, mcp.
- The **chat list** is currently a panel above the input row toggled by the 🗂 button (`#chat-list`, `renderChatList` line 3751). Item 12 wants it as a **tab** alongside 'Chat'.
- The **character panel** (`buildCharacterPanel` line 2814) edits the single main-agent card via `CHAR_FIELDS`. We extend it to edit the agent pool (§6.3).
- `onUIEvent` switch handles all `UIEvent`s. We add new events for tasks + multi-agent (§2.6).

### 1.8 Reconciliation with existing plans
- [`plans/subagent-design.md`](plans/subagent-design.md) describes **isolated** subagents (own context, mailbox, tiers, sync/async). **The spec supersedes this**: the multi-agent system is *conversational* — subagents share a chat with the user + main agent, take turns, and report back. We reuse the *ideas* (per-agent `LLMClient`, filtered tool registry, per-agent `StopFlag`, namespaced UIEvents, `Agent` reuse) but **not** the isolated-context/mailbox/tier model.
- [`plans/assistant-architecture.md`](plans/assistant-architecture.md) and [`plans/implementation-plan.md`](plans/implementation-plan.md) remain valid for the surrounding system; this plan layers on top.

---

## 2. Data models

All new types go in [`electron/shared/types.ts`](electron/shared/types.ts) (shared by main + renderer).

### 2.1 Task
```ts
export type TaskStatus = 'pending' | 'in_progress' | 'done' | 'blocked';

export interface Task {
  id: string;              // 't-<base36ts>-<rand>'
  title: string;
  status: TaskStatus;
  parent: string | null;   // parent task id (null = top-level)
  note?: string;
  tags?: string[];
  owner?: string;          // agent name — set to the subagent on spawn, cleared on end
  createdAt: number;
  updatedAt: number;
  // `num` (hierarchical display number, e.g. "1.1.2") is COMPUTED, not stored.
}
```

### 2.2 TaskList (per project)
```ts
export interface TaskList {
  projectId: string;       // stable project id (main-chat lineage) — survives rotation
  tasks: Task[];           // flat array; array order = sibling order (drives numbering)
  updatedAt: number;
}
```
- Stored in `tasks/<projectId>.json` (new `Storage.tasksDir`).
- **Numbering** is computed by a tree walk in array order: top-level tasks get `1,2,3…`; children get `<parent.num>.<index>` (1-based). Max depth 3. Siblings are always contiguous (`1,2,3` — never `1,3,4`) because numbering is derived from live array position, not stored.
- **Parent auto-derive:** a parent with subtasks derives to `done` only when *all* subtasks are `done` (manual override via `task_edit` allowed).

### 2.3 AgentDefinition + SamplingPreset
```ts
export interface SamplingPreset {
  name: string;
  temperature?: number;
  topP?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  maxTokens?: number;
}

export interface AgentDefinition {
  name: string;              // unique human-readable name (e.g. 'Iris')
  persona: string;           // system-prompt fragment
  model?: string;            // model name; optional → defaults to the main model
  allowedTools?: string[];   // restricted toolset; default = SUBAGENT_DEFAULT_TOOLS
  spawnable: boolean;        // whether the main agent may spawn this agent
  samplingPreset?: string;   // name of a SamplingPreset
  avatar?: string;           // optional avatar (data URL or path)
}
```
- Stored in a single `agents.json` in the storage root: `{ agents: AgentDefinition[], presets: SamplingPreset[] }`. This is the **static pool** (user-defined pool is deferred to post-v1, but editing existing definitions is in scope via the character tab).

### 2.4 ChatMeta extensions
```ts
export interface ChatMeta {
  id: string;
  agentId: string;          // existing — primary agent ('main' or a subagent name)
  projectId: string;        // NEW — stable project id (task-list scope); survives rotation
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  attachments: ChatAttachmentRef[];
  // NEW multi-agent fields:
  participants?: string[];  // agent names in the chat, e.g. ['main','Iris'] (user is implicit)
  spawnedBy?: string;       // chat id of the main chat that spawned this (spawned chats only)
  spawnedAgent?: string;    // the subagent name (spawned chats only)
  closed?: boolean;         // true once agent_end() closed a spawned chat (still readable)
}
```
- `loadChat` backfills `projectId` (generates one if missing) and defaults `participants` to `[agentId]`.

### 2.5 Spawned / group chat structure
- A **spawned chat** is a normal `ChatMeta` with `participants = ['main', <subagent>]`, `spawnedBy = <mainChatId>`, `spawnedAgent = <subagent>`, `closed = false`.
- Its **first message** is the HANDOFF block (authored by the main agent, role `assistant`, `name: 'main'`).
- The **shared task list** is the one keyed by the main chat's `projectId` (the spawned chat inherits it).
- On `agent_end`, `closed = true`; the chat remains readable via `read_chat`.

### 2.6 New UIEvents (add to the `UIEvent` union)
```ts
| { type: 'task-updated'; projectId: string; summary: string }        // task list changed
| { type: 'agent-spawned'; mainChatId: string; spawnedChatId: string; agentName: string }
| { type: 'agent-ended';   mainChatId: string; spawnedChatId: string; status: 'done'|'blocked'|'failed' }
| { type: 'agent-turn';    chatId: string; agentName: string; kind: 'start'|'pass'|'post' }  // turn-protocol trace
| { type: 'group-floor';   chatId: string; holder: string }           // who has the floor ('user' or an agent name)
```
- `agent-turn` / `group-floor` drive the live "who's speaking" indicator and the logged passes.

---

## 3. File-by-file change plan

### 3.1 NEW files

| File | Purpose |
|---|---|
| [`electron/main/tasks.ts`](electron/main/tasks.ts) | `TaskStore` (load/save per projectId) + all task operations (add/done/undone/edit/move/del/list/summary) + numbering + parent auto-derive + compact-block renderer. |
| [`electron/main/agents.ts`](electron/main/agents.ts) | `AgentStore` (load/save `agents.json`), `seedAgents()` (default pool + default preset), `getAgent(name)`, `listAgents()`, `SUBAGENT_DEFAULT_TOOLS` constant. |
| [`electron/main/multi-agent.ts`](electron/main/multi-agent.ts) | `MultiAgentManager`: spawn/end/status, the turn-protocol state machine, routing, ping-pong guard, failure path, REPORT injection. |
| [`electron/main/tools/tasks.ts`](electron/main/tools/tasks.ts) | `createTaskTools(deps)` → the 8 `task_*` tools. |
| [`electron/main/tools/agent-tools.ts`](electron/main/tools/agent-tools.ts) | `createAgentTools(deps)` → `agent_spawn`, `agent_end`, `agent_status`. |

### 3.2 MODIFIED files

| File | Changes |
|---|---|
| [`electron/shared/types.ts`](electron/shared/types.ts) | Add `TaskStatus`, `Task`, `TaskList`, `SamplingPreset`, `AgentDefinition`; extend `ChatMeta` (§2.4); add the 5 new `UIEvent`s (§2.6). |
| [`electron/main/agent.ts`](electron/main/agent.ts) | Refactor `runTask` to extract the core loop into a private `runLoop(opts)`. Add public **`runTurn(queryHint?)`** that runs the loop on the *existing* history without pushing a new user message (for group-chat turns). `runTurn` emits `agent-turn`-compatible events and does not `drainQueue`. |
| [`electron/main/llm.ts`](electron/main/llm.ts) | Constructor accepts optional `overrides?: { model?: string; sampling?: SamplingPreset }`. `applyConfig` applies them (model + sampling params) after resolving the base config, so a subagent's client uses its own model + preset. |
| [`electron/main/chat-store.ts`](electron/main/chat-store.ts) | `createChat` accepts `{ projectId?, participants?, spawnedBy?, spawnedAgent? }`; `loadChat` backfills `projectId`/`participants`; `saveChat` preserves the new fields. |
| [`electron/main/index.ts`](electron/main/index.ts) | Instantiate `TaskStore`, `AgentStore`, `MultiAgentManager`. Register `task_*` + `agent_*` tools. Wire `task:run` to route spawned-chat messages through the manager. `buildSystemPrompt` injects the compact task-list block + the available-agent list. `rotateChat`/`startNewChat` inherit `projectId`. New IPC: `task:list`, `task:summary`, `agents:list`, `agents:save`, `agents:pick`, `group:controls`. `createAgent` builds per-agent `LLMClient`s for the pool. |
| [`electron/main/config.ts`](electron/main/config.ts) | Change `DEFAULTS.llm.temperature` → **1.0**, `topP` → **0.95** (item 18). Add `multiAgent` section (§8). |
| [`electron/main/storage.ts`](electron/main/storage.ts) | Add `tasksDir` (`tasks/`) + `taskPath(projectId)` + `agentsPath` (`agents.json`); include in `ensureDirs`. |
| [`electron/main/preload.ts`](electron/main/preload.ts) | Expose the new IPC methods + `onTaskUpdated`, `onAgentSpawned`, `onAgentEnded`, `onAgentTurn`, `onGroupFloor` listeners. |
| [`electron/renderer/renderer.js`](electron/renderer/renderer.js) | New **Task panel** (`Panels.register`); extend the **Character panel** to edit the agent pool; convert the **chat list** to a tab with active-agents + current-chat indicator; render multi-agent messages (per-agent avatar/name); in-chat task-list rendering; consume the new UIEvents. |
| [`electron/renderer/index.html`](electron/renderer/index.html) | Add the chat-list **tab** markup (alongside 'Chat'); the Task panel container is built by JS (no static markup needed). |
| [`electron/renderer/styles.css`](electron/renderer/styles.css) | Styling for the task checklist, agent-pool editor, group controls, chat-list tab, multi-agent message attribution, themed scrollbars (item 7). |

---

## 4. New tools — exact signatures + behavior

All tools are created by a `create*Tools(deps)` factory (mirroring [`tools/chats.ts`](electron/main/tools/chats.ts)) and registered in `createAgent()` ([`index.ts`](electron/main/index.ts) line 378). `deps` carries the `TaskStore`, `AgentStore`, `MultiAgentManager`, the current `projectId`, and the `emit`/approval callbacks.

### 4.1 Task tools (`electron/main/tools/tasks.ts`)

| Tool | Signature | Behavior |
|---|---|---|
| `task_add` | `(title, parent?, note?, tags?) -> {id, num}` | Append a `Task` (status `pending`) to the current project's list. If `parent` is given, validate it exists and depth < 3. Insert after the parent's last child (or at top-level end). Return the new `id` + computed `num`. Emit `task-updated`. |
| `task_done` | `(id) -> {ok, num}` | Set status `done`, bump `updatedAt`. Then run **parent auto-derive**: if every sibling+child under each ancestor is `done`, set the ancestor `done` (unless manually overridden). Emit `task-updated`. |
| `task_undone` | `(id) -> {ok, num}` | Set status `pending`. Clear any auto-derived `done` on ancestors that are no longer fully done. Emit `task-updated`. |
| `task_edit` | `(id, {title?, note?, tags?, status?, owner?}) -> {ok}` | Update the given fields. If `status` is set manually, mark the task `manuallySet` so auto-derive doesn't clobber it. Emit `task-updated`. |
| `task_move` | `(id, before? \| after?) -> {ok, num}` | Reorder within the flat array so the task sits before/after the referenced sibling. Renumbering is automatic (derived). Reject cross-parent moves that would exceed depth 3. Emit `task-updated`. |
| `task_del` | `(id) -> {ok}` | Remove the task **and its subtree**. Siblings renumber contiguously. Emit `task-updated`. |
| `task_list` | `(filter?) -> rendered checklist` | Render the full checklist (see §5.3). `filter` is optional: `'open'` (not done), `'blocked'`, or a tag. The rendered text is returned as the tool result **and** emitted so the chat window + Task tab render it. |
| `task_summary` | `() -> one line` | Return e.g. `"5/9 done, 1 in progress, 1 blocked"`. Also returns the counts object for the UI. |

All task tools: `approval: 'none'` (they are low-risk, shared-state edits). `inputSchema` is a strict JSON Schema (`additionalProperties: false`).

### 4.2 Agent tools (`electron/main/tools/agent-tools.ts`)

| Tool | Signature | Behavior |
|---|---|---|
| `agent_spawn` | `(agent_name, handoff_message, task_id?) -> spawned_chat_id` | **Gated** (kind `new-chat`, like `start_new_chat`). Validate `agent_name` is in the pool and `spawnable`. Enforce `maxActiveSpawnedChats` (default 3) per main chat. Create the spawned `ChatMeta` (`participants ['main', agent_name]`, `spawnedBy`, `spawnedAgent`, inherited `projectId`). Post the `handoff_message` as the first message (role `assistant`, `name 'main'`). If `task_id` given, set that task's `owner` to `agent_name` and status `in_progress`. Start the subagent's first turn (it reads the HANDOFF). Return the `spawned_chat_id`. Emit `agent-spawned`. |
| `agent_end` | `(chat_id?) -> {status}` | Called by the subagent. Parse the subagent's last REPORT block. Mark the task `done`/`blocked`/`failed` per the REPORT status (clear `owner`). Set the spawned chat `closed = true`. **Inject the REPORT verbatim into the main chat** (as an `assistant` message, `name <subagent>`). Hand the floor to the main agent (main chat). Emit `agent-ended`. |
| `agent_status` | `(chat_id?) -> 'running'\|'ended'\|'failed'` | Return the spawned chat's status (running while open, ended/failed after `agent_end` or the failure path). |

`agent_spawn` is the only gated agent tool; `agent_end`/`agent_status` are `approval: 'none'`.

---

## 5. HANDOFF / REPORT block formats + injection

### 5.1 HANDOFF block (markdown, posted by the main agent)
Posted in the **main chat** (so the user sees the delegation) and as the **first message** of the spawned chat.
```
## HANDOFF
- **From:** <main agent name>
- **To:** <subagent name>
- **Task:** <title> (id: <task_id>)
- **Context:** <context the subagent needs — it has no other history>
- **Deliverable:** <what "done" looks like>
- **Constraints:** <optional constraints>
- **Floor:** <subagent name>
```

### 5.2 REPORT block (markdown, posted by the subagent)
```
## REPORT
- **Task:** <title> (id: <task_id>)
- **Status:** done | blocked | failed
- **Summary:** <2–5 sentences, self-contained>
- **Artifacts:** <comma-separated paths, or "none">
- **Open Questions:** <optional>
- **Cost:** <N> turns, <M> tokens
- **Floor:** <main agent name>
```

### 5.3 Checklist rendering (`task_list` output + Task tab)
```
[ ] 1. Top-level task
[~]   1.1 In-progress subtask        (owner: Iris)
[ ]     1.1.1 Nested subtask
[x] 2. Done task
[!] 3. Blocked task
```
- Markers: `[ ]` pending, `[x]` done, `[~]` in_progress, `[!]` blocked. 2-space indent per level. Owner shown in parens when set.

### 5.4 Injection method
- **HANDOFF → spawned chat:** `agent_spawn` appends it to the spawned chat's `messages` as the first message before the subagent's first turn.
- **REPORT → main chat:** `agent_end` (and the failure path) appends the REPORT text to the **main chat's** `messages` (role `assistant`, `name <subagent>`), persists the main chat, and emits `agent-ended` so the renderer renders it. The main agent's next turn sees it in its history.
- **Compact task block → system prompt:** `buildSystemPrompt` appends a compact block (see §3.4) so the task state survives rotation.

---

## 6. Turn protocol

Implemented in `MultiAgentManager` ([`electron/main/multi-agent.ts`](electron/main/multi-agent.ts)). Applies to **spawned chats** (2+ agents). The main chat (single agent) uses the existing `runTask` flow unchanged.

### 6.1 State
```ts
interface TurnState {
  chatId: string;
  order: string[];          // fixed agent order, e.g. ['main','Iris']
  floorHolder: string;      // 'user' or an agent name
  pingPong: number;         // consecutive agent→agent exchanges w/o user input or task progress
  lastPostWasUser: boolean;
  pendingUserMessage: string | null;  // set when the user preempts
}
```

### 6.2 Rules
1. **User posts** → `floorHolder='user'`, `lastPostWasUser=true`, `pingPong=0`. **Routing** picks the first responder:
   - Spawned chat: the **subagent** — unless the user names the main agent (detected by the main agent's name appearing in the message), in which case the **main agent**.
   - Main chat: the **main agent**.
2. **Agent's turn** → `MultiAgentManager.runAgentTurn(agent, sharedHistory, queryHint)`:
   - `agent.loadHistory(sharedHistory)` (sync), `await agent.runTurn(queryHint)`, then merge the new messages back into `sharedHistory` (slice from the pre-turn length).
   - **Pass detection:** the agent's system prompt instructs it to output exactly `[PASS]` when it has nothing to add. If the final message is `[PASS]`, the manager logs a system notice `[<agent> passed]` (emits `agent-turn kind:'pass'`), does **not** merge the `[PASS]` text into `sharedHistory`, and moves the floor to the next agent in `order`.
   - **Real post:** merge the message, emit `agent-turn kind:'post'`, `pingPong++` (reset if a task changed during the turn — the manager checks the task list's `updatedAt`).
3. **Priority order:** after an agent posts, the *other* agents get the floor in fixed `order` (starting after the poster). Each replies or passes. When all have passed, the floor returns to the user.
4. **Ping-pong guard:** if `pingPong >= cfg.multiAgent.pingPongCap` (default 5) with no user input or task progress, yield the floor to the user (emit `group-floor holder:'user'`).
5. **User preemption:** at every turn boundary the manager checks `pendingUserMessage`. If set, it aborts the agent→agent loop and routes to the user's message first (rule 1).
6. **Silence is not passing:** an agent only passes by explicitly emitting `[PASS]`; a missing/empty response is treated as a stall (see §6.3), not a pass.

### 6.3 Failure path (no silent deaths)
If a subagent dies, stalls (no progress within `toolTimeoutMs`/`maxSteps`), or exhausts its budget without `task_done`:
- The manager marks the task `blocked`.
- It synthesizes a partial REPORT (`Status: failed`, with whatever artifacts exist) and injects it into the main chat.
- It posts a system notice in both chats and emits `agent-ended status:'failed'`.
- The spawned chat is closed. Nothing hangs (the per-agent `StopFlag` + `AbortController` are aborted).

### 6.4 Per-agent runtime
Each agent in a chat is a distinct `Agent` instance (the main agent has one instance *per chat it is in*):
- Own `LLMClient` (model + sampling preset from its `AgentDefinition`).
- Own filtered `ToolRegistry` (a thin wrapper listing only `allowedTools`; unknown/hallucinated tools fail safely via the existing "Unknown tool" path).
- Own `StopFlag`.
- `buildSystemPrompt` = base subagent rules + its `persona` + the group context (who's in the chat, the shared task list, the `[PASS]` instruction).
- Subagents get `SUBAGENT_DEFAULT_TOOLS` by default (no `terminal`/`mouse`/`screenshot` — those stay with the main agent; GUI access is deferred).

---

## 7. UI changes

### 7.1 Task tab (new dockable panel)
- `Panels.register({ id:'tasks', title:'Tasks', icon:'✅', defaultLocation:'right', defaultSize:320, content: buildTaskPanel })`.
- Renders the current project's checklist (§5.3). Live-updates on `task-updated`. Shows the `task_summary` line in the header.
- Also renders **in the chat window** when `task_list` is called (the tool result is a normal tool bubble).

### 7.2 In-chat task rendering
- `task_list` / `task_summary` tool results render as collapsible tool bubbles (existing `addToolMessage` path) with the checklist markdown.

### 7.3 Character tab → agent-pool editor
- Extend `buildCharacterPanel` ([`renderer.js`](electron/renderer/renderer.js) line 2814): add an **Agents** section listing the pool (name, model, spawnable, preset). Clicking an agent opens an editor form: `persona` (textarea), `model` (input), `allowedTools` (comma list), `spawnable` (checkbox), `samplingPreset` (select from presets), `avatar` (pick). A **Presets** sub-section lists/edits `SamplingPreset`s.
- New IPC: `agents:list`, `agents:save` (persists `agents.json` + reloads), `agents:pick` (avatar).
- Fixes item 7: the panel body is scrollable (`overflow-y:auto`) and scrollbars are themed.

### 7.4 Group controls (SillyTavern pattern)
- For a spawned chat, a **Group** section (in the chat pane header or a small panel) with:
  - **Reply strategy** (default "Natural order" = the fixed `order`).
  - **Generation handling mode** (default "Swap character cards" = each turn uses the floor-holder's persona).
  - **Per-member** mute / reorder / remove buttons + **Add member** (from the pool).
- Persisted per chat in `ChatMeta` (new optional `group?: { strategy, handling, muted: string[], order: string[] }`). v1 implements natural-order + swap-cards + mute/reorder/remove; "add members" is schema-ready.

### 7.5 Chat list → tab (item 12)
- Convert `#chat-list` from a button-toggled panel into a **tab** alongside 'Chat' (in the chat pane's tab bar).
- Each entry shows: **title**, **last activity** (time/date), **active agents** (avatars/names from `participants` + live `agent-turn` state), and a **current-chat indicator** (highlight on `currentChatId`).
- Reuses `renderChatList` (line 3751) + `formatChatDate`; adds the agents row + indicator.

### 7.6 Multi-agent message rendering
- Assistant messages carry a `name` (agent). The renderer shows the agent's avatar + name on the bubble (extend `makeAvatarEl`/`addMessage` to accept an agent name). Passes render as a dim system notice.

---

## 8. Sensible defaults (every value)

| Setting | Default | Source |
|---|---|---|
| `llm.temperature` | **1.0** | item 18 (changed from 0.7) |
| `llm.topP` | **0.95** | item 18 (changed from 1) |
| `llm.presencePenalty` | 0 | existing |
| `llm.frequencyPenalty` | 0 | existing |
| `llm.maxTokens` | undefined (model max) | existing |
| `multiAgent.maxActiveSpawnedChats` | **3** (per main chat, adjustable) | spec |
| `multiAgent.depthLimit` | **1** (subagents can't spawn) | spec |
| `multiAgent.pingPongCap` | **5** (consecutive agent→agent exchanges) | spec |
| `multiAgent.subagentMaxSteps` | **15** | new (vs 25 main) |
| `multiAgent.subagentDefaultTools` | `['time','list_context','read_chat','task_add','task_done','task_undone','task_edit','task_move','task_del','task_list','task_summary','agent_end','agent_status','memory__*']` (no terminal/mouse/screenshot) | spec (GUI stays with main) |
| `tasks.maxDepth` | **3** | spec |
| `agents.presets[0]` | `{ name:'default', temperature:1.0, topP:0.95 }` | item 18/19 |
| `agents.agents` (seeded pool) | 2–3 spawnable subagents (e.g. a researcher, a coder) + the main `Assistant` (spawnable:false) | new |
| Group reply strategy | "Natural order" | SillyTavern ref |
| Group generation handling | "Swap character cards" | SillyTavern ref |

---

## 9. Phased implementation order

Each phase is small enough to verify independently. **Task system first**, then agent pool/presets, then spawn/turn-protocol, then UI polish.

### Phase 1 — Task system (shared checklist)
1. `types.ts`: add `Task`, `TaskStatus`, `TaskList`, `task-updated` UIEvent.
2. `storage.ts`: add `tasksDir` + `taskPath`.
3. `tasks.ts` (new): `TaskStore` + all operations + numbering + parent auto-derive + compact renderer.
4. `tools/tasks.ts` (new): the 8 `task_*` tools.
5. `index.ts`: instantiate `TaskStore`, register task tools, add `projectId` to chat creation/rotation, inject the compact task block into `buildSystemPrompt`, add `task:list`/`task:summary` IPC.
6. `preload.ts` + `renderer.js`: Task panel + in-chat rendering + `task-updated` handling.
- **Verify:** add/done/edit/move/del tasks; numbering stays contiguous; parent auto-completes; list survives `start_new_chat` rotation and is re-injected.

### Phase 2 — Agent pool + sampling presets
1. `types.ts`: add `AgentDefinition`, `SamplingPreset`.
2. `storage.ts`: add `agentsPath`.
3. `agents.ts` (new): `AgentStore` + `seedAgents()` + `SUBAGENT_DEFAULT_TOOLS`.
4. `llm.ts`: constructor `overrides` (model + sampling preset).
5. `config.ts`: temperature 1.0 / topP 0.95 defaults + `multiAgent` section.
6. `index.ts` + `preload.ts`: `agents:list`/`agents:save`/`agents:pick` IPC; build per-agent `LLMClient`s.
7. `renderer.js` + `styles.css`: character-tab agent-pool editor + presets editor (scrollable, themed).
- **Verify:** edit an agent's persona/model/preset/toolset; spawn a subagent on a different model + preset (manual test); defaults are 1.0/0.95.

### Phase 3 — Spawn + turn protocol
1. `types.ts`: extend `ChatMeta`; add `agent-spawned/ended`, `agent-turn`, `group-floor` UIEvents.
2. `chat-store.ts`: support the new `ChatMeta` fields.
3. `agent.ts`: refactor `runTask` → `runLoop`; add `runTurn(queryHint?)`.
4. `multi-agent.ts` (new): `MultiAgentManager` (spawn/end/status, turn state machine, routing, ping-pong guard, failure path, REPORT injection).
5. `tools/agent-tools.ts` (new): `agent_spawn` (gated), `agent_end`, `agent_status`.
6. `index.ts`: wire the manager into `task:run` (route spawned-chat messages), register agent tools, per-agent `Agent` construction.
- **Verify (acceptance scenarios 1–8):** spawn → 3-participant chat with HANDOFF first; subagent asks a clarifying question; user names the main agent (routing override); both agents pass once (logged); `task_done` → `[x]` + parent auto-complete; `agent_end` → REPORT in main chat + closed/readable; kill/stall → task blocked + failed REPORT; user interrupts mid-ping-pong → agents respond to user first.

### Phase 4 — UI polish (group controls + chat-list tab)
1. `renderer.js` + `index.html` + `styles.css`: chat list as a tab (title, last activity, active agents, current-chat indicator).
2. Group controls (reply strategy, generation handling, per-member mute/reorder/remove, add members) for spawned chats.
3. Multi-agent message attribution (per-agent avatar/name), pass notices, live floor indicator.
- **Verify:** chat-list tab shows active agents + current indicator; group controls mute/reorder members; messages are attributed to the right agent.

---

## 10. Risks / open questions
1. **`runTurn` refactor risk.** Extracting the loop from `runTask` touches the most critical code. Mitigation: keep `runTask` behavior byte-identical (same events, same history mutations); add a focused test that a single-agent chat behaves exactly as before.
2. **Shared-history merge.** Merging a subagent's post-turn history back into the shared chat must not duplicate or drop messages. Mitigation: merge by slicing from the pre-turn length; context-management content mutations are by-reference and already shared.
3. **Pass detection reliability.** Local models may not emit exactly `[PASS]`. Mitigation: accept a small set of pass phrases + the marker; treat ambiguity as a real post (safer than a false pass).
4. **Main agent in two chats.** The main agent has one `Agent` instance per chat it is in. The REPORT bridges chats. Confirm this matches the intended "the main agent is present in the spawned chat" semantics.
5. **`agents.json` vs directory.** A single file is simplest for a static pool; a directory (one file per agent) scales better for a user-defined pool (post-v1). Schema is directory-compatible.
