// Shared context-budget ledger tests (plans/shared-context-ledger.md).
// Pure logic — no mocks needed (node:test, zero deps).

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ContextLedger,
  isContextOverflowError,
  parseOverflowContextSize,
} from '../electron/main/context-ledger';

test('ledger: report() records total/prompt tokens', () => {
  const l = new ContextLedger();
  l.report('chatA', { promptTokens: 100, completionTokens: 50, totalTokens: 150 });
  const e = l.entries().find((x) => x.chatId === 'chatA');
  assert.ok(e);
  assert.equal(e.totalTokens, 150);
  assert.equal(e.promptTokens, 100);
  assert.ok(e.updatedAt > 0);
});

test('ledger: report() falls back to prompt+completion when total missing', () => {
  const l = new ContextLedger();
  l.report('chatA', { promptTokens: 100, completionTokens: 50 });
  assert.equal(l.entries()[0].totalTokens, 150);
});

test('ledger: reserve() projects other chats + in-flight + own input + reserved output', () => {
  const l = new ContextLedger();
  l.report('chatA', { totalTokens: 1000, promptTokens: 900 });
  l.report('chatB', { totalTokens: 2000, promptTokens: 1800 });
  // chatC reserves 500 input with 100 reserved output; chatB has an in-flight
  // reservation of 300 + 100.
  l.reserve('chatB', 300, { reservedOutputTokens: 100 });
  const budget = l.reserve('chatC', 500, {
    poolTokens: 262144,
    condenseThreshold: 220000,
    reservedOutputTokens: 100,
  });
  // otherChats = chatA(1000) + chatB entry(2000) = 3000. chatB's in-flight
  // reservation counts too (300 + 100), excluding chatC's own.
  assert.equal(budget.otherChatsTokens, 3000);
  assert.equal(budget.inFlightTokens, 400);
  assert.equal(budget.projected, 3000 + 400 + 500 + 100);
  assert.equal(budget.reservedOutput, 100);
});

test('ledger: reserve() excludes the requesting chat from otherChats/inFlight', () => {
  const l = new ContextLedger();
  l.report('chatA', { totalTokens: 1000 });
  // Re-reserve for chatA itself: its own entry + its own reservation are excluded.
  const b1 = l.reserve('chatA', 100, { reservedOutputTokens: 50 });
  assert.equal(b1.otherChatsTokens, 0);
  assert.equal(b1.inFlightTokens, 0);
  const b2 = l.reserve('chatA', 200, { reservedOutputTokens: 50 });
  assert.equal(b2.projected, 200 + 50);
});

test('ledger: release() drops the reservation; free() drops entry + reservation', () => {
  const l = new ContextLedger();
  l.report('chatA', { totalTokens: 1000 });
  l.reserve('chatA', 100);
  assert.equal(l.isInFlight('chatA'), true);
  l.release('chatA');
  assert.equal(l.isInFlight('chatA'), false);
  assert.equal(l.entries().length, 1);

  l.reserve('chatA', 100);
  l.free('chatA');
  assert.equal(l.isInFlight('chatA'), false);
  assert.equal(l.entries().length, 0);
});

test('ledger: sweep() drops stale in-flight reservations', () => {
  const l = new ContextLedger();
  l.reserve('chatA', 100);
  // Age the reservation past the TTL by reserving with a negative TTL window.
  const budget = l.reserve('chatB', 100, { reservationTtlMs: -1 });
  // chatA's stale reservation was swept before chatB's projection was built.
  assert.equal(budget.inFlightTokens, 0);
});

test('ledger: concurrent reserve() calls cannot both pass an over-budget check', () => {
  const l = new ContextLedger();
  const threshold = 1000;
  // Two agents reserve simultaneously; the first fits, the second sees the
  // first's reservation and is over budget (synchronous check+insert).
  const b1 = l.reserve('chatA', 600, { condenseThreshold: threshold, reservedOutputTokens: 100 });
  const b2 = l.reserve('chatB', 600, { condenseThreshold: threshold, reservedOutputTokens: 100 });
  assert.ok(b1.projected <= threshold);
  assert.ok(b2.projected > threshold);
});

test('isContextOverflowError: llama-server 400 message matches', () => {
  const e = {
    status: 400,
    message:
      'request (4390 tokens) exceeds the available context size (4096 tokens), try increasing --ctx-size',
  };
  assert.equal(isContextOverflowError(e), true);
});

test('isContextOverflowError: older/other provider phrasings match on 400', () => {
  assert.equal(
    isContextOverflowError({ status: 400, message: 'This model\'s maximum context length is 4097 tokens.' }),
    true
  );
  assert.equal(
    isContextOverflowError({ status: 400, message: 'Context length exceeded' }),
    true
  );
  // Nested error body (SDK-wrapped).
  assert.equal(
    isContextOverflowError({ error: { status: 400, message: 'exceeds the available context size' } }),
    true
  );
});

test('isContextOverflowError: auth/model/5xx errors do NOT match', () => {
  assert.equal(isContextOverflowError({ status: 401, message: 'exceeds the available context size' }), false);
  assert.equal(isContextOverflowError({ status: 400, message: 'model not found' }), false);
  assert.equal(isContextOverflowError({ status: 500, message: 'internal error' }), false);
  assert.equal(isContextOverflowError(new Error('boom')), false);
});

test('parseOverflowContextSize: extracts the server-named context size', () => {
  assert.equal(
    parseOverflowContextSize({
      status: 400,
      message: 'request (4390 tokens) exceeds the available context size (4096 tokens), try increasing --ctx-size',
    }),
    4096
  );
  assert.equal(parseOverflowContextSize({ message: 'no size here' }), null);
  assert.equal(parseOverflowContextSize(null), null);
});