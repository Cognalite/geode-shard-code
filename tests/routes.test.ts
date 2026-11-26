import { afterAll, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DelegationService } from '../server/delegation-service';
import { CodeError } from '../server/errors';
import { HarnessStatusCache, handleRoute, type RouteDeps } from '../server/routes';
import { defaultSettings } from '../server/settings';
import { memoryKV } from '../server/store';
import type { Detection, HarnessId } from '../server/harness/types';
import { cleanupTemps, fakeHarnesses, git, repo, tempDir } from './helpers';

afterAll(cleanupTemps);

const ready = (harness: HarnessId): Detection => ({ harness, name: harness, installed: true, usable: true, version: '1.0.0', auth: { mode: 'plan' } });
const detections = { claude: ready('claude'), codex: ready('codex'), agy: { ...ready('agy'), auth: { mode: 'signed-in' as const }, models: ['gemini-4-neon-high'] }, pi: ready('pi') };

function setup(vars: Record<string, string> = {}) {
  const fake = fakeHarnesses();
  const kv = memoryKV(), events: { name: string; data: unknown }[] = [];
  const delegations = new DelegationService(kv, { env: fake.with(vars) });
  const dir = repo({ 'README.md': 'hello\n', 'src.txt': 'one\n' });
  const folders: Record<string, string> = { mine: dir, plain: tempDir('code-mode-plain-') };
  const deps: RouteDeps = {
    kv, delegations, shardId: 'code', label: 'Code', emit: (name, data) => { events.push({ name, data }); },
    harnesses: new HarnessStatusCache(60_000, async () => detections, async () => []),
    chatFolder: async id => { if (!folders[id]) throw new CodeError('unknown_chat', 'That chat is not available.', 404); return folders[id]!; },
  };
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await handleRoute({ method, path, body: () => body === undefined ? '' : JSON.stringify(body) }, deps);
    return { status: response.status, body: await response.json() as any };
  };
  return { fake, kv, delegations, dir, deps, events, call };
}

describe('git routes are bound to the chat folder', () => {
  test('a chat id is required and unknown or foreign chats are refused; paths are never accepted', async () => {
    const { call, dir } = setup();
    expect((await call('GET', '/git')).body.code).toBe('invalid_chat');
    expect((await call('GET', '/git?chat=../../etc')).body.code).toBe('invalid_chat');
    expect(await call('GET', '/git?chat=someone-else')).toMatchObject({ status: 404, body: { code: 'unknown_chat' } });
    expect(await call('POST', '/git/commit', { chat: 'someone-else', message: 'x' })).toMatchObject({ status: 404 });
    // A folder field is ignored: the route uses the chat's own folder.
    writeFileSync(join(dir, 'new.txt'), 'n\n');
    const other = repo();
    const summary = await call('GET', `/git?chat=mine&folder=${encodeURIComponent(other)}`);
    expect(summary.body).toMatchObject({ repo: true, root: dir, totals: { files: 1 } });
    // Diffs read only files git reports as changed in that folder.
    expect((await call('GET', '/git/diff?chat=mine&path=/etc/passwd')).body.files).toEqual([]);
    expect((await call('GET', '/git/diff?chat=mine&path=../README.md')).body.files).toEqual([]);
    expect((await call('GET', '/git/diff?chat=mine&path=new.txt')).body.files[0]).toMatchObject({ path: 'new.txt', status: 'untracked', patch: expect.stringContaining('+n') });
    expect((await call('GET', '/git?chat=plain')).body).toEqual({ repo: false, folder: expect.any(String) });
    expect((await call('POST', '/git/commit', { chat: 'plain', message: 'x' })).body.code).toBe('not_a_repository');
  });

  test('summary attributes changed files to the delegation that made them', async () => {
    const { call, delegations, dir } = setup({ FAKE_WRITE: 'hello.txt=hi\\n;owner-during.txt=owner\\n' });
    writeFileSync(join(dir, 'README.md'), 'owner\n');
    const done = await (await delegations.start({ chatId: 'mine', chatFolder: dir, task: 'hello', title: 'Hello file' }, defaultSettings(), detections)).settled;
    const summary = (await call('GET', '/git?chat=mine')).body;
    expect(summary.files.map((file: any) => [file.path, file.delegation?.title ?? null])).toEqual([['hello.txt', 'Hello file'], ['owner-during.txt', 'Hello file'], ['README.md', null]]);
    expect(summary.files.find((file: any) => file.path === 'owner-during.txt').delegation.confidence).toBe('observed');
    expect(summary.files.find((file: any) => file.path === 'hello.txt').delegation.confidence).toBe('reported');
    writeFileSync(join(dir, 'hello.txt'), 'edited\n');
    const again = (await call('GET', '/git?chat=mine')).body;
    expect(again.files.find((file: any) => file.path === 'hello.txt').delegation).toEqual({ id: done.id, harness: 'claude', title: 'Hello file', changedSince: true, confidence: 'reported' });
    const list = (await call('GET', '/delegations?chat=mine')).body.delegations;
    expect(list).toEqual([expect.objectContaining({ id: done.id, status: 'completed', files: 2, title: 'Hello file' })]);
    expect(list[0]).not.toHaveProperty('task');
  });

  test('branch, commit and push flows on a throwaway repository with a local remote', async () => {
    const { call, dir, events } = setup();
    const remote = tempDir('code-mode-remote-');
    git(remote, 'init', '-q', '--bare');
    git(dir, 'remote', 'add', 'origin', remote);
    expect((await call('POST', '/git/branch', { chat: 'mine', name: 'feature/csv' })).body).toMatchObject({ ok: true, result: { branch: 'feature/csv' } });
    expect((await call('POST', '/git/branch', { chat: 'mine', name: 'bad name..' })).body.code).toBe('invalid_name');
    writeFileSync(join(dir, 'csv.txt'), 'a,b\n');
    expect((await call('POST', '/git/commit', { chat: 'mine', message: '  ' })).status).toBe(400);
    const committed = await call('POST', '/git/commit', { chat: 'mine', message: 'Add CSV' });
    expect(committed.body.result).toMatchObject({ branch: 'feature/csv', files: 1 });
    expect((await call('POST', '/git/commit', { chat: 'mine', message: 'again' })).body.code).toBe('nothing_to_commit');
    const pushed = await call('POST', '/git/push', { chat: 'mine' });
    expect(pushed.body.result).toEqual({ branch: 'feature/csv', remote: 'origin', upstream: 'origin/feature/csv' });
    expect(git(remote, 'log', '-1', '--format=%s', 'feature/csv').trim()).toBe('Add CSV');
    const branches = (await call('GET', '/git/branches?chat=mine')).body;
    expect(branches.branches.map((branch: any) => [branch.name, branch.current])).toEqual([['feature/csv', true], ['main', false]]);
    expect(branches.worktrees).toHaveLength(1);
    expect((await call('POST', '/git/switch', { chat: 'mine', branch: 'main' })).body.result.branch).toBe('main');
    expect((await call('POST', '/git/switch', { chat: 'mine', branch: 'nope' })).body.code).toBe('unknown_branch');
    expect(events.filter(event => event.name === 'git')).toHaveLength(4);
    // There is no discard or staging route.
    expect((await call('POST', '/git/discard', { chat: 'mine', path: 'csv.txt' })).status).toBe(404);
    expect((await call('POST', '/git/stage', { chat: 'mine' })).status).toBe(404);
  });

  test('switching and committing wait for a running delegation; Stop goes through its own route', async () => {
    const { call, delegations, dir } = setup({ FAKE_SCENARIO: 'hang' });
    const started = await delegations.start({ chatId: 'mine', chatFolder: dir, task: 'long', title: 'Long job' }, defaultSettings(), detections);
    writeFileSync(join(dir, 'x.txt'), 'x\n');
    expect((await call('POST', '/git/commit', { chat: 'mine', message: 'm' })).body).toMatchObject({ code: 'delegation_running', error: expect.stringContaining('"Long job"') });
    expect((await call('POST', '/git/branch', { chat: 'mine', name: 'other' })).body.code).toBe('delegation_running');
    expect((await call('GET', '/git?chat=mine')).body.running).toEqual([{ id: started.record.id, title: 'Long job', harness: 'claude' }]);
    expect((await call('POST', '/delegations/stop', { id: started.record.id })).body).toEqual({ stopped: started.record.id });
    expect((await started.settled).status).toBe('cancelled');
    expect((await call('POST', '/delegations/stop', { id: started.record.id })).body.code).toBe('not_running');
    expect((await call('POST', '/git/commit', { chat: 'mine', message: 'm' })).body.ok).toBe(true);
  }, 30_000);
});

test('harness status lists all four harnesses with discovered models; settings carry instructions and Antigravity', async () => {
  const { call } = setup();
  const status = (await call('GET', '/harnesses')).body;
  expect(Object.keys(status.detections)).toEqual(['claude', 'codex', 'agy', 'pi']);
  expect(status.detections.agy).toMatchObject({ usable: true, auth: { mode: 'signed-in' }, models: ['gemini-4-neon-high'] });
  const settings = { ...defaultSettings(), instructions: 'Prefer Antigravity for UI work.' };
  settings.harnesses.agy.model = 'gemini-4-neon-high';
  expect((await call('PUT', '/settings/code', settings)).status).toBe(200);
  expect((await call('GET', '/settings/code')).body).toMatchObject({ instructions: 'Prefer Antigravity for UI work.', harnesses: { agy: { model: 'gemini-4-neon-high', permission: 'dangerously-skip-permissions' } } });
});

test('concurrent settings saves compare and persist one revision atomically (A7)', async () => {
  const { call } = setup();
  const initial = defaultSettings();
  const { settingsRevision } = await import('../server/routes');
  const base = settingsRevision(initial);
  const first = structuredClone(initial), second = structuredClone(initial);
  first.defaultHarness = 'codex';
  second.worktrees.branchPrefix = 'other/';
  const results = await Promise.all([
    call('PUT', `/settings/code?base=${base}`, first),
    call('PUT', `/settings/code?base=${base}`, second),
  ]);
  expect(results.map(result => result.status).sort()).toEqual([200, 409]);
  const accepted = results.find(result => result.status === 200)!.body;
  expect((await call('GET', '/settings/code')).body).toEqual(accepted);
});
