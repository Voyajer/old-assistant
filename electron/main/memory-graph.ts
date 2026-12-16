import { MemoryEdge, MemoryGraphResult, MemoryNode } from '../shared/types';
import type { CallToolResult, Tool as McpTool } from '@modelcontextprotocol/sdk/types.js';

/**
 * Memory graph access for the dockable Memory panel.
 *
 * The assistant's long-term memory lives in an MCP memory server (see the
 * `mcp` section of config.json; the default is the official
 * @modelcontextprotocol/server-memory knowledge-graph server). This module
 * discovers that server's tools AT RUNTIME (list/dump, search, update,
 * delete) instead of hardcoding one server's tool names, and exposes a small
 * IPC surface for the renderer:
 *
 *   memory:graph   -> MemoryGraphResult (nodes + edges, or a clear status)
 *   memory:update  -> { ok, message }   (id, newText)
 *   memory:delete  -> { ok, message }   (id)
 *   memory:refresh -> MemoryGraphResult (same as memory:graph)
 *
 * Robustness: a missing/disconnected server or an unrecognized tool set
 * yields a structured status ('not-connected' / 'no-tools' / 'error') so the
 * UI can show a friendly message — it never throws to the renderer.
 */

/** Cap on displayed nodes (keeps the force layout performant). */
const MAX_NODES = 200;

/** Per-call timeout for graph fetches (a hung server must not wedge the panel). */
const GRAPH_TIMEOUT_MS = 20_000;

/** A graph as returned by the memory server (entities + relations). */
interface MemoryGraph {
  entities?: Array<{ name?: string; entityType?: string; observations?: string[] }>;
  relations?: Array<{ from?: string; to?: string; relationType?: string }>;
}

/** The memory server's discovered tools (by capability, not by exact name). */
interface DiscoveredTools {
  /** A tool that returns the whole graph (e.g. read_graph). */
  list?: McpTool;
  /** A tool that searches the graph (e.g. search_nodes). */
  search?: McpTool;
  /** A tool that can update an entity's observations (e.g. add_observations). */
  update?: McpTool;
  /** A tool that can delete an entity (e.g. delete_entities). */
  delete?: McpTool;
}

/**
 * Item 36 (D12): a single memory-graph backend — one MCP memory server
 * connection. The service is scope-agnostic: the MemoryGraphManager wires it
 * to either the shared 'global' server or a per-agent dedicated server.
 */
export interface MemoryBackend {
  /** The backend's server name (for logs/status messages). */
  serverName(): string;
  /** True when the server is connected. */
  isConnected(): boolean;
  /** The server's raw MCP tool list (empty when not connected). */
  tools(): McpTool[];
  /** Call a server tool by name (never throws — errors come via isError). */
  call(toolName: string, args: Record<string, unknown>): Promise<CallToolResult>;
}

export class MemoryGraphService {
  private backend: MemoryBackend;
  /** Cached tool discovery (recomputed on refresh / when the server reconnects). */
  private discovered: DiscoveredTools | null = null;
  private discoveredFor: string | null = null;

  constructor(backend: MemoryBackend) {
    this.backend = backend;
  }

  /** True when the underlying memory server is connected. */
  isConnected(): boolean {
    return this.backend.isConnected();
  }

  // --- Tool discovery -------------------------------------------------------

  /**
   * Discover the memory server's tools by capability. Tool names are matched
   * with ordered regexes (most specific first) so this works across memory
   * server implementations, not just the default one. Returns null when the
   * server is not connected; an empty object when it is connected but no
   * usable list/search tool was found.
   */
  private discoverTools(): DiscoveredTools | null {
    const serverName = this.backend.serverName();
    if (!this.backend.isConnected()) return null;
    // Re-discover when the server (re)connects: the tool list is captured at
    // connect time, so a reconnect yields a fresh list.
    if (this.discovered && this.discoveredFor === serverName) return this.discovered;

    const tools = this.backend.tools();
    const found: DiscoveredTools = {
      list:
        tools.find((t) => /read_graph|get_graph|dump|list_all|list_memories|list/i.test(t.name)) ??
        undefined,
      search:
        tools.find((t) => /search|recall|query/i.test(t.name)) ?? undefined,
      update:
        tools.find((t) => /add_observations|update|edit|modify|set/i.test(t.name)) ?? undefined,
      delete:
        tools.find((t) => /delete|remove/i.test(t.name)) ?? undefined,
    };
    this.discovered = found;
    this.discoveredFor = serverName;
    return found;
  }

  // --- Graph fetch ----------------------------------------------------------

  /**
   * Fetch the memory graph. Prefers a list/dump tool (whole graph); falls back
   * to a broad search (query "*") when the server only offers search. Edges
   * come from the server's relation fields when present, else there are none.
   */
  async getGraph(): Promise<MemoryGraphResult> {
    const tools = this.discoverTools();
    if (tools === null) {
      return {
        status: 'not-connected',
        message: `Memory server "${this.backend.serverName()}" is not connected.`,
        nodes: [],
        edges: [],
        truncated: false,
        totalNodes: 0,
        totalEdges: 0,
      };
    }

    const tool = tools.list ?? tools.search;
    if (!tool) {
      return {
        status: 'no-tools',
        message:
          'Memory server is connected but exposes no usable list/search tool ' +
          `(tools: ${this.backend.tools().map((t) => t.name).join(', ') || 'none'}).`,
        nodes: [],
        edges: [],
        truncated: false,
        totalNodes: 0,
        totalEdges: 0,
      };
    }

    let result: CallToolResult;
    try {
      const args = tools.list ? {} : { [this.queryArgKey(tool)]: '*' };
      result = await this.withTimeout(
        this.backend.call(tool.name, args),
        GRAPH_TIMEOUT_MS,
        `memory graph (${tool.name})`
      );
    } catch (e: any) {
      return {
        status: 'error',
        message: `Failed to fetch the memory graph: ${e?.message ?? e}`,
        nodes: [],
        edges: [],
        truncated: false,
        totalNodes: 0,
        totalEdges: 0,
      };
    }
    if (result.isError) {
      return {
        status: 'error',
        message: `Memory server error: ${this.firstText(result) || 'unknown error'}`,
        nodes: [],
        edges: [],
        truncated: false,
        totalNodes: 0,
        totalEdges: 0,
      };
    }

    const graph = this.parseGraph(result);
    return this.toResult(graph);
  }

  /** Convert a parsed graph into the IPC result (with the node cap applied). */
  private toResult(graph: MemoryGraph): MemoryGraphResult {
    const entities = (graph.entities ?? []).filter((e) => typeof e.name === 'string' && e.name);
    const nodes: MemoryNode[] = entities.map((e) => ({
      id: e.name as string,
      label: (e.name as string).slice(0, 40),
      type: e.entityType ?? '',
      text: (e.observations ?? []).join('\n'),
    }));

    // Edges from relation/linked fields when present (both endpoints must be
    // in the node set; self-loops are dropped).
    const ids = new Set(nodes.map((n) => n.id));
    const edges: MemoryEdge[] = [];
    for (const r of graph.relations ?? []) {
      if (typeof r.from === 'string' && typeof r.to === 'string' && r.from !== r.to) {
        if (ids.has(r.from) && ids.has(r.to)) {
          edges.push({ source: r.from, target: r.to, label: r.relationType ?? '' });
        }
      }
    }

    const truncated = nodes.length > MAX_NODES;
    return {
      status: 'ok',
      nodes: truncated ? nodes.slice(0, MAX_NODES) : nodes,
      edges: truncated ? edges.filter((e) => ids.has(e.source) && ids.has(e.target)) : edges,
      truncated,
      totalNodes: nodes.length,
      totalEdges: edges.length,
    };
  }

  /**
   * Extract a graph from a tool result: prefer structuredContent, then parse
   * the first text block as JSON. Accepts { entities, relations } directly or
   * wrapped in a common envelope ({ graph: {...} }, { data: {...} }).
   */
  private parseGraph(result: CallToolResult): MemoryGraph {
    const candidates: unknown[] = [];
    if (result.structuredContent) candidates.push(result.structuredContent);
    const textBlock = (result.content ?? []).find((b) => b.type === 'text');
    if (textBlock && 'text' in textBlock && typeof textBlock.text === 'string') {
      try {
        candidates.push(JSON.parse(textBlock.text));
      } catch {
        /* not JSON — no graph */
      }
    }
    for (const c of candidates) {
      const g = this.extractGraph(c);
      if (g) return g;
    }
    return { entities: [], relations: [] };
  }

  /** Unwrap a candidate value into a MemoryGraph (or null when it has none). */
  private extractGraph(value: unknown): MemoryGraph | null {
    if (typeof value !== 'object' || value === null) return null;
    const v = value as Record<string, unknown>;
    if (Array.isArray(v.entities) || Array.isArray(v.relations)) {
      return { entities: v.entities as MemoryGraph['entities'], relations: v.relations as MemoryGraph['relations'] };
    }
    // Common envelopes: { graph: {...} } or { data: {...} }.
    for (const key of ['graph', 'data', 'result']) {
      if (typeof v[key] === 'object' && v[key] !== null) {
        const inner = this.extractGraph(v[key]);
        if (inner) return inner;
      }
    }
    return null;
  }

  // --- Update / delete ------------------------------------------------------

  /**
   * Update a memory's text. The default server has no in-place edit, so the
   * text is stored as a single observation on the entity: existing
   * observations are removed first (delete_observations), then the new text is
   * added (add_observations). Servers with a real update tool use it directly.
   * Returns { ok, message } — never throws.
   */
  async update(id: string, newText: string): Promise<{ ok: boolean; message: string }> {
    const tools = this.discoverTools();
    if (tools === null) return { ok: false, message: 'Memory server is not connected.' };

    // (a) A dedicated update tool (non-default servers): call it with the
    //     entity name + new text under the most likely argument keys.
    if (tools.update && !/add_observations/i.test(tools.update.name)) {
      const props = this.propNames(tools.update);
      const nameKey = props.find((k) => /name|id|entity/i.test(k)) ?? 'name';
      const textKey = props.find((k) => /text|content|observation|value/i.test(k)) ?? 'content';
      const res = await this.safeCall(tools.update.name, {
        [nameKey]: id,
        [textKey]: newText,
      });
      return res.ok ? { ok: true, message: 'Memory updated.' } : { ok: false, message: res.message };
    }

    // (b) Default server (knowledge graph): replace the entity's observations.
    const add = tools.update; // add_observations matched the update regex
    if (!add) return { ok: false, message: 'Memory server exposes no update tool.' };

    // (b1) Remove the entity's current observations (best-effort: if the
    //      delete tool is missing or fails, the new text is still appended).
    // NOTE: tools.delete is the generic delete tool (e.g. delete_entities);
    // the observation-level tool must be looked up separately.
    const delObs = this.backend.tools().find((t) => /delete_observations/i.test(t.name));
    if (delObs) {
      const current = await this.fetchEntity(id);
      const obs = current?.observations ?? [];
      if (obs.length > 0) {
        await this.safeCall(delObs.name, {
          deletions: [{ entityName: id, observations: obs }],
        });
      }
    }

    // (b2) Add the new text as a single observation.
    const addRes = await this.safeCall(add.name, {
      observations: [{ entityName: id, contents: [newText] }],
    });
    if (!addRes.ok) return { ok: false, message: addRes.message };
    return { ok: true, message: 'Memory updated.' };
  }

  /**
   * Delete a memory (entity). Uses the server's delete tool with the most
   * likely argument shape (delete_entities takes { entityNames: [...] }).
   * Returns { ok, message } — never throws.
   */
  async delete(id: string): Promise<{ ok: boolean; message: string }> {
    const tools = this.discoverTools();
    if (tools === null) return { ok: false, message: 'Memory server is not connected.' };
    if (!tools.delete) return { ok: false, message: 'Memory server exposes no delete tool.' };

    const props = this.propNames(tools.delete);
    let args: Record<string, unknown>;
    if (/delete_entities/i.test(tools.delete.name) || props.some((k) => /entities|names/i.test(k))) {
      args = { entityNames: [id] };
    } else if (props.some((k) => /name|id/i.test(k))) {
      args = { [props.find((k) => /name|id/i.test(k))!]: id };
    } else {
      args = { name: id };
    }
    const res = await this.safeCall(tools.delete.name, args);
    return res.ok ? { ok: true, message: 'Memory deleted.' } : { ok: false, message: res.message };
  }

  // --- Item 36: save / search / restore --------------------------------------

  /**
   * Save a fact as an entity observation. Creates the entity when it does not
   * exist yet (create_entities), otherwise appends the observation
   * (add_observations). Returns { ok, message } — never throws.
   */
  async saveEntity(name: string, text: string, entityType?: string): Promise<{ ok: boolean; message: string }> {
    const tools = this.discoverTools();
    if (tools === null) return { ok: false, message: 'Memory server is not connected.' };
    const all = this.backend.tools();
    const create = all.find((t) => /create_entities/i.test(t.name));
    const add = tools.update ?? all.find((t) => /add_observations/i.test(t.name));
    if (!create && !add) return { ok: false, message: 'Memory server exposes no save tool.' };

    const existing = await this.fetchEntity(name);
    if (existing) {
      if (!add) return { ok: false, message: 'Memory server exposes no observation tool.' };
      const res = await this.safeCall(add.name, {
        observations: [{ entityName: name, contents: [text] }],
      });
      return res.ok ? { ok: true, message: 'Observation added.' } : { ok: false, message: res.message };
    }
    if (!create) return { ok: false, message: 'Memory server exposes no entity-creation tool.' };
    const res = await this.safeCall(create.name, {
      entities: [{ name, entityType: entityType || 'Memory', observations: [text] }],
    });
    return res.ok ? { ok: true, message: 'Memory saved.' } : { ok: false, message: res.message };
  }

  /**
   * Search the graph for a query. Returns a multi-line rendered string ('' when
   * nothing matches or the server is unavailable) — never throws.
   */
  async search(query: string): Promise<string> {
    const tools = this.discoverTools();
    if (tools === null) return '';
    const all = this.backend.tools();
    // Prefer a dedicated search tool; fall back to the whole-graph list with a
    // client-side name match.
    const searchTool = all.find((t) => /search_nodes|search/i.test(t.name));
    let graph: MemoryGraph | null = null;
    try {
      if (searchTool) {
        const result = await this.withTimeout(
          this.backend.call(searchTool.name, { [this.queryArgKey(searchTool)]: query }),
          GRAPH_TIMEOUT_MS,
          'memory search'
        );
        if (!result.isError) graph = this.parseGraph(result);
      } else if (tools.list) {
        const result = await this.withTimeout(this.backend.call(tools.list.name, {}), GRAPH_TIMEOUT_MS, 'memory list');
        if (!result.isError) graph = this.parseGraph(result);
      }
    } catch {
      return '';
    }
    if (!graph) return '';
    const q = query.toLowerCase();
    const entities = (graph.entities ?? []).filter(
      (e) =>
        typeof e.name === 'string' &&
        (e.name.toLowerCase().includes(q) || (e.observations ?? []).some((o) => o.toLowerCase().includes(q)))
    );
    if (entities.length === 0) return '';
    return entities
      .slice(0, 50)
      .map((e) => `- [${e.name}]${e.entityType ? ` (${e.entityType})` : ''}: ${(e.observations ?? []).join('; ')}`)
      .join('\n');
  }

  /**
   * Restore a persisted snapshot into this (empty, freshly spawned) graph by
   * replaying create_entities + create_relations. Best-effort: individual
   * failures are logged but do not abort the restore (the server skips
   * duplicate names/relations anyway). Never throws.
   */
  async restore(
    entities: Array<{ name: string; entityType?: string; observations?: string[] }>,
    relations: Array<{ from: string; to: string; relationType?: string }>
  ): Promise<void> {
    const tools = this.discoverTools();
    if (tools === null) return;
    const all = this.backend.tools();
    const createEnt = all.find((t) => /create_entities/i.test(t.name));
    const createRel = all.find((t) => /create_relations/i.test(t.name));
    if (!createEnt && !createRel) return;
    // Chunk entities (10 per call keeps each round-trip small).
    for (let i = 0; i < entities.length; i += 10) {
      const chunk = entities.slice(i, i + 10);
      if (createEnt) {
        await this.safeCall(createEnt.name, {
          entities: chunk.map((e) => ({ name: e.name, entityType: e.entityType || 'Memory', observations: e.observations ?? [] })),
        });
      }
    }
    for (let i = 0; i < relations.length; i += 25) {
      const chunk = relations.slice(i, i + 25);
      if (createRel) {
        await this.safeCall(createRel.name, {
          relations: chunk.map((r) => ({ from: r.from, to: r.to, relationType: r.relationType || 'related' })),
        });
      }
    }
  }

  // --- Helpers --------------------------------------------------------------

  /** Fetch one entity's current observations (for the update flow). */
  private async fetchEntity(id: string): Promise<{ name?: string; observations?: string[] } | null> {
    const tools = this.discovered;
    if (!tools) return null;
    const open = tools.list ? this.backend.tools().find((t) => /open_nodes/i.test(t.name)) : undefined;
    const tool = open ?? tools.search;
    if (!tool) return null;
    const args = open ? { names: [id] } : { [this.queryArgKey(tool)]: id };
    try {
      const result = await this.withTimeout(
        this.backend.call(tool.name, args),
        GRAPH_TIMEOUT_MS,
        `memory fetch entity (${tool.name})`
      );
      if (result.isError) return null;
      const graph = this.parseGraph(result);
      return (graph.entities ?? []).find((e) => e.name === id) ?? null;
    } catch {
      return null;
    }
  }

  /** Call a memory-server tool, mapping failures to { ok: false, message }. */
  private async safeCall(toolName: string, args: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
    try {
      const result = await this.withTimeout(
        this.backend.call(toolName, args),
        GRAPH_TIMEOUT_MS,
        `memory ${toolName}`
      );
      if (result.isError) {
        return { ok: false, message: this.firstText(result) || 'Memory server returned an error.' };
      }
      return { ok: true, message: this.firstText(result) || 'ok' };
    } catch (e: any) {
      return { ok: false, message: `${toolName} failed: ${e?.message ?? e}` };
    }
  }

  /** The string argument name a search tool expects (default 'query'). */
  private queryArgKey(tool: McpTool): string {
    const props = (tool.inputSchema?.properties ?? {}) as Record<string, { type?: string }>;
    const keys = Object.keys(props);
    return keys.find((k) => /query|text|search|^q$/i.test(k)) ?? 'query';
  }

  /** The property names of a tool's input schema ({} when none). */
  private propNames(tool: McpTool): string[] {
    const props = (tool.inputSchema?.properties ?? {}) as Record<string, unknown>;
    return Object.keys(props);
  }

  /** The first text block of a tool result ('' when none). */
  private firstText(result: CallToolResult): string {
    const block = (result.content ?? []).find((b) => b.type === 'text');
    return block && 'text' in block ? (block as { text: string }).text : '';
  }

  private withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      p.then(
        (v) => {
          clearTimeout(t);
          resolve(v);
        },
        (e) => {
          clearTimeout(t);
          reject(e);
        }
      );
    });
  }
}
