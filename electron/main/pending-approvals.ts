// Pending-approvals store for the terminal approval rework (spec section 6).
//
// When a permission prompt's countdown EXPIRES with no answer, the request is
// NOT denied — it is DEFERRED: saved here (`<userData>/pending-approvals.json`)
// so it survives an app restart, and the agent gets a "deferred" tool result
// telling it to continue other work. The user can answer later from the pending
// UI; the answer wakes the chat.
//
// Writes are ATOMIC (tmp + rename) so a crash mid-write can never truncate the
// file. Requests are capped PER CHAT (config.agent.maxPendingApprovals); at the
// cap a new deferral returns "Deferred (queue full)". An identical in-flight
// call (same tool+args+cwd) never creates a second prompt / second record.
//
// A one-time GRANT is recorded when the user approves (Allow/Always) a deferred
// request: the agent re-issues the call, the grant is consumed, and the tool
// runs. The queued command is NEVER run by the store itself (system state may
// have changed since the deferral).

import * as fs from 'fs';
import * as path from 'path';
import { Storage } from './storage';

/** The lifecycle status of a pending (deferred) approval. */
export type PendingApprovalStatus = 'pending' | 'approved' | 'denied' | 'blocked' | 'expired';

/** A persisted deferred approval request. */
export interface PendingApproval {
  /** Unique id (also the correlation id used to resolve / re-issue). */
  id: string;
  /** The chat that owns the request (the cap is per-chat). */
  chatId: string;
  /** The tool name (e.g. 'terminal'). */
  tool: string;
  /** The parsed tool arguments (command, session, …). */
  args: Record<string, unknown>;
  /** The working directory the command would run in (grant matching). */
  cwd?: string;
  /** The requesting agent's display name. */
  agentName: string;
  /** The full command string (terminal) — for display + identical-retry match. */
  command?: string;
  /** One proposed ALWAYS rule per segment (shown editable in the UI). */
  proposedRules: string[][];
  /** Per segment: true when it is in the always-prompt list (no Always rule possible). */
  alwaysPrompt?: boolean[];
  /** Epoch ms when the request was created (deferred). */
  created: number;
  /** Current lifecycle status. */
  status: PendingApprovalStatus;
  /** Optional reason (deny reason / never-rule reason / 'expired'). */
  reason?: string;
  /** Epoch ms when the request was resolved (answered or expired). */
  resolvedAt?: number;
}

/** A one-time grant: consume-once permission to run an exact tool call. */
export interface OneTimeGrant {
  tool: string;
  /** Canonical JSON of the args (order-stable) — matched exactly. */
  argsKey: string;
  cwd?: string;
  /** The request id that produced this grant (for tracing). */
  requestId: string;
  created: number;
}

const FILE = 'pending-approvals.json';

/**
 * The persisted pending-approvals store. Owns `<userData>/pending-approvals.json`
 * (atomic writes), the per-chat cap, identical-retry dedup, and the one-time
 * grant table. Safe to construct under `node --test` (the electron stub points
 * Storage.root at a temp dir).
 */
export class PendingApprovalStore {
  private items: PendingApproval[] = [];
  private grants: OneTimeGrant[] = [];
  private loaded = false;
  private counter = 0;

  private get file(): string {
    return path.join(Storage.root, FILE);
  }

  /** Load (once) the persisted requests + grants. */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      fs.mkdirSync(Storage.root, { recursive: true });
      if (fs.existsSync(this.file)) {
        const raw = fs.readFileSync(this.file, 'utf8');
        const data = JSON.parse(raw) as { items?: PendingApproval[]; grants?: OneTimeGrant[] };
        if (Array.isArray(data.items)) {
          this.items = data.items.filter((i) => i && typeof i.id === 'string');
        }
        if (Array.isArray(data.grants)) {
          this.grants = data.grants.filter((g) => g && typeof g.tool === 'string');
        }
      }
    } catch (e) {
      console.warn('[pending-approvals] could not load:', (e as Error).message);
    }
  }

  /** All pending (status 'pending') requests, oldest first. */
  listPending(): PendingApproval[] {
    this.ensureLoaded();
    return this.items.filter((i) => i.status === 'pending');
  }

  /** All requests (any status) — for the UI / inspection. */
  listAll(): PendingApproval[] {
    this.ensureLoaded();
    return this.items.map((i) => ({ ...i }));
  }

  /** The pending requests for one chat (the cap is per-chat). */
  listPendingForChat(chatId: string): PendingApproval[] {
    return this.listPending().filter((i) => i.chatId === chatId);
  }

  /** Get a request by id (any status), or undefined. */
  get(id: string): PendingApproval | undefined {
    this.ensureLoaded();
    const it = this.items.find((i) => i.id === id);
    return it ? { ...it } : undefined;
  }

  /**
   * Find an existing PENDING request that matches an identical call
   * (same tool + args + cwd). Used so a repeated call while deferred returns
   * the SAME request instead of creating a second prompt.
   */
  findPendingDuplicate(tool: string, args: Record<string, unknown>, cwd?: string): PendingApproval | undefined {
    const key = canonicalArgsKey(tool, args, cwd);
    return this.listPending().find((i) => canonicalArgsKey(i.tool, i.args, i.cwd) === key);
  }

  /**
   * The number of pending requests for a chat. The cap check is done by the
   * caller (it needs config.agent.maxPendingApprovals).
   */
  pendingCountForChat(chatId: string): number {
    return this.listPendingForChat(chatId).length;
  }

  /**
   * Add a deferred request. Returns the stored record. The caller is
   * responsible for the per-chat cap check (this store does not read config).
   */
  add(req: Omit<PendingApproval, 'created' | 'status'> & { status?: PendingApprovalStatus }): PendingApproval {
    this.ensureLoaded();
    const id = req.id || this.nextId();
    const record: PendingApproval = {
      ...req,
      id,
      created: Date.now(),
      status: req.status ?? 'pending',
    };
    this.items.push(record);
    this.save();
    return { ...record };
  }

  /**
   * Resolve a pending request (user answered, or it expired). Sets the status +
   * optional reason + resolvedAt. Returns true when a 'pending' request was
   * resolved.
   */
  resolve(id: string, status: PendingApprovalStatus, reason?: string): boolean {
    this.ensureLoaded();
    const it = this.items.find((i) => i.id === id);
    if (!it || it.status !== 'pending') return false;
    it.status = status;
    if (reason !== undefined) it.reason = reason;
    it.resolvedAt = Date.now();
    this.save();
    return true;
  }

  /** Remove a request entirely (used when a resolved record is cleaned up). */
  remove(id: string): boolean {
    this.ensureLoaded();
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx === -1) return false;
    this.items.splice(idx, 1);
    this.save();
    return true;
  }

  /**
   * Resolve EVERY pending request as denied (emergency stop / interrupt-and-
   * run). Returns the number resolved.
   */
  denyAll(): number {
    this.ensureLoaded();
    let n = 0;
    for (const it of this.items) {
      if (it.status === 'pending') {
        it.status = 'denied';
        it.reason = '(stopped by the user)';
        it.resolvedAt = Date.now();
        n += 1;
      }
    }
    if (n > 0) this.save();
    return n;
  }

  /**
   * Mark expired requests (created more than `hoursAgo` hours ago) as expired.
   * Returns the ids that were expired (so the caller can notify the agent).
   */
  expireOlderThan(hoursAgo: number): string[] {
    this.ensureLoaded();
    const cutoff = Date.now() - hoursAgo * 3600_000;
    const expired: string[] = [];
    for (const it of this.items) {
      if (it.status === 'pending' && it.created < cutoff) {
        it.status = 'expired';
        it.reason = 'expired';
        it.resolvedAt = Date.now();
        expired.push(it.id);
      }
    }
    if (expired.length > 0) this.save();
    return expired;
  }

  // --- One-time grants ------------------------------------------------------

  /** Record a one-time grant (consumed by the next matching call). */
  grant(tool: string, args: Record<string, unknown>, cwd: string | undefined, requestId: string): void {
    this.ensureLoaded();
    this.grants.push({
      tool,
      argsKey: canonicalArgsKey(tool, args, cwd),
      cwd,
      requestId,
      created: Date.now(),
    });
    this.save();
  }

  /**
   * Consume a one-time grant if one matches (tool+args+cwd). Returns the grant
   * when consumed, else undefined. Grants are single-use.
   */
  consumeGrant(tool: string, args: Record<string, unknown>, cwd?: string): OneTimeGrant | undefined {
    this.ensureLoaded();
    const key = canonicalArgsKey(tool, args, cwd);
    const idx = this.grants.findIndex((g) => g.argsKey === key);
    if (idx === -1) return undefined;
    const [g] = this.grants.splice(idx, 1);
    this.save();
    return g;
  }

  /** The live grants (for inspection). */
  listGrants(): OneTimeGrant[] {
    this.ensureLoaded();
    return this.grants.map((g) => ({ ...g }));
  }

  private nextId(): string {
    this.counter += 1;
    return `pa-${Date.now().toString(36)}-${this.counter}-${Math.random().toString(36).slice(2, 8)}`;
  }

  /** Persist (atomic tmp+rename). */
  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ items: this.items, grants: this.grants }, null, 2) + '\n',
        'utf8'
      );
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.warn('[pending-approvals] could not save:', (e as Error).message);
    }
  }
}

/**
 * A stable key for a tool call (tool + args + cwd) used for identical-retry
 * dedup and one-time-grant matching. Arg keys are sorted so {a,b} === {b,a}.
 */
export function canonicalArgsKey(tool: string, args: Record<string, unknown>, cwd?: string): string {
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(args).sort()) sorted[k] = args[k];
  return JSON.stringify({ tool, args: sorted, cwd: cwd ?? null });
}