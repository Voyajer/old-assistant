# Assistant — Complete Feature-Set Specification

> **Purpose**: This document is the definitive spec of WHAT the Assistant program does — every user-facing feature, backend capability, tool, IPC channel, config key, and integration — written from the actual source code as it exists today. It is intended as the blueprint for a from-scratch rewrite. Where the code is broken, half-finished, or dead, that is flagged in §7 so the rewrite can fix or drop it deliberately.
>
> Generated 2026-12-14 from a full read of `electron/main/**`, `electron/renderer/**`, `electron/shared/types.ts`, `config.json`, `package.json`, `README.md`, and the `plans/` design docs.

---

## 1. Overview & Tech Stack

**What it is**: A Linux (Wayland-first) Electron desktop app that gives a local LLM a computer-controlling toolkit — chat with multiple personas/characters, a real terminal the AI can type into, screenshots with a precision "aiming" grid, mouse/keyboard control, per-chat task lists, timers, long-term knowledge-graph memory, skills, a multi-agent (subagent + group chat) system, voice I/O, and an MCP server+client layer.

**Architecture in one paragraph**: A TypeScript Electron main process owns everything (agent loop, tools, storage, MCP, permissions, display control). A vanilla-JS renderer draws a dockable-panel UI with one chat "tab" per open chat. All LLM access goes through the OpenAI SDK against an OpenAI-compatible server (LM Studio, Ollama, llama.cpp, vLLM, Unsloth, OpenAI, xAI, or custom). Each open chat gets its own `ChatRuntime` (its own Agent, ToolRegistry, TaskStore, AimState, stop flag, and serialized save chain) so multiple chats run concurrently; a shared `ContextLedger` coordinates the global context-token budget across chats.

### Tech stack

| Layer | Tech | Notes |
|---|---|---|
| Shell | Electron ^31 | CommonJS main (`module: Node16`), context-isolated renderer, single preload bridge (`electron/main/preload.ts` → `window.assistant`) |
| Language | TypeScript ^5.5 (main), vanilla JS (renderer) | Renderer has no framework; classic scripts loaded in order |
| LLM client | `openai` ^4.52 | Universal OpenAI-compatible client; streaming with `stream_options.include_usage`; timeout 120 s, `maxRetries: 1` |
| MCP | `@modelcontextprotocol/sdk` ^1.32.1 | ESM-only → loaded via dynamic `import()` in a CJS module (both host and client) |
| Terminal | `node-pty` ^1.1 + `@xterm/xterm` ^6 (+ addon-fit) | Persistent shell sessions, live streaming into xterm tabs |
| Memory graph UI | `cytoscape` | Force-directed graph in the Memory panel |
| Markdown/safety | `marked` + `dompurify` | Renderer-side rendering of assistant messages |
| FFI | `koffi` ^3.3.6 | In-process `/dev/uinput` writes (ioctl via libc FFI) for mouse control |
| Images | `pngjs` | PNG crop/resize/grid-render for screenshots and zoom |
| Native deps | node-pty rebuild note in README; `scripts/setup-wayland.sh`, `scripts/setup-speech.sh`, `scripts/portal-screenshot.py` (python3-gi portal screenshots) | |

### Process/storage model

- All durable data lives under `app.getPath('userData')` (Linux: `~/.config/assistant/`) — see `electron/main/storage.ts` (the `Storage` object is the single source of truth for every path): `config.json`, `permissions.json`, `presets.json`, `timers.json`, `agents.json` (legacy), `chats/<chatId>.json`, `tasks/<projectId>.json`, `skills/<name>.md`, `characters/<name>.json` (+ `characters/<name>/assets/`), `attachments/<id>/` (original + meta.json + pages/), `speech-models/`, `memory/<scope>.json`.
- Atomic writes everywhere: write `.tmp` then rename (`saveConfig`, `ChatStore.saveChat`, `AgentStore.save`, `PresetStore.save`).
- A one-time migration (`migrateLegacyConfig`) copies a legacy `process.cwd()/config.json` into userData.

---

## 2. Feature Inventory

### 2.1 Chat system

| Feature | Behavior | Key files |
|---|---|---|
| Multi-chat tabs | One `ChatView` per open chat (dockable tab `chat:<chatId>`); each owns its own DOM clone from `#chat-pane-template` and its own state (messages, input, attachments, streaming bubble, thinking segment, approval banner, group bar, context meter). Background tabs keep running while hidden. | `electron/renderer/chat-view.js`, `electron/renderer/renderer.js` (`chatViews` map, `routeUIEvent` router) |
| Per-chat runtime (D1) | Each chat has an own Agent + ToolRegistry + TaskStore + AimState + stop flag; runtimes survive tab close and keep running | `electron/main/chat-runtime.ts` (`ChatRuntime`, `ChatRuntimeRegistry`) |
| Chat persistence hardening (item 13) | `saveChat` NEVER writes a zero-message chat; atomic tmp+rename; corrupt files quarantined to `<id>.json.corrupt-<ts>`; `pruneEmptyChats()` at startup removes empty chats + stale `.tmp` files; titles derived from first user line (60 chars) until LLM title generation replaces them | `electron/main/chat-store.ts` |
| Serialized save chain (item 26) | Per-chat promise chain captures the chat binding at queue time so saves never interleave wrongly; flush on switch/delete/quit | `chat-runtime.ts` (`saveChain`), `index.ts` (`scheduleChatSave`, `flushChatSave`) |
| LLM-generated titles (issue 4) | After the first complete exchange (task-done 'done' or a group post), a fire-and-forget 30 s-abort LLM call summarizes the first exchange into a 3–6 word title; runs once per chat (`titleGenerated` flag); per-chat in-flight guard; emits `chat:title-changed` | `index.ts` (`maybeGenerateTitle`, `firstExchangeTranscript`) |
| Message editing/deletion | `chat:edit-message` / `chat:delete-message` IPC; stable per-message ids (`msg-…`) backfilled on load (item 17) | `index.ts`, `chat-store.ts` (`ensureMessageIds`) |
| Chat grouping/membership | `chat:group-set`, `chat:add-member`, `chat:remove-member` IPC; `group.order`, `group.muted`, `group.strategy`, `group.allowSelfResponses` on ChatMeta; membership changes mid-loop re-sync at the next turn boundary (B.4) | `index.ts`, `multi-agent.ts` (`noteMembershipChange`, `pendingMembership`) |
| Chat rotation (`start_new_chat`) | The agent (or user) can rotate to a fresh chat: old chat saved, fresh ChatMeta with same `projectId` (task list survives), history cleared, `chat-rotated` event, runtime rekeyed, task ends cleanly | `tools/chats.ts`, `index.ts` (`rotateChat`), `chat-runtime.ts` (`rekey`) |
| Interrupt & run (D7) | Sending while busy shows a per-chat prompt: **Interrupt** (preserve/discard partial response radios), **Queue**, **Wait**. `interruptAndRun` keeps executed tool calls always, partial text only when preserving, denies pending approvals | `index.ts` IPC `task:interrupt-and-run`, `agent.ts` (`interruptAndRun`), `chat-view.js` (`_showBusyPrompt`) |
| Message queue | FIFO per chat; drained at loop boundaries; `queue-updated` events; cancellable (`task:queue-cancel`) | `agent.ts` (`queueMessage`/`cancelQueued`/`drainQueue`) |
| Busy status bar | Pulsing dot, "Working…", elapsed-time counter, memory/context/agent chips, queue indicator | `index.html` (`#status-bar`), `chat-view.js` |
| Streaming rendering | `delta` events stream into a bubble; auto-scroll pinned near bottom (60 px threshold) with a ↓ jump button; `first-token` event → "⏱ X.Xs to first token" note | `chat-view.js`, `renderer.js` |
| Thinking display | `thinking` events (reasoning_content deltas) with `agentName` (item 15); rendered either as a collapsed "🧠 Thinking…" bubble or a separate live Thinking panel (`ui.thinkingDisplay: bubble|window`) | `index.html`, `renderer.js` (thinking panel), `chat-view.js` |
| Markdown rendering | marked + DOMPurify; system notices (name `system`) render dim | `renderer.js` (`renderMarkdownInto`) |
| Attachment chips & @-references (item 10) | 📎 pick / drag-drop / paste attachments → chips above input; `@<name>` in a message re-loads that file into context for the turn (`resolveAttachmentRef`, `ensureReferencedAttachments`); dedup by id/path/name+size | `index.html` (`#at-menu`), `agent.ts`, `attachments.ts` |
| Image lightbox | Click a thumbnail → full-size overlay; Esc closes | `index.html` (`#lightbox`) |
| Context meter (item 23) | Top-left box with used/max tokens, vertical gauge (green/yellow/red), positioned per `ui.contextMeterPosition` | `index.html` (`#context-meter`) |
| Slash commands (item 16) | `/tasks`, `/timers`, `/time`, `/context`, `/agents`, `/chats` — local UI actions, autocomplete menu mirroring the @-menu, never sent to the LLM | `electron/renderer/slash-commands.js` |
| Emergency stop banner | Global hotkey (default `CommandOrControl+Shift+Escape`, fallback candidates `Super+Escape`, `CommandOrControl+Alt+Escape`; runtime-verified registration) halts everything: stop flag, LLM abort, in-flight display procs killed, all approvals denied, red banner | `electron/main/emergency.ts`, `index.html` (`#emergency-banner`) |
| Chat delete (fixed) | Deleted-chat ids remembered for the session so a dying runtime's late events never resurrect a ghost tab (a past "broken text box" bug) | `renderer.js` (`deletedChatIds`, FIFO cap 100) |

### 2.2 Agent & tools

| Feature | Behavior | Key files |
|---|---|---|
| Agent loop | `runTask` → `runLoop`: build system prompt → LLM call (streaming) → execute tool calls (serial) → feed results → repeat until no tool calls / stop / `maxSteps` (25) / error. Finish reasons: done, stopped, max-steps, error | `electron/main/agent.ts` |
| Per-tool timeout | `agent.toolTimeoutMs` (60 s default) via AbortController; tool error fed back to the model | `agent.ts` (`executeWithTimeout`) |
| System prompt assembly | Order: base instructions (incl. start_new_chat policy, @-reference policy, full AIMING workflow text) → compact task block → autonomous-mode line → per-chat persona → memory policy → RELEVANT MEMORIES (MCP recall) → AVAILABLE CHATS → AVAILABLE SKILLS → SYSTEM CONTEXT (machine snapshot) | `index.ts` (`buildSystemPrompt`) |
| System context collector (M5) | One-time startup snapshot: OS, kernel, arch, CPU model/cores, RAM, disk, compositor, session type, resolution, package manager+count+query command, user, home, shell. 2–5 s timeouts per command, never throws | `electron/main/systeminfo.ts` |
| Gated tool execution | `approval: 'gated'` tools route through the shared `PermissionGate` (see §2.7) | `agent.ts`, `permissions.ts` |
| Auto-approve sources | (a) gate's persisted allowlist; (b) in-session 'always' rules; (c) per-agent `autoApprovedTools` (character card, item 19, read LIVE); (d) global `agent.autonomousMode` + `autonomousToolKinds` | `agent.ts` (`isAutoApproved`), `permissions.ts` |
| Per-character tool filter | Character card `assistant.allowedTools` restricts the registry per chat (undefined/empty = full); read live via getters so a mid-chat character switch applies without rebuild | `index.ts` (`mainCharPermsFor`) |
| Loop-boundary inbox | Drained at the top of each loop iteration; today only populated by the multi-agent harness (REPORT nudge, subagent-permission hint); the old in-flight "guidance" feature was removed | `agent.ts` (`enqueueInboxMessage`, lines 444–457, 718–720) |
| Context overflow retry-once | `isContextOverflowError` → `recordOverflowContextWindow` (parses llama-server messages) → `forceCondense` → retry the LLM call once | `agent.ts` (`runLoop`), `context-ledger.ts`, `providers.ts` |
| Tool registry | Trivial synchronous registry (dup-name throws); per-chat registries built from shared singletons + factory tools bound via `ToolBind`; a master registry (throwaway-bound) feeds subagent filtering + MCP sync | `electron/main/registry.ts`, `index.ts` (`buildToolRegistry`, `buildMasterTools`) |
| `self_docs` tool (item 37) | Returns a static markdown doc describing the whole program to the model | `electron/main/self-docs.ts` |

### 2.3 Multi-agent system

| Feature | Behavior | Key files |
|---|---|---|
| Agent pool (legacy) | `agents.json`: named agents (persona, spawnable, model, allowedTools, samplingPreset, autoApprovedTools, avatar) + sampling presets. Seeded on first run with 'Assistant' (not spawnable), 'researcher', 'coder'. Retired by the ST migration (`migrations.agentsToCharacters`) | `electron/main/agents.ts` |
| Subagent default toolset | `SUBAGENT_DEFAULT_TOOLS`: get_time, list_context, read_chat, 9 task tools, agent_end, agent_status, 3 timer tools — **no** terminal/mouse/screenshot (GUI control stays with the main agent) | `agents.ts` |
| Spawning | `agent_spawn` (self-gated, kind 'new-chat') creates a 3-participant spawned chat (user + main + subagent), first message = HANDOFF markdown block (also posted into the main chat + main agent history), sets task owner + in_progress, enforces `multiAgent.maxActiveSpawnedChats` (3), starts the subagent turn in the background | `tools/agent-tools.ts`, `multi-agent.ts` (`startSubagentTurn`) |
| Turn protocol | Fixed order from participants (honoring `group.order`/`group.muted`); floor holder posts or replies exactly `[PASS]` (a pass is logged, never merged); after a post the floor advances to the next agent; when all others have passed the floor returns to the user; ping-pong cap (`pingPongCap: 5`) yields to the user; task progress resets the ping-pong counter | `multi-agent.ts` (`runGroupLoop`, `runAgentTurn`, `advanceAfterTurn`) |
| User preemption & routing | User messages at a turn boundary stop the agent→agent loop; spawned chats route to the subagent unless the user names the main agent (word-boundary regex); user group chats use `group.strategy`: `natural-order` (talkativeness rolls), `list` (one turn each), `pooled` (round-robin random), `manual` (@mention only) | `multi-agent.ts` (`selectResponder`, `pickGroupSpeaker`, `routeUserMessage`) |
| Speaker attribution | Per-turn history copy prefixes assistant messages with `Speaker: ` (LLM context only); merged posts get `message.name` for UI attribution; silent per-turn `[tool-use note]` (hiddenFromUI, ≤10 calls, ~120 tokens) records what tools ran | `multi-agent.ts` (`speakerPrefixedHistory`, `runAgentTurn`) |
| Group system prompt | Base + task block (only when a checklist exists) + persona (`renderPersonalityBlock` or legacy persona) + group context ("You are X, the ONLY one named X…", orchestrator/subagent roles, [PASS] protocol) | `multi-agent.ts` (`buildGroupSystemPrompt`) |
| Per-participant runtime | Each participant is a distinct Agent: main gets full registry + global LLM config; a character gets full registry unless `allowedTools` restricts; a legacy subagent gets a filtered registry + `LLMOverrides` (model + preset) + `subagentMaxSteps` (15). Task tools and character tools are rebound per group (shared task list pinned to the parent's projectId at spawn — item 22/D2) | `multi-agent.ts` (`getOrCreateAgent`, `rebindGroupTaskTools`, `rebindGroupCharacterTools`) |
| REPORT protocol | `agent_end` parses the subagent's last `## REPORT` block (status done/blocked/failed, default failed) → updates the task, clears owner, injects the REPORT into the main chat + history, closes the spawned chat, hands the floor to main (inbox nudge if busy, turn if idle) | `tools/agent-tools.ts` (`parseReportBlock`), `multi-agent.ts` (`handFloorToMain`) |
| Failure path (no silent deaths) | A stalled subagent: task → blocked, synthetic partial REPORT (Status: failed) injected into the main chat, system notices in both chats, spawned chat closed, `agent-ended` (failed) emitted. Main-agent/user-group stalls just yield the floor | `multi-agent.ts` (`handleStall`, `handleFailure`) |
| Subagent permission escalation (D8, item 38) | A subagent's gated call goes to the PARENT chat's main agent, not the user: system notice 🔐 + inbox nudge; main agent decides via `subagent_permission_grant` / `subagent_permission_deny` (registered only in main registries); timeout auto-denies; falls back to the user gate when unwired | `electron/main/subagent-perm.ts`, `multi-agent.ts` (`subagentRequestApproval`) |
| Group UI | Group bar with floor chip 🎤, speaking chip ✍️, ⚙ controls (reply strategy, generation handling, members list, add member) | `index.html` (`#group-bar`), `renderer.js` |

### 2.4 LLM & context management

| Feature | Behavior | Key files |
|---|---|---|
| Provider presets | lmstudio (:1234), ollama (:11434), llamacpp (:8080), vllm (:8000), unsloth (:8888), openai, xai, custom; provider inferred from baseUrl when unset | `electron/main/providers.ts` |
| Live config re-resolution | `LLMClient` re-reads config before EVERY request (endpoint/credentials/sampling apply live); `LLMOverrides {model, sampling}` for subagents/characters | `electron/main/llm.ts` |
| Streaming + thinking | `chat()` streams text deltas, `reasoning_content` thinking deltas, tool-call fragments, and a final usage chunk (`stream_options.include_usage`); `complete()` non-streaming for summaries/title (usage reported to the ledger) | `llm.ts` |
| Timeout fix | OpenAI client `timeout: 120000`, `maxRetries: 1` | `llm.ts` (~line 104–140) |
| Context window resolution (item 29) | explicit `llm.contextWindow` → `config.context.modelLimits[model]` (learned cache) → session probe → known-models regex table (qwen/llama/gpt/grok/mistral/deepseek/phi) → default 32768 | `providers.ts` (`getContextWindow`) |
| Context probing | Provider endpoint probe (LM Studio `/api/v0/models`, ollama `/api/show` + `/api/tags` fallback) then a binary-search completion-probe ladder [8192…131072] (max_tokens=1, 'A'×n×4 chars, minus 4096 output budget) for local+unknown models; cached per model; fire-and-forget at startup | `providers.ts` (`probeContextWindow`, `binarySearchContextWindow`) |
| Overflow learning | `recordOverflowContextWindow` parses the llama-server "exceeds the available context size" message and caches the corrected window | `providers.ts`, `context-ledger.ts` (`parseOverflowContextSize`) |
| Token estimation | Dependency-free: ~4 chars/token text, 1500 tokens/image, 4-token message overhead, tool-call JSON counted as text; image bytes from base64 length ×0.75 | `electron/main/tokens.ts` |
| Overflow strategies | `evict-images` (protect most-recent N), `summarize` (LLM digest of oldest turns → system message, transcript capped, falls back to truncate), `truncate` (drop whole tool-call groups, never split assistant+results), `cascade` (default: evict→summarize→truncate). `warnThreshold` 0.8; forced condense runs every step | `electron/main/context-manager.ts` |
| Shared context ledger | Process-lifetime pool budget (`context.poolTokens` 262144, `condenseThreshold` 220000, `reservedOutputTokens` 4096). Synchronous reserve (atomic check+insert), report/release, projection = otherChatsTokens + inFlight + estimatedInput + reservedOutput. Over threshold: condense self → condense largest idle chat → queue with backoff. TTL sweep (10 min) | `electron/main/context-ledger.ts`, `agent.ts` (`ensurePoolBudget`, `condenseLargestIdleChat`, `condenseOnce`) |
| Context items & unload/reload (item 21) | Every attachment/screenshot entering context is a ContextItem (id/kind/source/size/unloaded); `list_context`/`unload_attachment`/`reload_attachment` tools swap parts in/out with placeholders; context panel renders thumbnails with ✕ | `tools/context.ts`, `agent.ts`, `attachments.ts` |
| Image auto-limit | `context.imageLimit` (enabled, mode count|size, value) enforced each turn (`enforceImageLimit`) | `agent.ts` |
| `summarize_chat` tool | LLM digest of older messages (deterministic fallback), keep_recent 10, 20 K char cap, reports tokens_before/after, does NOT mutate history | `tools/summarize-chat.ts` |

### 2.5 Memory

| Feature | Behavior | Key files |
|---|---|---|
| Global memory (M6) | The configured MCP memory server (`mcp.memoryServer`, default `memory` → `npx -y @modelcontextprotocol/server-memory`) provides `memory__*` tools (global scope); `recall()` injects RELEVANT MEMORIES into every system prompt; memory tool detection by name heuristics | `electron/main/mcp-client.ts` |
| Per-agent graphs (item 36/D12) | `MemoryGraphManager`: 'global' scope reuses the shared server; each agent scope lazily spawns a dedicated `mem_<scope>` MCP server (throwaway registry — tools never leak into other agents); snapshots to `memory/<scope>.json` after each mutation + on shutdown; restore by replaying create_entities/create_relations; one-time legacy migration | `electron/main/memory-manager.ts` |
| Scoped factory tools | `memory_save/search/list/update/delete` (the agent's OWN graph) + `memory_global_*` (shared graph), all approval 'none'; scope routing `memoryScopeForTool` | `memory-manager.ts` (`createScopedTools`) |
| Memory panel | Cytoscape force-directed graph (nodes=entities, edges=relations); click a node to edit/delete its observations; Refresh; status states ok/not-connected/no-tools/error; node cap with `truncated` flag | `electron/renderer/renderer.js` (memory panel), `electron/main/memory-graph.ts`, `shared/types.ts` (`MemoryGraphResult`) |
| Memory chip | `memory-access` UIEvents flash a 🧠 chip in the chat status bar (tool name + scope) | `index.html`, `agent.ts` |
| Memory IPC | `memory:scopes`, `memory:graph`, `memory:refresh`, `memory:update`, `memory:delete` | `index.ts` |

### 2.6 Skills

| Feature | Behavior | Key files |
|---|---|---|
| Skill store | One markdown file per skill (`skills/<name>.md`) with YAML-ish front-matter (name, description) + body; tolerant parsing (malformed front-matter → whole file is the body) | `electron/main/skills.ts` |
| Agent tools | `list_skills`, `load_skill` (ungated); `create_skill`, `modify_skill`, `delete_skill` (self-gated, kind 'skill-write', rememberKey = skill name) | `tools/skills.ts` |
| Prompt injection | AVAILABLE SKILLS block (name + description) in the system prompt when `skills.enabled` | `index.ts` (`buildSystemPrompt`) |
| Config toggle | `skills.enabled` (default true) gates tool registration + prompt block, read fresh each creation | `index.ts` |

### 2.7 Permissions

| Feature | Behavior | Key files |
|---|---|---|
| PermissionGate | Generic request → Allow/Deny/Always; persisted allowlist (`permissions.json`); remembered allow/deny fast-path; chatId stamped so approvals route to the requesting chat's tab (B4) | `electron/main/permissions.ts`, `index.ts` (`gate`) |
| Countdown (item 27/D9) | `agent.approvalWaitSeconds` (default 120 s); a tool may request a LONGER wait via `approval_wait_seconds` (never shorter); `-1` = indefinite; hover pauses (main timer + renderer display in lockstep); timeout auto-denies (`{decision:'deny', timedOut:true}`) | `permissions.ts` (`resolveApprovalWait`, pause/resume), `chat-view.js` |
| Self-gating pattern | Tools carry registry `approval:'none'` and build a richer `PermissionRequest` in `execute()`: kinds `chat-access`, `new-chat`, `skill-write`, `setup`, `join-chat`, `leave-chat`, `set-main`, `new-agent` (the last has NO 'always' — every agent creation approved fresh, item 3/D11) | respective tool files |
| Per-agent auto-approve (item 19) | The gate's `isToolAutoApproved` hook matches the calling agent name against its character card's `autoApprovedTools` — no prompt, no events | `permissions.ts`, `characters.ts` |
| Mouse approval summary | A cell-targeted mouse call gets a richer banner ("Click left at screen (1666, 555) — cell B3 @ depth 2") via `aim.mouseApprovalSummary` | `index.ts`, `aim/state.ts` |
| Deny-all paths | Emergency stop and interrupt resolve every pending approval (and subagent escalation) as deny | `index.ts` (`denyPendingApprovals`) |

### 2.8 MCP

| Feature | Behavior | Key files |
|---|---|---|
| MCP client | stdio servers from `mcp.servers` (name/command/args/env); 30 s connect / 15 s call timeouts; tools wrapped as `<server>__<tool>` (approval 'none'); failures logged with the exact command + shown in the panel; memory-tool detection + recall/save policy; `callToolRaw` for the graph panel | `electron/main/mcp-client.ts` |
| MCP host | Low-level MCP Server + StreamableHTTPServerTransport (stateful sessions) on **127.0.0.1 only**, `/mcp` path, port from `mcpHost.port` (8790); constant-time bearer-token check (stable `mcpHost.token` or random, logged once); serves the shared registry; `approval:'gated'` tools re-check through the SAME PermissionGate (fail-closed) even when driven externally; data URLs → MCP image blocks; bind failure logged+swallowed | `electron/main/mcp-host.ts` |
| MCP panel | Status of internal host + every external server: state dot (connected/error/not-started), transport string, tool list with descriptions, masked internal token | `renderer.js` (mcp panel), `shared/types.ts` (`McpStatus`) |
| Tool sync | As servers connect, their tools are copied into the master registry and synced into every open chat's registry (`syncMcpTools`) | `index.ts`, `chat-runtime.ts` |

### 2.9 Characters & personas

| Feature | Behavior | Key files |
|---|---|---|
| chara_card_v2 cards | SillyTavern-compatible format (`{spec, spec_version, data}`); lenient loader (never throws); fields: name, description, personality, scenario, first_mes, mes_example, creator_notes, system_prompt, post_history_instructions, tags, creator, character_version, avatar, assets, extensions | `electron/main/personality.ts` (`loadCharacterCard`) |
| AssistantExt | App runtime settings live in `data.extensions.assistant`: spawnable, model, allowedTools, samplingPreset, autoApprovedTools, voice (per-character TTS, Fix 4), talkativeness (0..1, default 0.5) | `electron/main/characters.ts` (`normalizeAssistantExt`), `shared/types.ts` |
| Unified store (ST rework) | One card file per character at `characters/<name>.json`; case-insensitive uniqueness; reserved names 'main'/'user' rejected; rename rewrites every referencing chat (participants, group.order/muted, characterId) with `.pre-rename-<ts>` backups; remove returns referencing chat ids | `characters.ts` |
| Persona rendering | `renderPersonalityBlock`: PERSONA block with per-field caps (description 2000, personality 1500, scenario 1000, mesExample 1500, systemPrompt 1500, postHistoryInstructions 1000) and a 4000-char total cap; card system_prompt rendered as "CARD INSTRUCTIONS", post-history as "POST-HISTORY INSTRUCTIONS" | `personality.ts` |
| Per-chat main character | `chat.characterId` → live persona + permissions + display name (resolveAgentName) + window title; `setChatCharacter` swaps the sole participant in 1-on-1 chats, rebuilds an idle agent, emits `character-changed`/`group-updated`; per-chat 🎭 selector bar with popover | `index.ts` (`setChatCharacter`, `chatCharacterName`, `mainPersonaFor`, `mainCharPermsFor`), `index.html` (`#char-bar`) |
| Default character | `ui.defaultCharacter` → first stored character → legacy 'Assistant'; new chats and `ChatStore.loadChat` backfill `characterId` from it | `index.ts` (`defaultCharacterName`), `chat-store.ts` |
| Legacy global card | `characterCardPath` + seeded `characters/default.json`; still loaded at startup (`initPersonality`) as a fallback persona block when no character store entries exist | `index.ts`, `personality.ts` (`seedDefaultCard`) |
| Asset durability | `copyCharacterAssets`: card.assets[] (data URLs decoded, local files copied; remote URLs left as-is) + avatar → `characters/<name>/assets/`; references rewritten to durable paths | `personality.ts` |
| Character IPC | `characters:list/get/upsert/remove/rename`, `characters:import-file`, `characters:export-file`, `character:info/get/save/reload/pick-path`, `chat:set-character`, `agent:pick-avatar`, `avatar:pick` | `index.ts` |
| Character tools | `character_add` (join-chat), `character_remove` (leave-chat; last member cannot be removed), `character_set_main` (set-main) — in-chat group management, all self-gated, rebound per group participant | `tools/character-tools.ts` |
| Agent creation | `agent_create` writes a CharacterRecord (spawnable, SUBAGENT_DEFAULT_TOOLS, inherits auto-approve defaults from Settings) or legacy AgentDefinition; unique-name + preset + avatar validation; always fresh approval | `tools/agent-tools.ts` |

### 2.10 Voice

| Feature | Behavior | Key files |
|---|---|---|
| STT (🎤) | Renderer records via MediaRecorder (audio/webm) → base64 → main writes temp file → best-effort ffmpeg convert to 16 kHz mono WAV → whisper.cpp (`-m model -f wav -of prefix -otxt --no-prints`, optional `-l lang`); stdout-parse fallback; 120 s timeout | `electron/main/speech.ts` (`transcribeAudio`) |
| STT providers | `off` / `local` (whisper.cpp; binary probe: configured path or whisper-cli/whisper-cpp/main on PATH; default model `speech-models/ggml-base.en.bin`) / `openai` (whisper-1 via `/v1/audio/transcriptions`, key from `speech.openaiApiKey`) | `speech.ts` |
| TTS (🔊) | piper binary (text on stdin → WAV temp file, 60 s timeout) or OpenAI `tts-1` (`/v1/audio/speech`, speed from `tts.rate`); returns audio as data URL; voice resolution chain: per-character override → `tts.defaultVoice` → `tts.voice` → provider fallback | `speech.ts` (`synthesizeSpeech`) |
| TTS voices | local: installed `.onnx` files in speech-models; openai: alloy/echo/fable/onyx/nova/shimmer | `speech.ts` (`listAvailableVoices`, `OPENAI_TTS_VOICES`) |
| Auto-read | `tts.autoRead` speaks replies; renderer toggles per chat; [PASS] turns and hiddenFromUI notes are never read aloud | `chat-view.js`, `config.ts` |
| Status + setup | `speech:status` reports readiness per provider with actionable details; `scripts/setup-speech.sh` builds whisper.cpp + installs piper + models | `speech.ts` (`getSpeechStatus`) |

### 2.11 UI/UX

| Feature | Behavior | Key files |
|---|---|---|
| Dockable panel system | Drag tabs between edges/center, float into resizable/draggable windows, snap, tab-grouping; layout persisted; Reset layout button | `electron/renderer/docking.js` (`window.Panels`) |
| Registered panels | terminal, chats (Previous Chats list), context, thinking, memory, mcp, tasks, timers, agents — plus per-chat `chat:<id>` tabs | `renderer.js` (`Panels.register` calls) |
| Terminal pane | xterm.js tabs over persistent PTY sessions; live streaming (sentinel-filtered); user and AI share tabs; new-tab + setup gear buttons | `renderer.js`, `pty.ts` |
| Setup view (M9) | Structured readiness report (display server, grim, portal, uinput backend, ydotool, /dev/uinput, python3-gi) with one-click fixes run in a terminal tab; first-run nag marker | `electron/main/setup.ts`, `index.html` (`#setup-overlay`) |
| First-run wizard (Phase 8) | Walks mouse/uinput + speech setup; runs scripts gated by the PermissionGate; skip → guided tour | `index.html` (`#wizard-overlay`) |
| Guided tour | Spotlight highlight + tooltip card over UI elements, offered after the wizard | `index.html` (`#tour-overlay`) |
| Approval banner | Per-chat banner with Allow/Deny/Always + live auto-deny countdown (hover pauses) | `index.html` (`#approval-banner`), `chat-view.js` |
| Drag & drop | Window-wide drop indicator; files attach to the active chat | `index.html` (`#drop-indicator`), `index.ts` (`attachments:drop`) |
| Settings window | Separate BrowserWindow (760×860, parented, hide-on-close, destroyed on quit), schema-driven sections: LLM, Agent, Context, Chats, Skills, MCP, MCP Host, Speech, UI, Character, Setup; per-section Save; empty number fields omitted from the patch; "Load models" fetches `/v1/models` | `electron/main/settings-window.ts`, `electron/renderer/settings.js` |
| Native menu | File/Edit/View/Window; Settings… items; checkable per-panel toggles synced via `panel:visibility` | `electron/main/menu.ts` |
| Emergency UX | Red banner overlay + Stop button sharing the hotkey code path (500 ms debounce) | `emergency.ts` |
| Launch-shell close | Detects the interactive terminal that launched the app (via /proc ancestor walk) and closes it on quit: Konsole via Qt D-Bus QWidget.close(), GNOME Terminal via its D-Bus API, SIGHUP fallback; logs to `~/.config/assistant/launch-shell.log` | `electron/main/launch-shell.ts` |

### 2.12 System integration

| Feature | Behavior | Key files |
|---|---|---|
| Screenshots (M3) | Wayland: grim on wlroots; xdg-desktop-portal (python3-gi helper `scripts/portal-screenshot.py`) on GNOME/KDE (KDE saves to ~/Pictures and the helper copies); raw PNG to temp + attachment record; downscaled ≤2048 + grid overlay rendered; registers the aim base frame | `electron/main/display.ts`, `tools/screenshot.ts` |
| Precision aiming | Alphanumeric grid (cols A..Z/AA.., rows 1..N, ~50–100 px cells) drawn around screenshots; per-chat AimState frame stack (geometry-only frames, max depth 4, min region 32 px); `zoom_region` crops+upscales to ~1024 px with its own grid (3 s capture TTL cache, invalidated by any mouse action); `resolve_cell` pure math cell→screen rect; cell refs like "B3" / ranges "C4:E6"; full workflow spelled out in the system prompt | `aim/grid.ts`, `aim/state.ts`, `aim/render.ts`, `tools/zoom-region.ts`, `tools/resolve-cell.ts` |
| Mouse/keyboard | Preferred: in-process `/dev/uinput` absolute-mouse backend (koffi FFI ioctl; ABS_X/Y set to screen resolution; REL_WHEEL scroll; EV_KEY buttons; 20 ms click delay) with a circuit breaker; fallback: ydotool client + on-demand ydotoold daemon; typeText for keyboard | `electron/main/uinput.ts`, `display.ts`, `tools/mouse.ts` |
| Region/window capture | `screenshot_region` crops via ImageMagick (magick/convert) → ffmpeg → PIL fallback; window bounds via xdotool (X11 only — clear error on Wayland) | `tools/screenshot-region.ts` |
| Terminal (M2) | Persistent node-pty sessions (shell state carries across calls); the tool runs commands with a `__TERM_DONE_<rand>__` sentinel (printf newline anchoring), 30 s max wait, ANSI strip, echoed-line strip, last-200-lines cap; sentinel hidden from the renderer stream | `electron/main/pty.ts`, `tools/terminal.ts` |
| Attachments (Phase 4) | Images ≤10 MB → data URL; PDFs ≤25 MB → pdftotext (20 K char cap) + pdftoppm page renders (≤10 pages, durable `pages/`, page-1 preview) — requires poppler-utils with a clear install error; text/code ≤2 MB, 20 K char cap, NUL-byte binary rejection; ~40 supported text extensions; durable copy to `attachments/<id>/` with meta.json | `electron/main/attachments.ts`, `storage.ts` |
| file_read tool | Same attachment pipeline for model-requested files; dedup via findExisting; durable copy | `tools/file-read.ts` |
| System info | See §2.4 system context collector | `systeminfo.ts` |
| udev/setup scripts | `scripts/99-ydotool-uinput.rules` (input group rw on /dev/uinput), `scripts/setup-wayland.sh`, `scripts/setup-speech.sh` — idempotent, emit a machine-readable `=== SETUP-RESULT ===` block parsed by the runner | `scripts/`, `setup-runner.ts` |

### 2.13 Background tasks & timers

| Feature | Behavior | Key files |
|---|---|---|
| Task system | Per-project checklist (`tasks/<projectId>.json`, projectId = chat lineage, survives rotation); flat array with COMPUTED hierarchical numbers ("1.1.2"); max depth 3; statuses pending/in_progress/done/blocked with glyphs `[ ] [~] [x] [!]`; parent auto-derive (a parent is done only when all subtasks are, unless manuallySet); owner + tags + note; task ids `t-…` shown in agent renderings only (item 25/D13) | `electron/main/tasks.ts` |
| Task tools | 9 tools (task_add/done/undone/edit/move/del/list/summary/clear); move is siblings-only (before/after); del removes the subtree; every mutation emits `task-updated` with a summary line ("5/9 done, 1 in progress, 1 blocked") | `tools/tasks.ts` |
| Timers | Named countdowns/reminders persisted in `timers.json`; one-shot or recurring (re-arm after fire); re-arm on startup with a `missed` flag for timers due while closed; optional task link (validated) + `markDoneOnFire` (D5/item 13); ownership per chat's projectId so a fired timer runs in ITS chat, not the active one | `electron/main/timers.ts`, `tools/timers.ts`, `index.ts` (`fireTimerSideEffects`) |
| Timer firing | `onFire` → OS notification (silent), `timer-fired` UIEvent, agent runTask when idle or inbox nudge when busy; local-time formatting ("HH:MM" same-day) | `timers.ts`, `index.ts` |
| Timer↔task UI | Agent-facing renderings append `(timer: …)` suffixes for pending linked timers | `tasks.ts` (`timerSuffixes`) |

### 2.14 Setup & config

| Feature | Behavior | Key files |
|---|---|---|
| Setup runner | Runs `scripts/setup-<target>.sh --install|--verify --yes`, streams output, parses the SETUP-RESULT block (pass/fail/needs-sudo + summary + details + resolved binary paths); 20 min install / 60 s verify timeouts; SPEECH_DIR env pins the model location | `electron/main/setup-runner.ts` |
| Setup checks | Pure side-effect-free probe interpretation → SetupCheck list with fix commands (display server, grim+version, portal, uinput backend, ydotool/ydotoold, /dev/uinput+ACL+udev, python3-gi) | `setup.ts`, `display.ts` (`probe`) |
| Setup tool | `setup(target: 'wayland'|'speech'|'verify')` — self-gated kind 'setup'; verify is read-only/ungated; special 'needs-sudo' handling; "run in terminal" convenience | `tools/setup.ts` |
| Setup IPC | `setup:check`, `setup:open-terminal`, `setup:is-first-run`, `setup:mark-done`, `setup:run`, `setup:request-approval`, `setup:reopen` | `index.ts` |
| Config load/save | `loadConfig` = deepMerge(DEFAULTS, user file) + one-time temperature→1.0 migration + provider inference + malformed-llm guards; `saveConfig` atomic; most settings read fresh per request (live) | `electron/main/config.ts` |
| Reset to defaults | `config:reset` IPC + `AgentStore.resetToDefaults` | `index.ts`, `agents.ts` |

### 2.15 Storage & migration

| Feature | Behavior | Key files |
|---|---|---|
| Storage layout | See §1; `Storage.ensureDirs()` at startup | `storage.ts` |
| Legacy config migration | cwd config.json → userData (copy, original kept) | `storage.ts` (`migrateLegacyConfig`) |
| Agent-pool migration (ST rework, spec E) | One-time, idempotent, marker `migrations.agentsToCharacters`: agents.json → characters/*.json (persona→description, avatar copied, ext carries model/allowedTools/spawnable/preset/autoApprovedTools); global card → main character (rename when in-store, copy when external); presets → presets.json; agents.json → agents.json.migrated.bak; sets `ui.defaultCharacter` | `electron/main/migrate.ts` |
| Memory migration | One-time legacy single-graph → 'global' scope snapshot | `memory-manager.ts` (`migrateLegacyGlobal`) |
| Chat backfills | agentId/projectId/participants/characterId backfilled on load from ui.defaultCharacter; message ids backfilled | `chat-store.ts` |

---

## 3. Complete Tool Catalog

Approval column: **gated** = registry-level prompt; **self** = tool builds its own PermissionRequest in execute() (kind noted); **none** = always runs. "Always" persistence via rememberKey where noted.

| Tool | Args | Approval | Purpose / side effects |
|---|---|---|---|
| `get_time` | — | none | Returns current ISO date (demo/stateless) |
| `terminal` | `{command, session?}` | **gated** | Runs a command in a persistent PTY session; sentinel-based completion detection; ANSI-stripped, last 200 lines; stateful shell (cwd/env carry) |
| `mouse` | `{action: move\|click\|scroll\|type, x?, y?, cell?, at?, point?, button?, scroll?, text?}` | **gated** | Moves/clicks/scrolls/types via uinput or ydotool; exactly one of x/y or cell; **invalidates the aim capture cache**; richer banner via describe() |
| `screenshot` | `{grid?=true, reset_zoom?}` | none | Full-screen capture; records attachment; registers aim base frame; returns JSON + gridded image (≤2048) |
| `screenshot_region` | `{x?, y?, width?, height?, window_title?}` | none | Crops a region/window from a fresh capture (ImageMagick→ffmpeg→PIL; xdotool bounds, X11 only); adds cropped attachment |
| `zoom_region` | `{region, at?: 'current'\|'base', reset?}` | none | Crops+upscales a cell/range from the TTL capture cache; own grid; pushes a frame onto the per-chat zoom stack (max 4) |
| `resolve_cell` | `{ref, at?}` | none | Pure math: cell/range ref → screen rect + center (JSON) |
| `file_read` | `{path}` | none | Loads a text/image/PDF file into the chat via the attachment pipeline; dedup; durable copy; 100 KB text cap |
| `list_chats` | — | none | Lists the agent's chats (id/title/msgCount/updatedAt) |
| `read_chat` | `{id}` | **self** `chat-access` (rememberKey `chat-access:<id>`) | Condensed user/assistant transcript of another chat (20 K cap) |
| `start_new_chat` | `{reason}` | **self** `new-chat` (rememberKey `new-chat:<reason>`) | Rotates to a fresh chat (same projectId); ends the current task |
| `summarize_chat` | `{chat_id?, focus?, keep_recent?=10}` | none | LLM digest of older messages (fallback deterministic); reports tokens before/after; read-only |
| `list_context` | — | none | Lists this chat's context items (id/kind/source/size/unloaded) |
| `unload_attachment` | `{id}` | none | Swaps a context item's parts out for a placeholder; emits context-notification |
| `reload_attachment` | `{id}` | none | Restores a unloaded item's parts |
| `task_add` | `{title, parent?, note?, tags?}` | none | Adds a task (max depth 3; hierarchical numbers computed) |
| `task_done` / `task_undone` | `{id}` | none | Sets status done/pending (with parent auto-derive) |
| `task_edit` | `{id, title?, note?, tags?, status?, owner?}` | none | Edits fields |
| `task_move` | `{id, before?\|after?}` | none | Reorders among siblings |
| `task_del` | `{id}` | none | Deletes a task + subtree |
| `task_list` | `{filter?}` | none | Renders the checklist with ids + timer suffixes |
| `task_summary` | — | none | One-line progress summary |
| `task_clear` | — | none | Clears the project's list (item 31) |
| `timer_set` | `{name, delay_seconds, recurring_seconds?, task_id?, mark_done_on_fire?, message?}` | none | Creates+arms a timer (validated task link; stamps projectId) |
| `timer_list` | — | none | Lists timers with remaining time + linked task |
| `timer_cancel` | `{id}` | none | Cancels a timer |
| `agent_spawn` | `{agent_name, handoff_message, task_id?, constraints?}` | **self** `new-chat` (rememberKey `agent-spawn:<name>`) | Creates a 3-participant spawned chat with HANDOFF; sets task owner/in_progress; starts the subagent turn |
| `agent_end` | `{chat_id?}` | none | Parses the last ## REPORT (done/blocked/failed), updates the task, injects the REPORT into the main chat, closes the spawned chat |
| `agent_status` | `{chat_id?}` | none | Reports 'running'/'ended' only — **never 'failed'** (half-finished, see §7) |
| `agent_list` | — | none | Lists characters (full card fields when the store is wired) or the legacy pool |
| `agent_create` | `{name, description?, model?, preset?, avatar_path?, voice?, first_message?, personality?, scenario?, example_dialogue?, system_prompt?, post_history_instructions?, creator_notes?, tags?}` | **self** `new-agent` (**no 'always'** — fresh approval each time) | Writes a CharacterRecord (spawnable, subagent toolset) or legacy agent; emits character-updated |
| `character_add` | `{name}` | **self** `join-chat` (rememberKey `char-join:<name>`) | Adds a character to THIS chat + group.order; "👥 X joined" notice |
| `character_remove` | `{name}` | **self** `leave-chat` | Removes a member (last member protected); re-anchors characterId |
| `character_set_main` | `{name}` | **self** `set-main` | Switches the chat's main character (rebuilds idle agent) |
| `list_skills` | — | none | Lists skill names + descriptions |
| `load_skill` | `{name}` | none | Returns a skill's full instructions |
| `create_skill` | `{name, description, instructions}` | **self** `skill-write` (rememberKey = skill name) | Writes skills/<name>.md |
| `modify_skill` | `{name, description?, instructions}` | **self** `skill-write` | Updates a skill file |
| `delete_skill` | `{name}` | **self** `skill-write` | Deletes a skill file |
| `setup` | `{target: 'wayland'\|'speech'\|'verify'}` | **self** `setup` (verify ungated) | Runs the setup script; needs-sudo handling |
| `self_docs` | — | none | Returns static self-documentation markdown |
| `subagent_permission_grant` | `{request_id}` | none (main agent only) | Approves a pending subagent escalation |
| `subagent_permission_deny` | `{request_id, reason?}` | none (main agent only) | Denies a pending escalation |
| `memory_save` / `memory_search` / `memory_list` / `memory_update` / `memory_delete` | per-tool `{name?, entityType?, text?}` / `{query?}` / — / `{id?, text?}` / `{id?}` | none | The agent's OWN scoped memory graph (memory-manager factory tools) |
| `memory_global_save` / `memory_global_search` / `memory_global_list` / `memory_global_update` / `memory_global_delete` | same shapes | none | The shared GLOBAL memory graph |
| `memory__*` (MCP) | server-defined | none | Raw MCP memory-server tools (global scope), namespaced `<server>__<tool>` |

**Counts**: 41 native per-chat factory/singleton tools (including the 2 subagent-permission tools and 10 memory factory tools) + MCP-wrapped tools from configured servers.

---

## 4. Complete IPC Surface

~90 channels. Main→renderer pushes use `webContents.send` (noted as event); renderer→main via `ipcMain.handle`/`ipcMain.on`.

### Chat & tasks

| Channel | Purpose |
|---|---|
| `task:run` | Run a user message as a task in a chat (the main entry point) |
| `task:interrupt-and-run` | Interrupt the current task and run a new message (preserve/discard) |
| `task:queue` / `task:queue-cancel` | Queue / cancel a queued message |
| `task:list` / `task:summary` | Tasks panel data for a project |
| `timers:list` | Timers panel data |
| `chat:new` / `chat:open` / `chat:list` / `chat:close` / `chat:current` / `chat:get` | Chat lifecycle + queries |
| `chat:delete` | Delete a chat (+ purge runtime) |
| `chat:group-set` / `chat:add-member` / `chat:remove-member` | Group settings / membership |
| `chat:edit-message` / `chat:delete-message` | Edit / remove a message bubble |
| `chat:set-character` | Switch a chat's main character |
| `agent:interrupt` | Stop the running task (Stop button) |
| Event `chat:title-changed` | LLM title generation landed |
| Event `chat-rotated` | start_new_chat rotation (fromChatId → chatId) |

### Agents, characters, presets

| Channel | Purpose |
|---|---|
| `agent:list` / `agent:save` / `agent:remove` | Legacy agent pool CRUD |
| `preset:list` / `preset:save` / `preset:remove` | Sampling preset CRUD (presets.json) |
| `characters:list` / `characters:get` / `characters:upsert` / `characters:remove` / `characters:rename` | Unified character store |
| `characters:import-file` / `characters:export-file` | Import/export chara_card_v2 files |
| `character:info` / `character:get` / `character:save` / `character:reload` / `character:pick-path` | Legacy global card management |
| `agent:pick-avatar` / `avatar:pick` | Avatar file dialogs (→ data URLs) |
| `persona:get` | Current persona summary |
| Event `character-changed`, `group-updated`, `character-updated`, `agent-updated` | Character/membership updates |

### Approvals & permissions

| Channel | Purpose |
|---|---|
| `approval:respond` | Allow/Deny/Always on a pending request |
| `approval:pause` / `approval:resume` | Countdown pause/resume on hover |
| Events `approval-request` / `approval-resolved` | Banner lifecycle (chatId-stamped) |

### Attachments & context

| Channel | Purpose |
|---|---|
| `attachments:pick` / `attachments:drop` / `attachments:paste` / `attachments:remove` | Attachment pipeline entry points |
| `context:list` / `context:remove` | Context panel items + manual removal |
| Events `context-usage`, `context-action`, `context-notification` | Meter / strategy notices / unload-reload chips |

### Memory & MCP

| Channel | Purpose |
|---|---|
| `memory:scopes` | List valid memory scopes (global + agent names) |
| `memory:graph` / `memory:refresh` | Graph panel data (nodes/edges, status) |
| `memory:update` / `memory:delete` | Edit/delete a memory node |
| `mcp:status` | Internal host + external server status |
| Event `memory-access` | 🧠 chip flash |

### LLM, tools, config

| Channel | Purpose |
|---|---|
| `config:get` / `config:set` / `config:reset` | Settings read / deep-merge persist / reset |
| `tools:list` / `tools:defaults` | ToolInfo list (allowed-tools checklist) / default tool names |
| `providers:list` | Provider presets for the settings UI |
| `llm:models` | Fetch /v1/models for the model dropdown |
| `setup:reopen` | Reopen the setup view |

### Speech

| Channel | Purpose |
|---|---|
| `speech:transcribe` / `speech:synthesize` / `speech:voices` / `speech:status` | STT/TTS/voice list/readiness |

### Terminal, shell, system

| Channel | Purpose |
|---|---|
| `pty:create` / `pty:write` / `pty:resize` / `pty:kill` / `pty:list` | Terminal session management |
| Events `pty:session-created`, `pty:data`, `pty:exited` | Terminal streaming |
| `shell:open-external` | Open http/https URLs (scheme-restricted) |
| `setup:check` / `setup:open-terminal` / `setup:is-first-run` / `setup:mark-done` / `setup:run` / `setup:request-approval` | Setup view + wizard |
| `panel:visibility` (ipcMain.on) | Renderer reports panel visibility (menu checkmarks) |
| `settings:open` / `settings:close` | Settings window control |

### Multi-agent events (main→renderer)

`task-start`, `delta`, `first-token`, `thinking`, `tool-start`, `tool-end`, `task-done`, `queue-updated`, `task-updated`, `agent-spawned`, `agent-ended`, `agent-status`, `agent-turn` (start/pass/post), `group-floor`, `memory-access`, `context-notification`, `subagent-perm-request`, `subagent-perm-decision`, `timer-fired`, `emergency-stop`, `log`.

---

## 5. Config Reference

Every key from `electron/main/config.ts` `DEFAULTS` (deep-merged over the user's `config.json`; the user file currently sets `llm` (unsloth, port 8888, model **"Qwen3.8-27B"** — see §7), `mcpHost` (enabled, 8790, stable token), `speech` (local stt/tts, autoRead true), plus standard agent/context/mcp/ui sections).

| Key | Default | Meaning |
|---|---|---|
| `llm.baseUrl` | `http://localhost:1234/v1` | OpenAI-compatible endpoint |
| `llm.apiKey` | `lm-studio` | Bearer key (placeholder for local providers) |
| `llm.model` | `local-model` | Model name sent to the provider |
| `llm.temperature` | `1.0` | Sampling temperature (one-time migration forces 1.0 from old values) |
| `llm.presencePenalty` | `0` | Sampling param (omitted when 0/unset semantics per settings) |
| `llm.frequencyPenalty` | `0` | Sampling param |
| `llm.topP` | `0.95` | Sampling param |
| `llm.maxTokens` | *(undefined)* | Max completion tokens; omitted when unset |
| `llm.contextWindow` | *(undefined)* | Explicit context window (wins over probing/table) |
| `llm.provider` | *(inferred from baseUrl)* | Provider preset id |
| `multiAgent.maxActiveSpawnedChats` | `3` | Cap on concurrently open spawned chats |
| `multiAgent.depthLimit` | `1` | Spawn nesting depth limit (single level today) |
| `multiAgent.pingPongCap` | `5` | Max consecutive agent→agent exchanges before yielding to the user |
| `multiAgent.subagentMaxSteps` | `15` | Step budget for legacy subagents |
| `agent.maxSteps` | `25` | LLM round-trips per task |
| `agent.toolTimeoutMs` | `60000` | Per-tool execution cutoff |
| `agent.approvalTimeoutMs` | `30000` | Legacy approval timeout (superseded by approvalWaitSeconds in the gate) |
| `agent.autonomousMode` | `false` | Work through multi-step tasks without per-step pauses |
| `agent.autonomousToolKinds` | `[]` | Tool names auto-approved in autonomous mode |
| `agent.approvalWaitSeconds` | `120` | Default approval countdown (-1 indefinite; tools may extend, never shorten) |
| `chats.openMode` | `most-recent` | Startup chat selection (+ `chats.defaultChatId?`) |
| `skills.enabled` | `true` | Gate skill tools + prompt block |
| `context.strategy` | `cascade` | evict-images / summarize / truncate / cascade |
| `context.warnThreshold` | `0.8` | Fraction of window that triggers cleanup |
| `context.summarizeKeepRecent` | `6` | Recent messages kept verbatim when summarizing |
| `context.imageEvictKeepRecent` | `4` | Most-recent images protected from eviction |
| `context.imageLimit` | `{enabled:false, mode:'count', value:8}` | Standing image cap (count or bytes) |
| `context.poolTokens` | `262144` | Process-lifetime context pool budget (ledger) |
| `context.condenseThreshold` | `220000` | Pool projection that forces condensing |
| `context.reservedOutputTokens` | `4096` | Output headroom reserved per in-flight request |
| `context.modelLimits` | *(undefined)* | Learned per-model context windows (probe/overflow cache) |
| `emergency.hotkey` | `CommandOrControl+Shift+Escape` | Emergency-stop global hotkey |
| `mcp.servers` | `[{name:'memory', command:'npx', args:['-y','@modelcontextprotocol/server-memory']}]` | External stdio MCP servers |
| `mcp.memoryServer` | `memory` | Which server provides memory |
| `mcpHost.enabled` | `true` | Run the internal MCP host |
| `mcpHost.port` | `8790` | Host port (127.0.0.1 only) |
| `mcpHost.token` | *(random, logged once)* | Stable bearer token for external clients |
| `ui.thinkingDisplay` | `bubble` | bubble or window (Thinking panel) |
| `ui.contextMeterPosition` | `top-left` | Context meter placement |
| `ui.avatarUser` / `ui.avatarAssistant` | *(undefined)* | Profile picture data URLs |
| `ui.defaultCharacter` | *(undefined)* | Default main character for new chats |
| `speech.stt.provider` | `off` | off / local / openai |
| `speech.stt.whisperBin` / `whisperModel` / `language` | *(undefined)* | whisper.cpp overrides (default model `speech-models/ggml-base.en.bin`) |
| `speech.tts.provider` | `off` | off / local / openai |
| `speech.tts.autoRead` | `false` | Speak every reply |
| `speech.tts.piperBin` / `piperModel` / `voice` / `defaultVoice` / `rate` | *(undefined)* | piper overrides (default model `en_US-lessac-medium.onnx`) |
| `speech.openaiApiKey` | *(undefined)* | Key for openai STT/TTS |
| `migrations.tempOnePointZero` / `migrations.agentsToCharacters` | *(unset)* | One-time migration markers (not in DEFAULTS) |
| `characterCardPath` | *(undefined)* | Legacy global card path |

---

## 6. Known Gaps / Recent Fixes Worth Carrying Into the Rewrite

These are deliberate, hard-won behaviors that the rewrite must reproduce:

1. **LLM timeout fix** — `openai` client constructed with `timeout: 120000, maxRetries: 1` (`llm.ts`). Without it, streaming requests to slow local models hang/timeout spuriously.
2. **Chat-deletion hardening (item 13)** — never save zero-message chats; atomic tmp+rename writes; corrupt-file quarantine (`*.json.corrupt-<ts>`); `pruneEmptyChats()` at startup; renderer-side `deletedChatIds` guard so a deleted chat's late events never resurrect a ghost tab with a "broken" text box.
3. **Shared context ledger** — the pool-budget projection across concurrent chats (reserve/release/condense-largest-idle/queue-with-backoff) plus the overflow retry-once path with `recordOverflowContextWindow` learning. This is what keeps N concurrent chats from collectively blowing the model's window.
4. **Per-agent model caveat — VERIFIED, partially fixed**: the MAIN participant of a 1-on-1 chat is built in `createChatAgent` (`index.ts:744`) with `new LLMClient(config, () => loadConfig())` — **no `LLMOverrides`** — so a character card's `assistant.model` is IGNORED in normal user chats; only group/spawned chats apply the main character's card model (`multi-agent.ts:417–452`, where the `isMain` branch at line 414 returns before the card-model code at 421–424 — that inner block is dead). The rewrite should decide: either apply the main character's model everywhere, or document the card `model` field as group-only.
5. **Approval countdown semantics (item 27)** — per-call `approval_wait_seconds` may only EXTEND the global default; `-1` indefinite; hover pauses main+renderer in lockstep; timeout = deny (the agent proceeds without the tool, never hangs).
6. **ChatId stamping (B4/D1)** — every chat-scoped UIEvent carries `chatId` so background chats' approvals/streams/banners route to THEIR tab.
7. **Group task-list pinning (item 22/D2)** — spawned groups pin the parent's `projectId` at spawn; task/character tools are rebound per participant because master-registry instances are throwaway-bound.
8. **Task/character tool rebinding pattern** — the master registry exists for schemas + subagent filtering only; every executing instance must be bound to a real chat/project.
9. **Emergency stop completeness** — flag + LLM abort + display-proc kill + gate denyAll + subagentPerm denyAll + banner, with hotkey fallback candidates and runtime `isRegistered()` verification.
10. **MCP host fail-closed gating** — externally-driven calls to `approval:'gated'` tools re-check through the same PermissionGate; a remote client with the token still cannot bypass user approval.
11. **Atomic writes + corrupt-file tolerance everywhere** — every store (config, chats, tasks, agents, presets, memory snapshots) merges/validates/backfills leniently and quarantines rather than crashing.
12. **Sentinel-filtered PTY streaming** — the terminal tool's completion marker is hidden from the renderer stream but visible to the tool's own listener (`pty.ts` `setMarker`/`filterForRenderer`).

---

## 7. Broken, Half-Finished, or Dead Code

Findings from the audit — things the user's "it doesn't work" complaint may touch, plus code the rewrite should fix or drop:

1. **Suspicious model name in `config.json`** — `llm.model` is `"Qwen3.8-27B"` against `http://localhost:8888/v1` (unsloth). No such Qwen model exists (likely meant `Qwen3-…` or similar). If the Unsloth server doesn't serve exactly this name, EVERY request 404s — a plausible root cause of "the program doesn't work". The README example also uses `qwen3.8-27b`. **Verify against the actual server's `/v1/models` first in any debugging.**
2. **Dead main-character model override in `multi-agent.ts`** — lines 417–424: the `if (isMain)` block inside the `else` branch (which only runs when `!isMain`) can never execute; the code that was meant to give the group's main participant its card model is unreachable as written (it happens to work anyway because `mainCharacterFor` is consulted at line 422 only inside that dead branch — the live path for group main is the `profile.rec` fallback). Combined with §6.4, per-character model selection is effectively broken/inconsistent.
3. **`agent_status` never reports 'failed'** — `tools/agent-tools.ts` (~602–641) only returns 'running'/'ended'; the comment admits Phase 3 will add failure reporting. The `agent-status` UIEvent type already supports 'failed'. Half-finished.
4. **Inbox drained but (nearly) never populated for user guidance** — `agent.ts` drains the loop-boundary inbox every iteration, but the in-flight "guidance" feature was removed (lines 240–246, 718–720). Only the multi-agent harness populates it (REPORT nudge, subagent-perm hint). The README still advertises a "📌 guidance line" for steering running tasks — **stale docs**; no such UI exists in `index.html`/renderer.
5. **README staleness** — several claims no longer match the code: the "Proposed: subagents (not yet implemented)" section describes features that ARE implemented (spawn, REPORT, personas, permission escalation); the Safety section says approvals auto-deny after **30 seconds** (actual default: `approvalWaitSeconds` 120 s); the panel list omits tasks/timers/agents panels; config table predates the ledger/multiAgent/skills keys; the guidance line (see above) doesn't exist.
6. **Dual storage paths (legacy vs unified)** — `agents.json` + `characterCardPath` (legacy) coexist with `characters/*.json` + `presets.json` (unified). The migration (`migrate.ts`) is supposed to retire the legacy paths, but `AgentStore` seeding, `agent:list/save/remove` IPC, and the legacy `character:info/save/reload` IPC remain live for pre-migration fallback. The rewrite should pick ONE model (the unified store) and do the migration at upgrade time only.
7. **Vestigial no-op in `agent.ts`** — `toolResultMsg` contains `...(isError ? {} : {})`, a spread of empty objects that does nothing (leftover from a removed feature).
8. **Stable MCP host bearer token committed in `config.json`** — the token is checked in plaintext in the repo's config file. Fine for a local-only host, but the rewrite should generate one per install unless explicitly configured.
9. **`depthLimit` config unused in practice** — `multiAgent.depthLimit` (1) exists, but nesting (a subagent spawning its own subagent) is not implemented; `agent_spawn` validates against the flat pool. Dead config knob until Phase 3 of the subagent design.
10. **`screenshot_region` window-title path is X11-only** — `xdotool` cannot enumerate windows on Wayland; the tool returns a clear error there, but the feature is effectively dead on the app's primary (Wayland) target.
11. **`approvalTimeoutMs` (30 s) is superseded** — the gate uses `approvalWaitSeconds` (120 s); the older config key remains in DEFAULTS and the README but is no longer the effective timeout. Confusing dual knobs to collapse in the rewrite.
12. **Group strategy UI limited** — `#group-strategy`/`#group-handling` selects in `index.html` only offer one option each ('Natural order', 'Swap character cards'), while the manager implements four strategies (natural-order/list/pooled/manual) and card-swap handling isn't wired to generation. Renderer lag behind the protocol.
13. **`tests/` coverage is narrow** — only agent-ledger, context-ledger, context-manager, llm-usage tests exist (run via `dist-tests` + stub-electron). The tool layer, stores, and multi-agent protocol are untested — the rewrite should carry the ledger/manager tests and add store/protocol coverage.
14. **`references/` + `sillytavern source/` vendored in-repo** — a full SillyTavern source tree sits in the project; it's reference material, not app code, but bloats the workspace and could confuse a rewrite's scope.

---

## Appendix: Event → UI map (quick reference)

| Event | UI reaction |
|---|---|
| `delta` / `first-token` / `thinking` | Streaming bubble, TTFT note, thinking bubble/panel |
| `tool-start` / `tool-end` | Tool status rows + results in the chat |
| `approval-request` / `approval-resolved` | Per-chat banner with countdown |
| `task-start` / `task-done` | Busy bar / finish; title generation on 'done' |
| `queue-updated` | Queue indicator + list |
| `context-usage` / `context-action` | Context meter / strategy notice |
| `memory-access` / `context-notification` | 🧠 / 📦 chips |
| `agent-spawned` / `agent-ended` / `agent-turn` / `group-floor` | 🤖 chip, group bar floor/speaking chips |
| `task-updated` | Tasks panel refresh + summary |
| `timer-fired` | Notification + chat message |
| `chat-rotated` | Tab swap + "🔄 Started a new chat" notice |
| `emergency-stop` | Red banner |