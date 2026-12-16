// llm.ts usage-capture tests (plans/shared-context-ledger.md §3.4): the final
// usage-only chunk (no choices/delta) must be captured BEFORE the no-delta
// guard, and stream_options include_usage must be requested. The OpenAI SDK
// boundary is mocked by swapping the client's chat.completions.create.

import test from 'node:test';
import assert from 'node:assert/strict';
import { LLMClient, normalizeUsage } from '../electron/main/llm';
import { AppConfig } from '../electron/main/config';
import { ChatMessage } from '../electron/shared/types';

function makeConfig(): AppConfig {
  return {
    llm: { baseUrl: 'http://localhost:8888/v1', apiKey: 'unsloth', model: 'Qwen3.8-27B', provider: 'unsloth' },
    multiAgent: { maxActiveSpawnedChats: 3, depthLimit: 1, pingPongCap: 5, subagentMaxSteps: 15 },
    agent: { maxSteps: 5, toolTimeoutMs: 1000, approvalTimeoutMs: 1000 },
    chats: { openMode: 'most-recent' },
    skills: { enabled: true },
    context: {
      strategy: 'cascade',
      warnThreshold: 0.8,
      summarizeKeepRecent: 6,
      imageEvictKeepRecent: 4,
      imageLimit: { enabled: false, mode: 'count', value: 8 },
    },
    emergency: { hotkey: '' },
    mcp: { servers: [], memoryServer: 'memory' },
    mcpHost: { enabled: false, port: 0 },
    ui: { thinkingDisplay: 'bubble' },
    speech: { stt: { provider: 'off' }, tts: { provider: 'off', autoRead: false } },
  } as AppConfig;
}

/** Replace the SDK client with a mock that records the request body.
 *  NOTE: chat()/complete() call refresh() (applyConfig) first, which
 *  REBUILDS this.client — so the mock must survive that rebuild. We stub
 *  applyConfig on the instance to a no-op after installing the mock. */
function mockClient(client: LLMClient, create: (body: any, opts?: any) => any): { bodies: any[] } {
  const bodies: any[] = [];
  const wrapped = async (body: any, opts?: any) => {
    bodies.push(body);
    return create(body, opts);
  };
  (client as any).client = {
    chat: { completions: { create: wrapped } },
  };
  // refresh() → applyConfig() would replace the mock with a real OpenAI
  // client; no-op it so the mock survives (the config is static in tests).
  (client as any).applyConfig = () => {};
  return { bodies };
}

/** A fake async-iterable chunk stream (llama-server usage-chunk shape). */
async function* fakeStream(chunks: any[]) {
  for (const c of chunks) yield c;
}

test('normalizeUsage maps snake_case usage onto the ledger shape', () => {
  assert.deepEqual(normalizeUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }), {
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
  });
  assert.equal(normalizeUsage(undefined), undefined);
});

test('chat(): requests stream_options include_usage and captures the usage chunk', async () => {
  const client = new LLMClient(makeConfig());
  const { bodies } = mockClient(client, () =>
    fakeStream([
      { choices: [{ delta: { content: 'Hello' } }] },
      { choices: [{ delta: { content: ' world' } }] },
      // The final usage-only chunk: no choices, no delta.
      {
        choices: [],
        usage: { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 },
      },
    ])
  );
  const usageSeen: any[] = [];
  const res = await client.chat(
    [{ role: 'user', content: 'hi' }] as ChatMessage[],
    [],
    new AbortController().signal,
    undefined,
    undefined,
    undefined,
    (u) => usageSeen.push(u)
  );
  assert.equal(bodies.length, 1);
  assert.deepEqual(bodies[0].stream_options, { include_usage: true }, 'stream_options requested');
  assert.equal(res.text, 'Hello world');
  assert.deepEqual(res.usage, { promptTokens: 42, completionTokens: 7, totalTokens: 49 });
  assert.equal(usageSeen.length, 1, 'onUsage fired for the usage chunk');
  assert.equal(usageSeen[0].total_tokens, 49);
});

test('chat(): works when the provider emits no usage chunk', async () => {
  const client = new LLMClient(makeConfig());
  mockClient(client, () =>
    fakeStream([{ choices: [{ delta: { content: 'ok' } }] }])
  );
  const res = await client.chat(
    [{ role: 'user', content: 'hi' }] as ChatMessage[],
    [],
    new AbortController().signal
  );
  assert.equal(res.text, 'ok');
  assert.equal(res.usage, undefined);
});

test('complete(): reports usage via the optional onUsage callback', async () => {
  const client = new LLMClient(makeConfig());
  mockClient(client, () => ({
    choices: [{ message: { content: 'summary text' } }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  }));
  const seen: any[] = [];
  const text = await client.complete(
    [{ role: 'user', content: 'summarize' }] as ChatMessage[],
    new AbortController().signal,
    (u) => seen.push(u)
  );
  assert.equal(text, 'summary text');
  assert.deepEqual(seen[0], { promptTokens: 100, completionTokens: 20, totalTokens: 120 });
});

test('complete(): callers that do not pass onUsage are unaffected', async () => {
  const client = new LLMClient(makeConfig());
  mockClient(client, () => ({
    choices: [{ message: { content: 'summary' } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }));
  const text = await client.complete(
    [{ role: 'user', content: 'x' }] as ChatMessage[],
    new AbortController().signal
  );
  assert.equal(text, 'summary');
});