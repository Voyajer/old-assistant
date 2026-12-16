// Terminal approval rework (spec §8): pending-approvals store tests.
//
// Covers: persistence across "restarts" (a fresh store instance re-reads the
// same file), the per-chat cap path, identical-retry dedup, one-time grants,
// expiry, and the defer-not-deny decision shape at the service level.

import { test } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import { PendingApprovalStore, canonicalArgsKey } from '../electron/main/pending-approvals';
import { Storage } from '../electron/main/storage';
import {
  TerminalApprovalService,
  ApprovalChatRuntime,
} from '../electron/main/terminal-approval';
import { CommandRuleStore } from '../electron/main/command-rules';

// Use a UNIQUE scratch directory per test so tests never collide (each test
// gets its own userData root; the store is lazy, so setting Storage.root
// before the first operation points it at the fresh directory).
function scratchDir(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pa-test-${tag}-`));
}

function freshStore(): PendingApprovalStore {
  // A brand-new instance (lazy load) — simulates an app restart.
  return new PendingApprovalStore();
}

test('pending store: add + get + resolve persists', () => {
  (Storage as any).root = scratchDir('persist');
  const store = freshStore();
  const rec = store.add({
    id: 'pa-1',
    chatId: 'chat-a',
    tool: 'terminal',
    args: { command: 'ls -la' },
    cwd: '/tmp',
    agentName: 'main',
    command: 'ls -la',
    proposedRules: [['ls']],
    alwaysPrompt: [false],
    status: 'pending',
  });
  assert.strictEqual(rec.status, 'pending');

  // A FRESH instance (restart) sees the record.
  const reloaded = freshStore();
  const got = reloaded.get('pa-1');
  assert.ok(got, 'record survives a restart');
  assert.strictEqual(got?.command, 'ls -la');
  assert.strictEqual(got?.status, 'pending');

  assert.ok(reloaded.resolve('pa-1', 'approved'));
  assert.strictEqual(freshStore().get('pa-1')?.status, 'approved');
});

test('pending store: atomic save leaves no .tmp file behind', () => {
  const dir = scratchDir('atomic');
  (Storage as any).root = dir;
  const store = freshStore();
  store.add({
    id: 'pa-atomic',
    chatId: 'chat-a',
    tool: 'terminal',
    args: { command: 'true' },
    agentName: 'main',
    proposedRules: [],
    status: 'pending',
  });
  const files = fs.readdirSync(dir);
  assert.ok(!files.some((f) => f.endsWith('.tmp')), 'no leftover tmp file');
  assert.ok(files.includes('pending-approvals.json'));
});

test('pending store: identical retry finds the existing pending request', () => {
  (Storage as any).root = scratchDir('dup');
  const store = freshStore();
  store.add({
    id: 'pa-dup',
    chatId: 'chat-a',
    tool: 'terminal',
    args: { command: 'git status' },
    cwd: '/tmp',
    agentName: 'main',
    proposedRules: [['git', 'status']],
    status: 'pending',
  });
  const dup = store.findPendingDuplicate('terminal', { command: 'git status' }, '/tmp');
  assert.ok(dup, 'identical call finds the pending request');
  assert.strictEqual(dup?.id, 'pa-dup');

  // Different args → no duplicate.
  const other = store.findPendingDuplicate('terminal', { command: 'git pull' }, '/tmp');
  assert.strictEqual(other, undefined);
});

test('pending store: canonicalArgsKey is order-stable', () => {
  (Storage as any).root = scratchDir('key');
  const a = canonicalArgsKey('terminal', { command: 'ls', session: 'main' }, '/tmp');
  const b = canonicalArgsKey('terminal', { session: 'main', command: 'ls' }, '/tmp');
  assert.strictEqual(a, b);
});

test('pending store: per-chat counting', () => {
  (Storage as any).root = scratchDir('count');
  const store = freshStore();
  store.add({ id: 'pa-x1', chatId: 'chat-a', tool: 'terminal', args: { command: 'a' }, agentName: 'main', proposedRules: [], status: 'pending' });
  store.add({ id: 'pa-x2', chatId: 'chat-a', tool: 'terminal', args: { command: 'b' }, agentName: 'main', proposedRules: [], status: 'pending' });
  store.add({ id: 'pa-x3', chatId: 'chat-b', tool: 'terminal', args: { command: 'c' }, agentName: 'main', proposedRules: [], status: 'pending' });
  assert.strictEqual(store.pendingCountForChat('chat-a'), 2);
  assert.strictEqual(store.pendingCountForChat('chat-b'), 1);
});

test('pending store: grants are single-use and exact-match', () => {
  (Storage as any).root = scratchDir('grant');
  const store = freshStore();
  store.grant('terminal', { command: 'ls' }, '/tmp', 'pa-g1');
  const consumed = store.consumeGrant('terminal', { command: 'ls' }, '/tmp');
  assert.ok(consumed, 'grant consumed');
  assert.strictEqual(store.consumeGrant('terminal', { command: 'ls' }, '/tmp'), undefined, 'single-use');
  assert.strictEqual(store.consumeGrant('terminal', { command: 'ls' }, '/other'), undefined, 'cwd must match');
});

test('pending store: denyAll resolves every pending request', () => {
  (Storage as any).root = scratchDir('denyall');
  const store = freshStore();
  store.add({ id: 'pa-d1', chatId: 'c', tool: 'terminal', args: { command: 'a' }, agentName: 'main', proposedRules: [], status: 'pending' });
  store.add({ id: 'pa-d2', chatId: 'c', tool: 'terminal', args: { command: 'b' }, agentName: 'main', proposedRules: [], status: 'pending' });
  assert.strictEqual(store.denyAll(), 2);
  assert.strictEqual(store.listPending().length, 0);
  assert.strictEqual(freshStore().get('pa-d1')?.status, 'denied');
});

test('pending store: expireOlderThan marks old requests expired', () => {
  const dir = scratchDir('expire');
  (Storage as any).root = dir;
  const store = freshStore();
  store.add({
    id: 'pa-old',
    chatId: 'c',
    tool: 'terminal',
    args: { command: 'a' },
    agentName: 'main',
    proposedRules: [],
    status: 'pending',
  });
  // Backdate the PERSISTED record past the cutoff (the store's copy is stale —
  // a restart re-reads the file, so edit the file and load a fresh store).
  const file = path.join(dir, 'pending-approvals.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.items[0].created = Date.now() - 25 * 3600_000;
  fs.writeFileSync(file, JSON.stringify(data));
  const reloaded = freshStore();
  const expired = reloaded.expireOlderThan(24);
  assert.deepStrictEqual(expired, ['pa-old']);
  assert.strictEqual(freshStore().get('pa-old')?.status, 'expired');
});

// --- Service-level: expiry DEFERS (never denies) — spec §6 ------------------------

function makeService(opts?: { maxPendingApprovals?: number; approvalOnTimeout?: 'defer' | 'deny' }) {
  // Each service gets its own scratch userData (isolated stores).
  (Storage as any).root = scratchDir('svc');
  const rules = new CommandRuleStore();
  const pending = new PendingApprovalStore();
  const events: any[] = [];
  const service = new TerminalApprovalService({
    rules,
    pending,
    emit: (e) => events.push(e),
    getConfig: () => ({
      approvalOnTimeout: opts?.approvalOnTimeout ?? 'defer',
      pendingExpiryHours: 24,
      maxPendingApprovals: opts?.maxPendingApprovals ?? 10,
    }),
  });
  return { service, rules, pending, events };
}

test('service: onExpire DEFERS the request (never denies) and saves it', () => {
  const { service, pending, events } = makeService();
  const decision = service.onExpire({
    id: 'req-1',
    kind: 'tool',
    call: {
      id: 'call-1',
      type: 'function',
      function: { name: 'terminal', arguments: JSON.stringify({ command: 'ls -la' }) },
    },
    summary: 'Run terminal',
    agentId: 'main',
    chatId: 'chat-a',
    terminalInfo: {
      command: 'ls -la',
      segments: ['ls -la'],
      proposedRules: [['ls']],
      alwaysPrompt: [false],
      unparseable: false,
    },
  });
  assert.ok(decision, 'defer mode returns a decision');
  assert.strictEqual(decision.decision, 'deny');
  assert.strictEqual(decision.outcome?.kind, 'deferred');
  assert.ok(decision.outcome?.message.startsWith('Deferred: waiting for the user to approve'));
  assert.ok(decision.outcome?.requestId);

  // The request was SAVED (survives restart) with the pending status.
  const rec = pending.get(decision.outcome!.requestId!);
  assert.ok(rec, 'deferred request is persisted');
  assert.strictEqual(rec?.status, 'pending');
  assert.strictEqual(rec?.command, 'ls -la');

  // The UIEvent was emitted for the pending request.
  assert.ok(
    events.some((e) => e.type === 'approval-pending'),
    'approval-pending UIEvent emitted'
  );
});

test('service: expiry under approvalOnTimeout=deny falls back to legacy deny', () => {
  const { service } = makeService({ approvalOnTimeout: 'deny' });
  const decision = service.onExpire({
    id: 'req-2',
    kind: 'tool',
    call: {
      id: 'call-2',
      type: 'function',
      function: { name: 'terminal', arguments: JSON.stringify({ command: 'ls' }) },
    },
    summary: 'Run terminal',
    agentId: 'main',
    chatId: 'chat-a',
  });
  // undefined = the gate applies its legacy auto-deny.
  assert.strictEqual(decision, undefined);
});

test('service: queue-full at the per-chat cap', () => {
  const { service, pending } = makeService({ maxPendingApprovals: 1 });
  pending.add({
    id: 'pa-cap',
    chatId: 'chat-a',
    tool: 'terminal',
    args: { command: 'already waiting' },
    agentName: 'main',
    proposedRules: [],
    status: 'pending',
  });
  const decision = service.onExpire({
    id: 'req-3',
    kind: 'tool',
    call: {
      id: 'call-3',
      type: 'function',
      function: { name: 'terminal', arguments: JSON.stringify({ command: 'another' }) },
    },
    summary: 'Run terminal',
    agentId: 'main',
    chatId: 'chat-a',
  });
  assert.strictEqual(decision?.outcome?.kind, 'queue-full');
  assert.strictEqual(decision?.outcome?.message, 'Deferred (queue full)');
  // Nothing new was saved.
  assert.strictEqual(pending.listPendingForChat('chat-a').length, 1);
});

test('service: identical call while pending returns the SAME deferred message (no new prompt)', () => {
  const { service, pending } = makeService();
  const args = { command: 'git status' };
  pending.add({
    id: 'pa-same',
    chatId: 'chat-a',
    tool: 'terminal',
    args,
    agentName: 'main',
    proposedRules: [['git', 'status']],
    status: 'pending',
  });
  const decision = service.preEvaluate({
    id: 'req-4',
    kind: 'tool',
    call: {
      id: 'call-4',
      type: 'function',
      function: { name: 'terminal', arguments: JSON.stringify(args) },
    },
    summary: 'Run terminal',
    agentId: 'main',
    chatId: 'chat-a',
  });
  assert.strictEqual(decision?.outcome?.kind, 'deferred');
  assert.strictEqual(decision?.outcome?.requestId, 'pa-same');
  // No second record was created.
  assert.strictEqual(pending.listPendingForChat('chat-a').length, 1);
});

test('service: NEVER rule blocks without a prompt (preEvaluate)', () => {
  const { service, rules } = makeService();
  rules.add({ tool: 'terminal', type: 'never', tokens: ['dd'] });
  const decision = service.preEvaluate({
    id: 'req-5',
    kind: 'tool',
    call: {
      id: 'call-5',
      type: 'function',
      function: { name: 'terminal', arguments: JSON.stringify({ command: 'sudo dd if=/dev/zero of=/dev/sda' }) },
    },
    summary: 'Run terminal',
    agentId: 'main',
    chatId: 'chat-a',
  });
  assert.strictEqual(decision?.outcome?.kind, 'blocked');
  assert.ok(decision?.outcome?.message.startsWith('Blocked by a user rule: dd.'));
});

test('service: all-always-approved resolves allow without a prompt', () => {
  const { service, rules } = makeService();
  rules.add({ tool: 'terminal', type: 'always', tokens: ['ls'] });
  const decision = service.preEvaluate({
    id: 'req-6',
    kind: 'tool',
    call: {
      id: 'call-6',
      type: 'function',
      function: { name: 'terminal', arguments: JSON.stringify({ command: 'ls' }) },
    },
    summary: 'Run terminal',
    agentId: 'main',
    chatId: 'chat-a',
  });
  assert.strictEqual(decision?.decision, 'allow');
  assert.strictEqual(decision?.outcome, undefined);
});

test('service: resolveDeferred allow grants + wakes the chat', () => {
  const { service, pending } = makeService();
  const wakes: string[] = [];
  const runtime: ApprovalChatRuntime = {
    busy: true,
    deliverInbox: (_from, text) => wakes.push(text),
    runTask: () => {},
  };
  // Re-create the service with a runtime resolver.
  const rules = new CommandRuleStore();
  const svc2 = new TerminalApprovalService({
    rules,
    pending,
    emit: () => {},
    getConfig: () => ({ approvalOnTimeout: 'defer', pendingExpiryHours: 24, maxPendingApprovals: 10 }),
    getRuntime: () => runtime,
  });
  pending.add({
    id: 'pa-wake',
    chatId: 'chat-a',
    tool: 'terminal',
    args: { command: 'ls' },
    agentName: 'main',
    proposedRules: [['ls']],
    status: 'pending',
  });
  assert.ok(svc2.resolveDeferred('pa-wake', 'allow'));
  assert.strictEqual(pending.get('pa-wake')?.status, 'approved');
  assert.ok(
    wakes.some((t) => t.includes('Request pa-wake was approved. Re-issue the call.')),
    'chat woken with the re-issue instruction'
  );
  // The grant was recorded for the exact call.
  assert.ok(pending.consumeGrant('terminal', { command: 'ls' }, undefined));
  void service;
});