import { createHash } from 'node:crypto';
import { fakeJobs } from './jobs-helper';
import { afterAll, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DelegationService, describeDelegation, type DelegationRecord } from '../server/delegation-service';
import { defaultSettings } from '../server/settings';
import { memoryKV } from '../server/store';
import { emptyUsage, type HarnessAdapter, type HarnessId, type RunResult } from '../server/harness/types';
import { codexAdapter } from '../server/harness/codex';
import { readFileSync } from 'node:fs';
import { alive, fakeHarnesses, groupAlive, isWindows, tempDir, waitFor, cleanupTemps, repo } from './helpers';

afterAll(cleanupTemps);
const result = (): RunResult => ({ harness: 'claude', status: 'completed', text: 'Done', truncated: false, filesTouched: [], usage: emptyUsage(), rateLimits: [], durationMs: 1, exitCode: 0 });
const detections = { claude: { harness: 'claude' as const, name: 'Claude Code', usable: true, installed: true, auth: { mode: 'plan' as const } } };
function adapters(run: HarnessAdapter['run']): Record<HarnessId, HarnessAdapter> {
  const adapter: HarnessAdapter = { id: 'claude', name: 'fake', detect: async () => detections.claude, run };
  return { claude: adapter, codex: adapter, agy: adapter, pi: adapter };
}

test('automatic cleanup keeps another delegation’s clean merged worktree (A3)', async () => {
  const dir = repo();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const service = new DelegationService(memoryKV(), { adapters: adapters(async options => { if (options.prompt === 'active') await gate; return result(); }) });
  const settings = defaultSettings(); settings.worktrees.autoCleanup = true;
  const active = await service.start({ chatId: 'a', chatFolder: dir, task: 'active', title: 'Planning', worktree: 'active' }, settings, detections);
  try {
    const other = await service.start({ chatId: 'b', chatFolder: dir, task: 'done', title: 'Finishing' }, settings, detections);
    await other.settled;
    expect(existsSync(active.record.folder)).toBe(true);
    expect(service.running().map(item => item.id)).toContain(active.record.id);
  } finally { release(); await active.settled; }
});

test('large Unicode results and file ledgers persist terminal records below 64 KiB (A4)', async () => {
  const dir = repo(), kv = memoryKV();
  const set = kv.set;
  kv.set = async (key, value, signal) => {
    if (Buffer.byteLength(JSON.stringify(value)) > 65_536) throw new Error('State value exceeds 64 KiB');
    return set(key, value, signal);
  };
  const paths = Array.from({ length: 300 }, (_, i) => `${i}-${'x'.repeat(140)}.txt`);
  const service = new DelegationService(kv, { adapters: adapters(async () => {
    for (const path of paths) writeFileSync(join(dir, path), 'x\n');
    return { ...result(), text: '界'.repeat(16_000), filesTouched: paths };
  }) });
  const started = await service.start({ chatId: 'c', chatFolder: dir, task: 'task', title: 'Many files' }, defaultSettings(), detections);
  const settled = await started.settled;
  expect(settled.status).toBe('completed');
  const stored = await service.get(started.record.id);
  expect(stored?.status).toBe('completed');
  expect(describeDelegation(stored!)).toContain('Changed files (300)');
  expect(describeDelegation(stored!)).not.toContain('No net file changes');
  expect(Buffer.byteLength(JSON.stringify(stored))).toBeLessThanOrEqual(65_536);
});

test('failed detailed persistence writes a compact terminal fallback and reports the failure (A4)', async () => {
  const kv = memoryKV(), set = kv.set;
  let detailedFailed = false;
  kv.set = async (key, value, signal) => {
    if (key.startsWith('delegation:') && (value as any).status !== 'running' && !detailedFailed) {
      detailedFailed = true;
      throw new Error('Detailed state write failed');
    }
    return set(key, value, signal);
  };
  const service = new DelegationService(kv, { adapters: adapters(async () => result()) });
  const started = await service.start({ chatId: 'c', chatFolder: repo(), task: 'task', title: 'Fallback' }, defaultSettings(), detections);
  const settled = await started.settled;
  expect((await service.get(started.record.id))?.status).not.toBe('running');
  expect(settled.error?.message).toContain('Detailed state write failed');
});

test('the entire model-facing result, including long metadata, obeys its character budget (A10)', () => {
  const record: DelegationRecord = {
    id: 'dabcdef0001', chatId: 'c', harness: 'claude', title: 'A task', task: '', folder: '/tmp', root: null,
    status: 'completed', startedAt: 1, sessionId: 's'.repeat(12_000),
    result: { text: 'reply '.repeat(3_000), truncated: false },
    filesTouched: Array.from({ length: 300 }, (_, i) => `${i}-${'x'.repeat(140)}.txt`),
  };
  expect(describeDelegation(record).length).toBeLessThanOrEqual(8_000);
  expect(describeDelegation({ ...record, status: 'running', progress: 'p'.repeat(10_000) }, 500).length).toBeLessThanOrEqual(500);
});

test('a cleanup reservation refuses concurrent starts and releases afterwards (A3)', async () => {
  const dir = repo();
  const service = new DelegationService(memoryKV(), { adapters: adapters(async () => result()) });
  const release = service.locks.reserveCleanup(dir)!;
  try {
    await expect(service.start({ chatId: 'c', chatFolder: dir, task: 'task', title: 'Concurrent' }, defaultSettings(), detections)).rejects.toMatchObject({ code: 'folder_busy' });
  } finally { release(); }
  expect((await (await service.start({ chatId: 'c', chatFolder: dir, task: 'task', title: 'After cleanup' }, defaultSettings(), detections)).settled).status).toBe('completed');
});


test('Stop during Codex usage settles the ledger and releases the folder before the cancel deadline (R5.1)', async () => {
  const fake = fakeHarnesses({ only: ['codex'] }), dir = repo();
  const pidfile = join(tempDir(), 'usage-child.pid');
  const available = { codex: { ...detections.claude, harness: 'codex' as const, name: 'Codex' } };
  const service = new DelegationService(memoryKV(), {
    adapters: { ...adapters(async () => result()), codex: codexAdapter },
    env: fake.with({ FAKE_SCENARIO: 'run-usage-hang', FAKE_PIDFILE: pidfile }),
  });
  const request = { chatId: 'usage-stop', chatFolder: dir, task: 'x', title: 'Usage stop', harness: 'codex' as const };
  const started = await service.start(request, defaultSettings(), available);
  try {
    const child = Number(await waitFor(() => existsSync(pidfile) && readFileSync(pidfile, 'utf8')));
    const root = fake.calls().find(call => call.appServer)!.pid!;
    await service.stopAndWait(started.record.id, 'cancelled', AbortSignal.timeout(2000));
    expect(alive(root)).toBe(false);
    await waitFor(() => !alive(child) && !groupAlive(root), 1000);
    expect(await Promise.race([started.settled, Bun.sleep(500).then(() => 'deadline')])).toMatchObject({ status: 'cancelled' });
    expect((await service.get(started.record.id))?.status).toBe('cancelled');
    expect(service.running()).toEqual([]);
    const next = await service.start({ ...request, harness: 'claude' }, defaultSettings(), detections);
    expect((await next.settled).status).toBe('completed');
  } finally { await service.stopAll(); await started.settled; }
}, 25_000);


for (const prior of ['missing', 'older', 'newer', 'job-result'] as const) {
  test(`recovery restores resumable sessions without replay (${prior}) (R5.4)`, async () => {
    const dir = repo(), kv = memoryKV(), jobs = fakeJobs('c');
    const { id: jobId } = await jobs.api.start({ title: 'Interrupted' });
    const job = jobs.records.get(jobId)!;
    job.status = prior === 'job-result' ? 'completed' : 'interrupted';
    if (prior === 'job-result') job.result = { text: 'Done', data: { status: 'completed', sessionId: 'result-session' } };
    const key = `session:c:claude:${createHash('sha256').update(isWindows ? dir.toLowerCase() : dir).digest('hex').slice(0, 16)}`;
    if (prior === 'older' || prior === 'newer') await kv.set(key, { sessionId: `${prior}-session`, at: prior === 'older' ? 10 : 30 });
    await kv.set('delegation:dabcdef0001', {
      id: 'dabcdef0001', jobId, chatId: 'c', harness: 'claude', title: 'Interrupted', task: 'old task',
      folder: dir, root: dir, status: 'running', startedAt: 20, sessionId: 'persisted-session',
    });
    const resumed: (string | undefined)[] = [];
    const fakeAdapters = adapters(async options => { resumed.push(options.resume); return result(); });
    const recovered = new DelegationService(kv, { adapters: fakeAdapters });
    expect(await recovered.recover(jobs.api)).toBe(1);
    expect(resumed).toEqual([]);
    expect((await recovered.get('dabcdef0001'))?.status).toBe(prior === 'job-result' ? 'completed' : 'interrupted');
    // Another service instance proves recovery saved the lookup durably.
    const service = new DelegationService(kv, { adapters: fakeAdapters });
    const request = { chatId: 'c', chatFolder: dir, task: 'follow-up', title: 'Continue' };
    await (await service.start(request, defaultSettings(), detections)).settled;
    expect(resumed).toEqual([prior === 'newer' ? 'newer-session' : prior === 'job-result' ? 'result-session' : 'persisted-session']);
    await (await service.start({ ...request, newSession: true }, defaultSettings(), detections)).settled;
    expect(resumed[1]).toBeUndefined();
  });
}
