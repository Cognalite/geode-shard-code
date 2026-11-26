// Delegations (D6, D9): choose the harness and folder, claim the folder, snapshot, run the adapter,
// attribute the changes and keep a durable record per delegation in Shard state.
// The service knows nothing about how a running delegation reaches the chat; that is the
// tool's job hand-off (see `server/handoff.ts`), which binds each delegation to a Geode job.
import { createHash, randomBytes } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { samePath, type Json, type ShardJob, type ShardJobOutcome } from '@geode/shard-sdk/server';
import { attribute, snapshot, type DelegationChanges, type Snapshot } from './git/attribution';
import { repositoryRoot } from './git/service';
import { cleanupWorktrees, createWorktree, worktrees, worktreeSlug } from './git/worktrees';
import { FolderLocks, type RunningDelegation } from './delegations';
import { CodeError } from './errors';
import { ADAPTERS, startDelegation, type Delegation } from './harness/registry';
import { HARNESS_IDS, HARNESS_NAMES, type Detection, type HarnessAdapter, type HarnessId, type RateLimitReport, type RunError, type RunResult, type Usage } from './harness/types';
import { chooseHarness, runSettings, type CodeSettings } from './settings';
import type { KV } from './store';

export type DelegationStatus = 'running' | RunResult['status'] | 'interrupted';

export type DelegationRecord = {
  id: string;
  chatId: string;
  harness: HarnessId;
  title: string;
  /** The brief as sent, bounded for display. */
  task: string;
  /** Where the harness works: the chat folder or a worktree. */
  folder: string;
  /** Git work tree root of `folder`, when it is a repository. */
  root: string | null;
  /** Set when the delegation runs in a worktree other than the chat folder's. */
  worktree?: { path: string; branch: string | null; created: boolean };
  status: DelegationStatus;
  /** The Geode background job that carries this delegation (D3). */
  jobId?: string;
  /** What the run was started with; empty model/effort means the CLI's own default. */
  model?: string;
  effort?: string;
  permission?: string;
  startedAt: number;
  endedAt?: number;
  resumed?: string;
  sessionId?: string;
  progress?: string;
  /** Files the harness reported so far (running only). */
  filesSoFar?: number;
  result?: { text: string; truncated: boolean };
  error?: RunError;
  usage?: Usage;
  rateLimits?: RateLimitReport[];
  durationMs?: number;
  filesTouched?: string[];
  changes?: DelegationChanges & { more?: number };
};

export type StartRequest = {
  chatId: string;
  /** The chat's admitted working folder. */
  chatFolder: string;
  task: string;
  title: string;
  harness?: HarnessId;
  /** Overrides of the harness's configured model and effort for this delegation. */
  model?: string;
  effort?: string;
  /** A new worktree name, or the path of an existing worktree of the chat folder's repository. */
  worktree?: string;
  /** Start a fresh harness session instead of resuming this chat's previous one. */
  newSession?: boolean;
};

export type Observer = {
  /**
   * Called once the request is valid and the folder claimed, before the harness starts; returns
   * the id of the job that carries the delegation. A throw refuses the delegation (nothing runs).
   */
  attach?(record: DelegationRecord): Promise<string | undefined>;
  /** Check that the attached job is still running immediately before spawning the harness. */
  beforeRun?(): Promise<void>;
  progress?(record: DelegationRecord): void;
  settled?(record: DelegationRecord): void | Promise<void>;
};

/** The parts of `context.jobs` the service reads to reconcile its ledger on start. */
export type JobsReader = {
  get(id: string, signal?: AbortSignal): Promise<ShardJob | null>;
  list(chatId?: string, signal?: AbortSignal): Promise<ShardJob[]>;
  complete(id: string, outcome: ShardJobOutcome, signal?: AbortSignal): Promise<unknown>;
};

/** How a stop ends the record: a stop by the owner, chat or model (`cancelled`), or withdrawal (`interrupted`). */
export type StopReason = 'cancelled' | 'interrupted';

export type Started = { record: DelegationRecord; settled: Promise<DelegationRecord> };

export const MAX_TASK_CHARS = 60_000;
export const MAX_TITLE_CHARS = 120;
const STORED_TASK_CHARS = 2_000;
const STORED_RESULT_CHARS = 16_000;
const STORED_FILES = 300;
const KEEP_RECORDS = 200;
const PROGRESS_WRITE_MS = 1_500;

const RECORD = 'delegation:';
const SESSION = 'session:';
const USAGE = 'usage:';

const now = () => Date.now();
const newId = () => `d${now().toString(36)}${randomBytes(3).toString('hex')}`;
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const json = (value: unknown) => value as Json;

export class DelegationService {
  readonly locks = new FolderLocks();
  private readonly live = new Map<string, { delegation: Delegation; record: DelegationRecord; reason?: StopReason }>();
  private readonly pending = new Map<string, { record: DelegationRecord; reason?: StopReason }>();
  private readonly writes = new Map<string, Promise<void>>();
  private readonly unsaved = new Map<string, DelegationRecord>();

  constructor(private readonly kv: KV, private readonly options: {
    adapters?: Record<HarnessId, HarnessAdapter>;
    /** UI signal; failures are ignored. */
    emit?(name: string, data: Json): void;
    /** Base environment for harness children (tests). */
    env?: Record<string, string | undefined>;
    log?(message: string, data?: Json): void;
  } = {}) {}

  /**
   * Reconcile the ledger with Geode's job records after this server (re)starts. A record left
   * `running` by an earlier process has no live harness here: its job tells what happened
   * (Geode marks jobs of a stopped server `interrupted`, a Stop marks them `cancelled`, and a
   * completed job means only the record write was lost). Nothing is ever replayed. A job still
   * `running` without a live delegation is settled as failed so its chat is not left waiting.
   */
  async recover(jobs?: JobsReader, signal?: AbortSignal): Promise<number> {
    let count = 0;
    const known = new Set<string>();
    const listed = jobs ? await jobs.list(undefined, signal) : [];
    const byId = new Map(listed.map(job => [job.id, job]));
    for (const { value } of await this.kv.list(RECORD, signal)) {
      const record = value as DelegationRecord;
      if (record?.jobId) known.add(record.jobId);
      if (record?.status !== 'running' || this.live.has(record.id)) continue;
      const job = record.jobId && jobs ? byId.get(record.jobId) ?? await jobs.get(record.jobId, signal) : null;
      const recovered = reconciled(record, job);
      if (recovered.sessionId) {
        const key = this.sessionKey(recovered.chatId, recovered.harness, recovered.folder);
        const previous = await this.kv.get(key, signal) as { at?: number } | null;
        // A stale running record must not replace a session from a later delegation.
        if (!previous?.at || previous.at <= recovered.startedAt) {
          await this.kv.set(key, { sessionId: recovered.sessionId, at: recovered.startedAt }, signal);
        }
      }
      await this.save(recovered, signal);
      if (job?.status === 'running') await jobs!.complete(job.id, { text: LOST_TEXT, error: true }, signal);
      count++;
    }
    if (jobs) {
      for (const job of listed) {
        if (job.status !== 'running' || known.has(job.id) || [...this.live.values()].some(live => live.record.jobId === job.id)) continue;
        await jobs.complete(job.id, { text: LOST_TEXT, error: true }, signal);
        count++;
      }
    }
    return count;
  }

  async get(id: string, signal?: AbortSignal): Promise<DelegationRecord | null> {
    if (!/^d[a-z0-9]{6,32}$/.test(id)) return null;
    const live = this.live.get(id);
    if (live) return structuredClone(live.record);
    if (this.unsaved.has(id)) return structuredClone(this.unsaved.get(id)!);
    return (await this.kv.get(`${RECORD}${id}`, signal) as DelegationRecord | null) ?? null;
  }

  /** Newest first. */
  async list(filter: { chatId?: string; root?: string } = {}, signal?: AbortSignal): Promise<DelegationRecord[]> {
    const stored = (await this.kv.list(RECORD, signal)).map(entry => entry.value as DelegationRecord).filter(Boolean);
    const merged = stored.map(record => this.live.get(record.id)?.record ?? this.unsaved.get(record.id) ?? record);
    return merged.filter(record => (!filter.chatId || record.chatId === filter.chatId) && (!filter.root || (record.root !== null && samePath(record.root, filter.root)))).reverse().map(record => structuredClone(record));
  }

  running(): RunningDelegation[] { return this.locks.running(); }

  cleanup(folder: string, branchPrefix: string, signal?: AbortSignal) {
    return cleanupWorktrees(folder, { branchPrefix }, { signal, reserve: path => this.locks.reserveCleanup(path) });
  }

  /** Settled delegations attributed in `root`, oldest first, for the diff widget. */
  async ledger(root: string, signal?: AbortSignal): Promise<DelegationChanges[]> {
    return (await this.list({ root }, signal)).reverse().flatMap(record => record.changes ? [record.changes] : []);
  }

  /** Stop one live delegation (its whole process tree). */
  stop(id: string, reason: StopReason = 'cancelled'): boolean {
    const pending = this.pending.get(id);
    if (pending) { pending.reason ??= reason; return true; }
    const live = this.live.get(id);
    if (!live) return false;
    live.reason ??= reason;
    live.delegation.stop();
    return true;
  }

  /** The live delegation carried by `jobId`, if any. */
  byJob(jobId: string): string | undefined {
    for (const [id, live] of this.live) if (live.record.jobId === jobId) return id;
    for (const [id, pending] of this.pending) if (pending.record.jobId === jobId) return id;
  }

  /**
   * Stop a delegation and wait until its harness has exited, or until `signal` aborts (the jobs
   * cancel deadline). Resolves false when nothing was running.
   */
  async stopAndWait(id: string, reason: StopReason, signal?: AbortSignal): Promise<boolean> {
    if (this.pending.has(id)) return this.stop(id, reason);
    const live = this.live.get(id);
    if (!live || !this.stop(id, reason)) return false;
    await new Promise<void>(resolve => {
      const done = () => { signal?.removeEventListener('abort', done); resolve(); };
      signal?.addEventListener('abort', done, { once: true });
      if (signal?.aborted) done();
      void live.delegation.result.then(done, done);
    });
    return true;
  }

  /** Stop everything and wait for the records to settle as interrupted (server shutdown or withdrawal). */
  async stopAll(): Promise<void> {
    for (const id of this.pending.keys()) this.stop(id, 'interrupted');
    const pending = [...this.live.keys()].map(id => { this.stop(id, 'interrupted'); return this.live.get(id)?.delegation.result; });
    await Promise.allSettled(pending);
    await Promise.allSettled([...this.settling]);
  }

  private readonly settling = new Set<Promise<unknown>>();

  /**
   * Validate, claim the folder and start the harness. Throws CodeError before anything runs when
   * the request cannot start; the returned `settled` promise never rejects.
   */
  async start(request: StartRequest, settings: CodeSettings, detections: Partial<Record<HarnessId, Detection>>, observer: Observer = {}, signal?: AbortSignal): Promise<Started> {
    const task = request.task.trim(), title = request.title.trim().replace(/\s+/g, ' ');
    if (!task) throw new CodeError('invalid_task', 'Give the harness a task.');
    if (task.length > MAX_TASK_CHARS) throw new CodeError('invalid_task', `Keep the task under ${MAX_TASK_CHARS} characters; point the harness at files instead of pasting them.`);
    if (!title || title.length > MAX_TITLE_CHARS) throw new CodeError('invalid_title', `Give the delegation a short title (at most ${MAX_TITLE_CHARS} characters).`);
    let choice;
    try { choice = chooseHarness(settings, detections, request.harness); }
    catch (error) { throw new CodeError('harness_unavailable', `${error instanceof Error ? error.message : String(error)} Choose another harness or do the work yourself.`, 409); }
    if (!choice.harness) throw new CodeError('no_harness', `${choice.detail} Do the work yourself in this chat.`, 409);
    const harness = choice.harness;
    // Explicit arguments win over the harness's configured values; empty leaves the CLI default.
    const run = { ...runSettings(settings, harness), ...(request.model ? { model: request.model } : {}), ...(request.effort ? { effort: request.effort } : {}) };
    const invalid = (this.options.adapters ?? ADAPTERS)[harness].validate?.({ prompt: task, cwd: request.chatFolder, ...run });
    if (invalid) throw new CodeError('invalid_arguments', invalid.message);
    const id = newId();
    const place = await this.folder(request, settings, id, title, signal);
    const running: RunningDelegation = { id, harness, title, folder: place.folder, startedAt: now() };
    const release = await this.locks.acquire(running).catch(async error => { await place.undo(); throw error; });
    let before: Snapshot | undefined, resume: string | undefined, record!: DelegationRecord;
    try {
      const root = await repositoryRoot(place.folder, { signal });
      if (root) before = await snapshot(place.folder, { signal });
      const session = request.newSession ? null : await this.kv.get(this.sessionKey(request.chatId, harness, place.folder), signal) as { sessionId?: string } | null;
      resume = session?.sessionId;
      record = {
        id, chatId: request.chatId, harness, title, task: task.slice(0, STORED_TASK_CHARS), folder: place.folder, root,
        ...(place.worktree ? { worktree: place.worktree } : {}),
        status: 'running', ...(run.model ? { model: run.model } : {}), ...(run.effort ? { effort: run.effort } : {}),
        ...(run.permission ? { permission: run.permission } : {}),
        startedAt: running.startedAt, ...(resume ? { resumed: resume } : {}),
        progress: `${HARNESS_NAMES[harness]} is starting…`, filesSoFar: 0,
      };
      this.pending.set(id, { record });
      const jobId = await observer.attach?.(structuredClone(record));
      if (jobId) record.jobId = jobId;
      await this.save(record, signal);
      signal?.throwIfAborted();
      await observer.beforeRun?.();
      if (this.pending.get(id)?.reason) throw new CodeError('cancelled', 'The delegation stopped before the harness started.', 409);
    } catch (error) {
      if (record) {
        const failed: DelegationRecord = { ...record, status: this.pending.get(id)?.reason ?? (signal?.aborted || (error as { code?: string })?.code === 'cancelled' ? 'cancelled' : 'failed'), endedAt: now(), error: { code: 'start_failed', message: error instanceof Error ? error.message : String(error) } };
        await this.save(failed).catch(failure => this.log('Could not persist the refused start.', id, failure));
      }
      this.pending.delete(id);
      release();
      await place.undo();
      throw error;
    }
    let lastWrite = 0, lastSignal = 0, writeTimer: ReturnType<typeof setTimeout> | undefined;
    const persistProgress = () => {
      writeTimer = undefined;
      lastWrite = now();
      if (this.live.has(id)) void this.save(record).catch(error => this.log('Could not persist delegation progress.', id, error));
    };
    const files = new Set<string>();
    const delegation = startDelegation(harness, {
      prompt: task, cwd: place.folder, ...(resume ? { resume } : {}), ...run,
      maxResultChars: STORED_RESULT_CHARS, ...(this.options.env ? { env: this.options.env } : {}),
      onEvent: event => {
        if (event.type === 'session') record.sessionId = event.sessionId;
        else if (event.type === 'progress') record.progress = event.text;
        else if (event.type === 'usage') record.usage = event.usage;
        else if (event.type === 'file') { files.add(event.path); record.filesSoFar = files.size; }
        else if (event.type === 'rate-limit') void this.recordUsage(event.report).catch(() => {});
        if (event.type !== 'progress' && event.type !== 'session' && event.type !== 'file') return;
        // Widgets refetch on this signal; one per second is plenty.
        if (now() - lastSignal >= 1_000) { lastSignal = now(); this.emit({ id, chatId: request.chatId, status: 'running' }); }
        try { observer.progress?.(structuredClone(record)); } catch { /* observers never break a run */ }
        if (writeTimer) return;
        writeTimer = setTimeout(persistProgress, Math.max(0, PROGRESS_WRITE_MS - (now() - lastWrite)));
      },
    }, this.options.adapters ?? ADAPTERS);
    this.live.set(id, { delegation, record });
    this.pending.delete(id);
    this.emit({ id, chatId: request.chatId, status: 'running' });
    const settled = delegation.result.then(async result => {
      if (writeTimer) clearTimeout(writeTimer);
      let final = await this.finish(record, result, before, settings, request, this.live.get(id)?.reason).catch((error): DelegationRecord => ({
        ...record, status: 'failed', endedAt: now(), error: { code: 'record_failed', message: `The delegation finished but its record could not be completed: ${error instanceof Error ? error.message : String(error)}` },
      }));
      final = boundedRecord(final);
      const applyStop = () => {
        const reason = this.live.get(id)?.reason;
        if (!reason || final.status === reason) return false;
        final.status = reason;
        final.error = { code: reason, message: reason === 'interrupted' ? 'Code Mode stopped while this delegation was settling.' : 'The delegation was stopped.' };
        return true;
      };
      applyStop();
      try { await this.save(final); }
      catch (error) {
        this.log('Could not persist the detailed delegation result; saving a compact terminal record.', id, error);
        final = compactRecord(final, `Detailed result persistence failed: ${error instanceof Error ? error.message : String(error)}`);
        try { await this.save(final); }
        catch (fallbackError) {
          this.log('Could not persist the compact terminal delegation record.', id, fallbackError);
          this.unsaved.set(id, final);
          if (this.unsaved.size > KEEP_RECORDS) this.unsaved.delete(this.unsaved.keys().next().value!);
        }
      }
      try { await observer.settled?.(structuredClone(final)); }
      catch (error) { this.log('Could not deliver the delegation outcome.', id, error); }
      // Core may cancel while the CLI has exited but its record/job completion is still in flight.
      if (applyStop()) {
        try { await this.save(final); }
        catch (error) { this.log('Could not persist the final stop state.', id, error); this.unsaved.set(id, final); }
      }
      this.live.delete(id);
      release();
      this.emit({ id, chatId: request.chatId, status: final.status });
      return structuredClone(final);
    });
    this.settling.add(settled);
    void settled.finally(() => this.settling.delete(settled));
    return { record: structuredClone(record), settled };
  }

  private async finish(record: DelegationRecord, result: RunResult, before: Snapshot | undefined, settings: CodeSettings, request: StartRequest, reason?: StopReason): Promise<DelegationRecord> {
    // A stop before the harness started work comes back as `refused` with code `cancelled`; it is a stop all the same.
    const stopped = result.status === 'cancelled' || result.error?.code === 'cancelled';
    const withdrawn = stopped && reason === 'interrupted';
    const final: DelegationRecord = {
      ...record, status: withdrawn ? 'interrupted' : stopped ? 'cancelled' : result.status, endedAt: now(), durationMs: result.durationMs,
      ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      result: { text: result.text, truncated: result.truncated },
      ...(withdrawn ? { error: { code: 'interrupted', message: 'Code Mode stopped (Geode restarted or the Shard was turned off) while this delegation was running.' } } : result.error ? { error: result.error } : {}),
      usage: result.usage,
      ...(result.rateLimits.length ? { rateLimits: result.rateLimits.slice(-8) } : {}),
      filesTouched: result.filesTouched.slice(0, STORED_FILES),
    };
    delete final.progress;
    delete final.filesSoFar;
    if (result.sessionId) await this.kv.set(this.sessionKey(request.chatId, record.harness, record.folder), { sessionId: result.sessionId, at: now() });
    for (const report of result.rateLimits) await this.recordUsage(report).catch(() => {});
    if (before) {
      const after = await snapshot(record.folder).catch(() => undefined);
      if (after) {
        const changes = await attribute({ id: record.id, harness: record.harness, cwd: record.folder, before, after, reported: result.filesTouched });
        const more = Math.max(0, changes.files.length - STORED_FILES);
        final.changes = { ...changes, files: changes.files.slice(0, STORED_FILES), unchanged: changes.unchanged.slice(0, 50), ...(more ? { more } : {}) };
      }
    }
    if (settings.worktrees.autoCleanup && record.root) {
      await this.cleanup(request.chatFolder, settings.worktrees.branchPrefix).catch(() => {});
    }
    return final;
  }

  /** The folder a delegation works in, creating a worktree when asked or configured. */
  private async folder(request: StartRequest, settings: CodeSettings, id: string, title: string, signal?: AbortSignal): Promise<{ folder: string; worktree?: DelegationRecord['worktree']; undo(): Promise<void> }> {
    const chatFolder = await realpath(request.chatFolder).catch(() => { throw new CodeError('folder_missing', `The chat folder ${request.chatFolder} does not exist.`, 409); });
    const chatRoot = await repositoryRoot(chatFolder, { signal });
    const wanted = request.worktree?.trim();
    const none = { folder: chatFolder, undo: async () => {} };
    if (wanted === 'none' || (!wanted && !(settings.worktrees.byDefault && chatRoot))) return none;
    if (!chatRoot) throw new CodeError('not_a_repository', 'Worktrees need a git repository; this chat folder is not one. Leave out `worktree` to work in the folder.', 409);
    if (wanted && /^[/\\]|^[A-Za-z]:[/\\]/.test(wanted)) {
      const target = await realpath(wanted).catch(() => wanted);
      const tree = (await worktrees(chatRoot, { signal })).find(item => samePath(item.path, target));
      if (!tree) throw new CodeError('unknown_worktree', `${wanted} is not a worktree of ${chatRoot}. List worktrees with git_status, or pass a name to create one.`, 404);
      return { folder: tree.path, ...(!samePath(tree.path, chatRoot) ? { worktree: { path: tree.path, branch: tree.branch, created: false } } : {}), undo: async () => {} };
    }
    const name = wanted || `${worktreeSlug(title).slice(0, 32) || 'delegation'}-${id.slice(-4)}`;
    const tree = await createWorktree(chatRoot, { name, branchPrefix: settings.worktrees.branchPrefix, location: settings.worktrees.location }, { signal });
    return { folder: tree.path, worktree: { path: tree.path, branch: tree.branch, created: true }, undo: async () => {} };
  }

  private sessionKey(chatId: string, harness: HarnessId, folder: string) { return `${SESSION}${chatId}:${harness}:${digest(process.platform === 'win32' ? folder.toLowerCase() : folder)}`; }

  async usage(signal?: AbortSignal): Promise<Partial<Record<HarnessId, { at: number; reports: RateLimitReport[] }>>> {
    const out: Partial<Record<HarnessId, { at: number; reports: RateLimitReport[] }>> = {};
    for (const { key, value } of await this.kv.list(USAGE, signal)) {
      const harness = key.slice(USAGE.length) as HarnessId;
      if (HARNESS_IDS.includes(harness) && value) out[harness] = value as { at: number; reports: RateLimitReport[] };
    }
    return out;
  }

  private async recordUsage(report: RateLimitReport) {
    const key = `${USAGE}${report.harness}`;
    const current = (await this.kv.get(key) as { reports?: RateLimitReport[] } | null)?.reports ?? [];
    const reports = [...current.filter(item => item.window !== report.window), report].slice(-8);
    await this.kv.set(key, json({ at: now(), reports }));
  }

  private async save(record: DelegationRecord, signal?: AbortSignal) {
    // Snapshot before queueing so a late progress write cannot overwrite terminal state.
    const value = boundedRecord(record);
    const pending = (this.writes.get(record.id) ?? Promise.resolve()).catch(() => {}).then(() => this.kv.set(`${RECORD}${record.id}`, json(value), signal));
    this.writes.set(record.id, pending);
    try { await pending; }
    finally { if (this.writes.get(record.id) === pending) this.writes.delete(record.id); }
    if (record.status === 'running') return;
    try {
      const all = await this.kv.list(RECORD, signal);
      for (const { key } of all.slice(0, Math.max(0, all.length - KEEP_RECORDS))) if (!this.live.has(key.slice(RECORD.length))) await this.kv.delete(key, signal);
    } catch (error) { this.log('Could not prune old delegation records.', record.id, error); }
  }

  private log(message: string, id: string, error: unknown) {
    const data = { delegationId: id, error: error instanceof Error ? error.message : String(error) };
    if (this.options.log) this.options.log(message, data);
    else console.warn(message, data);
  }

  private emit(data: { id: string; chatId: string; status: DelegationStatus }) {
    try { this.options.emit?.('delegations', data); } catch { /* UI signals are best effort */ }
  }
}

const LOST_TEXT = 'Code Mode restarted while this delegation was running; its outcome is unknown and it was not restarted.';

/** State values are limited by serialized UTF-8 bytes, not characters or file counts. */
export function boundedRecord(record: DelegationRecord): DelegationRecord {
  const value = structuredClone(record);
  const oversized = () => Buffer.byteLength(JSON.stringify(value), 'utf8') > 64 * 1024;
  while (oversized() && value.changes?.files.length) {
    value.changes.files.pop();
    value.changes.more = (value.changes.more ?? 0) + 1;
  }
  while (oversized() && value.filesTouched?.length) value.filesTouched.pop();
  while (oversized() && value.changes?.unchanged.length) value.changes.unchanged.pop();
  while (oversized() && value.result && value.result.text.length > 256) {
    value.result.text = value.result.text.slice(0, Math.floor(value.result.text.length / 2));
    value.result.truncated = true;
  }
  return oversized() ? compactRecord(value, 'The detailed result exceeded the state storage limit.') : value;
}

function compactRecord(record: DelegationRecord, warning: string): DelegationRecord {
  return {
    id: record.id, chatId: record.chatId, harness: record.harness, title: record.title.slice(0, MAX_TITLE_CHARS),
    task: '', folder: record.folder.slice(0, 4096), root: record.root?.slice(0, 4096) ?? null,
    status: record.status, startedAt: record.startedAt, endedAt: record.endedAt,
    ...(record.jobId ? { jobId: record.jobId } : {}), ...(record.sessionId ? { sessionId: record.sessionId.slice(0, 1024) } : {}),
    result: { text: record.result?.text.slice(0, 1000) ?? '', truncated: true },
    error: { code: record.error?.code ?? 'record_incomplete', message: `${record.error?.message.slice(0, 1000) ?? ''} ${warning.slice(0, 1000)}`.trim(), ...(record.error?.resetsAt ? { resetsAt: record.error.resetsAt } : {}) },
    usage: record.usage, durationMs: record.durationMs,
  };
}
const STATUSES: readonly DelegationStatus[] = ['completed', 'failed', 'cancelled', 'refused', 'stopped', 'interrupted'];

/** A record left `running` by an earlier process, settled from its job (or as interrupted without one). */
export function reconciled(record: DelegationRecord, job: ShardJob | null): DelegationRecord {
  const base: DelegationRecord = { ...record, endedAt: job?.settledAt ?? now() };
  delete base.progress;
  delete base.filesSoFar;
  const data = (job?.result?.data ?? null) as { status?: string; usage?: JobUsage; durationMs?: number; sessionId?: string } | null;
  if (job && (job.status === 'completed' || job.status === 'failed') && data && STATUSES.includes(data.status as DelegationStatus)) {
    // The job settled with this delegation's outcome; only the record write was lost.
    return {
      ...base, status: data.status as DelegationStatus, result: { text: job.result!.text, truncated: !!job.result!.truncated },
      ...(data.sessionId ? { sessionId: data.sessionId } : {}), ...(typeof data.durationMs === 'number' ? { durationMs: data.durationMs } : {}),
      ...(data.usage ? { usage: fromJobUsage(data.usage) } : {}),
    };
  }
  if (job?.status === 'cancelled') return { ...base, status: 'cancelled', error: { code: 'cancelled', message: job.reason ?? 'Stopped.' } };
  return { ...base, status: 'interrupted', error: { code: 'interrupted', message: job?.status === 'interrupted' && job.reason ? job.reason : 'Geode or Code Mode stopped while this delegation was running; its outcome is unknown and it was not restarted.' } };
}

/** Token usage as job data carries it (the benchmark and the job card read this shape). */
export type JobUsage = { input: number; output: number; cached?: number; cacheWrite?: number; reasoning?: number; costUsd?: number; turns?: number };

export function toJobUsage(usage: Usage | undefined): JobUsage {
  const value = usage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  return {
    input: value.inputTokens, output: value.outputTokens,
    ...(value.cacheReadTokens ? { cached: value.cacheReadTokens } : {}), ...(value.cacheWriteTokens ? { cacheWrite: value.cacheWriteTokens } : {}),
    ...(value.reasoningTokens ? { reasoning: value.reasoningTokens } : {}),
    ...(value.costUsd !== undefined ? { costUsd: value.costUsd } : {}), ...(value.turns !== undefined ? { turns: value.turns } : {}),
  };
}

function fromJobUsage(usage: JobUsage): Usage {
  return {
    inputTokens: usage.input ?? 0, outputTokens: usage.output ?? 0, cacheReadTokens: usage.cached ?? 0, cacheWriteTokens: usage.cacheWrite ?? 0,
    reasoningTokens: usage.reasoning ?? 0, ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}), ...(usage.turns !== undefined ? { turns: usage.turns } : {}),
  };
}

const STATUS_WORDS: Record<DelegationStatus, string> = {
  running: 'running', completed: 'completed', failed: 'failed', cancelled: 'stopped', refused: 'refused before it started work',
  stopped: 'stopped by a billing guard', interrupted: 'interrupted',
};

const tokens = (count: number) => count >= 10_000 ? `${Math.round(count / 1000)}k` : count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);

/** One line of usage for notes and cards: tokens and the harness's own API-equivalent estimate. */
export function usageLine(usage: Usage | undefined): string {
  if (!usage) return '';
  const parts = [`${tokens(usage.inputTokens)} input`, `${tokens(usage.outputTokens)} output`];
  if (usage.cacheReadTokens) parts.push(`${tokens(usage.cacheReadTokens)} cached`);
  if (usage.cacheWriteTokens) parts.push(`${tokens(usage.cacheWriteTokens)} cache writes`);
  return `${parts.join(', ')} tokens${usage.costUsd !== undefined ? ` (about $${usage.costUsd.toFixed(2)} API-equivalent, not a charge)` : ''}`;
}

/** When a plan window resets, for refusals and stops at a plan limit. */
export const resetsAtText = (resetsAt: number) => new Date(resetsAt * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** The bounded, model-facing account of one delegation (the job's completion text). */
export function describeDelegation(record: DelegationRecord, maxChars = 8_000): string {
  const name = HARNESS_NAMES[record.harness];
  const how = [record.model, record.effort && `${record.effort} effort`].filter(Boolean).join(', ');
  const lines = [`Delegation ${record.id} — "${record.title}" (${name}${how ? `, ${how}` : ''}) in ${record.folder}${record.worktree ? ` (worktree, branch ${record.worktree.branch ?? 'detached'})` : ''}: ${STATUS_WORDS[record.status]}.`];
  if (record.status === 'running') {
    lines.push(`Running for ${Math.round((now() - record.startedAt) / 1000)} s${record.filesSoFar ? `, ${record.filesSoFar} file${record.filesSoFar === 1 ? '' : 's'} written so far` : ''}. Latest: ${record.progress ?? 'starting'}`);
    return lines.join('\n').slice(0, maxChars);
  }
  if (record.error) lines.push(`Error (${record.error.code}): ${record.error.message}${record.error.resetsAt ? ` The plan window resets at ${resetsAtText(record.error.resetsAt)}.` : ''}`);
  if (record.changes) {
    const files = record.changes.files;
    const count = files.length + (record.changes.more ?? 0);
    lines.push(count ? `Changed files (${count}): ${files.map(file => `${file.path}${file.source === 'git' ? ' (not reported by the harness)' : ''}`).join(', ')}${record.changes.more ? `${files.length ? ', ' : ''}… (${record.changes.more} omitted)` : ''}` : 'No net file changes.');
    if (record.changes.unchanged.length) lines.push(`Reported but unchanged in the end: ${record.changes.unchanged.slice(0, 20).join(', ')}`);
    if (record.changes.head.after && record.changes.head.after !== record.changes.head.before) lines.push(`HEAD changed during the delegation: now ${record.changes.head.after.slice(0, 12)}.`);
  } else if (record.filesTouched?.length) lines.push(`Files the harness reported: ${record.filesTouched.join(', ')}`);
  // Long file lists stay readable and leave room for the reply.
  for (let index = 1; index < lines.length; index++) if (lines[index]!.length > 2_500) lines[index] = `${lines[index]!.slice(0, 2_500)}…`;
  const usage = usageLine(record.usage);
  if (usage) lines.push(`Usage: ${usage}${record.durationMs ? `, ${Math.round(record.durationMs / 1000)} s` : ''}.`);
  if (record.sessionId) lines.push(`A follow-up delegation to ${name} from this chat and folder continues session ${record.sessionId}.`);
  // Harness-first: relay the harness's own report; checking it again is the exception, not the default.
  const reviewLine = record.status === 'completed' || record.changes?.files.length
    ? `Relay this to the owner in at most three sentences, naming ${name} as the author of confirmed harness writes only. It counts as checked: do not re-run tests or read the changes unless this report shows a failure, skipped verification the owner asked for, or changes outside the request.`
    : '';
  const reply = record.result?.text.trim();
  if (reply) {
    // The reply gets the room left; everything else stays whole.
    const room = Math.max(400, maxChars - lines.join('\n').length - reviewLine.length - 80);
    lines.push(`${name} reply${record.result!.truncated || reply.length > room ? ' (truncated)' : ''}:`, reply.length > room ? `${reply.slice(0, room)}…` : reply);
  }
  if (reviewLine) lines.push(reviewLine);
  const text = lines.join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}
