// ContextManager cascade tests (plans/shared-context-ledger.md §3.3):
// forced-target condense, transcript cap, and the tool-call-never-split
// invariant (existing cascade behavior, reused — not duplicated).

import test from 'node:test';
import assert from 'node:assert/strict';
import { ContextManager, SUMMARIZE_PROMPT } from '../electron/main/context-manager';
import { estimateTokens, estimateMessageTokens } from '../electron/main/tokens';
import { ChatMessage } from '../electron/shared/types';

/** Build a transcript-ish message list: system + N user/assistant pairs. */
function makeMessages(pairs: number, charsPerMessage = 400): ChatMessage[] {
  const msgs: ChatMessage[] = [{ role: 'system', content: 'You are a test assistant.' }];
  for (let i = 0; i < pairs; i++) {
    msgs.push({ role: 'user', content: `user turn ${i}: ${'x'.repeat(charsPerMessage)}` });
    msgs.push({ role: 'assistant', content: `assistant turn ${i}: ${'y'.repeat(charsPerMessage)}` });
  }
  return msgs;
}

test('capTranscript: keeps newest turns up to the cap and marks omitted history', () => {
  const cm = new ContextManager();
  const msgs = makeMessages(20);
  const cap = 500; // ~ a couple of messages at 4 chars/token
  const transcript = cm.capTranscript(msgs, cap);
  assert.ok(transcript.includes('[…older history omitted]'));
  // The newest message must be present; the oldest must not.
  assert.ok(transcript.includes('assistant turn 19'));
  assert.ok(!transcript.includes('user turn 0:'));
  // The kept part must fit the cap (marker excluded from the estimate).
  const kept = transcript.replace('[…older history omitted]\n', '');
  assert.ok(estimateTokens([{ role: 'user', content: kept }]) <= cap + 64);
});

test('capTranscript: no marker when everything fits', () => {
  const cm = new ContextManager();
  const msgs = makeMessages(2);
  const transcript = cm.capTranscript(msgs, 100000);
  assert.ok(!transcript.includes('[…older history omitted]'));
  assert.ok(transcript.includes('user turn 0:'));
});

test('manage(): forcedTarget condenses even when under the warn threshold', async () => {
  const cm = new ContextManager();
  const msgs = makeMessages(10);
  const used = estimateTokens(msgs);
  const max = used * 10; // warn threshold would NOT act (used << max*0.8)
  const result = await cm.manage(msgs, used, max, 'cascade', {
    warnThreshold: 0.8,
    summarizeKeepRecent: 2,
    imageEvictKeepRecent: 4,
    forcedTarget: used - 1, // force: target below current usage
    summarize: async () => 'SUMMARY OF OLD TURNS',
  });
  assert.notEqual(result.action, 'none');
  assert.ok(result.freed > 0);
  // The summary message replaced the old turns.
  assert.ok(result.messages.some((m) => String(m.content).includes('SUMMARY OF OLD TURNS')));
  // System prompt kept at index 0.
  assert.equal(result.messages[0].role, 'system');
});

test('manage(): summarize transcript is capped so the summary request cannot overflow', async () => {
  const cm = new ContextManager();
  const msgs = makeMessages(30, 2000); // huge old turns
  const used = estimateTokens(msgs);
  let seenTranscript = '';
  await cm.manage(msgs, used, used * 100, 'summarize', {
    warnThreshold: 0.8,
    summarizeKeepRecent: 2,
    imageEvictKeepRecent: 4,
    forcedTarget: used - 1,
    transcriptCapTokens: 1000,
    summarize: async (transcript) => {
      seenTranscript = transcript;
      return 'SHORT SUMMARY';
    },
  });
  assert.ok(seenTranscript.length > 0);
  // The transcript sent to the summarizer must respect the cap (+ marker slack).
  assert.ok(
    estimateTokens([{ role: 'user', content: seenTranscript }]) <= 1000 + 64,
    `transcript estimate ${estimateTokens([{ role: 'user', content: seenTranscript }])} exceeds cap`
  );
});

test('cascade never splits an assistant tool call from its tool results (summarize boundary)', async () => {
  const cm = new ContextManager();
  const msgs: ChatMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'old question ' + 'a'.repeat(2000) },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'doThing', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'tool result ' + 'b'.repeat(2000) },
    { role: 'user', content: 'recent question ' + 'c'.repeat(2000) },
    { role: 'assistant', content: 'recent answer ' + 'd'.repeat(2000) },
    { role: 'user', content: 'newest ' + 'e'.repeat(2000) },
  ];
  const used = estimateTokens(msgs);
  const result = await cm.manage(msgs, used, used * 10, 'summarize', {
    warnThreshold: 0.8,
    summarizeKeepRecent: 1, // boundary would land ON the tool message → must back off
    imageEvictKeepRecent: 4,
    forcedTarget: used - 1,
    summarize: async () => 'SUMMARY',
  });
  // Invariant: every tool message in the result has its assistant tool-call
  // message still present (no orphan tool results, no split pairs).
  const callIds = new Set<string>();
  for (const m of result.messages) {
    if (m.role === 'assistant' && m.tool_calls) {
      for (const tc of m.tool_calls) callIds.add(tc.id);
    }
  }
  for (const m of result.messages) {
    if (m.role === 'tool') {
      assert.ok(
        m.tool_call_id && callIds.has(m.tool_call_id),
        `orphan tool result ${m.tool_call_id} — tool call was split from its result`
      );
    }
  }
});

test('cascade never splits tool calls when truncating (group drop)', async () => {
  const cm = new ContextManager();
  const msgs: ChatMessage[] = [
    { role: 'system', content: 'sys' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'doThing', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'result ' + 'b'.repeat(4000) },
    { role: 'user', content: 'keep me ' + 'c'.repeat(100) },
  ];
  const used = estimateTokens(msgs);
  const result = await cm.manage(msgs, used, used, 'truncate', {
    warnThreshold: 0.8,
    summarizeKeepRecent: 6,
    imageEvictKeepRecent: 4,
    forcedTarget: used - 1,
  });
  const callIds = new Set<string>();
  for (const m of result.messages) {
    if (m.role === 'assistant' && m.tool_calls) {
      for (const tc of m.tool_calls) callIds.add(tc.id);
    }
  }
  for (const m of result.messages) {
    if (m.role === 'tool') {
      assert.ok(m.tool_call_id && callIds.has(m.tool_call_id), 'orphan tool result after truncate');
    }
  }
  // The system prompt and the trailing user message survive.
  assert.equal(result.messages[0].role, 'system');
  assert.ok(result.messages.some((m) => String(m.content).includes('keep me')));
});