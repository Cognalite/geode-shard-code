// Session & Turn Engine: warm CLI pool, idle reap + resume, steering/queue, pending requests, SSE bus.
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import type { Json, ShardContext } from '@geode/shard-sdk/server';
import {
  HARNESS_IDS,
  HARNESS_NAMES,
  type AttachmentRef,
  type BootstrapPayload,
  type CodeSettings,
  type CodeUsageSummary,
  type HarnessDetection,
  type HarnessId,
  type PendingRequestRecord,
  type PermissionMode,
  type ProjectRecord,
  type ProjectSettingsOverrides,
  type QueuedMessageRecord,
  type SlashItem,
  type SseEnvelope,
  type ThreadDetailPayload,
  type ThreadRecord,
  type TurnRecord,
  type TurnStatus,
  type TurnUsage,
  type UsageRange,
} from '../shared/types';
import { AttachmentStore } from './attachments';
import { discoverSlashItems } from './commands';
import { buildHandoffSummary } from './handoff';
import { HarnessRegistry } from './harness/registry';
import type { NormalizedAdapterEvent, PendingRequestResponse, StartSessionOptions, WarmSessionHandle } from './harness/types';
import {
  cloneSettings,
  defaultSettings,
  normalizeSettings,
  resolveSupportedPermissionMode,
  settingsRevision,
  validateProjectOverrides,
  validateSettings,
} from './settings';
import { SseHub } from './sse';
import { CodeStore, sanitizeAttachmentsForPublic } from './store';

export interface McpAttachmentBundle {
  mcpServers: NonNullable<StartSessionOptions['mcpServers']>;
  extraEnv?: Record<string, string>;
  systemPromptAppend?: string;
  cleanup: () => Promise<void>;
}

export interface CodeEngineOptions {
  storagePath: string;
  registry?: HarnessRegistry;
  idleReapMs?: number;
  heartbeatMs?: number;
  context?: Pick<ShardContext, 'ui' | 'blobs' | 'model' | 'services' | 'check'>;
  prepareMcp?: (thread: ThreadRecord, settings: CodeSettings) => Promise<McpAttachmentBundle | undefined>;
  onThreadStopped?: (threadId: string) => Promise<void>;
  onThreadDeleted?: (threadId: string) => Promise<void>;
  onTurnSettled?: (threadId: string, turn: TurnRecord) => Promise<void>;
  onPendingRequestChanged?: (threadId: string, needsYou: boolean) => void;
  onWorktreeCandidateCleanup?: (thread: ThreadRecord) => Promise<void>;
}

interface WarmEntry {
  handle: WarmSessionHandle;
  harness: HarnessId;
  cwd: string;
  idleTimer?: ReturnType<typeof setTimeout>;
  mcpCleanup?: () => Promise<void>;
}

interface ActiveRun {
  turnId: string;
  controller: AbortController;
  promise: Promise<void>;
  stoppedByOwner: boolean;
}

export class EngineError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

export function deriveImmediateTitle(prompt: string): string {
  const firstLine = prompt.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? 'New thread';
  const collapsed = firstLine.replace(/\s+/g, ' ').replace(/^[#>*`-\s]+/, '').trim();
  if (!collapsed) return 'New thread';
  return collapsed.length > 60 ? `${collapsed.slice(0, 59).trimEnd()}…` : collapsed;
}

export function sanitizeUsage(usage: TurnUsage | null | undefined): TurnUsage | null {
  if (!usage) return null;
  const out: TurnUsage = {
    input: Math.max(0, Math.floor(Number(usage.input) || 0)),
    output: Math.max(0, Math.floor(Number(usage.output) || 0)),
  };
  if (typeof usage.cached === 'number' && usage.cached > 0) out.cached = Math.floor(usage.cached);
  if (typeof usage.cacheWrite === 'number' && usage.cacheWrite > 0) out.cacheWrite = Math.floor(usage.cacheWrite);
  if (typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd > 0) out.costUsd = usage.costUsd;
  if (usage.partial) out.partial = true;
  return out;
}

export class CodeEngine {
  readonly store: CodeStore;
  readonly attachments: AttachmentStore;
  readonly registry: HarnessRegistry;
  readonly sse: SseHub;
  readonly idleReapMs: number;

  private readonly warm = new Map<string, WarmEntry>();
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly titleRefinements = new Map<string, AbortController>();
  private readonly pendingWaiters = new Map<string, (response: PendingRequestResponse) => void>();
  private settingsWriteQueue = Promise.resolve();
  private cachedSettings: CodeSettings;
  private cachedSettingsRevision: string;
  private lastBadge: { running: number; needsYou: number; unread: number } | null = null;
  private closed = false;

  prepareMcp?: CodeEngineOptions['prepareMcp'];
  onThreadStopped?: CodeEngineOptions['onThreadStopped'];
  onThreadDeleted?: CodeEngineOptions['onThreadDeleted'];
  onTurnSettled?: CodeEngineOptions['onTurnSettled'];
  onPendingRequestChanged?: CodeEngineOptions['onPendingRequestChanged'];
  onWorktreeCandidateCleanup?: CodeEngineOptions['onWorktreeCandidateCleanup'];

  constructor(private readonly options: CodeEngineOptions) {
    this.store = new CodeStore(options.storagePath);
    this.attachments = new AttachmentStore(options.storagePath);
    this.registry = options.registry ?? new HarnessRegistry();
    this.sse = new SseHub(options.heartbeatMs);
    this.idleReapMs = options.idleReapMs ?? 15 * 60_000;
    this.prepareMcp = options.prepareMcp;
    this.onThreadStopped = options.onThreadStopped;
    this.onThreadDeleted = options.onThreadDeleted;
    this.onTurnSettled = options.onTurnSettled;
    this.onPendingRequestChanged = options.onPendingRequestChanged;
    this.onWorktreeCandidateCleanup = options.onWorktreeCandidateCleanup;
    this.cachedSettings = normalizeSettings(this.store.getKv('settings') ?? defaultSettings());
    this.cachedSettingsRevision = settingsRevision(this.cachedSettings);
  }

  /** Run startup crash/restart recovery cleanly without replaying work. */
  reconcileOnStartup() {
    const report = this.store.reconcileOnStartup();
    this.emitStatusBadge();
    return report;
  }

  get activeWarmCount(): number { return this.warm.size; }
  hasWarmSession(threadId: string): boolean { return this.warm.has(threadId); }
  isRunning(threadId: string): boolean { return this.activeRuns.has(threadId); }

  requireThread(id: string): ThreadRecord {
    const thread = this.store.getThread(id);
    if (!thread) throw new EngineError(404, 'thread_not_found', 'Thread not found.');
    return thread;
  }

  // ---- Events & Status Badge ----

  emit(type: SseEnvelope['type'], data: unknown, threadId?: string): void {
    this.sse.broadcast({ type, ...(threadId ? { threadId } : {}), data, at: Date.now() });
  }

  emitStatusBadge(): void {
    const badge = this.store.statusBadge();
    if (this.lastBadge && this.lastBadge.running === badge.running && this.lastBadge.needsYou === badge.needsYou && this.lastBadge.unread === badge.unread) {
      return;
    }
    this.lastBadge = badge;
    this.emit('status.updated', badge);
    void this.options.context?.ui.emit('code:status', badge as unknown as Json).catch(() => {});
  }

  // ---- Settings & Harnesses ----

  getSettings(): { settings: CodeSettings; revision: string } {
    return { settings: cloneSettings(this.cachedSettings), revision: this.cachedSettingsRevision };
  }

  private async syncWarmConfig(
    threadId: string,
    harness: HarnessId,
    prevMode: PermissionMode,
    patch: { model?: string; effort?: string; permissionMode?: PermissionMode },
  ): Promise<void> {
    const warm = this.warm.get(threadId);
    if (!warm) return;
    if (harness === 'agy' && prevMode === 'full-access' && patch.permissionMode && patch.permissionMode !== 'full-access') {
      await this.reapWarmSession(threadId).catch(() => {});
    } else {
      await warm.handle.updateConfig(patch).catch(() => {});
    }
  }

  async putSettings(raw: unknown, baseRevision?: string): Promise<{ settings: CodeSettings; revision: string }> {
    let result!: { settings: CodeSettings; revision: string };
    const next = this.settingsWriteQueue.then(async () => {
      if (baseRevision && baseRevision !== this.cachedSettingsRevision) {
        throw new EngineError(409, 'shard_settings_changed', 'Code Mode settings changed elsewhere. Reload and save again.');
      }
      const validated = validateSettings(raw);
      if (!validated.ok) throw new EngineError(400, 'invalid_shard_settings', 'Code Mode settings are invalid.', { errors: validated.errors });
      const prevSettings = this.cachedSettings;
      this.cachedSettings = validated.value;
      this.store.setKv('settings', this.cachedSettings);
      this.cachedSettingsRevision = settingsRevision(this.cachedSettings);
      result = this.getSettings();
      this.emit('settings.updated', result);
      void this.options.context?.ui.emit('settings', { section: 'code' }).catch(() => {});

      // Permissions are a per-CLI setting: propagate changes to existing top-level threads & warm sessions.
      const changedHarnesses = HARNESS_IDS
        .map(id => [id, resolveSupportedPermissionMode(id, this.cachedSettings.harnesses[id].permissionMode)] as const)
        .filter(([id, nextMode]) => nextMode !== prevSettings.harnesses[id].permissionMode);
      if (changedHarnesses.length) {
        const nextByHarness = new Map(changedHarnesses);
        for (const thread of this.store.listThreads({ includeChildren: false })) {
          const nextMode = nextByHarness.get(thread.harness);
          if (!nextMode || thread.permissionMode === nextMode) continue;
          const updated = this.store.updateThread(thread.id, { permissionMode: nextMode });
          if (updated) this.emit('thread.upsert', updated, thread.id);
          await this.syncWarmConfig(thread.id, thread.harness, thread.permissionMode, { permissionMode: nextMode });
        }
      }
    });
    this.settingsWriteQueue = next.catch(() => {});
    await next;
    return result;
  }

  async detectHarnesses(refresh = false, signal?: AbortSignal): Promise<HarnessDetection[]> {
    const list = await this.registry.detectAll(this.cachedSettings, { refresh, signal });
    if (refresh) this.emit('harnesses.updated', list);
    return list;
  }

  getUsageSummary(range: UsageRange = '30d'): CodeUsageSummary {
    return this.store.getUsageSummary(range);
  }

  listSlashItems(harness: HarnessId, cwd?: string | null): SlashItem[] {
    return discoverSlashItems(harness, { cwd, live: this.registry.getCommands(harness) });
  }

  async bootstrap(signal?: AbortSignal): Promise<BootstrapPayload> {
    const { settings, revision } = this.getSettings();
    const harnesses = await this.detectHarnesses(false, signal);
    return {
      projects: this.store.listProjects(),
      threads: this.store.listThreads({ includeChildren: false }),
      settings,
      settingsRevision: revision,
      harnesses,
      statusBadge: this.store.statusBadge(),
    };
  }

  // ---- Projects ----

  listProjects(): ProjectRecord[] { return this.store.listProjects(); }

  createProject(input: { path: string; name?: string; defaultBranch?: string | null; settings?: unknown }): ProjectRecord {
    const rawPath = typeof input.path === 'string' ? input.path.trim() : '';
    if (!rawPath || !isAbsolute(rawPath)) throw new EngineError(400, 'invalid_project_path', 'Project path must be an existing absolute folder.');
    const resolved = resolve(rawPath);
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
      throw new EngineError(400, 'project_folder_missing', `Folder does not exist: ${resolved}`);
    }
    const existing = this.store.getProjectByPath(resolved);
    if (existing) return existing;
    let projectSettings: ProjectSettingsOverrides = {};
    if (input.settings !== undefined) {
      const validated = validateProjectOverrides(input.settings);
      if (!validated.ok) throw new EngineError(400, 'invalid_project_settings', 'Invalid project settings.', { errors: validated.errors });
      projectSettings = validated.value;
    }
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 120) : basename(resolved) || resolved;
    const project = this.store.createProject({ name, path: resolved, defaultBranch: input.defaultBranch ?? null, settings: projectSettings });
    this.emit('project.upsert', project);
    return project;
  }

  updateProject(id: string, patch: { name?: string; defaultBranch?: string | null; settings?: unknown }): ProjectRecord {
    if (!this.store.getProject(id)) throw new EngineError(404, 'project_not_found', 'Project not found.');
    let settings: ProjectSettingsOverrides | undefined;
    if (patch.settings !== undefined) {
      const validated = validateProjectOverrides(patch.settings);
      if (!validated.ok) throw new EngineError(400, 'invalid_project_settings', 'Invalid project settings.', { errors: validated.errors });
      settings = validated.value;
    }
    const name = patch.name !== undefined ? patch.name.trim().slice(0, 120) : undefined;
    if (name !== undefined && !name) throw new EngineError(400, 'invalid_project_name', 'Project name cannot be empty.');
    const updated = this.store.updateProject(id, {
      ...(name !== undefined ? { name } : {}),
      ...(patch.defaultBranch !== undefined ? { defaultBranch: patch.defaultBranch } : {}),
      ...(settings !== undefined ? { settings } : {}),
    })!;
    this.emit('project.upsert', updated);
    return updated;
  }

  deleteProject(id: string): void {
    if (!this.store.deleteProject(id)) throw new EngineError(404, 'project_not_found', 'Project not found.');
    this.emit('project.delete', { id });
  }

  // ---- Threads ----

  listThreads(options?: { includeChildren?: boolean; projectId?: string | null; settled?: boolean }): ThreadRecord[] {
    return this.store.listThreads(options);
  }

  getThreadDetail(id: string): ThreadDetailPayload {
    const thread = this.requireThread(id);
    return {
      thread,
      turns: this.store.listTurns(id, false),
      events: this.store.listEvents(id),
      pendingRequests: this.store.listThreadAndChildPendingRequests(id),
      queue: this.store.listQueue(id, false),
      delegations: this.store.listDelegations(id),
      geodeDelegations: this.store.listGeodeDelegations(id).map(d => ({
        ...d,
        files: d.files.map(({ stagedPath: _hidden, ...rest }) => rest),
      })),
    };
  }

  async createThread(input: {
    projectId?: string | null; parentThreadId?: string | null; title?: string;
    harness?: HarnessId; model?: string; effort?: string; permissionMode?: PermissionMode;
    cwd?: string; worktreePath?: string | null; worktreeBranch?: string | null; automationHidden?: boolean;
  } = {}): Promise<ThreadRecord> {
    const settings = this.cachedSettings;
    const project = input.projectId ? this.store.getProject(input.projectId) : null;
    if (input.projectId && !project) throw new EngineError(404, 'project_not_found', 'Project not found.');

    const detections = await this.detectHarnesses(false);
    const harness: HarnessId = input.harness && (HARNESS_IDS as readonly string[]).includes(input.harness)
      ? input.harness
      : project?.settings.defaultHarness && project.settings.defaultHarness !== 'auto'
        ? project.settings.defaultHarness
        : this.registry.pickDefaultHarness(settings, detections);

    const harnessDefaults = settings.harnesses[harness];
    const cwd = input.worktreePath
      ? resolve(input.worktreePath)
      : input.cwd
        ? resolve(input.cwd)
        : project
          ? project.path
          : resolve(this.options.storagePath, 'private', 'scratch');
    if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true });

    const thread = this.store.createThread({
      projectId: project?.id ?? null,
      parentThreadId: input.parentThreadId ?? null,
      title: input.title?.trim().slice(0, 120) || 'New thread',
      harness,
      model: input.model ?? project?.settings.model ?? harnessDefaults.model ?? '',
      effort: input.effort ?? project?.settings.effort ?? harnessDefaults.effort ?? '',
      permissionMode: resolveSupportedPermissionMode(harness, input.permissionMode ?? harnessDefaults.permissionMode),
      cwd,
      worktreePath: input.worktreePath ? resolve(input.worktreePath) : null,
      worktreeBranch: input.worktreeBranch ?? null,
      automationHidden: input.automationHidden === true,
    });
    this.emit('thread.upsert', thread, thread.id);
    this.emitStatusBadge();
    return thread;
  }

  async updateThread(id: string, patch: { title?: string; model?: string; effort?: string; permissionMode?: PermissionMode }): Promise<ThreadRecord> {
    const existing = this.requireThread(id);
    const nextPatch: Parameters<CodeStore['updateThread']>[1] = {};
    if (patch.title !== undefined) {
      const clean = patch.title.trim().slice(0, 120);
      if (!clean) throw new EngineError(400, 'invalid_title', 'Thread title cannot be empty.');
      nextPatch.title = clean;
    }
    if (patch.model !== undefined) nextPatch.model = patch.model;
    if (patch.effort !== undefined) nextPatch.effort = patch.effort;
    if (patch.permissionMode !== undefined) nextPatch.permissionMode = resolveSupportedPermissionMode(existing.harness, patch.permissionMode);
    const updated = this.store.updateThread(id, nextPatch)!;

    if (patch.model !== undefined || patch.effort !== undefined || patch.permissionMode !== undefined) {
      await this.syncWarmConfig(id, existing.harness, existing.permissionMode, {
        ...(patch.model !== undefined ? { model: updated.model } : {}),
        ...(patch.effort !== undefined ? { effort: updated.effort } : {}),
        ...(patch.permissionMode !== undefined ? { permissionMode: updated.permissionMode } : {}),
      });
    }
    this.emit('thread.upsert', updated, id);
    return updated;
  }

  /** Rebind a thread's working directory/worktree (used by mid-thread worktree handoff and worktree switching). */
  async rebindThreadWorktree(id: string, targetPath: string, worktreeBranch: string | null, options?: { isMainCheckout?: boolean }): Promise<ThreadRecord> {
    this.requireThread(id);
    await this.stopThread(id);
    await this.reapWarmSession(id);
    const resolvedPath = resolve(targetPath);
    const isMain = options?.isMainCheckout === true;
    const updated = this.store.updateThread(id, {
      cwd: resolvedPath,
      worktreePath: isMain ? null : resolvedPath,
      worktreeBranch: isMain ? null : (worktreeBranch ?? resolvedPath),
      nativeSessionId: null,
    })!;
    this.emit('thread.upsert', updated, id);
    return updated;
  }

  async settleThread(id: string): Promise<ThreadRecord> {
    this.requireThread(id);
    await this.stopThread(id);
    await this.reapWarmSession(id);
    const updated = this.store.updateThread(id, { settledAt: Date.now(), unread: false })!;
    this.emit('thread.upsert', updated, id);
    this.emitStatusBadge();
    if (updated.worktreePath && this.cachedSettings.worktrees.autoCleanup) {
      await this.onWorktreeCandidateCleanup?.(updated).catch(() => {});
    }
    return updated;
  }

  unsettleThread(id: string): ThreadRecord {
    this.requireThread(id);
    const updated = this.store.updateThread(id, { settledAt: null })!;
    this.emit('thread.upsert', updated, id);
    this.emitStatusBadge();
    return updated;
  }

  markThreadRead(id: string): ThreadRecord {
    this.requireThread(id);
    const updated = this.store.updateThread(id, { unread: false })!;
    this.emit('thread.upsert', updated, id);
    this.emitStatusBadge();
    return updated;
  }

  revealThread(id: string): ThreadRecord {
    const existing = this.requireThread(id);
    const updated = existing.automationHidden ? this.store.updateThread(id, { automationHidden: false })! : existing;
    this.emit('thread.upsert', updated, id);
    this.emitStatusBadge();
    return updated;
  }

  async forkThread(sourceThreadId: string, throughTurnSeq?: number): Promise<ThreadRecord> {
    const source = this.requireThread(sourceThreadId);
    const baseTitle = source.title && source.title !== 'New thread' ? source.title : 'Thread';
    const title = baseTitle.endsWith(' (fork)') ? baseTitle : `${baseTitle} (fork)`.slice(0, 120);
    const created = await this.createThread({
      projectId: source.projectId, title, harness: source.harness, model: source.model, effort: source.effort,
      permissionMode: source.permissionMode, cwd: source.cwd, worktreePath: source.worktreePath, worktreeBranch: source.worktreeBranch,
    });
    this.store.copyHistory(source.id, created.id, throughTurnSeq);
    const updated = this.store.updateThread(created.id, { lastPromptAt: Date.now() }) ?? created;
    this.emit('thread.upsert', updated, updated.id);
    return updated;
  }

  async deleteThread(id: string): Promise<void> {
    const existing = this.requireThread(id);
    const teardown = async (tid: string) => {
      this.titleRefinements.get(tid)?.abort();
      this.titleRefinements.delete(tid);
      await this.stopThread(tid);
      await this.reapWarmSession(tid);
      await this.attachments.removeThread(tid);
    };
    for (const child of this.store.listChildThreads(id)) await teardown(child.id);
    await teardown(id);
    await this.onThreadDeleted?.(id).catch(() => {});
    this.store.deleteThread(id);
    this.emit('thread.delete', { id }, id);
    this.emitStatusBadge();
    if (existing.worktreePath && this.cachedSettings.worktrees.autoCleanup) {
      await this.onWorktreeCandidateCleanup?.(existing).catch(() => {});
    }
  }

  // ---- Turns, Steering & Queue ----

  private seedHandoffPrompt(threadId: string, text: string): string | undefined {
    if (!this.store.hasTurns(threadId)) return undefined;
    const summary = buildHandoffSummary(this, threadId);
    return summary ? (text ? `${summary}\n\n### Next message\n${text}` : summary) : undefined;
  }

  async submitPrompt(
    threadId: string,
    input: {
      text: string; attachments?: AttachmentRef[]; mode?: 'auto' | 'steer' | 'queue';
      reveal?: boolean; harness?: HarnessId; model?: string; effort?: string;
    },
  ): Promise<{ action: 'started' | 'steered' | 'queued'; turn?: TurnRecord; queued?: QueuedMessageRecord }> {
    const thread = this.requireThread(threadId);
    if (thread.automationHidden && input.reveal !== false) {
      const revealed = this.store.updateThread(threadId, { automationHidden: false })!;
      this.emit('thread.upsert', revealed, threadId);
    }
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    const attachments = input.attachments ?? [];
    if (!text && !attachments.length) throw new EngineError(400, 'empty_prompt', 'Message cannot be empty.');

    const switchingHarness = Boolean(input.harness && input.harness !== thread.harness);
    if (switchingHarness && !(HARNESS_IDS as readonly string[]).includes(input.harness!)) {
      throw new EngineError(400, 'invalid_harness', `Unsupported CLI harness: ${String(input.harness)}`);
    }

    const active = this.activeRuns.get(threadId);
    if (active) {
      if (switchingHarness) throw new EngineError(409, 'cannot_switch_while_running', 'Wait for the current turn to finish or stop it before switching CLIs.');
      const warm = this.warm.get(threadId);
      if ((input.mode ?? 'auto') !== 'queue' && warm?.handle.supportsSteer && warm.handle.steer) {
        if (await warm.handle.steer(text, attachments).catch(() => false)) {
          const ev = this.store.appendEvent(threadId, active.turnId, 'notice', { text: `Steered: ${text}`, kind: 'steer' });
          this.emit('event.append', ev, threadId);
          return { action: 'steered' };
        }
      }
      const queued = this.store.enqueueMessage(threadId, text, attachments);
      this.emit('queue.updated', this.store.listQueue(threadId, false), threadId);
      return { action: 'queued', queued };
    }

    let promptOverride: string | undefined;
    let switchNotice: { fromHarness: HarnessId; toHarness: HarnessId; model: string } | undefined;

    if (switchingHarness && input.harness) {
      const nextHarness = input.harness;
      promptOverride = this.seedHandoffPrompt(threadId, text);
      await this.reapWarmSession(threadId);
      const harnessCfg = this.cachedSettings.harnesses[nextHarness];
      const nextModel = input.model !== undefined ? input.model.trim() : harnessCfg.model;
      const updated = this.store.updateThread(threadId, {
        harness: nextHarness,
        model: nextModel,
        effort: input.effort !== undefined ? input.effort.trim() : harnessCfg.effort,
        permissionMode: resolveSupportedPermissionMode(nextHarness, harnessCfg.permissionMode),
        nativeSessionId: null,
      })!;
      this.emit('thread.upsert', updated, threadId);
      switchNotice = { fromHarness: thread.harness, toHarness: nextHarness, model: nextModel };
    } else {
      if (input.model !== undefined || input.effort !== undefined) {
        await this.updateThread(threadId, {
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
        });
      }
      // Seed fresh CLI session on a forked/worktree-rebound thread with bounded history summary.
      if (!thread.nativeSessionId && !this.warm.has(threadId)) promptOverride = this.seedHandoffPrompt(threadId, text);
    }

    return { action: 'started', turn: this.startTurnExecution(threadId, text, attachments, { promptOverride, switchNotice }) };
  }

  updateQueuedMessage(threadId: string, messageId: string, text: string): QueuedMessageRecord[] {
    const clean = text.trim();
    if (!clean) throw new EngineError(400, 'empty_prompt', 'Queued message cannot be empty.');
    if (!this.store.updateQueuedMessage(threadId, messageId, clean)) throw new EngineError(404, 'queue_item_not_found', 'Queued message not found.');
    const queue = this.store.listQueue(threadId, false);
    this.emit('queue.updated', queue, threadId);
    return queue;
  }

  deleteQueuedMessage(threadId: string, messageId: string): QueuedMessageRecord[] {
    if (!this.store.deleteQueuedMessage(threadId, messageId)) throw new EngineError(404, 'queue_item_not_found', 'Queued message not found.');
    const queue = this.store.listQueue(threadId, false);
    this.emit('queue.updated', queue, threadId);
    return queue;
  }

  reorderQueue(threadId: string, orderedIds: string[]): QueuedMessageRecord[] {
    this.requireThread(threadId);
    const queue = this.store.reorderQueue(threadId, orderedIds);
    this.emit('queue.updated', queue, threadId);
    return queue;
  }

  private startTurnExecution(
    threadId: string,
    text: string,
    attachments: AttachmentRef[],
    options?: { promptOverride?: string; switchNotice?: { fromHarness: HarnessId; toHarness: HarnessId; model: string } },
  ): TurnRecord {
    const before = this.store.getThread(threadId)!;
    const isFirstTurn = !this.store.hasTurns(threadId);
    const turn = this.store.createTurn(threadId, text, attachments);

    // Immediate non-blocking auto-titling from first prompt.
    if (isFirstTurn && before.title === 'New thread' && text) {
      const immediate = deriveImmediateTitle(text);
      const renamed = this.store.updateThread(threadId, { title: immediate })!;
      this.emit('thread.upsert', renamed, threadId);
      this.maybeRefineTitleInBackground(threadId, immediate, text);
    } else {
      this.emit('thread.upsert', this.store.getThread(threadId)!, threadId);
    }

    const publicTurn: TurnRecord = { ...turn, attachments: sanitizeAttachmentsForPublic(turn.attachments) };
    this.emit('turn.upsert', publicTurn, threadId);
    if (options?.switchNotice) {
      const { fromHarness, toHarness, model } = options.switchNotice;
      const ev = this.store.appendEvent(threadId, turn.id, 'notice', {
        kind: 'cli_switch', fromHarness, toHarness, model,
        text: `Switched to ${HARNESS_NAMES[toHarness]}${model ? ` · ${model}` : ''}`,
      });
      this.emit('event.append', ev, threadId);
    }
    this.emitStatusBadge();

    const controller = new AbortController();
    const run: ActiveRun = { turnId: turn.id, controller, stoppedByOwner: false, promise: Promise.resolve() };
    this.activeRuns.set(threadId, run);
    run.promise = this.executeTurn(threadId, turn, run, options?.promptOverride);
    return publicTurn;
  }

  private maybeRefineTitleInBackground(threadId: string, immediateTitle: string, prompt: string): void {
    const model = this.options.context?.model;
    if (!model || this.options.context?.check) return;
    this.titleRefinements.get(threadId)?.abort();
    const controller = new AbortController();
    this.titleRefinements.set(threadId, controller);
    void model.generate(
      { prompt: `Write a concise 3-6 word title (no quotes, no trailing punctuation) for this coding task:\n\n${prompt.slice(0, 600)}` },
      controller.signal,
    ).then(reply => {
      if (this.closed || controller.signal.aborted) return;
      const candidate = reply.text.split(/\r?\n/)[0]?.replace(/^["'`]+|["'`]+$/g, '').trim().slice(0, 80);
      if (!candidate) return;
      const latest = this.store.getThread(threadId);
      // Never overwrite if the owner already renamed the thread.
      if (!latest || latest.title !== immediateTitle) return;
      const updated = this.store.updateThread(threadId, { title: candidate })!;
      this.emit('thread.upsert', updated, threadId);
    }).catch(() => {}).finally(() => {
      if (this.titleRefinements.get(threadId) === controller) this.titleRefinements.delete(threadId);
    });
  }

  private async ensureWarmSession(thread: ThreadRecord, signal: AbortSignal): Promise<WarmEntry> {
    const existing = this.warm.get(thread.id);
    if (existing) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = undefined;
      if (existing.harness === thread.harness && existing.cwd === thread.cwd) return existing;
      await this.reapWarmSession(thread.id);
    }

    const adapter = this.registry.get(thread.harness);
    const settings = this.cachedSettings;
    let mcpBundle: McpAttachmentBundle | undefined;
    if (this.prepareMcp) {
      try { mcpBundle = await this.prepareMcp(thread, settings); } catch { mcpBundle = undefined; }
    }

    try {
      const handle = await adapter.startSession({
        threadId: thread.id,
        cwd: thread.cwd,
        settings: settings.harnesses[thread.harness],
        model: thread.model,
        effort: thread.effort,
        permissionMode: resolveSupportedPermissionMode(thread.harness, thread.permissionMode),
        resumeSessionId: thread.nativeSessionId,
        ...(mcpBundle ? { mcpServers: mcpBundle.mcpServers } : {}),
        ...(mcpBundle?.extraEnv ? { extraEnv: mcpBundle.extraEnv } : {}),
        ...(mcpBundle?.systemPromptAppend ? { systemPromptAppend: mcpBundle.systemPromptAppend } : {}),
        signal,
      });
      const entry: WarmEntry = { handle, harness: thread.harness, cwd: thread.cwd, mcpCleanup: mcpBundle?.cleanup };
      this.warm.set(thread.id, entry);
      if (handle.nativeSessionId && handle.nativeSessionId !== thread.nativeSessionId) {
        const updated = this.store.updateThread(thread.id, { nativeSessionId: handle.nativeSessionId })!;
        this.emit('thread.upsert', updated, thread.id);
      }
      return entry;
    } catch (error) {
      await mcpBundle?.cleanup().catch(() => {});
      throw error;
    }
  }

  private scheduleIdleReap(threadId: string): void {
    const entry = this.warm.get(threadId);
    if (!entry) return;
    clearTimeout(entry.idleTimer);
    if (this.idleReapMs <= 0) return;
    entry.idleTimer = setTimeout(() => { if (!this.activeRuns.has(threadId)) void this.reapWarmSession(threadId); }, this.idleReapMs);
    entry.idleTimer.unref();
  }

  async reapWarmSession(threadId: string): Promise<void> {
    const entry = this.warm.get(threadId);
    if (!entry) return;
    this.warm.delete(threadId);
    clearTimeout(entry.idleTimer);
    await entry.handle.close().catch(() => {});
    await entry.mcpCleanup?.().catch(() => {});
  }

  private async executeTurn(threadId: string, turn: TurnRecord, run: ActiveRun, promptOverride?: string): Promise<void> {
    let finalStatus: TurnStatus = 'completed';
    let finalError: string | null = null;
    let latestUsage: TurnUsage | null = null;
    let fatalSessionError = false;
    let currentHarness: HarnessId | null = null;

    const handleEvent = (event: NormalizedAdapterEvent) => {
      if (event.type === 'session') {
        const current = this.store.getThread(threadId);
        if (current && current.nativeSessionId !== event.sessionId) {
          const updated = this.store.updateThread(threadId, { nativeSessionId: event.sessionId })!;
          this.emit('thread.upsert', updated, threadId);
        }
        return;
      }
      if (event.type === 'usage') {
        latestUsage = sanitizeUsage(event.usage);
        const updatedTurn = this.store.updateTurn(turn.id, { usage: latestUsage });
        if (updatedTurn) this.emit('turn.upsert', updatedTurn, threadId);
        return;
      }
      if (event.type === 'rate_limit') {
        const harness = currentHarness ?? this.store.getThread(threadId)?.harness;
        if (harness) {
          this.registry.recordRateLimit(harness, event.window);
          this.emit('harnesses.updated', null);
        }
        return;
      }
      if (event.type === 'commands') {
        const harness = currentHarness ?? this.store.getThread(threadId)?.harness;
        if (harness) this.registry.recordCommands(harness, event.items);
        return;
      }
      if (event.type === 'approval_request' || event.type === 'question_request') {
        const isApproval = event.type === 'approval_request';
        const payload = isApproval
          ? { toolName: event.toolName, title: event.title, description: event.description, input: event.input, command: event.command, filePath: event.filePath }
          : { questions: event.questions };
        const req = this.store.createPendingRequest(threadId, isApproval ? 'approval' : 'question', payload, event.requestId);
        const ev = this.store.appendEvent(threadId, turn.id, isApproval ? 'approval' : 'question', { requestId: req.id, ...payload, status: 'pending' });
        this.emit('event.append', ev, threadId);
        this.emitPendingRequestUpdate(req);
        return;
      }
      if (event.type === 'turn_done') {
        if (event.status === 'stopped') finalStatus = 'stopped';
        else if (event.status === 'failed') { finalStatus = 'failed'; finalError = event.error ?? 'Turn failed.'; }
        return;
      }
      if (event.type === 'error') {
        finalStatus = 'failed';
        finalError = event.message;
        if (event.fatal) fatalSessionError = true;
        const ev = this.store.appendEvent(threadId, turn.id, 'notice', { text: event.message, level: 'error' });
        this.emit('event.append', ev, threadId);
        return;
      }
      const { type, ...rest } = event;
      const ev = this.store.appendEvent(threadId, turn.id, type, rest as Record<string, unknown>);
      this.emit('event.append', ev, threadId);
    };

    try {
      const thread = this.store.getThread(threadId);
      if (!thread) return;
      currentHarness = thread.harness;
      const warm = await this.ensureWarmSession(thread, run.controller.signal);
      await warm.handle.sendTurn(
        { turnId: turn.id, text: promptOverride ?? turn.userText, attachments: turn.attachments, model: thread.model, effort: thread.effort, permissionMode: thread.permissionMode },
        handleEvent,
        run.controller.signal,
      );
      if (warm.handle.nativeSessionId && warm.handle.nativeSessionId !== thread.nativeSessionId) {
        this.store.updateThread(threadId, { nativeSessionId: warm.handle.nativeSessionId });
      }
      if (run.stoppedByOwner) finalStatus = 'stopped';
    } catch (error) {
      if (run.stoppedByOwner || run.controller.signal.aborted) {
        finalStatus = 'stopped';
      } else {
        finalStatus = 'failed';
        finalError = error instanceof Error ? error.message : String(error);
        fatalSessionError = true;
        const ev = this.store.appendEvent(threadId, turn.id, 'notice', { text: finalError, level: 'error' });
        this.emit('event.append', ev, threadId);
      }
    } finally {
      for (const req of this.store.listPendingRequests(threadId, true)) {
        const resolved = this.store.resolvePendingRequest(req.id, 'cancelled', null);
        if (resolved) this.emitPendingRequestUpdate(resolved);
      }
      if (this.store.compactTextDeltas(threadId, turn.id)) this.emit('events.compacted', { threadId, turnId: turn.id }, threadId);
      const settledTurn = this.store.updateTurn(turn.id, { status: finalStatus, usage: latestUsage, finishedAt: Date.now(), error: finalError });
      if (this.activeRuns.get(threadId) === run) this.activeRuns.delete(threadId);
      if (fatalSessionError) await this.reapWarmSession(threadId);
      const updatedThread = this.store.updateThread(threadId, { status: finalStatus === 'failed' ? 'error' : 'idle', unread: true });
      if (settledTurn) this.emit('turn.upsert', settledTurn, threadId);
      if (updatedThread) this.emit('thread.upsert', updatedThread, threadId);
      this.emit('git.changed', { threadId }, threadId);
      this.emitStatusBadge();
      if (settledTurn && this.onTurnSettled) await this.onTurnSettled(threadId, settledTurn).catch(() => {});

      if (!this.closed && !run.stoppedByOwner && finalStatus === 'completed' && this.store.getThread(threadId)) {
        const nextQueued = this.store.popNextQueuedMessage(threadId);
        if (nextQueued) {
          this.emit('queue.updated', this.store.listQueue(threadId, false), threadId);
          this.startTurnExecution(threadId, nextQueued.text, nextQueued.attachments);
          return;
        }
      }
      if (!this.closed && !fatalSessionError) this.scheduleIdleReap(threadId);
    }
  }

  async stopThread(threadId: string): Promise<void> {
    const run = this.activeRuns.get(threadId);
    if (run) {
      run.stoppedByOwner = true;
      run.controller.abort(new Error('Stopped by owner.'));
      await this.warm.get(threadId)?.handle.cancelTurn().catch(() => {});
      await run.promise.catch(() => {});
    }
    if (this.onThreadStopped) await this.onThreadStopped(threadId).catch(() => {});
  }

  // ---- Pending Requests (Approvals, Questions, Secrets) ----

  private emitPendingRequestUpdate(req: PendingRequestRecord): void {
    const thread = this.store.getThread(req.threadId);
    this.emit('request.upsert', req, req.threadId);
    if (thread) this.emit('thread.upsert', thread, thread.id);
    if (thread?.parentThreadId) {
      const parent = this.store.getThread(thread.parentThreadId);
      this.emit('request.upsert', { ...req, childThreadId: thread.id, childTitle: thread.title }, thread.parentThreadId);
      if (parent) this.emit('thread.upsert', parent, parent.id);
    }
    this.emitStatusBadge();
    if (thread) this.onPendingRequestChanged?.(thread.id, thread.needsYou);
  }

  /** Used by MCP tools (e.g. `request_secret` in Stage 07) to open a masked card and wait for owner input. */
  async waitForOwnerRequest(
    threadId: string,
    kind: PendingRequestRecord['kind'],
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<PendingRequestResponse> {
    const req = this.store.createPendingRequest(threadId, kind, payload);
    const ev = this.store.appendEvent(threadId, this.activeRuns.get(threadId)?.turnId ?? null, kind === 'secret' ? 'secret_request' : kind, {
      requestId: req.id, ...payload, status: 'pending',
    });
    this.emit('event.append', ev, threadId);
    this.emitPendingRequestUpdate(req);
    return new Promise<PendingRequestResponse>((resolveWait, rejectWait) => {
      const onAbort = () => {
        this.pendingWaiters.delete(req.id);
        const cancelled = this.store.resolvePendingRequest(req.id, 'cancelled', null);
        if (cancelled) this.emitPendingRequestUpdate(cancelled);
        rejectWait(new Error('Request cancelled.'));
      };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      this.pendingWaiters.set(req.id, response => { signal.removeEventListener('abort', onAbort); resolveWait(response); });
    });
  }

  async respondToRequest(threadId: string, requestId: string, response: PendingRequestResponse): Promise<PendingRequestRecord> {
    const req = this.store.getPendingRequest(requestId);
    if (!req) throw new EngineError(404, 'request_not_found', 'Pending request not found.');
    const ownerThread = this.store.getThread(req.threadId);
    if (req.threadId !== threadId && ownerThread?.parentThreadId !== threadId) {
      throw new EngineError(403, 'request_wrong_thread', 'Pending request does not belong to this thread.');
    }
    if (req.status !== 'pending') throw new EngineError(409, 'request_already_resolved', 'Pending request is already resolved.');

    // Never persist raw secret values in SQLite!
    const storedResponse: Record<string, unknown> = response.kind === 'secret'
      ? { kind: 'secret', cancelled: !!response.cancelled, provided: !response.cancelled }
      : (response as unknown as Record<string, unknown>);
    const resolved = this.store.resolvePendingRequest(requestId, 'resolved', storedResponse)!;
    this.emitPendingRequestUpdate(resolved);

    const waiter = this.pendingWaiters.get(requestId);
    if (waiter) {
      this.pendingWaiters.delete(requestId);
      waiter(response);
    } else {
      const warm = this.warm.get(req.threadId);
      if (warm) await warm.handle.resolveRequest(requestId, response);
    }
    return resolved;
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.titleRefinements.values()) controller.abort();
    this.titleRefinements.clear();
    for (const [id, run] of this.activeRuns) {
      run.stoppedByOwner = true;
      run.controller.abort(new Error('Shard shutting down.'));
      await this.warm.get(id)?.handle.cancelTurn().catch(() => {});
    }
    await Promise.allSettled([...this.activeRuns.values()].map(r => r.promise));
    await Promise.allSettled([...this.warm.keys()].map(id => this.reapWarmSession(id)));
    this.sse.close();
    this.store.close();
  }
}
