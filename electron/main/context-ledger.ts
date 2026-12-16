// Shared context-budget ledger (plans/shared-context-ledger.md).
//
// Prevents a multi-chat / multi-agent workload from blowing past the
// llama-server's context pool: every chat reports its real token usage back
// into this shared ledger, and before any request goes out the app projects
// the pool budget (other chats' totals + in-flight reservations + this chat's
// input estimate + reserved output). Over the threshold the agent condenses
// (or queues) instead of letting the server reject with a context-overflow 400.
//
// Concurrency: Node is single-threaded, so `reserve()` is a SYNCHRONOUS
// check+insert (no `await` inside) — two agents can never both pass an
// over-budget check. `release()` runs in a `finally` block so no reservation
// leaks on abort/error. No persistence: the ledger is process-lifetime state.

/** One chat's latest reported usage, from the server's usage chunk. */
export interface LedgerEntry {
  chatId: string;
  /** Prompt+completion tokens of that chat's most recent completed request. */
  totalTokens: number;
  /** Prompt tokens of the most recent request (for the per-request check). */
  promptTokens: number;
  /** When the entry was last written (staleness pruning). */
  updatedAt: number;
  /**
   * Future: which endpoint this usage belongs to (multi-endpoint registry —
   * see plan §1.6). Carried now so the migration is free; always undefined
   * today (one global endpoint).
   */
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
  poolSize: number;          // config: context.poolTokens (default 262144)
  condenseThreshold: number; // config: context.condenseThreshold (default 220000)
  reservedOutput: number;    // config: context.reservedOutputTokens (default 4096)
  /** Sum of all ledger entries (excluding the requesting chat's own entry). */
  otherChatsTokens: number;
  /** Sum of in-flight reservations excluding the requesting chat's. */
  inFlightTokens: number;
  /** otherChatsTokens + inFlightTokens + estimatedInput + reservedOutput. */
  projected: number;
}

export interface LedgerLimits {
  /** Total context pool (n_ctx × parallel) the ledger budgets against. */
  poolTokens?: number;
  /** Projected usage above this triggers a condense. */
  condenseThreshold?: number;
  /** Output tokens reserved per in-flight request. */
  reservedOutputTokens?: number;
}

export interface ReserveOptions extends LedgerLimits {
  /** Drop in-flight reservations older than this (ms) — defensive sweep. */
  reservationTtlMs?: number;
}

// Defaults mirror config.ts DEFAULTS (context.poolTokens etc.).
export const DEFAULT_POOL_TOKENS = 262144;
export const DEFAULT_CONDENSE_THRESHOLD = 220000;
export const DEFAULT_RESERVED_OUTPUT = 4096;
/** Defensive cap: a reservation older than this is dropped (hung stream). */
export const DEFAULT_RESERVATION_TTL_MS = 10 * 60 * 1000;

/** Tokens reported by the provider's usage chunk / completion response. */
export interface UsageReport {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export class ContextLedger {
  private reported = new Map<string, LedgerEntry>();
  private inFlight = new Map<string, InFlightReservation>();

  /**
   * Record a completed request's real usage (from the server's usage chunk or
   * a non-streaming response). Falls back to prompt+completion when the
   * provider omits total.
   */
  report(chatId: string, usage: UsageReport, endpointId?: string): void {
    const total =
      usage.totalTokens ??
      ((usage.promptTokens ?? 0) + (usage.completionTokens ?? 0));
    this.reported.set(chatId, {
      chatId,
      totalTokens: total,
      promptTokens: usage.promptTokens ?? 0,
      updatedAt: Date.now(),
      endpointId,
    });
  }

  /**
   * Synchronous check+reserve: adds this chat's in-flight reservation and
   * returns the pool projection. No `await` inside — Node's single thread
   * makes the check+insert atomic across concurrent agents.
   */
  reserve(chatId: string, estimatedInput: number, opts: ReserveOptions = {}): LedgerBudget {
    this.sweep(opts.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS);
    const poolSize = opts.poolTokens ?? DEFAULT_POOL_TOKENS;
    const condenseThreshold = opts.condenseThreshold ?? DEFAULT_CONDENSE_THRESHOLD;
    const reservedOutput = opts.reservedOutputTokens ?? DEFAULT_RESERVED_OUTPUT;

    this.inFlight.set(chatId, {
      chatId,
      estimatedInput,
      reservedOutput,
      startedAt: Date.now(),
    });

    return this.budget(chatId, estimatedInput, poolSize, condenseThreshold, reservedOutput);
  }

  /** The current projection for a chat WITHOUT reserving (re-checks). */
  peek(chatId: string, estimatedInput: number, opts: ReserveOptions = {}): LedgerBudget {
    const poolSize = opts.poolTokens ?? DEFAULT_POOL_TOKENS;
    const condenseThreshold = opts.condenseThreshold ?? DEFAULT_CONDENSE_THRESHOLD;
    const reservedOutput = opts.reservedOutputTokens ?? DEFAULT_RESERVED_OUTPUT;
    // Include this chat's existing reservation (if any) in inFlightTokens? No —
    // peek answers "what would the projection be", and the caller's own
    // estimatedInput is added once as its own input.
    return this.budget(chatId, estimatedInput, poolSize, condenseThreshold, reservedOutput);
  }

  /** Drop this chat's reservation (success, error, or abort — finally block). */
  release(chatId: string): void {
    this.inFlight.delete(chatId);
  }

  /** True when the chat has an in-flight reservation. */
  isInFlight(chatId: string): boolean {
    return this.inFlight.has(chatId);
  }

  /** Drop the chat's entry AND any reservation (delete / rotate / purge). */
  free(chatId: string): void {
    this.reported.delete(chatId);
    this.inFlight.delete(chatId);
  }

  /** All reported entries (copy). */
  entries(): LedgerEntry[] {
    return [...this.reported.values()];
  }

  /** Read-only snapshot for the context panel / future UI. */
  snapshot(): { entries: LedgerEntry[]; inFlight: InFlightReservation[] } {
    return { entries: [...this.reported.values()], inFlight: [...this.inFlight.values()] };
  }

  /** Defensive sweep: drop reservations older than `ttlMs` (hung streams). */
  sweep(ttlMs: number = DEFAULT_RESERVATION_TTL_MS): void {
    const now = Date.now();
    for (const [id, r] of this.inFlight) {
      if (now - r.startedAt > ttlMs) this.inFlight.delete(id);
    }
  }

  /** Test helper: clear all state. */
  reset(): void {
    this.reported.clear();
    this.inFlight.clear();
  }

  private budget(
    chatId: string,
    estimatedInput: number,
    poolSize: number,
    condenseThreshold: number,
    reservedOutput: number
  ): LedgerBudget {
    let otherChatsTokens = 0;
    for (const e of this.reported.values()) {
      if (e.chatId !== chatId) otherChatsTokens += e.totalTokens;
    }
    let inFlightTokens = 0;
    for (const r of this.inFlight.values()) {
      if (r.chatId !== chatId) inFlightTokens += r.estimatedInput + r.reservedOutput;
    }
    const projected = otherChatsTokens + inFlightTokens + estimatedInput + reservedOutput;
    return {
      poolSize,
      condenseThreshold,
      reservedOutput,
      otherChatsTokens,
      inFlightTokens,
      projected,
    };
  }
}

/**
 * Classify a provider error as a context-overflow rejection. llama-server
 * returns HTTP 400 with a message like "request (4390 tokens) exceeds the
 * available context size (4096 tokens), try increasing --ctx-size"; older
 * builds and other providers say "context length exceeded" / "maximum context
 * length". Kept tight so auth/model errors are not misclassified (plan §1.4).
 *
 * The status check accepts 400 anywhere on the error (direct `status`, the
 * OpenAI SDK's `APIError.status`, or the nested `error.status`) because the
 * SDK sometimes wraps the server's error body one level deeper.
 */
export function isContextOverflowError(e: unknown): boolean {
  const err = e as any;
  const status = err?.status ?? err?.error?.status;
  const message = err?.message ?? err?.error?.message;
  if (typeof message !== 'string') return false;
  return (
    status === 400 &&
    /exceeds the available context size|context length exceeded|maximum context length/i.test(
      message
    )
  );
}

/**
 * The actual available context size named in a llama-server overflow message
 * ("... exceeds the available context size (4096) ..."), or null when the
 * message does not carry one. Used to correct the cached context window after
 * a real overflow (providers.ts / KNOWN_MODEL_CONTEXTS path).
 */
export function parseOverflowContextSize(e: unknown): number | null {
  const message =
    (e as { message?: unknown })?.message ??
    (e as { error?: { message?: unknown } })?.error?.message;
  if (typeof message !== 'string') return null;
  const m = message.match(/available context size\s*\(?(\d+)\)?/i);
  return m ? parseInt(m[1], 10) : null;
}

/** Process-lifetime singleton (like chatRuntimes in index.ts). */
export const contextLedger = new ContextLedger();