import { afterAll, expect, test } from 'bun:test';
import type { ShardJob } from '@geode/shard-sdk/server';
import { DelegationService, type DelegationRecord } from '../server/delegation-service';
import { completionData, jobHandOff, progressData } from '../server/handoff';
import { defaultSettings } from '../server/settings';
import { memoryKV } from '../server/store';
import { emptyUsage, type HarnessAdapter, type RunResult } from '../server/harness/types';
import { fakeJobs } from './jobs-helper';
import { cleanupTemps, repo, waitFor } from './helpers';

afterAll(cleanupTemps);
const ready = { harness: 'claude' as const, name: 'Claude Code', installed: true, usable: true, auth: { mode: 'plan' as const } };
const result = (): RunResult => ({ harness: 'claude', status: 'completed', sessionId: 'session-1', text: 'Built the file.', truncated: false, filesTouched: ['hello.txt'], usage: { ...emptyUsage(), inputTokens: 12, outputTokens: 7, cacheReadTokens: 9, costUsd: 0.01 }, rateLimits: [], durationMs: 25, exitCode: 0 });
const record = (extra: Partial<DelegationRecord> = {}): DelegationRecord => ({ id: 'dabcdef0001', jobId: 'job-1', chatId: 'c', harness: 'claude', title: 'Example', task: 'task', folder: '/tmp', root: null, status: 'running', startedAt: Date.now(), ...extra });
function service(run: HarnessAdapter['run']) {
  const kv = memoryKV();
  const adapter: HarnessAdapter = { id: 'claude', name: 'fake', detect: async () => ready, run };
  return { kv, service: new DelegationService(kv, { adapters: { claude: adapter, codex: adapter, agy: adapter, pi: adapter } }) };
}

test('job starts before the harness; tool hand-off returns while it runs, then sends progress and one bounded result', async () => {
  const jobs = fakeJobs('c');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { service: delegations } = service(async options => {
    expect(jobs.records.get('job-1')?.status).toBe('running');
    options.onEvent?.({ type: 'session', sessionId: 'session-1' });
    options.onEvent?.({ type: 'file', path: 'hello.txt' });
    options.onEvent?.({ type: 'progress', text: 'Writing hello.txt' });
    await gate;
    return result();
  });
  const handoff = jobHandOff(() => jobs.api);
  const started = await delegations.start({ chatId: 'c', chatFolder: repo(), task: 'Write a file', title: 'File' }, defaultSettings(), { claude: ready }, handoff.observer);
  try {
    expect(started.record.jobId).toBe('job-1');
    expect(handoff.started(started)).toContain('this run waits');
    await waitFor(() => jobs.records.get('job-1')?.progress);
    expect(jobs.records.get('job-1')?.progress).toMatchObject({ text: 'Writing hello.txt · 1 file', data: { harness: 'claude', phase: 'working', filesTouched: 1 } });
    expect(jobs.completions).toEqual([]);
  } finally { release(); }
  const final = await started.settled;
  const job = jobs.records.get('job-1')!;
  expect(job.status).toBe('completed');
  expect(job.result!.text.length).toBeLessThanOrEqual(8000);
  expect(job.result!.data).toMatchObject({ harness: 'claude', model: '', effort: '', folder: final.folder, sessionId: 'session-1', status: 'completed', usage: { input: 12, output: 7, cached: 9, costUsd: 0.01 }, durationMs: 25 });
  expect(jobs.completions).toEqual(['job-1']);
});

test('a Stop during job attachment prevents the CLI from starting and releases the folder', async () => {
  const jobs = fakeJobs('c');
  const start = jobs.api.start;
  jobs.api.start = async input => {
    const receipt = await start(input);
    jobs.records.get(receipt.id)!.status = 'cancelled';
    return receipt;
  };
  let runs = 0;
  const { service: delegations } = service(async () => { runs++; return result(); });
  const handoff = jobHandOff(() => jobs.api);
  await expect(delegations.start({ chatId: 'c', chatFolder: repo(), task: 'task', title: 'Stopped' }, defaultSettings(), { claude: ready }, handoff.observer)).rejects.toMatchObject({ code: 'cancelled' });
  await handoff.failed(new Error('Stopped'));
  expect(runs).toBe(0);
  expect(delegations.running()).toEqual([]);
  expect((await delegations.list())[0]?.status).toBe('cancelled');
  expect(jobs.completions).toEqual([]);
});

test('settlement after owner cancellation preserves the core cancelled state', async () => {
  const jobs = fakeJobs('c'), logs: string[] = [];
  const { service: delegations } = service(async options => {
    await new Promise<void>(resolve => options.signal!.addEventListener('abort', () => resolve(), { once: true }));
    return { ...result(), status: 'cancelled' };
  });
  const handoff = jobHandOff(() => jobs.api, message => { logs.push(message); });
  const started = await delegations.start({ chatId: 'c', chatFolder: repo(), task: 'task', title: 'Stop' }, defaultSettings(), { claude: ready }, handoff.observer);
  jobs.records.get('job-1')!.status = 'cancelled';
  expect(delegations.byJob('job-1')).toBe(started.record.id);
  await delegations.stopAndWait(started.record.id, 'cancelled', AbortSignal.timeout(1900));
  expect((await started.settled).status).toBe('cancelled');
  expect(jobs.records.get('job-1')!.status).toBe('cancelled');
  expect(jobs.completions).toEqual([]);
  expect(logs).toEqual([]);
});

test('restart reconciles persisted jobs and ledger, releases collisions, and never replays work', async () => {
  const jobs = fakeJobs('c');
  const { kv, service: delegations } = service(async () => { throw Error('Must not replay'); });
  for (const [index, state] of ['interrupted', 'cancelled', 'completed'].entries()) {
    const { id } = await jobs.api.start({ title: state });
    const job = jobs.records.get(id)!;
    job.status = state as ShardJob['status'];
    job.reason = 'Core recovery';
    if (state === 'completed') job.result = { text: 'Done', data: { status: 'completed', usage: { input: 1, output: 2 }, sessionId: 'resume-me', durationMs: 5 } };
    const value = record({ id: `dabcdef000${index}`, jobId: id });
    await kv.set(`delegation:${value.id}`, value as never);
  }
  await jobs.api.start({ title: 'Orphan' });
  expect(await delegations.recover(jobs.api)).toBe(4);
  expect((await delegations.list()).map(item => item.status).sort()).toEqual(['cancelled', 'completed', 'interrupted']);
  expect(jobs.records.get('job-4')?.status).toBe('failed');
  expect(delegations.running()).toEqual([]);
  expect(await delegations.get('dabcdef0002')).toMatchObject({ sessionId: 'resume-me', usage: { inputTokens: 1, outputTokens: 2 } });
});

test('completion data bounds the whole JSON in bytes, including Unicode metadata, and preserves benchmark usage', () => {
  const huge = '\u0000界'.repeat(5000);
  const value = completionData(record({ status: 'stopped', model: huge, effort: huge, sessionId: huge, folder: huge, worktree: { path: huge, branch: huge, created: true }, filesTouched: Array.from({ length: 300 }, () => huge), usage: result().usage, error: { code: huge, message: huge, resetsAt: 1_800_000_000 }, rateLimits: [{ harness: 'claude', window: huge, resetsAt: 1_800_000_000 }] }));
  expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(16384);
  expect(value.usage).toEqual({ input: 12, output: 7, cached: 9, costUsd: 0.01 });
  expect(value.error?.resetsAt).toBe(1_800_000_000);
  expect(value.filesMore).toBe(300);
  expect(Buffer.byteLength(JSON.stringify(progressData(record())))).toBeLessThanOrEqual(4096);
});

test('billing refusals and plan resets are included in the completion note and data', async () => {
  const jobs = fakeJobs('c');
  const { service: delegations } = service(async () => ({ ...result(), status: 'stopped', error: { code: 'overage', message: 'Plan overage stopped', resetsAt: 1_800_000_000 } }));
  const handoff = jobHandOff(() => jobs.api);
  await (await delegations.start({ chatId: 'c', chatFolder: repo(), task: 'task', title: 'Guard' }, defaultSettings(), { claude: ready }, handoff.observer)).settled;
  expect(jobs.records.get('job-1')).toMatchObject({ status: 'failed', result: { text: expect.stringContaining('The plan window resets at'), data: { status: 'stopped', error: { code: 'overage', resetsAt: 1_800_000_000 } } } });
});

test('Stop during terminal persistence keeps the job and delegation ledger coherent', async () => {
  const jobs = fakeJobs('c');
  const { kv, service: delegations } = service(async () => result());
  const set = kv.set;
  let release!: () => void, writing!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { writing = resolve; });
  kv.set = async (key, value, signal) => {
    if (key.startsWith('delegation:') && (value as any).status === 'completed') { writing(); await gate; }
    return set(key, value, signal);
  };
  const handoff = jobHandOff(() => jobs.api);
  const started = await delegations.start({ chatId: 'c', chatFolder: repo(), task: 'task', title: 'Late stop' }, defaultSettings(), { claude: ready }, handoff.observer);
  await reached;
  jobs.records.get('job-1')!.status = 'cancelled';
  await delegations.stopAndWait(started.record.id, 'cancelled', AbortSignal.timeout(1900));
  release();
  expect((await started.settled).status).toBe('cancelled');
  expect((await delegations.get(started.record.id))?.status).toBe('cancelled');
});

test('a stale running read cannot launch after core Stop arrived during its RPC reply', async () => {
  const jobs = fakeJobs('c');
  let runs = 0;
  const { service: delegations } = service(async () => { runs++; return result(); });
  const get = jobs.api.get;
  jobs.api.get = async id => {
    const snapshot = await get(id);
    const job = jobs.records.get(id)!;
    job.status = 'cancelled';
    const delegationId = (job.data as { delegationId: string }).delegationId;
    await delegations.stopAndWait(delegations.byJob(id) ?? delegationId, 'cancelled');
    return snapshot;
  };
  const handoff = jobHandOff(() => jobs.api);
  let started;
  try { started = await delegations.start({ chatId: 'c', chatFolder: repo(), task: 'task', title: 'Stopped before launch' }, defaultSettings(), { claude: ready }, handoff.observer); }
  catch (error) { await handoff.failed(error); }
  if (started) await started.settled;
  expect(runs).toBe(0);
  expect((await delegations.list())[0]?.status).toBe('cancelled');
});
