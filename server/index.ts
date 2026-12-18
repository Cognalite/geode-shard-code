// Code Mode v2 Native Shard entry point.
// Keeps top-level imports minimal so Geode declaration extraction finishes instantly;
// loads the full engine, adapters, git, MCP, delegation, and automation graph inside `start(context)`.
import {
  defineShard,
  type AutomationRunnerInput,
  type AutomationRunnerProgress,
  type AutomationRunnerResult,
  type RouteInput,
  type ShardContext,
} from '@geode/shard-sdk/server';

interface RuntimeState {
  routeHandler: (input: RouteInput, signal: AbortSignal, context: ShardContext) => Promise<Response>;
  runAutomation: (
    input: AutomationRunnerInput,
    signal: AbortSignal,
    progress: (update: AutomationRunnerProgress) => Promise<void>,
  ) => Promise<AutomationRunnerResult>;
  shutdown: () => Promise<void>;
}

let runtime: RuntimeState | undefined;

export default defineShard({
  async start(context) {
    const [
      { CodeEngine },
      { DelegationCoordinator },
      { GeodeDelegationCoordinator },
      { CodeAutomationCoordinator },
      { cleanupThreadWorktree },
      { createGitRoutes },
      { prepareThreadMcp },
      { registerGeodeHostMcpTools },
      { CodeMcpServer },
      { registerCoreMcpTools },
      { createRoutes },
    ] = await Promise.all([
      import('./engine'),
      import('./delegation'),
      import('./geode-delegation'),
      import('./automations'),
      import('./git/coordinator'),
      import('./git/routes'),
      import('./mcp/connectors'),
      import('./mcp/geode-tools'),
      import('./mcp/server'),
      import('./mcp/tools'),
      import('./routes'),
    ]);

    const engine = new CodeEngine({
      storagePath: context.storage.path,
      context,
    });
    engine.onWorktreeCandidateCleanup = async thread => {
      await cleanupThreadWorktree(engine, thread);
    };

    const mcpServer = new CodeMcpServer();
    registerCoreMcpTools({
      engine,
      mcpServer,
      storagePath: context.storage.path,
      context,
    });
    registerGeodeHostMcpTools({
      engine,
      mcpServer,
      storagePath: context.storage.path,
      context,
    });
    const geodeDelegations = new GeodeDelegationCoordinator({
      engine,
      storagePath: context.storage.path,
      context,
    });
    geodeDelegations.registerMcpTools(mcpServer);
    const delegations = new DelegationCoordinator(engine, geodeDelegations);
    delegations.registerMcpTools(mcpServer);
    const automations = new CodeAutomationCoordinator(engine);
    automations.registerMcpTools(mcpServer, context);
    await mcpServer.start();

    engine.prepareMcp = (thread, settings) => prepareThreadMcp(
      { engine, mcpServer, context },
      thread,
      settings,
    );

    engine.reconcileOnStartup();
    const routeHandler = createRoutes(engine, [createGitRoutes(engine), delegations.createRoutes(), geodeDelegations.createRoutes()]);

    runtime = {
      routeHandler,
      runAutomation: (input, signal, progress) => automations.runAutomation(input, signal, progress),
      shutdown: async () => {
        await engine.shutdown();
        await mcpServer.close();
      },
    };
  },
  automationRunner: {
    label: 'Code',
    description: 'Run coding tasks with Claude Code, Codex, or Antigravity.',
    run(input, signal, progress) {
      if (!runtime) {
        return Promise.resolve({
          text: 'Code Mode server is still starting.',
          error: 'Code Mode server is still starting.',
          cause: 'task_error',
          needed: true,
        });
      }
      return runtime.runAutomation(input, signal, progress);
    },
  },
  routes(input, signal, context) {
    if (!runtime) {
      return Response.json({ error: 'Code Mode server is still starting.', code: 'not_ready' }, { status: 503 });
    }
    return runtime.routeHandler(input, signal, context);
  },
  async shutdown() {
    if (runtime) {
      const current = runtime;
      runtime = undefined;
      await current.shutdown();
    }
  },
});
