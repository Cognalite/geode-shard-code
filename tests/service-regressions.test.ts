import { afterAll, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DelegationService, describeDelegation, type DelegationRecord } from '../server/delegation-service';
import { defaultSettings } from '../server/settings';
import { memoryKV } from '../server/store';
import { emptyUsage, type HarnessAdapter, type HarnessId, type RunResult } from '../server/harness/types';
import { cleanupTemps, repo } from './helpers';

afterAll(cleanupTemps);
const result = (): RunResult => ({ harness: 'claude', status: 'completed', text: 'Done', truncated: false, filesTouched: [], usage: emptyUsage(), rateLimits: [], durationMs: 1, exitCode: 0 });
const detections = { claude: { harness: 'claude' as const, name: 'Claude Code', usable: true, installed: true, auth: { mode: 'plan' as const } } };
function adapters(run: HarnessAdapter['run']): Record<HarnessId, HarnessAdapter> {
  const adapter: HarnessAdapter = { id: 'claude', name: 'fake', detect: async () => detections.claude, run };
  return { claude: adapter, codex: adapter, pi: adapter };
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
