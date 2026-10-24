// Delegations (D6, D9): choose the harness and folder, claim the folder, snapshot, run the adapter,
// attribute the changes and keep a durable record per delegation in Shard state.
// The service knows nothing about how a running delegation reaches the chat; that is the
// tool's job hand-off (see `server/handoff.ts`).
import { createHash, randomBytes } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import type { Json } from '@geode/shard-sdk/server';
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
  startedAt: number;
  endedAt?: number;
  resumed?: string;
  sessionId?: string;
  progress?: string;
  result?: { text: string; truncated: boolean };
  error?: RunError;
  usage?: Usage;
  durationMs?: number;
  billing?: string;
  filesTouched?: string[];
  changes?: DelegationChanges & { more?: number };
  /** The model has read the settled result. */
  seen?: boolean;
};

export type StartRequest = {
  chatId: string;
  /** The chat's admitted working folder. */
  chatFolder: string;
  task: string;
  title: string;
  harness?: HarnessId;
  /** A new worktree name, or the path of an existing worktree of the chat folder's repository. */
  worktree?: string;
  /** Start a fresh harness session instead of resuming this chat's previous one. */
  newSession?: boolean;
};

export type Observer = {
  progress?(record: DelegationRecord): void;
  settled?(record: DelegationRecord): void;
};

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
  private readonly live = new Map<string, { delegation: Delegation; record: DelegationRecord }>();

  constructor(private readonly kv: KV, private readonly options: {
    adapters?: Record<HarnessId, HarnessAdapter>;
    /** UI signal; failures are ignored. */
    emit?(name: string, data: Json): void;
    /** Base environment for harness children (tests). */
    env?: Record<string, string | undefined>;
  } = {}) {}

  /** Records left `running` by an earlier server process have an unknown outcome: mark them interrupted, never replay. */
  async recover(signal?: AbortSignal): Promise<number> {
    let count = 0;
    for (const { value } of await this.kv.list(RECORD, signal)) {
      const record = value as DelegationRecord;
      if (record?.status !== 'running' || this.live.has(record.id)) continue;
      await this.save({ ...record, status: 'interrupted', endedAt: now(), error: { code: 'interrupted', message: 'Geode stopped while this delegation was running; its outcome is unknown and it was not restarted.' } }, signal);
      count++;
    }
    return count;
  }

  async get(id: string, signal?: AbortSignal): Promise<DelegationRecord | null> {
    if (!/^d[a-z0-9]{6,32}$/.test(id)) return null;
    const live = this.live.get(id);
    if (live) return structuredClone(live.record);
    return (await this.kv.get(`${RECORD}${id}`, signal) as DelegationRecord | null) ?? null;
  }

  /** Newest first. */
  async list(filter: { chatId?: string; root?: string } = {}, signal?: AbortSignal): Promise<DelegationRecord[]> {
    const stored = (await this.kv.list(RECORD, signal)).map(entry => entry.value as DelegationRecord).filter(Boolean);
    const merged = stored.map(record => this.live.get(record.id)?.record ?? record);
    return merged.filter(record => (!filter.chatId || record.chatId === filter.chatId) && (!filter.root || record.root === filter.root)).reverse().map(record => structuredClone(record));
  }

  running(): RunningDelegation[] { return this.locks.running(); }

  /** Settled delegations attributed in `root`, oldest first, for the diff widget. */
  async ledger(root: string, signal?: AbortSignal): Promise<DelegationChanges[]> {
    return (await this.list({ root }, signal)).reverse().flatMap(record => record.changes ? [record.changes] : []);
  }

  async markSeen(ids: string[], signal?: AbortSignal) {
    for (const id of ids) {
      const record = await this.get(id, signal);
      if (record && record.status !== 'running' && !record.seen) await this.save({ ...record, seen: true }, signal);
    }
  }

  stop(id: string): boolean {
    const live = this.live.get(id);
    if (!live) return false;
    live.delegation.stop();
    return true;
  }

  stopChat(chatId: string): string[] {
    const stopped: string[] = [];
    for (const [id, live] of this.live) if (live.record.chatId === chatId) { live.delegation.stop(); stopped.push(id); }
    return stopped;
  }

  private withdrawing = false;

  /** Stop everything and wait for the records to settle as interrupted (server shutdown or withdrawal). */
  async stopAll(): Promise<void> {
    this.withdrawing = true;
    const pending = [...this.live.values()].map(live => { live.delegation.stop(); return live.delegation.result; });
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
    const id = newId();
    const place = await this.folder(request, settings, id, title, signal);
    const running: RunningDelegation = { id, harness, title, folder: place.folder, startedAt: now() };
    const release = await this.locks.acquire(running).catch(async error => { await place.undo(); throw error; });
    let before: Snapshot | undefined, resume: string | undefined, record: DelegationRecord;
    try {
      const root = await repositoryRoot(place.folder, { signal });
      if (root) before = await snapshot(place.folder, { signal });
      const session = request.newSession ? null : await this.kv.get(this.sessionKey(request.chatId, harness, place.folder), signal) as { sessionId?: string } | null;
      resume = session?.sessionId;
      record = {
        id, chatId: request.chatId, harness, title, task: task.slice(0, STORED_TASK_CHARS), folder: place.folder, root,
        ...(place.worktree ? { worktree: place.worktree } : {}),
        status: 'running', startedAt: running.startedAt, ...(resume ? { resumed: resume } : {}),
        progress: `${HARNESS_NAMES[harness]} is starting…`,
      };
      await this.save(record, signal);
    } catch (error) {
      release();
      await place.undo();
      throw error;
    }
    let lastWrite = 0, lastSignal = 0, writeTimer: ReturnType<typeof setTimeout> | undefined;
    const persistProgress = () => {
      writeTimer = undefined;
      lastWrite = now();
      if (this.live.has(id)) void this.save(record).catch(() => {});
    };
    const delegation = startDelegation(harness, {
      prompt: task, cwd: place.folder, ...(resume ? { resume } : {}), ...runSettings(settings, harness),
      maxResultChars: STORED_RESULT_CHARS, ...(this.options.env ? { env: this.options.env } : {}),
      onEvent: event => {
        if (event.type === 'session') record.sessionId = event.sessionId;
        else if (event.type === 'progress') record.progress = event.text;
        else if (event.type === 'usage') record.usage = event.usage;
        else if (event.type === 'rate-limit') void this.recordUsage(event.report).catch(() => {});
        if (event.type !== 'progress' && event.type !== 'session') return;
        // Widgets refetch on this signal; one per second is plenty.
        if (now() - lastSignal >= 1_000) { lastSignal = now(); this.emit({ id, chatId: request.chatId, status: 'running' }); }
        try { observer.progress?.(structuredClone(record)); } catch { /* observers never break a run */ }
        if (writeTimer) return;
        writeTimer = setTimeout(persistProgress, Math.max(0, PROGRESS_WRITE_MS - (now() - lastWrite)));
      },
    }, this.options.adapters ?? ADAPTERS);
    this.live.set(id, { delegation, record });
    this.emit({ id, chatId: request.chatId, status: 'running' });
    const settled = delegation.result.then(async result => {
      if (writeTimer) clearTimeout(writeTimer);
      const final = await this.finish(record, result, before, settings, request).catch((error): DelegationRecord => ({
        ...record, status: 'failed', endedAt: now(), error: { code: 'record_failed', message: `The delegation finished but its record could not be completed: ${error instanceof Error ? error.message : String(error)}` },
      }));
      this.live.delete(id);
      release();
      await this.save(final).catch(() => {});
      this.emit({ id, chatId: request.chatId, status: final.status });
      try { observer.settled?.(structuredClone(final)); } catch { /* observers never break a run */ }
      return structuredClone(final);
    });
    this.settling.add(settled);
    void settled.finally(() => this.settling.delete(settled));
    return { record: structuredClone(record), settled };
  }

  private async finish(record: DelegationRecord, result: RunResult, before: Snapshot | undefined, settings: CodeSettings, request: StartRequest): Promise<DelegationRecord> {
    // A stop before the harness started work comes back as `refused` with code `cancelled`; it is a stop all the same.
    const stopped = result.status === 'cancelled' || result.error?.code === 'cancelled';
    const withdrawn = stopped && this.withdrawing;
    const final: DelegationRecord = {
      ...record, status: withdrawn ? 'interrupted' : stopped ? 'cancelled' : result.status, endedAt: now(), durationMs: result.durationMs,
      ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      result: { text: result.text, truncated: result.truncated },
      ...(withdrawn ? { error: { code: 'interrupted', message: 'Code Mode stopped (Geode restarted or the Shard was turned off) while this delegation was running.' } } : result.error ? { error: result.error } : {}),
      usage: result.usage,
      ...(result.billing ? { billing: result.billing } : {}),
      filesTouched: result.filesTouched.slice(0, STORED_FILES),
    };
    delete final.progress;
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
      await cleanupWorktrees(request.chatFolder, { branchPrefix: settings.worktrees.branchPrefix }).catch(() => {});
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
      const tree = (await worktrees(chatRoot, { signal })).find(item => item.path === target);
      if (!tree) throw new CodeError('unknown_worktree', `${wanted} is not a worktree of ${chatRoot}. List worktrees with git_status, or pass a name to create one.`, 404);
      return { folder: tree.path, ...(tree.path !== chatRoot ? { worktree: { path: tree.path, branch: tree.branch, created: false } } : {}), undo: async () => {} };
    }
    const name = wanted || `${worktreeSlug(title).slice(0, 32) || 'delegation'}-${id.slice(-4)}`;
    const tree = await createWorktree(chatRoot, { name, branchPrefix: settings.worktrees.branchPrefix, location: settings.worktrees.location }, { signal });
    return { folder: tree.path, worktree: { path: tree.path, branch: tree.branch, created: true }, undo: async () => {} };
  }

  private sessionKey(chatId: string, harness: HarnessId, folder: string) { return `${SESSION}${chatId}:${harness}:${digest(folder)}`; }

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
    await this.kv.set(`${RECORD}${record.id}`, json(record), signal);
    if (record.status === 'running') return;
    const all = await this.kv.list(RECORD, signal);
    for (const { key } of all.slice(0, Math.max(0, all.length - KEEP_RECORDS))) if (!this.live.has(key.slice(RECORD.length))) await this.kv.delete(key, signal);
  }

  private emit(data: { id: string; chatId: string; status: DelegationStatus }) {
    try { this.options.emit?.('delegations', data); } catch { /* UI signals are best effort */ }
  }
}

/** The bounded, model-facing account of one delegation. */
export function describeDelegation(record: DelegationRecord, maxChars = 8_000): string {
  const name = HARNESS_NAMES[record.harness];
  const lines = [`Delegation ${record.id} — "${record.title}" (${name}) in ${record.folder}${record.worktree ? ` (worktree, branch ${record.worktree.branch ?? 'detached'})` : ''}: ${record.status}.`];
  if (record.status === 'running') {
    lines.push(`Running for ${Math.round((now() - record.startedAt) / 1000)} s. Latest: ${record.progress ?? 'starting'}`);
    return lines.join('\n');
  }
  if (record.error) lines.push(`Error (${record.error.code}): ${record.error.message}`);
  if (record.changes) {
    const files = record.changes.files;
    lines.push(files.length ? `Changed files (${files.length + (record.changes.more ?? 0)}): ${files.map(file => `${file.path}${file.source === 'git' ? ' (not reported by the harness)' : ''}`).join(', ')}${record.changes.more ? ', …' : ''}` : 'No net file changes.');
    if (record.changes.head.after && record.changes.head.after !== record.changes.head.before) lines.push(`The harness committed: HEAD is now ${record.changes.head.after.slice(0, 12)}.`);
  } else if (record.filesTouched?.length) lines.push(`Files the harness reported: ${record.filesTouched.join(', ')}`);
  const reply = record.result?.text.trim();
  if (reply) {
    const room = Math.max(500, maxChars - lines.join('\n').length - 80);
    lines.push(`${name} reply${record.result!.truncated || reply.length > room ? ' (truncated)' : ''}:`, reply.length > room ? `${reply.slice(0, room)}…` : reply);
  }
  lines.push('Review the changes (read the diff, run the checks) before you report.');
  return lines.join('\n');
}
