import * as fs from 'fs';
import * as path from 'path';
import { inferProvider } from './providers';
import { Storage, migrateLegacyConfig } from './storage';

export interface AppConfig {
  llm: {
    /**
     * Phase 3: which provider the LLM endpoint is. One of:
     * 'lmstudio' | 'ollama' | 'llamacpp' | 'vllm' | 'openai' | 'xai' | 'custom'.
     * Optional for backward compatibility — when absent it is inferred from
     * baseUrl (see inferProvider in providers.ts).
     */
    provider?: string;
    baseUrl: string;
    apiKey: string;
    model: string;
    /**
     * Phase 3: explicit max context window (tokens) for the model. When
     * absent, it is resolved from the known-models table or a default
     * (see getContextWindow in providers.ts).
     */
    contextWindow?: number;
    /**
     * Phase 0: LLM sampling parameters. All optional for backward
     * compatibility — when absent, the provider's defaults are used (the
     * request body only includes the ones that are set).
     */
    temperature?: number; // default 1.0
    presencePenalty?: number;      // default 0
    frequencyPenalty?: number;     // default 0
    maxTokens?: number;            // default undefined = model max
    topP?: number; // default 0.95
  };
  /**
   * Multi-agent (agent pool): spawn/turn-protocol settings. Defined in Phase 2
   * (agent pool + presets); read by Phase 3 (turn protocol).
   */
  multiAgent: {
    /** Max active spawned chats per main chat (default 3, adjustable). */
    maxActiveSpawnedChats: number;
    /** Spawn depth limit (default 1 — subagents cannot spawn subagents). */
    depthLimit: number;
    /** Ping-pong guard: max consecutive agent→agent exchanges without user
     *  input or task progress before yielding the floor to the user (default 5). */
    pingPongCap: number;
    /** Max steps for a subagent's turn (default 15, vs 25 for the main agent). */
    subagentMaxSteps: number;
  };
  agent: {
    maxSteps: number;
    toolTimeoutMs: number;
    /**
     * Terminal approval rework (spec §6): what happens when a permission
     * prompt's countdown expires with no answer. 'defer' (default) saves the
     * request to pending-approvals.json and hands the agent a "deferred" tool
     * result (the request survives restarts; the user can answer later); 'deny'
     * restores the legacy auto-deny-on-timeout behavior. A countdown expiring
     * is NEVER treated as a denial under 'defer'.
     */
    approvalOnTimeout?: 'defer' | 'deny'; // default 'defer'
    /**
     * Terminal approval rework (spec §6): how many hours a deferred request
     * stays answerable before it is marked 'expired' (the agent is then
     * notified as for a denial, reason 'expired'). Default 24.
     */
    pendingExpiryHours?: number;    // default 24
    /**
     * Terminal approval rework (spec §6): the max number of pending (deferred)
     * requests PER CHAT. At the cap a new deferral returns "Deferred (queue
     * full)" and the agent must stop and report. Default 10.
     */
    maxPendingApprovals?: number;   // default 10
    /**
     * Phase 0: autonomous mode. When true, tools listed in
     * `autonomousToolKinds` are auto-approved (no prompt) so the agent can
     * chain routine actions; genuinely dangerous tools still prompt.
     */
    autonomousMode?: boolean;      // default false
    /** Tool names auto-approved while autonomous mode is on. */
    autonomousToolKinds?: string[];
    /**
     * D9 (item 27): how long (seconds) a permission prompt waits before the
     * countdown expires. Default 120. The renderer shows a live countdown
     * (paused on hover). Expiry behavior is governed by `approvalOnTimeout`
     * (defer → pending queue; deny → legacy auto-deny). The legacy
     * `approvalTimeoutMs` key is REMOVED (superseded by this field).
     */
    approvalWaitSeconds?: number;
  };
  /**
   * Phase 0: chat entry system. Controls which chat is opened at
   * startup. The chat store itself comes in a later phase.
   */
  chats: {
    /** 'most-recent' | 'always-new' | 'specific' (default 'most-recent'). */
    openMode: 'most-recent' | 'always-new' | 'specific';
    /** Used when openMode === 'specific'. */
    defaultChatId?: string;
  };
  /**
   * Phase 0: skill system. The skill store + tools come in a later
   * phase; this flag gates them.
   */
  skills: {
    enabled: boolean;              // default true
  };
  /**
   * Phase 5 (Subtask 6): context management.
   *  - strategy: what to do when the context window is about to fill.
   *    'evict-images' | 'summarize' | 'truncate' | 'cascade' (default).
   *    'cascade' = evict-images → summarize → truncate, in that order.
   *  - warnThreshold: fraction of max at which to start acting (default 0.8).
   *  - summarizeKeepRecent: recent messages kept verbatim when summarizing.
   *  - imageEvictKeepRecent: most-recent image parts kept when evicting.
   *  - imageLimit: auto-limit for images in the context (context panel).
   */
  context: {
    strategy: 'evict-images' | 'summarize' | 'truncate' | 'cascade';
    warnThreshold: number;
    summarizeKeepRecent: number;
    imageEvictKeepRecent: number;
    imageLimit: {
      enabled: boolean;
      mode: 'count' | 'size';
      /** count: max number of images; size: max total MB. */
      value: number;
    };
    /**
     * Shared context-budget ledger (plans/shared-context-ledger.md): the
     * server's total context pool (n_ctx × parallel), the projected-usage
     * threshold above which the agent condenses another chat (or queues), and
     * the output tokens reserved per in-flight request. Optional for backward
     * compatibility — DEFAULTS fills them via deepMerge.
     */
    poolTokens?: number;            // default 262144
    condenseThreshold?: number;     // default 220000
    reservedOutputTokens?: number;  // default 4096
    /**
     * Item 29: per-model context-window limits learned at runtime, keyed by
     * model name. Written by the startup probe (providers.ts) so it does not
     * re-probe on every launch; source is 'provider' (read from the provider's
     * model endpoint) or 'probe' (binary-search completion probe). Optional
     * for backward compatibility — absent in pre-item-29 configs.
     */
    modelLimits?: Record<string, { tokens: number; source: 'provider' | 'probe'; probedAt: number }>;
  };
  characterCardPath?: string;
  emergency: {
    /** Global hotkey for the emergency stop (Electron accelerator). */
    hotkey: string;
  };
  /** M6: MCP client configuration. */
  mcp: {
    /** Local MCP servers launched over stdio. */
    servers: McpServerConfig[];
    /** Name of the server that provides long-term memory (recall/save policy). */
    memoryServer: string;
  };
  /** M7: MCP host configuration (expose the assistant's tools to other apps). */
  mcpHost: {
    /** When false, the host does not start (no local endpoint is opened). */
    enabled: boolean;
    /** Local port to bind (127.0.0.1 only — never exposed on the network). */
    port: number;
    /**
     * Optional stable bearer token for external MCP clients (e.g. Zoo). When
     * set, the host uses it instead of generating a random token at startup,
     * so a static client config can authenticate across restarts. When
     * absent, a random token is generated and logged to the console.
     */
    token?: string;
  };
  /**
   * UI preferences (editable at runtime via the Settings overlay).
   */
  ui: {
    /**
     * Where the model's reasoning/thinking stream is displayed:
     *  - 'bubble' (default): a collapsible "🧠 Thinking…" bubble above the
     *    assistant's text bubble in the chat.
     *  - 'window': a dockable "Thinking" panel (right side by default) that
     *    shows the live stream for the current turn.
     */
    thinkingDisplay: 'bubble' | 'window';
    /**
     * Profile pictures (Character panel). Each is a data URL (e.g.
     * "data:image/png;base64,...") or a local file path; optional. Shown as
     * a small rounded avatar next to the user's / assistant's chat bubbles.
     * When absent, a fallback (colored circle with the first letter, or a
     * default emoji) is shown instead.
     */
    avatarUser?: string;
    avatarAssistant?: string;
    /**
     * Phase 0: where the context-usage meter is shown.
     * 'top-left' (default) = a small bar in the top-left of the chat;
     * 'bottom' = the legacy full-width bar above the input row.
     */
    contextMeterPosition?: 'top-left' | 'bottom';
    /**
     * ST-style rework: the default main character for NEW chats (the one the
     * user talks to when no per-chat selection is made). Set by the migration
     * from the old global character card; backfilled on load for existing
     * chats. Optional — falls back to the first character in the store.
     */
    defaultCharacter?: string;
  };
  /**
   * Speech: local-first STT (whisper.cpp) + TTS (piper), with OpenAI as a
   * secondary option. Providers default to 'off' (disabled).
   */
  speech: {
    stt: {
      provider: 'off' | 'local' | 'openai';
      /** Path to the whisper.cpp binary (default: whisper-cli on PATH). */
      whisperBin?: string;
      /** Path to the ggml model (default: <userData>/speech-models/ggml-base.en.bin). */
      whisperModel?: string;
      /** Whisper language code (e.g. 'en'); empty = auto-detect. */
      language?: string;
    };
    tts: {
      provider: 'off' | 'local' | 'openai';
      /** Path to the piper binary (default: piper on PATH). */
      piperBin?: string;
      /** Path to the piper voice model (default: <userData>/speech-models/en_US-lessac-medium.onnx). */
      piperModel?: string;
      /** OpenAI voice name (e.g. 'alloy'); used by the 'openai' provider. */
      voice?: string;
      /**
       * Fix 4: the GLOBAL default TTS voice — a piper .onnx file name (or path)
       * for the local provider, or an OpenAI voice name for the openai provider.
       * Per-character voices (AssistantExt.voice) override this when set.
       */
      defaultVoice?: string;
      /** Auto-read assistant replies aloud when TTS is enabled. */
      autoRead: boolean;
      /** Speech rate (OpenAI speed, 0.25–4.0); 1 = normal. */
      rate?: number;
    };
    /** OpenAI API key (only used when a provider is 'openai'). */
    openaiApiKey?: string;
  };
  /**
   * Item 28 (D4): one-time startup migrations that have already run. Absent in
   * pre-item-28 configs; written by loadConfig() the first time a migration
   * fires so later restarts are silent no-ops. Intentionally NOT part of
   * DEFAULTS — a fresh install has nothing to migrate, and seeding the flag in
   * defaults would suppress the migration for legacy configs (deepMerge keeps
   * base keys that the user file lacks).
   */
  migrations?: {
    /** llm.temperature was overwritten from its legacy value to 1.0 exactly once. */
    tempOnePointZero?: boolean;
    /**
     * ST-style rework (spec E): agents.json was migrated into the unified
     * character store (characters/*.json + presets.json) and retired as
     * agents.json.migrated.bak. Written by main/migrate.ts on first run after
     * upgrade so later starts are no-ops and seedAgents() does not re-create
     * the file.
     */
    agentsToCharacters?: boolean;
  };
}

/** A local MCP server launched as a child process over stdio. */
export interface McpServerConfig {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

const DEFAULTS: AppConfig = {
  llm: {
    baseUrl: 'http://localhost:1234/v1',
    apiKey: 'lm-studio',
    model: 'local-model',
    // sampling params. temperature 1.0 / topP 0.95 are the new
    // defaults (changed from 0.7 / 1); presencePenalty/frequencyPenalty are 0;
    // maxTokens is left undefined (= model max) so it is never sent to the
    // provider. These are also the basis for the 'default' sampling preset.
    temperature: 1.0,
    presencePenalty: 0,
    frequencyPenalty: 0,
    topP: 0.95,
  },
  // Multi-agent (agent pool): spawn/turn-protocol defaults (read by Phase 3).
  multiAgent: {
    maxActiveSpawnedChats: 3,
    depthLimit: 1,
    pingPongCap: 5,
    subagentMaxSteps: 15,
  },
  agent: {
    maxSteps: 25,
    toolTimeoutMs: 60000,
    // Terminal approval rework (spec §6): a countdown expiring DEFERS the
    // request to the pending queue (never denies). 'deny' restores the legacy
    // auto-deny-on-timeout behavior.
    approvalOnTimeout: 'defer',
    // Terminal approval rework (spec §6): a deferred request stays answerable
    // for 24 hours before it is marked 'expired'.
    pendingExpiryHours: 24,
    // Terminal approval rework (spec §6): at most 10 pending requests per chat.
    maxPendingApprovals: 10,
    // Phase 0: autonomous mode is off by default (gated tools
    // always prompt). No tools are auto-approved until the user opts in.
    autonomousMode: false,
    autonomousToolKinds: [],
    // D9 (item 27): the global default approval wait (seconds) — how long a
    // permission prompt's countdown runs before it expires (deferred under
    // approvalOnTimeout='defer'). A per-tool `approval_wait_seconds` argument
    // may extend it but never shorten it below this value; -1 (indefinite) is
    // always honored. Backward compatible: configs without the key load with
    // this default via deepMerge. The legacy `approvalTimeoutMs` key is removed.
    approvalWaitSeconds: 120,
  },
  // Phase 0: chat entry system. Open the most recent chat at
  // startup (the chat store that honors this comes in a later phase).
  chats: {
    openMode: 'most-recent',
  },
  // Phase 0: skills are enabled by default (the store + tools come
  // in a later phase; this flag gates them).
  skills: {
    enabled: true,
  },
  // Phase 5 (Subtask 6): context management defaults.
  context: {
    strategy: 'cascade',
    warnThreshold: 0.8,
    summarizeKeepRecent: 6,
    imageEvictKeepRecent: 4,
    imageLimit: {
      enabled: false,
      mode: 'count',
      value: 8,
    },
    // Shared context-budget ledger (plans/shared-context-ledger.md): the
    // server's total context pool, the projected-usage condense threshold, and
    // the output tokens reserved per in-flight request.
    poolTokens: 262144,
    condenseThreshold: 220000,
    reservedOutputTokens: 4096,
  },
  emergency: {
    // Default: Ctrl/Cmd+Shift+Escape. Overridable in config.json; the app
    // falls back through a candidate list at startup if registration fails.
    hotkey: 'CommandOrControl+Shift+Escape',
  },
  // M6: MCP client. The default memory server is the official MCP
  // knowledge-graph memory server (Node-based, persistent JSON store).
  // NOTE: the originally planned `mcp-memory-service` package does not exist
  // on npm, so this is the verified default. Swap via config.json.
  mcp: {
    servers: [
      {
        name: 'memory',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory'],
        env: {},
      },
    ],
    memoryServer: 'memory',
  },
  // M7: MCP host. Binds to 127.0.0.1 only (never the network) and requires a
  // random bearer token generated at startup. Port 8790 is unlikely to collide
  // with common local services.
  mcpHost: {
    enabled: true,
    port: 8790,
  },
  // UI preferences. The thinking stream defaults to the in-chat bubble.
  ui: {
    thinkingDisplay: 'bubble',
    // Phase 0: the context meter defaults to the small top-left bar.
    contextMeterPosition: 'top-left',
  },
  // Speech: local-first STT (whisper.cpp) + TTS (piper). Providers default to
  // 'off' (disabled); the user enables them in Settings.
  speech: {
    stt: { provider: 'off' },
    tts: { provider: 'off', autoRead: false },
  },
};

// Phase 0: config.json now lives in the app storage dir (was process.cwd()).
// migrateLegacyConfig() copies the old file over on first run (see storage.ts).
const CONFIG_PATH = Storage.configPath;
export function loadConfig(): AppConfig {
  // One-time: relocate the legacy cwd config.json into the storage dir.
  migrateLegacyConfig();
  let cfg: AppConfig;
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
      const user = JSON.parse(raw);
      cfg = deepMerge(structuredClone(DEFAULTS), user);
      // Item 28 (D4): one-time migration of a legacy llm.temperature → 1.0,
      // applied at the load/merge point so no agent/LLM construction ever sees
      // the pre-migration value. No-op when the file is missing or has no
      // explicit temperature field (defaults already give 1.0).
      applyTemperatureMigration(user, cfg);
    } else {
      cfg = structuredClone(DEFAULTS);
    }
  } catch (e) {
    console.warn('Failed to load config, using defaults:', e);
    cfg = structuredClone(DEFAULTS);
  }
  // Phase 3 (Part A): backward compatibility — pre-Phase 3 configs have no
  // `provider` field, so infer it from the baseUrl. Guard against a malformed
  // config.json (e.g. "llm": null or "llm": "x") that could leave cfg.llm
  // non-object and throw here — loadConfig() runs at module load in index.ts,
  // so a throw here crashes the app before the window even opens.
  if (!isPlainObject(cfg.llm)) {
    cfg.llm = structuredClone(DEFAULTS.llm);
  }
  if (!cfg.llm.provider) {
    cfg.llm.provider = inferProvider(cfg.llm.baseUrl);
  }
  return cfg;
}

/**
 * Phase 5 (Subtask 6): persist the given config to config.json (pretty-printed).
 * Used by the context panel to save auto-limit settings. Returns true on success.
 */
export function saveConfig(cfg: AppConfig): boolean {
  try {
    // Ensure the storage dir exists (fresh installs have no migrated config).
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    // Atomic write (same pattern as chat-store): serialize to a temp file, then
    // rename over the target. rename(2) is atomic on POSIX, so a crash mid-write
    // can never leave a truncated config.json — at worst a stale .tmp remains
    // (loadConfig ignores it; the next save overwrites it).
    const tmp = `${CONFIG_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, CONFIG_PATH);
    return true;
  } catch (e) {
    console.warn('Failed to save config:', e);
    return false;
  }
}

/**
 * Reset config.json to the brand-new-install defaults (DEFAULTS). Used by the
 * "Reset to default settings" button. Returns true on success.
 */
export function resetConfigToDefaults(): boolean {
  return saveConfig(structuredClone(DEFAULTS));
}

/**
 * Item 28 (D4): one-time startup migration — overwrite a legacy
 * `llm.temperature` in an EXISTING config.json with exactly 1.0.
 *
 * Rules:
 *  - Only fires when the on-disk file explicitly carries a numeric
 *    temperature different from 1.0 (a pre-migration legacy value). Missing
 *    file or missing field → do nothing (defaults already give 1.0).
 *  - Truly one-time: the fix is persisted immediately, and a marker flag
 *    (`migrations.tempOnePointZero: true`) is written alongside it, so later
 *    restarts neither re-run nor re-log the migration — even if the user
 *    deliberately sets another temperature afterwards (the flag suppresses it;
 *    the value is theirs to change).
 *  - Emits a single clear log line when it fires.
 *
 * `user` is the raw parsed config.json; `cfg` is the merged result that gets
 * returned, so both are patched in place before loadConfig() returns.
 */
function applyTemperatureMigration(user: unknown, cfg: AppConfig): void {
  try {
    if (!isPlainObject(user) || !isPlainObject((user as Record<string, unknown>).llm)) return;
    const rawLlm = (user as Record<string, unknown>).llm as Record<string, unknown>;
    const legacy = rawLlm.temperature;
    if (typeof legacy !== 'number' || Number.isNaN(legacy) || legacy === 1.0) return;
    // Already migrated on a previous startup — no-op, no log.
    if (cfg.migrations?.tempOnePointZero === true) return;
    cfg.llm.temperature = 1.0;
    rawLlm.temperature = 1.0;
    cfg.migrations = { ...(cfg.migrations ?? {}), tempOnePointZero: true };
    const userRec = user as Record<string, unknown>;
    const rawMigrations = isPlainObject(userRec.migrations) ? userRec.migrations : {};
    userRec.migrations = { ...rawMigrations, tempOnePointZero: true };
    saveConfig(cfg);
    console.log(`[config] Migrated legacy temperature ${legacy} → 1.0 (one-time fix; config.json updated)`);
  } catch (e) {
    console.warn('[config] temperature migration failed:', (e as Error).message);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Deep-merge `override` into `base` (plain objects merge recursively; arrays
 * and scalars replace). Exported so the `config:set` IPC can merge a partial
 * update from the renderer into the current config.
 */
export function deepMerge<T>(base: T, override: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    // A null override (e.g. "llm": null in config.json, or a null patch value
    // from config:set) must NOT clobber an existing section — treat it like
    // undefined and keep the base value.
    return (override === undefined || override === null ? base : (override as T));
  }
  const out: Record<string, unknown> = { ...base };
  for (const key of Object.keys(override)) {
    const b = (base as Record<string, unknown>)[key];
    const o = override[key];
    out[key] = isPlainObject(b) && isPlainObject(o) ? deepMerge(b, o) : o;
  }
  return out as T;
}
