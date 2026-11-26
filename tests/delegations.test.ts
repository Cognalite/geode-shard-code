import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describeDelegation, DelegationService, type DelegationRecord } from '../server/delegation-service';
import { codeContext } from '../server/context';
import { HarnessStatusCache } from '../server/routes';
import { defaultSettings } from '../server/settings';
import { memoryKV } from '../server/store';
import { fakeJobs } from './jobs-helper';
import { codeTools } from '../server/tools';
import type { Detection, HarnessId } from '../server/harness/types';
import { cleanupTemps, fakeHarnesses, git, repo, waitFor } from './helpers';

afterAll(cleanupTemps);

const ready = (harness: HarnessId): Detection => ({ harness, name: harness, installed: true, usable: true, version: '1.0.0', auth: { mode: 'plan' } });
const detections = { claude: ready('claude'), codex: ready('codex'), agy: ready('agy'), pi: ready('pi') };
const setup = (vars: Record<string, string> = {}) => {
  const fake = fakeHarnesses();
  const kv = memoryKV(), events: unknown[] = [];
  const service = new DelegationService(kv, { env: fake.with(vars), emit: (name, data) => { events.push({ name, data }); } });
  return { fake, kv, service, events };
};

describe('delegation service (D6, D9)', () => {
  test('a delegation runs in the chat folder, records progress and attributes its changes', async () => {
    const { kv, service, events } = setup({ FAKE_WRITE: 'hello.txt=hi\\n;extra.txt=unreported\\n' });
    const dir = repo();
    writeFileSync(join(dir, 'README.md'), 'owner edit\n');
    const progress: DelegationRecord[] = [];
    const started = await service.start({ chatId: 'chat-1', chatFolder: dir, task: 'Create hello.txt containing hi', title: 'Say hi' }, defaultSettings(), detections, { progress: record => { progress.push(record); } });
    expect(started.record).toMatchObject({ chatId: 'chat-1', harness: 'claude', title: 'Say hi', status: 'running', root: dir, folder: dir });
    expect((await service.get(started.record.id))?.status).toBe('running');
    const final = await started.settled;
    expect(final).toMatchObject({ status: 'completed', harness: 'claude', filesTouched: ['hello.txt'] });
    expect(final.changes!.files).toEqual([
      { path: 'extra.txt', source: 'git', confidence: 'observed', fingerprint: expect.any(String) },
      { path: 'hello.txt', source: 'both', confidence: 'reported', fingerprint: expect.any(String) },
    ]);
    expect(final.result!.text).toContain('hello.txt');
    expect(progress.length).toBeGreaterThan(0);
    expect(events).toContainEqual({ name: 'delegations', data: { id: final.id, chatId: 'chat-1', status: 'completed' } });
    // The owner's README edit stays unattributed; the ledger names the delegation for the rest.
    expect((await service.ledger(dir)).map(entry => entry.id)).toEqual([final.id]);
    expect(service.running()).toEqual([]);
    expect([...kv.data.keys()].filter(key => key.startsWith('session:'))).toHaveLength(1);
    expect(describeDelegation(final)).toContain('Changed files (2): extra.txt (not reported by the harness), hello.txt');
  });

  test('a follow-up in the same chat and folder resumes the harness session; newSession starts fresh', async () => {
    const { fake, service } = setup();
    const dir = repo();
    const first = await (await service.start({ chatId: 'c', chatFolder: dir, task: 'one', title: 'One' }, defaultSettings(), detections)).settled;
    expect(first.sessionId).toBeTruthy();
    const second = await (await service.start({ chatId: 'c', chatFolder: dir, task: 'two', title: 'Two' }, defaultSettings(), detections)).settled;
    expect(second.resumed).toBe(first.sessionId);
    const fresh = await (await service.start({ chatId: 'c', chatFolder: dir, task: 'three', title: 'Three', newSession: true }, defaultSettings(), detections)).settled;
    expect(fresh.resumed).toBeUndefined();
    const other = await (await service.start({ chatId: 'other', chatFolder: dir, task: 'four', title: 'Four' }, defaultSettings(), detections)).settled;
    expect(other.resumed).toBeUndefined();
    const runs = fake.runs().filter(entry => entry.harness === 'claude');
    expect(runs[1]!.argv).toContain('--resume');
    expect(runs[2]!.argv).not.toContain('--resume');
  });

  test('a second delegation into a busy folder is refused, never queued; a worktree runs beside it', async () => {
    const { service } = setup({ FAKE_SCENARIO: 'hang' });
    const dir = repo();
    const first = await service.start({ chatId: 'c', chatFolder: dir, task: 'long', title: 'Long job' }, defaultSettings(), detections);
    const refused = service.start({ chatId: 'c', chatFolder: dir, task: 'more', title: 'Second', harness: 'claude' }, defaultSettings(), { ...detections, claude: { ...ready('claude'), usable: false } }, {}, undefined);
    await expect(refused).rejects.toMatchObject({ code: 'harness_unavailable' });
    const busy = service.start({ chatId: 'c', chatFolder: dir, task: 'more', title: 'Second' }, defaultSettings(), detections);
    await expect(busy).rejects.toMatchObject({ code: 'folder_busy', message: expect.stringContaining('"Long job"') });
    const beside = await service.start({ chatId: 'c', chatFolder: dir, task: 'more', title: 'Second', worktree: 'second try' }, defaultSettings(), detections);
    expect(beside.record.folder).toBe(join(`${dir}-worktrees`, 'second-try'));
    expect(beside.record.worktree).toMatchObject({ branch: 'geode/second-try', created: true });
    expect(service.running().map(item => item.title).sort()).toEqual(['Long job', 'Second']);
    expect(service.stop(first.record.id)).toBe(true);
    expect(service.stop(beside.record.id)).toBe(true);
    expect((await first.settled).status).toBe('cancelled');
    expect((await beside.settled).status).toBe('cancelled');
    expect(service.running()).toEqual([]);
  }, 30_000);

  test('worktree by default, an existing worktree path, and refusal of foreign paths', async () => {
    const { service } = setup();
    const dir = repo();
    const settings = defaultSettings();
    settings.worktrees.byDefault = true;
    settings.worktrees.branchPrefix = 'agents/';
    const auto = await (await service.start({ chatId: 'c', chatFolder: dir, task: 'x', title: 'Fix the parser' }, settings, detections)).settled;
    expect(auto.worktree?.branch).toMatch(/^agents\/fix-the-parser-/);
    const reuse = await (await service.start({ chatId: 'c', chatFolder: dir, task: 'y', title: 'Again', worktree: auto.folder }, settings, detections)).settled;
    expect(reuse.folder).toBe(auto.folder);
    const inFolder = await (await service.start({ chatId: 'c', chatFolder: dir, task: 'z', title: 'Here', worktree: 'none' }, settings, detections)).settled;
    expect(inFolder.folder).toBe(dir);
    await expect(service.start({ chatId: 'c', chatFolder: dir, task: 'z', title: 'Elsewhere', worktree: repo() }, settings, detections)).rejects.toMatchObject({ code: 'unknown_worktree' });
  });

  test('no harness means Geode codes itself; bad input is refused before anything runs', async () => {
    const { fake, service } = setup();
    const dir = repo();
    const none = { ...defaultSettings(), defaultHarness: 'none' as const };
    await expect(service.start({ chatId: 'c', chatFolder: dir, task: 'x', title: 'X' }, none, detections)).rejects.toMatchObject({ code: 'no_harness', message: expect.stringContaining('Do the work yourself') });
    const missing = { claude: { ...ready('claude'), usable: false }, codex: { ...ready('codex'), usable: false }, agy: { ...ready('agy'), usable: false }, pi: { ...ready('pi'), usable: false } };
    await expect(service.start({ chatId: 'c', chatFolder: dir, task: 'x', title: 'X' }, defaultSettings(), missing)).rejects.toMatchObject({ code: 'no_harness' });
    await expect(service.start({ chatId: 'c', chatFolder: dir, task: ' ', title: 'X' }, defaultSettings(), detections)).rejects.toMatchObject({ code: 'invalid_task' });
    await expect(service.start({ chatId: 'c', chatFolder: dir, task: 'x', title: 'x'.repeat(121) }, defaultSettings(), detections)).rejects.toMatchObject({ code: 'invalid_title' });
    expect(fake.runs()).toEqual([]);
    expect(await service.list()).toEqual([]);
  });

  test('restart marks unknown outcomes interrupted without replay; shutdown interrupts live runs', async () => {
    const kv = memoryKV();
    await kv.set('delegation:dabcdef0001', { id: 'dabcdef0001', chatId: 'c', harness: 'codex', title: 'Old', task: 't', folder: '/tmp', root: null, status: 'running', startedAt: 1 });
    const fake = fakeHarnesses();
    const service = new DelegationService(kv, { env: fake.with({ FAKE_SCENARIO: 'hang' }) });
    expect(await service.recover()).toBe(1);
    expect(await service.get('dabcdef0001')).toMatchObject({ status: 'interrupted', error: { code: 'interrupted' } });
    expect(fake.runs()).toEqual([]);
    const live = await service.start({ chatId: 'c', chatFolder: repo(), task: 'x', title: 'Live' }, defaultSettings(), detections);
    await service.stopAll();
    expect((await live.settled).status).toBe('interrupted');
    expect((await service.get(live.record.id))?.status).toBe('interrupted');
  }, 30_000);
});

describe('code tools (marked scope)', () => {
  const toolSetup = (ownerRequest?: (chatId: string) => Promise<string | undefined>) => {
    const { fake, kv, service } = setup({ FAKE_WRITE: 'hello.txt=hi\\n' });
    const harnesses = new HarnessStatusCache(60_000, async () => detections, async () => []);
    const jobs = fakeJobs();
    const tools = codeTools(() => ({ kv, delegations: service, harnesses, jobs: () => jobs.api, ...(ownerRequest ? { ownerRequest } : {}) }));
    const dir = repo();
    const call = (name: string, args: Record<string, unknown>, chatId = 'chat-a') => tools[name]!.handler({ name, args, callId: crypto.randomUUID(), chat: { id: chatId, folder: dir } }, new AbortController().signal, async () => {}, {} as never);
    return { fake, kv, service, tools, dir, call, jobs };
  };

  test('every tool is marked-scope with honest permission metadata', () => {
    const { tools } = toolSetup();
    expect(Object.keys(tools).sort()).toEqual(['delegate', 'delegation_status', 'delegation_stop', 'git_status', 'worktree']);
    for (const tool of Object.values(tools)) expect(tool.scope).toBe('marked');
    expect(tools.git_status!.metadata.readOnly).toBe(true);
    expect(tools.delegation_status!.metadata.readOnly).toBe(true);
    expect(tools.delegate!.metadata).toMatchObject({ readOnly: false, scope: { kind: 'template', label: expect.stringContaining('acts under its own permission rules') } });
    expect(tools.worktree!.metadata.readOnly).toBe(false);
    expect(tools.delegation_stop!.metadata.readOnly).toBe(false);
  });

  test('delegate settles at once with a handle; status reads the bounded result for this chat only', async () => {
    const { call, service, jobs } = toolSetup();
    const started = await call('delegate', { task: 'Create hello.txt', title: 'Hello file' });
    expect(started.error).toBeUndefined();
    const id = /Started delegation (d[a-z0-9]+)/.exec(started.text)![1]!;
    expect(started.text).toContain('own permission rules');
    await waitFor(() => service.running().length === 0, 15_000);
    for (let tries = 0; (await service.get(id))?.status !== 'completed' && tries < 200; tries++) await Bun.sleep(25);
    const status = await call('delegation_status', { id });
    expect(status.text).toContain('"Hello file" (Claude Code)');
    expect(status.text).toContain('Changed files (1): hello.txt');
    // Harness-first: the result asks Geode to relay it, not to re-review it by default.
    expect(status.text).toContain('Relay this to the owner in at most three sentences');
    expect((await service.get(id))?.jobId).toBe('job-1');
    expect(jobs.records.get('job-1')?.status).toBe('completed');
    expect(jobs.completions).toEqual(['job-1']);
    expect((await call('delegation_status', { id }, 'chat-b'))).toMatchObject({ error: true, errorCode: 'unknown_delegation' });
    expect((await call('delegation_stop', { id }, 'chat-b'))).toMatchObject({ error: true, errorCode: 'unknown_delegation' });
    expect((await call('delegation_status', {})).text).toContain(`${id} "Hello file" (Claude Code): completed`);
    expect((await call('delegate', { task: 'x', title: 'Y', harness: 'gemini' }))).toMatchObject({ error: true, errorCode: 'invalid_arguments' });
  });

  test('delegate model and effort: argument, then configured value, then the CLI default', async () => {
    const { call, kv, service, fake } = toolSetup();
    const flags = (index: number) => { const argv = fake.runs()[index]!.argv; const value = (name: string) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined; return { model: value('--model'), effort: value('--effort') }; };
    const run = async (args: Record<string, unknown>) => {
      expect((await call('delegate', { task: 'x', title: 'T', newSession: true, ...args })).error).toBeUndefined();
      await waitFor(() => service.running().length === 0, 15_000);
    };
    await run({});
    expect(flags(0)).toEqual({ model: undefined, effort: undefined });
    const settings = defaultSettings();
    Object.assign(settings.harnesses.claude, { model: 'sonnet', effort: 'low' });
    await kv.set('settings', settings);
    await run({});
    expect(flags(1)).toEqual({ model: 'sonnet', effort: 'low' });
    await run({ model: 'opus', effort: 'max' });
    expect(flags(2)).toEqual({ model: 'opus', effort: 'max' });
    await run({ effort: 'high' });
    expect(flags(3)).toEqual({ model: 'sonnet', effort: 'high' });
    expect((await service.list())[0]).toMatchObject({ model: 'sonnet', effort: 'high' });
    // Codex accepts `ultra`; the codex adapter receives the override.
    await run({ harness: 'codex', model: 'gpt-6-astra', effort: 'ultra' });
    expect(fake.runs()[4]!.argv).toEqual(expect.arrayContaining(['-m', 'gpt-6-astra', '-c', "model_reasoning_effort='ultra'"]));
  });

  test('delegate refuses a model or effort the chosen harness rejects before anything starts', async () => {
    const { call, service, fake, jobs } = toolSetup();
    expect(await call('delegate', { task: 'x', title: 'T', effort: 'ultra' })).toMatchObject({ error: true, errorCode: 'invalid_arguments', text: expect.stringContaining('Claude Code effort must be one of') });
    expect(await call('delegate', { task: 'x', title: 'T', harness: 'pi', effort: 'ultra' })).toMatchObject({ error: true, errorCode: 'invalid_arguments' });
    expect(await call('delegate', { task: 'x', title: 'T', harness: 'agy', model: 'bad model' })).toMatchObject({ error: true, errorCode: 'invalid_arguments', text: expect.stringContaining('Antigravity model') });
    expect(await call('delegate', { task: 'x', title: 'T', model: 'x'.repeat(201) })).toMatchObject({ error: true, errorCode: 'invalid_arguments' });
    expect(fake.runs()).toEqual([]);
    expect(await service.list()).toEqual([]);
    expect(jobs.records.size).toBe(0);
  });

  test('delegate without a task forwards the owner\'s latest message verbatim, plus optional context', async () => {
    const asked: string[] = [];
    const { call, service, fake } = toolSetup(async chatId => { asked.push(chatId); return 'Create hello.txt containing hi.\nDo not run the full test tiers.'; });
    const started = await call('delegate', { title: 'Hello file', context: 'The owner prefers LF endings.' });
    expect(started.error).toBeUndefined();
    expect(asked).toEqual(['chat-a']);
    await waitFor(() => service.running().length === 0, 15_000);
    expect(fake.runs()[0]!.stdin).toBe('Create hello.txt containing hi.\nDo not run the full test tiers.\n\nContext from Geode: The owner prefers LF endings.');
  });

  test('delegate without a task refuses when the owner message cannot be forwarded as it is', async () => {
    const { call, fake } = toolSetup(async () => undefined);
    expect(await call('delegate', { title: 'Hello file' })).toMatchObject({ error: true, errorCode: 'task_required' });
    expect(fake.runs()).toEqual([]);
  });

  test('git_status and worktree act only on the chat folder and its worktrees', async () => {
    const { call, dir } = toolSetup();
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    const status = await call('git_status', {});
    expect(status.text).toContain('Git: branch main, no upstream.');
    expect(status.text).toContain('- a.txt (untracked, +1 −0)');
    const created = await call('worktree', { operation: 'create', name: 'Try it' });
    expect(created.text).toContain('branch geode/try-it');
    const path = join(`${dir}-worktrees`, 'try-it');
    expect(existsSync(path)).toBe(true);
    expect((await call('git_status', { worktree: path })).text).toContain(`Folder: ${path}`);
    expect((await call('git_status', { worktree: repo() }))).toMatchObject({ error: true, errorCode: 'unknown_worktree' });
    expect((await call('git_status', {})).text).toContain('Worktrees:');
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'a');
    const cleanup = await call('worktree', { operation: 'cleanup' });
    expect(cleanup.text).toContain('Removed 1:');
    expect(existsSync(path)).toBe(false);
  });
});

describe('per-turn notes (D5)', () => {
  test('only code chats get bounded notes; completed outcomes belong to core jobs', async () => {
    const { kv, service } = setup();
    const harnesses = new HarnessStatusCache(60_000, async () => detections, async () => []);
    const dir = repo();
    const deps = { kv, harnesses, delegations: service, shardId: 'code' };
    const input = (marks?: string[], maxChars = 16_000) => ({ chat: { id: 'c1', folder: dir, ...(marks ? { marks } : {}) }, run: {}, budget: { maxChars } });
    expect(await codeContext(input(), deps)).toEqual([]);
    expect(await codeContext(input(['other']), deps)).toEqual([]);
    const notes = await codeContext(input(['code']), deps);
    expect(notes.map(note => note.id)).toEqual(['harnesses', 'git']);
    expect(notes[0]!.text).toContain('Default harness: Claude Code 1.0.0 (harness default).');
    expect(notes[1]!.text).toBe('Git: branch main, no upstream.\nWorking tree clean.');
    const done = await (await service.start({ chatId: 'c1', chatFolder: dir, task: 'x', title: 'Done job' }, defaultSettings(), detections)).settled;
    const later = await codeContext(input(['code']), deps);
    expect(later.find(note => note.id === 'delegations')).toBeUndefined();
    expect((await codeContext(input(['code']), deps)).find(note => note.id === 'delegations')).toBeUndefined();
    for (let index = 0; index < 400; index++) writeFileSync(join(dir, `file-${index}.txt`), 'x\n');
    const small = await codeContext(input(['code'], 1_000), deps);
    for (const note of small) expect(note.text.length).toBeLessThanOrEqual(600);
    // A folder that is not a repository gets no git note.
    const plain = await codeContext({ ...input(['code']), chat: { id: 'c2', folder: '/', marks: ['code'] } }, deps);
    expect(plain.map(note => note.id)).toEqual(['harnesses']);
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('hello\n');
  });

  test('orchestrator instructions reach marked chats only, and only when set', async () => {
    const { kv, service } = setup();
    const harnesses = new HarnessStatusCache(60_000, async () => detections, async () => []);
    const deps = { kv, harnesses, delegations: service, shardId: 'code' };
    const input = (marks?: string[]) => ({ chat: { id: 'c1', folder: '/', ...(marks ? { marks } : {}) }, run: {}, budget: { maxChars: 16_000 } });
    await kv.set('settings', { ...defaultSettings(), instructions: '   ' });
    expect((await codeContext(input(['code']), deps)).map(note => note.id)).toEqual(['harnesses']);
    await kv.set('settings', { ...defaultSettings(), instructions: 'Use codex gpt-6-astra for major tasks.' });
    expect(await codeContext(input(), deps)).toEqual([]);
    expect(await codeContext(input(['other']), deps)).toEqual([]);
    const notes = await codeContext(input(['code']), deps);
    expect(notes.find(note => note.id === 'orchestrator-instructions')).toEqual({
      id: 'orchestrator-instructions', label: 'Code Mode: orchestrator instructions', quietRemoval: true,
      text: "The owner's orchestrator instructions:\nUse codex gpt-6-astra for major tasks.",
    });
  });
});
