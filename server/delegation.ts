// Cross-CLI delegation coordinator & MCP tools (Stage 08):
// orchestrator_capabilities, delegate_task, task_status, task_cancel, permission capping, depth-1 cap,
// parent-Stop cancellation cascade, and async parent wake without polling.
import {
  HARNESS_IDS,
  HARNESS_NAMES,
  SUPPORTED_PERMISSION_MODES,
  type DelegationRecord,
  type DelegationStatus,
  type HarnessId,
  type PermissionMode,
  type TurnRecord,
} from '../shared/types';
import { CodeEngine, EngineError } from './engine';
import { createManagedWorktree } from './git/coordinator';
import { EMPTY_SCHEMA, enumProp, objSchema, strProp, type CodeMcpServer } from './mcp/server';
import type { ExtraRouteHandler } from './routes';

const PERMISSION_RANK: Record<PermissionMode, number> = { supervised: 0, 'auto-accept-edits': 1, auto: 2, 'full-access': 3 };
export const permissionRank = (mode: PermissionMode): number => PERMISSION_RANK[mode] ?? 0;

/** Cap child permission mode so it NEVER exceeds the parent's permission ceiling AND is natively supported by target CLI (R4 / R23). */
export function capPermissionMode(parentMode: PermissionMode, requestedMode: PermissionMode | undefined, targetHarness: HarnessId): PermissionMode {
  const ceiling = Math.min(permissionRank(parentMode), requestedMode ? permissionRank(requestedMode) : permissionRank(parentMode));
  let best: PermissionMode = 'supervised', bestRank = -1;
  for (const mode of SUPPORTED_PERMISSION_MODES[targetHarness]) {
    const r = permissionRank(mode);
    if (r <= ceiling && r > bestRank) { best = mode; bestRank = r; }
  }
  return best;
}

interface ActiveDelegationState {
  delegationId: string;
  parentThreadId: string;
  childThreadId: string;
  mode: 'async' | 'wait';
  cancelledByParent: boolean;
  waiters: Array<(record: DelegationRecord) => void>;
}

const MAX_SUMMARY_CHARS = 3_500;

function extractChildSummary(engine: CodeEngine, childThreadId: string, turn: TurnRecord): string {
  const combined = engine.store.getTurnAssistantText(childThreadId, turn.id);
  if (combined) return combined.length > MAX_SUMMARY_CHARS ? `${combined.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…` : combined;
  return turn.error ?? `Child turn ended with status: ${turn.status}.`;
}

export interface ExternalDelegationResolver {
  getTaskStatus(taskId: string, parentThreadId: string): Record<string, unknown> | null;
  cancelTaskIfOwned(taskId: string, parentThreadId: string): Promise<Record<string, unknown> | null>;
}

export class DelegationCoordinator {
  private readonly activeByChild = new Map<string, ActiveDelegationState>();
  private readonly activeById = new Map<string, ActiveDelegationState>();

  constructor(private readonly engine: CodeEngine, private readonly external?: ExternalDelegationResolver) {
    const prevStopped = engine.onThreadStopped;
    engine.onThreadStopped = async threadId => { await prevStopped?.(threadId); await this.cancelAllForParent(threadId); };
    const prevSettled = engine.onTurnSettled;
    engine.onTurnSettled = async (threadId, turn) => { await prevSettled?.(threadId, turn); await this.handleChildTurnSettled(threadId, turn); };
  }

  private requireOwnedDelegation(rawTaskId: unknown, parentThreadId: string): DelegationRecord {
    const taskId = typeof rawTaskId === 'string' ? rawTaskId.trim() : '';
    if (!taskId) throw new Error('taskId is required.');
    const rec = this.engine.store.getDelegation(taskId);
    if (!rec || rec.parentThreadId !== parentThreadId) throw new Error(`Delegation not found: ${taskId}`);
    return rec;
  }

  registerMcpTools(mcpServer: CodeMcpServer): void {
    const taskIdSchema = objSchema({ taskId: strProp('Delegation ID returned by delegate_task.') }, ['taskId']);

    mcpServer.registerTool({
      name: 'orchestrator_capabilities',
      description: 'List ready, enabled Code Mode CLIs (claude, codex, agy), their models, efforts, and allowed permission modes capped by the calling thread ceiling.',
      inputSchema: EMPTY_SCHEMA,
      visible: ctx => ctx.depth === 0,
      handler: async (_args, ctx) => {
        const parent = this.engine.store.getThread(ctx.threadId);
        if (!parent) throw new Error('Calling thread not found.');
        const { settings } = this.engine.getSettings();
        const detections = await this.engine.detectHarnesses(false, ctx.signal);
        const parentCeiling = permissionRank(parent.permissionMode);
        return {
          canDelegate: ctx.depth === 0 && !parent.parentThreadId,
          parentPermissionMode: parent.permissionMode,
          harnesses: detections
            .filter(d => settings.harnesses[d.id].enabled && d.usable)
            .map(d => {
              const hs = settings.harnesses[d.id];
              const disabled = new Set(hs.disabledModels ?? []);
              return {
                id: d.id, name: d.name, version: d.version,
                models: [...new Set([...d.models, ...(hs.customModels ?? [])])].filter(m => !disabled.has(m)),
                efforts: d.efforts,
                supportedPermissionModes: d.supportedPermissionModes.filter(m => permissionRank(m) <= parentCeiling),
                supportsSteer: d.supportsSteer,
              };
            }),
        };
      },
    });

    mcpServer.registerTool({
      name: 'delegate_task',
      description: 'Spawn a real interactive child Code thread on any enabled CLI (Claude Code, Codex, or Antigravity). Depth cap 1; child permission mode is capped <= parent.',
      inputSchema: objSchema({
        task: strProp('Complete actionable task prompt for the child agent.'),
        title: strProp('Short display title for the child thread.'),
        target: objSchema({ harness: enumProp(HARNESS_IDS), model: strProp(), effort: strProp() }),
        isolation: enumProp(['shared', 'worktree']),
        mode: enumProp(['async', 'wait']),
        permissionMode: enumProp(['supervised', 'auto-accept-edits', 'auto', 'full-access']),
      }, ['task']),
      visible: ctx => ctx.depth === 0,
      handler: (args, ctx) => this.delegateTask(args, ctx.threadId, ctx.depth, ctx.signal),
    });

    mcpServer.registerTool({
      name: 'task_status',
      description: 'Read the live status and final summary of a delegated child task (from delegate_task or delegate_to_geode) belonging to the calling parent thread.',
      inputSchema: taskIdSchema,
      visible: ctx => ctx.depth === 0,
      handler: async (args, ctx) => {
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
        if (!taskId) throw new Error('taskId is required.');
        const ext = this.external?.getTaskStatus(taskId, ctx.threadId);
        if (ext) return ext;
        const rec = this.requireOwnedDelegation(taskId, ctx.threadId);
        const child = this.engine.store.getThread(rec.childThreadId);
        return {
          taskId: rec.id, childThreadId: rec.childThreadId, title: rec.title, harness: rec.harness, model: rec.model,
          isolation: rec.isolation, status: rec.status, summary: rec.summary, needsYou: child?.needsYou ?? false,
          createdAt: rec.createdAt, finishedAt: rec.finishedAt,
        };
      },
    });

    mcpServer.registerTool({
      name: 'task_cancel',
      description: 'Cancel a running delegated child task (from delegate_task or delegate_to_geode) and stop its execution.',
      inputSchema: taskIdSchema,
      visible: ctx => ctx.depth === 0,
      handler: async (args, ctx) => {
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
        if (!taskId) throw new Error('taskId is required.');
        const ext = await this.external?.cancelTaskIfOwned(taskId, ctx.threadId);
        if (ext) return ext;
        const rec = this.requireOwnedDelegation(taskId, ctx.threadId);
        const cancelled = await this.cancelDelegation(rec.id);
        return { taskId: cancelled.id, childThreadId: cancelled.childThreadId, status: cancelled.status };
      },
    });
  }

  /** Optional HTTP route handler so the UI DelegationCard Stop button can cancel a delegation directly. */
  createRoutes(): ExtraRouteHandler {
    return async (input, url) => {
      const match = url.pathname.match(/^\/threads\/([^/]+)\/delegations\/([^/]+)\/cancel$/);
      if (!match || input.method.toUpperCase() !== 'POST') return null;
      const parentId = decodeURIComponent(match[1]!), taskId = decodeURIComponent(match[2]!);
      const rec = this.engine.store.getDelegation(taskId);
      if (!rec || rec.parentThreadId !== parentId) throw new EngineError(404, 'delegation_not_found', 'Delegation not found.');
      return Response.json({ delegation: await this.cancelDelegation(taskId) });
    };
  }

  async delegateTask(args: Record<string, unknown>, parentThreadId: string, depth: number, signal: AbortSignal): Promise<Record<string, unknown>> {
    const parent = this.engine.store.getThread(parentThreadId);
    if (!parent) throw new Error('Parent thread not found.');
    if (depth > 0 || parent.parentThreadId) throw new Error('Nested delegation beyond depth 1 is not supported.');

    const task = typeof args.task === 'string' ? args.task.trim() : '';
    if (!task) throw new Error('delegate_task requires a non-empty task.');

    const rawPerm = typeof args.permissionMode === 'string' ? args.permissionMode : undefined;
    if (rawPerm === 'plan') throw new Error('Plan mode is not supported.');

    const targetObj = args.target && typeof args.target === 'object' ? (args.target as Record<string, unknown>) : {};
    const targetHarness = (typeof targetObj.harness === 'string' ? targetObj.harness : parent.harness) as HarnessId;
    if (!(HARNESS_IDS as readonly string[]).includes(targetHarness)) throw new Error(`Unsupported target CLI harness: ${String(targetHarness)}`);
    if (!this.engine.getSettings().settings.harnesses[targetHarness].enabled) {
      throw new Error(`${HARNESS_NAMES[targetHarness]} is disabled in Code Mode settings.`);
    }

    const isolation: 'shared' | 'worktree' = args.isolation === 'worktree' ? 'worktree' : 'shared';
    const mode: 'async' | 'wait' = args.mode === 'wait' ? 'wait' : 'async';
    const title = typeof args.title === 'string' && args.title.trim()
      ? args.title.trim().slice(0, 120)
      : `${HARNESS_NAMES[targetHarness]}: ${task.split(/\r?\n/)[0]!.slice(0, 48)}`;

    const childPermission = capPermissionMode(parent.permissionMode, rawPerm as PermissionMode | undefined, targetHarness);
    let cwd = parent.cwd, worktreePath: string | null = null, worktreeBranch: string | null = null;
    if (isolation === 'worktree') {
      const createdWt = await createManagedWorktree(this.engine, parent.cwd, { name: title, signal });
      cwd = worktreePath = createdWt.path;
      worktreeBranch = createdWt.branch;
    }

    const child = await this.engine.createThread({
      projectId: parent.projectId, parentThreadId: parent.id, title, harness: targetHarness,
      model: typeof targetObj.model === 'string' ? targetObj.model : undefined,
      effort: typeof targetObj.effort === 'string' ? targetObj.effort : undefined,
      permissionMode: childPermission, cwd, worktreePath, worktreeBranch,
    });
    const delegation = this.engine.store.createDelegation({
      parentThreadId: parent.id, childThreadId: child.id, title: child.title, harness: child.harness, model: child.model, isolation,
    });

    const state: ActiveDelegationState = { delegationId: delegation.id, parentThreadId: parent.id, childThreadId: child.id, mode, cancelledByParent: false, waiters: [] };
    this.activeByChild.set(child.id, state);
    this.activeById.set(delegation.id, state);

    const cardEvent = this.engine.store.appendEvent(parent.id, null, 'delegation', {
      delegationId: delegation.id, childThreadId: child.id, title: delegation.title,
      harness: delegation.harness, model: delegation.model, isolation: delegation.isolation, status: delegation.status,
    });
    this.engine.emit('event.append', cardEvent, parent.id);
    this.engine.emit('delegation.upsert', delegation, parent.id);
    await this.engine.submitPrompt(child.id, { text: task });

    const baseResult = {
      taskId: delegation.id, childThreadId: child.id, harness: child.harness,
      permissionMode: child.permissionMode, isolation, ...(worktreeBranch ? { worktreeBranch } : {}),
    };
    if (mode === 'async') return { ...baseResult, status: 'working' };

    const settled = await new Promise<DelegationRecord>((resolveWait, rejectWait) => {
      const current = this.engine.store.getDelegation(delegation.id);
      if (current && current.status !== 'working') { resolveWait(current); return; }
      const onAbort = () => { void this.cancelDelegation(delegation.id).catch(() => {}); rejectWait(new Error('Delegation wait aborted.')); };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      state.waiters.push(finalRec => { signal.removeEventListener('abort', onAbort); resolveWait(finalRec); });
    });
    return { ...baseResult, status: settled.status, summary: settled.summary };
  }

  async cancelDelegation(taskId: string): Promise<DelegationRecord> {
    const rec = this.engine.store.getDelegation(taskId);
    if (!rec) throw new EngineError(404, 'delegation_not_found', 'Delegation not found.');
    if (rec.status !== 'working') return rec;
    const state = this.activeById.get(taskId);
    if (state) state.cancelledByParent = true;

    await this.engine.stopThread(rec.childThreadId).catch(() => {});
    await this.engine.reapWarmSession(rec.childThreadId).catch(() => {});

    const updated = this.engine.store.updateDelegation(taskId, { status: 'cancelled', summary: rec.summary ?? 'Cancelled by parent.', finishedAt: Date.now() })!;
    if (state) {
      this.activeById.delete(taskId);
      this.activeByChild.delete(rec.childThreadId);
      for (const resolveWait of state.waiters.splice(0)) resolveWait(updated);
    }
    this.engine.emit('delegation.upsert', updated, updated.parentThreadId);
    return updated;
  }

  async cancelAllForParent(parentThreadId: string): Promise<void> {
    const active = this.engine.store.listDelegations(parentThreadId).filter(d => d.status === 'working');
    await Promise.allSettled(active.map(d => this.cancelDelegation(d.id)));
  }

  private async handleChildTurnSettled(childThreadId: string, turn: TurnRecord): Promise<void> {
    const state = this.activeByChild.get(childThreadId);
    if (!state) return;
    this.activeByChild.delete(childThreadId);
    this.activeById.delete(state.delegationId);

    const status: DelegationStatus = state.cancelledByParent || turn.status === 'stopped' || turn.status === 'interrupted'
      ? 'cancelled'
      : turn.status === 'failed' ? 'failed' : 'result_available';

    const summary = extractChildSummary(this.engine, childThreadId, turn);
    const updated = this.engine.store.updateDelegation(state.delegationId, { status, summary, finishedAt: Date.now() });
    if (!updated) return;

    this.engine.emit('delegation.upsert', updated, updated.parentThreadId);
    for (const resolveWait of state.waiters.splice(0)) resolveWait(updated);

    if (state.mode === 'async' && !state.cancelledByParent && status !== 'cancelled') {
      const parent = this.engine.store.getThread(updated.parentThreadId);
      if (parent && !parent.settledAt) {
        const wakeText = `[Delegation ${updated.status === 'result_available' ? 'completed' : 'failed'}: "${updated.title}" (${HARNESS_NAMES[updated.harness]}, taskId=${updated.id})]\n\n${summary}`;
        await this.engine.submitPrompt(parent.id, { text: wakeText, mode: 'auto' }).catch(() => {});
      }
    }
  }
}
