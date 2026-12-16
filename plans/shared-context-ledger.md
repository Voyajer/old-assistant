# Shared Context Ledger — Implementation Plan

Goal: prevent a multi-chat / multi-agent workload from blowing past the llama-server's context pool. Every chat reports its real token usage back into a shared ledger; before any request goes out, the app checks the pool budget and condenses (or queues) rather than letting the server reject with a context-overflow 400.

> STATUS OF PART 1 PROBE: this session has no shell/terminal tool, so the live
> `curl` probes against `http://localhost:8888` could not be run. Everything
> below about the llama.cpp server API is from documented/known shapes plus
> web verification of the error format. Re-run the probes below (Section 1.1)
> before implementing Step 5 (overflow detection) to confirm field names.

---

## 0. Config mismatch found (reported per instructions)

[`config.json`](config.json:2) still points at **LM Studio**, not llama.cpp:

```json
"llm": {
  "baseUrl": "http://localhost:1234/v1",
  "apiKey": "lm-studio",
  "model": "qwen3.8-27b",
  "provider": "lmstudio"
}
```

- [`providers.ts`](electron/main/providers.ts:94) `resolveLlmConfig()` uses the explicit `provider` field when present, so the app resolves **LM Studio @ :1234** right now — a llama-server on :8888 is ignored.
- The codebase already has everything needed for the user's setup:
  - provider preset `unsloth` → `http://localhost:8888/v1` ([`providers.ts`](electron/main/providers.ts:40))
  - provider preset `llamacpp` → `http://localhost:8080/v1` ([`providers.ts`](electron/main/providers.ts:35))
  - `inferProvider()` maps :8888 → `unsloth`, :8080 → `llamacpp` ([`providers.ts`](electron/main/providers.ts:55))
  - the startup context probe already targets `unsloth`/`llamacpp`/`vllm` at `${base}/models` ([`providers.ts`](electron/main/providers.ts:209))
- **Required one-line config fix (user action or first implementation step):**
  `provider: "unsloth"`, `baseUrl: "http://localhost:8888/v1"`, `apiKey: ""` (dummy key auto-filled), `model` = the server's model alias from `/v1/models`.
- Note: `model: "qwen3.8-27b"` is not in [`KNOWN_MODEL_CONTEXTS`](electron/main/providers.ts:124); on the llama-server the probe should discover `n_ctx` from `/v1/models` or `/props` (see Section 1).

---

## 1. PART 1 — llama.cpp server API findings

### 1.1 Probes to run (blocked this session — no shell tool)

```sh
curl -s http://localhost:8888/health          # {"status":"ok"} — cheap liveness
curl -s http://localhost:8888/props           # global props: n_ctx, model_path, build info, stop flags
curl -s http://localhost:8888/slots           # per-slot: id, n_ctx, size, is_processing, n_prompt, [slots.data]
curl -s 'http://localhost:8888/slots?use_t=1' # same + use_t hint (slot selection metadata)
curl -s http://localhost:8888/v1/models       # OpenAI-compatible list: data[].id, owned_by
```

### 1.2 Documented endpoint shapes (verify against live server)

**`GET /health`** → `{"status": "ok"}`. No auth needed. Good for endpoint-registry health checks (multi-endpoint section).

**`GET /props`** (native; GET is enabled by default, POST /props requires `--props`):
- `build_info`, `model_path`, `model_alias` (or `model_aliases[]` — versions differ),
- `n_ctx` (total context slots × per-slot ctx, or server-wide ctx depending on version),
- `generation_settings` (defaults: n_ctx, n_predict, temp…),
- `modalities`, `vision`, etc.
- **Use:** authoritative `n_ctx` for the context window — better than the known-models table.

**`GET /slots`** (array of slot objects; `?use_t=1` adds slot-selection metadata):
- `id` — slot index
- `n_ctx` — that slot's context capacity
- `size` — tokens currently in the slot (prompt cache size)
- `is_processing` — **busy flag** — true while the slot is generating
- `n_prompt` — prompt tokens processed
- `cache_prompt` (bool), and in newer builds `slots.data` — **the KV-cache contents of the slot** (the actual cached prompt tokens), which lets the server do prompt-cache reuse across requests.
- **Use:** (a) busy-state scheduling — don't schedule a request on a busy slot; (b) `size` is a live "how full is the pool" signal that complements the ledger; (c) `n_ctx × parallel` tells you the real pool.

**`GET /v1/models`** → `{"object":"list","data":[{"id":<model alias or path>,"object":"model","created":…,"owned_by":"llamacpp"}]}`.
- The app's [`extractContextWindow()`](electron/main/providers.ts:227) already reads `context_length` from this shape with a loaded-model fallback — llama-server may or may not include `context_length` per version; if absent, fall back to `/props.n_ctx` (new probe case needed, Section 1.4).

### 1.3 Usage reporting in `/v1/chat/completions`

- The OpenAI SDK is `openai@^4.52.0` ([`package.json`](package.json:29)) — it fully supports `stream_options: { include_usage: true }`; llama-server honors it and emits a final usage-only chunk (`choices: []`, `usage: {prompt_tokens, completion_tokens, total_tokens}`).
- **Critical bug-in-waiting:** [`llm.ts`](electron/main/llm.ts:183) currently does `const delta = chunk.choices?.[0]?.delta; if (!delta) continue;` — the usage chunk would be skipped. The usage-capture code must read `chunk.usage` **before** the delta guard.
- Non-streaming responses include `usage` by default.

### 1.4 Overflow error shape (verified via web)

llama-server rejects an oversized prompt with **HTTP 400** and a body message like:

```
request (4390 tokens) exceeds the available context size (4096 tokens), try increasing --ctx-size
```

- OpenAI SDK surfaces this as `APIError` with `status === 400` and `error.message` containing `exceeds the available context size` (older builds also match `context length exceeded` / `maximum context length`).
- Detection regex for the retry logic: `/exceeds the available context size|context length exceeded|maximum context length/i` — the same idea as the existing probe classifier in [`providers.ts`](electron/main/providers.ts:338) (`/context|length|token|maximum/i`), but tighter to avoid misclassifying auth/model errors.

### 1.5 Tool-call benefits mapped to app features

| Server capability | App feature it improves | Where it hooks in |
|---|---|---|
| `/props.n_ctx`, `/v1/models` context_length | Authoritative context window (replaces table guesses like 32768 for `qwen3.8-27b`) | new `llamacpp`/`unsloth` case in [`probeUrlFor()`](electron/main/providers.ts:201) that also tries `${root}/props` when `/v1/models` lacks `context_length` |
| `/slots.is_processing`, `/slots.size`, slot `n_ctx` | Pool accounting cross-check + busy-aware scheduling (don't queue onto a busy slot; know when a slot frees) | new `ServerProbe` helper used by the ledger's budget check and (later) the multi-endpoint scheduler |
| `/slots[].slots.data` KV cache | Future prompt-cache affinity: route a chat's requests to the slot that already holds its prefix | multi-endpoint registry section |
| `/health` | Endpoint registry health + "server down" UX | multi-endpoint section |
| 400 overflow error | Condense-and-retry-once (feature 5) | [`agent.ts`](electron/main/agent.ts:663) `llm.chat()` call site |
| `usage` in completion responses | The ledger itself (feature 1) | [`llm.ts`](electron/main/llm.ts:161) streaming loop |

### 1.6 Multi-endpoint registry sketch (future, not built here)

Today baseUrl+model resolve globally: [`resolveLlmConfig(cfg)`](electron/main/providers.ts:94) → [`LLMClient.applyConfig()`](electron/main/llm.ts:77), re-resolved before every request from `loadConfig()`. Subagents can override **model/sampling** via [`LLMOverrides`](electron/main/llm.ts:27) but **not** the endpoint ("a subagent uses the same provider as the main agent").

Sketch for cross-machine parallel generation:
1. Config gains `endpoints: EndpointRecord[]` — `{ id, displayName, baseUrl, apiKey, models: string[], healthUrl?, slotsUrl?, poolTokens, lastSeen }`.
2. [`LLMOverrides`](electron/main/llm.ts:27) gains `baseUrl?`/`apiKey?` (endpoint pinning); `AgentDefinition` gains `endpointId?`; the agent-pool spawn UI picks the endpoint per agent.
3. `LLMClient` resolves `baseUrl` from the pinned endpoint when set, else the global config — a minimal, additive change to [`applyConfig()`](electron/main/llm.ts:77).
4. A future scheduler consults `/slots` (busy state) + `/health` per endpoint to pick where a subagent runs; the ledger (below) keys entries by `chatId` and stores `endpointId` so pool budgets are per-endpoint.
5. Keep it out of this phase — the ledger's data structures should just carry an optional `endpointId` field so the migration is free.

---

## 2. Current architecture (what the plan must fit)

- **Chats:** one JSON file per chat ([`chat-store.ts`](electron/main/chat-store.ts:106), atomic writes). One [`ChatRuntime`](electron/main/chat-runtime.ts:126) per chat owns the Agent + save chain; runtimes survive tab close, die on [`purge()`](electron/main/chat-runtime.ts:471) (delete path in [`index.ts`](electron/main/index.ts:1853)) or `disposeAll()` (quit). Rotation re-keys runtimes in place ([`rotateChat()`](electron/main/index.ts:1355), [`rekey()`](electron/main/chat-runtime.ts:421)).
- **Agent loop:** [`runLoop()`](electron/main/agent.ts:578) builds `[systemPrompt, ...history]` fresh each turn, calls [`llm.chat()`](electron/main/llm.ts:136) (streaming, OpenAI SDK, no timeout/maxRetries set) up to [`maxSteps()`](electron/main/agent.ts:256) times. Before each call it runs [`manageContext()`](electron/main/agent.ts:869).
- **Context management today:** per-chat, threshold-based. [`ContextManager.manage()`](electron/main/context-manager.ts:55) cascade = evict-images → summarize → truncate; summarize keeps system prompt + last `summarizeKeepRecent` and backs the boundary off tool messages so tool calls are never split; truncation drops whole tool-call groups. Token estimates via [`estimateTokens()`](electron/main/tokens.ts:48) (~4 chars/token heuristic). `complete()` in [`llm.ts`](electron/main/llm.ts:234) does the summarize LLM call.
- **Config:** [`AppConfig`](electron/main/config.ts:6) with `DEFAULTS` deep-merged on load ([`config.ts`](electron/main/config.ts:245)); settings UI writes back via [`settings.js`](electron/renderer/settings.js:263) (context section) — new fields need entries in `AppConfig`, `DEFAULTS`, and the settings form.
- **Concurrency:** every chat is an independent Agent with its own `AbortController`; subagents are separate `Agent`+`LLMClient` instances ([`multi-agent.ts`](electron/main/multi-agent.ts:414)) running concurrently with their parents. Node is single-threaded, so plain JS mutation between `await`s is atomic enough — but the ledger's check-then-reserve must be a single synchronous step to avoid two agents both passing the budget check.
- **Tests:** none. No test script, no test devDependency, build is raw `tsc` ([`package.json`](package.json:7)). Lightest fitting approach: **`node:test`** (built into Node, zero deps) run against the compiled `dist/main/*.js` with a plain `npm test` script; the LLM boundary is mocked by injecting a fake `deps.llm` object into `Agent` (the agent already takes `llm` via `deps`, so no module mocking needed) and a fake `fetch` for the native-server probes.

---

## 3. Design

### 3.1 Data structures

```ts
// electron/main/context-ledger.ts (new file)

/** One chat's latest reported usage, from the server's usage chunk. */
export interface LedgerEntry {
  chatId: string;
  /** Prompt+completion tokens of that chat's most recent completed request. */
  totalTokens: number;
  /** Prompt tokens of the most recent request (for the per-request check). */
  promptTokens: number;
  /** When the entry was last written (staleness pruning). */
  updatedAt: number;
  /** Future: which endpoint this usage belongs to (multi-endpoint registry). */
  endpointId?: string;
}

/** A request that has been budget-checked but not yet completed. */
export interface InFlightReservation {
  chatId: string;
  /** Estimated input tokens of the request about to be sent. */
  estimatedInput: number;
  /** Reserved output tokens for this request (config: reservedOutputTokens). */
  reservedOutput: number;
  startedAt: number;
}

export interface LedgerBudget {
  poolSize: number;        // config: context.poolTokens (default 262144)
  condenseThreshold: number; // config: context.condenseThreshold (default 220000)
  reservedOutput: number;  // config: context.reservedOutputTokens (default 4096)
  /** Sum of all ledger entries (excluding the requesting chat's own entry). */
  otherChatsTokens: number;
  /** Sum of in-flight reservations excluding the requesting chat's. */
  inFlightTokens: number;
  projected: number;       // otherChats + inFlight + own estimated input + own reserved output
}
```

`ContextLedger` class, module-level singleton (like `chatRuntimes` in index.ts):

- `report(chatId, usage)` — called from `LLMClient.chat()` when the usage chunk arrives; also `report()` from `complete()` with `res.usage`.
- `reserve(chatId, estimatedInput): { ok: boolean; budget: LedgerBudget }` — **synchronous** single-step check+reserve (Node single-thread ⇒ atomic); returns the projection so the caller can decide.
- `release(chatId)` — called when the request finishes (success, error, or abort).
- `free(chatId)` — drop the chat's entry entirely (delete/rotate/purge hooks).
- `entries()` / `snapshot()` — for the context panel / future UI.
- No persistence: the ledger is process-lifetime state. On startup it is empty; entries populate as requests complete, and `estimateTokens` fills the gap for chats that haven't made a request yet (their current history estimate counts in the projection via the requesting agent's own `used` value — see 3.2).

### 3.2 Pre-request budget check (in `Agent.runLoop`, per step)

Insert between [`manageContext()`](electron/main/agent.ts:655) and the `llm.chat()` call ([`agent.ts`](electron/main/agent.ts:663)):

1. `ownInput = estimateTokens(messages)` (already computed by manageContext — pass it along).
2. `budget = ledger.reserve(chatId, ownInput)` — adds an `InFlightReservation` with `reservedOutput` from config.
3. If `budget.projected > condenseThreshold`:
   - First: condense THIS chat via the existing cascade (feature 4 reuses it) — often the cheapest fix; recompute projection.
   - If still over: find the largest **idle** chat (`ledger.entries()` max `totalTokens`, chat not in `chatRuntimes.busy`, and its history is loaded in a runtime so it can be condensed in place) → condense it → recompute.
   - If still over and nothing idle: **queue** — release the reservation, wait (poll with backoff, honoring the abort signal) until `projected ≤ condenseThreshold`, then re-reserve. Emit a `context-action` notice ("pool full — waiting for an idle chat to condense").
4. `finally { ledger.release(chatId) }` around the `llm.chat()` call.

Condensing another chat from this agent: the request goes through `chatRuntimes.get(otherChatId)` — if that runtime exists and is idle, run its agent's condense path (a new `Agent.condenseOnce()` method that reuses [`manageContext()`](electron/main/agent.ts:869) with a forced target); if no runtime exists (chat never opened), fall back to marking its ledger entry `stale` (set `totalTokens = estimate from disk` via `chatStore.loadChat`) — a cheap approximation; full condense of a never-loaded chat is deferred (open question #2).

### 3.3 Condensing (feature 4)

Reuse [`ContextManager`](electron/main/context-manager.ts:48) unchanged where possible:
- The cascade already: keeps the system prompt ([`summarize()`](electron/main/context-manager.ts:149) slices from index 1), keeps the last `summarizeKeepRecent` verbatim, backs the boundary off tool messages so **tool calls are never split** ([`summarize()` boundary walk](electron/main/context-manager.ts:163), [`truncate()` group drop](electron/main/context-manager.ts:237)).
- Add: **leave room for the summary request itself** — the summarize LLM call in [`agent.ts`](electron/main/agent.ts:888) sends `SUMMARIZE_PROMPT + transcript`; cap the transcript at `(condenseThreshold - reservedOutput - promptOverhead)` tokens so the condense request itself can't overflow (truncate the transcript with a "[…older history omitted]" marker).
- After a successful condense, `ledger.report()` with the post-condense estimate (or the next request's usage chunk updates it).

### 3.4 Usage capture (feature 1)

[`llm.ts`](electron/main/llm.ts:161): add `stream_options: { include_usage: true }` to the `chat()` request body, and in the stream loop read `chunk.usage` **before** the `choices?.[0]?.delta` guard:

```ts
for await (const chunk of stream) {
  if (chunk.usage) onUsage?.(chunk.usage);   // usage-only final chunk
  const delta = chunk.choices?.[0]?.delta;
  if (!delta) continue;
  ...
}
```

`chat()` gains an optional `onUsage?: (u: {prompt_tokens, completion_tokens, total_tokens}) => void` param (last, optional — call sites unchanged). `LLMResponse` optionally carries `usage`. `complete()` reads `res.usage` the same way. The Agent wires `onUsage → ledger.report(chatId, …)` and passes its chatId through `deps` (already available via [`chatIdNow()`](electron/main/agent.ts:966)).

Safety: `stream_options` is ignored by providers that don't support it (OpenAI, vLLM, llama-server all support it; worst case a provider 400s — guard: only send it when provider is not an unknown exotic one, or wrap in try/catch and retry without it; llama.cpp + OpenAI SDK both fine).

### 3.5 Overflow retry-once (feature 5)

In [`runLoop()`](electron/main/agent.ts:663) around `llm.chat()`:

```ts
try {
  res = await llm.chat(...);
} catch (e) {
  if (isContextOverflow(e) && !alreadyRetried) {
    // force-condense this chat (cascade with a hard target), release+re-reserve, retry once
    emit context-action 'condensed after overflow'
    res = await llm.chat(...); // second failure surfaces
  } else throw e;
}
```

`isContextOverflow(e)`: `e instanceof APIError && e.status === 400 && /exceeds the available context size|context length exceeded|maximum context length/i.test(e.message)` — exported from a small helper (testable). Note llama-server's message names the real `n_ctx`, so the retry can also correct the cached `contextWindow` for next time.

### 3.6 Freeing entries (feature 6)

- Delete: [`index.ts`](electron/main/index.ts:1853) `chat:delete` handler — add `contextLedger.free(chatId)` next to `chatRuntimes.purge(chatId)` / `purgeChatContext(chatId)`.
- Rotate: [`rotateChat()`](electron/main/index.ts:1355) — `contextLedger.free(oldId)` after `rekey` (the old chat's history is gone; the new chat starts empty).
- Purge path in [`chat-runtime.ts`](electron/main/chat-runtime.ts:471) `purge()` — keep the ledger store-free (index.ts hooks it, same pattern as `purgeChatContext`), OR pass a `onPurge` callback through `ChatRuntimeDeps`. Prefer the index.ts hook (matches the existing purge-then-purgeChatContext-then-deleteChat order).
- Quit: `disposeAll()` — nothing to free (process ends).

### 3.7 Concurrency safety

- Node is single-threaded; `reserve()` is a synchronous check+insert (no `await` inside) → two agents can never both pass an over-budget check.
- `release()` in a `finally` guarantees no leaked reservations on abort/error.
- Reservations carry `startedAt`; a safety sweep (on each `reserve()`) drops reservations older than a configurable cap (e.g. 10 min) in case a hung stream never settles — defensive only.

---

## 4. File-level touchpoints

| File | Change |
|---|---|
| `electron/main/context-ledger.ts` | **NEW** — `ContextLedger`, `LedgerEntry`, `InFlightReservation`, `LedgerBudget`; singleton export |
| `electron/main/config.ts` | `context.poolTokens?` (default 262144), `context.condenseThreshold?` (default 220000), `context.reservedOutputTokens?` (default 4096) in `AppConfig` + `DEFAULTS` |
| `electron/main/llm.ts` | `stream_options: {include_usage:true}` in `chat()`; usage-chunk capture before delta guard; optional `onUsage` param; `complete()` returns usage; `LLMResponse.usage?` |
| `electron/main/agent.ts` | budget check + condense/queue logic in `runLoop` (between manageContext and llm.chat); `isContextOverflow` retry-once wrapper; `condenseOnce()` method; wire `onUsage → ledger.report`; release in `finally` |
| `electron/main/context-manager.ts` | transcript cap for the summarize call (leave room for the summary request); small: expose a `target` override so the agent can force-condense |
| `electron/main/index.ts` | ledger singleton; `free()` hooks in `chat:delete` ([`index.ts`](electron/main/index.ts:1853)) and `rotateChat()` ([`index.ts`](electron/main/index.ts:1355)); pass ledger into agent deps |
| `electron/main/providers.ts` | (optional, small) `llamacpp`/`unsloth` probe fallback to native `/props` for `n_ctx` when `/v1/models` has no `context_length`; config fix for the user's baseUrl/provider |
| `electron/renderer/settings.js` + `settings.html` | new fields in the context section: pool tokens, condense threshold, reserved output tokens |
| `electron/shared/types.ts` | `AgentDeps` addition: `ledger` handle (or the report/release callbacks); `UIEvent` `context-action` message tweaks |
| `tests/` (new) | `node:test` specs: ledger math, overflow classifier, condense-with-tool-groups, usage capture with a mocked stream |
| `package.json` | `"test": "node --test dist-tests/"` or `tsc -p tsconfig.test.json && node --test` — lightest: compile a `tests/` dir with the same tsc and run `node --test` |

No changes to: `chat-store.ts`, `chat-runtime.ts` (purge hook lives in index.ts), `multi-agent.ts` (subagents get the ledger through the shared agent deps automatically — they report their own chatId), renderer chat view.

---

## 5. Implementation sequencing

1. **Config fix + probe check** — update `config.json` (provider unsloth, baseUrl :8888/v1), run the Section 1.1 probes, confirm `/props.n_ctx` and the usage-chunk shape with one live streaming request (`curl -N` with `stream_options`).
2. **Config fields** — `AppConfig` + `DEFAULTS` + settings UI for poolTokens/condenseThreshold/reservedOutputTokens.
3. **ContextLedger module** — data structures, reserve/release/report/free, staleness sweep. Unit-test with `node:test` (no mocks needed — pure logic).
4. **Usage capture in llm.ts** — `stream_options` + usage chunk + `onUsage`; `complete()` usage. Test with a mocked chunk stream (fake async iterable).
5. **Agent wiring** — report/release around `llm.chat()`; budget check + queue path; condenseOnce; overflow retry-once with `isContextOverflow`. Tests: fake `deps.llm` that throws a 400 overflow once, fake ledger, assert condense-then-retry.
6. **Condense transcript cap** — context-manager summarize-call sizing + forced-target support. Tests: tool-call groups never split (existing invariant) + transcript cap.
7. **Free hooks** — index.ts delete + rotate paths.
8. **Settings UI + context-action notices** — renderer polish; verify pool-full queue notice end-to-end.
9. **(Optional, separate)** providers.ts `/props` probe fallback; multi-endpoint registry sketch left as future work (ledger already carries `endpointId?`).

---

## 6. Risks / open questions for the user

1. **Live probe unverified** — no shell tool this session. Field names (`/props.n_ctx`, `/slots[].size`, usage chunk presence) must be confirmed on the actual unsloth build before Step 1 completes. If `/v1/chat/completions` streams don't emit a usage chunk, fall back to `estimateTokens`-only accounting (ledger still works, just approximate).
2. **Condensing a chat with no live runtime** — the plan marks its ledger entry stale and uses a disk-history estimate. Full in-place condense of never-opened chats is deferred. OK?
3. **Queue vs. fail-fast** — when the pool is full and no chat is idle, the plan queues the request (with a notice). Alternative: fail the turn with "pool full" so the user decides. Current spec says queue — confirm.
4. **`stream_options` on non-supporting providers** — llama-server + OpenAI both support it; a strict provider could 400. Plan: send it always for local providers, skip for `custom` unless the user opts in. Confirm preference.
5. **Pool size semantics** — 262144 is assumed to be the SERVER's total context pool (n_ctx × parallel slots), not one slot. If the unsloth server runs `--parallel 1` with `-c 262144`, the ledger threshold math still works (one slot at a time), but "parallel generation across machines" (multi-endpoint) is the real scaling path. Confirm the server's `--parallel`/`-c` flags via `/props`.
6. **Test infra** — zero test deps today; proposal is built-in `node:test` + compiled output. If you'd rather have vitest/jest, say so (heavier, but nicer mocking). Node 20+ (`@types/node ^20`) supports `node --test` natively.
7. **Subagent usage attribution** — subagents run in their own spawned chats and report under those chatIds; the parent chat's entry won't include subagent usage. That's correct for per-chat budgets, but the POOL still sees both (they're separate ledger entries). Confirm this is the intended accounting.

---

## 7. Mermaid: request flow with the ledger

```mermaid
flowchart TD
    A[runLoop step] --> B[manageContext cascade]
    B --> C[ledger.reserve chatId estimatedInput]
    C --> D{projected > condenseThreshold ?}
    D -->|no| E[llm.chat with stream_options include_usage]
    D -->|yes| F[condense this chat]
    F --> G{still over ?}
    G -->|no| E
    G -->|yes| H[largest idle chat condense]
    H --> I{still over ?}
    I -->|no| E
    I -->|yes and idle exists| J[condense idle chat] --> C
    I -->|yes no idle| K[release + queue with notice]
    K --> C
    E --> L{400 overflow ?}
    L -->|yes first time| M[force condense + retry once]
    M --> E
    L -->|no| N[onUsage -> ledger.report]
    N --> O[finally ledger.release]
```
