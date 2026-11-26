// Real-server journeys: the built Geode at GEODE_CHECKOUT runs this repository's committed HEAD as a
// Native Shard, with fake harness CLIs set as binary overrides (no real harness ever runs).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { GeodeFixture, TestModelRequest, TestModelTurn } from '@geode/shard-sdk/testing';
import { CODING_PROMPT } from '../server/prompt';
import { defaultSettings } from '../server/settings';
import { alive, cleanupTemps, fakeExecutablePath, git, repo, tempDir, writeFakeExecutable } from './helpers';

const { startGeode } = await import(pathToFileURL(join(process.env.GEODE_CHECKOUT!, 'dist/sdk/testing.js')).href);
const CHECKOUT = process.env.GEODE_CHECKOUT!;
const ROOT = resolve(import.meta.dir, '..');
type ServerFixture = Pick<GeodeFixture, 'owner' | 'model' | 'chats' | 'route'>;
const FAKE = join(import.meta.dir, 'fakes', 'fake-cli.ts');

type Page = Awaited<ReturnType<GeodeFixture['render']>>;
let geode: GeodeFixture;
let bin: string;
afterAll(async () => { await geode?.stop(); cleanupTemps(); });

/** Fake CLIs as absolute binary overrides; `vars` are baked into the wrappers. */
function wrappers(vars: Record<string, string>) {
  bin ??= tempDir('code-mode-journey-bin-');
  for (const harness of ['claude', 'codex', 'agy', 'pi']) writeFakeExecutable(bin, harness, FAKE, harness, vars);
}

async function route<T = any>(path: string, init?: RequestInit & { json?: unknown }, fixture: ServerFixture = geode): Promise<{ status: number; body: T; headers: Headers }> {
  const response = await fixture.route('code', path, init?.json === undefined ? init : { ...init, method: init.method ?? 'POST', headers: { 'content-type': 'application/json', ...(init.headers ?? {}) }, body: JSON.stringify(init.json) });
  return { status: response.status, body: await response.json() as T, headers: response.headers };
}

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean, what: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value: T;
  do { value = await read(); if (ready(value)) return value; await Bun.sleep(100); } while (Date.now() < deadline);
  throw new Error(`${what} did not happen: ${JSON.stringify(value!).slice(0, 2000)}`);
}

const createChat = async (title: string, folder: string, marks?: string[], fixture: ServerFixture = geode) =>
  (await fixture.owner.action<{ chatId: string }>({ type: 'create', title, folder, permissionMode: 'yolo', ...(marks ? { marks } : {}) })).chatId;
const texts = (request: TestModelRequest) => request.messages.map(message => message.text).join('\n');
const toolNames = (request: TestModelRequest) => request.tools.map(tool => tool.name);

type Job = {
  id: string; shardId: string; chatId: string; callId: string; title: string; status: string; background: boolean;
  progress?: { text: string; data?: { filesTouched: number } }; reason?: string;
  result?: { text: string; data?: { sessionId?: string; delegationId?: string; filesTouched?: { path: string; source: string; confidence: string }[] } };
};
type ChatView = {
  chat: { revision: number; run?: { id: string; status: string; phase: string; error?: string } };
  messages: { role: string; text: string; results?: { callId: string; status?: string; text: string; error?: boolean; jobIds?: string[] }[] }[];
};
const chatView = (id: string, fixture: ServerFixture = geode) => fixture.owner.json<ChatView>(`/api/chats/${id}`);
const jobs = async (id: string, fixture: ServerFixture = geode) => (await fixture.owner.json<{ jobs: Job[] }>(`/api/owner/chats/${id}/jobs`)).jobs;
const jobNotes = (request: TestModelRequest) => request.messages.filter(message => /^\[Geode state update/.test(message.text)).map(message => message.text).join('\n');
const delegateCall = (title: string) => ({ id: crypto.randomUUID(), name: 'shard_code__delegate', arguments: { task: `Create hello.txt for ${title}`, title, harness: 'claude' } });

/** A local fake with an explicit release gate and a real descendant; never change the shared fake CLIs. */
function gatedHarness() {
  wrappers({ FAKE_WRITE: 'hello.txt=hi\\n' });
  const control = tempDir('code-mode-job-gate-');
  const script = join(control, 'claude.ts');
  writeFileSync(script, `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const args = process.argv.slice(3), root = ${JSON.stringify(control)};
if (args[0] === '--version' || args.includes('auth')) await import(${JSON.stringify(FAKE)});
else {
  const stdin = await new Response(Bun.stdin).text();
  const flag = name => args[args.indexOf(name) + 1];
  const session = args.includes('--resume') ? flag('--resume') : flag('--session-id');
  appendFileSync(root + '/calls', JSON.stringify({ args, stdin, session }) + '\\n');
  const jsonEscape = value => JSON.stringify(value).slice(1, -1);
  const cwdSlash = jsonEscape(process.cwd() + ${JSON.stringify(sep)}), cwd = jsonEscape(process.cwd());
  const lines = readFileSync(${JSON.stringify(join(import.meta.dir, 'fixtures/claude/start.jsonl'))}, 'utf8').trim().split('\\n')
    .map(line => line.replaceAll('{{cwd}}/', cwdSlash).replaceAll('{{cwd}}', cwd).replaceAll('{{session}}', session));
  const out = value => console.log(typeof value === 'string' ? value : JSON.stringify(value));
  out(lines[0]);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  child.unref();
  writeFileSync(root + '/pids', JSON.stringify([process.pid, child.pid]));
  let progress = '';
  while (!existsSync(root + '/release')) {
    const next = existsSync(root + '/progress') ? readFileSync(root + '/progress', 'utf8') : 'Inspecting the repository';
    if (next !== progress) { progress = next; out({ type: 'assistant', message: { content: [{ type: 'text', text: progress }] } }); }
    await Bun.sleep(25);
  }
  writeFileSync('hello.txt', 'hi\\n');
  for (const line of lines.slice(1, -1)) out(line);
  const result = JSON.parse(lines.at(-1)); result.result = 'Journey job finished; hello.txt contains hi.'; out(result);
}
`);
  writeFakeExecutable(bin, 'claude', script, 'claude');
  return {
    release: () => writeFileSync(join(control, 'release'), 'yes'),
    progress: (text: string) => writeFileSync(join(control, 'progress'), text),
    pids: () => existsSync(join(control, 'pids')) ? JSON.parse(readFileSync(join(control, 'pids'), 'utf8')) as number[] : [],
    calls: () => existsSync(join(control, 'calls')) ? readFileSync(join(control, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; session: string }) : [],
  };
}

async function waitingJob(chatId: string, callId: string, fixture: ServerFixture = geode) {
  const view = await until(() => chatView(chatId, fixture), value => value.chat.run?.phase === 'waiting for jobs', 'the run waiting for its delegation');
  const result = view.messages.flatMap(message => message.results ?? []).find(item => item.callId === callId)!;
  expect(result).toMatchObject({ status: 'complete' });
  expect(result.error).toBeUndefined();
  expect(result.text).toContain('Started delegation');
  expect(result.jobIds).toHaveLength(1);
  const job = (await jobs(chatId, fixture)).find(item => item.id === result.jobIds![0])!;
  expect(job).toMatchObject({ shardId: 'code', chatId, callId, status: 'running', background: false });
  expect(result.text).toContain(`(job ${job.id})`);
  expect(view.chat.run?.status).toBe('running');
  return { job, runId: view.chat.run!.id };
}

async function expectTreeStopped(fake: ReturnType<typeof gatedHarness>) {
  const pids = fake.pids();
  expect(pids).toHaveLength(2);
  await until(async () => pids.every(pid => !alive(pid)), Boolean, 'the fake CLI and its descendant to stop');
}

let project: string;
beforeAll(async () => {
  wrappers({ FAKE_WRITE: 'hello.txt=hi\\n' });
  geode = await startGeode({ shards: [{ path: ROOT, trust: 'native' }] });
  const settings = defaultSettings();
  for (const id of ['claude', 'codex', 'agy', 'pi'] as const) settings.harnesses[id].binaryPath = fakeExecutablePath(bin, id);
  expect((await route('/settings/code', { method: 'PUT', json: settings })).status).toBe(200);
  project = repo({ 'README.md': '# Demo\n', 'src/app.ts': 'export const answer = 42;\n' });
}, 180_000);

describe('marked scope', () => {
  test('the coding prompt, tools and notes reach code chats only; an unmarked chat sees nothing from Code Mode', async () => {
    const marked = await createChat('Code chat', project, ['code']);
    const plain = await createChat('Plain chat', project);
    await geode.model.script('Ready.');
    await geode.chats.send(marked, 'What is in this repository?');
    await geode.chats.wait(marked);
    await geode.chats.send(plain, 'What is in this repository?');
    await geode.chats.wait(plain);
    const requests = await geode.model.requests();
    expect(requests).toHaveLength(2);
    const [code, chat] = requests as [TestModelRequest, TestModelRequest];
    expect(code.system).toContain(CODING_PROMPT.slice(0, 80));
    // Shard tools are offered as contextual signatures (and through discovery), not in the fixed tools[].
    const offered = `${code.system}\n${texts(code)}\n${toolNames(code).join(' ')}`;
    for (const name of ['delegate', 'git_status']) expect(offered).toContain(`shard_code__${name}`);
    expect(texts(code)).toContain('Git: branch main, no upstream.');
    expect(texts(code)).toMatch(/Default harness: Claude Code|Harness availability is still being checked/);
    // Core may list Code Mode among installable Natives; the Shard's own section must stay out.
    // focusedContext: code chats carry Geode's focused core context; ordinary chats keep the full one.
    expect(code.system).not.toContain('Available to install (Native Shards)');
    expect(code.system).not.toContain('Capability overview (Built-ins and installed plugins');
    expect(chat.system).toContain('Capability overview (Built-ins and installed plugins');
    expect(chat.system).not.toContain('[Shard code: Code Mode]');
    expect(chat.system).not.toContain('You are in Code Mode');
    expect(`${chat.system}\n${texts(chat)}\n${toolNames(chat).join(' ')}`).not.toContain('shard_code__');
    expect(texts(chat)).not.toContain('Git: branch');
    expect(texts(chat)).not.toContain('harness');
    // A scoped tool cannot be dispatched in an unmarked chat.
    const refused = await geode.callTool('shard_code__git_status', {});
    expect(refused).toMatchObject({ error: true, errorCode: 'chat_mark_required' });
  }, 60_000);

  test('a marking request names only this Shard; other marks are refused', async () => {
    await expect(geode.owner.action({ type: 'create', title: 'Bad', marks: ['browser'] })).rejects.toThrow(/chat_mark_unavailable|409/);
    await expect(geode.owner.action({ type: 'create', title: 'Bad', marks: ['Not An Id'] })).rejects.toThrow(/invalid_chat_mark|400/);
  });
});

describe('delegation and git flows through the real server', () => {
  test('D3: delegate returns its job immediately; the run waits, reviews completion and resumes the harness on follow-up', async () => {
    const fake = gatedHarness();
    const chatId = await createChat('Review a background delegation', repo(), ['code']);
    try {
      const call = delegateCall('Background greeting');
      await geode.model.script([call], 'The harness is still working.', 'I reviewed the completed greeting.');
      await geode.chats.send(chatId, 'Delegate the greeting and review its result.');
      const { job, runId } = await waitingJob(chatId, call.id);
      const progress = await until(async () => (await jobs(chatId))[0], value => value?.progress?.text.includes('Inspecting the repository') ?? false, 'live job progress');
      expect(progress.progress?.data?.filesTouched).toBe(0);
      const waiting = await geode.model.requests();
      expect(waiting).toHaveLength(2);
      expect(jobNotes(waiting[1]!)).toContain(`"${job.title}" running`);
      expect(jobNotes(waiting[1]!)).not.toContain('Journey job finished');
      expect(fake.pids().every(alive)).toBe(true);

      fake.release();
      await geode.chats.wait(chatId);
      const completed = (await jobs(chatId))[0]!;
      expect(structuredClone(completed)).toMatchObject({ id: job.id, status: 'completed', result: { data: { delegationId: expect.any(String), sessionId: expect.any(String) } } });
      expect(completed.result?.text).toContain('Journey job finished');
      expect(completed.result?.data?.filesTouched).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'hello.txt', source: expect.any(String), confidence: 'reported' })]));
      const reviewed = await chatView(chatId);
      expect(reviewed.chat.run).toMatchObject({ id: runId, status: 'completed' });
      expect(reviewed.messages.at(-1)?.text).toBe('I reviewed the completed greeting.');
      const requests = await geode.model.requests();
      expect(requests).toHaveLength(3);
      expect(jobNotes(requests[2]!)).toContain(`"${job.title}" completed`);
      expect(jobNotes(requests[2]!)).toContain('Journey job finished');
      await expectTreeStopped(fake);

      const followup = delegateCall('Extend the greeting');
      await geode.model.script([followup], 'I reviewed the follow-up.');
      await geode.chats.send(chatId, 'Continue with the same harness session.');
      const view = await geode.chats.wait(chatId);
      expect(view.messages.flatMap(message => message.results ?? []).find(item => item.callId === followup.id)?.text).toContain("continuing this chat's previous session");
      const calls = fake.calls();
      expect(calls).toHaveLength(2);
      expect(calls[1]!.args).toContain('--resume');
      expect(calls[1]!.session).toBe(calls[0]!.session);
      expect(completed.result?.data?.sessionId).toBe(calls[1]!.session);
      expect((await jobs(chatId)).every(item => item.status === 'completed')).toBe(true);
      await expectTreeStopped(fake);
    } finally {
      await geode.owner.action({ type: 'stop', chatId });
      wrappers({ FAKE_WRITE: 'hello.txt=hi\\n' });
    }
  }, 60_000);

  test('D3: a completion wakes an idle failed chat and the wake reviews the job under foreground authority', async () => {
    const fake = gatedHarness();
    const chatId = await createChat('Wake after provider failure', repo(), ['code']);
    try {
      // The serialized fixture also replays provider events. A malformed done event injects
      // a nonretryable provider failure after delegate settles, leaving the chat idle.
      const call = delegateCall('Idle greeting');
      await geode.model.script([call], [{ type: 'done', calls: null }] as unknown as TestModelTurn);
      await geode.chats.send(chatId, 'Delegate, then recover from a provider failure.');
      await geode.chats.wait(chatId);
      const idle = await chatView(chatId);
      expect(idle.chat.run?.status).toBe('failed');
      const job = (await jobs(chatId))[0]!;
      expect(job).toMatchObject({ status: 'running', background: false });
      expect(fake.pids().every(alive)).toBe(true);
      await geode.model.script('I reviewed the result after waking.');
      fake.release();
      const wake = await until(() => chatView(chatId), value => value.chat.run?.id !== idle.chat.run?.id && value.chat.run?.status === 'completed', 'the idle chat wake');
      expect(wake.messages.at(-1)?.text).toBe('I reviewed the result after waking.');
      const requests = await geode.model.requests();
      expect(requests).toHaveLength(1);
      expect(jobNotes(requests[0]!)).toContain(`"${job.title}" completed`);
      expect(jobNotes(requests[0]!)).toContain('Journey job finished');
      expect(requests[0]!.system).toContain(CODING_PROMPT.slice(0, 80));
      expect((await jobs(chatId))[0]).toMatchObject({ id: job.id, status: 'completed', background: false });
      await expectTreeStopped(fake);
    } finally {
      await geode.owner.action({ type: 'stop', chatId });
      wrappers({ FAKE_WRITE: 'hello.txt=hi\\n' });
    }
  }, 60_000);

  test('delegate in a code chat → attributed diff → commit → push; git routes refuse foreign chats', async () => {
    const remote = tempDir('code-mode-journey-remote-');
    git(remote, 'init', '-q', '--bare');
    git(project, 'remote', 'add', 'origin', remote);
    const chatId = await createChat('Add a greeting', project, ['code']);
    const callId = crypto.randomUUID();
    await geode.model.script([{ id: callId, name: 'shard_code__delegate', arguments: { task: 'Create hello.txt containing hi', title: 'Greeting file' } }], 'Delegated.');
    await geode.chats.send(chatId, 'Add a greeting file.');
    const view = await geode.chats.wait(chatId);
    const result = view.messages.flatMap(message => message.results ?? []).find(item => item.callId === callId)!;
    expect(result.error).toBeUndefined();
    expect(result.text).toContain('Started delegation');
    const done = await until(() => route<{ delegations: { status: string; title: string; files: number }[] }>(`/delegations?chat=${chatId}`), value => value.body.delegations[0]?.status === 'completed', 'the delegation');
    expect(done.body.delegations[0]).toMatchObject({ title: 'Greeting file', files: 1 });
    const summary = await route(`/git?chat=${chatId}`);
    expect(summary.body.files).toEqual([expect.objectContaining({ path: 'hello.txt', delegation: expect.objectContaining({ title: 'Greeting file', harness: 'claude', changedSince: false }) })]);
    expect((await route(`/git?chat=unknown-chat`)).status).toBe(404);
    expect((await route(`/git?chat=${encodeURIComponent('../x')}`)).status).toBe(400);
    expect((await route('/git/commit', { json: { chat: chatId, message: 'Add greeting' } })).body.result.files).toBe(1);
    expect((await route('/git/push', { json: { chat: chatId } })).body.result.upstream).toBe('origin/main');
    expect(git(remote, 'log', '-1', '--format=%s', 'main').trim()).toBe('Add greeting');
    // The follow-up turn sees the finished delegation in its notes.
    await geode.model.script('Reviewed.');
    await geode.chats.send(chatId, 'Is it done?');
    await geode.chats.wait(chatId);
    const [latest] = (await geode.model.requests()).slice(-1) as [TestModelRequest];
    expect(texts(latest)).toContain('"Greeting file"');
  }, 90_000);

  test('deleting a code chat stops its running delegation (lifecycle)', async () => {
    wrappers({ FAKE_SCENARIO: 'hang' });
    const folder = repo();
    const chatId = await createChat('Long running', folder, ['code']);
    const callId = crypto.randomUUID();
    await geode.model.script([{ id: callId, name: 'shard_code__delegate', arguments: { task: 'Work for a long time', title: 'Long work' } }], 'Started.');
    await geode.chats.send(chatId, 'Do the long thing.');
    await waitingJob(chatId, callId);
    const running = await until(() => route<{ delegations: { id: string; status: string; progress?: string }[] }>(`/delegations?chat=${chatId}`), value => value.body.delegations[0]?.status === 'running', 'the running delegation');
    const id = running.body.delegations[0]!.id;
    const chat = await geode.owner.json<{ chat: { revision: number } }>(`/api/chats/${chatId}`);
    await geode.owner.action({ type: 'delete', chatId, revision: chat.chat.revision, confirmed: true });
    const all = await until(() => route<{ delegations: { id: string; status: string }[] }>('/delegations'), value => value.body.delegations.find(item => item.id === id)?.status === 'cancelled', 'the stopped delegation');
    expect(all.body.delegations.find(item => item.id === id)!.status).toBe('cancelled');
    wrappers({ FAKE_WRITE: 'hello.txt=hi\\n' });
  }, 60_000);

  test('settings validation and revisions on the shared route', async () => {
    const first = await route('/settings/code');
    const base = first.headers.get('x-code-settings-revision')!;
    expect(base).toMatch(/^[0-9a-f]{32}$/);
    expect((await route('/settings/code', { method: 'PUT', json: { ...first.body, defaultHarness: 'gemini' } })).status).toBe(400);
    expect((await route(`/settings/code?base=${base}`, { method: 'PUT', json: { ...first.body, indicators: { ...first.body.indicators, usage: false } } })).status).toBe(200);
    const stale = await route(`/settings/code?base=${base}`, { method: 'PUT', json: first.body });
    expect(stale).toMatchObject({ status: 409, body: { code: 'shard_settings_changed' } });
    expect((await route('/settings/code', { method: 'PUT', json: first.body })).status).toBe(200);
  });
});


describe('the Code Mode interface in WebKit', () => {
  const screens = process.env.CODE_MODE_SCREENS ?? join(tempDir('code-mode-screens-'), 'screens');
  mkdirSync(screens, { recursive: true });
  const shot = async (page: Page, name: string, locator?: ReturnType<Page['locator']>) => {
    await page.waitForTimeout(150);
    await (locator ?? page).screenshot({ path: join(screens, `${name}.png`), animations: 'disabled' });
  };
  const chats = () => geode.owner.json<{ id: string; title: string; marks?: string[]; folder: string }[]>('/api/chats');
  const theme = async (page: Page, value: 'light' | 'dark') => {
    const bootstrap = await geode.owner.json<{ settings: Record<string, unknown> }>('/api/bootstrap');
    await geode.owner.action({ type: 'settings', settings: { ...bootstrap.settings, theme: value } });
    await page.waitForFunction((name: string) => document.documentElement.dataset.theme === name, value);
  };

  test('D3: the reply job card shows live progress and completion; owner Stop and chat Stop cancel the whole fake CLI tree', async () => {
    const page = await geode.render({ viewport: { width: 1440, height: 900 } });
    const capture = async (name: string, card: ReturnType<Page['locator']>) => {
      for (const color of ['dark', 'light'] as const) {
        await theme(page, color);
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
          await card.scrollIntoViewIfNeeded();
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
          expect(await card.evaluate(element => {
            const box = element.getBoundingClientRect();
            return box.left >= 0 && box.right <= innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1;
          })).toBe(true);
          await shot(page, `job-${name}-${color}-${width}`);
        }
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await theme(page, 'dark');
    };
    for (const outcome of ['completed', 'owner-stop', 'chat-stop'] as const) {
      const fake = gatedHarness();
      const folder = repo();
      const chatId = await createChat(`Job card ${outcome}`, folder, ['code']);
      try {
        const call = delegateCall(`Greeting ${outcome}`);
        await geode.model.script([call], 'I am waiting for the harness.', 'I reviewed the job outcome.');
        await geode.chats.send(chatId, 'Show this delegation in the reply.');
        const { job } = await waitingJob(chatId, call.id);
        await page.locator(`[data-chat-id="${chatId}"]`).first().click();
        const card = page.locator(`li[data-part="chat.job-card"][data-job-id="${job.id}"]`);
        await card.getByText('Running', { exact: true }).waitFor();
        expect(await card.getAttribute('data-shard-id')).toBe('code');
        expect(await card.locator('..').evaluate(element => element.tagName)).toBe('UL');
        await card.getByText('Inspecting the repository', { exact: false }).first().waitFor();
        fake.progress('Checking the greeting before review');
        await card.getByText('Checking the greeting before review', { exact: false }).first().waitFor();
        const elapsed = card.locator('summary').getByText(/^\d+s$/);
        const before = await elapsed.textContent();
        await until(() => elapsed.textContent(), value => value !== before, 'the job elapsed time to tick');
        expect(fake.pids().every(alive)).toBe(true);
        if (outcome === 'completed') {
          await capture('running', card);
          await page.reload();
          await card.getByText('Running', { exact: true }).waitFor();
          await card.getByText('Checking the greeting before review', { exact: false }).first().waitFor();
          fake.release();
          await geode.chats.wait(chatId);
          await card.getByText('Completed', { exact: true }).waitFor();
          expect(await card.getByRole('button', { name: /^Stop/ }).count()).toBe(0);
          await card.locator('summary').click();
          await card.getByText('Journey job finished', { exact: false }).first().waitFor();
          await card.getByText(folder, { exact: false }).first().waitFor();
          await card.getByRole('region', { name: 'Harness usage' }).waitFor();
          await card.getByRole('region', { name: 'Harness files' }).getByText('hello.txt', { exact: true }).waitFor();
          await capture('completed-expanded', card);
        } else {
          if (outcome === 'owner-stop') await card.getByRole('button', { name: /^Stop/ }).click();
          else await page.getByTestId('run-stop').click();
          await card.getByText('Stopped', { exact: true }).waitFor();
          await until(() => jobs(chatId), list => list[0]?.status === 'cancelled', 'the cancelled job');
          await until(() => route(`/delegations?chat=${chatId}`), value => value.body.delegations[0]?.status === 'cancelled', 'the cancelled Native ledger');
          const view = await geode.chats.wait(chatId);
          expect(view.chat.run?.status).toBe(outcome === 'chat-stop' ? 'interrupted' : 'completed');
          expect(await card.getByRole('button', { name: /^Stop/ }).count()).toBe(0);
          if (outcome === 'owner-stop') {
            const requests = await geode.model.requests();
            expect(jobNotes(requests.at(-1)!)).toContain('Stopped by the owner');
            await capture('owner-stopped', card);
          }
        }
        await expectTreeStopped(fake);
      } finally {
        await geode.owner.action({ type: 'stop', chatId });
        wrappers({ FAKE_WRITE: 'hello.txt=hi\\n' });
      }
    }
  }, 150_000);

  test('toggle marks new chats; indicators, widgets and actions work on a code chat; modes stay per chat', async () => {
    const page = await geode.render({ viewport: { width: 1440, height: 900 } });
    await page.getByTestId('new-chat').click();
    const bar = page.getByRole('toolbar', { name: 'Code Mode' });
    const mode = bar.getByRole('group', { name: 'Chat mode' });
    await mode.getByRole('button', { name: 'Chat', exact: true }).waitFor();
    expect(await mode.getByRole('button', { name: 'Chat', exact: true }).getAttribute('aria-pressed')).toBe('true');
    // The new-chat mode switcher sits centered directly below the centered composer.
    const composerBox = (await page.getByTestId('composer').boundingBox())!;
    const modeBox = (await mode.boundingBox())!;
    expect(modeBox.y).toBeGreaterThanOrEqual(composerBox.y + composerBox.height - 1);
    expect(Math.abs(modeBox.x + modeBox.width / 2 - (composerBox.x + composerBox.width / 2))).toBeLessThan(12);
    await shot(page, 'new-chat-chat-view-dark');

    // The toggle sets the mode of new chats from the native composer and persists across reloads.
    await mode.getByRole('button', { name: 'Code', exact: true }).click();
    await until(() => route('/state'), value => value.body.view === 'code', 'the saved code view');
    expect(await mode.getByRole('button', { name: 'Code', exact: true }).getAttribute('aria-pressed')).toBe('true');
    await shot(page, 'new-chat-code-view-dark');
    const before = new Set((await chats()).map(chat => chat.id));
    await geode.model.script('Ready to code.');
    const composer = page.locator('[data-testid="composer"] textarea').first();
    await composer.fill('Start a code chat from the composer');
    await composer.press('Enter');
    const created = await until(chats, list => list.some(chat => !before.has(chat.id)), 'the composer chat');
    const startedChat = created.find(chat => !before.has(chat.id))!;
    expect(startedChat.marks).toEqual(['code']);
    await geode.chats.wait(startedChat.id);
    // Existing code chat shows its Code indicator above the composer, without the new-chat toggle.
    await mode.waitFor({ state: 'detached' });
    await bar.getByText('Code', { exact: true }).waitFor();
    await page.reload();
    await page.getByTestId('new-chat').click();
    await bar.waitFor();
    await until(async () => mode.getByRole('button', { name: 'Code', exact: true }).getAttribute('aria-pressed'), value => value === 'true', 'code mode after reload');

    // A code chat with a delegation's changes and an owner edit.
    wrappers({ FAKE_WRITE: 'src/parser.ts=export function parse(text: string) { return text.trim() }\\n;docs/notes.md=# Parser notes\\n\\nTrim input before parsing.\\n' });
    const settings = (await route('/settings/code')).body;
    for (const id of ['claude', 'codex', 'agy', 'pi']) settings.harnesses[id].binaryPath = fakeExecutablePath(bin, id);
    expect((await route('/settings/code', { method: 'PUT', json: settings })).status).toBe(200);
    const chatId = await createChat('Parser cleanup', project, ['code']);
    const callId = crypto.randomUUID();
    await geode.model.script([{ id: callId, name: 'shard_code__delegate', arguments: { task: 'Add a trimming parser and notes', title: 'Trim parser input' } }], 'Delegated to Claude Code.');
    await geode.chats.send(chatId, 'Add a parser that trims its input.');
    await geode.chats.wait(chatId);
    await until(() => route(`/delegations?chat=${chatId}`), value => value.body.delegations[0]?.status === 'completed', 'the UI delegation');
    writeFileSync(join(project, 'README.md'), '# Demo\n\nNow with a parser.\n');
    git(project, 'commit', '-q', '--allow-empty', '-m', 'Local work');

    await page.locator(`[data-chat-id="${chatId}"]`).first().click();
    await bar.getByText('Code', { exact: true }).waitFor();
    expect(await page.getByRole('group', { name: 'Chat mode' }).count()).toBe(0);
    const codeBarBox = (await bar.boundingBox())!;
    const existingComposerBox = (await page.getByTestId('composer').boundingBox())!;
    expect(codeBarBox.y + codeBarBox.height).toBeLessThanOrEqual(existingComposerBox.y + 1);
    const branch = bar.getByRole('button', { name: /^Branch main, 1 ahead/ });
    const changes = bar.getByRole('button', { name: /^3 changed files/ });
    await branch.waitFor(); await changes.waitFor();
    await bar.getByRole('button', { name: 'Delegations', exact: true }).waitFor();
    const usage = bar.getByRole('button', { name: /^Plan usage/ });
    await usage.waitFor();
    await shot(page, 'code-chat-indicators-dark', page.locator('[data-geode-keep-clear]').first());

    // The replay reports hello.txt, while FAKE_WRITE changes the parser files. They must stay observations.
    await changes.click();
    const widget = page.getByRole('group', { name: 'Changes', exact: true });
    await widget.waitFor();
    await widget.getByRole('region', { name: 'Observed during Trim parser input' }).waitFor();
    await widget.getByText('Changed during this delegation; the harness did not report editing these files.').waitFor();
    expect(await widget.getByRole('region', { name: 'Reported by Trim parser input' }).count()).toBe(0);
    await widget.getByRole('region', { name: 'Changed outside delegations' }).getByText('README.md').waitFor();
    await widget.getByRole('button', { name: /src\/parser\.ts/ }).click();
    await widget.getByLabel('Diff of src/parser.ts').getByText('+export function parse(text: string) { return text.trim() }').waitFor();
    expect(await widget.getByRole('button', { name: /discard/i }).count()).toBe(0);
    await shot(page, 'changes-widget-dark');

    // Branch popover: create a branch, then push it with its upstream.
    await branch.click();
    const branchPanel = page.getByRole('dialog', { name: 'Branch and worktrees' });
    await branchPanel.getByRole('region', { name: 'Worktrees' }).getByText(project).waitFor();
    await shot(page, 'branch-popover-dark');
    await branchPanel.getByLabel('New branch').fill('feature/parser');
    await branchPanel.getByRole('button', { name: 'Create', exact: true }).click();
    await branchPanel.getByText('Created and switched to feature/parser.').waitFor();
    await page.keyboard.press('Escape');
    await bar.getByRole('button', { name: /^Branch feature\/parser/ }).waitFor();

    await widget.getByLabel('Commit message').fill('Add a trimming parser');
    await widget.getByRole('button', { name: 'Commit all' }).click();
    await widget.getByText(/^Committed 3 files as [0-9a-f]{7}\.$/).waitFor();
    await widget.getByText('Working tree clean').waitFor();
    expect(git(project, 'log', '-1', '--format=%s').trim()).toBe('Add a trimming parser');
    await bar.getByRole('button', { name: /^Branch feature\/parser/ }).click();
    await page.getByRole('dialog', { name: 'Branch and worktrees' }).getByRole('button', { name: 'Push', exact: true }).click();
    await page.getByText('Pushed feature/parser to origin/feature/parser.').waitFor();
    await page.keyboard.press('Escape');
    await widget.getByRole('button', { name: 'Close Changes' }).click();
    await widget.waitFor({ state: 'detached' });

    await bar.getByRole('button', { name: 'Delegations', exact: true }).click();
    await page.getByRole('dialog', { name: 'Delegations' }).getByText('Trim parser input').waitFor();
    await shot(page, 'delegations-popover-dark');
    await page.keyboard.press('Escape');
    await usage.click();
    await page.getByRole('dialog', { name: 'Plan usage' }).getByText('5-hour window').waitFor();
    await shot(page, 'usage-popover-dark');
    await page.keyboard.press('Escape');

    // Switching the new-chat toggle back to Chat leaves existing code chats with their Code badge and indicators.
    await page.getByTestId('new-chat').click();
    await mode.getByRole('button', { name: 'Chat', exact: true }).click();
    await until(() => route('/state'), value => value.body.view === 'chat', 'the saved chat mode');
    await page.locator(`[data-chat-id="${chatId}"]`).first().click();
    await bar.getByText('Code', { exact: true }).waitFor();
    await bar.getByRole('button', { name: /^Branch feature\/parser/ }).waitFor();

    // A plain chat renders no Code Mode bar or indicators.
    const plain = (await chats()).find(chat => chat.title === 'Plain chat')!;
    await page.locator(`[data-chat-id="${plain.id}"]`).first().click();
    await page.getByText('Ready.', { exact: true }).waitFor();
    expect(await bar.count()).toBe(0);
    await shot(page, 'plain-chat-clean-dark');

    // Light theme and a narrow window.
    await theme(page, 'light');
    await page.getByTestId('new-chat').click();
    await mode.getByRole('button', { name: 'Code', exact: true }).click();
    await shot(page, 'new-chat-code-view-light');
    await page.locator(`[data-chat-id="${chatId}"]`).first().click();
    await bar.getByText('Code', { exact: true }).waitFor();
    writeFileSync(join(project, 'docs/notes.md'), '# Parser notes\n\nTrim input, then split lines.\n');
    await bar.getByRole('button', { name: /^1 changed file/ }).click();
    await widget.getByRole('button', { name: /docs\/notes\.md/ }).click();
    await widget.getByLabel('Diff of docs/notes.md').waitFor();
    await shot(page, 'changes-widget-light');
    await shot(page, 'code-chat-indicators-light', page.locator('[data-geode-keep-clear]').first());
    await bar.getByRole('button', { name: /^Branch/ }).click();
    await page.getByRole('dialog', { name: 'Branch and worktrees' }).getByText('Worktrees').waitFor();
    await shot(page, 'branch-popover-light');
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 390, height: 844 });
    await bar.waitFor();
    expect(await bar.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await shot(page, 'code-chat-indicators-light-390');
    await page.setViewportSize({ width: 1440, height: 900 });
    await theme(page, 'dark');
  }, 240_000);

  /** Dark and light at desktop and 390 px; `target` is scrolled into view first. Leaves dark at 1440×900. */
  const shotMatrix = async (page: Page, name: string, target?: () => ReturnType<Page['locator']>) => {
    for (const color of ['dark', 'light'] as const) {
      await theme(page, color);
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await target?.().scrollIntoViewIfNeeded();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await shot(page, `${name}-${color}-${width}`);
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await theme(page, 'dark');
  };

  test('the Code pill opens Code settings in the Shard popup: harness rail and detail, orchestrator instructions, Save/Discard and conflicts', async () => {
    // pi signed out; Antigravity ready with the models `agy models` lists; Claude Code and Codex ready.
    const signedOut = tempDir('code-mode-pi-signed-out-');
    writeFakeExecutable(signedOut, 'pi', FAKE, 'pi', { FAKE_AUTH: 'signedout' });
    const initial = (await route('/settings/code')).body;
    initial.harnesses.pi.binaryPath = fakeExecutablePath(signedOut, 'pi');
    expect((await route('/settings/code', { method: 'PUT', json: initial })).status).toBe(200);
    const chatId = await createChat('Settings shortcut', project, ['code']);
    const page = await geode.render({ viewport: { width: 1440, height: 900 } });
    const bar = page.getByRole('toolbar', { name: 'Code Mode' });
    const panel = page.locator('[data-shard-detail="code"]');
    const settings = panel.locator('[data-shard-section="settings"]');
    const rail = settings.getByRole('tablist', { name: 'Harnesses' });
    const tab = (name: string) => rail.getByRole('tab', { name: new RegExp(`^${name}`) });
    const detail = settings.getByRole('tabpanel');
    const openSettings = async () => {
      await page.locator(`[data-chat-id="${chatId}"]`).first().click();
      await bar.getByRole('button', { name: 'Code: open Code Mode settings' }).click();
      await panel.waitFor();
      expect(await panel.getByRole('tab', { name: 'Settings', exact: true }).getAttribute('aria-selected')).toBe('true');
      await tab('Claude Code').getByText('Ready · 2.1.310').waitFor();
    };
    const instructions = settings.getByLabel('Additional instructions');

    // D2: the Code pill in an existing code chat opens the popup on Settings.
    await openSettings();
    expect(await rail.getByRole('tab').allTextContents()).toEqual(['Claude CodeReady · 2.1.310', 'CodexReady · 0.164.0', 'AntigravityReady · 1.5.16', 'piNot signed in']);
    expect(await tab('Claude Code').getAttribute('aria-selected')).toBe('true');
    await detail.getByRole('heading', { name: 'Claude Code' }).waitFor();
    await detail.getByText(/^Version 2\.1\.310 · /).waitFor();
    // Without discovered models, the model is a free text field whose empty state is the harness default.
    expect(await detail.getByLabel('Preferred model').getAttribute('placeholder')).toBe('Harness default');
    await shotMatrix(page, 'settings-claude', () => settings.locator('#code-harnesses'));

    // A usable harness can be turned off; the rail says so.
    await detail.getByRole('switch', { name: 'Use Claude Code' }).click();
    await tab('Claude Code').getByText('Off', { exact: true }).waitFor();
    await detail.getByRole('switch', { name: 'Use Claude Code' }).click();

    // Antigravity: discovered models, Harness default and a custom id.
    await tab('Antigravity').click();
    await detail.getByRole('heading', { name: 'Antigravity' }).waitFor();
    const model = detail.getByLabel('Preferred model', { exact: true });
    expect(await model.locator('option').allTextContents()).toEqual(['Harness default', 'gemini-4-neon-high', 'claude-opus-5-5-low', 'Custom model ID…']);
    expect(await model.inputValue()).toBe('');
    expect(await detail.getByLabel('Effort').locator('option').allTextContents()).toEqual(['Default', 'Low', 'Medium', 'High', 'Extra high', 'Max']);
    expect(await detail.getByLabel('Permissions').locator('option').allTextContents()).toEqual(['Full access (default)', 'Accept edits only', 'Plan only, no edits']);
    await model.selectOption('claude-opus-5-5-low');
    await shotMatrix(page, 'settings-antigravity', () => settings.locator('#code-harnesses'));

    // The rail is keyboard operable; pi is not signed in, so it has no switch and says what is needed.
    await tab('Antigravity').focus();
    await page.keyboard.press('ArrowDown');
    expect(await tab('pi').getAttribute('aria-selected')).toBe('true');
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('code-harness-tab-pi');
    await detail.getByRole('status', { name: 'Not signed in' }).getByText('pi has no signed-in provider. Run `pi` and use /login.').waitFor();
    expect(await detail.getByRole('switch').count()).toBe(0);
    await shotMatrix(page, 'settings-pi-not-signed-in', () => settings.locator('#code-harnesses'));
    await tab('pi').focus();
    await page.keyboard.press('Home');
    expect(await tab('Claude Code').getAttribute('aria-selected')).toBe('true');

    // Codex shows its sandbox network switch only for the write-in-the-folder sandbox.
    await tab('Codex').click();
    expect(await detail.getByRole('switch', { name: 'Codex network access' }).count()).toBe(0);
    await detail.getByLabel('Permissions').selectOption('workspace-write');
    await detail.getByRole('switch', { name: 'Codex network access' }).waitFor();

    // A custom Antigravity model id, the orchestrator and worktree settings save together.
    await tab('Antigravity').click();
    await model.selectOption({ label: 'Custom model ID…' });
    await detail.getByLabel('Antigravity custom model ID').fill('gemini-5-pro');
    await settings.getByLabel('Default harness').selectOption('codex');
    const text = 'Use Codex with gpt-6-astra for major tasks, and Claude Code with opus-5.5 for minor tasks.';
    await instructions.fill(text);
    await settings.getByRole('switch', { name: 'Worktree by default' }).click();
    await settings.getByLabel('Branch prefix').fill('agents/');
    await shotMatrix(page, 'settings-orchestrator', () => settings.locator('#code-orchestrator'));
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    const saved = await until(() => route('/settings/code'), value => value.body.defaultHarness === 'codex' && value.body.worktrees.byDefault && value.body.worktrees.branchPrefix === 'agents/', 'saved settings');
    expect(saved.body).toMatchObject({ instructions: text, harnesses: { agy: { model: 'gemini-5-pro' }, codex: { permission: 'workspace-write' } } });

    // The values survive a reload.
    await page.reload();
    await openSettings();
    expect(await instructions.inputValue()).toBe(text);
    await tab('Antigravity').click();
    expect(await detail.getByLabel('Preferred model', { exact: true }).inputValue()).toBe('(custom)');
    expect(await detail.getByLabel('Antigravity custom model ID').inputValue()).toBe('gemini-5-pro');

    // Over-long instructions come back as the server's field error, unsaved.
    await instructions.fill('x'.repeat(8_001));
    await settings.getByText('8,001 / 8,000').waitFor();
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    await settings.getByText('Keep the instructions to at most 8,000 characters.').first().waitFor();
    expect((await route('/settings/code')).body.instructions).toBe(text);
    await settings.getByRole('button', { name: 'Discard', exact: true }).click();
    expect(await instructions.inputValue()).toBe(text);

    // A save elsewhere while a draft is open: the draft stays and offers Reload instead of overwriting.
    await settings.getByLabel('Branch prefix').fill('mine/');
    const stored = (await route('/settings/code')).body;
    expect((await route('/settings/code', { method: 'PUT', json: { ...stored, defaultHarness: 'pi' } })).status).toBe(200);
    await settings.getByRole('status', { name: 'Changed elsewhere' }).waitFor();
    expect(await settings.getByLabel('Branch prefix').inputValue()).toBe('mine/');
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText(/changed elsewhere/i).first().waitFor();
    expect((await route('/settings/code')).body.worktrees.branchPrefix).toBe('agents/');
    await settings.getByRole('button', { name: 'Reload', exact: true }).click();
    await until(() => settings.getByLabel('Default harness').inputValue(), value => value === 'pi', 'reloaded values');
    expect(await settings.getByLabel('Branch prefix').inputValue()).toBe('agents/');
    // Invalid values come back as field errors without saving.
    await settings.getByLabel('Location').fill('relative/path');
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    await settings.getByText('Enter an absolute folder, or leave it empty to place worktrees beside the repository.').first().waitFor();
    expect((await route('/settings/code')).body.worktrees.location).toBe('');
    await settings.getByRole('button', { name: 'Discard', exact: true }).click();

    // A missing executable override reads as Not installed, with what to do.
    await tab('pi').click();
    await detail.getByLabel('Executable').fill(join(signedOut, 'missing', 'pi.exe'));
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    await tab('pi').getByText('Not installed').waitFor();
    await detail.getByRole('status', { name: 'Not installed' }).getByText(/Install it, or set its executable path below\./).waitFor();

    // A narrow popup stacks the rail above the detail without horizontal scrolling.
    await page.setViewportSize({ width: 390, height: 844 });
    await tab('pi').scrollIntoViewIfNeeded();
    const railBox = (await rail.boundingBox())!, detailBox = (await detail.boundingBox())!;
    expect(detailBox.y).toBeGreaterThanOrEqual(railBox.y + railBox.height - 1);
    expect(await panel.locator('.km-panel-body').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });

    // The chat side: New Chat toggle and the code chat bar in both themes and widths.
    await panel.getByRole('button', { name: 'Close details' }).click();
    await panel.waitFor({ state: 'detached' });
    await page.getByTestId('new-chat').click();
    await bar.getByRole('group', { name: 'Chat mode' }).getByRole('button', { name: 'Code', exact: true }).click();
    await shotMatrix(page, 'new-chat-toggle');
    await page.locator(`[data-chat-id="${chatId}"]`).first().click();
    await bar.getByRole('button', { name: 'Code: open Code Mode settings' }).waitFor();
    await shotMatrix(page, 'code-chat-bar');

    const restore = (await route('/settings/code')).body;
    for (const id of ['claude', 'codex', 'agy', 'pi'] as const) restore.harnesses[id].binaryPath = fakeExecutablePath(bin, id);
    expect((await route('/settings/code', { method: 'PUT', json: { ...restore, defaultHarness: 'auto' } })).status).toBe(200);
  }, 300_000);
});

/** The SDK fixture deletes its home on stop; this child keeps one home across real process exits. */
async function restartHarness() {
  const root = tempDir('code-mode-restart-'), home = join(root, 'home');
  for (const dir of ['home', 'config', 'data', 'state', 'cache', 'tmp']) mkdirSync(join(root, dir));
  const source = (path: string) => JSON.stringify(pathToFileURL(join(CHECKOUT, path)).href);
  const nativeSourcesFile = join(root, 'native-sources.json');
  writeFileSync(nativeSourcesFile, JSON.stringify([{ repo: ROOT, trust: 'native', pin: git(ROOT, 'rev-parse', 'HEAD').trim() }]));
  const script = join(root, 'server.ts');
  writeFileSync(script, `
import { startServer } from ${source('src/server.ts')};
import { Store } from ${source('src/store.ts')};
import { ProcessClient } from ${source('src/process-client.ts')};
import { scripted, fixtureModelInfo, FIXTURE_MODEL, FIXTURE_SELECTION } from ${source('tests/harness/agent.ts')};
import { until } from ${source('tests/harness/index.ts')};
const home = ${JSON.stringify(home)};
let model = scripted('Fixture reply.');
const boot = (async () => {
  if (process.argv[2] === 'initial') {
    const store = new Store(home);
    store.saveSettings({ ...store.settings(), selection: FIXTURE_SELECTION, permissionMode: 'dangerous', autoChatTitles: false, capabilities: {} });
    store.close();
  }
  const server = await startServer({ home, port: 0, quiet: true, safeMode: false,
    nativeSourcesFile: ${JSON.stringify(nativeSourcesFile)}, stream: request => model(request), modelInfo: fixtureModelInfo(),
    providers: { catalog: async () => [{ id: 'openai', name: 'Fixture', configured: true, models: [FIXTURE_MODEL] }] } });
  if (process.argv[2] === 'initial') await server.modules.install({ repo: ${JSON.stringify(ROOT)}, trust: 'native' });
  return server;
})();
void boot.catch(() => {});
let closing;
const close = () => closing ??= (async () => {
  try { await (await boot).close(); } finally { await new ProcessClient(home).shutdownHost(); }
})();
process.on('message', async ({ id, method, input }) => {
  try {
    let value;
    if (method === 'stop') {
      console.info('[restart] closing child', process.pid, 'model requests', model.requests.length);
      await close();
      console.info('[restart] closed child', process.pid, 'model requests', model.requests.length);
      process.send({ id }); process.exit(0);
    }
    const server = await boot;
    switch (method) {
      case 'ready': value = server.address; break;
      case 'script': model = scripted(...input); break;
      case 'requests': value = model.requests.map(({ system, messages, tools }) => ({ system, messages, tools })); break;
      case 'wait':
        await until(() => ['completed', 'failed', 'interrupted'].includes(server.store.latestRun(input.id)?.status ?? ''), 'chat run to settle', input.timeoutMs);
        value = server.store.view(input.id); break;
      default: throw new Error('Unknown restart command ' + method);
    }
    process.send({ id, value });
  } catch (error) { process.send({ id, error: error.stack ?? String(error) }); }
});
for (const signal of ['SIGTERM', 'SIGINT', 'disconnect']) process.on(signal, () => {
  void close().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
});
`);
  const { openSession } = await import(pathToFileURL(join(CHECKOUT, 'tests/harness/server.ts')).href);
  const { ProcessClient } = await import(pathToFileURL(join(CHECKOUT, 'src/process-client.ts')).href);
  const { killProcessesUnder } = await import(pathToFileURL(join(CHECKOUT, 'tests/harness/kill.ts')).href);
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let next = 0;
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const rpc = <T>(method: string, input?: unknown, timeoutMs = 30_000): Promise<T> => new Promise((resolve, reject) => {
    if (!child || child.exitCode !== null) { reject(new Error('Restart child is not running')); return; }
    const id = ++next;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Restart child ${method} timed out after ${timeoutMs} ms`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    try { child.send({ id, method, input }); }
    catch (error) { pending.delete(id); clearTimeout(timer); reject(error); }
  });
  return {
    home,
    async start(initial = false) {
      if (child?.exitCode === null) throw new Error('Previous restart child has not exited');
      child = Bun.spawn([process.execPath, script, initial ? 'initial' : 'restart'], {
        cwd: CHECKOUT, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit',
        env: { ...process.env, GEODE_HOME: home, GEODE_PORT: '0', GEODE_SAFE_MODE: '0', GEODE_UI_DIR: join(CHECKOUT, 'dist/ui'),
          XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'), XDG_STATE_HOME: join(root, 'state'), XDG_CACHE_HOME: join(root, 'cache'),
          TMPDIR: join(root, 'tmp'), TEMP: join(root, 'tmp'), TMP: join(root, 'tmp') },
        ipc(message: { id: number; value?: unknown; error?: string }) {
          const item = pending.get(message.id);
          if (!item) return;
          pending.delete(message.id); clearTimeout(item.timer);
          if (message.error) item.reject(new Error(message.error)); else item.resolve(message.value);
        },
      });
      void child.exited.then(code => {
        for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error(`Restart child exited (${code})`)); }
        pending.clear();
      });
      const baseUrl = await rpc<string>('ready', undefined, 120_000);
      console.info('[restart] started child', child.pid, baseUrl, home);
      const token = JSON.parse(readFileSync(join(home, 'app-access.json'), 'utf8')).token;
      const session = await openSession((request: Request) => fetch(request), baseUrl, token);
      const checked = async <T>(response: Response): Promise<T> => {
        if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
        return response.json() as Promise<T>;
      };
      const owner: GeodeFixture['owner'] = {
        cookie: session.ownerCookie, csrf: session.bootstrap.csrf,
        request: session.request,
        json: async <T>(path: string, body?: unknown, init?: RequestInit) => checked<T>(await (body === undefined ? session.request(path, init) : session.json(path, body, init))),
        action: async <T>(action: Record<string, unknown>) => checked<T>(await session.action(action, { privileged: true })),
      };
      const fixture: ServerFixture = {
        owner, model: { script: (...turns) => rpc('script', turns), requests: () => rpc('requests') },
        chats: {
          create: async (title = 'Restart chat', options = {}) => (await owner.action<{ chatId: string }>({ type: 'create', title, ...(options.marks ? { marks: options.marks } : {}) })).chatId,
          send: async (chatId, text) => { await owner.action({ type: 'send', chatId, text }); },
          wait: (id, timeoutMs = 30_000) => rpc('wait', { id, timeoutMs }, timeoutMs + 1_000),
        },
        route: (id, path = '/', init) => owner.request(`/api/modules/${encodeURIComponent(id)}/route/${path.replace(/^\//, '')}`, {
          ...init, headers: { 'x-geode-csrf': owner.csrf, ...Object.fromEntries(new Headers(init?.headers)) },
        }),
      };
      return { fixture, pid: child.pid, baseUrl, home };
    },
    async stop() {
      await rpc('stop');
      await until(async () => child!.exitCode, code => code !== null, 'the Geode child to exit');
      expect(await child!.exited).toBe(0);
    },
    async dispose() {
      try {
        if (child?.exitCode === null) {
          child.kill();
          await until(async () => child!.exitCode, code => code !== null, 'restart child cleanup', 5_000).catch(() => child!.kill(9));
          await child.exited;
        }
      } finally {
        try { await new ProcessClient(home).shutdownHost(); } finally { killProcessesUnder([root]); }
      }
    },
  };
}

describe('D3 server restart', () => {
  test('restart interrupts the job and reconciles the Native ledger without replay; the next user turn reviews it and the folder accepts new work', async () => {
    // This final journey owns its server; close the shared server/browser before another boot.
    await geode.stop();
    const fake = gatedHarness();
    const harness = await restartHarness();
    try {
      const first = await harness.start(true);
      let fixture = first.fixture;
      const settings = defaultSettings();
      for (const id of ['claude', 'codex', 'pi'] as const) settings.harnesses[id].binaryPath = fakeExecutablePath(bin, id);
      expect((await route('/settings/code', { method: 'PUT', json: settings }, fixture)).status).toBe(200);
      const folder = repo();
      const chatId = await createChat('Interrupted across restart', folder, ['code'], fixture);
      const call = delegateCall('Greeting across restart');
      await fixture.model.script([call], 'The harness is still working.');
      await fixture.chats.send(chatId, 'Start work that will be interrupted by a restart.');
      const { job } = await waitingJob(chatId, call.id, fixture);
      await until(async () => fake.pids(), pids => pids.length === 2, 'the fake process tree');
      expect(fake.pids().every(alive)).toBe(true);
      const ledger = (await route(`/delegations?chat=${chatId}`, undefined, fixture)).body.delegations[0];
      expect(ledger).toMatchObject({ status: 'running' });

      await harness.stop();
      expect(alive(first.pid)).toBe(false);
      await until(async () => fetch(first.baseUrl, { signal: AbortSignal.timeout(1_000) }).then(() => false, () => true), Boolean, 'the old Geode listener to close');
      await expectTreeStopped(fake);
      expect(fake.calls()).toHaveLength(1);
      expect(existsSync(join(harness.home, 'geode.sqlite'))).toBe(true);

      const second = await harness.start();
      expect(second.pid).not.toBe(first.pid);
      expect(alive(second.pid)).toBe(true);
      expect(second.home).toBe(first.home);
      fixture = second.fixture;
      const reconciled = await route(`/delegations?chat=${chatId}`, undefined, fixture);
      expect(reconciled.status).toBe(200);
      expect(reconciled.body.delegations[0]).toMatchObject({ id: ledger.id, status: 'interrupted' });
      expect(await jobs(chatId, fixture)).toEqual([expect.objectContaining({ id: job.id, status: 'interrupted' })]);
      // Frozen core may finish the parent during graceful shutdown; record it without pinning that bug.
      console.info('[restart] persisted parent run status', (await chatView(chatId, fixture)).chat.run?.status);
      expect(await fixture.model.requests()).toHaveLength(0);
      expect(fake.calls()).toHaveLength(1);
      await fixture.model.script('I reviewed the interrupted delegation; it was not replayed.');
      await fixture.chats.send(chatId, 'Review the interrupted delegation after the server restart; do not replay it.');
      const reviewed = await fixture.chats.wait(chatId);
      expect(reviewed.messages.at(-1)?.text).toBe('I reviewed the interrupted delegation; it was not replayed.');
      const requests = await fixture.model.requests();
      expect(requests).toHaveLength(1);
      expect(jobNotes(requests[0]!)).toContain(`"${job.title}" interrupted`);
      expect(fake.calls()).toHaveLength(1);
      expect((await jobs(chatId, fixture))[0]).toMatchObject({ id: job.id, status: 'interrupted' });

      // A fresh explicit delegation in the original folder proves restart released its collision claim.
      const nextFake = gatedHarness();
      expect(nextFake.calls()).toHaveLength(0);
      const nextCall = delegateCall('Fresh greeting after restart');
      await fixture.model.script([nextCall], 'The new harness is still working.', 'I reviewed the fresh greeting.');
      await fixture.chats.send(chatId, 'Explicitly start a new delegation in this same folder, then review its result.');
      const { job: nextJob } = await waitingJob(chatId, nextCall.id, fixture);
      expect(nextJob.id).not.toBe(job.id);
      await until(async () => nextFake.pids(), pids => pids.length === 2, 'the new fake process tree');
      expect(nextFake.pids().every(alive)).toBe(true);
      expect(nextFake.calls()).toHaveLength(1);
      expect(fake.calls()).toHaveLength(1);
      const admitted = (await route(`/delegations?chat=${chatId}`, undefined, fixture)).body.delegations;
      expect(admitted).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: ledger.id, status: 'interrupted', folder }),
        expect.objectContaining({ jobId: nextJob.id, status: 'running', folder }),
      ]));
      nextFake.release();
      const finished = await fixture.chats.wait(chatId);
      expect(finished.messages.at(-1)?.text).toBe('I reviewed the fresh greeting.');
      expect(await jobs(chatId, fixture)).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: job.id, status: 'interrupted' }),
        expect.objectContaining({ id: nextJob.id, status: 'completed' }),
      ]));
      const completed = (await route(`/delegations?chat=${chatId}`, undefined, fixture)).body.delegations;
      expect(completed).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: ledger.id, status: 'interrupted', folder }),
        expect.objectContaining({ jobId: nextJob.id, status: 'completed', folder }),
      ]));
      expect(readFileSync(join(folder, 'hello.txt'), 'utf8')).toBe('hi\n');
      await expectTreeStopped(nextFake);
      expect(nextFake.calls()).toHaveLength(1);
      expect(fake.calls()).toHaveLength(1);
      await harness.stop();
    } finally {
      await harness.dispose();
      wrappers({ FAKE_WRITE: 'hello.txt=hi\\n' });
    }
  }, 240_000);
});
