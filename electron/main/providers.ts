// Phase 3 (Part A + B): LLM provider presets and context-window metadata.
//
// Most local providers (LM Studio, Ollama, llama.cpp, vLLM) speak the
// OpenAI-compatible API, so the OpenAI SDK client stays — this module only
// resolves the effective endpoint/credentials and knows each model's context
// window (used by the later context-management phase).

import { AppConfig, loadConfig, saveConfig } from './config';

export type ProviderId =
  | 'lmstudio'
  | 'ollama'
  | 'llamacpp'
  | 'vllm'
  | 'unsloth'
  | 'openai'
  | 'xai'
  | 'custom';

export interface ProviderPreset {
  id: ProviderId;
  /** Human-readable name (for future UI). */
  displayName: string;
  /** Used when the config's baseUrl is empty/missing. '' = user must set one. */
  defaultBaseUrl: string;
  /** Cloud providers require a real key; local ones accept a dummy. */
  apiKeyRequired: boolean;
  /** Filled in when the config's apiKey is empty and the provider is local. */
  dummyKey: string;
}

export const PROVIDERS: ProviderPreset[] = [
  { id: 'lmstudio', displayName: 'LM Studio', defaultBaseUrl: 'http://localhost:1234/v1', apiKeyRequired: false, dummyKey: 'lm-studio' },
  { id: 'ollama', displayName: 'Ollama', defaultBaseUrl: 'http://localhost:11434/v1', apiKeyRequired: false, dummyKey: 'ollama' },
  { id: 'llamacpp', displayName: 'llama.cpp', defaultBaseUrl: 'http://localhost:8080/v1', apiKeyRequired: false, dummyKey: 'llama.cpp' },
  { id: 'vllm', displayName: 'vLLM', defaultBaseUrl: 'http://localhost:8000/v1', apiKeyRequired: false, dummyKey: 'vllm' },
  // Unsloth Studio: OpenAI-compatible server on the port Unsloth started on
  // (commonly :8888 or :8000). Auth is a Bearer token from Unsloth's settings
  // (UNSLOTH_STUDIO_AUTH_TOKEN); local servers accept any non-empty string.
  { id: 'unsloth', displayName: 'Unsloth Studio', defaultBaseUrl: 'http://localhost:8888/v1', apiKeyRequired: false, dummyKey: 'unsloth' },
  { id: 'openai', displayName: 'OpenAI', defaultBaseUrl: 'https://api.openai.com/v1', apiKeyRequired: true, dummyKey: '' },
  { id: 'xai', displayName: 'xAI (Grok)', defaultBaseUrl: 'https://api.x.ai/v1', apiKeyRequired: true, dummyKey: '' },
  { id: 'custom', displayName: 'Custom (OpenAI-compatible)', defaultBaseUrl: '', apiKeyRequired: false, dummyKey: 'custom' },
];

/** Look up a provider preset; unknown ids fall back to the generic 'custom' preset. */
export function getProviderInfo(provider: string): ProviderPreset {
  return PROVIDERS.find((p) => p.id === provider) ?? PROVIDERS[PROVIDERS.length - 1];
}

/**
 * Backward compatibility: infer the provider from a baseUrl when the config
 * has no explicit `provider` field (pre-Phase 3 configs).
 */
export function inferProvider(baseUrl: string): ProviderId {
  const u = (baseUrl || '').toLowerCase();
  if (u.includes('localhost:1234') || u.includes('127.0.0.1:1234')) return 'lmstudio';
  if (u.includes('localhost:11434') || u.includes('127.0.0.1:11434')) return 'ollama';
  if (u.includes('localhost:8080') || u.includes('127.0.0.1:8080')) return 'llamacpp';
  if (u.includes('localhost:8000') || u.includes('127.0.0.1:8000')) return 'vllm';
  // Unsloth Studio's other common default port (:8000 is ambiguous with vLLM,
  // so only :8888 is inferred — set the provider explicitly otherwise).
  if (u.includes('localhost:8888') || u.includes('127.0.0.1:8888')) return 'unsloth';
  if (u.includes('api.openai.com')) return 'openai';
  if (u.includes('api.x.ai')) return 'xai';
  return 'custom';
}

export interface ResolvedLlmConfig {
  provider: ProviderId;
  baseUrl: string;
  apiKey: string;
  model: string;
  contextWindow: number;
  /**
   * Phase 2: LLM sampling parameters. All optional — when absent,
   * the request body omits them so providers that don't support them are not
   * broken (the provider's own defaults apply).
   */
  temperature?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  maxTokens?: number;
  topP?: number;
}

/**
 * The effective LLM config used by LLMClient:
 *  - provider: explicit config value, else inferred from baseUrl
 *  - baseUrl: config value, else the provider preset's default
 *  - apiKey: config value, else a dummy key for local providers ('' for cloud)
 *  - contextWindow: see getContextWindow()
 */
export function resolveLlmConfig(cfg: AppConfig): ResolvedLlmConfig {
  const provider: ProviderId = cfg.llm.provider
    ? (cfg.llm.provider as ProviderId)
    : inferProvider(cfg.llm.baseUrl);
  const preset = getProviderInfo(provider);
  return {
    provider,
    baseUrl: cfg.llm.baseUrl || preset.defaultBaseUrl,
    apiKey: cfg.llm.apiKey || (preset.apiKeyRequired ? '' : preset.dummyKey),
    model: cfg.llm.model,
    contextWindow: getContextWindow(cfg),
    // Phase 2: sampling params. Only pass through values that are
    // actually set (a number) so the request body can omit the rest.
    temperature: typeof cfg.llm.temperature === 'number' ? cfg.llm.temperature : undefined,
    presencePenalty: typeof cfg.llm.presencePenalty === 'number' ? cfg.llm.presencePenalty : undefined,
    frequencyPenalty: typeof cfg.llm.frequencyPenalty === 'number' ? cfg.llm.frequencyPenalty : undefined,
    maxTokens: typeof cfg.llm.maxTokens === 'number' ? cfg.llm.maxTokens : undefined,
    topP: typeof cfg.llm.topP === 'number' ? cfg.llm.topP : undefined,
  };
}

// --- Part B: context-window metadata ----------------------------------------

export const DEFAULT_CONTEXT_WINDOW = 32768;

/**
 * Known-models table: substring/regex matches on the model name, most
 * specific first. Keep it modest and easy to extend — add a row per model
 * family/size you want to know about.
 */
const KNOWN_MODEL_CONTEXTS: { pattern: RegExp; contextWindow: number }[] = [
  // Qwen
  { pattern: /qwen2\.5-72b/i, contextWindow: 32768 },
  { pattern: /qwen2\.5-32b/i, contextWindow: 32768 },
  { pattern: /qwen2\.5-14b/i, contextWindow: 32768 },
  { pattern: /qwen2\.5-7b/i, contextWindow: 32768 },
  { pattern: /qwen3-235b/i, contextWindow: 131072 },
  { pattern: /qwen3-32b/i, contextWindow: 32768 },
  { pattern: /qwen3-8b/i, contextWindow: 32768 },
  { pattern: /qwen3/i, contextWindow: 32768 },
  // Llama
  { pattern: /llama-?3\.3-70b/i, contextWindow: 131072 },
  { pattern: /llama-?3\.1-70b/i, contextWindow: 131072 },
  { pattern: /llama-?3\.1-8b/i, contextWindow: 131072 },
  { pattern: /llama-?3\.2-90b/i, contextWindow: 131072 },
  { pattern: /llama-?3\.2-11b/i, contextWindow: 131072 },
  { pattern: /llama-?3\.2-3b/i, contextWindow: 131072 },
  // OpenAI
  { pattern: /gpt-4o-mini/i, contextWindow: 128000 },
  { pattern: /gpt-4o/i, contextWindow: 128000 },
  { pattern: /gpt-4\.1/i, contextWindow: 1047576 },
  { pattern: /gpt-4-turbo/i, contextWindow: 128000 },
  { pattern: /gpt-3\.5-turbo/i, contextWindow: 16385 },
  // xAI
  { pattern: /grok-3/i, contextWindow: 131072 },
  { pattern: /grok-2/i, contextWindow: 131072 },
  // Mistral
  { pattern: /mistral-large/i, contextWindow: 131072 },
  // DeepSeek
  { pattern: /deepseek-v3/i, contextWindow: 65536 },
  { pattern: /deepseek-r1/i, contextWindow: 65536 },
  // Microsoft
  { pattern: /phi-4/i, contextWindow: 16384 },
];

/** Look up a model's context window in the known-models table (null when unknown). */
export function lookupKnownModelContext(model: string): number | null {
  for (const entry of KNOWN_MODEL_CONTEXTS) {
    if (entry.pattern.test(model)) return entry.contextWindow;
  }
  return null;
}

// Item 29: a learned per-model context limit, cached in config.json under
// `context.modelLimits[model]` so startup does not re-probe.
export interface ModelContextLimit {
  tokens: number;
  /** 'provider' = read from the provider's model endpoint; 'probe' = binary-search completion probe. */
  source: 'provider' | 'probe';
  probedAt: number;
}

// Best-effort live probe (Part B, req 4) — item 29 rewrite. The probe asks
// the provider's model endpoint first (authoritative, no tokens burned),
// falls back to a binary-search completion probe for local providers whose
// models are unknown to the table, and caches the result per model in
// config.json. Fired fire-and-forget at startup; never blocks app-ready.
let probedContextWindow: { model: string; tokens: number } | null = null;
let probeInFlight: Promise<number | null> | null = null;

/**
 * The effective context window (tokens) for the configured model.
 * Resolution order: explicit `llm.contextWindow` in config → per-model cached
 * limit (`context.modelLimits`, item 29) → this session's probe result →
 * known-models table → DEFAULT_CONTEXT_WINDOW.
 */
export function getContextWindow(cfg: AppConfig): number {
  if (cfg.llm.contextWindow) return cfg.llm.contextWindow;
  const cached = cfg.context?.modelLimits?.[cfg.llm.model];
  if (cached && typeof cached.tokens === 'number' && cached.tokens > 0) return cached.tokens;
  if (probedContextWindow && probedContextWindow.model === cfg.llm.model) {
    return probedContextWindow.tokens;
  }
  return lookupKnownModelContext(cfg.llm.model) ?? DEFAULT_CONTEXT_WINDOW;
}

/**
 * Shared context-budget ledger (plan §3.5): correct the cached context window
 * after a real overflow — llama-server names the actual available context size
 * in its 400 message ("... exceeds the available context size (4096) ...").
 * Caches the value per model (source 'probe', same slot the item-29 probe
 * uses) so the next getContextWindow() call picks it up. Best-effort: never
 * throws. Returns the recorded value or null.
 */
export function recordOverflowContextWindow(model: string, tokens: number): number | null {
  if (!model || !(typeof tokens === 'number' && tokens > 0)) return null;
  probedContextWindow = { model, tokens };
  try {
    const cfg = loadConfig();
    if (!cfg.context.modelLimits) cfg.context.modelLimits = {};
    cfg.context.modelLimits[model] = { tokens, source: 'probe', probedAt: Date.now() };
    saveConfig(cfg);
  } catch (e) {
    console.warn('[providers] failed to cache overflow context limit:', e);
  }
  console.log(`[providers] context window for '${model}' corrected to ${tokens} tokens (source: overflow error)`);
  return tokens;
}

/** Build the probe URL for a provider's model endpoint (null when it has none). */
function probeUrlFor(provider: ProviderId, baseUrl: string, model: string): string | null {
  const base = baseUrl.replace(/\/+$/, '');
  switch (provider) {
    case 'lmstudio':
      // Item 29 fix: LM Studio's OpenAI-compatible /v1/models does NOT report
      // context_length — its native endpoint does, and it reflects the loaded
      // context (including any YaRN/long-context setting the user enabled).
      return `${base.replace(/\/v1$/, '')}/api/v0/models`;
    case 'llamacpp':
    case 'vllm':
    case 'unsloth':
      // OpenAI-compatible /v1/models (include context_length when known).
      return `${base}/models`;
    case 'ollama':
      // Ollama's native API lives one level up from the /v1 OpenAI-compatible base.
      return `${base.replace(/\/v1$/, '')}/api/show?name=${encodeURIComponent(model)}`;
    case 'custom':
      // Only probe custom endpoints that look local.
      if (base.includes('localhost') || base.includes('127.0.0.1')) return `${base}/models`;
      return null;
    default:
      return null; // cloud providers: no cheap local endpoint
  }
}

/** Extract a context window from a probe response (null when not present). */
function extractContextWindow(provider: ProviderId, data: any, model: string): number | null {
  if (provider === 'ollama') {
    // /api/show: newer versions expose details.context_length; the GGUF
    // metadata keys live under model_info (e.g. "ollama.context_length",
    // "llama.context_length"). The old code read data.num_ctx, which this
    // endpoint never returns — so Ollama probes always failed before.
    const details = data?.details;
    if (typeof details?.context_length === 'number' && details.context_length > 0) {
      return details.context_length;
    }
    const info = data?.model_info;
    if (info && typeof info === 'object') {
      let best: number | null = null;
      for (const [k, v] of Object.entries(info)) {
        if (/context|ctx/i.test(k) && typeof v === 'number' && v > 0) {
          best = best === null ? v : Math.max(best, v);
        }
      }
      if (best !== null) return best;
    }
    return null;
  }
  // OpenAI-compatible /v1/models and LM Studio /api/v0/models:
  // { data: [{ id, context_length?, ... }] }
  const list = Array.isArray(data?.data) ? data.data : [];
  const m =
    list.find((x: any) => x?.id === model) ??
    list.find((x: any) => typeof x?.id === 'string' && x.id.includes(model)) ??
    (typeof model === 'string' && model.length > 0
      ? list.find((x: any) => typeof x?.id === 'string' && model.includes(x.id))
      : undefined);
  if (typeof m?.context_length === 'number' && m.context_length > 0) return m.context_length;
  // The configured model id may be an alias (e.g. Unsloth Studio's "local-model")
  // that never appears in the endpoint's list. Fall back to the context length
  // reported by a loaded model — on a single-model local server that IS the live
  // context window (including any context-size setting the user enabled).
  const fallback =
    list.find(
      (x: any) => x?.loaded === true && typeof x?.context_length === 'number' && x.context_length > 0,
    ) ??
    list.find((x: any) => typeof x?.context_length === 'number' && x.context_length > 0);
  if (fallback) {
    console.log(
      `[providers] model '${model}' not matched in /models list; using context length ${fallback.context_length} reported by '${String(fallback.id)}'`,
    );
    return fallback.context_length as number;
  }
  return null;
}

/** Extract a context window from Ollama's /api/tags response (null when not present). */
function extractContextWindowFromTags(data: any, model: string): number | null {
  const models = Array.isArray(data?.models) ? data.models : [];
  const stripTag = (s: string) => s.split(':')[0];
  const entry =
    models.find((x: any) => x?.name === model || x?.id === model) ??
    (typeof model === 'string' && model.length > 0
      ? models.find((x: any) => {
          const n = typeof x?.name === 'string' ? x.name : '';
          return n !== '' && (n.startsWith(model) || stripTag(n) === stripTag(model));
        })
      : undefined);
  const n = entry?.details?.context_length;
  return typeof n === 'number' && n > 0 ? n : null;
}

// --- Item 29: binary-search fallback probe ----------------------------------
// When the provider does not report a context length and the model is not in
// the known table, find the limit empirically: send deterministic prompts of
// ladder sizes to /chat/completions (max_tokens = 1) and detect overflow as
// any 4xx whose body mentions context/length/token/maximum. "A prompt of N
// tokens fits" is monotonic, so a binary search over the ladder finds the
// largest fitting size in ~3 requests; subtract a reserved output budget.

const PROBE_LADDER = [8192, 16384, 32768, 65536, 131072]; // prompt sizes (tokens)
const PROBE_OUTPUT_BUDGET = 4096; // reserved for the model's reply
// Slow local servers (e.g. a large model on CPU) can exceed 15s per probe
// request; the probe is fire-and-forget and never blocks app-ready, so be patient.
const PROBE_REQUEST_TIMEOUT_MS = 60000;

type ProbeOutcome = 'ok' | 'overflow' | 'error';

/** One probe request: does a prompt of ~promptTokens fit? */
async function probeFits(resolved: ResolvedLlmConfig, promptTokens: number): Promise<ProbeOutcome> {
  const url = `${resolved.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  // ~4 chars per token is a stable-enough approximation for a repeated-token
  // payload; the ratio only shifts effective sizes by a few percent.
  const content = 'A'.repeat(promptTokens * 4);
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_REQUEST_TIMEOUT_MS);
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resolved.apiKey}`,
      },
      body: JSON.stringify({
        model: resolved.model,
        messages: [{ role: 'user', content }],
        max_tokens: 1,
        temperature: 0,
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.ok) return 'ok';
    if (res.status >= 400 && res.status < 500) {
      const body = await res.text().catch(() => '');
      // Overflow errors mention the limit; any other 4xx (auth, unknown
      // model, bad key) means we cannot probe at all.
      if (/context|length|token|maximum/i.test(body)) return 'overflow';
      return 'error';
    }
    return 'error'; // 5xx: inconclusive — abort rather than guess
  } catch {
    return 'error'; // network/timeout: inconclusive
  }
}

/** Binary-search the ladder for the largest prompt size that fits. */
async function binarySearchContextWindow(resolved: ResolvedLlmConfig): Promise<number | null> {
  let lo = 0;
  let hi = PROBE_LADDER.length - 1;
  let bestFit: number | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const outcome = await probeFits(resolved, PROBE_LADDER[mid]);
    if (outcome === 'error') return null; // inconclusive — abort, nothing cached
    if (outcome === 'ok') {
      bestFit = PROBE_LADDER[mid];
      lo = mid + 1; // try a larger size
    } else {
      hi = mid - 1; // overflowed — try smaller
    }
  }
  if (bestFit === null) return null; // even the smallest probe overflowed
  return Math.max(bestFit - PROBE_OUTPUT_BUDGET, 4096);
}

/**
 * Item 29: best-effort, non-blocking resolution of the model's context
 * window. Order: (1) ask the provider's model endpoint (authoritative, free);
 * (2) binary-search completion probe for local providers whose models are not
 * in the known table. The result is cached per model in config.json
 * (`context.modelLimits`) so startup does not re-probe, and reported via
 * onResult (the caller logs + notifies the UI). Never throws or rejects — it
 * is fired fire-and-forget at startup. Returns the resolved value or null.
 */
export async function probeContextWindow(
  cfg: AppConfig,
  onResult?: (r: { model: string; tokens: number; source: 'provider' | 'probe'; provider: ProviderId }) => void,
): Promise<number | null> {
  if (probeInFlight) return probeInFlight;
  const model = cfg.llm.model;
  // Explicit user override wins — nothing to probe.
  if (cfg.llm.contextWindow) return Promise.resolve(cfg.llm.contextWindow);
  // Already learned for this model — do not re-probe at startup.
  const cached = cfg.context?.modelLimits?.[model];
  if (cached && typeof cached.tokens === 'number' && cached.tokens > 0) {
    probedContextWindow = { model, tokens: cached.tokens };
    return Promise.resolve(cached.tokens);
  }
  probeInFlight = (async (): Promise<number | null> => {
    let resolved: ResolvedLlmConfig;
    try {
      resolved = resolveLlmConfig(cfg);
    } catch {
      // Malformed config (e.g. a missing llm section) — the probe is
      // best-effort and must never reject.
      return null;
    }
    const record = (tokens: number, source: 'provider' | 'probe'): number => {
      probedContextWindow = { model, tokens };
      try {
        if (!cfg.context.modelLimits) cfg.context.modelLimits = {};
        cfg.context.modelLimits[model] = { tokens, source, probedAt: Date.now() };
        saveConfig(cfg);
      } catch (e) {
        console.warn('[providers] failed to cache context limit:', e);
      }
      console.log(`[providers] context window for '${model}': ${tokens} tokens (source: ${source})`);
      try {
        onResult?.({ model, tokens, source, provider: resolved.provider });
      } catch {
        // reporting is best-effort
      }
      return tokens;
    };

    // 1) Ask the provider's model endpoint (free and authoritative).
    const url = probeUrlFor(resolved.provider, resolved.baseUrl, resolved.model);
    let endpointTokens: number | null = null;
    if (url) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1500);
        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timer);
        if (res.ok) {
          const data: any = await res.json().catch(() => null);
          endpointTokens = extractContextWindow(resolved.provider, data, resolved.model);
        }
      } catch {
        // Provider down / timeout — fall through to the binary search.
      }
    }
    if (endpointTokens !== null) return record(endpointTokens, 'provider');

    // 1b) Ollama: /api/show omits details.context_length on older versions, but
    //     /api/tags reports it per model — one extra free request.
    if (resolved.provider === 'ollama') {
      const tagsUrl = `${resolved.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')}/api/tags`;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1500);
        const res = await fetch(tagsUrl, { signal: controller.signal });
        clearTimeout(timer);
        if (res.ok) {
          const data: any = await res.json().catch(() => null);
          const n = extractContextWindowFromTags(data, resolved.model);
          if (n !== null) return record(n, 'provider');
        }
      } catch {
        // tags endpoint unavailable — fall through.
      }
    }

    // 2) Binary-search probe: local providers only, and only for models the
    //    known table does not already cover (do not burn tokens re-learning
    //    a documented value).
    const isLocal =
      resolved.provider === 'lmstudio' ||
      resolved.provider === 'ollama' ||
      resolved.provider === 'llamacpp' ||
      resolved.provider === 'vllm' ||
      resolved.provider === 'unsloth' ||
      (resolved.provider === 'custom' && /localhost|127\.0\.0\.1/.test(resolved.baseUrl));
    if (isLocal && lookupKnownModelContext(resolved.model) === null) {
      const n = await binarySearchContextWindow(resolved);
      if (n !== null) return record(n, 'probe');
    }

    // Nothing detected: log what getContextWindow will fall back to.
    const table = lookupKnownModelContext(resolved.model);
    console.log(
      `[providers] could not detect context window for '${model}' from provider endpoints; falling back to ${table !== null ? `known-models table (${table} tokens)` : `default (${DEFAULT_CONTEXT_WINDOW} tokens)`}`,
    );
    return null; // unknown — getContextWindow falls back to table/default
  })();
  try {
    return await probeInFlight;
  } finally {
    probeInFlight = null;
  }
}

// --- Model listing (OpenAI-compatible /v1/models) ---------------------------

export interface LlmModelInfo {
  id: string;
  /** context_length when the server reports it (LM Studio, Unsloth, vLLM…). */
  contextLength?: number;
}

/**
 * List the models a provider currently serves via its OpenAI-compatible
 * `/v1/models` endpoint. Cloud providers and unknown endpoints are skipped
 * (the model field stays free-text there). Best-effort: returns { ok:false }
 * rather than throwing so the settings UI can show a friendly error.
 */
export async function listModels(
  cfg: AppConfig,
): Promise<{ ok: boolean; models?: LlmModelInfo[]; error?: string }> {
  let resolved: ResolvedLlmConfig;
  try {
    resolved = resolveLlmConfig(cfg);
  } catch {
    return { ok: false, error: 'Invalid LLM config (missing llm section).' };
  }
  const base = resolved.baseUrl.replace(/\/+$/, '');
  if (!base) return { ok: false, error: 'No base URL set for this provider.' };
  // Cloud endpoints are skipped to avoid burning quota / leaking keys server-side.
  const isLocal =
    resolved.provider !== 'openai' &&
    resolved.provider !== 'xai' &&
    (/localhost|127\.0\.0\.1/.test(base) ||
      ['lmstudio', 'ollama', 'llamacpp', 'vllm', 'unsloth'].includes(resolved.provider));
  if (!isLocal) {
    return { ok: false, error: `Provider '${resolved.provider}' has no local model list — type the model name manually.` };
  }
  const url = `${base}/models`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url, {
      headers: resolved.apiKey ? { Authorization: `Bearer ${resolved.apiKey}` } : {},
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return { ok: false, error: `${url} responded ${res.status} — is the server running?` };
    const data: any = await res.json().catch(() => null);
    const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
    const models: LlmModelInfo[] = list
      .filter((x: any) => typeof x?.id === 'string')
      .map((x: any) => ({
        id: x.id as string,
        contextLength: typeof x.context_length === 'number' && x.context_length > 0 ? x.context_length : undefined,
      }));
    return { ok: true, models };
  } catch (e: any) {
    return { ok: false, error: `Could not reach ${url} (${e?.message ?? e}).` };
  }
}
