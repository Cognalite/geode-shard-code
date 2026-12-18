// Single per-Shard loopback HTTP `geode-code` MCP server with strict per-thread random bearer tokens,
// per-thread conditional tool visibility, structured MCP content blocks, and local discoverable host tools.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { HarnessId, PermissionMode } from '../../shared/types';

type McpSdkModules = {
  Server: typeof import('@modelcontextprotocol/sdk/server/index.js').Server;
  WebStandardStreamableHTTPServerTransport: typeof import('@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js').WebStandardStreamableHTTPServerTransport;
  CallToolRequestSchema: typeof import('@modelcontextprotocol/sdk/types.js').CallToolRequestSchema;
  ListToolsRequestSchema: typeof import('@modelcontextprotocol/sdk/types.js').ListToolsRequestSchema;
};

export interface McpToolVisibilityContext {
  threadId: string;
  harness: HarnessId;
  depth: number;
  permissionMode: PermissionMode;
  isAutomationRun: boolean;
}

export interface McpToolCallContext extends McpToolVisibilityContext {
  signal: AbortSignal;
  registerCleanup: (fn: () => void | Promise<void>) => void;
}

export type McpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface McpStructuredResult { _mcpContent: McpContentBlock[]; isError?: boolean }

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  visible?: (ctx: McpToolVisibilityContext) => boolean;
  handler: (args: Record<string, unknown>, ctx: McpToolCallContext) => Promise<unknown>;
}

/** Local Code-Shard host utility exposed lazily via `geode_discover_tools` / `geode_call_tool`. */
export interface LocalHostToolDefinition {
  name: string;
  category: string;
  origin: string;
  connectorId: string;
  connectorName: string;
  keywords: string[];
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  handler: (args: Record<string, unknown>, ctx: McpToolCallContext) => Promise<unknown>;
}

export type LocalHostToolGroupMeta = Pick<LocalHostToolDefinition, 'category' | 'origin' | 'connectorId' | 'connectorName'>;
export type LocalHostToolSpec = Omit<LocalHostToolDefinition, keyof LocalHostToolGroupMeta> & Partial<LocalHostToolGroupMeta>;

/** Compact JSON-schema builders shared across MCP tool registrations. */
export const objSchema = (properties: Record<string, unknown>, required?: readonly string[]) =>
  ({ type: 'object', properties, ...(required?.length ? { required } : {}), additionalProperties: false });
export const EMPTY_SCHEMA = objSchema({});
export const strProp = (description?: string) => (description ? { type: 'string', description } : { type: 'string' });
export const boolProp = (description?: string) => (description ? { type: 'boolean', description } : { type: 'boolean' });
export const enumProp = (values: readonly string[], description?: string) => ({ type: 'string', enum: values, ...(description ? { description } : {}) });
export const intProp = (opts?: { min?: number; max?: number; description?: string }) => ({
  type: 'integer',
  ...(opts?.min !== undefined ? { minimum: opts.min } : {}),
  ...(opts?.max !== undefined ? { maximum: opts.max } : {}),
  ...(opts?.description ? { description: opts.description } : {}),
});
export const strArrayProp = (description?: string, maxItems?: number) => ({
  type: 'array',
  items: { type: 'string' },
  ...(maxItems !== undefined ? { maxItems } : {}),
  ...(description ? { description } : {}),
});

interface ThreadTokenEntry {
  token: string;
  tokenBuf: Buffer;
  threadId: string;
  harness: HarnessId;
  depth: number;
  permissionMode: PermissionMode;
  isAutomationRun: boolean;
  cleanups: Array<() => void | Promise<void>>;
  controller: AbortController;
}

export interface IssuedThreadMcpGrant { url: string; token: string; revoke: () => Promise<void> }

const isStructuredMcpResult = (v: unknown): v is McpStructuredResult =>
  !!v && typeof v === 'object' && Array.isArray((v as McpStructuredResult)._mcpContent);

const MCP_SERVER_INSTRUCTIONS = [
  'Geode Code Mode host MCP server (`geode-code`).',
  '- Geode Gateway: call `geode_discover_tools` (search/browse/load) then `geode_call_tool` to use enabled Geode Connectors, external MCP servers, plugins, other Shards, and Geode host tools (Automations, Saved Logins/SSH, Image Generation/Editing, Geode Skills, Chat History, Workspace Threads).',
  '- Geode Chat delegation (root threads only): call `delegate_to_geode` to hand off multi-step, visual, or Geode-native tasks (Web Search, Image Generation, Browser/Computer Use, multi-connector research, or any Chat-only Geode capability) to Geode Chat Mode. Pass `chatId` from a prior call to continue the session; pass `mode: "async"` to track/stop via `task_status` / `task_cancel`.',
  '- Cross-CLI delegation (root threads only): call `orchestrator_capabilities` then `delegate_task` to run Claude Code, Codex, or Antigravity child threads; check with `task_status` or stop with `task_cancel`.',
  '- Workspace & UI bridges: `worktree_handoff` (move thread into a new managed git worktree), `request_secret` (masked owner secret input), `html_render` (inline HTML diagrams/charts/mockups).',
].join('\n');

export class CodeMcpServer {
  private server: ReturnType<typeof Bun.serve> | undefined;
  private sdk: McpSdkModules | undefined;
  private readonly tools = new Map<string, McpToolDefinition>();
  private readonly localHostTools = new Map<string, LocalHostToolDefinition>();
  private readonly localToolListeners = new Set<(def: LocalHostToolDefinition) => void>();
  private localToolsVersion = 0;
  private readonly tokens = new Map<string, ThreadTokenEntry>();
  private readonly secretRefs = new Map<string, string>();
  private readonly revokeListeners = new Set<(threadId: string) => void | Promise<void>>();
  private automationRunChecker: ((threadId: string) => boolean) | undefined;
  private boundUrl: string | undefined;

  get url(): string | undefined { return this.boundUrl; }
  get isRunning(): boolean { return Boolean(this.server && this.boundUrl); }
  get localHostToolsVersion(): number { return this.localToolsVersion; }

  registerTool(def: McpToolDefinition): void { this.tools.set(def.name, def); }

  registerLocalHostTool(def: LocalHostToolDefinition): void {
    this.localHostTools.set(def.name, def);
    this.localToolsVersion++;
    for (const listener of this.localToolListeners) listener(def);
  }

  onLocalHostToolRegistered(fn: (def: LocalHostToolDefinition) => void): () => void {
    this.localToolListeners.add(fn);
    return () => { this.localToolListeners.delete(fn); };
  }

  registerLocalHostToolGroup(group: LocalHostToolGroupMeta, specs: readonly LocalHostToolSpec[]): void {
    for (const spec of specs) this.registerLocalHostTool({ ...group, ...spec });
  }

  getLocalHostTool(name: string): LocalHostToolDefinition | undefined { return this.localHostTools.get(name); }
  listLocalHostTools(): LocalHostToolDefinition[] { return [...this.localHostTools.values()]; }
  listToolNames(): string[] { return [...this.tools.keys()]; }
  setAutomationRunChecker(fn: (threadId: string) => boolean): void { this.automationRunChecker = fn; }
  isAutomationRun(threadId: string): boolean { return this.automationRunChecker?.(threadId) === true; }

  addRevokeListener(fn: (threadId: string) => void | Promise<void>): () => void {
    this.revokeListeners.add(fn);
    return () => { this.revokeListeners.delete(fn); };
  }

  storeSecretRef(value: string): string {
    const ref = `sec_${randomBytes(16).toString('hex')}`;
    this.secretRefs.set(ref, value);
    return ref;
  }

  consumeSecretRef(ref: string): string | undefined {
    const val = this.secretRefs.get(ref);
    if (val !== undefined) this.secretRefs.delete(ref);
    return val;
  }

  async start(): Promise<string | undefined> {
    if (this.server && this.boundUrl) return this.boundUrl;
    try {
      const [{ Server }, { WebStandardStreamableHTTPServerTransport }, { CallToolRequestSchema, ListToolsRequestSchema }] = await Promise.all([
        import('@modelcontextprotocol/sdk/server/index.js'),
        import('@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'),
        import('@modelcontextprotocol/sdk/types.js'),
      ]);
      this.sdk = { Server, WebStandardStreamableHTTPServerTransport, CallToolRequestSchema, ListToolsRequestSchema };
      this.server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: req => this.handleHttp(req) });
      this.boundUrl = `http://127.0.0.1:${this.server.port}/mcp`;
      return this.boundUrl;
    } catch {
      this.server = undefined;
      this.boundUrl = undefined;
      return undefined;
    }
  }

  private async cleanupEntry(entry: ThreadTokenEntry, reason: string): Promise<void> {
    entry.controller.abort(new Error(reason));
    for (const fn of entry.cleanups.splice(0)) await Promise.resolve(fn()).catch(() => {});
    for (const listener of this.revokeListeners) await Promise.resolve(listener(entry.threadId)).catch(() => {});
  }

  issueThreadGrant(input: {
    threadId: string; harness?: HarnessId; depth: number; permissionMode: PermissionMode; isAutomationRun?: boolean;
  }): IssuedThreadMcpGrant | undefined {
    if (!this.boundUrl) return undefined;
    const token = randomBytes(32).toString('hex');
    const entry: ThreadTokenEntry = {
      token,
      tokenBuf: Buffer.from(token, 'utf8'),
      threadId: input.threadId,
      harness: input.harness ?? 'claude',
      depth: input.depth,
      permissionMode: input.permissionMode,
      isAutomationRun: input.isAutomationRun === true,
      cleanups: [],
      controller: new AbortController(),
    };
    this.tokens.set(token, entry);
    return {
      url: this.boundUrl,
      token,
      revoke: async () => {
        if (this.tokens.delete(token)) await this.cleanupEntry(entry, 'Thread MCP session revoked.');
      },
    };
  }

  private visibilityContextFor(entry: ThreadTokenEntry): McpToolVisibilityContext {
    return {
      threadId: entry.threadId,
      harness: entry.harness,
      depth: entry.depth,
      permissionMode: entry.permissionMode,
      isAutomationRun: entry.isAutomationRun || this.isAutomationRun(entry.threadId),
    };
  }

  private findTokenEntry(presented: string): ThreadTokenEntry | undefined {
    const presentedBuf = Buffer.from(presented, 'utf8');
    let matched: ThreadTokenEntry | undefined;
    for (const entry of this.tokens.values()) {
      if (entry.tokenBuf.length === presentedBuf.length && timingSafeEqual(entry.tokenBuf, presentedBuf)) matched = entry;
    }
    return matched;
  }

  private async handleHttp(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== '/mcp') return Response.json({ error: 'Not found' }, { status: 404 });
    const presented = /^Bearer\s+(.+)$/i.exec((request.headers.get('authorization') ?? '').trim())?.[1]?.trim() ?? '';
    const entry = presented ? this.findTokenEntry(presented) : undefined;
    if (!entry) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const sdk = this.sdk;
    if (!sdk) return Response.json({ error: 'MCP server not ready' }, { status: 503 });

    const mcp = new sdk.Server({ name: 'geode-code', version: '2.2.0' }, { capabilities: { tools: {} }, instructions: MCP_SERVER_INSTRUCTIONS });

    mcp.setRequestHandler(sdk.ListToolsRequestSchema, async () => {
      const visCtx = this.visibilityContextFor(entry);
      const tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> = [];
      for (const t of this.tools.values()) {
        if (!t.visible || t.visible(visCtx)) tools.push({ name: t.name, description: t.description, inputSchema: t.inputSchema });
      }
      return { tools };
    });

    mcp.setRequestHandler(sdk.CallToolRequestSchema, async req => {
      const visCtx = this.visibilityContextFor(entry);
      const tool = this.tools.get(req.params.name);
      if (!tool || (tool.visible && !tool.visible(visCtx))) {
        return { isError: true, content: [{ type: 'text', text: `Unknown or unavailable tool: ${req.params.name}` }] };
      }
      const args = (req.params.arguments && typeof req.params.arguments === 'object') ? (req.params.arguments as Record<string, unknown>) : {};
      const signal = AbortSignal.any([request.signal, entry.controller.signal]);
      try {
        const result = await tool.handler(args, { ...visCtx, signal, registerCleanup: fn => { entry.cleanups.push(fn); } });
        if (isStructuredMcpResult(result)) return { content: result._mcpContent, ...(result.isError ? { isError: true } : {}) };
        return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] };
      }
    });

    const transport = new sdk.WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await mcp.connect(transport);
    try { return await transport.handleRequest(request); }
    finally { await transport.close().catch(() => {}); await mcp.close().catch(() => {}); }
  }

  async close(): Promise<void> {
    const entries = [...this.tokens.values()];
    this.tokens.clear();
    this.secretRefs.clear();
    for (const entry of entries) await this.cleanupEntry(entry, 'MCP server shutting down.');
    if (this.server) { this.server.stop(true); this.server = undefined; }
    this.boundUrl = undefined;
  }
}
