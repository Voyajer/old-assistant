import OpenAI from 'openai';
import { AppConfig } from './config';
import { resolveLlmConfig } from './providers';
import { ChatMessage, SamplingParams, Tool, ToolCall } from '../shared/types';

export interface LLMResponse {
  text: string;
  toolCalls: ToolCall[];
  /**
   * Phase 3 (Part C): the full reasoning/thinking text of the turn, captured
   * from `reasoning_content`/`reasoning` stream deltas (thinking models).
   * Returned for storage/display only — it is NOT fed back into the
   * conversation history (some providers reject it).
   */
  thinking: string;
  /**
   * Shared context-budget ledger (plans/shared-context-ledger.md): the real
   * token usage of this request, from the stream's final usage chunk (or the
   * non-streaming response). Undefined when the provider does not report it.
   */
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
}

/** Raw usage shape from the OpenAI SDK / llama-server usage chunk. */
export interface LLMUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

/** Map the provider's raw usage chunk onto the ledger's report shape. */
export function normalizeUsage(u?: LLMUsage | null): LLMResponse['usage'] | undefined {
  if (!u) return undefined;
  return {
    promptTokens: u.prompt_tokens,
    completionTokens: u.completion_tokens,
    totalTokens: u.total_tokens,
  };
}

/**
 * Multi-agent (agent pool): per-agent overrides for an LLMClient. When
 * provided (to the constructor), they take precedence over the global config
 * for the model and the sampling params, so a subagent can run on a different
 * model with a different temperature/top_p (its AgentDefinition's model +
 * sampling preset). The endpoint/credentials still come from the global config
 * (a subagent uses the same provider as the main agent). When omitted, the
 * client behaves exactly as before (the no-override path is unchanged).
 */
export interface LLMOverrides {
  /** Model name override (the agent's AgentDefinition.model). */
  model?: string;
  /** Sampling params override (the agent's resolved sampling preset). */
  sampling?: SamplingParams;
}

export class LLMClient {
  // Assigned in applyConfig() (called from the constructor and before every
  // request). The definite-assignment assertion tells strict mode this.
  private client!: OpenAI;
  private model!: string;
  /**
   * Phase 2: LLM sampling parameters, resolved from the config.
   * Each is optional — `chat()` only includes the ones that are set in the
   * request body, so providers that don't support a given param are not
   * broken.
   */
  private temperature?: number;
  private presencePenalty?: number;
  private frequencyPenalty?: number;
  private maxTokens?: number;
  private topP?: number;
  /**
   * Phase 2: a getter for the FRESH config. When provided, the
   * client re-resolves the endpoint/credentials/sampling params on every
   * call so changes made in the settings window (model, baseUrl, apiKey,
   * temperature, …) apply live without a restart. When omitted, the
   * constructor's config snapshot is used.
   */
  private getConfig: () => AppConfig;
  /**
   * Multi-agent (agent pool): per-agent overrides (model + sampling preset),
   * applied in applyConfig() after the base config is resolved. Undefined for
   * the main agent (the no-override path is byte-identical to before).
   */
  private overrides?: LLMOverrides;

  constructor(cfg: AppConfig, getConfig?: () => AppConfig, overrides?: LLMOverrides) {
    this.getConfig = getConfig ?? (() => cfg);
    this.overrides = overrides;
    this.applyConfig(this.getConfig());
  }

  /**
   * (Re)resolve the effective LLM config (provider preset defaults, dummy
   * keys for local providers, sampling params) and update the client. Called
   * at construction and before every request (Phase 2) so live
   * config changes are picked up.
   */
  private applyConfig(cfg: AppConfig): void {
    // Phase 3 (Part A): use the resolved config (provider preset defaults,
    // dummy keys for local providers, effective context window).
    const resolved = resolveLlmConfig(cfg);
    this.client = new OpenAI({
      baseURL: resolved.baseUrl,
      apiKey: resolved.apiKey,
      // Shared context-budget ledger work: bound hangs are a real problem —
      // cap the request timeout and let the SDK retry a transient failure once
      // instead of hanging indefinitely.
      timeout: 120000,
      maxRetries: 1,
    });
    this.model = resolved.model;
    // Phase 2: capture the sampling params (only the ones set).
    this.temperature = resolved.temperature;
    this.presencePenalty = resolved.presencePenalty;
    this.frequencyPenalty = resolved.frequencyPenalty;
    this.maxTokens = resolved.maxTokens;
    this.topP = resolved.topP;
    // Multi-agent (agent pool): apply per-agent overrides (model + sampling
    // preset) on top of the resolved base config. Only the fields that are
    // actually set override the base — the rest keep the global config value.
    // When no overrides are provided (the main agent) this is a no-op, so the
    // no-override path is byte-identical to before.
    if (this.overrides) {
      if (this.overrides.model) this.model = this.overrides.model;
      const s = this.overrides.sampling;
      if (s) {
        if (typeof s.temperature === 'number') this.temperature = s.temperature;
        if (typeof s.topP === 'number') this.topP = s.topP;
        if (typeof s.presencePenalty === 'number') this.presencePenalty = s.presencePenalty;
        if (typeof s.frequencyPenalty === 'number') this.frequencyPenalty = s.frequencyPenalty;
        if (typeof s.maxTokens === 'number') this.maxTokens = s.maxTokens;
      }
    }
  }

  /** Re-resolve from the fresh config (no-op when the config is unchanged). */
  private refresh(): void {
    this.applyConfig(this.getConfig());
  }

  /**
   * Phase 2: the sampling params for the request body — only the
   * ones that are set (so providers that don't support them are not broken).
   */
  private samplingParams(): Record<string, number> {
    const body: Record<string, number> = {};
    if (this.temperature != null) body.temperature = this.temperature;
    if (this.presencePenalty != null) body.presencePenalty = this.presencePenalty;
    if (this.frequencyPenalty != null) body.frequencyPenalty = this.frequencyPenalty;
    if (this.maxTokens != null) body.max_tokens = this.maxTokens;
    if (this.topP != null) body.top_p = this.topP;
    return body;
  }

  /**
   * One chat completion with optional tool calls. Streams text deltas via onDelta.
   * onFirstToken (if provided) is called once with the time-to-first-token in ms
   * (from when the request was sent to when the first content delta arrived).
   * onThinking (if provided) is called with each reasoning/thinking delta
   * (Phase 3, Part C) as it streams in.
   */
  async chat(
    messages: ChatMessage[],
    tools: Tool[],
    signal: AbortSignal,
    onDelta?: (text: string) => void,
    onFirstToken?: (ms: number) => void,
    onThinking?: (text: string) => void,
    onUsage?: (usage: LLMUsage) => void
  ): Promise<LLMResponse> {
    // Phase 2: pick up any live config changes (model, endpoint,
    // sampling params) before building the request.
    this.refresh();
    const openaiTools = tools.map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }));

    // Time-to-first-token: measured from when the request is sent to when the
    // first content delta arrives.
    const requestStart = Date.now();
    let firstTokenReported = false;

    const stream = await this.client.chat.completions.create(
      {
        model: this.model,
        messages: messages as any,
        tools: openaiTools.length ? openaiTools : undefined,
        stream: true,
        // Shared context-budget ledger (plan §3.4): ask for the final
        // usage-only chunk (llama-server / OpenAI / vLLM all support it) so
        // the ledger can record the request's real token usage.
        stream_options: { include_usage: true },
        // Phase 2: sampling params (only the ones that are set).
        ...this.samplingParams(),
      },
      { signal }
    );

    let text = '';
    let thinking = '';
    const toolCalls: ToolCall[] = [];
    // Accumulate streamed tool-call fragments by index.
    const fragments = new Map<number, { id: string; name: string; args: string }>();

    let usage: LLMUsage | undefined;
    for await (const chunk of stream) {
      // Shared context-budget ledger (plan §3.4): capture the final
      // usage-only chunk BEFORE the no-delta guard below — a usage chunk has
      // no choices/delta and would otherwise be dropped.
      if ((chunk as any).usage) {
        usage = (chunk as any).usage as LLMUsage;
        onUsage?.(usage);
      }
      // Some providers emit chunks with no `choices` (e.g. a final usage-only
      // chunk). Guard the array access so a missing `choices` is skipped, not
      // a TypeError thrown mid-stream (which would reject the whole task).
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;

      // Phase 3 (Part C): capture reasoning/thinking output from thinking
      // models (e.g. qwen3). Providers differ on the field name — check both.
      const reasoning =
        (typeof (delta as any).reasoning_content === 'string' && (delta as any).reasoning_content) ||
        (typeof (delta as any).reasoning === 'string' && (delta as any).reasoning) ||
        '';
      if (reasoning) {
        thinking += reasoning;
        onThinking?.(reasoning);
      }

      if (delta.content) {
        if (!firstTokenReported) {
          firstTokenReported = true;
          onFirstToken?.(Date.now() - requestStart);
        }
        text += delta.content;
        onDelta?.(delta.content);
      }

      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index;
          const frag = fragments.get(idx) ?? { id: '', name: '', args: '' };
          if (tc.id) frag.id = tc.id;
          if (tc.function?.name) frag.name += tc.function.name;
          if (tc.function?.arguments) frag.args += tc.function.arguments;
          fragments.set(idx, frag);
        }
      }
    }

    for (const frag of fragments.values()) {
      toolCalls.push({
        id: frag.id || `call_${Math.random().toString(36).slice(2)}`,
        type: 'function',
        function: { name: frag.name, arguments: frag.args },
      });
    }

    return { text, toolCalls, thinking, usage: normalizeUsage(usage) };
  }

  /**
   * Phase 5 (Subtask 6): a short, non-streaming completion with no tools.
   * Used for context summarization (a separate, cheap LLM call). Respects the
   * abort signal so a user stop does not hang on the summary call.
   */
  async complete(
    messages: ChatMessage[],
    signal: AbortSignal,
    onUsage?: (usage: LLMResponse['usage']) => void
  ): Promise<string> {
    // Phase 2: pick up any live config changes before the request.
    this.refresh();
    const res = await this.client.chat.completions.create(
      {
        model: this.model,
        messages: messages as any,
        stream: false,
        // Phase 2: same sampling params as chat() (only the ones set).
        ...this.samplingParams(),
      },
      { signal }
    );
    // Shared context-budget ledger: non-streaming responses carry usage by
    // default — report it via onUsage so summarize/condense calls count
    // toward the pool too (callers that do not pass it are unaffected).
    onUsage?.(normalizeUsage((res as any).usage));
    // Guard `choices` itself: a provider may return a response with no
    // choices (e.g. an empty completion), which would throw a TypeError here.
    return res.choices?.[0]?.message?.content ?? '';
  }
}
