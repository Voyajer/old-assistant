// Terminal approval rework (spec §1–§6): the service that owns the whole
// terminal-tool approval flow.
//
// The PermissionGate stays the generic prompt/timeout mechanism; THIS service
// supplies the terminal-specific policy through its hooks:
//
//  - preEvaluate (gate hook): parse the command into segments, apply the rule
//    engine (spec §3 decision order: NEVER → always-prompt list → ALWAYS →
//    prompt), and resolve WITHOUT a prompt when every segment matched an
//    ALWAYS rule ('allow') or a NEVER rule matched ('blocked'). An identical
//    call that is already deferred resolves 'deferred' with NO new prompt
//    (spec §6.4).
//  - consumeGrant (gate hook): a one-time grant (recorded when the user
//    approves a DEFERRED request) lets the agent's re-issued call run with no
//    prompt (spec §6 — the queued command is NEVER run by the app itself).
//  - onExpire (gate hook): a countdown expiring is NEVER a denial. Under
//    `approvalOnTimeout === 'defer'` the request is saved to
//    pending-approvals.json (atomic, survives restart) and the agent gets the
//    spec's deferred tool-result message; at the per-chat cap it gets
//    "Deferred (queue full)". ONE desktop notification per burst of deferred
//    requests (batched within 60 seconds).
//  - respondToPrompt: the four buttons on a LIVE prompt — Allow (run once),
//    Deny (refuse once, spec message), Always (save the checked proposed
//    ALWAYS rules, then run; always-prompt segments save NOTHING and report
//    why), Never (save the checked NEVER rules + optional reason, then refuse
//    with the spec's blocked message).
//  - resolveDeferred: the same four buttons on a DEFERRED request —
//    Allow/Always record a ONE-TIME GRANT (Always also saves the rule) and
//    wake the chat ("Request <id> was approved. Re-issue the call."); Deny
//    wakes with the denial; Never saves the rule and wakes with the blocked
//    message; expiry (pendingExpiryHours) marks the request expired and wakes
//    the chat as for a denial with reason 'expired'.
//
// Emergency stop / interrupt-and-run call denyAll() to resolve every in-flight
// prompt (via the gate) AND every queued request (via the pending store).

import { loadConfig } from './config';
import { CommandRuleStore } from './command-rules';
import {
  PendingApprovalStore,
  PendingApproval,
  canonicalArgsKey,
} from './pending-approvals';
import {
  evaluateCommand,
  proposeAlwaysRule,
  deniedMessage,
  blockedMessage,
  deferredMessage,
  queueFullMessage,
} from './command-parser';
import {
  PermissionDecision,
  PermissionRequest,
  PendingApprovalInfo,
  RawUIEvent,
  TerminalApprovalInfo,
} from '../shared/types';

/** Minimal runtime surface the service needs to wake a chat's agent. */
export interface ApprovalChatRuntime {
  /** True while the chat's agent is mid-turn. */
  busy: boolean;
  /** Loop-boundary nudge (used when the agent is busy). */
  deliverInbox: (from: string, text: string) => void;
  /** Start a task (used when the agent is idle). */
  runTask: (text: string) => Promise<void> | void;
}

export interface TerminalApprovalDeps {
  /** The persisted rule store (command-rules.json + legacy migration). */
  rules: CommandRuleStore;
  /** The persisted pending-request store (pending-approvals.json). */
  pending: PendingApprovalStore;
  /** Emit a chat-scoped UIEvent to the renderer. */
  emit: (e: RawUIEvent) => void;
  /** The relevant config fields, read fresh (approvalOnTimeout, caps, expiry). */
  getConfig?: () => {
    approvalOnTimeout?: 'defer' | 'deny';
    pendingExpiryHours?: number;
    maxPendingApprovals?: number;
  };
  /** Resolve the chat runtime that owns a chatId (to wake its agent). */
  getRuntime?: (chatId: string) => ApprovalChatRuntime | undefined;
  /** Desktop notification (Electron Notification in production). */
  notify?: (title: string, body: string) => void;
  /** Resolve the cwd a tool call would run in (grant matching; PTY session). */
  resolveCwd?: (args: Record<string, unknown>) => string | undefined;
}

/** The optional payload of an approval response (live prompt or deferred). */
export interface ApprovalResponsePayload {
  /** Indices of the proposed rules (segments) the user checked. Default: all. */
  ruleIndices?: number[];
  /** Optional reason (Never rules). */
  reason?: string;
}

/** Why an Always rule could not be saved for an always-prompt segment (spec §4). */
const ALWAYS_REJECT_REASON =
  'This segment is in the always-prompt list (output redirection, process ' +
  'substitution, environment-variable prefix, wrapper/interpreter command, or ' +
  'the command could not be parsed), so no Always rule can be saved for it. ' +
  'The command still runs this time, but it will prompt again next time.';

/** The expiry sweep cadence (minutes) — checks pending-approvals.json for expired requests. */
const SWEEP_INTERVAL_MS = 10 * 60_000;

/**
 * The terminal approval service. One instance is shared by the agent loop and
 * the MCP host (both route terminal calls through the same PermissionGate,
 * whose hooks this service implements).
 */
export class TerminalApprovalService {
  private deps: TerminalApprovalDeps;
  /** Notification burst batching: ONE desktop notification per 60s window. */
  private notifyTimer: NodeJS.Timeout | null = null;
  private notifyCount = 0;
  /** The expiry sweep interval (started by start()). */
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(deps: TerminalApprovalDeps) {
    this.deps = deps;
  }

  // --- Config accessors (fresh reads) ----------------------------------------

  private cfg() {
    const agent = this.deps.getConfig?.() ?? loadConfig().agent ?? {};
    return {
      approvalOnTimeout: agent.approvalOnTimeout ?? 'defer',
      pendingExpiryHours: agent.pendingExpiryHours ?? 24,
      maxPendingApprovals: agent.maxPendingApprovals ?? 10,
    };
  }

  // --- Terminal-request enrichment --------------------------------------------

  /**
   * Build the terminal approval info (segments + proposed rules + always-prompt
   * flags) for a terminal tool call's args, or undefined for non-terminal
   * calls / missing commands. Stamped onto the PermissionRequest so the
   * renderer can render the four-button prompt with per-segment checkboxes.
   */
  buildTerminalInfo(args: Record<string, unknown>): TerminalApprovalInfo | undefined {
    const command = typeof args?.command === 'string' ? args.command : '';
    if (!command.trim()) return undefined;
    const outcome = evaluateCommand(command, this.deps.rules.list());
    if (outcome.decision === 'prompt') {
      return {
        command,
        segments: outcome.segments.map((s) => s.text),
        proposedRules: outcome.proposedRules,
        alwaysPrompt: outcome.alwaysPrompt,
        unparseable: outcome.unparseable,
      };
    }
    if (outcome.decision === 'blocked') {
      return {
        command,
        segments: [outcome.segment.text],
        proposedRules: [proposeAlwaysRule(outcome.segment)],
        alwaysPrompt: [outcome.segment.tokens.length > 0],
        unparseable: false,
      };
    }
    // 'allow' — no prompt will be shown, but the info is still valid.
    return {
      command,
      segments: [command],
      proposedRules: [],
      alwaysPrompt: [],
      unparseable: false,
    };
  }

  // --- Gate hooks --------------------------------------------------------------

  /**
   * Gate hook `preEvaluate` (spec §3): resolve WITHOUT a prompt when the rule
   * engine already decides — 'blocked' (a NEVER rule matched; the whole command
   * is refused), 'allow' (every segment matched an ALWAYS rule), or 'deferred'
   * (an identical call is already pending — reuse it, no new prompt).
   * Undefined = prompt the user.
   */
  preEvaluate(req: PermissionRequest): PermissionDecision | undefined {
    const parsed = this.terminalArgs(req);
    if (!parsed) return undefined;
    const { args, cwd } = parsed;
    const command = String(args.command ?? '');

    const outcome = evaluateCommand(command, this.deps.rules.list());

    // (a) NEVER rule matched → refuse the WHOLE command immediately.
    if (outcome.decision === 'blocked') {
      return {
        decision: 'deny',
        outcome: {
          kind: 'blocked',
          message: blockedMessage(outcome.rule, outcome.reason),
          ruleTokens: [...outcome.rule.tokens],
          reason: outcome.reason,
        },
      };
    }

    // §6.4: an identical call while a request is pending → the SAME deferred
    // message, NO new prompt.
    const dup = this.deps.pending.findPendingDuplicate('terminal', args, cwd);
    if (dup) {
      return {
        decision: 'deny',
        outcome: {
          kind: 'deferred',
          message: deferredMessage(dup.id),
          requestId: dup.id,
        },
      };
    }

    // (c) every segment matched an ALWAYS rule → run with no prompt.
    if (outcome.decision === 'allow') {
      return { decision: 'allow' };
    }

    // (b)/(d): always-prompt list or no rule match → the normal prompt flow.
    return undefined;
  }

  /**
   * Gate hook `consumeGrant` (spec §6): consume a one-time grant for an exact
   * tool+args+cwd call (recorded when the user approved a DEFERRED request).
   * The agent re-issues the call after approval; the grant is single-use.
   */
  consumeGrant(req: PermissionRequest): boolean {
    const parsed = this.terminalArgs(req);
    if (!parsed) return false;
    const grant = this.deps.pending.consumeGrant('terminal', parsed.args, parsed.cwd);
    return !!grant;
  }

  /**
   * Gate hook `onExpire` (spec §6): the countdown expired with no answer. Under
   * `approvalOnTimeout === 'defer'` the request is DEFERRED (saved to
   * pending-approvals.json; never a denial); at the per-chat cap the agent gets
   * "Deferred (queue full)". Returning undefined falls back to the legacy
   * auto-deny (`approvalOnTimeout === 'deny'`, non-terminal requests).
   */
  onExpire(req: PermissionRequest): PermissionDecision | undefined {
    const parsed = this.terminalArgs(req);
    if (!parsed) return undefined;
    if (this.cfg().approvalOnTimeout !== 'defer') return undefined;

    const { args, cwd } = parsed;
    const chatId = req.chatId ?? '';

    // §6.2: cap pending requests PER CHAT.
    if (this.deps.pending.pendingCountForChat(chatId) >= this.cfg().maxPendingApprovals) {
      return { decision: 'deny', outcome: { kind: 'queue-full', message: queueFullMessage() } };
    }

    // §6.1: save the request (atomic write; survives restart).
    const info = req.terminalInfo;
    const record = this.deps.pending.add({
      id: `pa-${req.id}`,
      chatId,
      tool: 'terminal',
      args,
      cwd,
      agentName: req.agentId || 'main',
      command: String(args.command ?? ''),
      proposedRules: info?.proposedRules ?? [],
      alwaysPrompt: info?.alwaysPrompt ?? [],
      status: 'pending',
    });

    // Badge/notification trigger for the UI subtask.
    this.deps.emit({ type: 'approval-pending', chatId, request: this.toInfo(record) });
    this.queueNotification(chatId);

    // §6.3: the agent gets the deferred tool-result message.
    return {
      decision: 'deny',
      outcome: {
        kind: 'deferred',
        message: deferredMessage(record.id),
        requestId: record.id,
      },
    };
  }

  // --- Live-prompt responses (four buttons) -------------------------------------

  /**
   * Handle the user's answer on a LIVE prompt (spec §5). `req` must be a
   * terminal request (the caller checks req.terminalInfo). Returns the FINAL
   * PermissionDecision the gate resolves the awaiting caller with:
   *  - Allow → 'allow' (run once, no rule);
   *  - Deny  → 'deny' + the spec's denied message (no rule saved);
   *  - Always → save the CHECKED proposed ALWAYS rules, then 'allow' (always-
   *    prompt segments save NOTHING and set alwaysRejected + the reason);
   *  - Never → save the CHECKED NEVER rules (+ optional reason), then 'never'
   *    with the spec's blocked message (the command is refused).
   */
  respondToPrompt(
    req: PermissionRequest,
    decision: string,
    payload?: ApprovalResponsePayload
  ): PermissionDecision {
    const info = req.terminalInfo;
    const indices = this.selectedIndices(payload, info);

    if (decision === 'allow') {
      return { decision: 'allow' };
    }

    if (decision === 'deny') {
      // Spec §5: the exact denied tool-result message (no rule saved).
      return { decision: 'deny', outcome: { kind: 'blocked', message: deniedMessage() } };
    }

    if (decision === 'always') {
      // Save an ALWAYS rule per checked segment — EXCEPT always-prompt segments
      // (spec §4): save nothing for those and report why.
      let savedAny = false;
      let rejected = false;
      for (const idx of indices) {
        const tokens = info?.proposedRules[idx];
        if (!tokens || tokens.length === 0) continue;
        if (info?.alwaysPrompt[idx]) {
          rejected = true;
          continue;
        }
        this.deps.rules.add({ tool: 'terminal', type: 'always', tokens });
        savedAny = true;
      }
      this.deps.emit({ type: 'command-rules-changed' });
      const out: PermissionDecision = { decision: 'allow' };
      if (rejected) {
        out.outcome = {
          kind: 'always-rejected',
          message: ALWAYS_REJECT_REASON,
        };
      }
      void savedAny;
      return out;
    }

    if (decision === 'never') {
      // Save a NEVER rule per checked segment (+ optional reason), then refuse
      // with the spec's blocked message.
      const reason = (payload?.reason ?? '').trim() || undefined;
      let firstTokens: string[] | undefined;
      for (const idx of indices) {
        const tokens = info?.proposedRules[idx];
        if (!tokens || tokens.length === 0) continue;
        this.deps.rules.add({ tool: 'terminal', type: 'never', tokens, reason });
        if (!firstTokens) firstTokens = tokens;
      }
      this.deps.emit({ type: 'command-rules-changed' });
      return {
        decision: 'never',
        outcome: firstTokens
          ? {
              kind: 'blocked',
              message: blockedMessage(
                { tool: 'terminal', type: 'never', tokens: firstTokens, created: Date.now(), ...(reason ? { reason } : {}) },
                reason ?? 'none given'
              ),
              ruleTokens: firstTokens,
              reason,
            }
          : { kind: 'blocked', message: deniedMessage() },
      };
    }

    // Unknown decision → fail closed (deny once).
    return { decision: 'deny', outcome: { kind: 'blocked', message: deniedMessage() } };
  }

  // --- Deferred-request responses (four buttons, after the fact) ---------------

  /**
   * Handle the user's answer on a DEFERRED request (spec §6). `decision` is
   * 'allow' | 'always' | 'deny' | 'never'. The queued command is NEVER run by
   * the app — Allow/Always record a ONE-TIME GRANT and wake the chat so the
   * AGENT re-issues the call (system state may have changed).
   */
  resolveDeferred(
    id: string,
    decision: 'allow' | 'always' | 'deny' | 'never',
    payload?: ApprovalResponsePayload
  ): boolean {
    const record = this.deps.pending.get(id);
    if (!record || record.status !== 'pending') return false;

    if (decision === 'allow' || decision === 'always') {
      // Always additionally saves the checked proposed rules (skipping
      // always-prompt segments, same as the live prompt).
      if (decision === 'always') {
        const info = this.infoForRecord(record);
        for (const idx of this.selectedIndices(payload, info)) {
          const tokens = info?.proposedRules[idx];
          if (!tokens || tokens.length === 0) continue;
          if (info?.alwaysPrompt[idx]) continue;
          this.deps.rules.add({ tool: 'terminal', type: 'always', tokens });
        }
        this.deps.emit({ type: 'command-rules-changed' });
      }
      // One-time grant for exactly this tool+args+cwd; the agent re-issues.
      this.deps.pending.grant('terminal', record.args, record.cwd, id);
      this.deps.pending.resolve(id, 'approved');
      this.emitResolved(record, 'approved');
      this.wake(
        record.chatId,
        `Request ${id} was approved. Re-issue the call.`
      );
      return true;
    }

    if (decision === 'deny') {
      const reason = (payload?.reason ?? '').trim() || undefined;
      this.deps.pending.resolve(id, 'denied', reason);
      this.emitResolved(record, 'denied', reason);
      this.wake(
        record.chatId,
        `Request ${id} was denied${reason ? ` — ${reason}` : ''}. ` +
          'Do not retry it. Choose a different approach or ask the user.'
      );
      return true;
    }

    if (decision === 'never') {
      // Save the checked NEVER rules (+ reason), then wake with the blocked msg.
      const reason = (payload?.reason ?? '').trim() || undefined;
      const info = this.infoForRecord(record);
      let firstTokens: string[] | undefined;
      for (const idx of this.selectedIndices(payload, info)) {
        const tokens = info?.proposedRules[idx];
        if (!tokens || tokens.length === 0) continue;
        this.deps.rules.add({ tool: 'terminal', type: 'never', tokens, reason });
        if (!firstTokens) firstTokens = tokens;
      }
      this.deps.emit({ type: 'command-rules-changed' });
      this.deps.pending.resolve(id, 'blocked', reason);
      this.emitResolved(record, 'blocked', reason);
      this.wake(
        record.chatId,
        firstTokens
          ? blockedMessage(
              { tool: 'terminal', type: 'never', tokens: firstTokens, created: Date.now(), ...(reason ? { reason } : {}) },
              reason ?? 'none given'
            )
          : deniedMessage()
      );
      return true;
    }

    return false;
  }

  // --- Expiry + emergency stop ---------------------------------------------------

  /**
   * Mark deferred requests older than `pendingExpiryHours` as expired and wake
   * their chats as for a DENIAL with reason 'expired' (spec §6). Returns the
   * expired ids. Called on a sweep interval and at startup.
   */
  sweepExpired(): string[] {
    const hours = this.cfg().pendingExpiryHours;
    const expired = this.deps.pending.expireOlderThan(hours);
    for (const id of expired) {
      const record = this.deps.pending.get(id);
      if (!record) continue;
      this.emitResolved(record, 'expired', 'expired');
      this.wake(
        record.chatId,
        `Request ${id} was denied — reason: expired (it waited more than ${hours} ` +
          'hours without an answer). Do not retry it. Choose a different approach ' +
          'or ask the user.'
      );
    }
    return expired;
  }

  /**
   * Resolve every QUEUED request as denied (emergency stop / interrupt-and-
   * run). In-flight prompts are resolved by the gate's own denyAll(); this
   * covers the requests already sitting in pending-approvals.json.
   */
  denyAll(): number {
    const ids = this.deps.pending.listPending().map((r) => r.id);
    const n = this.deps.pending.denyAll();
    for (const id of ids) {
      const record = this.deps.pending.get(id);
      if (record) this.emitResolved(record, 'denied', '(stopped by the user)');
    }
    return n;
  }

  /** Start the expiry sweep (immediate + interval). Call once at startup. */
  start(): void {
    if (this.sweepTimer) return;
    this.sweepExpired();
    this.sweepTimer = setInterval(() => this.sweepExpired(), SWEEP_INTERVAL_MS);
    if (typeof this.sweepTimer.unref === 'function') this.sweepTimer.unref();
  }

  /** Stop the expiry sweep (shutdown). */
  stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
  }

  // --- Notification batching -----------------------------------------------------

  /**
   * §6.5: ONE desktop notification per burst of deferred requests, batched
   * within 60 seconds. The first deferral of a burst opens the window; the
   * notification fires once, 60s later, with the total count.
   */
  private queueNotification(chatId: string): void {
    this.notifyCount += 1;
    if (this.notifyTimer) return; // window already open
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      const n = this.notifyCount;
      this.notifyCount = 0;
      if (n <= 0) return;
      this.deps.notify?.(
        'Approval needed',
        n === 1
          ? 'A command is waiting for your approval.'
          : `${n} commands are waiting for your approval.`
      );
    }, 60_000);
    if (typeof this.notifyTimer.unref === 'function') this.notifyTimer.unref();
  }

  // --- Helpers ---------------------------------------------------------------------

  /** Wake the chat: inbox nudge when busy, a task when idle (timer pattern). */
  private wake(chatId: string, text: string): void {
    const rt = chatId ? this.deps.getRuntime?.(chatId) : undefined;
    if (!rt) return;
    if (rt.busy) {
      rt.deliverInbox('approvals', text);
    } else {
      void rt.runTask(text);
    }
  }

  /** Emit the approval-pending-resolved UIEvent (badge + banner cleanup). */
  private emitResolved(record: PendingApproval, status: 'approved' | 'denied' | 'blocked' | 'expired', reason?: string): void {
    this.deps.emit({
      type: 'approval-pending-resolved',
      chatId: record.chatId,
      id: record.id,
      status,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  /** The terminal args + cwd of a request, or undefined for non-terminal. */
  private terminalArgs(req: PermissionRequest): { args: Record<string, unknown>; cwd?: string } | undefined {
    const toolName = req.toolName ?? req.call?.function.name;
    if (toolName !== 'terminal') return undefined;
    let args: Record<string, unknown> = {};
    try {
      args = req.call?.function.arguments ? JSON.parse(req.call.function.arguments) : {};
    } catch {
      args = {};
    }
    if (typeof args.command !== 'string' || !args.command.trim()) return undefined;
    return { args, cwd: this.deps.resolveCwd?.(args) };
  }

  /** The terminal approval info for a persisted record (re-parsed). */
  private infoForRecord(record: PendingApproval): TerminalApprovalInfo | undefined {
    return {
      command: record.command ?? String(record.args?.command ?? ''),
      segments: [record.command ?? ''],
      proposedRules: record.proposedRules ?? [],
      alwaysPrompt: record.alwaysPrompt ?? [],
      unparseable: false,
    };
  }

  /** The checked segment indices (default: all proposed rules). */
  private selectedIndices(payload: ApprovalResponsePayload | undefined, info?: TerminalApprovalInfo): number[] {
    if (payload?.ruleIndices && Array.isArray(payload.ruleIndices) && payload.ruleIndices.length > 0) {
      return payload.ruleIndices;
    }
    const count = info?.proposedRules.length ?? 0;
    return Array.from({ length: count }, (_, i) => i);
  }

  /** A persisted record → the shared PendingApprovalInfo shape (UI event). */
  private toInfo(record: PendingApproval): PendingApprovalInfo {
    return {
      id: record.id,
      chatId: record.chatId,
      tool: record.tool,
      args: record.args,
      cwd: record.cwd,
      agentName: record.agentName,
      command: record.command,
      proposedRules: record.proposedRules,
      created: record.created,
      status: record.status,
      reason: record.reason,
      resolvedAt: record.resolvedAt,
    };
  }
}

export { canonicalArgsKey };