// Unified Geode Connectors & Host Utilities Discovery Gateway for Code Mode CLIs.
// Delegates Geode-native host tools (Logins/SSH, Skills, Chat History, Customisation, and any future
// `hostExpose: 'gateway'` Core tool) plus external Connectors to `@geode/shard-sdk`'s reusable gateway.
import {
  createGeodeToolsGateway,
  type GatewayCallContext,
  type GeodeToolsGateway,
  type ShardContext,
} from '@geode/shard-sdk/server';
import type { CodeEngine } from '../engine';
import type { CodeMcpServer, LocalHostToolDefinition, McpToolCallContext } from './server';

export interface RegisterGeodeHostMcpToolsOptions {
  engine: CodeEngine;
  mcpServer: CodeMcpServer;
  storagePath?: string;
  context?: Pick<ShardContext, 'services' | 'chats' | 'check'>;
}

interface CodeGatewayContext extends GatewayCallContext {
  mcp: McpToolCallContext;
}

export function registerGeodeHostMcpTools(opts: RegisterGeodeHostMcpToolsOptions): GeodeToolsGateway<CodeGatewayContext> {
  const { engine, mcpServer, storagePath, context } = opts;

  const gateway = createGeodeToolsGateway<CodeGatewayContext>({
    context,
    storagePath,
    isConnectorsEnabled: () => engine.getSettings().settings.forwardConnectorsMcp,
    connectorsDisabledMessage: 'Geode Connectors access is disabled in Code Settings.',
    callerRequiresApproval: ctx => {
      const perm = engine.store.getThread(ctx.mcp.threadId)?.permissionMode ?? ctx.mcp.permissionMode;
      return perm === 'supervised' || perm === 'auto-accept-edits';
    },
    async onApproval(req, ctx) {
      const decision = await engine.waitForOwnerRequest(ctx.mcp.threadId, 'approval', {
        toolName: req.toolName,
        title: req.title,
        ...(req.description ? { description: req.description } : {}),
        ...(req.connectorId ? { connectorId: req.connectorId } : {}),
        ...(req.kind === 'tool' ? { connectorName: req.connectorName } : {}),
        ...(req.input ? { input: req.input } : {}),
        ...(req.command ? { command: req.command } : {}),
      }, ctx.signal);
      if (decision.kind !== 'approval') return { decision: 'deny' };
      return {
        decision: decision.decision,
        ...(decision.scope ? { scope: decision.scope } : {}),
        ...(decision.feedback ? { feedback: decision.feedback } : {}),
      };
    },
    discoverDescription: 'Search, browse, or load full schemas across enabled Geode Connectors (external MCP servers, Google Workspace, plugins, other Shards) and Geode-native host tools (Automations, Saved Logins/SSH, Geode Skills, Chat History, Workspace Threads, and any other host-exposed Geode tools).',
  });

  const mirrorLocalTool = (def: LocalHostToolDefinition) => {
    gateway.registerLocalTool({
      name: def.name,
      category: def.category,
      origin: def.origin,
      connectorId: def.connectorId,
      connectorName: def.connectorName,
      keywords: def.keywords,
      description: def.description,
      inputSchema: def.inputSchema,
      readOnly: def.readOnly,
      handler: (args, gCtx) => def.handler(args, gCtx.mcp),
    });
  };

  for (const existing of mcpServer.listLocalHostTools()) mirrorLocalTool(existing);
  mcpServer.onLocalHostToolRegistered(mirrorLocalTool);
  mcpServer.addRevokeListener(threadId => gateway.revokeSession(threadId));

  const toGatewayCtx = (ctx: McpToolCallContext): CodeGatewayContext => {
    const thread = engine.store.getThread(ctx.threadId);
    return {
      sessionId: ctx.threadId,
      folder: thread?.cwd,
      permissionMode: thread?.permissionMode ?? ctx.permissionMode,
      background: thread?.automationHidden === true,
      signal: ctx.signal,
      registerCleanup: ctx.registerCleanup,
      mcp: ctx,
    };
  };

  for (const def of gateway.mcpTools()) {
    mcpServer.registerTool({
      name: def.name,
      description: def.description,
      inputSchema: def.inputSchema,
      handler: (args, ctx) => def.handler(args, toGatewayCtx(ctx)),
    });
  }

  return gateway;
}
