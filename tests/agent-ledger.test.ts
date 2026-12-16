// Agent + shared-ledger integration tests (plans/shared-context-ledger.md):
// threshold overflow → condense-largest-idle selection, queue-when-none-idle,
// overflow-error retry-once, and usage reporting through a mocked LLM.
//
// The Agent takes `llm` via deps (no module mocking needed); the heavy host
// deps (ledger/providers/attachments) are swapped via __setAgentDepsForTest.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent, __setAgentDepsForTest } from '../electron/main/agent';
import { ContextLedger } from '../electron/main/context-ledger';
import { ToolRegistry } from '../electron/main/registry';
import { estimateTokens } from '../electron/main/tokens';
import { AppConfig } from '../electron/main/config';
import { ChatMessage, RawUIEvent } from '../electron/shared/types';

/** Minimal StopFlag. */
class FakeStop {
  private flag = false;
  isSet(): boolean {
    return this.flag;
  }
  set(): void {
    this.flag = true;
  }
  clear(): void {
    this.flag = false;
  }
}

/** A config with tight ledger limits so tests do not need huge histories. */
function makeConfig(overrides?: Partial<AppConfig['context']>): AppConfig {
  return {
    llm: { baseUrl: 'http://x/v1', apiKey: '', model: 'test-model', contextWindow: 100000 },
    multiAgent: { maxActiveSpawnedChats: 3, depthLimit: 1, pingPongCap: 5, subagentMaxSteps: 15 },
    agent: { maxSteps: 5, toolTimeoutMs: 1000, approvalTimeoutMs: 1000 },
    chats: { openMode: 'most-recent' },
    skills: { enabled: true },
    context: {
      strategy: 'cascade',
      warnThreshold: 0.8,
      summarizeKeepRecent: 2,
      imageEvictKeepRecent: 4,
      imageLimit: { enabled: false, mode: 'count', value: 8 },
      poolTokens: 10000,
      condenseThreshold: 5000,
      reservedOutputTokens: 500,
      ...overrides,
    },
    emergency: { hotkey: '' },
    mcp: { servers: [], memoryServer: 'memory' },
    mcpHost: { enabled: false, port: 0 },
    ui: { thinkingDisplay: 'bubble' },
    speech: { stt: { provider: 'off' }, tts: { provider: 'off', autoRead: false } },
  } as AppConfig;
}

/** Mock LLM client: chat() returns queued responses or throws queued errors. */
function makeMockLlm(responses: Array<{ text?: string; usage?: any } | { error: any }>) {
  const calls: { messages: ChatMessage[]; tools: any[] }[] = [];
  let i = 0;
  const llm: any = {
    chatCalls: calls,
    async chat(messages: ChatMessage[], tools: any[], _signal: any, onDelta?: any, _onFirstToken?: any, _onThinking?: any, onUsage?: any) {
      calls.push({ messages, tools });
      const next = responses[i++];
      if (!next) throw new Error('mock llm: no more queued responses');
      if ('error' in next) throw next.error;
      // Simulate the usage chunk callback the real client fires.
      if (next.usage && onUsage) onUsage(next.usage);
      return { text: next.text ?? 'done', toolCalls: [], thinking: '', usage: next.usage };
    },
    async complete(_messages: ChatMessage[], _signal: any, onUsage?: any) {
      if (onUsage) onUsage({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
      return 'SUMMARY OF OLDER TURNS';
    },
  };
  return llm;
}

function makeAgent(opts: {
  ledger: ContextLedger;
  llm: any;
  chatId: string;
  config?: AppConfig;
  condenseOtherChat?: (chatId: string) => Promise<boolean>;
  isChatIdle?: (chatId: string) => boolean;
  events?: RawUIEvent[];
}): Agent {
  const registry = new ToolRegistry();
  const deps: any = {
    llm: opts.llm,
    registry,
    config: opts.config ?? makeConfig(),
    stop: new FakeStop(),
    emit: (e: RawUIEvent) => opts.events?.push(e),
    pty: {} as any,
    display: {} as any,
    buildSystemPrompt: async () => 'SYSTEM PROMPT',
    requestApproval: async () => 'deny' as const,
    chatId: () => opts.chatId,
    condenseOtherChat: opts.condenseOtherChat,
    isChatIdle: opts.isChatIdle,
  };
  return new Agent(deps);
}

/** Overflow error shaped like llama-server's 400 (status + message). */
function overflowError(size = 4096): any {
  const e: any = new Error(
    `request (99999 tokens) exceeds the available context size (${size} tokens), try increasing --ctx-size`
  );
  e.status = 400;
  return e;
}

test.beforeEach(() => {
  // Reset the injected host deps to a private ledger + inert providers.
  __setAgentDepsForTest({
    ledger: new ContextLedger(),
    getContextWindow: () => 100000,
    recordOverflowContextWindow: () => null,
    attachments: {} as any,
  });
});

test('agent: usage from the stream is reported into the ledger', async () => {
  const ledger = new ContextLedger();
  __setAgentDepsForTest({ ledger });
  const llm = makeMockLlm([{ text: 'hi', usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } }]);
  const agent = makeAgent({ ledger, llm, chatId: 'chatA' });
  await agent.runTask('hello');
  const e = ledger.entries().find((x) => x.chatId === 'chatA');
  assert.ok(e, 'ledger entry recorded');
  assert.equal(e!.totalTokens, 150);
  assert.equal(e!.promptTokens, 120);
});

test('agent: reservation is released after the request (no leak)', async () => {
  const ledger = new ContextLedger();
  __setAgentDepsForTest({ ledger });
  const llm = makeMockLlm([{ text: 'hi' }]);
  const agent = makeAgent({ ledger, llm, chatId: 'chatA' });
  await agent.runTask('hello');
  assert.equal(ledger.isInFlight('chatA'), false, 'reservation released');
});

test('agent: over threshold → condense largest idle chat, then proceed', async () => {
  const ledger = new ContextLedger();
  __setAgentDepsForTest({ ledger });
  // chatB holds most of the pool; chatA's own request would overflow.
  // (threshold 5000, reserved output 500: chatA's ~50-token request + 500
  // reserved + chatB's 4600 = 5150 > 5000 → condense pass.)
  ledger.report('chatB', { totalTokens: 4600, promptTokens: 4600 });
  const condensed: string[] = [];
  const llm = makeMockLlm([{ text: 'ok' }]);
  const agent = makeAgent({
    ledger,
    llm,
    chatId: 'chatA',
    condenseOtherChat: async (chatId) => {
      condensed.push(chatId);
      // Simulate the condense freeing chatB's tokens.
      ledger.report('chatB', { totalTokens: 500, promptTokens: 500 });
      return true;
    },
    isChatIdle: () => true,
  });
  await agent.runTask('hello');
  assert.deepEqual(condensed, ['chatB'], 'largest idle chat was condensed');
  assert.equal(llm.chatCalls.length, 1, 'request proceeded after condense');
});

test('agent: over threshold with nothing idle → queue notice, then proceed when space frees', async () => {
  const ledger = new ContextLedger();
  __setAgentDepsForTest({ ledger });
  ledger.report('chatB', { totalTokens: 4800, promptTokens: 4800 });
  const events: RawUIEvent[] = [];
  const llm = makeMockLlm([{ text: 'ok' }]);
  const agent = makeAgent({
    ledger,
    llm,
    chatId: 'chatA',
    config: makeConfig({ condenseThreshold: 5000, poolTokens: 10000 }),
    condenseOtherChat: async () => false, // nothing can be condensed
    isChatIdle: () => false, // and nothing is idle
    events,
  });
  // Free the pool from "another chat" shortly after the queue starts.
  const timer = setTimeout(() => ledger.report('chatB', { totalTokens: 100, promptTokens: 100 }), 400);
  await agent.runTask('hello');
  clearTimeout(timer);
  const notice = events.find(
    (e) => e.type === 'context-action' && String((e as any).action).includes('pool full')
  );
  assert.ok(notice, 'pool-full queue notice emitted');
  assert.equal(llm.chatCalls.length, 1, 'request proceeded after the pool freed');
});

test('agent: overflow 400 → force-condense + retry once', async () => {
  const ledger = new ContextLedger();
  __setAgentDepsForTest({ ledger });
  const llm = makeMockLlm([
    { error: overflowError() },
    { text: 'retried ok', usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } },
  ]);
  // Pre-load a long history so the force-condense actually frees something.
  const agent = makeAgent({ ledger, llm, chatId: 'chatA' });
  agent.loadHistory(
    Array.from({ length: 10 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as any,
      content: `turn ${i}: ${'z'.repeat(400)}`,
    }))
  );
  await agent.runTask('hello');
  assert.equal(llm.chatCalls.length, 2, 'retried exactly once after overflow');
  assert.equal(ledger.isInFlight('chatA'), false, 'reservation released after retry');
  const e = ledger.entries().find((x) => x.chatId === 'chatA');
  assert.ok(e && e.totalTokens === 110, 'retry usage recorded');
});

test('agent: overflow 400 twice → error surfaces, reservation released', async () => {
  const ledger = new ContextLedger();
  __setAgentDepsForTest({ ledger });
  const llm = makeMockLlm([{ error: overflowError() }, { error: overflowError() }]);
  const events: RawUIEvent[] = [];
  const agent = makeAgent({ ledger, llm, chatId: 'chatA', events });
  agent.loadHistory(
    Array.from({ length: 6 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as any,
      content: `turn ${i}: ${'z'.repeat(400)}`,
    }))
  );
  await agent.runTask('hello');
  assert.equal(llm.chatCalls.length, 2, 'no third attempt');
  assert.equal(ledger.isInFlight('chatA'), false);
  const done = events.find((e) => e.type === 'task-done');
  assert.ok(done && (done as any).reason === 'error', 'task finished with error');
});

test('agent: non-overflow errors are NOT retried', async () => {
  const ledger = new ContextLedger();
  __setAgentDepsForTest({ ledger });
  const boom: any = new Error('connection refused');
  boom.status = 502;
  const llm = makeMockLlm([{ error: boom }]);
  const agent = makeAgent({ ledger, llm, chatId: 'chatA' });
  await agent.runTask('hello');
  assert.equal(llm.chatCalls.length, 1, 'no retry for non-overflow errors');
  assert.equal(ledger.isInFlight('chatA'), false);
});

test('agent: condenseOnce() condenses an idle agent history in place', async () => {
  const ledger = new ContextLedger();
  __setAgentDepsForTest({ ledger });
  const llm = makeMockLlm([]);
  // forceCondense() forces the cascade past the CURRENT usage, so the
  // cascade's own target check (used > target) must be satisfiable: use a
  // config whose contextWindow is large enough that the forced target (the
  // condense threshold, 5000) is below max but above the history's usage.
  const agent = makeAgent({
    ledger,
    llm,
    chatId: 'chatB',
    config: makeConfig({ condenseThreshold: 5000, poolTokens: 10000 }),
  });
  // A system prompt + old turns. condenseOnce() forces the cascade past the
  // CURRENT usage (not the config threshold), so any history with enough old
  // turns to summarize shrinks: 20 × 500-char turns → summary + 2 kept.
  agent.loadHistory([
    { role: 'system', content: 'SYSTEM PROMPT' },
    ...Array.from({ length: 20 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as any,
      content: `turn ${i}: ${'w'.repeat(500)}`,
    })),
  ]);
  const before = estimateTokens(agent.getHistory());
  const ok = await agent.condenseOnce();
  assert.equal(ok, true);
  const after = estimateTokens(agent.getHistory());
  assert.ok(after < before, 'history shrank');
  assert.equal(agent.getHistory()[0].role, 'system', 'system prompt kept');
});