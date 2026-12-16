// Code Mode automation runner + CLI MCP tools bridging Geode Core's Automations engine.
import { samePath, type AutomationRunnerInput, type AutomationRunnerProgress, type AutomationRunnerResult, type Json, type ShardContext } from '@geode/shard-sdk/server';
import { HARNESS_IDS, PERMISSION_MODES, type CodeAutomationConfig, type HarnessId, type PermissionMode, type TurnRecord } from '../shared/types';
import type { CodeEngine } from './engine';
import { createManagedWorktree } from './git/coordinator';
import { EMPTY_SCHEMA, boolProp, enumProp, intProp, objSchema, strProp, type CodeMcpServer } from './mcp/server';

const FAILURE_CAUSES = ['provider_busy', 'missing_credentials', 'tool_denied', 'model_error', 'task_error', 'observation_error', 'recovery_unknown'] as const;
type FailureCause = (typeof FAILURE_CAUSES)[number];

interface ActiveAutomationRun {
  runId: string;
  threadId: string;
  turnId: string | null;
  progress: (update: AutomationRunnerProgress) => Promise<void>;
  report?: { needed: boolean; text?: string; error?: string; cause?: FailureCause; outcome?: 'noop' };
  resolve: (turn: TurnRecord) => void;
}

function parseCodeConfig(raw: unknown): CodeAutomationConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: CodeAutomationConfig = {};
  if (typeof obj.projectId === 'string' && obj.projectId.trim()) out.projectId = obj.projectId.trim();
  else if (obj.projectId === null) out.projectId = null;
  if (typeof obj.harness === 'string' && (HARNESS_IDS as readonly string[]).includes(obj.harness)) out.harness = obj.harness as HarnessId;
  if (typeof obj.model === 'string' && obj.model.trim()) out.model = obj.model.trim();
  if (typeof obj.effort === 'string' && obj.effort.trim()) out.effort = obj.effort.trim();
  if (typeof obj.permissionMode === 'string' && (PERMISSION_MODES as readonly string[]).includes(obj.permissionMode)) {
    out.permissionMode = obj.permissionMode as PermissionMode;
  }
  if (typeof obj.bindThreadId === 'string' && obj.bindThreadId.trim()) out.bindThreadId = obj.bindThreadId.trim();
  else if (obj.bindThreadId === null) out.bindThreadId = null;
  if (typeof obj.worktree === 'boolean') out.worktree = obj.worktree;
  return out;
}

function buildAutomationPrompt(input: AutomationRunnerInput): string {
  return `${input.config.prompt}\n\n[Geode Automation: "${input.automationName}" · run ${input.runId}]\nTrigger context (JSON): ${JSON.stringify(input.trigger)}\nWhen finished, you may call \`automation_report\` to mark whether owner attention is needed (\`needed: true/false\` or \`outcome: "noop"\`).`;
}

export class CodeAutomationCoordinator {
  private readonly activeByThread = new Map<string, ActiveAutomationRun>();

  constructor(private readonly engine: CodeEngine) {
    const prevTurnSettled = engine.onTurnSettled;
    engine.onTurnSettled = async (threadId, turn) => {
      await prevTurnSettled?.(threadId, turn);
      const active = this.activeByThread.get(threadId);
      if (active && (!active.turnId || active.turnId === turn.id)) active.resolve(turn);
    };

    const prevPendingChanged = engine.onPendingRequestChanged;
    engine.onPendingRequestChanged = (threadId, needsYou) => {
      prevPendingChanged?.(threadId, needsYou);
      const active = this.activeByThread.get(threadId);
      if (active) {
        void active.progress({ needsYou, statusText: needsYou ? 'Waiting for approval or input…' : 'Running…' }).catch(() => {});
      }
    };
  }

  async runAutomation(
    input: AutomationRunnerInput,
    signal: AbortSignal,
    progress: (update: AutomationRunnerProgress) => Promise<void>,
  ): Promise<AutomationRunnerResult> {
    signal.throwIfAborted();
    const codeCfg = parseCodeConfig(input.config.shardConfig?.code);

    let bound = false;
    let thread = codeCfg.bindThreadId ? this.engine.store.getThread(codeCfg.bindThreadId) : null;
    if (thread) {
      bound = true;
      if (thread.settledAt) thread = this.engine.unsettleThread(thread.id);
    } else {
      const project = codeCfg.projectId
        ? this.engine.store.getProject(codeCfg.projectId)
        : input.config.folder
          ? this.engine.listProjects().find(p => samePath(p.path, input.config.folder!)) ?? null
          : null;
      let worktreePath: string | null = null, worktreeBranch: string | null = null;
      if (codeCfg.worktree && (project || input.config.folder)) {
        const wt = await createManagedWorktree(this.engine, project?.path ?? input.config.folder!, {
          name: input.automationName,
          base: project?.defaultBranch ?? undefined,
          signal,
        });
        worktreePath = wt.path;
        worktreeBranch = wt.branch;
      }
      thread = await this.engine.createThread({
        projectId: project?.id ?? null,
        title: input.automationName || 'Automation run',
        harness: codeCfg.harness,
        model: codeCfg.model,
        effort: codeCfg.effort,
        permissionMode: codeCfg.permissionMode,
        cwd: project ? undefined : input.config.folder,
        worktreePath,
        worktreeBranch,
        automationHidden: true,
      });
    }

    const runnerRef: Record<string, Json> = {
      threadId: thread.id,
      harness: thread.harness,
      ...(thread.projectId ? { projectId: thread.projectId } : {}),
      bound,
    };
    await progress({ runnerRef, statusText: 'Running…', needsYou: false }).catch(() => {});

    let resolveTurn!: (turn: TurnRecord) => void;
    const turnSettled = new Promise<TurnRecord>(resolve => { resolveTurn = resolve; });
    const activeEntry: ActiveAutomationRun = { runId: input.runId, threadId: thread.id, turnId: null, progress, resolve: resolveTurn };
    this.activeByThread.set(thread.id, activeEntry);

    const onAbort = () => { void this.engine.stopThread(thread!.id).catch(() => {}); };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      const submitted = await this.engine.submitPrompt(thread.id, { text: buildAutomationPrompt(input), mode: 'queue', reveal: false });
      if (submitted.turn) activeEntry.turnId = submitted.turn.id;

      const settledTurn = await turnSettled;
      const report = activeEntry.report;
      const assistantText = this.engine.store.getTurnAssistantText(thread.id, settledTurn.id);
      const text = report?.text ?? (assistantText || (settledTurn.error ?? ''));

      if (settledTurn.status === 'failed' || report?.error) {
        return {
          text: report?.error ?? settledTurn.error ?? text ?? 'Code Mode automation turn failed.',
          error: report?.error ?? settledTurn.error ?? 'Code Mode automation turn failed.',
          cause: report?.cause ?? 'task_error',
          needed: report?.needed ?? true,
          runnerRef,
        };
      }
      if (settledTurn.status === 'stopped' || signal.aborted) {
        return { text: text || 'Stopped.', error: 'Stopped.', cause: 'task_error', needed: false, runnerRef };
      }
      return { text, needed: report ? report.needed : true, ...(report?.outcome ? { outcome: report.outcome } : {}), runnerRef };
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (this.activeByThread.get(thread.id) === activeEntry) this.activeByThread.delete(thread.id);
    }
  }

  registerMcpTools(mcpServer: CodeMcpServer, context?: ShardContext): void {
    const engine = this.engine, activeByThread = this.activeByThread;
    mcpServer.setAutomationRunChecker(threadId => activeByThread.has(threadId));
    const requireService = () => {
      if (!context?.services?.call) throw new Error('Geode host automation services are unavailable.');
      return context.services.call;
    };

    const calendarSchema = objSchema({
      time: strProp('HH:mm in the saved timezone.'),
      timezone: strProp('IANA timezone (e.g. America/New_York, Asia/Singapore).'),
      daysOfWeek: { type: 'array', items: intProp({ min: 0, max: 6 }), description: 'Sunday is 0. Omit for daily.' },
      dayOfMonth: intProp({ min: 1, max: 31 }),
    }, ['time', 'timezone']);

    const constStr = (v: string) => ({ const: v, type: 'string' });
    const watcherSourceSchema = {
      anyOf: [
        objSchema({ kind: constStr('file'), path: strProp(), condition: enumProp(['exists', 'missing', 'changed']) }, ['kind', 'path', 'condition']),
        objSchema({ kind: constStr('process'), ownerId: strProp(), processId: strProp(), pid: intProp({ min: 0 }) }, ['kind']),
        objSchema({ kind: constStr('http'), url: strProp(), condition: enumProp(['available', 'unavailable', 'contains', 'equals']), value: strProp(), jsonPath: strProp() }, ['kind', 'url', 'condition']),
        objSchema({ kind: constStr('command'), command: strProp(), cwd: strProp(), condition: enumProp(['exit-code', 'contains', 'equals']), value: strProp() }, ['kind', 'command', 'condition', 'value']),
      ],
    };

    const triggerSchema = {
      anyOf: [
        objSchema({ type: constStr('timer'), delayMs: intProp({ min: 1 }) }, ['type', 'delayMs']),
        objSchema({ type: constStr('alarm'), at: intProp({ min: 0, description: 'Unix epoch milliseconds.' }), timezone: strProp() }, ['type', 'at', 'timezone']),
        objSchema({ type: constStr('pulse'), everyMs: intProp({ min: 1 }), calendar: calendarSchema }, ['type']),
        objSchema({ type: constStr('watcher'), source: watcherSourceSchema, pollMs: intProp({ min: 1000 }), repeatWhileTrue: boolProp() }, ['type', 'source', 'pollMs']),
        objSchema({ type: constStr('hook') }, ['type']),
      ],
    };

    mcpServer.registerLocalHostToolGroup(
      { category: 'automations', origin: 'geode-host:automations', connectorId: 'geode-host:automations', connectorName: 'Automations' },
      [
        {
          name: 'automation_list',
          keywords: ['automation', 'automations', 'schedule', 'cron', 'timer', 'alarm', 'pulse', 'watcher', 'hook', 'list'],
          description: 'List Geode automations (timers, alarms, schedules, watchers, and hooks), their states, schedules, and available runners.',
          inputSchema: EMPTY_SCHEMA,
          readOnly: true,
          handler: (_args, ctx) => requireService()('automations', 'list', {}, ctx.signal),
        },
        {
          name: 'automation_get',
          keywords: ['automation', 'automations', 'schedule', 'get', 'inspect', 'detail'],
          description: 'Inspect one Geode automation configuration and its recent runs (hook secrets stay in owner UI).',
          inputSchema: objSchema({ id: strProp('Automation ID.') }, ['id']),
          readOnly: true,
          handler: (args, ctx) => requireService()('automations', 'get', { id: String(args.id ?? '') }, ctx.signal),
        },
        {
          name: 'automation_history',
          keywords: ['automation', 'automations', 'history', 'runs', 'logs'],
          description: 'Read previous automation runs by automation ID (or across all automations when id is omitted).',
          inputSchema: objSchema({ id: strProp(), runId: strProp(), offset: intProp({ min: 0 }), limit: intProp({ min: 1, max: 100 }) }),
          readOnly: true,
          handler: (args, ctx) => requireService()('automations', 'history', args, ctx.signal),
        },
        {
          name: 'automation_save',
          keywords: ['automation', 'automations', 'save', 'create', 'edit', 'schedule', 'cron', 'timer', 'alarm', 'pulse', 'watcher', 'hook', 'reminder'],
          description: 'Create or edit a Geode automation (timer, alarm, schedule/pulse, file/process/HTTP/command watcher, or webhook). Task automations created from Code Mode default to running in Code Mode (inheriting this thread\'s project and CLI settings); set bindToCurrentThread=true to wake this thread on each trigger instead of starting a fresh run.',
          inputSchema: objSchema({
            id: strProp('Existing automation ID when editing.'),
            revision: intProp({ min: 0, description: 'Current revision when editing.' }),
            bindToCurrentThread: boolProp('When true, each Code Mode run posts directly into the calling thread instead of creating a new run-log thread.'),
            worktree: boolProp('When true (and unbound in a git project), each run creates a fresh managed worktree.'),
            config: objSchema({
              name: strProp(),
              action: enumProp(['task', 'reminder']),
              prompt: strProp(),
              trigger: triggerSchema,
              folder: strProp(),
              runner: strProp('Task runner ("code" default, or "chat" for Geode Chat).'),
              delivery: enumProp(['every-run', 'when-needed', 'logs-only']),
              skipMissed: boolProp(),
              overlap: enumProp(['run-anyway', 'skip']),
              shardConfig: { type: 'object', additionalProperties: true },
            }, ['name', 'action', 'prompt', 'trigger']),
          }, ['config']),
          readOnly: false,
          handler: async (args, ctx) => {
            const rawConfig = args.config && typeof args.config === 'object' && !Array.isArray(args.config)
              ? { ...(args.config as Record<string, unknown>) }
              : null;
            if (!rawConfig) throw new Error('config is required');

            const callingThread = engine.store.getThread(ctx.threadId);
            if (rawConfig.action === 'task') {
              const requestedRunner = typeof rawConfig.runner === 'string' ? rawConfig.runner.trim() : undefined;
              if (!requestedRunner || requestedRunner === 'code') {
                rawConfig.runner = 'code';
                const existingShardCfg = rawConfig.shardConfig && typeof rawConfig.shardConfig === 'object' && !Array.isArray(rawConfig.shardConfig)
                  ? { ...(rawConfig.shardConfig as Record<string, unknown>) }
                  : {};
                const existingCodeCfg = parseCodeConfig(existingShardCfg.code);
                const nextCodeCfg: CodeAutomationConfig = {
                  ...(callingThread?.projectId && existingCodeCfg.projectId === undefined ? { projectId: callingThread.projectId } : {}),
                  ...(callingThread?.harness && !existingCodeCfg.harness ? { harness: callingThread.harness } : {}),
                  ...(callingThread?.model && !existingCodeCfg.model ? { model: callingThread.model } : {}),
                  ...(callingThread?.effort && !existingCodeCfg.effort ? { effort: callingThread.effort } : {}),
                  ...(callingThread?.permissionMode && !existingCodeCfg.permissionMode ? { permissionMode: callingThread.permissionMode } : {}),
                  ...existingCodeCfg,
                  ...(args.bindToCurrentThread === true ? { bindThreadId: ctx.threadId } : {}),
                  ...(args.worktree === true ? { worktree: true } : {}),
                };
                existingShardCfg.code = nextCodeCfg;
                rawConfig.shardConfig = existingShardCfg;
                if (!rawConfig.folder && callingThread?.cwd && !nextCodeCfg.projectId) rawConfig.folder = callingThread.cwd;
              } else if (requestedRunner === 'chat') {
                delete rawConfig.runner;
              }
            }

            return requireService()('automations', 'save', {
              ...(typeof args.id === 'string' && args.id.trim() ? { id: args.id.trim() } : {}),
              ...(typeof args.revision === 'number' ? { revision: args.revision } : {}),
              config: rawConfig,
            }, ctx.signal);
          },
        },
        {
          name: 'automation_control',
          keywords: ['automation', 'automations', 'pause', 'resume', 'run', 'stop', 'delete', 'control'],
          description: 'Pause, resume, run now, stop a run, stop all runs, or delete a Geode automation.',
          inputSchema: objSchema({
            id: strProp(),
            operation: enumProp(['pause', 'resume', 'run-now', 'stop-run', 'stop-all-runs', 'delete']),
            runId: strProp(),
            revision: intProp({ min: 0 }),
            data: { type: 'object', additionalProperties: true },
          }, ['id', 'operation']),
          readOnly: false,
          handler: (args, ctx) => requireService()('automations', 'control', args, ctx.signal),
        },
      ],
    );

    mcpServer.registerTool({
      name: 'automation_report',
      description: 'Report the outcome and attention decision for the currently running Geode automation turn. Use needed=false or outcome="noop" for quiet conditional checks with nothing noteworthy.',
      inputSchema: objSchema({
        needed: boolProp(),
        text: strProp(),
        error: strProp(),
        cause: enumProp(FAILURE_CAUSES),
        outcome: enumProp(['noop']),
      }, ['needed']),
      visible: ctx => ctx.isAutomationRun === true,
      async handler(args, ctx) {
        const active = activeByThread.get(ctx.threadId);
        if (!active) throw new Error('automation_report is only available during an active Geode automation run.');
        const needed = args.needed === true;
        const cause = typeof args.cause === 'string' && (FAILURE_CAUSES as readonly string[]).includes(args.cause) ? args.cause as FailureCause : undefined;
        active.report = {
          needed,
          ...(typeof args.text === 'string' ? { text: args.text } : {}),
          ...(typeof args.error === 'string' ? { error: args.error } : {}),
          ...(cause ? { cause } : {}),
          ...(args.outcome === 'noop' ? { outcome: 'noop' } : {}),
        };
        return { ok: true, runId: active.runId, needed, ...(active.report.outcome ? { outcome: active.report.outcome } : {}) };
      },
    });
  }
}
