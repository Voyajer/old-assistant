// Item 36 (D12): per-agent memory graphs with a global option.
//
// The assistant's long-term memory is scoped: there is ONE shared 'global'
// graph (the existing MCP memory server — the same instance the LLM's raw
// `memory__*` tools and the recall/save policy use, so all writers agree)
// plus one dedicated graph per agent in the pool. Each per-agent scope runs
// its OWN @modelcontextprotocol/server-memory process (a dedicated
// McpClientManager spawned lazily on first use; connected against a throwaway
// registry so no tools leak into any real registry).
//
// Persistence: every snapshot is written to memory/<scope>.json after each
// mutation and again at shutdown; a lazily-spawned scope restores its graph
// from its snapshot before serving. Migration: on the first startup after
// this change, the legacy single-graph data (the global server's existing
// state) is snapshotted to memory/global.json — i.e. the existing graph
// BECOMES 'global' (it was never agent-specific).
//
// Tool surface for the LLM (factory tools, snake_case, approval 'none'):
//   memory_save / memory_search / memory_list / memory_update / memory_delete
//     -> the main agent's OWN scope (MAIN_AGENT_NAME)
//   memory_global_save / _search / _list / _update / _delete
//     -> the shared 'global' scope
// The LLM also keeps the raw `memory__*` MCP tools (all bound to 'global').

import * as fs from 'fs';
import { McpClientManager } from './mcp-client';
import { MemoryGraphService, MemoryBackend } from './memory-graph';
import { Storage } from './storage';
import { ToolRegistry } from './registry';
import { AgentStore } from './agents';
import { loadConfig } from './config';
import { MemoryEdge, MemoryGraphResult, MemoryNode, RawUIEvent, Tool } from '../shared/types';

/** The shared scope name (the legacy single graph; the raw memory__* tools). */
export const GLOBAL_MEMORY_SCOPE = 'global';

/** A snapshot of one scope's knowledge graph (memory/<scope>.json). */
interface MemorySnapshot {
  scope: string;
  savedAt: number;
  entities: Array<{ name: string; entityType?: string; observations?: string[] }>;
  relations: Array<{ from: string; to: string; relationType?: string }>;
}

/** A backend over the shared (global) MCP memory server — no extra process. */
class GlobalMemoryBackend implements MemoryBackend {
  constructor(private mcp: McpClientManager) {}
  serverName(): string {
    return this.mcp.getMemoryServerName();
  }
  isConnected(): boolean {
    return this.mcp.isMemoryConnected();
  }
  tools() {
    return this.mcp.getMemoryServerTools();
  }
  call(toolName: string, args: Record<string, unknown>) {
    return this.mcp.callToolRaw(this.serverName(), toolName, args);
  }
}

/** A backend over a dedicated per-agent memory server process. */
class ScopeMemoryBackend implements MemoryBackend {
  constructor(private mcp: McpClientManager) {}
  serverName(): string {
    return this.mcp.getMemoryServerName();
  }
  isConnected(): boolean {
    return this.mcp.isMemoryConnected();
  }
  tools() {
    return this.mcp.getMemoryServerTools();
  }
  call(toolName: string, args: Record<string, unknown>) {
    return this.mcp.callToolRaw(this.serverName(), toolName, args);
  }
}

/** The per-scope memory manager (one MemoryGraphService per scope). */
export class MemoryGraphManager {
  private scopes = new Map<string, MemoryGraphService>();
  private scopeManagers = new Map<string, McpClientManager>();
  private spawnPromises = new Map<string, Promise<void>>();
  /** 'global' snapshots live in the shared server's own store file. */
  private globalSnapshotStore: string;

  constructor(
    private mcp: McpClientManager,
    private agents: AgentStore,
    private emit: (e: RawUIEvent) => void
  ) {
    this.globalSnapshotStore = Storage.memoryPath(GLOBAL_MEMORY_SCOPE);
    // The global scope is always available (it reuses the shared connection).
    this.scopes.set(GLOBAL_MEMORY_SCOPE, new MemoryGraphService(new GlobalMemoryBackend(mcp)));
  }

  /** True when `scope` is 'global' or a known agent name. */
  isValidScope(scope: string): boolean {
    return scope === GLOBAL_MEMORY_SCOPE || !!this.agents.get(scope);
  }

  /** The selectable scopes for the panel dropdown: 'global' first, then agents. */
  listScopes(): string[] {
    return [GLOBAL_MEMORY_SCOPE, ...this.agents.list().map((a) => a.name)];
  }

  /**
   * The MemoryGraphService for a scope (spawning its dedicated server on
   * first use). Returns null when the scope is unknown. Never throws — a
   * failed spawn leaves the scope unconnected (its service reports so).
   */
  async getScope(scope: string): Promise<MemoryGraphService | null> {
    if (!this.isValidScope(scope)) return null;
    const existing = this.scopes.get(scope);
    if (existing) return existing;
    const pending = this.spawnPromises.get(scope);
    if (pending) {
      await pending;
      return this.scopes.get(scope) ?? null;
    }
    const promise = this.spawnScope(scope).finally(() => this.spawnPromises.delete(scope));
    this.spawnPromises.set(scope, promise);
    await promise;
    return this.scopes.get(scope) ?? null;
  }

  /** Spawn a dedicated memory server for an agent scope + restore its snapshot. */
  private async spawnScope(scope: string): Promise<void> {
    if (this.scopes.has(scope)) return;
    const cfg = loadConfig();
    const base = cfg.mcp.servers.find((s) => s.name === cfg.mcp.memoryServer);
    if (!base) {
      this.emit({
        type: 'log',
        level: 'warn',
        message: `[memory] no MCP memory server configured — scope "${scope}" unavailable`,
      });
      return;
    }
    // A unique server name per scope (the manager namespaces by it).
    const serverName = `mem_${scope.replace(/[^a-zA-Z0-9]+/g, '_').toLowerCase()}`;
    const manager = new McpClientManager(
      { servers: [{ ...base, name: serverName }], memoryServer: serverName },
      this.emit
    );
    // Connect against a THROWAWAY registry so the scope's tools never leak
    // into any real (master/per-chat) registry.
    await manager.connectAll(new ToolRegistry());
    this.scopeManagers.set(scope, manager);
    const service = new MemoryGraphService(new ScopeMemoryBackend(manager));
    this.scopes.set(scope, service);
    if (!manager.isMemoryConnected()) {
      this.emit({
        type: 'log',
        level: 'warn',
        message: `[memory] scope "${scope}" server failed to connect — using its snapshot only`,
      });
      return;
    }
    // Restore the persisted graph (replayed as create_entities +
    // create_relations; duplicate names are skipped by the server).
    const snap = this.readSnapshot(scope);
    if (snap && (snap.entities.length > 0 || snap.relations.length > 0)) {
      await service.restore(snap.entities, snap.relations);
      this.emit({
        type: 'log',
        level: 'info',
        message: `[memory] restored scope "${scope}" from snapshot (${snap.entities.length} entities, ${snap.relations.length} relations)`,
      });
    }
  }

  // --- Graph access (never throws — structured status results) -------------

  getGraph(scope: string): Promise<MemoryGraphResult> {
    return this.getScope(scope).then((s) => s?.getGraph() ?? notConnectedResult(scope));
  }
  update(scope: string, id: string, newText: string): Promise<{ ok: boolean; message: string }> {
    return this.mutate(scope, (s) => s.update(id, newText));
  }
  delete(scope: string, id: string): Promise<{ ok: boolean; message: string }> {
    return this.mutate(scope, (s) => s.delete(id));
  }

  /** Run a mutation on the scope's service, then snapshot the graph to disk. */
  private async mutate(
    scope: string,
    fn: (s: MemoryGraphService) => Promise<{ ok: boolean; message: string }>
  ): Promise<{ ok: boolean; message: string }> {
    const service = await this.getScope(scope);
    if (!service) return { ok: false, message: `Unknown memory scope "${scope}".` };
    const res = await fn(service);
    if (res.ok) void this.snapshot(scope).catch((e) => console.warn(`[memory] snapshot failed:`, e));
    return res;
  }

  /**
   * App-quit cleanup: snapshot every live scope to disk, then close the
   * per-scope dedicated server processes. The SHARED global server is owned
   * by the main McpClientManager (closed separately in index.ts). Never throws.
   */
  async shutdown(): Promise<void> {
    try {
      await this.flushAll();
    } catch (e) {
      console.warn('[memory] flush on shutdown failed:', e);
    }
    const jobs = [...this.scopeManagers.values()].map((m) => m.shutdown().catch(() => {}));
    await Promise.all(jobs);
    this.scopeManagers.clear();
  }

  /** Snapshot every LIVE scope to disk (called on app quit). */
  async flushAll(): Promise<void> {
    const jobs: Promise<void>[] = [];
    for (const [scope, service] of this.scopes) {
      if (!service.isConnected()) continue;
      jobs.push(
        (async () => {
          try {
            const graph = await service.getGraph();
            if (graph.status === 'ok') this.writeSnapshot(scope, graph.nodes, graph.edges);
          } catch (e) {
            console.warn(`[memory] flush of scope "${scope}" failed:`, e);
          }
        })()
      );
    }
    await Promise.all(jobs);
  }

  // --- Persistence ----------------------------------------------------------

  /** Write memory/<scope>.json from a graph result (nodes/edges). */
  private writeSnapshot(scope: string, nodes: MemoryNode[], edges: MemoryEdge[]): void {
    const snap: MemorySnapshot = {
      scope,
      savedAt: Date.now(),
      entities: nodes.map((n) => ({ name: n.id, entityType: n.type ?? '', observations: (n.text ?? '').split('\n') })),
      relations: edges.map((e) => ({ from: e.source, to: e.target, relationType: e.label ?? '' })),
    };
    try {
      fs.mkdirSync(Storage.memoryDir, { recursive: true });
      fs.writeFileSync(Storage.memoryPath(scope), JSON.stringify(snap, null, 2));
    } catch (e) {
      console.warn(`[memory] could not write snapshot for "${scope}":`, (e as Error).message);
    }
  }

  private readSnapshot(scope: string): MemorySnapshot | null {
    try {
      const raw = fs.readFileSync(Storage.memoryPath(scope), 'utf8');
      const snap = JSON.parse(raw) as MemorySnapshot;
      if (!Array.isArray(snap.entities) || !Array.isArray(snap.relations)) return null;
      return snap;
    } catch {
      return null; // missing/corrupt — a fresh (empty) scope
    }
  }

  /** Snapshot one live scope (after mutations / on demand). */
  async snapshot(scope: string): Promise<void> {
    const service = this.scopes.get(scope);
    if (!service || !service.isConnected()) return;
    const graph = await service.getGraph();
    if (graph.status === 'ok') this.writeSnapshot(scope, graph.nodes, graph.edges);
  }

  /**
   * One-time migration: the legacy single memory graph becomes 'global'.
   * Runs after mcp.connectAll() at startup; when memory/global.json is absent
   * it snapshots the shared server's current (legacy) state to it. No-op
   * otherwise — the file then tracks the global scope like any other.
   */
  async migrateLegacyGlobal(): Promise<void> {
    if (fs.existsSync(this.globalSnapshotStore)) return;
    const service = this.scopes.get(GLOBAL_MEMORY_SCOPE)!;
    if (!service.isConnected()) {
      console.warn('[memory] migration skipped — the global memory server is not connected');
      return;
    }
    const graph = await service.getGraph();
    if (graph.status === 'ok') {
      this.writeSnapshot(GLOBAL_MEMORY_SCOPE, graph.nodes, graph.edges);
      console.log(
        `[memory] migrated legacy memory graph to scope "global" (${graph.nodes.length} entities, ${graph.edges.length} relations)`
      );
    } else {
      // Still write an empty marker so the migration is not retried every start.
      this.writeSnapshot(GLOBAL_MEMORY_SCOPE, [], []);
    }
  }

  // --- Memory-access chip (the renderer's "🧠" indicator) -------------------

  /**
   * The memory SCOPE a registry tool name belongs to (null when it is not a
   * memory tool): `memory__*` MCP tools -> 'global'; `memory_global_*` ->
   * 'global'; `memory_*` factory tools -> the main agent's own scope.
   */
  memoryScopeForTool(toolName: string, mainAgentName: string): string | null {
    if (toolName.startsWith(`${this.mcp.getMemoryServerName()}__`)) return GLOBAL_MEMORY_SCOPE;
    if (toolName.startsWith('memory_global_')) return GLOBAL_MEMORY_SCOPE;
    if (toolName.startsWith('memory_')) return mainAgentName;
    return null;
  }

  /** True when a registry tool name is any memory tool (for the chip). */
  isMemoryTool(toolName: string, mainAgentName: string): boolean {
    return this.memoryScopeForTool(toolName, mainAgentName) !== null;
  }

  // --- LLM-facing factory tools ---------------------------------------------

  /**
   * The scoped memory tools (five per scope). `memory_*` operate on the MAIN
   * agent's own graph; `memory_global_*` on the shared global graph. All
   * approval 'none' (memory does not control the computer). Registered in
   * every main-agent registry (per-chat) and in the master registry.
   */
  createScopedTools(scope: string, prefix: string): Tool[] {
    const label = scope === GLOBAL_MEMORY_SCOPE ? 'shared global' : `"${scope}"`;
    const svc = (): Promise<MemoryGraphService | null> => this.getScope(scope);
    return [
      {
        name: `${prefix}save`,
        description:
          `Save a durable fact to the ${label} memory graph. Pass an entity name (short, unique) and its observation text. Use for things that should persist across chats.`,
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'A short unique entity name (e.g. "user_name", "project_goal").' },
            entityType: { type: 'string', description: 'Optional category (e.g. "Person", "Project", "Preference").' },
            text: { type: 'string', description: 'The fact/observation to remember.' },
          },
          required: ['name', 'text'],
          additionalProperties: false,
        },
        approval: 'none' as const,
        async execute(input: { name?: string; entityType?: string; text?: string }) {
          const s = await svc();
          if (!s) return { content: `Memory scope "${scope}" is unavailable.`, isError: true };
          const res = await s.saveEntity(String(input?.name ?? ''), String(input?.text ?? ''), input?.entityType ?? '');
          return { content: res.ok ? `Saved to ${label} memory.` : res.message, isError: !res.ok };
        },
      },
      {
        name: `${prefix}search`,
        description: `Search the ${label} memory graph for entities/observations matching a query.`,
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string', description: 'What to look for (keywords).' } },
          required: ['query'],
          additionalProperties: false,
        },
        approval: 'none' as const,
        async execute(input: { query?: string }) {
          const s = await svc();
          if (!s) return { content: `Memory scope "${scope}" is unavailable.`, isError: true };
          const res = await s.search(String(input?.query ?? ''));
          return { content: res || 'No memories matched.' };
        },
      },
      {
        name: `${prefix}list`,
        description: `List every memory (entity + observations) in the ${label} graph.`,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        approval: 'none' as const,
        async execute() {
          const s = await svc();
          if (!s) return { content: `Memory scope "${scope}" is unavailable.`, isError: true };
          const graph = await s.getGraph();
          if (graph.status !== 'ok')
            return { content: `Could not list the ${label} memory: ${graph.message ?? graph.status}.`, isError: true };
          if (graph.nodes.length === 0) return { content: `The ${label} memory is empty.` };
          const lines = graph.nodes.map(
            (n) => `- [${n.id}]${n.type ? ` (${n.type})` : ''}: ${(n.text ?? '').split('\n').join('; ')}`
          );
          return { content: `${graph.totalNodes} memories:\n${lines.join('\n')}` };
        },
      },
      {
        name: `${prefix}update`,
        description: `Replace the text of one memory in the ${label} graph (id = entity name).`,
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'The entity name to update.' },
            text: { type: 'string', description: 'The new observation text.' },
          },
          required: ['id', 'text'],
          additionalProperties: false,
        },
        approval: 'none' as const,
        async execute(input: { id?: string; text?: string }) {
          const s = await svc();
          if (!s) return { content: `Memory scope "${scope}" is unavailable.`, isError: true };
          const res = await s.update(String(input?.id ?? ''), String(input?.text ?? ''));
          return { content: res.ok ? 'Memory updated.' : res.message, isError: !res.ok };
        },
      },
      {
        name: `${prefix}delete`,
        description: `Delete one memory from the ${label} graph (id = entity name).`,
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string', description: 'The entity name to delete.' } },
          required: ['id'],
          additionalProperties: false,
        },
        approval: 'none' as const,
        async execute(input: { id?: string }) {
          const s = await svc();
          if (!s) return { content: `Memory scope "${scope}" is unavailable.`, isError: true };
          const res = await s.delete(String(input?.id ?? ''));
          return { content: res.ok ? 'Memory deleted.' : res.message, isError: !res.ok };
        },
      },
    ];
  }

  /** Register the scoped + global factory tools into a registry (idempotent). */
  registerTools(reg: ToolRegistry, mainAgentName: string): void {
    for (const t of [...this.createScopedTools(mainAgentName, 'memory_'), ...this.createScopedTools(GLOBAL_MEMORY_SCOPE, 'memory_global_')]) {
      if (!reg.has(t.name)) reg.register(t);
    }
  }
}

/** A not-connected result for an unknown/unspawned scope. */
function notConnectedResult(scope: string): MemoryGraphResult {
  return {
    status: 'not-connected',
    message: `Memory scope "${scope}" is not connected.`,
    nodes: [],
    edges: [],
    truncated: false,
    totalNodes: 0,
    totalEdges: 0,
  };
}
