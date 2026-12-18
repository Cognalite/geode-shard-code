// Geode Chat Mode delegation coordinator (`delegate_to_geode`):
// Spawns or continues hidden Geode Chat Mode sessions via Core's `chat-delegate` host service,
// streams live tool steps into an inline Timeline card, bubbles Geode approval cards into Code Mode,
// stages returned files/images, and integrates async runs with `task_status` / `task_cancel`.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type {
  HostChatDelegateApproval,
  HostChatDelegateFile,
  HostChatDelegateStartResult,
  HostChatDelegateStatusResult,
  ShardContext,
} from '@geode/shard-sdk/server';
import type {
  GeodeDelegationFile,
  GeodeDelegationRecord,
  GeodeDelegationStatus,
} from '../shared/types';
import { CodeEngine, EngineError } from './engine';
import {
  enumProp,
  objSchema,
  strProp,
  type CodeMcpServer,
  type McpContentBlock,
  type McpStructuredResult,
} from './mcp/server';
import type { ExtraRouteHandler } from './routes';

export interface GeodeDelegationCoordinatorOptions {
  engine: CodeEngine;
  storagePath: string;
  context?: Pick<ShardContext, 'services' | 'check'>;
  pollIntervalMs?: number;
}

interface ActiveGeodeRun {
  delegationId: string;
  parentThreadId: string;
  geodeChatId: string;
  mode: 'wait' | 'async';
  cancelledByParent: boolean;
  controller: AbortController;
  bridgedApprovals: Set<string>;
  lastSignature: string;
  waiters: Array<(res: { record: GeodeDelegationRecord; images: Array<{ mime: string; data: string }> }) => void>;
}

const DEFAULT_POLL_MS = 250;
const MAX_SUMMARY_CHARS = 12_000;

const sanitizeFileName = (raw: string): string =>
  String(raw || 'file.bin').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').slice(0, 120) || 'file.bin';

const mapStatus = (raw: HostChatDelegateStatusResult['status']): GeodeDelegationStatus =>
  raw === 'completed' ? 'result_available' : raw;

const stripStagedPathsForUi = (record: GeodeDelegationRecord): GeodeDelegationRecord => ({
  ...record,
  files: record.files.map(({ stagedPath: _hidden, ...rest }) => rest),
});

export class GeodeDelegationCoordinator {
  private readonly engine: CodeEngine;
  private readonly storagePath: string;
  private readonly context?: Pick<ShardContext, 'services' | 'check'>;
  private readonly pollIntervalMs: number;
  private readonly activeById = new Map<string, ActiveGeodeRun>();
  private readonly activeByChat = new Map<string, ActiveGeodeRun>();

  constructor(opts: GeodeDelegationCoordinatorOptions) {
    this.engine = opts.engine;
    this.storagePath = opts.storagePath;
    this.context = opts.context;
    this.pollIntervalMs = Math.max(20, opts.pollIntervalMs ?? DEFAULT_POLL_MS);

    const prevStopped = this.engine.onThreadStopped;
    this.engine.onThreadStopped = async threadId => {
      await prevStopped?.(threadId);
      await this.cancelAllForParent(threadId);
    };

    const prevDeleted = this.engine.onThreadDeleted;
    this.engine.onThreadDeleted = async threadId => {
      await prevDeleted?.(threadId);
      await this.cleanupDeletedThread(threadId);
    };
  }

  private requireService() {
    if (this.context?.check) throw new Error('Geode Chat delegation is unavailable in private check mode.');
    if (!this.context?.services?.call) throw new Error('Geode host services are unavailable.');
    return this.context.services.call;
  }

  registerMcpTools(mcpServer: CodeMcpServer): void {
    mcpServer.registerTool({
      name: 'delegate_to_geode',
      description: 'Delegate a multi-step, visual, or Geode-native task to Geode Chat Mode (active profile model with Web Search, Image Generation/Editing, Saved Logins/SSH, enabled Connectors/Shards, and any Chat-only capabilities like Browser/Computer Use). Pass `chatId` from an earlier call in this thread to continue the same Geode session. Defaults to `mode: "wait"`; pass `mode: "async"` to run in the background and inspect/stop via `task_status` / `task_cancel`.',
      inputSchema: objSchema({
        task: strProp('Complete actionable task prompt for Geode Chat Mode, including relevant URLs, file paths, and what to return.'),
        title: strProp('Optional short display title for the inline Code Mode card.'),
        chatId: strProp('Optional Geode chatId returned by an earlier delegate_to_geode call in this same Code thread to continue that session.'),
        mode: enumProp(['wait', 'async'], 'Wait synchronously for Geode to finish (default "wait") or run asynchronously ("async").'),
      }, ['task']),
      visible: ctx => ctx.depth === 0,
      handler: (args, ctx) => this.delegateToGeode(args, ctx.threadId, ctx.depth, ctx.signal),
    });
  }

  /** Fallback status lookup used by `task_status` for async `delegate_to_geode` tasks. */
  getTaskStatus(taskId: string, parentThreadId: string): Record<string, unknown> | null {
    const rec = this.engine.store.getGeodeDelegation(taskId);
    if (!rec || rec.parentThreadId !== parentThreadId) return null;
    return {
      taskId: rec.id,
      kind: 'geode_chat',
      chatId: rec.geodeChatId,
      title: rec.title,
      provider: rec.provider,
      model: rec.model,
      status: rec.status,
      phase: rec.phase,
      steps: rec.steps,
      summary: rec.summary,
      ...(rec.error ? { error: rec.error } : {}),
      ...(rec.files.length ? { files: rec.files.map(f => ({ name: f.name, mime: f.mime, ...(f.stagedPath ? { path: f.stagedPath } : {}) })) } : {}),
      needsYou: rec.status === 'needs_approval',
      createdAt: rec.createdAt,
      finishedAt: rec.finishedAt,
    };
  }

  /** Fallback cancel handler used by `task_cancel` for async `delegate_to_geode` tasks. */
  async cancelTaskIfOwned(taskId: string, parentThreadId: string): Promise<Record<string, unknown> | null> {
    const rec = this.engine.store.getGeodeDelegation(taskId);
    if (!rec || rec.parentThreadId !== parentThreadId) return null;
    const cancelled = await this.cancelDelegation(rec.id);
    return { taskId: cancelled.id, kind: 'geode_chat', chatId: cancelled.geodeChatId, status: cancelled.status };
  }

  createRoutes(): ExtraRouteHandler {
    return async (input, url) => {
      const cancelMatch = url.pathname.match(/^\/threads\/([^/]+)\/geode-delegations\/([^/]+)\/cancel$/);
      if (cancelMatch && input.method.toUpperCase() === 'POST') {
        const parentId = decodeURIComponent(cancelMatch[1]!);
        const taskId = decodeURIComponent(cancelMatch[2]!);
        const rec = this.engine.store.getGeodeDelegation(taskId);
        if (!rec || rec.parentThreadId !== parentId) throw new EngineError(404, 'delegation_not_found', 'Geode delegation not found.');
        return Response.json({ delegation: stripStagedPathsForUi(await this.cancelDelegation(taskId)) });
      }

      const fileMatch = url.pathname.match(/^\/threads\/([^/]+)\/geode-delegations\/([^/]+)\/files\/([^/]+)$/);
      if (fileMatch && input.method.toUpperCase() === 'GET') {
        const parentId = decodeURIComponent(fileMatch[1]!);
        const taskId = decodeURIComponent(fileMatch[2]!);
        const fileId = decodeURIComponent(fileMatch[3]!);
        const rec = this.engine.store.getGeodeDelegation(taskId);
        if (!rec || rec.parentThreadId !== parentId) throw new EngineError(404, 'file_not_found', 'Delegation file not found.');
        const file = rec.files.find(f => f.id === fileId);
        if (!file?.stagedPath) throw new EngineError(404, 'file_not_found', 'Delegation file not found.');
        const allowedRoot = resolve(this.storagePath, 'tmp', 'geode-delegate', parentId);
        const target = resolve(file.stagedPath);
        if (!target.startsWith(`${allowedRoot}${sep}`) || !existsSync(target)) {
          throw new EngineError(404, 'file_not_found', 'Delegation file is no longer available.');
        }
        return new Response(readFileSync(target), {
          status: 200,
          headers: {
            'content-type': file.mime || 'application/octet-stream',
            'cache-control': 'private, max-age=300',
          },
        });
      }

      return null;
    };
  }

  async delegateToGeode(
    args: Record<string, unknown>,
    parentThreadId: string,
    depth: number,
    signal: AbortSignal,
  ): Promise<unknown> {
    const parent = this.engine.store.getThread(parentThreadId);
    if (!parent) throw new Error('Parent thread not found.');
    if (depth > 0 || parent.parentThreadId) {
      throw new Error('delegate_to_geode is only available on root Code threads.');
    }

    const task = typeof args.task === 'string' ? args.task.trim() : '';
    if (!task) throw new Error('delegate_to_geode requires a non-empty task.');

    const mode: 'wait' | 'async' = args.mode === 'async' ? 'async' : 'wait';
    const requestedChatId = typeof args.chatId === 'string' && args.chatId.trim() ? args.chatId.trim() : undefined;
    if (requestedChatId && !this.engine.store.ownsGeodeChat(parent.id, requestedChatId)) {
      throw new Error(`Geode chatId "${requestedChatId}" does not belong to this Code thread.`);
    }
    if (requestedChatId && this.activeByChat.has(requestedChatId)) {
      throw new Error(`Geode chatId "${requestedChatId}" already has an active run in progress.`);
    }

    const title = typeof args.title === 'string' && args.title.trim()
      ? args.title.trim().slice(0, 120)
      : task.split(/\r?\n/)[0]!.slice(0, 72);

    const serviceCall = this.requireService();
    const includeConnectors = this.engine.getSettings().settings.forwardConnectorsMcp;
    const background = parent.automationHidden === true;

    const started = await serviceCall<HostChatDelegateStartResult>('chat-delegate', 'start', {
      task,
      title,
      folder: parent.cwd,
      includeConnectors,
      ...(requestedChatId ? { chatId: requestedChatId } : {}),
      ...(background ? { background: true } : {}),
    }, signal);

    const record = this.engine.store.createGeodeDelegation({
      parentThreadId: parent.id,
      geodeChatId: started.chatId,
      title: started.title || title,
      provider: started.provider,
      model: started.model,
    });

    const runState: ActiveGeodeRun = {
      delegationId: record.id,
      parentThreadId: parent.id,
      geodeChatId: started.chatId,
      mode,
      cancelledByParent: false,
      controller: new AbortController(),
      bridgedApprovals: new Set(),
      lastSignature: '',
      waiters: [],
    };
    this.activeById.set(record.id, runState);
    this.activeByChat.set(started.chatId, runState);

    const cardEvent = this.engine.store.appendEvent(parent.id, null, 'geode_delegation', {
      delegationId: record.id,
      geodeChatId: record.geodeChatId,
      title: record.title,
      provider: record.provider,
      model: record.model,
      status: record.status,
      continued: Boolean(requestedChatId),
    });
    this.engine.emit('event.append', cardEvent, parent.id);
    this.engine.emit('geode_delegation.upsert', stripStagedPathsForUi(record), parent.id);

    void this.monitorRun(runState, background);

    if (mode === 'async') {
      return {
        taskId: record.id,
        chatId: record.geodeChatId,
        title: record.title,
        provider: record.provider,
        model: record.model,
        status: 'working',
      };
    }

    const outcome = await new Promise<{ record: GeodeDelegationRecord; images: Array<{ mime: string; data: string }> }>((resolveWait, rejectWait) => {
      const current = this.engine.store.getGeodeDelegation(record.id);
      if (current && current.status !== 'working' && current.status !== 'needs_approval') {
        resolveWait({ record: current, images: [] });
        return;
      }
      const onAbort = () => {
        void this.cancelDelegation(record.id).catch(() => {});
        rejectWait(new Error('Geode delegation aborted.'));
      };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      runState.waiters.push(res => {
        signal.removeEventListener('abort', onAbort);
        resolveWait(res);
      });
    });

    const payload = {
      taskId: outcome.record.id,
      chatId: outcome.record.geodeChatId,
      title: outcome.record.title,
      provider: outcome.record.provider,
      model: outcome.record.model,
      status: outcome.record.status,
      ...(outcome.record.summary ? { summary: outcome.record.summary } : {}),
      ...(outcome.record.error ? { error: outcome.record.error } : {}),
      ...(outcome.record.files.length ? {
        files: outcome.record.files.map(f => ({
          name: f.name,
          mime: f.mime,
          ...(f.stagedPath ? { path: f.stagedPath } : {}),
        })),
      } : {}),
    };

    if (outcome.images.length > 0) {
      const blocks: McpContentBlock[] = [{ type: 'text', text: JSON.stringify(payload, null, 2) }];
      for (const img of outcome.images) {
        blocks.push({ type: 'image', data: img.data, mimeType: img.mime });
      }
      const structured: McpStructuredResult = { _mcpContent: blocks, ...(outcome.record.status === 'failed' ? { isError: true } : {}) };
      return structured;
    }
    return payload;
  }

  private async stageReturnedFiles(
    parentThreadId: string,
    delegationId: string,
    rawFiles: readonly HostChatDelegateFile[] | undefined,
  ): Promise<GeodeDelegationFile[]> {
    if (!rawFiles?.length) return [];
    const dir = join(this.storagePath, 'tmp', 'geode-delegate', parentThreadId, delegationId);
    let dirReady = false;
    const out: GeodeDelegationFile[] = [];
    for (const file of rawFiles) {
      const fileId = file.id || randomUUID().slice(0, 12);
      const safeName = sanitizeFileName(file.name);
      let stagedPath: string | undefined;
      if (typeof file.dataBase64 === 'string' && file.dataBase64.length > 0) {
        try {
          if (!dirReady) { await mkdir(dir, { recursive: true }); dirReady = true; }
          stagedPath = join(dir, `${fileId.slice(0, 8)}-${safeName}`);
          await writeFile(stagedPath, Buffer.from(file.dataBase64, 'base64'), { mode: 0o600 });
        } catch {
          stagedPath = undefined;
        }
      }
      const previewUrl = stagedPath && file.image
        ? `/api/modules/code/threads/${encodeURIComponent(parentThreadId)}/geode-delegations/${encodeURIComponent(delegationId)}/files/${encodeURIComponent(fileId)}`
        : undefined;
      out.push({
        id: fileId,
        name: file.name,
        ...(file.mime ? { mime: file.mime } : {}),
        ...(file.size !== undefined ? { size: file.size } : {}),
        ...(file.image ? { image: true } : {}),
        ...(stagedPath ? { stagedPath } : {}),
        ...(previewUrl ? { previewUrl } : {}),
      });
    }
    return out;
  }

  private bridgeApproval(state: ActiveGeodeRun, approval: HostChatDelegateApproval, background: boolean): void {
    state.bridgedApprovals.add(approval.id);
    const serviceCall = this.context?.services?.call;
    if (!serviceCall) return;

    if (background) {
      void serviceCall('chat-delegate', 'approve', {
        chatId: state.geodeChatId,
        approvalId: approval.id,
        decision: 'deny',
        feedback: 'Background Code automation cannot prompt for interactive Geode approval.',
      }, state.controller.signal).catch(() => {});
      return;
    }

    const rec = this.engine.store.getGeodeDelegation(state.delegationId);
    void (async () => {
      try {
        const response = await this.engine.waitForOwnerRequest(state.parentThreadId, 'approval', {
          toolName: approval.toolName,
          title: approval.title,
          ...(approval.description ? { description: approval.description } : {}),
          ...(approval.command ? { command: approval.command } : {}),
          ...(approval.input ? { input: approval.input } : {}),
          geodeDelegationId: state.delegationId,
          geodeTitle: rec?.title ?? 'Geode',
          grantable: approval.grantable,
          ...(approval.exceptionalDanger ? { exceptionalDanger: true } : {}),
        }, state.controller.signal);

        if (state.controller.signal.aborted) return;
        const decision = response.kind === 'approval'
          ? (response.decision === 'allow_session' && approval.grantable ? 'chat' : response.decision === 'allow_once' || response.decision === 'allow_session' ? 'once' : 'deny')
          : 'deny';
        const feedback = response.kind === 'approval' ? response.feedback : undefined;
        await serviceCall('chat-delegate', 'approve', {
          chatId: state.geodeChatId,
          approvalId: approval.id,
          decision,
          ...(feedback ? { feedback } : {}),
        }, state.controller.signal);
      } catch {
        // Run was cancelled/aborted while waiting for owner response.
      }
    })();
  }

  private async monitorRun(state: ActiveGeodeRun, background: boolean): Promise<void> {
    const serviceCall = this.context?.services?.call;
    if (!serviceCall) return;

    try {
      while (!state.controller.signal.aborted) {
        let snap: HostChatDelegateStatusResult;
        try {
          snap = await serviceCall<HostChatDelegateStatusResult>('chat-delegate', 'status', {
            chatId: state.geodeChatId,
            includeFiles: true,
          }, state.controller.signal);
        } catch (err) {
          if (state.controller.signal.aborted || state.cancelledByParent) return;
          const msg = err instanceof Error ? err.message : String(err);
          await this.settleRun(state, 'failed', null, msg, [], []);
          return;
        }

        if (state.controller.signal.aborted || state.cancelledByParent) return;

        for (const approval of snap.pendingApprovals ?? []) {
          if (!state.bridgedApprovals.has(approval.id)) {
            this.bridgeApproval(state, approval, background);
          }
        }

        const nextStatus = mapStatus(snap.status);
        const terminal = nextStatus === 'result_available' || nextStatus === 'failed' || nextStatus === 'cancelled';

        if (terminal) {
          const staged = await this.stageReturnedFiles(state.parentThreadId, state.delegationId, snap.files);
          const summary = snap.summary
            ? (snap.summary.length > MAX_SUMMARY_CHARS ? `${snap.summary.slice(0, MAX_SUMMARY_CHARS - 1)}…` : snap.summary)
            : null;
          await this.settleRun(state, nextStatus, summary, snap.error ?? null, snap.steps ?? [], staged, snap.images ?? []);
          return;
        }

        const sig = JSON.stringify([nextStatus, snap.phase ?? null, snap.steps]);
        if (sig !== state.lastSignature) {
          state.lastSignature = sig;
          const updated = this.engine.store.updateGeodeDelegation(state.delegationId, {
            status: nextStatus,
            phase: snap.phase ?? null,
            steps: snap.steps ?? [],
          });
          if (updated) this.engine.emit('geode_delegation.upsert', stripStagedPathsForUi(updated), state.parentThreadId);
        }

        await new Promise<void>(resolveSleep => {
          const timer = setTimeout(resolveSleep, this.pollIntervalMs);
          const onAbort = () => { clearTimeout(timer); resolveSleep(); };
          state.controller.signal.addEventListener('abort', onAbort, { once: true });
        });
      }
    } finally {
      if (this.activeById.get(state.delegationId) === state) this.activeById.delete(state.delegationId);
      if (this.activeByChat.get(state.geodeChatId) === state) this.activeByChat.delete(state.geodeChatId);
    }
  }

  private async settleRun(
    state: ActiveGeodeRun,
    status: GeodeDelegationStatus,
    summary: string | null,
    error: string | null,
    steps: GeodeDelegationRecord['steps'],
    files: GeodeDelegationFile[],
    images: Array<{ mime: string; data: string }> = [],
  ): Promise<void> {
    this.activeById.delete(state.delegationId);
    this.activeByChat.delete(state.geodeChatId);
    state.controller.abort();

    const finalStatus: GeodeDelegationStatus = state.cancelledByParent ? 'cancelled' : status;
    const updated = this.engine.store.updateGeodeDelegation(state.delegationId, {
      status: finalStatus,
      phase: null,
      steps,
      summary: summary ?? (error ? error : finalStatus === 'cancelled' ? 'Cancelled.' : null),
      error,
      files,
      finishedAt: Date.now(),
    });
    if (!updated) return;

    this.engine.emit('geode_delegation.upsert', stripStagedPathsForUi(updated), state.parentThreadId);
    for (const resolveWait of state.waiters.splice(0)) resolveWait({ record: updated, images });

    if (state.mode === 'async' && !state.cancelledByParent && finalStatus !== 'cancelled') {
      const parent = this.engine.store.getThread(state.parentThreadId);
      if (parent && !parent.settledAt) {
        const fileLines = updated.files.filter(f => f.stagedPath).map(f => `- ${f.name}: ${f.stagedPath}`);
        const wakeText = [
          `[Geode task ${finalStatus === 'result_available' ? 'completed' : 'failed'}: "${updated.title}" (taskId=${updated.id}, chatId=${updated.geodeChatId})]`,
          updated.summary || updated.error || 'Finished without summary.',
          ...(fileLines.length ? [`Staged files:\n${fileLines.join('\n')}`] : []),
        ].join('\n\n');
        await this.engine.submitPrompt(parent.id, { text: wakeText, mode: 'auto' }).catch(() => {});
      }
    }
  }

  async cancelDelegation(taskId: string): Promise<GeodeDelegationRecord> {
    const rec = this.engine.store.getGeodeDelegation(taskId);
    if (!rec) throw new EngineError(404, 'delegation_not_found', 'Geode delegation not found.');
    if (rec.status !== 'working' && rec.status !== 'needs_approval') return rec;

    const state = this.activeById.get(taskId);
    if (state) {
      state.cancelledByParent = true;
      state.controller.abort();
      this.activeById.delete(taskId);
      this.activeByChat.delete(rec.geodeChatId);
    }

    if (this.context?.services?.call && !this.context.check) {
      await this.context.services.call('chat-delegate', 'cancel', { chatId: rec.geodeChatId }).catch(() => {});
    }

    const updated = this.engine.store.updateGeodeDelegation(taskId, {
      status: 'cancelled',
      phase: null,
      summary: rec.summary ?? 'Cancelled by parent.',
      finishedAt: Date.now(),
    })!;
    this.engine.emit('geode_delegation.upsert', stripStagedPathsForUi(updated), updated.parentThreadId);
    if (state) {
      for (const resolveWait of state.waiters.splice(0)) resolveWait({ record: updated, images: [] });
    }
    return updated;
  }

  async cancelAllForParent(parentThreadId: string): Promise<void> {
    const active = this.engine.store.listGeodeDelegations(parentThreadId)
      .filter(d => d.status === 'working' || d.status === 'needs_approval');
    await Promise.allSettled(active.map(d => this.cancelDelegation(d.id)));
  }

  async cleanupDeletedThread(parentThreadId: string): Promise<void> {
    await this.cancelAllForParent(parentThreadId);
    const ownedChatIds = this.engine.store.listOwnedGeodeChatIds(parentThreadId);
    if (ownedChatIds.length > 0 && this.context?.services?.call && !this.context.check) {
      await this.context.services.call('chat-delegate', 'delete', { chatIds: ownedChatIds }).catch(() => {});
    }
    await rm(join(this.storagePath, 'tmp', 'geode-delegate', parentThreadId), { recursive: true, force: true }).catch(() => {});
  }
}
