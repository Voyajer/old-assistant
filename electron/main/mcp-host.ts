import * as http from 'http';
import * as crypto from 'crypto';
import { AppConfig } from './config';
import { ToolRegistry } from './registry';
import {
  ApprovalDecision,
  ContentPart,
  DisplayBackend,
  MemoryClient,
  McpServerStatus,
  PtyManager,
  StopFlag,
  ToolCall,
  ToolContext,
  ToolResult,
  RawUIEvent,
} from '../shared/types';
// The MCP SDK is ESM-only. We import its *type* definitions here (type-only,
// erased at compile time) and load the runtime classes via dynamic import()
// below, because a CommonJS module cannot statically `import` an ESM package
// under `module: Node16` (same pattern as mcp-client.ts).
import type {
  CallToolRequest,
  CallToolResult,
  ImageContent,
  ListToolsRequest,
  ListToolsResult,
  TextContent,
  Tool as McpTool,
} from '@modelcontextprotocol/sdk/types.js';

/**
 * M7: MCP host. Exposes the assistant's own tools (terminal, screenshot,
 * mouse, time, and the MCP-client's memory__* tools) to other apps on this
 * machine as an MCP server.
 *
 * Transport: local Streamable HTTP, bound to 127.0.0.1 ONLY. The assistant is
 * a long-running GUI app, so a local HTTP endpoint is more usable than stdio
 * (which would require each client to spawn the host as a child process).
 *
 * Security: a bearer token guards the endpoint. Every request to the /mcp
 * endpoint must carry `Authorization: Bearer <token>` or it is rejected with
 * 401. This is a local-trust model: the token prevents other local processes
 * from trivially driving the user's computer.
 *
 * Token source: if `mcpHost.token` is set in config.json, that stable token
 * is used (so external clients like Zoo can keep a static config across
 * restarts). Otherwise a random token is generated at startup and logged to
 * the console (the previous behavior).
 *
 * CRITICAL — approval gate: host-side calls to tools with `approval: 'gated'`
 * (terminal, mouse) go through the SAME PermissionGate the agent loop uses
 * (Phase 0). The gate emits the `approval-request` UIEvent, awaits the user's
 * decision (or a timeout → deny), and the host returns an error result to the
 * MCP client if denied. An external app cannot move the user's mouse or run
 * commands without the user clicking Allow in the assistant UI.
 *
 * Robustness: if the port is in use or binding fails, the host logs a clear
 * error and the app continues without it — it never crashes the app.
 */

/** Structural view of the low-level MCP Server we actually use. */
interface McpServerLike {
  connect(transport: unknown): Promise<void>;
  close(): Promise<void>;
  setRequestHandler(requestSchema: unknown, handler: (request: any) => unknown): void;
}

interface McpTransportLike {
  start(): Promise<void>;
  close(): Promise<void>;
  handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
}

interface LoadedSdk {
  Server: new (
    info: { name: string; version: string },
    options?: { capabilities?: Record<string, unknown> }
  ) => McpServerLike;
  StreamableHTTPServerTransport: new (options?: {
    sessionIdGenerator?: () => string;
  }) => McpTransportLike;
  ListToolsRequestSchema: unknown;
  CallToolRequestSchema: unknown;
}

let sdk: LoadedSdk | null = null;

/** Load the ESM MCP SDK once, at runtime, via dynamic import. */
async function loadSdk(): Promise<LoadedSdk> {
  if (sdk) return sdk;
  const [serverMod, httpMod, typesMod] = await Promise.all([
    import('@modelcontextprotocol/sdk/server'),
    import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ]);
  sdk = {
    Server: (serverMod as { Server: unknown }).Server as LoadedSdk['Server'],
    StreamableHTTPServerTransport: (httpMod as { StreamableHTTPServerTransport: unknown })
      .StreamableHTTPServerTransport as LoadedSdk['StreamableHTTPServerTransport'],
    ListToolsRequestSchema: (typesMod as { ListToolsRequestSchema: unknown }).ListToolsRequestSchema,
    CallToolRequestSchema: (typesMod as { CallToolRequestSchema: unknown }).CallToolRequestSchema,
  };
  return sdk;
}

export interface McpHostDeps {
  /** The shared ToolRegistry (native tools + MCP-client tools). */
  registry: ToolRegistry;
  /** The `mcpHost` config section. */
  config: AppConfig['mcpHost'];
  /** Send UIEvents to the renderer (approval banner, logs). */
  emit: (e: RawUIEvent) => void;
  /**
   * The SAME PermissionGate the agent loop uses (index.ts): suspends until the
   * user decides (or a timeout → deny). The gate emits the approval UIEvents.
   */
  requestApproval: (call: ToolCall) => Promise<ApprovalDecision>;
  /** ToolContext pieces for host-side tool execution. */
  stop: StopFlag;
  pty?: PtyManager;
  display?: DisplayBackend;
  memory?: MemoryClient;
}

export class McpHost {
  private deps: McpHostDeps;
  private token: string;
  private server: http.Server | null = null;
  private mcpServer: McpServerLike | null = null;
  private transport: McpTransportLike | null = null;
  private started = false;
  /** Set when start() fails (e.g. port in use); null when no failure. */
  private startError: string | null = null;

  constructor(deps: McpHostDeps) {
    this.deps = deps;
    // Stable token from config.json when set (so external MCP clients can use
    // a static config across restarts); otherwise a random token generated
    // fresh on every startup (logged to the console at start()).
    const configured = this.deps.config.token?.trim();
    this.token = configured && configured.length > 0 ? configured : crypto.randomBytes(24).toString('hex');
  }

  /** The local endpoint clients connect to (127.0.0.1 only). */
  get endpoint(): string {
    return `http://127.0.0.1:${this.deps.config.port}/mcp`;
  }

  /** The bearer token clients must send (Authorization: Bearer <token>). */
  get bearerToken(): string {
    return this.token;
  }

  /** True once the HTTP server is bound and serving. */
  isRunning(): boolean {
    return this.started;
  }

  /**
   * The bearer token, MASKED for display (first 4 chars + '••••'). The full
   * token is only ever logged to the startup console, never sent to the
   * renderer.
   */
  get maskedToken(): string {
    return this.token.slice(0, 4) + '••••';
  }

  /**
   * Read-only status snapshot of the internal host (for the MCP status
   * panel). When running, the tool list is what the host actually serves
   * (the shared registry); when not running it exposes nothing.
   */
  getStatus(): McpServerStatus {
    const tools = this.started ? this.deps.registry.list() : [];
    return {
      name: 'assistant (internal)',
      kind: 'internal',
      transport: this.endpoint,
      state: this.started ? 'connected' : this.startError ? 'error' : 'not-started',
      ...(this.startError ? { error: this.startError } : {}),
      toolCount: tools.length,
      tools: tools.map((t) => ({ name: t.name, description: t.description ?? '' })),
    };
  }

  private log(level: 'info' | 'warn' | 'error', message: string): void {
    const line = `[mcp-host] ${message}`;
    // Console for the terminal (verification) + UI event for the renderer.
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
    try {
      this.deps.emit({ type: 'log', level, message });
    } catch {
      /* emit may be unavailable before the window exists; console already logged */
    }
  }

  /**
   * Start the MCP host: build the low-level MCP Server (tools/list +
   * tools/call over the shared registry), wrap it in a stateful Streamable
   * HTTP transport, and bind an HTTP server to 127.0.0.1:<port>.
   *
   * A bind failure (e.g. port in use) is logged and swallowed — the app
   * continues without the host.
   */
  async start(): Promise<void> {
    if (this.started) return;
    if (!this.deps.config.enabled) {
      this.log('info', 'mcpHost.enabled is false; host not started');
      return;
    }

    const { Server, StreamableHTTPServerTransport, ListToolsRequestSchema, CallToolRequestSchema } =
      await loadSdk();

    // Low-level Server (not McpServer): our registry tools carry plain JSON
    // Schemas, and McpServer.registerTool requires Zod schemas. The low-level
    // Server lets us serve tools/list + tools/call directly from the registry.
    const mcpServer = new Server(
      { name: 'assistant', version: '0.1.0' },
      { capabilities: { tools: {} } }
    );
    mcpServer.setRequestHandler(ListToolsRequestSchema, (req) => this.handleListTools(req));
    mcpServer.setRequestHandler(CallToolRequestSchema, (req) => this.handleCallTool(req));

    // Stateful mode: one transport for the whole server; the SDK generates a
    // session id per client connection. (Stateless mode would require a fresh
    // transport per request, which does not fit a single shared Server.)
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
    });
    await mcpServer.connect(transport);

    const httpServer = http.createServer((req, res) => {
      this.onHttpRequest(req, res, transport);
    });

    const port = this.deps.config.port;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (e: Error) => reject(e);
        httpServer.once('error', onError);
        // 127.0.0.1 ONLY — never 0.0.0.0 (exposing computer control on the
        // network is dangerous).
        httpServer.listen(port, '127.0.0.1', () => {
          httpServer.removeListener('error', onError);
          resolve();
        });
      });
    } catch (e: any) {
      // Binding failed (e.g. EADDRINUSE): clean up and continue without host.
      await mcpServer.close().catch(() => {});
      await transport.close().catch(() => {});
      this.startError = `MCP host could not bind 127.0.0.1:${port}: ${e?.message ?? e}. The app continues without the MCP host.`;
      this.log('error', this.startError);
      return;
    }

    // Log errors on the long-lived server (after a successful bind).
    httpServer.on('error', (e) => {
      this.log('error', `MCP host HTTP error: ${e?.message ?? e}`);
    });

    this.server = httpServer;
    this.mcpServer = mcpServer;
    this.transport = transport;
    this.started = true;
    this.log('info', `MCP host listening on ${this.endpoint} (127.0.0.1 only)`);
    if (this.deps.config.token?.trim()) {
      this.log('info', `MCP host bearer token: ${this.token} (stable token from config.json)`);
    } else {
      this.log('info', `MCP host bearer token (random, this startup only): ${this.token}`);
    }
  }

  /** Per-request handler: route /mcp, enforce the bearer token, dispatch. */
  private onHttpRequest(req: http.IncomingMessage, res: http.ServerResponse, transport: McpTransportLike): void {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Bad request' }));
      return;
    }

    if (url.pathname !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found. The MCP endpoint is /mcp' }));
      return;
    }

    // Bearer token check (constant-time comparison).
    const given = Buffer.from(String(req.headers['authorization'] ?? ''));
    const expected = Buffer.from(`Bearer ${this.token}`);
    const authorized = given.length === expected.length && crypto.timingSafeEqual(given, expected);
    if (!authorized) {
      res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
      res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid bearer token' }));
      return;
    }

    void transport.handleRequest(req, res).catch((e: any) => {
      this.log('error', `MCP host request handling failed: ${e?.message ?? e}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
      }
      res.end(JSON.stringify({ error: 'Internal error' }));
    });
  }

  /** tools/list: expose everything in the shared registry. */
  private handleListTools(_req: ListToolsRequest): ListToolsResult {
    const tools: McpTool[] = this.deps.registry.list().map((t) => ({
      name: t.name,
      description: t.description,
      // Registry tools carry plain JSON Schemas ({ type: 'object', ... }),
      // which is exactly the shape MCP expects.
      inputSchema: t.inputSchema as McpTool['inputSchema'],
    }));
    return { tools };
  }

  /** tools/call: run a registry tool, gated tools through the approval gate. */
  private async handleCallTool(req: CallToolRequest): Promise<CallToolResult> {
    const name = req.params?.name;
    const args = (req.params?.arguments ?? {}) as Record<string, unknown>;

    const tool = this.deps.registry.get(name);
    if (!tool) {
      return {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }

    // CRITICAL — approval gate: host-side calls to gated tools (terminal,
    // mouse) go through the SAME PermissionGate the agent loop uses. The gate
    // emits the approval-request / approval-resolved UIEvents itself (Phase 0),
    // so the host only awaits the decision here.
    if (tool.approval === 'gated') {
      const call: ToolCall = {
        id: `host_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        type: 'function',
        function: { name: tool.name, arguments: JSON.stringify(args) },
      };
      let decision: ApprovalDecision;
      try {
        decision = await this.deps.requestApproval(call);
      } catch {
        decision = 'deny'; // fail closed
      }

      if (decision === 'deny') {
        return {
          content: [
            {
              type: 'text',
              text: `Denied by user: the assistant's approval gate rejected the host-side call to "${tool.name}".`,
            },
          ],
          isError: true,
        };
      }
      // 'allow' and 'always' both proceed (host calls have no auto-approve list).
    }

    // Build a ToolContext for host calls (same pieces the agent loop uses).
    const ctx: ToolContext = {
      stop: this.deps.stop,
      emit: this.deps.emit,
      pty: this.deps.pty,
      display: this.deps.display,
      memory: this.deps.memory,
    };

    let result: ToolResult;
    try {
      result = await tool.execute(args, ctx);
    } catch (e: any) {
      result = { content: `Tool error: ${e?.message ?? e}`, isError: true };
    }
    return this.toMcpResult(result);
  }

  /** Convert a ToolResult (string or ContentPart[]) into an MCP CallToolResult. */
  private toMcpResult(result: ToolResult): CallToolResult {
    const parts: ContentPart[] = Array.isArray(result.content)
      ? result.content
      : [{ type: 'text', text: String(result.content) }];

    const content: (TextContent | ImageContent)[] = [];
    for (const p of parts) {
      if (p.type === 'text') {
        content.push({ type: 'text', text: p.text ?? '' });
      } else if (p.type === 'image_url' && p.image_url?.url) {
        // Registry image parts are data URLs (e.g. the screenshot tool); MCP
        // image blocks want raw base64 + mime type.
        const m = /^data:([^;]+);base64,(.*)$/.exec(p.image_url.url);
        if (m) {
          content.push({ type: 'image', mimeType: m[1], data: m[2] });
        } else {
          content.push({ type: 'text', text: `[image: ${p.image_url.url}]` });
        }
      }
    }
    if (content.length === 0) {
      content.push({ type: 'text', text: '(no content)' });
    }
    return { content, isError: result.isError };
  }

  /** Shut down the host (called on app quit). */
  async shutdown(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    const httpServer = this.server;
    this.server = null;
    try {
      await this.mcpServer?.close();
    } catch {
      /* ignore */
    }
    try {
      await this.transport?.close();
    } catch {
      /* ignore */
    }
    this.mcpServer = null;
    this.transport = null;
    if (httpServer) {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        // Drop lingering connections (e.g. open SSE streams) so close() settles.
        httpServer.closeAllConnections?.();
      });
    }
    this.log('info', 'MCP host shut down');
  }
}
