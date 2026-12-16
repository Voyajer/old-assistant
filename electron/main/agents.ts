// Multi-agent (agent pool): the static pool of agent definitions + sampling
// presets.
//
// One JSON file at `agents.json` in the storage root (see Storage.agentsPath)
// holding an AgentPool: { agents: AgentDefinition[], presets: SamplingPreset[] }.
// The pool is the set of named subagents the main agent can spawn (via
// agent_spawn) plus the user-made sampling presets that make each
// character unique (per-agent model + preset).
//
// On first run (no agents.json) seedAgents() writes sensible defaults: a
// 'default' SamplingPreset (temperature 1.0 / topP 0.95 — the// defaults), the main 'Assistant' agent (spawnable: false), and two spawnable
// subagents (researcher, coder).
//
// The store is deliberately simple and synchronous (the file is small),
// matching chat-store.ts / tasks.ts. All methods are safe to call before
// Storage.ensureDirs() has run (each write creates the dir).

import * as fs from 'fs';
import {
  AgentDefinition,
  AgentPool,
  SamplingParams,
  SamplingPreset,
} from '../shared/types';
import { AppConfig } from './config';
import { Storage } from './storage';

/**
 * The default toolset for subagents (spec: GUI access stays with the main
 * agent — no terminal/mouse/screenshot). Used when an AgentDefinition has no
 * explicit allowedTools. Phase 3 builds the per-agent filtered registry from
 * this list.
 */
export const SUBAGENT_DEFAULT_TOOLS: string[] = [
  'get_time', // registered as get_time (tools/time.ts) — the old 'time' name silently filtered nothing
  'list_context',
  'read_chat',
  'task_add',
  'task_done',
  'task_undone',
  'task_edit',
  'task_move',
  'task_del',
  'task_list',
  'task_summary',
  'agent_end',
  'agent_status',
  // Item 10: timer tools are part of every agent's default toolset.
  'timer_set',
  'timer_list',
  'timer_cancel',
];

/** The name of the main agent (the one the user talks to; never spawnable). */
export const MAIN_AGENT_NAME = 'Assistant';

/**
 * The seeded default pool (first run only). The 'default' preset mirrors the
 * config defaults (temperature 1.0 / topP 0.95). The main agent is
 * spawnable: false; the two subagents are spawnable and reference the
 * 'default' preset.
 */
function defaultPool(): AgentPool {
  return {
    presets: [
      { name: 'default', temperature: 1.0, topP: 0.95 },
    ],
    agents: [
      {
        name: MAIN_AGENT_NAME,
        persona:
          'The main assistant the user talks to. Helpful, direct, calm. ' +
          'Delegates focused subtasks to spawnable subagents when useful.',
        spawnable: false,
        samplingPreset: 'default',
      },
      {
        name: 'researcher',
        persona:
          'A focused research subagent. Gathers and verifies information, ' +
          'summarizes findings concisely, and cites sources. Works ' +
          'independently and reports back with a REPORT block.',
        spawnable: true,
        samplingPreset: 'default',
      },
      {
        name: 'coder',
        persona:
          'A focused coding subagent. Writes and edits code, runs builds and ' +
          'tests when permitted, and reports back with a REPORT block ' +
          'including the artifacts it produced.',
        spawnable: true,
        samplingPreset: 'default',
      },
    ],
  };
}

/**
 * The agent pool store: load / save / seed agents.json, plus per-agent and
 * per-preset accessors and the sampling resolver.
 *
 * - `load()` reads agents.json (null when missing/corrupt).
 * - `save(pool)` writes it atomically (temp file + rename).
 * - `seedAgents()` writes the default pool when agents.json is absent.
 * - `get(name)` / `list()` access agents; `upsert(agent)` / `remove(name)`
 *   mutate them.
 * - `getPresets()` / `upsertPreset(preset)` / `removePreset(name)` do the same
 *   for sampling presets.
 * - `resolveSampling(agent)` merges the agent's preset over the global config
 *   defaults (preset values win; unset preset fields fall back to config).
 */
export class AgentStore {
  /** Load the pool from disk (null when the file is missing or corrupt). */
  load(): AgentPool | null {
    const p = Storage.agentsPath;
    try {
      if (!fs.existsSync(p)) return null;
      const raw = fs.readFileSync(p, 'utf8');
      const pool = JSON.parse(raw) as AgentPool;
      if (!pool || !Array.isArray(pool.agents) || !Array.isArray(pool.presets)) {
        console.warn(`[agents] ${p} is not a valid agents file — ignoring`);
        return null;
      }
      // Backfill/validate so a hand-edited or older file is safe to use.
      pool.agents = pool.agents.filter(
        (a) => a && typeof a.name === 'string' && typeof a.persona === 'string'
      );
      for (const a of pool.agents) {
        a.spawnable = !!a.spawnable;
      }
      pool.presets = pool.presets.filter(
        (pr) => pr && typeof pr.name === 'string'
      );
      return pool;
    } catch (e) {
      console.warn(`[agents] failed to load ${p}:`, (e as Error).message);
      return null;
    }
  }

  /** Save the pool (atomic write: temp file + rename). */
  save(pool: AgentPool): void {
    const p = Storage.agentsPath;
    try {
      fs.mkdirSync(Storage.root, { recursive: true });
      const tmp = `${p}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(pool, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, p);
    } catch (e) {
      console.warn(`[agents] failed to save ${p}:`, (e as Error).message);
    }
  }

  /**
   * First-run seeding: when agents.json does not exist (or is corrupt), write
   * the default pool. Returns true when a seed was written.
   */
  seedAgents(): boolean {
    if (this.load()) return false;
    this.save(defaultPool());
    console.log(`[agents] seeded default agent pool at ${Storage.agentsPath}`);
    return true;
  }

  /**
   * Reset agents.json to the default pool (overwriting any user edits). Used
   * by the "Reset to default settings" button.
   */
  resetToDefaults(): void {
    this.save(defaultPool());
    console.log(`[agents] reset agent pool to defaults at ${Storage.agentsPath}`);
  }

  /** The pool, or the default pool when agents.json is missing/corrupt. */
  getPool(): AgentPool {
    return this.load() ?? defaultPool();
  }

  /** Find an agent by name (undefined when absent). */
  get(name: string): AgentDefinition | undefined {
    return this.getPool().agents.find((a) => a.name === name);
  }

  /** Every agent in the pool. */
  list(): AgentDefinition[] {
    return this.getPool().agents;
  }

  /**
   * Insert or update an agent (matched by name). Returns the updated pool.
   * A blank name is rejected (the pool is left unchanged).
   */
  upsert(agent: AgentDefinition): AgentPool {
    const name = (agent?.name ?? '').trim();
    if (!name) return this.getPool();
    const pool = this.getPool();
    const idx = pool.agents.findIndex((a) => a.name === name);
    const clean: AgentDefinition = {
      ...agent,
      name,
      persona: agent.persona ?? '',
      spawnable: !!agent.spawnable,
    };
    if (idx >= 0) pool.agents[idx] = clean;
    else pool.agents.push(clean);
    this.save(pool);
    return pool;
  }

  /** Remove an agent by name. Returns the updated pool (unchanged when absent). */
  remove(name: string): AgentPool {
    const pool = this.getPool();
    const before = pool.agents.length;
    pool.agents = pool.agents.filter((a) => a.name !== name);
    if (pool.agents.length !== before) this.save(pool);
    return pool;
  }

  /** Every sampling preset in the pool. */
  getPresets(): SamplingPreset[] {
    return this.getPool().presets;
  }

  /**
   * Insert or update a preset (matched by name). Returns the updated pool.
   * A blank name is rejected (the pool is left unchanged).
   */
  upsertPreset(preset: SamplingPreset): AgentPool {
    const name = (preset?.name ?? '').trim();
    if (!name) return this.getPool();
    const pool = this.getPool();
    const idx = pool.presets.findIndex((p) => p.name === name);
    const clean: SamplingPreset = { ...preset, name };
    if (idx >= 0) pool.presets[idx] = clean;
    else pool.presets.push(clean);
    this.save(pool);
    return pool;
  }

  /** Remove a preset by name. Returns the updated pool (unchanged when absent). */
  removePreset(name: string): AgentPool {
    const pool = this.getPool();
    const before = pool.presets.length;
    pool.presets = pool.presets.filter((p) => p.name !== name);
    if (pool.presets.length !== before) this.save(pool);
    return pool;
  }

  /**
   * Resolve the effective sampling params for an agent: the agent's preset
   * values, falling back to the global config defaults for anything the preset
   * does not set. An agent with no preset (or a missing preset name) gets the
   * plain config defaults. Only numeric values are passed through (so the LLM
   * request body can omit the rest).
   */
  resolveSampling(agent: AgentDefinition | undefined, cfg: AppConfig): SamplingParams {
    const out: SamplingParams = {
      temperature: typeof cfg.llm.temperature === 'number' ? cfg.llm.temperature : undefined,
      topP: typeof cfg.llm.topP === 'number' ? cfg.llm.topP : undefined,
      presencePenalty: typeof cfg.llm.presencePenalty === 'number' ? cfg.llm.presencePenalty : undefined,
      frequencyPenalty: typeof cfg.llm.frequencyPenalty === 'number' ? cfg.llm.frequencyPenalty : undefined,
      maxTokens: typeof cfg.llm.maxTokens === 'number' ? cfg.llm.maxTokens : undefined,
    };
    const presetName = agent?.samplingPreset;
    if (!presetName) return out;
    const preset = this.getPool().presets.find((p) => p.name === presetName);
    if (!preset) return out;
    if (typeof preset.temperature === 'number') out.temperature = preset.temperature;
    if (typeof preset.topP === 'number') out.topP = preset.topP;
    if (typeof preset.presencePenalty === 'number') out.presencePenalty = preset.presencePenalty;
    if (typeof preset.frequencyPenalty === 'number') out.frequencyPenalty = preset.frequencyPenalty;
    if (typeof preset.maxTokens === 'number') out.maxTokens = preset.maxTokens;
    return out;
  }
}
