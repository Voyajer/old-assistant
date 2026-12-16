import { McpServerConfig } from './config';
import { ToolRegistry } from './registry';
import {
  ContentPart,
  MemoryClient,
  McpServerStatus,
  Tool,
  ToolContext,
  ToolResult,
  RawUIEvent,
} from '../shared/types';
// The MCP SDK is ESM-only. We import its *type* definitions here (type-only,
// erased at compile time) and load the runtime classes via dynamic import()
// below, because a CommonJS module cannot statically `import` an ESM package
// under `module: Node16`.
import type {
  CallToolResult,
  ImageContent,
  TextContent,
  Tool as McpTool,
} from '@modelcontextprotocol/sdk/types.js';

/** Per-server connection timeout (spawn + MCP handshake). npx cold starts can be slow. */
const CONNECT_TIMEOUT_MS = 30_000;
/** Per-call timeout for recall/save so a hung server never blocks a task. */
const CALL_TIMEOUT_MS = 15_000;

/** Structural view of the MCP client we actually use (avoids coupling to SDK internals). */
interface McpClientLike {
  connect(transport: unknown): Promise<void>;
  listTools(): Promise<{ tools: McpTool[] }>;
  callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<CallToolResult>;
  close(): Promise<void>;
}

interface McpTransportLike {
  close(): Promise<void>;
}

interface StdioParams {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  stderr?: 'inherit' | 'pipe' | 'ignore';
}

interface LoadedSdk {
  Client: new (info: { name: string; version: string }) => McpClientLike;
  StdioClientTransport: new (params: StdioParams) => McpTransportLike;
}

let sdk: LoadedSdk | null = null;

/** Load the ESM MCP SDK once, at runtime, via dynamic import. */
async function loadSdk(): Promise<LoadedSdk> {
  if (sdk) return sdk;
  const [clientMod, stdioMod] = await Promise.all([
    import('@modelcontextprotocol/sdk/client'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
  ]);
  sdk = {
    Client: (clientMod as { Client: unknown }).Client as LoadedSdk['Client'],
    StdioClientTransport: (stdioMod as { StdioClientTransport: unknown })
      .StdioClientTransport as LoadedSdk['StdioClientTransport'],
  };
  return sdk;
}

interface Connection {
  client: McpClientLike;
  transport: McpTransportLike;
  command: string; // exact command line, for clear failure logs
}

/**
 * M6: MCP client. Connects to each configured local MCP server over stdio,
 * wraps each server's tools as `Tool` objects (prefixed `${server}__${tool}`)
 * in the shared ToolRegistry, and exposes the memory server's recall/save
 * operations for the memory policy.
 *
 * Robustness: a server that fails to start or times out is logged (with the
 * exact command) and skipped — it never crashes the app or blocks a task.
 */
export class McpClientManager {
  private servers: McpServerConfig[];
  private memoryServerName: string;
  private emit: (e: RawUIEvent) => void;
  private connections = new Map<string, Connection>();
  /** Per-server tool lists (raw MCP tools), kept for the memory-graph module. */
  private serverTools = new Map<string, McpTool[]>();
  /** Per-server startup error message (set when a server fails to connect). */
  private serverErrors = new Map<string, string>();
  private memorySearchTool?: McpTool;
  private memorySaveTool?: McpTool;

  constructor(mcp: { servers: McpServerConfig[]; memoryServer: string }, emit: (e: RawUIEvent) => void) {
    this.servers = mcp.servers ?? [];
    this.memoryServerName = mcp.memoryServer;
    this.emit = emit;
  }

  private log(level: 'info' | 'warn' | 'error', message: string): void {
    const line = `[mcp] ${message}`;
    // Console for the terminal (verification) + UI event for the renderer.
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
    try {
      this.emit({ type: 'log', level, message });
    } catch {
      /* emit may be unavailable before the window exists; console already logged */
    }
  }

  /** True once the memory server is connected and exposes a search tool. */
  isMemoryAvailable(): boolean {
    return this.connections.has(this.memoryServerName) && !!this.memorySearchTool;
  }

  /** The configured memory server's name (from config.json `mcp.memoryServer`). */
  getMemoryServerName(): string {
    return this.memoryServerName;
  }

  /** True when the memory server is connected (regardless of its tools). */
  isMemoryConnected(): boolean {
    return this.connections.has(this.memoryServerName);
  }

  /**
   * The memory server's raw MCP tool list (empty when not connected). Used by
   * the memory-graph module to discover list/search/update/delete tools at
   * runtime instead of hardcoding tool names.
   */
  getMemoryServerTools(): McpTool[] {
    return this.serverTools.get(this.memoryServerName) ?? [];
  }

  /**
   * True when a registry tool name belongs to the memory server. MCP tools are
   * namespaced as `${serverName}__${toolName}` (see wrapTool), so the prefix
   * check is exact. Used by the agent loop to emit 'memory-access' events.
   */
  isMemoryTool(toolName: string): boolean {
    return toolName.startsWith(`${this.memoryServerName}__`);
  }

  /**
   * Read-only status snapshot of every configured external server (for the
   * MCP status panel). Connected servers report their cached tool list;
   * failed servers report the startup error; servers not yet attempted
   * (or still connecting) report 'not-started'.
   */
  getStatus(): McpServerStatus[] {
    return this.servers.map((server) => {
      const connected = this.connections.has(server.name);
      const tools = this.serverTools.get(server.name) ?? [];
      const error = this.serverErrors.get(server.name);
      return {
        name: server.name,
        kind: 'external' as const,
        transport: `stdio: ${this.commandLine(server)}`,
        state: connected ? ('connected' as const) : error ? ('error' as const) : ('not-started' as const),
        ...(error ? { error } : {}),
        toolCount: tools.length,
        tools: tools.map((t) => ({ name: t.name, description: t.description ?? '' })),
      };
    });
  }

  /**
   * Connect to every configured server, wrapping and registering their tools.
   * Runs in the background at startup; a failing server is logged and skipped.
   */
  async connectAll(registry: ToolRegistry): Promise<void> {
    if (this.servers.length === 0) {
      this.log('info', 'no MCP servers configured; skipping');
      return;
    }
    this.log('info', `connecting to ${this.servers.length} MCP server(s)…`);
    for (const server of this.servers) {
      try {
        await this.connectOne(server, registry);
      } catch (e: any) {
        const cmd = this.commandLine(server);
        const msg = `server "${server.name}" failed to start: ${e?.message ?? e} (command: ${cmd})`;
        this.log('error', msg);
        // Remember the failure so the MCP status panel can show it (red dot).
        this.serverErrors.set(server.name, msg);
      }
    }
    this.log('info', `MCP startup complete: ${this.connections.size}/${this.servers.length} server(s) connected`);
  }

  private async connectOne(server: McpServerConfig, registry: ToolRegistry): Promise<void> {
    const { Client, StdioClientTransport } = await loadSdk();
    const transport = new StdioClientTransport({
      command: server.command,
      args: server.args ?? [],
      env: server.env,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'assistant', version: '0.1.0' });

    try {
      await this.withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, `connect to "${server.name}"`);
    } catch (e) {
      // Connection failed/timed out: make sure we don't leak the child process.
      await transport.close().catch(() => {});
      throw e;
    }

    const { tools } = await client.listTools();
    this.connections.set(server.name, { client, transport, command: this.commandLine(server) });
    this.serverTools.set(server.name, tools);

    let registered = 0;
    for (const t of tools) {
      const wrapped = this.wrapTool(server.name, t);
      try {
        registry.register(wrapped);
        registered++;
      } catch (e: any) {
        this.log('warn', `could not register ${server.name}__${t.name}: ${e?.message ?? e}`);
      }
    }

    if (server.name === this.memoryServerName) {
      this.detectMemoryTools(tools);
    }

    this.log(
      'info',
      `server "${server.name}" connected (${tools.length} tools, ${registered} registered): ${tools
        .map((t) => t.name)
        .join(', ') || '(none)'}`
    );
  }

  /** Wrap an MCP tool as a registry `Tool`, prefixed to avoid name collisions. */
  private wrapTool(serverName: string, t: McpTool): Tool {
    const name = `${serverName}__${t.name}`;
    const manager = this;
    return {
      name,
      description: t.description ?? `MCP tool ${t.name} from server ${serverName}.`,
      inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
      // MCP tools (e.g. memory) do not control the computer, so they are not
      // approval-gated. The native computer-control tools remain gated.
      approval: 'none',
      async execute(input: any, _ctx: ToolContext): Promise<ToolResult> {
        return manager.callTool(serverName, t.name, input ?? {});
      },
    };
  }

  /**
   * Call a specific server's tool by name and return the RAW MCP result
   * (including structuredContent). Used by the memory-graph module, which
   * needs the structured { entities, relations } payload. Never throws: a
   * missing server or failed call is reported via isError on the result.
   */
  async callToolRaw(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<CallToolResult> {
    const conn = this.connections.get(serverName);
    if (!conn) {
      return {
        content: [{ type: 'text', text: `MCP server "${serverName}" is not connected.` }],
        isError: true,
      };
    }
    try {
      return await this.withTimeout(
        conn.client.callTool({ name: toolName, arguments: args }),
        CALL_TIMEOUT_MS,
        `call ${serverName}__${toolName}`
      );
    } catch (e: any) {
      return {
        content: [
          { type: 'text', text: `MCP tool ${serverName}__${toolName} failed: ${e?.message ?? e}` },
        ],
        isError: true,
      };
    }
  }

  /**
   * Call a specific server's tool by name. Used both by the wrapped tools and
   * by the memory recall/save policy.
   */
  async callTool(serverName: string, toolName: string, args: Record<string, unknown>): Promise<ToolResult> {
    const conn = this.connections.get(serverName);
    if (!conn) {
      return { content: `MCP server "${serverName}" is not connected.`, isError: true };
    }
    try {
      const result = await this.withTimeout(
        conn.client.callTool({ name: toolName, arguments: args }),
        CALL_TIMEOUT_MS,
        `call ${serverName}__${toolName}`
      );
      return this.toToolResult(result);
    } catch (e: any) {
      return { content: `MCP tool ${serverName}__${toolName} failed: ${e?.message ?? e}`, isError: true };
    }
  }

  /** Convert an MCP CallToolResult into a ToolResult (text, or ContentPart[] with images). */
  private toToolResult(result: CallToolResult): ToolResult {
    const isError = !!result.isError;
    const parts: ContentPart[] = [];
    for (const block of result.content ?? []) {
      if (block.type === 'text') {
        parts.push({ type: 'text', text: (block as TextContent).text });
      } else if (block.type === 'image') {
        const img = block as ImageContent;
        const mime = img.mimeType || 'image/png';
        parts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${img.data}` } });
      }
      // Other content block types are ignored for tool results.
    }

    // If the server returned structured data but no content blocks, surface it as text.
    if (parts.length === 0 && result.structuredContent) {
      parts.push({ type: 'text', text: JSON.stringify(result.structuredContent, null, 2) });
    }

    // All-text results collapse to a plain string; mixed/image results pass through as parts.
    if (parts.length > 0 && parts.every((p) => p.type === 'text')) {
      return { content: parts.map((p) => p.text ?? '').join('\n'), isError };
    }
    if (parts.length > 0) {
      return { content: parts, isError };
    }
    return { content: isError ? 'MCP tool returned no content.' : '(no content)', isError };
  }

  // --- Memory policy (recall / save) -------------------------------------

  /** Pick the memory server's search + save tools from its tool list. */
  private detectMemoryTools(tools: McpTool[]): void {
    const search =
      tools.find((t) => /search/i.test(t.name)) ??
      tools.find((t) => /recall/i.test(t.name)) ??
      tools.find((t) => /query/i.test(t.name));
    const save =
      tools.find((t) => /create_entities/i.test(t.name)) ??
      tools.find((t) => /add_observations/i.test(t.name)) ??
      tools.find((t) => /save/i.test(t.name)) ??
      tools.find((t) => /create/i.test(t.name)) ??
      tools.find((t) => /add/i.test(t.name));
    this.memorySearchTool = search;
    this.memorySaveTool = save;
    if (search || save) {
      this.log(
        'info',
        `memory server "${this.memoryServerName}": recall tool = ${search?.name ?? '(none)'}, save tool = ${save?.name ?? '(none)'}`
      );
    } else {
      this.log('warn', `memory server "${this.memoryServerName}" exposes no recognizable search/save tools`);
    }
  }

  /**
   * Recall memories relevant to `query` from the memory server. Returns a
   * formatted multi-line string, or '' if the server is unavailable or nothing
   * matches. Never throws — a down server simply yields no memories.
   */
  async recall(query: string): Promise<string> {
    const conn = this.connections.get(this.memoryServerName);
    const tool = this.memorySearchTool;
    if (!conn || !tool) return '';
    try {
      const key = this.queryArgKey(tool);
      const result = await this.withTimeout(
        conn.client.callTool({ name: tool.name, arguments: { [key]: query } }),
        CALL_TIMEOUT_MS,
        'memory recall'
      );
      if (result.isError) return '';
      return this.formatRecall(result);
    } catch {
      return '';
    }
  }

  /** Save a durable fact to the memory server. Never throws. */
  async save(content: string): Promise<void> {
    const conn = this.connections.get(this.memoryServerName);
    const tool = this.memorySaveTool;
    if (!conn || !tool) return;
    try {
      await this.withTimeout(
        conn.client.callTool({ name: tool.name, arguments: this.buildSaveArgs(content) }),
        CALL_TIMEOUT_MS,
        'memory save'
      );
    } catch {
      /* best-effort; the LLM also has the raw prefixed tools */
    }
  }

  /** A MemoryClient wired to the MCP memory server (for ToolContext.memory). */
  getMemoryClient(): MemoryClient {
    return {
      recall: (query: string) => this.recall(query),
      save: (content: string) => this.save(content),
    };
  }

  /** Find the string argument name a search tool expects (default 'query'). */
  private queryArgKey(tool: McpTool): string {
    const props = (tool.inputSchema?.properties ?? {}) as Record<string, { type?: string }>;
    const keys = Object.keys(props);
    return keys.find((k) => /query|text|search|^q$/i.test(k)) ?? 'query';
  }

  /** Build the save tool's arguments from a plain content string. */
  private buildSaveArgs(content: string): Record<string, unknown> {
    const tool = this.memorySaveTool;
    if (!tool) return { content };
    if (/create_entities/i.test(tool.name)) {
      return {
        entities: [
          {
            name: `note_${Date.now().toString(36)}`,
            entityType: 'Memory',
            observations: [content],
          },
        ],
      };
    }
    const props = (tool.inputSchema?.properties ?? {}) as Record<string, { type?: string }>;
    const key = Object.keys(props).find((k) => props[k]?.type === 'string') ?? 'content';
    return { [key]: content };
  }

  /** Render a search result as readable lines for the system prompt. */
  private formatRecall(result: CallToolResult): string {
    interface Entity {
      name?: string;
      entityType?: string;
      observations?: string[];
    }
    const render = (entities: Entity[]): string =>
      entities
        .map((e) => {
          const obs = (e.observations ?? []).join('; ');
          return `- [${e.name ?? '?'}]${e.entityType ? ` (${e.entityType})` : ''}: ${obs}`;
        })
        .join('\n');

    // Prefer structured content when the server provides it.
    const sc = result.structuredContent as { entities?: Entity[] } | undefined;
    if (sc?.entities && sc.entities.length > 0) return render(sc.entities);

    // Fallback: parse the first text block as JSON.
    const textBlock = (result.content ?? []).find((b): b is TextContent => b.type === 'text');
    if (textBlock?.text) {
      try {
        const parsed = JSON.parse(textBlock.text) as { entities?: Entity[] };
        if (Array.isArray(parsed.entities) && parsed.entities.length > 0) return render(parsed.entities);
      } catch {
        /* not JSON — fall through to raw text */
      }
      return textBlock.text;
    }
    return '';
  }

  // --- Lifecycle ---------------------------------------------------------

  /** Shut down all server processes (called on app quit). */
  async shutdown(): Promise<void> {
    for (const [name, conn] of this.connections) {
      try {
        await conn.client.close();
      } catch {
        /* ignore */
      }
      try {
        await conn.transport.close();
      } catch {
        /* ignore */
      }
      this.log('info', `server "${name}" shut down`);
    }
    this.connections.clear();
    this.serverTools.clear();
    this.serverErrors.clear();
  }

  private commandLine(server: McpServerConfig): string {
    return [server.command, ...(server.args ?? [])].join(' ');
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
