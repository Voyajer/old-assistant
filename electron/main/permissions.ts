// Phase 0: generic permission system.
//
// Generalizes the old ad-hoc `pendingApprovals` Map (which only gated tool
// calls) into a reusable `PermissionGate` that can gate any kind of action
// (tool calls, chat access, skill writes, new-chat, attachment, autonomous).
// Every "ask the user allow/deny/always" in the app routes through this gate.
//
// The gate:
//  - suspends the caller on `request()` until the user decides;
//  - persists an allowlist (`permissions.json`) so an 'always' answer survives
//    restarts; a remembered 'allow' resolves immediately with NO prompt;
//  - emits the `approval-request` / `approval-resolved` UIEvents via callbacks
//    (wired in index.ts) so the renderer's approval UI is driven from one place.
//
// D9 (item 27): every prompted request carries a countdown. The effective wait
// is resolved in `request()`: the LLM may request a per-call wait via the tool's
// optional `approval_wait_seconds` argument (`req.requestedWaitSeconds`), but it
// can only EXTEND the global default (config.agent.approvalWaitSeconds, 120s) —
// never shorten it below it; -1 waits indefinitely. The resolved value is
// published on `req.waitSeconds` BEFORE `onRequest` fires, so the
// `approval-request` UIEvent already carries the countdown for the renderer.
// The main-side timer is authoritative; the renderer mirrors it as a live
// countdown and pauses/resumes it on banner hover via `pause()` / `resume()`
// (the `approval:pause` / `approval:resume` IPC).
//
// Terminal approval rework (spec §6): a countdown expiring is NEVER a denial.
// On expiry the gate consults `onExpire` — when it returns a decision the
// request resolves with it (the default wiring DEFERS the request to the
// pending-approvals queue and hands the agent a "deferred" tool result); when
// it returns undefined the legacy auto-deny applies (config
// agent.approvalOnTimeout === 'deny'). The same hooks give the terminal flow
// its rule pre-evaluation (`preEvaluate`), identical-retry dedup
// (`findPendingDuplicate`), and one-time grants (`consumeGrant`).
//
// Multi-agent alignment: `PermissionRequest.agentId` labels the prompt so a
// future subagent's requests can be distinguished in the approval UI.

import * as fs from 'fs';
import * as path from 'path';
import { Storage } from './storage';
import { loadConfig } from './config';
import {
  PermissionDecision,
  PermissionRequest,
  ToolCall,
  RawUIEvent,
} from '../shared/types';

/** D9 (item 27): the sentinel meaning "wait indefinitely" (no countdown). */
export const APPROVAL_WAIT_INDEFINITE = -1;

/** D9: the fallback global default (seconds) when config is missing/malformed. */
const DEFAULT_APPROVAL_WAIT_SECONDS = 120;

/**
 * D9 (item 27): resolve the effective approval wait for a request.
 * `requested` is the raw value of the tool's optional `approval_wait_seconds`
 * argument (undefined when the LLM did not pass it). Rule:
 *  - undefined / non-finite → the global default;
 *  - -1 → indefinite (honored as-is);
 *  - any other positive number → max(requested, default) — a per-tool custom
 *    wait can EXTEND the global default but never go below it.
 */
export function resolveApprovalWait(
  requested: number | undefined,
  defaultSeconds?: number
): { seconds: number } {
  const def =
    typeof defaultSeconds === 'number' && Number.isFinite(defaultSeconds) && defaultSeconds > 0
      ? Math.floor(defaultSeconds)
      : DEFAULT_APPROVAL_WAIT_SECONDS;
  if (typeof requested !== 'number' || !Number.isFinite(requested)) return { seconds: def };
  if (requested === APPROVAL_WAIT_INDEFINITE) return { seconds: -1 };
  const r = Math.floor(requested);
  if (r <= 0) return { seconds: def }; // 0/negative (≠ -1) = "no wait given" → default
  return { seconds: Math.max(r, def) };
}

/**
 * D9 (item 27): the optional `approval_wait_seconds` property added to every
 * tool schema that surfaces a user approval prompt. The LLM can extend the
 * wait (or pass -1 for indefinite); it can never shorten it below the global
 * default (the PermissionGate clamps).
 */
export const APPROVAL_WAIT_SECONDS_PROPERTY = {
  type: 'number',
  description:
    'Optional: how many seconds to wait for the user\'s approval before this request times out and is auto-denied. Omit to use the global default from Settings → Agent (Approval wait); a value below that default is raised to it. Pass -1 to wait indefinitely — use only when this call is critical to your task.',
} as const;

/** A pending request: the request + the resolver for the awaiting caller. */
interface PendingEntry {
  req: PermissionRequest;
  resolve: (d: PermissionDecision) => void;
  /** The active countdown timer (null while paused or when indefinite). */
  timer: NodeJS.Timeout | null;
  /** Total effective wait in ms (null = indefinite, no timer at all). */
  waitMs: number | null;
  /** ms already consumed by completed (unpaused) segments. */
  elapsedBeforePause: number;
  /** Date.now() when the current unpaused segment started (null while paused). */
  segmentStartedAt: number | null;
}
export interface PermissionGateCallbacks {
  /** Called when a prompt is actually shown to the user (not on auto-allow). */
  onRequest?: (req: PermissionRequest) => void;
  /**
   * Called when a prompted request is resolved (user answer or timeout). The
   * request is passed back so the caller can route the `approval-resolved`
   * UIEvent to the OWNING chat (req.chatId) — the same view that showed the
   * banner.
   */
  onResolved?: (id: string, decision: PermissionDecision, req?: PermissionRequest) => void;
  /**
   * Item 19: per-agent auto-approved tools (the character-card tree). When this
   * returns true for a request, the gate resolves 'allow' immediately with NO
   * prompt and NO events. Wired in index.ts to the requesting agent's
   * `autoApprovedTools`. (Registry-gated tools are already fast-pathed by the
   * Agent loop's isAutoApproved; this hook covers the SELF-gated kinds —
   * chat-access, skill-write, setup, new-chat.)
   */
  isToolAutoApproved?: (req: PermissionRequest) => boolean;
  /**
   * Terminal approval rework (spec §3): pre-evaluate a request BEFORE any
   * prompt. Returns a decision when the request can be resolved WITHOUT a
   * prompt — { decision: 'allow' } (every segment matched an ALWAYS rule),
   * { decision: 'deny', outcome: { kind: 'blocked', … } } (a NEVER rule
   * matched — the whole command is refused immediately), or
   * { decision: 'deny', outcome: { kind: 'deferred', … } } (an identical
   * request is already pending — reuse it, no new prompt). Undefined = no fast
   * path; the normal prompt flow continues. Wired in index.ts to the terminal
   * rule engine (terminal tool only).
   */
  preEvaluate?: (req: PermissionRequest) => PermissionDecision | undefined;
  /**
   * Terminal approval rework (spec §6): consume a one-time grant for an exact
   * tool+args+cwd call (recorded when the user approves a DEFERRED request).
   * When a grant is consumed the gate resolves 'allow' immediately with no
   * prompt — the agent re-issued the call and the grant is single-use. Wired
   * in index.ts to the pending-approvals store.
   */
  consumeGrant?: (req: PermissionRequest) => boolean;
  /**
   * Terminal approval rework (spec §6): called when the countdown EXPIRES with
   * no answer. Return a decision to resolve the request with it (the default
   * wiring DEFERS the request to pending-approvals.json and returns a
   * 'deferred' decision carrying the spec's deferred tool-result message);
   * return undefined to fall back to the legacy auto-deny
   * (config.agent.approvalOnTimeout === 'deny'). A countdown expiring must
   * NEVER be treated as a denial under 'defer'.
   */
  onExpire?: (req: PermissionRequest) => PermissionDecision | undefined;
}

/**
 * The generic permission gate. A single instance is shared by the agent loop
 * and the MCP host (both route their gated actions through it).
 */
export class PermissionGate {
  private pending = new Map<string, PendingEntry>();
  /** Persisted allowlist: rememberKey → 'allow' | 'deny'. */
  private remembered = new Map<string, 'allow' | 'deny'>();
  private cb: PermissionGateCallbacks;

  constructor(callbacks: PermissionGateCallbacks = {}) {
    this.cb = callbacks;
    this.load();
  }

  // --- Allowlist (persisted) -------------------------------------------------

  /** True if `key` has a remembered decision (the caller can skip the prompt). */
  isRemembered(key: string): boolean {
    return this.remembered.has(key);
  }

  /** The remembered decision for `key`, or undefined. */
  rememberedDecision(key: string): 'allow' | 'deny' | undefined {
    return this.remembered.get(key);
  }

  /** Remember a decision for `key` and persist it. */
  remember(key: string, decision: 'allow' | 'deny'): void {
    this.remembered.set(key, decision);
    this.save();
  }

  /** The current allowlist (for inspection / a future settings UI). */
  listRemembered(): Record<string, 'allow' | 'deny'> {
    return Object.fromEntries(this.remembered.entries());
  }

  // --- Request lifecycle -----------------------------------------------------

  /**
   * Suspend until the user decides. If `req.rememberKey` is remembered as
   * 'allow', resolves immediately with `{ decision: 'allow' }` and shows NO
   * prompt (the remembered fast-path). Otherwise registers the request, emits
   * `approval-request`, and resolves on the user's answer or a timeout (→ deny).
   *
   * D9 (item 27): the wait is resolved HERE (not by the caller) from
   * `req.requestedWaitSeconds` + config.agent.approvalWaitSeconds, clamped so a
   * per-tool request can never go below the global default; -1 = indefinite.
   * The resolved value lands on `req.waitSeconds` before `onRequest` fires.
   */
  request(req: PermissionRequest): Promise<PermissionDecision> {
    // Item 19: per-agent auto-approved tools — no prompt, no events.
    if (this.cb.isToolAutoApproved?.(req)) {
      return Promise.resolve({ decision: 'allow' });
    }

    // Terminal approval rework (spec §6): a one-time grant (recorded when the
    // user approved a DEFERRED request) lets the agent's re-issued call run
    // with no prompt. Grants are single-use (consumed here).
    if (this.cb.consumeGrant?.(req)) {
      return Promise.resolve({ decision: 'allow' });
    }

    // Remembered fast-path: no prompt, no events.
    if (req.rememberKey) {
      const remembered = this.remembered.get(req.rememberKey);
      if (remembered === 'allow') {
        return Promise.resolve({ decision: 'allow', rememberKey: req.rememberKey });
      }
      if (remembered === 'deny') {
        return Promise.resolve({ decision: 'deny', rememberKey: req.rememberKey });
      }
    }

    // Terminal approval rework (spec §3): pre-evaluate the request against the
    // rule set BEFORE any prompt — 'allow' (every segment matched an ALWAYS
    // rule), 'blocked' (a NEVER rule matched → refuse the whole command), or
    // 'deferred' (an identical request is already pending → reuse it, no new
    // prompt). Undefined = no fast path; the normal prompt flow continues.
    const pre = this.cb.preEvaluate?.(req);
    if (pre) {
      return Promise.resolve(pre);
    }

    // D9 (item 27): resolve the effective wait NOW so the approval-request
    // UIEvent (fired by onRequest below) already carries `waitSeconds`.
    const agentCfg = loadConfig().agent ?? {};
    const { seconds } = resolveApprovalWait(req.requestedWaitSeconds, agentCfg.approvalWaitSeconds);
    req.waitSeconds = seconds;

    return new Promise<PermissionDecision>((resolve) => {
      // Guard against a duplicate id (should not happen, but be safe).
      if (this.pending.has(req.id)) {
        resolve({ decision: 'deny' });
        return;
      }
      const waitMs = seconds === APPROVAL_WAIT_INDEFINITE ? null : Math.max(0, seconds * 1000);
      let timer: NodeJS.Timeout | null = null;
      if (waitMs !== null && waitMs > 0) {
        timer = setTimeout(() => this._expire(req.id), waitMs);
        // Don't let the timer keep the process alive on quit.
        if (typeof timer.unref === 'function') timer.unref();
      }

      const entry: PendingEntry = {
        req,
        resolve,
        timer,
        waitMs,
        elapsedBeforePause: 0,
        segmentStartedAt: waitMs !== null && waitMs > 0 ? Date.now() : null,
      };
      this.pending.set(req.id, entry);
      this.cb.onRequest?.(req);
    });
  }

  /**
   * D9 (item 27): pause the countdown for `id` (the renderer's banner is
   * hovered). Clears the active timer and banks the elapsed time; the request
   * stays pending indefinitely while paused. Returns true if it was running.
   */
  pause(id: string): boolean {
    const entry = this.pending.get(id);
    if (!entry || entry.segmentStartedAt === null) return false; // already paused / indefinite / unknown
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.elapsedBeforePause += Date.now() - entry.segmentStartedAt;
    entry.segmentStartedAt = null;
    return true;
  }

  /**
   * D9 (item 27): resume the countdown for `id` (the hover left). Restarts the
   * timer with the REMAINING time (total − banked elapsed), so pausing never
   * extends the deadline. If none remains, expires immediately. Returns true if
   * it was paused.
   */
  resume(id: string): boolean {
    const entry = this.pending.get(id);
    if (!entry || entry.segmentStartedAt !== null) return false; // not paused / unknown
    if (entry.waitMs === null) return false; // indefinite — nothing to resume
    const remaining = entry.waitMs - entry.elapsedBeforePause;
    if (remaining <= 0) {
      this._expire(id);
      return true;
    }
    entry.segmentStartedAt = Date.now();
    entry.timer = setTimeout(() => this._expire(id), remaining);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
    return true;
  }

  /**
   * D9 / spec §6: the countdown expired with no answer. A countdown expiring
   * must NEVER be treated as a denial under `approvalOnTimeout === 'defer'`:
   * the `onExpire` hook resolves the request with whatever the wiring decides
   * (the terminal flow DEFERS it to pending-approvals.json and returns a
   * 'deferred' decision carrying the spec's deferred tool-result message).
   * When the hook returns undefined (non-terminal requests, or
   * `approvalOnTimeout === 'deny'`) the legacy auto-deny applies.
   */
  private _expire(id: string): void {
    const entry = this.pending.get(id);
    if (!entry) return; // already resolved (user answered first / denyAll)
    this.pending.delete(id);
    entry.timer = null;
    entry.segmentStartedAt = null;
    const expired = this.cb.onExpire?.(entry.req);
    const decision: PermissionDecision = expired ?? {
      decision: 'deny',
      timedOut: true,
      waitSeconds: entry.req.waitSeconds,
    };
    this.cb.onResolved?.(id, decision, entry.req);
    entry.resolve(decision);
  }

  /**
   * Resolve a specific pending request (called from the `approval:respond` IPC
   * handler). An 'always' decision persists the rememberKey to the allowlist.
   * Returns true if a pending request was resolved.
   */
  respond(id: string, decision: PermissionDecision): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);

    if (decision.decision === 'always') {
      const key = decision.rememberKey ?? entry.req.rememberKey;
      if (key) this.remember(key, 'allow');
    }

    this.cb.onResolved?.(id, decision, entry.req);
    entry.resolve(decision);
    return true;
  }

  /**
   * Resolve ALL pending requests as 'deny' (emergency stop / interrupt).
   * Returns the number resolved.
   */
  denyAll(): number {
    let n = 0;
    for (const [id, entry] of [...this.pending]) {
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      this.cb.onResolved?.(id, { decision: 'deny' }, entry.req);
      entry.resolve({ decision: 'deny' });
      n += 1;
    }
    return n;
  }

  /** The current pending requests (so the UI can show a stack / persist across queue). */
  listPending(): PermissionRequest[] {
    return [...this.pending.values()].map((e) => e.req);
  }

  // --- Persistence -----------------------------------------------------------

  private load(): void {
    try {
      // The gate's own memory (non-terminal rememberKeys). The legacy
      // permissions.json allowlist is migrated into this file once (see
      // command-rules.ts migrateLegacyPermissions) so the two never fight.
      const p = Storage.permissionMemoryPath;
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, 'utf8');
        const data = JSON.parse(raw) as Record<string, 'allow' | 'deny'>;
        for (const [k, v] of Object.entries(data)) {
          if (v === 'allow' || v === 'deny') this.remembered.set(k, v);
        }
      }
    } catch (e) {
      console.warn('[permissions] could not load allowlist:', (e as Error).message);
    }
  }

  private save(): void {
    try {
      const p = Storage.permissionMemoryPath;
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify(this.listRemembered(), null, 2) + '\n', 'utf8');
    } catch (e) {
      console.warn('[permissions] could not save allowlist:', (e as Error).message);
    }
  }
}

/**
 * Build a stable rememberKey for a tool call: `<toolName>:<argKey>`. The argKey
 * is the command string for terminal-style tools (so "always" remembers that
 * exact command) and the JSON-serialized args otherwise. This mirrors the
 * legacy in-session auto-approve matching.
 */
export function toolRememberKey(call: ToolCall): string {
  let args: any = {};
  try {
    args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
  } catch {
    args = {};
  }
  const argKey = typeof args?.command === 'string' ? args.command : JSON.stringify(args);
  return `${call.function.name}:${argKey}`;
}

/**
 * Build a `PermissionRequest` for a gated tool call (kind 'tool'). Used by the
 * agent-loop and MCP-host adapters so the request shape is consistent.
 * D9 (item 27): also lifts the LLM's optional `approval_wait_seconds` argument
 * onto `requestedWaitSeconds` (the gate clamps it against the global default).
 *
 * Precision aiming (§6.1): an optional `describe` callback may return a richer
 * summary for the approval banner (e.g. "Click left at screen (1666, 555) — cell
 * B3 @ depth 2"); when it returns null/undefined the generic summary is kept.
 */
export function toolPermissionRequest(
  call: ToolCall,
  agentId: string = 'main',
  describe?: (toolName: string, args: any) => string | null
): PermissionRequest {
  const req: PermissionRequest = {
    id: call.id,
    kind: 'tool',
    call,
    summary: `Run tool ${call.function.name}`,
    agentId,
    rememberKey: toolRememberKey(call),
  };
  if (describe) {
    let args: any = {};
    try {
      args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
    } catch {
      args = {};
    }
    const custom = describe(call.function.name, args);
    if (custom) req.summary = custom;
  }
  try {
    const args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
    if (typeof args?.approval_wait_seconds === 'number') {
      req.requestedWaitSeconds = args.approval_wait_seconds;
    }
  } catch {
    /* unparseable args — the gate falls back to the global default */
  }
  return req;
}

/** Convenience: emit a UIEvent for a permission request (wired in index.ts). */
export function permissionRequestEvent(req: PermissionRequest): RawUIEvent {
  return { type: 'approval-request', request: req };
}
