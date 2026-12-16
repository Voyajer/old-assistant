// D8 (item 38): subagent permission escalation.
//
// When a SUBAGENT calls a gated tool, the request is NOT routed to the user's
// approval banner. Instead it goes to the MAIN agent of the spawned chat's
// parent chat: the manager posts a system notice in the main chat, wakes the
// main agent (inbox nudge if busy, a turn if idle), and suspends the subagent
// until the main agent decides via the subagent_permission_grant /
// subagent_permission_deny tools (registered only in the main agent's
// registry). On grant the subagent's tool call resumes as approved; on deny it
// fails with a "denied by the main agent" tool error. The user sees two system
// notices in the main chat (request + decision) and is never prompted.
//
// A safety timeout mirrors the PermissionGate: if the main agent does not
// decide within the configured approval window, the request resolves as 'deny'
// so a subagent can never hang forever on an unanswered escalation.

import { Agent } from './agent';
import {
  ApprovalDecision,
  SubagentPermissionRequest,
  Tool,
} from '../shared/types';

export interface SubagentPermDeps {
  /** Emit a UIEvent to the renderer. */
  emit: (e: import('../shared/types').RawUIEvent) => void;
  /** The main agent's display name (the decider, for the decision event). */
  mainAgentName: string;
  /** Resolve the deciding chat's main agent (undefined when not built). */
  getMainAgent: (chatId: string) => Agent | undefined;
  /** Post a persistent system notice to a chat (rendered dim in the UI). */
  postNotice: (chatId: string, text: string) => void;
  /** The approval window (ms) before an unanswered escalation auto-denies. */
  timeoutMs: () => number;
}

interface PendingEntry {
  request: SubagentPermissionRequest;
  resolve: (decision: 'allow' | 'deny') => void;
  timer: NodeJS.Timeout;
}

/** The pending-request registry + main-agent wake/notice plumbing. */
export class SubagentPermissionManager {
  private deps: SubagentPermDeps;
  private pending = new Map<string, PendingEntry>();

  constructor(deps: SubagentPermDeps) {
    this.deps = deps;
  }

  /** The number of unanswered escalations (for the emergency-stop path). */
  get pendingCount(): number {
    return this.pending.size;
  }

  /**
   * Register a subagent's gated-tool request and suspend until the main agent
   * decides. Emits `subagent-perm-request`, posts a system notice to the main
   * chat, and wakes the main agent (inbox if busy, turn if idle). Resolves
   * 'allow' | 'deny' — 'deny' also on timeout (the subagent then proceeds
   * without the tool; it is never hung).
   */
  request(req: SubagentPermissionRequest): Promise<'allow' | 'deny'> {
    return new Promise<'allow' | 'deny'>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(req.id)) return;
        this.pending.delete(req.id);
        this.deps.emit({ type: 'log', level: 'warn', message: `[subagent-perm] ${req.id} timed out — auto-denied` });
        this.postDecisionNotice(req, 'deny', '(no decision in time — auto-denied)');
        resolve('deny');
      }, this.deps.timeoutMs());
      timer.unref?.();
      this.pending.set(req.id, { request: req, resolve, timer });

      // The user sees the escalation as a system notice in the main chat.
      this.deps.postNotice(
        req.chatId,
        `🔐 Subagent "${req.subagentName}" requests permission to run ${req.toolName}. ` +
          'Waiting for the main agent\'s decision (grant or deny).'
      );
      this.deps.emit({ type: 'subagent-perm-request', chatId: req.chatId, request: req });

      // Wake the main agent: inbox nudge when it is mid-task, a turn when idle.
      const main = this.deps.getMainAgent(req.chatId);
      if (main) {
        const hint =
          `🔐 Subagent "${req.subagentName}" wants to run the gated tool "${req.toolName}". ` +
          `Its justification: ${req.justification || '(none given)'}. ` +
          `Decide NOW: call subagent_permission_grant(request_id="${req.id}") to allow it, ` +
          `or subagent_permission_deny(request_id="${req.id}", reason) to refuse. ` +
          'If you do not decide in time the request is auto-denied.';
        if (main.isRunning) {
          main.enqueueInboxMessage('harness', hint);
        } else {
          void main.runTurn(hint);
        }
      }
    });
  }

  /**
   * Resolve a pending escalation (from the grant/deny tools). Returns false
   * when the id is unknown (already decided, timed out, or never registered).
   */
  resolve(requestId: string, decision: 'allow' | 'deny', reason?: string): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    const req = entry.request;
    this.postDecisionNotice(req, decision, reason);
    this.deps.emit({
      type: 'subagent-perm-decision',
      chatId: req.chatId,
      requestId: req.id,
      decision,
      byAgent: this.deps.mainAgentName,
    });
    entry.resolve(decision);
    return true;
  }

  /** Resolve every pending escalation as 'deny' (emergency-stop / interrupt). */
  denyAll(): number {
    const ids = [...this.pending.keys()];
    for (const id of ids) this.resolve(id, 'deny', '(stopped by the user)');
    return ids.length;
  }

  /** The system notice posted to the main chat when a decision lands. */
  private postDecisionNotice(req: SubagentPermissionRequest, decision: 'allow' | 'deny', reason?: string): void {
    const verb = decision === 'allow' ? 'approved' : 'denied';
    this.deps.postNotice(
      req.chatId,
      `🔐 ${this.deps.mainAgentName} ${verb} "${req.subagentName}"'s request to run ${req.toolName}` +
        (reason ? ` — ${reason}` : '')
    );
  }
}

/**
 * Build the two main-agent decision tools. They are registered in the main
 * agent's registry only (SUBAGENT_DEFAULT_TOOLS excludes them, so subagents
 * cannot grant/deny their own escalations). Both are approval 'none' — the
 * gate they resolve is the escalation itself.
 */
export function createSubagentPermTools(manager: SubagentPermissionManager): {
  subagentPermGrantTool: Tool;
  subagentPermDenyTool: Tool;
} {
  const subagentPermGrantTool: Tool = {
    name: 'subagent_permission_grant',
    description:
      'Approves a pending subagent permission request so its gated tool call ' +
      'resumes. A request arrives as a system notice (🔐 …) and/or an inbox ' +
      'message naming the subagent, the tool, and the request_id. Call this with ' +
      'that request_id when you decide the subagent may run the tool.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: {
          type: 'string',
          description: 'The pending request id (from the 🔐 notice / inbox message).',
        },
      },
      required: ['request_id'],
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: { request_id?: string }): Promise<{ content: string; isError?: boolean }> {
      const id = (input?.request_id ?? '').trim();
      if (!id) return { content: 'Missing required argument: request_id.', isError: true };
      if (!manager.resolve(id, 'allow')) {
        return {
          content: `No pending subagent permission request with id "${id}" (it was already decided, timed out, or never existed).`,
          isError: true,
        };
      }
      return { content: `Granted. The subagent's tool call (${id}) is now running.` };
    },
  };

  const subagentPermDenyTool: Tool = {
    name: 'subagent_permission_deny',
    description:
      'Refuses a pending subagent permission request; the subagent\'s gated tool ' +
      'call fails with a "denied by the main agent" error and it must proceed ' +
      'without that tool. A request arrives as a system notice (🔐 …) and/or an ' +
      'inbox message naming the subagent, the tool, and the request_id.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: {
          type: 'string',
          description: 'The pending request id (from the 🔐 notice / inbox message).',
        },
        reason: {
          type: 'string',
          description: 'Optional short reason fed back to the subagent and shown in the chat.',
        },
      },
      required: ['request_id'],
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: { request_id?: string; reason?: string }): Promise<{ content: string; isError?: boolean }> {
      const id = (input?.request_id ?? '').trim();
      if (!id) return { content: 'Missing required argument: request_id.', isError: true };
      const reason = (input?.reason ?? '').trim() || undefined;
      if (!manager.resolve(id, 'deny', reason)) {
        return {
          content: `No pending subagent permission request with id "${id}" (it was already decided, timed out, or never existed).`,
          isError: true,
        };
      }
      return { content: `Denied. The subagent will proceed without that tool.` + (reason ? ` Reason given: ${reason}` : '') };
    },
  };

  return { subagentPermGrantTool, subagentPermDenyTool };
}

// Keep the ApprovalDecision import referenced for type parity with the gate's
// decision type (the manager maps it to its own 'allow' | 'deny' pair).
export type SubagentPermDecision = Extract<ApprovalDecision, 'allow' | 'deny'>;
