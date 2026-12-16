# Implementation Plan — 39-Item Work Order (dothis-11-15)

Planning only. All 13 locked decisions (D1–D13) are respected and override the work order.
Codebase: Electron, TS main (`electron/main/`), vanilla-JS renderer (`electron/renderer/`), shared types in `electron/shared/types.ts`.

---

## 1. MULTI-CHAT CONCURRENT ARCHITECTURE (D1) — the foundation

### 1.1 Main process: per-chat Agent registry

**New file `electron/main/chat-runtime.ts`**

- `class ChatRuntime` — one per open chat. Owns:
  - `agent: Agent` (built via the existing `createAgent()` factory, but with a **per-chat `ContextManager`** and a **per-chat `projectId`** = the chat id, per D2)
  - `queue: string[]` — per-chat FIFO of pending user messages (replaces the single global FIFO in `index.ts`)
  - `busy: boolean`, `pendingUserBubbles: number`
  - `inbox: string[]` — loop-boundary nudges (reuses the mechanism `multi-agent.ts` already uses for `handFloorToMain`)
  - `saveChain: Promise<void>` — per-chat save serialization (fixes item 26, see 1.5)
  - `stopFlag` + `AbortController` (per-chat, from the agent/LLM client)
- `class ChatRuntimeRegistry` — `Map<chatId, ChatRuntime>` with:
  - `getOrCreate(chatId, chatMeta)` — lazy build (agent, context manager seeded from the chat's stored messages/attachments)
  - `stopChat(chatId)` — stop the chat's main agent **and every subagent runtime spawned from it** (D10): set stop flags, abort in-flight LLM calls, deny that chat's pending approvals, report `task-done('stopped')` per running task
  - `stopAll()` — every runtime (global hotkey path)
  - `interruptAndRun(chatId, text)` / `queueMessage(chatId, text)` — the D7 paths
  - `purge(chatId)` — on chat delete: stop, drop from map, purge context items (item 21)

**`electron/main/index.ts` changes**

- Delete the single `agent` / `currentChatId` / global queue / global `agentBusy`. Replace with the registry.
- IPC `runTask` becomes `runTask(chatId, text, refs?, referenced?)`. If the runtime is busy → the renderer has already chosen: a new IPC `busyAction(chatId, 'interrupt' | 'queue', text)` is called by the renderer's busy prompt (the renderer shows the prompt; main just executes the chosen action).
- New IPC: `stopChat(chatId)`, `stopAll()`, `chatClose(chatId)` (tab closed — runtime stays alive in background, per D1), `approvalPause(id)` / `approvalResume(id)` (D9).
- **Every chat-scoped UIEvent now carries `chatId`** (see types below). `emit` is wrapped so the runtime's chatId is stamped automatically.
- `emergency.ts` hooks change from single-agent closures to registry calls: `setStopFlag → registry.stopAll()`, `interrupt → registry.abortAll()`, `denyPendingApprovals → gate.denyAll()`. The in-UI Stop button (per tab) calls `stopChat(activeChatId)` (D10: stops all agents in that chat incl. subagents). Item 39 is satisfied by this.

**`electron/shared/types.ts` changes**

- Add `chatId: string` to: `task-start`, `task-done`, `thinking`, `delta`, `first-token`, `tool-start`, `tool-end`, `approval-request`, `approval-resolved`, `queue-updated`, `context-usage`, `context-action`, `memory-access`, `context-notification`, `chat-rotated`, `task-updated`, `agent-turn`, `group-floor`, `timer-fired`, `agent-spawned`, `agent-ended`, `agent-status`.
- `thinking` event gains `agentName: string` (item 15).
- New events: `chat-deleted {chatId}`, `chat-attachments-updated {chatId, attachments}` (item 34), `agent-updated {agent}` (item 30 retroactive portraits), `subagent-perm-request {chatId, request}` and `subagent-perm-decision {chatId, requestId, decision, byAgent}` (D8), `timer-fired` gains `taskId?/taskTitle?` (D5).
- `PermissionRequest` gains `waitSeconds?: number` (D9).
- `AgentDef` gains `autoApprovedTools?: string[]` and `avatarPath?: string` (items 19/30).
- `TimerEntry` gains `markDoneOnFire?: boolean` (D5).
- `Config.agent` gains `approvalWaitSeconds?: number` (default 120; D9).

### 1.2 Renderer: chat tabs + per-chat views

**New file `electron/renderer/chat-view.js`** — `class ChatView`

- One instance per open chat tab. Owns ALL state currently global in `renderer.js`: `messagesEl`, `inputEl`, `attachments[]`, `atMenu*`, `currentAssistantEl/Body/Raw`, `streamRenderTimer`, `thinkingText/SegmentText/BubbleEl/Body`, `runningTools`, `agentBusy`, `queuedMessages`, `pendingUserBubbles`, `pinnedToBottom`, `currentSpeaker`, group-bar state, approval banner state, context meter, status bar, busy prompt.
- `ChatView.build(containerEl)` — clones the chat-pane DOM (currently the static `#chat-pane` subtree in `index.html`) into the container. The static `#chat-pane` in `index.html` becomes a `<template id="chat-view-template">`.
- `ChatView.handleEvent(e)` — the body of today's `onUIEvent` switch, now operating on the view's own DOM/state.
- `ChatView.send()` — today's `send()`, using the view's own `agentBusy`; when busy → show the view's own busy prompt (D7).
- `ChatView.restore(chat, previews)` — today's `renderRestoredChat`.

**`electron/renderer/renderer.js` changes**

- New `chatViews = new Map<chatId, ChatView>()` + `activeChatId`.
- The top-level `window.assistant.onUIEvent(e)` becomes a **router**: `const v = chatViews.get(e.chatId); if (v) v.handleEvent(e);` plus global concerns (emergency banner, logs, tab badges: if a background chat emits `task-start`/`task-done`, update its tab title with a "●" busy marker).
- **Chat tabs via the existing docking system** (`docking.js` already supports multiple panels as tabs in one leaf, dynamic `Panels.register`, `Panels.activate`, `Panels.hide`):
  - Opening a chat (Previous Chats row click, `chat:opened`, spawn) → if no panel `chat:<id>` exists, `Panels.register({ id: 'chat:'+id, title: 'Chat - ' + (chat.title||'New chat'), content: (el) => new ChatView(el, id), onActivate, onDeactivate, closable: true, onClose: () => window.assistant.chatClose(id) })`, then `Panels.activate('chat:'+id)`.
  - Tab title updates live on `chatTitleChanged` (item 6: "Chat - $topic", grows with title).
  - Hover (x) close: docking tab bar gets a per-tab close button (new in `docking.js`, see item 8 section) — closing hides the panel; **the runtime keeps running in the background** (D1). Re-opening re-registers the panel and the view re-renders from `chatOpen(id)` (history) + a new IPC `chatLiveState(id)` (busy, queue, current thinking/streaming text) so a background chat's in-flight turn is visible when you return.
  - `chat-deleted` event → close that tab, then open the **next most recent** chat (item 18; main process picks it and sends `chat:opened`).
- **Item 5**: remove `#btn-chat-list` (🗂) from the input row; rename the panel registered as `chats` to **"Previous Chats"** (its `title` in the `Panels.register` call in `renderer.js`).
- **Item 20 (thinking per chat)**: thinking state lives in `ChatView`; `thinking` events carry `chatId` + `agentName`; a background chat's thinking accumulates in its runtime (main keeps the segment text) and is delivered via `chatLiveState` on tab open. Switching tabs can no longer interleave thinking.
- **Item 26 (save race)**: renderer side — `chatNew()`/`chatOpen()` IPCs now resolve only after main has flushed the previous chat's saves (1.5); the view is only cleared after the promise resolves.
- **Item 18 (delete active)**: main-side atomic (1.5); renderer just reacts to `chat-deleted` + `chat:opened`.

### 1.3 Multi-agent manager under per-chat agents

**`electron/main/multi-agent.ts` changes**

- `startSubagentTurn(spawnedChatId)` now creates the subagent's `Agent` **inside a `ChatRuntime` for the spawned chat** (the spawned chat is a real tab — the renderer opens it on `agent-spawned`). The subagent's events carry the spawned chat's `chatId`.
- `handFloorToMain(mainChatId, agentName)` → `registry.get(mainChatId).deliverInbox(nudge)` or start a turn if idle (same semantics, now via the registry).
- New `interruptChat(chatId)`: stops the main runtime + all subagent runtimes whose `spawnedBy === chatId` (used by D7 Interrupt and D10 Stop).
- **D8 subagent permission flow** (item 38): when a subagent's gated tool call reaches the `PermissionGate`, the gate detects `callerIsSubagent` and does NOT prompt the user. Instead it creates `SubagentPermissionRequest {id, chatId (main chat), subagentName, toolName, args, justification}` and delivers it to the main chat's runtime: idle → start a turn with a system message ("Subagent X requests tool Y: <args>. Justification: <just>. Decide with subagent_permission_grant/deny."); busy → inbox nudge at the next loop boundary. The main agent's grant/deny tool resolves the subagent's pending approval promise. The user sees two system notices in the main chat: request + decision (events `subagent-perm-request` / `subagent-perm-decision`).

### 1.4 Interrupt/queue in multi-agent chats (D7, item 17)

Why it breaks today: `agentBusy`, `#busy-prompt`, and the FIFO are **global singletons**; in a group chat the floor may be held by a subagent whose turn is driven by `MultiAgentManager` (not the main agent's loop), so `interrupt()` (single StopFlag) neither stops the subagent nor unblocks the user's message, and the prompt state gets clobbered by events from the other participant.

Fix: per-chat busy state in `ChatView` + per-chat queue in `ChatRuntime`; the busy prompt's **Interrupt** calls `busyAction(chatId,'interrupt',text)` → `registry.interruptChat(chatId)` (main + subagents) then runs the message; **Queue** calls `busyAction(chatId,'queue',text)` → appended to the chat FIFO, processed when the chat's current turn (whoever holds the floor) ends; the dim "⏳ queued" line renders in that chat's view (from `queue-updated` which now carries `chatId`).

### 1.5 Save race + delete-active (items 26, 18)

**`electron/main/chat-store.ts`**: `saveChat` becomes async with a per-chatId promise mutex (no interleaved writes of the same chat). New `flushSaves(chatId)`.
**`index.ts`**: `chatNew()` / `chatOpen(id)` / `chatDelete(id)` first `await flushSaves(previousChatId)`. `chatDelete(activeId)` = delete file + `registry.purge(id)` + pick next most recent chat by `updatedAt` + emit `chat-deleted` + `chat:opened(next)`. This makes both bugs impossible: the outgoing save always completes before the switch, and deleting the active chat always lands on a valid next chat.

---

## 2. FILE-BY-FILE CHANGE PLAN (all 39 items)

### New files
| File | Purpose |
|---|---|
| `electron/main/chat-runtime.ts` | `ChatRuntime` + `ChatRuntimeRegistry` (D1, D7, D10, items 17/18/20/26/39) |
| `electron/main/self-docs.ts` | `self_docs` tool content + factory (item 37) |
| `electron/main/subagent-perm.ts` | D8 request flow + `subagent_permission_grant/deny` tools (item 38) |
| `electron/main/memory-manager.ts` | Per-scope memory server instances + persistence (item 36) |
| `electron/renderer/chat-view.js` | `ChatView` class — per-chat DOM + state (D1, items 4/6/15/17/20) |
| `electron/renderer/slash-commands.js` | `/` autocomplete + command registry (D3) |

### Modified files
| File | Changes (items) |
|---|---|
| `electron/shared/types.ts` | chatId on all chat-scoped UIEvents; new events; `PermissionRequest.waitSeconds`; `AgentDef.autoApprovedTools/avatarPath`; `TimerEntry.markDoneOnFire`; `Config.agent.approvalWaitSeconds` (all groups) |
| `electron/main/index.ts` | registry wiring; per-chat IPC (`runTask(chatId)`, `busyAction`, `stopChat`, `stopAll`, `chatClose`, `chatLiveState`, `approvalPause/Resume`, `tools:list`, `timer:list`, `memoryRefresh(scope)`); timer-fire → silent OS notification + chime (13); temperature migration (28); register new tools (2/3/31/37/38) |
| `electron/main/agent.ts` | per-chat ContextManager; stamp events with chatId + agentName (15); inbox delivery for D8 nudges |
| `electron/main/multi-agent.ts` | subagent runtimes via registry; `interruptChat`; D8 routing; `handFloorToMain` via registry (17/38/39) |
| `electron/main/permissions.ts` | `waitSeconds` clamp + pause/resume + timeout→deny-with-note (27/D9); per-agent `autoApprovedTools` auto-allow (19); subagent routing hook (38) |
| `electron/main/chat-store.ts` | async per-chat save mutex, `flushSaves`, delete purges context (18/21/26) |
| `electron/main/tasks.ts` | `clear(projectId)`; per-chat projectId = chat id (D2); task_list rendering includes linked timer ids (13/22/31) |
| `electron/main/timers.ts` | `markDoneOnFire` field; fired message includes local time + task id/title (13/D5) |
| `electron/main/agents.ts` | `autoApprovedTools`, `avatarPath`; new-agent defaults (D11); `list()` for `agent_list` (2) |
| `electron/main/config.ts` | `approvalWaitSeconds` default 120; one-time migrations: temperature→1.0 (28/D4), `approvalTimeoutMs`→`approvalWaitSeconds` |
| `electron/main/tokens.ts` + `providers.ts` | context probe fix (29/D6) — see §5 |
| `electron/main/context-manager.ts` | strictly per-chat scoping; purge on delete (21); use probed limit (29) |
| `electron/main/memory-graph.ts` | delegate to `memory-manager.ts`; scope param (36) |
| `electron/main/emergency.ts` | hooks → registry `stopAll` (39/D10) |
| `electron/main/preload.ts` | expose all new IPC channels |
| `electron/main/tools/agent-tools.ts` | add `agent_list`, `agent_create` (gated, D11) (2/3) |
| `electron/main/tools/tasks.ts` | add `task_clear` (31); task_add description gains the multi-step-only guidance (22); keep ids in LLM-facing output (25) |
| `electron/main/tools/timers.ts` | `mark_done_on_fire` param; local-time rendering in `timer_list`; ids visible to agent (13/25/D5) |
| `electron/main/tools/file-read.ts` | emit `chat-attachments-updated` after attach (34) |
| `electron/renderer/renderer.js` | chatViews registry + event router; Previous Chats rename + row→tab (5/6); remove 🗂 (5); always show agent name on bubbles (4); per-chat approval banner + countdown (27); per-chat busy prompt (17); slash menu wiring (D3); MCP panel expanded-state preservation (1); memory panel dropdown + resize (32/36); agents list portraits (30); agent editor tool checklist (11); character card auto-approve tree + avatar picker (19/30); Tasks panel per-chat (22); strip ids from in-chat task/timer rendering (25); pass-notice restyle (7); thinking bubble name/scroll/expand fixes (14/15/24); Ctrl+Enter explicit newline (35); `chatLiveState` restore |
| `electron/renderer/docking.js` | remove ⬒/⬓ split buttons (8); per-tab hover (x) close for `closable` panels (6) |
| `electron/renderer/index.html` | `#chat-pane` → `<template>`; remove `#btn-chat-list` (5); remove title-bar ⚙ `#btn-settings` (33); add `#slash-menu`; context-meter percent gauge (23); memory panel scope `<select>` (36) |
| `electron/renderer/styles.css` | `.msg-actions` absolute overlay (9); `user-select: text` on `.msg-body` (12); context meter always-visible text + hover opacity + right percent fill (23); memory panel flex sizing (32); pass-notice plain-text style (7); thinking bubble fixes (14/24); tab close-x (6); slash menu (D3); approval countdown (27) |
| `electron/renderer/settings.html/js/css` | remove avatars section (30); add "Approval wait (seconds)" to Settings>agent (27/D9); note that agent tool settings are now new-agent defaults (19) |

---

## 3. NEW TOOLS — exact signatures + behavior

All follow the existing factory pattern (`createXTools(deps)` → `Tool` objects, strict schemas, `additionalProperties: false`).

**`agent_list()`** — `approval: 'none'`
- `inputSchema: {}` → returns one line per pool agent: `name — model (preset), spawnable yes/no, N tools allowed`. From `AgentStore.list()`.

**`agent_create(name, description?, model?, preset?, avatar_path?, first_message?)`** — **GATED** (D11)
- `inputSchema`: `name` (required, unique), `description?`, `model?` (defaults to main model), `preset?` (default `'default'`), `avatar_path?` (must be an existing image file; validated), `first_message?` (character-card greeting).
- Self-gated in `execute()` like `agent_spawn`: `PermissionRequest {kind: 'new-agent', summary: 'Create agent "X"', rememberKey: null}` — **no 'always' option** (each creation is individually approved).
- On allow: creates `AgentDef` with D11 defaults: `spawnable: true`, preset `'default'`, `allowedTools` = subagent default toolset (incl. timer tools per item 10), `autoApprovedTools` = current Settings>agent defaults (item 19), no avatar unless `avatar_path`. Emits `agent-updated`. Returns the created agent's summary.

**`task_clear()`** — `approval: 'none'`
- `inputSchema: {}` → `TaskStore.clear(projectId)` for the **current chat's** projectId (D2). Emits `task-updated`. Returns "Task list cleared."

**`self_docs()`** — `approval: 'none'`
- `inputSchema: {}` → returns a static markdown doc (in `self-docs.ts`) describing the assistant program: what it is, its tools, multi-agent system, tasks/timers, memory, permissions, settings, storage layout. Use when the user asks about the program itself.

**`subagent_permission_grant(request_id)` / `subagent_permission_deny(request_id, reason?)`** — `approval: 'none'`, **main agent only** (registered only in the main agent's ToolRegistry)
- Resolve the pending `SubagentPermissionRequest` promise in the `PermissionGate` (allow / deny). Return confirmation text. The subagent's tool call then proceeds or fails with "denied by main agent: <reason>".

**Slash commands (D3)** — renderer-only, no LLM round-trip
- Typing `/` at the start of the input (or after whitespace) opens `#slash-menu` (same interaction model as the existing `@` menu in `renderer.js`: ArrowUp/Down highlight, Tab/Enter select, Escape close).
- Selecting a command **runs it immediately** (the text is not sent to the agent); the result renders as a system notice in that chat's view.
- Default set: `/tasks` (current chat's task list via `task:list`), `/timers` (`timer:list`), `/time` (local time, renderer-local), `/context` (context usage via `context:usage`), `/agents` (`agent:list`), `/chats` (activate the Previous Chats panel).
- Registry in `slash-commands.js`: `{ name, description, run(view) }` — trivially extensible.

---

## 4. PERMISSION COUNTDOWN (item 27, D9)

- **Param**: gated tools (`terminal`, `screenshot`, `screenshot_region`, `mouse`, `file_read`-write ops, `agent_spawn`, `agent_create`, `start_new_chat`, …) gain optional `approval_wait_seconds: number` in their `inputSchema`. Tool passes it into `PermissionRequest.waitSeconds`.
- **Resolution** (in `permissions.ts`): `effective = (param === undefined) ? config.agent.approvalWaitSeconds : param`; if `effective === -1` → wait indefinitely; if `effective < config.agent.approvalWaitSeconds` → clamp to the config default (custom wait can never go below the global default).
- **UI**: the per-chat approval banner (now in `ChatView`) shows a live countdown `mm:ss` beside the Allow/Deny/Always buttons. `mouseenter` on the banner → `approvalPause(id)` (main clears its timer); `mouseleave` → `approvalResume(id)` (timer restarts with remaining time).
- **Timeout**: gate resolves `'deny'`; the tool result returned to the agent is `"Permission timed out after Ns — the user did not approve. Proceed WITHOUT this tool."` (agent proceeds, item 27 requirement).
- **Settings>agent**: new field "Approval wait (seconds)" (default **120**), replacing the old 30s `approvalTimeoutMs` (one-time migration copies the old value only if the user had customized it above 120; otherwise 120).

---

## 5. CONTEXT PROBE FIX (item 29, D6)

**Current behavior** (`tokens.ts` / `providers.ts`): the probe sends a single large test completion and, when the server's rejection isn't recognized as an overflow (or the probe errors for any other reason — e.g. the test prompt itself is rejected, or the error string doesn't match), it falls back to a conservative hardcoded default of ~30k. That fallback is what the user is seeing. (Verify the exact fallback constant in `tokens.ts` during implementation.)

**Correct approach** (in order):
1. **Ask the provider** (authoritative, no tokens burned):
   - LM Studio: `GET {baseUrl}/api/v0/models` → model entry's `context_length` (LM Studio exposes the loaded context, which is what actually matters — the user can configure it per model).
   - Ollama: `GET {baseUrl}/api/show?name=<model>` → `model_info` context size.
   - OpenAI-compatible: use the known-model table in `providers.ts`.
2. **Binary-search probe** (fallback when the provider doesn't report): send deterministic fixed-size prompts (e.g. 8k/16k/32k/64k/128k token payloads built from a repeated token) and detect overflow robustly — any 4xx whose body mentions `context`/`length`/`token`/`maximum`. Take the largest size that succeeds, minus a reserved output budget (~4k).
3. **Cache** the result per model in `config.json` under `context.modelLimits[model]` (with the source: `provider` | `probe`) so startup doesn't re-probe; re-probe only when the model changes or the user forces it (Settings>context "Re-probe" button).
4. **Report**: log + a one-time status-bar notice: `"Context limit for qwen3.8-27b: 32,768 tokens (source: LM Studio)"`.

**Expected correct value for the models in use** (config.json: `qwen3.8-27b` via LM Studio at `localhost:1234`): Qwen3-27B's native window is **32,768 tokens (32k)** — that is what LM Studio loads by default, so the meter should read 32k, not ~30k. If the user has enabled YaRN/long-context for the model in LM Studio, the provider query will report the larger value (up to 131,072) and the app will use it. The user can verify against LM Studio's model page.

---

## 6. MEMORY PER-AGENT (item 36, D12)

**New file `electron/main/memory-manager.ts`** — `MemoryGraphManager`

- Manages one MCP `server-memory` instance **per scope**: `'global'` + one per agent in the pool. Instances are spawned lazily on first use (stdio, same `McpClientManager` transport code) and kept alive; `getGraph(scope)` / `callTool(scope, tool, args)`.
- **Persistence** (server-memory is in-memory only): after every mutating call, snapshot the scope's graph to `memory/<scope>.json` (new dir in `storage.ts`); on spawn, restore from file if present.
- **Tools** (per D12): each agent's ToolRegistry gets `memory_*` tools bound to **its own** scope, plus `memory_global_*` tools bound to `'global'`. The main agent's `memory_*` binds to its own scope too. Tool descriptions state which graph they touch.
- **Panel** (renderer): the Memory panel header gains a `<select>`: `Global`, then each agent name. `memoryRefresh(scope)` IPC → `MemoryGraphManager.getGraph(scope)`. Node edit/delete go through the selected scope. The `memory-access` chip shows the scope when an agent's memory tool fires.

---

## 7. UI DETAILS (concrete approach per item)

- **Item 7 (passing.png)**: keep the pass as a notice, not a tool call (cheaper, no tool-result semantics). Restyle `.msg.pass-notice` to a plain dim text line (no bubble background/border/padding — like a meta line): "· researcher passed". No other visual cue.
- **Item 8 (splitting.png)**: delete the ⬒/⬓ split buttons from the docking tab bar (`docking.js` ~line 650, `splitHBtn`/`splitVBtn` + `splitArea` button wiring). Splitting stays available via the existing per-node edge drop-zones (`.drop-zone`, already the highlighted borders in the reference image).
- **Item 9 (hover wrap)**: `.msg { position: relative }`; `.msg-actions { position: absolute; top: 4px; right: 6px; }` (keep `display:none` → `display:flex` on `.msg:hover`). Buttons draw over the text; no margin/flow shift, so wrapping is stable.
- **Item 12 (right-click copy)**: add `.msg .msg-body { user-select: text; -webkit-user-select: text; }` (bubbles currently inherit `user-select: none` from ancestor chrome rules); ensure no `contextmenu` preventDefault in the messages area. Native selection + right-click copy then work.
- **Item 23 (context hover.png)**: `#context-meter-text` always visible (small, semi-opaque); hover makes the whole box opaque (background). Add a right-side vertical percent gauge: a thin track at the box's right edge whose fill height = usage % (reuses the green/yellow/red classes).
- **Item 32 (memorygraph.png)**: make `.memory-panel` a flex column with `min-height: 0`; the cytoscape container `flex: 1; min-height: 0; position: relative; width: 100%`; call `memCy.resize()` on the panel's `onResize` hook (docking already provides it) and after each render (already done via rAF). The graph then fills the whole panel.
- **Item 33**: remove `#btn-settings` (the ⚙ next to "Reset layout") from `index.html` + its handler in `renderer.js`. Settings remains reachable via the Window menu.
- **Item 35 (Ctrl+Enter)**: in the input keydown handler, make the newline path explicit instead of relying on browser default: on `Enter` with `ctrlKey/metaKey/shiftKey` → `ev.preventDefault()` + insert `'\n'` at the caret manually (splice `inputEl.value` around `selectionStart/End`, restore caret). Plain `Enter` (no modifiers) → send. This removes any dependency on default textarea behavior that regressed.
- **Item 1 (MCP auto-collapse)**: the MCP panel re-renders its server list on the 5s poll (`MCP_POLL_MS`), rebuilding rows and losing expanded state. Fix: keep a `Set` of expanded server names in `renderer.js`; after `renderMcpPanel`, re-apply `.expanded` + restore scroll for those servers.
- **Item 14 (thinking scroll)**: while the user is reading (scrolled up, `pinnedToBottom === false`), never call the outer `autoScroll()` from thinking renders; only the bubble's inner body auto-scrolls. Track "user is inside this bubble" (inner body scroll position near bottom) to decide inner follow.
- **Item 15 (who's thinking)**: `thinking` events carry `agentName`; bubble label = `🧠 <AgentName> is thinking…` (main agent shows its display name; subagents their names).
- **Item 24 (expand follow)**: on expand → `bubbleEl.scrollIntoView({ block: 'nearest' })` + inner body to bottom; while streaming and expanded, keep the inner body pinned to bottom and, if the outer view was pinned, keep the bubble's bottom in view (follow growth before the scrollbar appears).
- **Item 4**: `addMessage`/`renderRestoredAssistantMessage` always render the avatar + agent name line on assistant bubbles (1-on-1 included), using the agent's portrait when available.
- **Item 5**: remove `#btn-chat-list`; rename the `chats` panel title to "Previous Chats".
- **Item 6**: chat tabs per §1.2 (docking-registered `chat:<id>` panels, live "Chat - $topic" titles, hover-x close, Previous Chats row → open/activate tab).
- **Item 11 (tools checklist)**: new IPC `tools:list` → all registered tools `{name, description, group}`. The agent editor (`openAgentEditor`) replaces the comma-list textarea with a grouped checklist (groups: File, Terminal, Computer, Agent, Task, Timer, Memory, Chat, Other) — one checkbox per tool; save joins checked names into the existing comma-separated `allowedTools` string (storage format unchanged).
- **Item 19 (auto-approve tree)**: in the character-card/agent editor, add an "Auto-approved tools" tree (same grouping, checkboxes) bound to `AgentDef.autoApprovedTools`. `PermissionGate`: if the calling agent's `autoApprovedTools` contains the tool name → auto-allow (no prompt, no countdown). The existing Settings>agent autonomous fields become the **defaults**: `agent_create` and the editor's "reset to defaults" seed `autoApprovedTools` from them.
- **Item 30 (avatars)**: delete the avatars section from `settings.html/js` (`ui-avatar-*` fields + pick/clear handlers; keep the config keys for compat). Character-card popup: a "Browse…" button next to the avatar path textbox calls the existing `avatarPick` dialog IPC. Agents list rows render the portrait image (fall back to initial). On agent save → `agent-updated` event → every open `ChatView` re-renders its bubbles' avatars (retroactive, item 30).
- **Item 13 (timers.png)**: `timer_list` renders fire times in **local time** ("fires 2:45 PM (in 5m 00s)") plus the timer id (agent-visible). Fired notification: silent OS `Notification` (main process, `silent: true` where supported) + a short chime played in the window (WebAudio oscillator beep or a bundled `chime.wav` via the renderer). `timer_set` gains `mark_done_on_fire` (D5); when a task-linked timer fires, the trigger message includes `task <id>: <title>` and (if `mark_done_on_fire`) a hint to mark it done — the agent decides. `task_list` output shows linked timers with their ids (fixes the "confusing agents" gap).
- **Item 25 (ids)**: LLM-facing tool output keeps ids (unchanged). User-facing rendering strips them: in-chat task checklist rendering (the monospace `<pre>` path in `appendToolContent`) and in-chat timer-list rendering remove `(id: …)` / `id: …` fragments; the Tasks panel already shows titles only.
- **Item 22**: per-chat lists per D2 (projectId = chat id; `start_new_chat` → new projectId = clean list; spawned child inherits parent's projectId). `task_add` description gains: "TASKS SHOULD ONLY BE MADE WHEN MULTIPLE STEPS ARE REQUIRED. SIMPLE ONE OR TWO STEP REQUESTS DON'T NEED A TASK."
- **Item 21**: context items are strictly per-chat (per-chat `ContextManager` under D1); `registry.purge(chatId)` deletes the chat's context items; `chat-store.deleteChat` no longer leaves orphaned context. Verify no module reads context by projectId across chats.
- **Item 34**: `file_read` (and any `addAttachment`) emits `chat-attachments-updated {chatId, attachments}`; the `ChatView` updates its attachment list, so the `@` menu immediately suggests the file (autofill of `@<name>` already works via `parseAttachmentRefs`).

---

## 8. SENSIBLE DEFAULTS (every proposed default)

| Setting | Default | Where |
|---|---|---|
| `agent.approvalWaitSeconds` | **120 s** | config (replaces 30 s `approvalTimeoutMs`) |
| `approval_wait_seconds` tool param | omitted → 120 s; `-1` → indefinite; `< 120` → clamped to 120 | gated tools |
| `mark_done_on_fire` | **false** | `timer_set` |
| Slash commands | `/tasks /timers /time /context /agents /chats` | renderer |
| New agent (`agent_create`) | `spawnable: true`, preset `'default'`, subagent default toolset (incl. timers), no avatar, `autoApprovedTools` = Settings>agent defaults | D11 |
| `llm.temperature` | **1.0** (one-time migration of existing config) | D4 |
| `llm.topP` | 0.95 (unchanged) | config |
| Context limit | provider-reported; expected **32,768** for `qwen3.8-27b` (LM Studio); cached per model | D6 |
| Timer fire notification | silent OS notification + in-window chime | item 13 |
| Task creation guidance | multi-step only | item 22 |
| Background chat runtimes | stay alive when tab closed (no cap) | D1 |
| Memory scopes | one per agent + `global`; persisted to `memory/<scope>.json` | D12 |
| `multiAgent.maxActiveSpawnedChats` | 3 (unchanged) | config |
| Thinking display | bubble (unchanged) | config |

---

## 9. PHASED IMPLEMENTATION ORDER

Each step is independently verifiable. **Phase 1 must land first** — everything else assumes per-chat runtimes + tabs.

**Phase 1 — Multi-chat foundation (Group A; sequential within phase)**
1. `types.ts`: chatId on all chat-scoped events + new event/field types. *(verify: tsc compiles)*
2. `chat-runtime.ts` + `index.ts` registry wiring; per-chat queue/busy; per-chat `ContextManager` + projectId. *(verify: open two chats, send to both — both stream concurrently, events land in the right chat)*
3. `chat-store.ts` save mutex + `flushSaves`; atomic `chatNew/chatOpen/chatDelete` (next-most-recent on active delete). *(verify: item 26 race gone; deleting the active chat lands on the next chat — items 18/26)*
4. `chat-view.js` + renderer event router + chat-pane template; per-chat input/attachments/@-menu. *(verify: two tabs, independent inputs, no cross-talk)*
5. Docking chat tabs: register/activate/close, live "Chat - $topic" titles, hover-x; Previous Chats rename + row→tab; remove 🗂. *(verify: item 5/6 UX)*
6. Stop = stop-all-in-chat (D10) + per-chat interrupt/queue incl. multi-agent (D7) + `interruptChat` in `multi-agent.ts`. *(verify: item 17/39 — stop a group chat mid-subagent-turn; queue a message in a busy group chat)*
7. Thinking per chat + agent name in thinking bubble. *(verify: item 15/20 — chat A thinks while you read chat B)*

**Phase 2 — Quick wins (parallelizable with each other, all after Phase 1)**
8. Config migrations: temperature 1.0 (item 28/D4) + `approvalTimeoutMs`→`approvalWaitSeconds`. *(verify: config.json rewritten once, logged)*
9. UI polish batch A (items 7, 8, 9, 12, 33, 35): pass-notice restyle; remove split buttons; `.msg-actions` absolute; `user-select: text`; remove title-bar ⚙; explicit Ctrl+Enter newline. *(verify each visually)*
10. UI polish batch B (items 1, 23, 32): MCP panel expanded-state preservation; context meter always-visible + percent gauge; memory panel sizing. *(verify each visually)*
11. Thinking bubble scroll/expand fixes (items 14, 24). *(verify: read an expanded thinking bubble without being yanked; expand follows growth)*

**Phase 3 — Tasks + timers (Group C + F; parallelizable)**
12. Per-chat task lists (D2) + `task_clear` + multi-step guidance + id-stripping in chat rendering (items 22, 25-task, 31). *(verify: new chat = empty list; rotation keeps list; child shares parent list)*
13. Timer improvements: local time, `mark_done_on_fire`, silent notification + chime, ids in task list (items 13, 25-timer, D5). *(verify: timers.png behavior)*

**Phase 4 — New agent tools (Group D; after Phase 3 for task_clear context)**
14. `agent_list` + `self_docs` (items 2, 37). *(verify: agent can list agents and answer "what can this program do")*
15. `agent_create` gated with D11 defaults (item 3). *(verify: approval prompt each time; new agent appears in pool with defaults)*
16. Timer tools in every agent's default toolset (item 10). *(verify: subagent can set timers)*
17. Subagent permission flow: D8 request delivery + grant/deny tools + notices (item 38). *(verify: subagent gated call → main agent decides → user sees both notices)*

**Phase 5 — Agent/character UI (Group E; parallelizable with Phase 4)**
18. `tools:list` IPC + agent-editor tool checklist (item 11). *(verify: checklist edits round-trip to the comma list)*
19. Auto-approve tree in character card + per-agent auto-allow in `PermissionGate` + settings-as-defaults (item 19). *(verify: auto-approved tool runs without prompt for that agent only)*
20. Avatars: remove from settings; card picker button; portraits in agents list + retroactive bubble re-render (item 30). *(verify: portrait appears everywhere after save)*

**Phase 6 — Context + memory (Group H; parallelizable with Phases 4/5)**
21. Context probe fix + per-model cache + reported limit (items 29, D6). *(verify: meter shows 32k for qwen3.8-27b, source logged)*
22. Deleted-chat context purge (item 21). *(verify: deleted chat's content never appears in a new chat's context)*
23. `file_read` attachment event + `@` autofill (item 34). *(verify: file_read → @ suggests the file immediately)*
24. Per-agent memory: `memory-manager.ts`, scoped tools, panel dropdown, persistence (item 36, D12). *(verify: agent X's memory invisible to agent Y; global shared; dropdown switches; survives restart)*

**Phase 7 — Permission countdown (Group I; after Phase 1, independent of the rest)**
25. `approval_wait_seconds` param + clamp + pause/resume + timeout-proceeds + Settings>agent field (item 27, D9). *(verify: countdown ticks, hover pauses, timeout lets the agent proceed, custom < default is clamped)*

**Parallelization summary**: Phase 1 is the critical path (steps 1→7 sequential). After step 7: steps 8–11 (quick wins) can run in parallel; Phases 3, 4, 5, 6, 7 are mutually independent except 14–17 prefer 12 done, and 19 needs 18's `tools:list`.
