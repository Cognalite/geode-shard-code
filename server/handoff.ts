// The delegate tool's job hand-off (D3, O4): every delegation runs as a Geode background job.
//
// The job starts during the live `delegate` call, after the request is valid and the folder is
// claimed and before the harness starts, so refusals never leave a job behind. Progress feeds the
// owner's job card; the settled delegation completes the job with a bounded description (the
// model's state note) and structured data for the card and the benchmark. Geode keeps the chat's
// run open until the job settles, wakes an idle chat under the captured authority, and routes
// owner Stop, chat Stop, chat deletion and Shard withdrawal to `jobs.cancel` (see `index.ts`).
import type { Json, ShardContext } from '@geode/shard-sdk/server';
import { describeDelegation, toJobUsage, type DelegationRecord, type Observer, type Started } from './delegation-service';
import { HARNESS_NAMES, type HarnessId } from './harness/types';
import { CodeError } from './errors';

export type Jobs = ShardContext['jobs'];

/** Card data while running (core bound: 4 KiB). */
export type DelegationProgressData = { delegationId: string; harness: HarnessId; phase: 'starting' | 'working'; filesTouched: number; elapsedMs: number };

/** Completion data (core bound: 16 KiB). */
export type DelegationJobData = {
  delegationId: string; harness: HarnessId; model: string; effort: string; sessionId?: string;
  folder: string; worktree?: { path: string; branch: string | null };
  status: DelegationRecord['status'];
  usage: ReturnType<typeof toJobUsage>;
  rateLimits?: { window: string; usedPercent?: number; resetsAt?: number; usingOverage?: boolean }[];
  filesTouched: { path: string; source: 'harness' | 'git' | 'both'; confidence: 'reported' | 'observed' }[];
  filesMore?: number;
  truncated?: boolean;
  error?: { code: string; resetsAt?: number };
  durationMs: number;
};

export const PROGRESS_INTERVAL_MS = 1_000;
const MAX_COMPLETION_DATA = 16 * 1024;
const MAX_START_DATA = 4 * 1024;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const json = (value: unknown) => value as Json;

export type HandOff = {
  /** Observer passed to `DelegationService.start`, created before the run starts. */
  observer: Observer;
  /** Called once the run started; returns the tool's result text. */
  started(started: Started): string;
};

export function jobTitle(record: Pick<DelegationRecord, 'harness' | 'title'>): string {
  return `${HARNESS_NAMES[record.harness]}: ${record.title}`.slice(0, 200);
}

export function jobDetail(record: DelegationRecord): string {
  const where = record.worktree ? `Worktree ${record.folder} (branch ${record.worktree.branch ?? 'detached'})` : `Folder ${record.folder}`;
  const how = [record.model ?? 'default model', `${record.effort ?? 'default'} effort`, record.permission].filter(Boolean).join(' · ');
  return `${where}\n${HARNESS_NAMES[record.harness]} · ${how}${record.resumed ? ' · continues this chat’s session' : ''}`.slice(0, 2_000);
}

export function progressData(record: DelegationRecord, at = Date.now()): DelegationProgressData {
  return { delegationId: record.id, harness: record.harness, phase: record.sessionId ? 'working' : 'starting', filesTouched: record.filesSoFar ?? 0, elapsedMs: Math.max(0, at - record.startedAt) };
}

export function progressText(record: DelegationRecord): string {
  const files = record.filesSoFar ? ` · ${record.filesSoFar} file${record.filesSoFar === 1 ? '' : 's'}` : '';
  return `${record.progress ?? `${HARNESS_NAMES[record.harness]} is working…`}${files}`.slice(0, 2_000);
}

/** The job's structured result, trimmed (file list first) to stay inside the completion bound. */
export function completionData(record: DelegationRecord): DelegationJobData {
  const files: DelegationJobData['filesTouched'] = record.changes
    ? record.changes.files.map(file => ({ path: file.path, source: file.source, confidence: file.source === 'git' ? 'observed' : 'reported' }))
    : (record.filesTouched ?? []).map(path => ({ path, source: 'harness' as const, confidence: 'reported' as const }));
  const extra = record.changes?.more ?? 0;
  const data: DelegationJobData = {
    delegationId: record.id, harness: record.harness, model: record.model ?? '', effort: record.effort ?? '',
    ...(record.sessionId ? { sessionId: record.sessionId } : {}), folder: record.folder,
    ...(record.worktree ? { worktree: { path: record.worktree.path, branch: record.worktree.branch } } : {}),
    status: record.status, usage: toJobUsage(record.usage),
    ...(record.rateLimits?.length ? { rateLimits: record.rateLimits.map(report => ({ window: report.window, ...(report.usedPercent !== undefined ? { usedPercent: report.usedPercent } : {}), ...(report.resetsAt ? { resetsAt: report.resetsAt } : {}), ...(report.usingOverage ? { usingOverage: true } : {}) })) } : {}),
    filesTouched: files, ...(extra ? { filesMore: extra } : {}),
    ...(record.error ? { error: { code: record.error.code, ...(record.error.resetsAt ? { resetsAt: record.error.resetsAt } : {}) } } : {}),
    durationMs: record.durationMs ?? Math.max(0, (record.endedAt ?? Date.now()) - record.startedAt),
  };
  while (bytes(data) > MAX_COMPLETION_DATA && data.filesTouched.length) {
    const drop = Math.max(1, Math.ceil(data.filesTouched.length / 4));
    data.filesTouched = data.filesTouched.slice(0, data.filesTouched.length - drop);
    data.filesMore = (data.filesMore ?? 0) + drop;
  }
  // Metadata can itself be large (Unicode paths and external session ids). Keep the complete JSON inside the SDK bound.
  let limit = 1024;
  while (bytes(data) > MAX_COMPLETION_DATA) {
    data.truncated = true;
    data.folder = data.folder.slice(0, limit);
    data.model = data.model.slice(0, limit);
    data.effort = data.effort.slice(0, limit);
    if (data.sessionId) data.sessionId = data.sessionId.slice(0, limit);
    if (data.worktree) data.worktree = { path: data.worktree.path.slice(0, limit), branch: data.worktree.branch?.slice(0, limit) ?? null };
    if (data.rateLimits) data.rateLimits = data.rateLimits.slice(-8).map(report => ({ ...report, window: report.window.slice(0, limit) }));
    if (data.error) data.error.code = data.error.code.slice(0, limit);
    limit = Math.floor(limit / 2);
  }
  return data;
}

/**
 * The hand-off for one `delegate` call. `jobs.start` must run inside the live tool call, which
 * holds because `attach` is awaited within the handler's own call chain.
 */
export function jobHandOff(jobs: () => Jobs, log: (message: string, data?: Json) => void = () => {}): HandOff & { failed(error: unknown): Promise<void> } {
  let jobId: string | undefined;
  let latest: DelegationRecord | undefined, sentAt = 0, timer: ReturnType<typeof setTimeout> | undefined, done = false;
  const send = () => {
    timer = undefined;
    if (!jobId || !latest || done) return;
    sentAt = Date.now();
    const record = latest;
    jobs().progress(jobId, { text: progressText(record), data: json(progressData(record)) }).catch(() => { /* a settled job refuses progress */ });
  };
  return {
    observer: {
      async attach(record) {
        const start = { title: jobTitle(record), detail: jobDetail(record), data: json({ delegationId: record.id, harness: record.harness }) };
        if (bytes(start.data) > MAX_START_DATA) start.data = json({ delegationId: record.id });
        jobId = (await jobs().start(start)).id;
        return jobId;
      },
      async beforeRun() {
        if (!jobId || (await jobs().get(jobId))?.status !== 'running') throw new CodeError('cancelled', 'The delegation job stopped before the harness started.', 409);
      },
      progress(record) {
        latest = record;
        if (timer || done) return;
        timer = setTimeout(send, Math.max(0, PROGRESS_INTERVAL_MS - (Date.now() - sentAt)));
      },
      async settled(record) {
        done = true;
        if (timer) clearTimeout(timer);
        if (!jobId) return;
        const id = jobId;
        await jobs().complete(id, { text: describeDelegation(record), error: record.status !== 'completed', data: json(completionData(record)) }).catch(error => {
          // Stop and withdrawal settle the job in Geode first; anything else is worth a log line.
          if ((error as { code?: string })?.code !== 'job_settled') log('Could not complete the delegation job.', { jobId: id, delegationId: record.id, error: error instanceof Error ? error.message : String(error) });
        });
      },
    },
    started({ record }) { return startedText(record); },
    /** The delegation could not start after its job did (for example its record could not be saved). */
    async failed(error) {
      done = true;
      if (!jobId) return;
      await jobs().complete(jobId, { text: `The delegation could not start: ${error instanceof Error ? error.message : String(error)}`, error: true }).catch(() => {});
    },
  };
}

export function startedText(record: DelegationRecord): string {
  const where = record.worktree ? `worktree ${record.folder} (branch ${record.worktree.branch ?? 'detached'})` : record.folder;
  return [
    `Started delegation ${record.id}${record.jobId ? ` (job ${record.jobId})` : ''}: "${record.title}" with ${HARNESS_NAMES[record.harness]} in ${where}${record.resumed ? ', continuing this chat\'s previous session' : ''}.`,
    'It runs in the background under the harness\'s own permission rules. Its result arrives as a note when it finishes; this run waits for it. Review its changes before you report. delegation_status shows its progress and delegation_stop stops it.',
  ].join('\n');
}
