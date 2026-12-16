# Subagent Support — Design

Let the main agent delegate work to short-lived **subagents**: separate `Agent` instances that run on their own model, their own (fresh, isolated) context, and an optional character-card persona. Subagents can be nested into a bounded tree with a tier-based permission model, talk to each other via a mailbox, and are all visible/killable from a new dockable **Agents** panel.

This builds directly on the existing single-agent loop in [`electron/main/agent.ts`](electron/main/agent.ts) (`Agent`, `runTask`, `AgentDeps`), the OpenAI-compatible [`LLMClient`](electron/main/llm.ts), the provider resolver in [`electron/main/providers.ts`](electron/main/providers.ts), the shared [`ToolRegistry`](electron/main/registry.ts), and the character-card system in [`electron/main/personality.ts`](electron/main/personality.ts). No changes to the renderer's docking model are required — the Agents panel is one more `Panels.register(...)` call.

## Confirmed decisions

| Area | Decision |
|---|---|
| Subagent runtime | Reuse the existing `Agent` class — a subagent is an `Agent` instance with its own `LLMClient`, filtered `ToolRegistry`, per-agent `StopFlag`, and a subagent system prompt |
| Model switching | Named **model profiles** in config + an `LLMClientPool` that caches one `LLMClient` per profile; `spawn_subagent(model?)` picks a profile or a raw model string |
| Lifecycle | `spawn_subagent` / `subagent_status` / `kill_subagent` tools. **Synchronous by default** (result returned as the tool result); **async opt-in** (`wait: false`) for parallelism |
| Result flow | The subagent's **final message** is its report. Sync → tool result. Async → injected at the main agent's next loop boundary (reuses the `pendingGuidance` injection point) |
| Hierarchy | Tiers 1..N (1 = main). An agent may spawn/kill **any strict descendant** (any depth below it), never an ancestor or a non-descendant. `maxDepth` caps the tree |
| Permissions | Per-tier tool policy. Tier ≥ 2 gets gated tools (terminal/mouse) **filtered out by default**, so no interactive approval gate is needed; opt-in via `subagents.allowGatedTools` |
| Communication | Mailbox: a `send_message(to, text)` tool + per-agent inbox drained at loop boundaries. An agent may message its ancestors (report up) and descendants (direct down); sibling-to-sibling is disallowed by default |
| Character cards | A `characters/` directory of `chara_card_v2` files; `spawn_subagent(character?)` names one. Reuses `loadCharacterCard` + `renderPersonalityBlock` unchanged |
| Context isolation | Each subagent starts with **only** its task brief + persona (no main history). Results are condensed to the subagent's final report |
| Safety | Emergency stop kills the **whole tree**; `maxConcurrent` live subagents; a global `maxTotalSteps` budget; per-subagent `maxSteps` |
| UI | A dockable **Agents** panel (tree, per-agent status, per-agent stream, kill buttons) via `Panels.register`; new namespaced `agent-*` UIEvents |

## Architecture

```mermaid
flowchart TB
    subgraph T1[Tier 1 - main agent]
        AL[Agent loop - agent.ts]
        SM[SubagentManager - subagents.ts]
    end
    subgraph POOL[LLM Client Pool - llm-pool.ts]
        LC1[LLMClient - default model]
        LC2[LLMClient - fast model]
        LC3[LLMClient - planner model]
    end
    subgraph T2[Tier 2 - subagents]
        S1[Agent - researcher]
        S2[Agent - coder]
    end
    subgraph T3[Tier 3 - sub-subagents]
        S3[Agent - worker]
    end
    UI[Agents panel - renderer]
    REG[Shared ToolRegistry - registry.ts]

    AL --> SM
    SM --> LC1
    SM --> LC2
    SM --> LC3
    SM --> S1
    SM --> S2
    S1 --> S3
    S1 --> LC2
    S2 --> LC3
    S3 --> LC1
    S1 --> REG
    S2 --> REG
    S3 --> REG
    SM <--> UI
```

The main agent's loop is unchanged. It gains four new tools (registered by the `SubagentManager`). When it calls `spawn_subagent`, the manager constructs a child `Agent`, runs it (sync) or tracks it (async), and streams the child's events to the renderer as `agent-*` UIEvents. The shared `ToolRegistry` is reused by every agent but **filtered per tier** so a subagent only sees the tools its tier is allowed.

---

## 1. Model switching

### Current state

`createAgent()` in [`electron/main/index.ts`](electron/main/index.ts) builds **one** `LLMClient` from the whole `AppConfig`:

```ts
const llm = new LLMClient(config);   // llm.ts
```

`LLMClient`'s constructor calls `resolveLlmConfig(cfg)` in [`electron/main/providers.ts`](electron/main/providers.ts), which reads `cfg.llm.{provider,baseUrl,apiKey,model}` and returns a `ResolvedLlmConfig` (including `contextWindow`). The client then hard-codes `this.model` for every `chat()` / `complete()` call. So today there is exactly one model for the whole app.

### Design: named model profiles + a client pool

Add an optional `models` map to `AppConfig` (in [`electron/main/config.ts`](electron/main/config.ts)). Each entry is a **profile** with the same fields as the existing `llm` section:

```ts
// config.ts — new
export interface LlmProfile {
  provider?: string;      // ProviderId; inferred from baseUrl when absent
  baseUrl: string;
  apiKey?: string;
  model: string;
  contextWindow?: number;
}

// AppConfig — new optional section
models?: Record<string, LlmProfile>;   // named profiles for subagents
```

Example `config.json`:

```json
{
  "llm": { "provider": "lmstudio", "baseUrl": "http://localhost:1234/v1", "model": "qwen3.8-27b" },
  "models": {
    "fast":    { "provider": "lmstudio", "baseUrl": "http://localhost:1234/v1", "model": "qwen3-8b" },
    "planner": { "provider": "openai", "apiKey": "sk-...", "model": "gpt-4o" }
  }
}
```

The existing `llm` section remains the **default profile** (the main agent's model) — fully backward compatible.

Generalize the resolver. `resolveLlmConfig(cfg: AppConfig)` today reads `cfg.llm`; add a sibling that resolves any profile:

```ts
// providers.ts — new (mirrors resolveLlmConfig, but takes a profile)
export function resolveProfile(p: LlmProfile): ResolvedLlmConfig {
  const provider = p.provider ? p.provider as ProviderId : inferProvider(p.baseUrl);
  const preset = getProviderInfo(provider);
  return {
    provider,
    baseUrl: p.baseUrl || preset.defaultBaseUrl,
    apiKey: p.apiKey || (preset.apiKeyRequired ? '' : preset.dummyKey),
    model: p.model,
    contextWindow: p.contextWindow ?? lookupKnownModelContext(p.model) ?? DEFAULT_CONTEXT_WINDOW,
  };
}
```

(`LLMClient`'s constructor is refactored to accept a `ResolvedLlmConfig` instead of an `AppConfig`; the existing call site passes `resolveLlmConfig(config)` so behavior is unchanged.)

**`LLMClientPool`** (new file [`electron/main/llm-pool.ts`](electron/main/llm-pool.ts)) caches one `LLMClient` per resolved profile so repeated spawns don't re-create HTTP clients:

```ts
// llm-pool.ts — new
export class LLMClientPool {
  private clients = new Map<string, LLMClient>();
  constructor(
    private defaultProfile: LlmProfile,                 // = cfg.llm
    private models: Record<string, LlmProfile> = {},
  ) {}

  /**
   * Resolve a model reference to a cached LLMClient.
   *  - undefined            -> the default profile (main model)
   *  - a key in `models`    -> that named profile
   *  - any other string     -> a raw model name on the DEFAULT provider/baseUrl
   */
  get(ref?: string): LLMClient {
    const key = ref ?? '__default__';
    let hit = this.clients.get(key);
    if (hit) return hit;
    let profile: LlmProfile;
    if (!ref) profile = this.defaultProfile;
    else if (this.models[ref]) profile = this.models[ref];
    else profile = { ...this.defaultProfile, model: ref };   // raw model string
    hit = new LLMClient(resolveProfile(profile));
    this.clients.set(key, hit);
    return hit;
  }
}
```

The "raw model string" fallback is what makes `spawn_subagent(task, model: "qwen3-8b")` work without a named profile — it reuses the default provider/endpoint and only swaps the model. This is the cheap/fast-vs-big/planning split: grunt work on a small local model, planning on a larger one (local or cloud).

---

## 2. Agent lifecycle

### Tools

The `SubagentManager` (new file [`electron/main/subagents.ts`](electron/main/subagents.ts)) registers four tools into the shared `ToolRegistry`. They are only registered when `subagents.enabled` is true.

| Tool | Purpose |
|---|---|
| `spawn_subagent(task, model?, character?, wait?)` | Create and run a subagent. `wait` defaults to `true` (sync). |
| `subagent_status(id?)` | Snapshot of one subagent, or all live/recent subagents when `id` is omitted. |
| `kill_subagent(id)` | Abort a subagent (and its descendants). Permission-checked. |
| `send_message(to, text)` | Mailbox message to another agent (see §4). |

`spawn_subagent` input schema:

```jsonc
{
  "type": "object",
  "properties": {
    "task":      { "type": "string", "description": "A self-contained task brief. The subagent has NO access to the main conversation — everything it needs must be in this brief." },
    "model":     { "type": "string", "description": "Optional model: a named profile from config.models, or a raw model name on the default provider." },
    "character": { "type": "string", "description": "Optional character-card name from the characters/ directory (e.g. 'researcher')." },
    "wait":      { "type": "boolean", "description": "true (default) = block until done and return the report. false = return an id immediately; poll subagent_status." }
  },
  "required": ["task"],
  "additionalProperties": false
}
```

### Synchronous vs asynchronous — recommendation

**Recommendation: synchronous by default, asynchronous as an opt-in flag.**

- **Synchronous (`wait: true`, default).** `spawn_subagent`'s `execute()` constructs the child `Agent`, awaits its `runTask(taskBrief)`, and returns the child's final report as the `ToolResult.content`. This is the path of least resistance: it fits the existing tool loop exactly (tool call → `await executeWithTimeout(...)` → tool result appended → loop continues), needs **no** new IPC, no inbox, and no new UI event plumbing beyond streaming the child's progress. The main agent is "blocked" only in the same sense it is already blocked on a 30 s `terminal` command — and the user can still interrupt (see §8).
- **Asynchronous (`wait: false`).** `execute()` returns `{ id, status: 'running' }` immediately. The child runs in the background; the main agent can spawn several in one turn (they run in parallel), do other work, and check on them with `subagent_status`. Completed reports are delivered to the main agent's **inbox** and injected at its next loop boundary (reusing the `pendingGuidance` mechanism in [`agent.ts`](electron/main/agent.ts) — see below).

Tradeoffs:

| | Sync | Async |
|---|---|---|
| Complexity | Low — reuses the tool loop | Higher — inbox, polling, parallel bookkeeping |
| Parallelism | No (multiple spawns in one turn run sequentially) | Yes (spawn N, poll N) |
| Main-agent responsiveness | Blocked for the child's duration | Free to act / respond |
| Result delivery | Direct tool result | Inbox injection at a loop boundary |
| Interrupt safety | Must propagate abort to the child (§8) | Child already independent; tree kill handles it |

Because the current loop executes a turn's `tool_calls` **sequentially** (the `for (const call of res.toolCalls)` in `runTask`), sync spawns issued in one turn run one-after-another. That is acceptable for Phase 1 (it also bounds concurrency at 1). True parallelism arrives with async in Phase 2.

### How output flows back

- **Sync:** the child's **final assistant message** (its report) becomes the `ToolResult`. The child's system prompt instructs it to make that final message a concise, self-contained report (§6). The full child transcript is **not** copied into the main agent's context.
- **Async:** on completion the manager pushes `{ from: childId, text: report }` onto the main agent's inbox. At the main agent's next loop boundary — the same place `pendingGuidance` is injected in `runTask` — the inbox is drained and each message is appended as a `user`-role message: `[subagent <id> completed] <report>`. A new `agent-done` UIEvent also fires so the Agents panel updates.

Both paths keep the main agent's context small: it sees a report, not a transcript.

---

## 3. Agent hierarchies with permissions

### Tiers

- **Tier 1** = the main agent (the existing `Agent` in `index.ts`).
- **Tier 2** = subagents spawned by the main agent.
- **Tier 3** = sub-subagents spawned by a tier-2 agent, and so on.

Each agent record carries `tier`, `parentId` (null for the root), and `createdBy`. `tier = parent.tier + 1`.

### The permission rule (and the "multiple levels lower" nuance)

**An agent may spawn and may kill/manage any *strict descendant* — at any depth below it — but never an ancestor, and never a non-descendant (sibling or cousin).**

```ts
// subagents.ts
canManage(actor: AgentRecord, target: AgentRecord): boolean {
  let cur: AgentRecord | undefined = target;
  while (cur && cur.parentId) {
    if (cur.parentId === actor.id) return true;   // actor is an ancestor of target
    cur = this.agents.get(cur.parentId);
  }
  return false;
}
```

Walking up from `target` via `parentId`, if we reach `actor`, then `target` is in `actor`'s subtree. This single rule resolves the nuance the user raised:

- **Can a tier-1 kill a tier-3 (two levels lower)?** Yes — the tier-3 is a descendant of tier-1, so it is in the root's subtree. "Multiple levels lower" is fine **as long as it is a descendant**.
- **Can a tier-2 kill a tier-3 it created?** Yes (direct child). **A tier-4 under that tier-3?** Also yes (deeper descendant).
- **Can a tier-2 kill its tier-2 sibling, or the tier-1 parent?** No — neither is a descendant.
- **Can a tier-3 kill anything?** It can spawn (if `maxDepth` allows) and kill its own descendants, but it has no ancestors' peers to touch.

So the root can always kill the entire tree; every other agent is scoped to its own subtree. `kill_subagent` and `spawn_subagent` both enforce `canManage` (spawn is implicitly allowed because a child is always a descendant of its spawner).

### Capability matrix (inherited vs restricted)

Capabilities narrow as the tier deepens. Gated tools (terminal, mouse) are the key restriction: by default they are **filtered out for tier ≥ 2**, which is why "tier 2 can't use the approval gate" — it simply isn't offered the gated tools, so there is nothing to gate.

| Capability | Tier 1 (main) | Tier 2 | Tier 3 |
|---|---|---|---|
| Spawn next tier | yes | yes (if `maxDepth` ≥ 3) | no |
| Kill/manage descendants | yes | yes | no |
| Interactive approval gate | yes | only if `allowGatedTools` | no |
| `terminal` (gated) | yes | only if `allowGatedTools` | no |
| `mouse` (gated) | yes | only if `allowGatedTools` | no |
| `screenshot` (none) | yes | yes | yes |
| `time` (none) | yes | yes | yes |
| `memory__*` + other MCP tools (none) | yes | yes | yes |
| `send_message` (up/down) | yes | yes | yes |
| `spawn_subagent` visible | yes | yes (if it may spawn) | no |

`allowGatedTools` (default `false`) is the opt-in: when true, tier-2 agents get `terminal`/`mouse`, and those calls go through the **same** approval gate the main agent uses (`pendingApprovals` / `requestApproval` in [`index.ts`](electron/main/index.ts)), with the approval banner labeled by the requesting subagent's name. Tier 3 never gets gated tools regardless.

**Per-tier tool filtering.** The child `Agent` is given a thin wrapper around the shared registry that only lists allowed tools:

```ts
// subagents.ts
class TierRegistry {
  constructor(private base: ToolRegistry, private allowed: Set<string>) {}
  list(): Tool[] { return this.base.list().filter((t) => this.allowed.has(t.name)); }
  get(name: string): Tool | undefined {
    return this.allowed.has(name) ? this.base.get(name) : undefined;
  }
}
```

`allowed` is computed from the tier + `allowGatedTools` + which subagent tools the tier may see. Because it wraps the **shared** registry, MCP-client tools (`memory__*`, etc.) and native tools are all available — just filtered. Unknown-tool handling in `runTask` already returns a clean error, so a filtered-out tool a model hallucinates fails safely.

### Max depth

`subagents.maxDepth` (default **3**). An agent at `tier === maxDepth` cannot spawn (its `TierRegistry` omits `spawn_subagent`, and `spawn_subagent` also rejects with a clear error as a backstop). This bounds tree size and the recursion of the permission walk.

---

## 4. Inter-agent communication

### Options considered

- **Direct tool calls** (agent A calls a tool that runs code in agent B): rejected — couples agents, breaks the clean tool-loop model, and is hard to permission-check.
- **Shared blackboard** (a common key-value store all agents read/write): viable later, but adds consistency/ordering concerns and is more machinery than needed. (Note: the MCP **memory** server is already a shared store all agents can use — that is the de-facto blackboard if one is ever wanted.)
- **Message passing (mailbox):** recommended. It is the simplest mechanism that fits the existing loop, is trivially permission-checked, and reuses an injection point that already exists.

### Design: mailbox + inbox drained at loop boundaries

Each agent has an **inbox** (a FIFO of `AgentMessage`). A `send_message(to, text)` tool appends to the target's inbox. At each loop boundary — the exact spot in `runTask` where `pendingGuidance` is injected — the agent drains its inbox and appends each message as a `user`-role message:

```
[message from <senderId>] <text>
```

This is the same "inject at the next loop boundary before the next LLM call" pattern the in-flight guidance feature already uses (`addGuidance` / `pendingGuidance` in [`agent.ts`](electron/main/agent.ts)), so the integration is a few lines: the subagent path generalizes that injection to also drain an inbox.

```ts
// shared/types.ts — new
export interface AgentMessage { from: string; text: string; at: number; }
```

```jsonc
// send_message input schema
{
  "type": "object",
  "properties": {
    "to":   { "type": "string", "description": "Target agent id (or 'main')." },
    "text": { "type": "string", "description": "The message body." }
  },
  "required": ["to", "text"],
  "additionalProperties": false
}
```

### Who may message whom

Reuse the descendant/ancestor relationship:

- **Report up:** an agent may message any **ancestor** (walk up `parentId`). A tier-2 can message the tier-1 main agent mid-run; the message sits in the main agent's inbox and is injected at the main agent's next loop boundary. (If the main agent is blocked on a *sync* spawn, it is not at a loop boundary, so the message is delivered as soon as that spawn returns — which is the correct semantics: the main agent is busy.)
- **Direct down:** an agent may message any **descendant** (its subtree).
- **Sibling-to-sibling:** disallowed by default. Siblings coordinate through their parent, which keeps the tree meaningful and the permission check simple. (`send_message` to a non-ancestor/non-descendant returns a clear error.)

This answers the two questions directly: *yes*, a subagent can message the main agent mid-run (delivered at the main agent's next boundary); *no*, two tier-2 siblings do not talk directly by default.

---

## 5. Per-subagent character cards

### Where the cards live

A `characters/` directory (path configurable via `subagents.charactersDir`, default `characters/`), each file a standard `chara_card_v2` JSON — the same format as [`character-card.example.json`](character-card.example.json). The `character` argument to `spawn_subagent` is the **file name stem** (e.g. `researcher` → `characters/researcher.json`).

### Composition with the existing personality system

No changes to [`electron/main/personality.ts`](electron/main/personality.ts). The manager calls the existing `loadCharacterCard(path)` and `renderPersonalityBlock(card)` exactly as `initPersonality()` / `buildSystemPrompt()` do for the main agent — just with a different file per subagent. The main agent's system prompt is extended with a short list of the available character names (so the model knows what it can assign):

```
AVAILABLE SUBAGENT CHARACTERS: researcher, coder, reviewer
Pass one of these as the `character` argument to spawn_subagent to give the
subagent that persona. Omit it for a neutral worker.
```

### The subagent system prompt

A subagent's `buildSystemPrompt` (an `AgentDeps` hook, so it is per-instance) returns:

```
You are a subagent of a desktop assistant, spawned to complete ONE specific task.
You have a fresh context: you know only the task brief and your persona. You do NOT
have the main conversation history.

<renderPersonalityBlock(card) — omitted when no character is given>

RULES:
- Use your tools to complete the task.
- Your FINAL message is your report to the agent that spawned you. Make it
  self-contained, concise, and focused on the result — not a narration of steps.
- If you cannot complete the task, say so plainly and explain why in your final message.
```

The **task brief** is passed as the subagent's `userMessage` to `runTask` (mirroring how the main agent treats the user's message), so it lands in the subagent's history, not its system prompt.

### Example: a "researcher" card

`characters/researcher.json`:

```json
{
  "spec": "chara_card_v2",
  "spec_version": "2.0",
  "data": {
    "name": "Researcher",
    "description": "A focused research subagent. It gathers facts using its tools, verifies claims, and reports concise, sourced findings.",
    "personality": "Thorough, factual, concise. Cites sources. Distinguishes verified facts from assumptions.",
    "scenario": "Spawned by the main agent to research a question. It has read-only tools and long-term memory.",
    "system_prompt": "Prefer verifying with a tool over assuming. In your final report, list key findings as bullet points, note your confidence, and flag anything unverified."
  }
}
```

---

## 6. Context isolation

### Fresh context per subagent

A subagent's `Agent` instance has its **own** `history` (empty at start) and its **own** system prompt. It receives **only**:

1. its subagent system prompt (base subagent rules + optional persona), and
2. the task brief (as its first user message).

It does **not** receive the main agent's history, screenshots, or prior turns. This is automatic: a subagent is a separate `Agent` object with a separate `history` array — there is no sharing to prevent.

### Token economics

- The main agent's context can be large (many turns, image parts from `screenshot`, recalled memories). Copying it into a subagent would (a) waste tokens on a possibly cheaper/smaller model, and (b) risk overflowing that model's (often smaller) context window. Isolation keeps the subagent's context small and focused — which is precisely what lets a small "fast" model handle grunt work.
- Each subagent still gets the full context-management machinery for free: it is an `Agent`, so `manageContext` / `ContextManager` (evict-images → summarize → truncate → cascade in [`context-manager.ts`](electron/main/context-manager.ts)) applies to its own loop, using **its own model's** context window (resolved from the profile in §1).

### How results get condensed back

The condensation is the subagent's **final report** (its last assistant message). The subagent system prompt (§5) instructs it to make that message concise and self-contained. The main agent receives only that report — as a tool result (sync) or an inbox message (async) — never the transcript. Optionally the manager can log the full transcript to disk (e.g. under the user-data dir) for debugging, but it is never injected into the main agent's context.

The corollary is a responsibility on the **main agent**: because the subagent has no other context, the `task` brief must be self-contained. The `spawn_subagent` tool description states this explicitly, and the main agent's base prompt gains one line: *"When you spawn a subagent, write a complete, self-contained task brief — it cannot see this conversation."*

---

## 7. UI implications

No changes to the docking model. The Agents panel is one more registration, alongside the existing panels (`terminal`, `chat`, `context`, `thinking`, `memory`, `character`, `mcp`) in [`electron/renderer/renderer.js`](electron/renderer/renderer.js), using the `Panels.register(...)` API in [`electron/renderer/docking.js`](electron/renderer/docking.js):

```js
Panels.register({
  id: 'agents',
  title: 'Agents',
  icon: '🤖',
  defaultLocation: 'right',
  defaultSize: 320,
  content: (el) => { /* build the tree + stream views */ },
});
```

What the panel needs:

- **Agent tree:** the main agent at the root, subagents nested by `parentId`, indented by tier. Built from `agent-start` / `agent-status` / `agent-done` events.
- **Per-agent status row:** id, tier, task (truncated), model, character, status (`running` / `done` / `error` / `killed` / `max-steps`), current step count.
- **Per-agent stream:** clicking an agent shows its live transcript — its `agent-delta` text and `agent-tool` calls — in a scrollable view (the same rendering the chat pane uses for the main agent, but scoped to one `agentId`).
- **Kill buttons:** a ✕ per agent. The UI is the ultimate authority, so it may kill any agent (it calls the same `kill_subagent` path / a new `agent:kill` IPC); the tier permission model still governs agent-to-agent kills.

### New UIEvents

Add to the `UIEvent` union in [`electron/shared/types.ts`](electron/shared/types.ts). They are **namespaced per agent** so the main chat pane (which renders `delta` / `tool-start` / `task-done`) is untouched and the Agents panel can filter by `agentId`:

```ts
export interface AgentInfo {
  id: string; tier: number; parentId: string | null;
  task: string; model: string; character?: string;
  status: 'running' | 'done' | 'error' | 'killed' | 'max-steps';
  steps: number;
}

// UIEvent — new members
| { type: 'agent-start';  agent: AgentInfo }
| { type: 'agent-status'; agent: AgentInfo }
| { type: 'agent-delta';  agentId: string; text: string }
| { type: 'agent-tool';   agentId: string; call: ToolCall; result?: ToolResult }
| { type: 'agent-done';   agentId: string; reason: string; result?: string }
| { type: 'agent-message'; from: string; to: string; text: string }
```

The `SubagentManager` provides each child `Agent` a **namespaced `emit`** (an `AgentDeps` hook) that re-maps the child's plain events to these: `delta` → `agent-delta`, `tool-start`/`tool-end` → `agent-tool`, `task-done` → `agent-done`, and suppresses the child's `task-start` (replaced by the manager's `agent-start`). The main agent's events are unchanged.

---

## 8. Safety

### Approval gates for subagent tool use

Per-tier defaults (§3): tier 1 keeps the full interactive approval gate; tier ≥ 2 has gated tools (terminal/mouse) **filtered out by default**, so it never reaches the gate. If `subagents.allowGatedTools` is true, tier-2 gated calls route through the **same** `pendingApprovals` / `requestApproval` mechanism in [`index.ts`](electron/main/index.ts) (the one the MCP host already reuses in [`mcp-host.ts`](electron/main/mcp-host.ts)), with the banner labeled by the subagent's name. Approval timeout still defaults to deny.

### Emergency stop kills the whole tree

Today `EmergencyStop.stop()` in [`emergency.ts`](electron/main/emergency.ts) calls the `interrupt` hook, which is `agent.interrupt()` — aborting only the main agent's `AbortController`. With subagents, the hook becomes **`subagentManager.interruptAll()`**, which:

1. sets the main `StopFlag` and aborts the main controller (as now),
2. iterates every live subagent, sets its per-agent `StopFlag`, and aborts its controller,
3. resolves **all** pending approvals as deny (existing `denyPendingApprovals`),
4. cancels in-flight display commands (existing `cancelDisplay`).

Because each subagent is an `Agent` that checks its `StopFlag` and abort signal at every loop boundary and before every tool call, the whole tree winds down. This also covers the sync-spawn case: if the user hits stop while the main agent is blocked inside a `spawn_subagent` call, `interruptAll()` aborts the child directly (and the main's `executeWithTimeout` rejects on its own abort signal), so no orphaned subagent survives.

### Concurrency and budget limits

New `subagents` config section (in [`config.ts`](electron/main/config.ts)):

```ts
subagents?: {
  enabled: boolean;          // default false (opt-in feature)
  maxDepth: number;          // default 3 — deepest allowed tier
  maxConcurrent: number;     // default 3 — max live subagents at once
  maxSteps: number;          // default 15 — per-subagent step cap (vs 25 for main)
  maxTotalSteps: number;     // default 200 — global step budget across ALL subagents
  defaultModel?: string;     // profile/model used when spawn omits `model`
  charactersDir?: string;    // default 'characters'
  allowGatedTools?: boolean; // default false — tier>=2 may use terminal/mouse
};
```

- **`maxConcurrent`:** `spawn_subagent` refuses (returns a clear error result) when the number of live subagents is at the cap. Async spawns are the main beneficiary; sync spawns are naturally bounded by the sequential loop.
- **`maxTotalSteps`:** a global budget. Every subagent step (each LLM call in a child loop) decrements it. When exhausted, new spawns are denied and running subagents are told to wrap up (their next loop boundary injects a "budget exhausted — produce your final report now" note) or are killed if they exceed their own `maxSteps`. This is the guard against runaway token/cost from a fan-out of subagents.
- **Per-subagent `maxSteps`:** each child `Agent` is constructed with a shallow-cloned `AppConfig` whose `agent.maxSteps` is `subagents.maxSteps`, so `runTask`'s existing `for (let step = 0; step < config.agent.maxSteps; step++)` cap applies per subagent with no loop changes.

---

## 9. Phased implementation roadmap

Effort ratings are **relative complexity** (Low / Medium / High), not durations.

### Phase 1 — Single-level, synchronous subagents + model switching

The core value: delegate one task to a subagent on a different model, get its report back.

- `LlmProfile` + `resolveProfile` in [`providers.ts`](electron/main/providers.ts); `LLMClient` constructor takes `ResolvedLlmConfig`; new [`llm-pool.ts`](electron/main/llm-pool.ts) `LLMClientPool`.
- New [`subagents.ts`](electron/main/subagents.ts): `SubagentManager` with `AgentRecord`, sync `spawn_subagent`, `subagent_status`, `kill_subagent`; per-subagent `Agent` (own `LLMClient`, `StopFlag`, filtered `TierRegistry`, subagent system prompt, cloned config with smaller `maxSteps`); namespaced `emit`.
- Context isolation + final-report condensation (system prompt rules).
- Safety: `maxConcurrent`, per-subagent `maxSteps`, `maxTotalSteps`; `interruptAll()` wired into the `EmergencyStop` hook in [`index.ts`](electron/main/index.ts).
- New `agent-*` UIEvents in [`shared/types.ts`](electron/shared/types.ts) (streaming only — no panel yet).

**Effort: Medium.** Key files: `config.ts`, `providers.ts`, `llm.ts`, `llm-pool.ts` (new), `subagents.ts` (new), `index.ts`, `shared/types.ts`, `emergency.ts` (hook only).

### Phase 2 — Async subagents + messaging

Parallelism and inter-agent talk.

- `wait: false` on `spawn_subagent`; background tracking; result delivery to the main agent's **inbox**, drained at the loop boundary (generalize the `pendingGuidance` injection in [`agent.ts`](electron/main/agent.ts)).
- `send_message` tool + per-agent inboxes; ancestor/descendant messaging rule.
- `agent-message` UIEvent.

**Effort: Medium.** Key files: `subagents.ts`, `agent.ts` (inbox drain at the guidance injection point), `shared/types.ts`.

### Phase 3 — Hierarchies + permissions

Nesting and the tier model.

- Tiers, `parentId`/`createdBy`, `canManage` descendant rule; `maxDepth`; tier-3 (and deeper) agents.
- Per-tier `TierRegistry` policy + `allowGatedTools` opt-in (tier-2 gated tools through the labeled approval gate).
- `kill_subagent` permission enforcement; tree kill already in place from Phase 1.

**Effort: Medium–High.** Key files: `subagents.ts` (tier policy, `canManage`), `index.ts` (approval labeling), `config.ts`.

### Phase 4 — Character cards + Agents panel

Personas and the UI.

- `characters/` directory + `subagents.charactersDir`; load via existing `loadCharacterCard` / `renderPersonalityBlock`; list available characters in the main agent's prompt.
- Agents panel: `Panels.register({ id: 'agents', ... })` in [`renderer.js`](electron/renderer/renderer.js); tree, per-agent status, per-agent stream, kill buttons; consume the `agent-*` events.

**Effort: Medium.** Key files: `personality.ts` (reuse only), `subagents.ts` (character resolution), `renderer.js`, `characters/` (new dir), `shared/types.ts` (AgentInfo).

---

## Open questions

1. **Async result batching.** When several async subagents finish between two main-agent loop boundaries, should their reports be injected as separate messages or coalesced into one? (Leaning: separate, to preserve attribution.)
2. **Subagent memory recall.** Subagents get the `memory__*` tools but the design does not auto-recall into their system prompt (to keep context minimal). Should a subagent's `buildSystemPrompt` do a query-relevant recall from the task brief, like the main agent does?
3. **Transcript persistence.** Should full subagent transcripts be written to disk (for debugging / a "view full log" affordance in the panel), and if so where (user-data dir) and for how long?
4. **Sibling messaging.** Is there a real use case for tier-2 siblings to talk directly that would justify allowing it (with the parent as a relay being the default)?
5. **Model fallback.** If a subagent's model/endpoint is down, should the spawn fail fast, or fall back to the default model with a note in the report?
6. **`maxTotalSteps` accounting.** Should the budget count only LLM steps, or also weight tool-heavy steps (e.g. a screenshot) more heavily?
