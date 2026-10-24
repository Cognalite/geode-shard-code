// Real-server journeys: the built Geode at GEODE_CHECKOUT runs this repository's committed HEAD as a
// Native Shard, with fake harness CLIs set as binary overrides (no real harness ever runs).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { GeodeFixture, TestModelRequest, TestModelTurn } from '@geode/shard-sdk/testing';
import { CODING_PROMPT } from '../server/prompt';
import { defaultSettings } from '../server/settings';
import { alive, cleanupTemps, git, repo, tempDir } from './helpers';

const { startGeode } = await import(pathToFileURL(join(process.env.GEODE_CHECKOUT!, 'dist/sdk/testing.js')).href);
const ROOT = resolve(import.meta.dir, '..');
const FAKE = join(import.meta.dir, 'fakes', 'fake-cli.ts');

type Page = Awaited<ReturnType<GeodeFixture['render']>>;
let geode: GeodeFixture;
let bin: string;
afterAll(async () => { await geode?.stop(); cleanupTemps(); });

/** Fake CLIs as absolute binary overrides; `vars` are baked into the wrappers. */
function wrappers(vars: Record<string, string>) {
  bin ??= tempDir('code-mode-journey-bin-');
  const env = Object.entries(vars).map(([name, value]) => `${name}='${value}' `).join('');
  for (const harness of ['claude', 'codex', 'pi']) {
    writeFileSync(join(bin, harness), `#!/bin/sh\n${env}exec "${process.execPath}" "${FAKE}" ${harness} "$@"\n`);
    chmodSync(join(bin, harness), 0o755);
  }
}

async function route<T = any>(path: string, init?: RequestInit & { json?: unknown }): Promise<{ status: number; body: T; headers: Headers }> {
  const response = await geode.route('code', path, init?.json === undefined ? init : { ...init, method: init.method ?? 'POST', headers: { 'content-type': 'application/json', ...(init.headers ?? {}) }, body: JSON.stringify(init.json) });
  return { status: response.status, body: await response.json() as T, headers: response.headers };
}

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean, what: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value: T;
  do { value = await read(); if (ready(value)) return value; await Bun.sleep(100); } while (Date.now() < deadline);
  throw new Error(`${what} did not happen: ${JSON.stringify(value!).slice(0, 2000)}`);
}

const createChat = async (title: string, folder: string, marks?: string[]) =>
  (await geode.owner.action<{ chatId: string }>({ type: 'create', title, folder, permissionMode: 'yolo', ...(marks ? { marks } : {}) })).chatId;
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
const chatView = (id: string) => geode.owner.json<ChatView>(`/api/chats/${id}`);
const jobs = async (id: string) => (await geode.owner.json<{ jobs: Job[] }>(`/api/owner/chats/${id}/jobs`)).jobs;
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
if (args[0] === '--version' || args[0] === 'auth') await import(${JSON.stringify(FAKE)});
else {
  const stdin = await new Response(Bun.stdin).text();
  const flag = name => args[args.indexOf(name) + 1];
  const session = args.includes('--resume') ? flag('--resume') : flag('--session-id');
  appendFileSync(root + '/calls', JSON.stringify({ args, stdin, session }) + '\\n');
  const lines = readFileSync(${JSON.stringify(join(import.meta.dir, 'fixtures/claude/start.jsonl'))}, 'utf8').trim().split('\\n')
    .map(line => line.replaceAll('{{cwd}}', process.cwd()).replaceAll('{{session}}', session));
  const out = value => console.log(typeof value === 'string' ? value : JSON.stringify(value));
  out(lines[0]);
  const child = spawn('sleep', ['300'], { stdio: 'ignore' });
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
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${script}" claude "$@"\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  return {
    release: () => writeFileSync(join(control, 'release'), 'yes'),
    progress: (text: string) => writeFileSync(join(control, 'progress'), text),
    pids: () => existsSync(join(control, 'pids')) ? JSON.parse(readFileSync(join(control, 'pids'), 'utf8')) as number[] : [],
    calls: () => existsSync(join(control, 'calls')) ? readFileSync(join(control, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; session: string }) : [],
  };
}

async function waitingJob(chatId: string, callId: string) {
  const view = await until(() => chatView(chatId), value => value.chat.run?.phase === 'waiting for jobs', 'the run waiting for its delegation');
  const result = view.messages.flatMap(message => message.results ?? []).find(item => item.callId === callId)!;
  expect(result).toMatchObject({ status: 'complete' });
  expect(result.error).toBeUndefined();
  expect(result.text).toContain('Started delegation');
  expect(result.jobIds).toHaveLength(1);
  const job = (await jobs(chatId)).find(item => item.id === result.jobIds![0])!;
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
  for (const id of ['claude', 'codex', 'pi'] as const) settings.harnesses[id].binaryPath = join(bin, id);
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
    expect(chat.system).not.toContain('Code Mode');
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
      expect(completed).toMatchObject({ id: job.id, status: 'completed', result: { data: { delegationId: expect.any(String), sessionId: expect.any(String) } } });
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
      expect(calls[1]!.session).toBe(completed.result?.data?.sessionId);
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
  const screens = process.env.CODE_MODE_SCREENS ?? '/home/zones/src/geodedev/Geode-wt/cm-screens/native-jobs/';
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
    const view = bar.getByRole('group', { name: 'View' });
    await view.getByRole('button', { name: 'Chat', exact: true }).waitFor();
    expect(await view.getByRole('button', { name: 'Chat', exact: true }).getAttribute('aria-pressed')).toBe('true');
    await shot(page, 'new-chat-chat-view-dark');

    // The toggle sets the mode of new chats from the native composer and persists across reloads.
    await view.getByRole('button', { name: 'Code', exact: true }).click();
    await until(() => route('/state'), value => value.body.view === 'code', 'the saved code view');
    await bar.getByText('New chats start in Code mode').waitFor();
    await shot(page, 'new-chat-code-view-dark');
    const before = new Set((await chats()).map(chat => chat.id));
    await geode.model.script('Ready to code.');
    const composer = page.locator('[data-testid="composer"] textarea').first();
    await composer.fill('Start a code chat from the composer');
    await composer.press('Enter');
    const created = await until(chats, list => list.some(chat => !before.has(chat.id)), 'the composer chat');
    expect(created.find(chat => !before.has(chat.id))!.marks).toEqual(['code']);
    await page.reload();
    await bar.waitFor();
    await until(async () => view.getByRole('button', { name: 'Code', exact: true }).getAttribute('aria-pressed'), value => value === 'true', 'code view after reload');

    // A code chat with a delegation's changes and an owner edit.
    wrappers({ FAKE_WRITE: 'src/parser.ts=export function parse(text: string) { return text.trim() }\\n;docs/notes.md=# Parser notes\\n\\nTrim input before parsing.\\n' });
    const settings = (await route('/settings/code')).body;
    for (const id of ['claude', 'codex', 'pi']) settings.harnesses[id].binaryPath = join(bin, id);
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
    await bar.getByText('Code chat', { exact: true }).waitFor();
    const branch = bar.getByRole('button', { name: /^Branch main, 1 ahead/ });
    const changes = bar.getByRole('button', { name: /^3 changed files/ });
    await branch.waitFor(); await changes.waitFor();
    await bar.getByRole('button', { name: 'Delegations', exact: true }).waitFor();
    const usage = bar.getByRole('button', { name: /^Plan usage/ });
    await usage.waitFor();
    await shot(page, 'code-chat-indicators-dark', page.locator('[data-geode-keep-clear]').first());

    // Changes widget: the diff by file, attributed to the delegation; Commit.
    await changes.click();
    const widget = page.getByRole('group', { name: 'Changes', exact: true });
    await widget.waitFor();
    await widget.getByRole('region', { name: 'Changed by Trim parser input' }).waitFor();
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

    // A code chat in chat view keeps its badge and loses only the indicators.
    await view.getByRole('button', { name: 'Chat', exact: true }).click();
    await bar.getByText('Code chat', { exact: true }).waitFor();
    expect(await bar.getByRole('button', { name: /^Branch/ }).count()).toBe(0);
    await shot(page, 'code-chat-in-chat-view-dark');
    // A plain chat in code view keeps chat behaviour and says so.
    const plain = (await chats()).find(chat => chat.title === 'Plain chat')!;
    await view.getByRole('button', { name: 'Code', exact: true }).click();
    await page.locator(`[data-chat-id="${plain.id}"]`).first().click();
    await bar.getByText('Plain chat', { exact: true }).waitFor();
    await bar.getByRole('button', { name: /^Branch feature\/parser/ }).waitFor();
    await shot(page, 'plain-chat-in-code-view-dark');

    // Light theme and a narrow window.
    await theme(page, 'light');
    await page.locator(`[data-chat-id="${chatId}"]`).first().click();
    await bar.getByText('Code chat', { exact: true }).waitFor();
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
    await view.getByRole('button', { name: 'Chat', exact: true }).click();
    await shot(page, 'code-chat-in-chat-view-light');
    await view.getByRole('button', { name: 'Code', exact: true }).click();
    await page.locator(`[data-chat-id="${plain.id}"]`).first().click();
    await bar.getByText('Plain chat', { exact: true }).waitFor();
    await shot(page, 'plain-chat-in-code-view-light');
    await page.setViewportSize({ width: 390, height: 844 });
    await bar.waitFor();
    expect(await bar.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await shot(page, 'plain-chat-in-code-view-light-390');
    await page.setViewportSize({ width: 1440, height: 900 });
    await theme(page, 'dark');
  }, 240_000);

  test('the Code settings page shows harness status, saves through Settings and keeps drafts on conflicts', async () => {
    const page = await geode.render({ viewport: { width: 1440, height: 900 } });
    await page.locator('[data-nav="shards"]').click();
    await page.getByRole('tab', { name: 'Installed', exact: true }).click();
    await page.getByRole('list', { name: 'Installed Shards' }).getByRole('button', { name: 'Code Mode', exact: true }).click();
    const panel = page.locator('[data-shard-detail="code"]');
    await panel.getByRole('tab', { name: 'Settings', exact: true }).click();
    const settings = panel.locator('[data-shard-section="settings"]');
    await settings.getByText(/Ready · 2\.1\.310/).first().waitFor();
    await shot(page, 'settings-dark');
    await settings.getByText('Full access · default model · default effort').click();
    await settings.getByLabel('Permissions').first().waitFor();
    await shot(page, 'settings-harness-options-dark');
    await settings.getByLabel('Default harness').selectOption('codex');
    await settings.getByRole('switch', { name: 'Worktree by default' }).click();
    await settings.getByLabel('Branch prefix').fill('agents/');
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    await until(() => route('/settings/code'), value => value.body.defaultHarness === 'codex' && value.body.worktrees.byDefault && value.body.worktrees.branchPrefix === 'agents/', 'saved settings');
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
    await theme(page, 'light');
    await shot(page, 'settings-light');
    await page.mouse.wheel(0, 1200);
    await shot(page, 'settings-light-lower');
    await theme(page, 'dark');
    await page.mouse.wheel(0, 1200);
    await shot(page, 'settings-dark-lower');
  }, 120_000);
});

describe('D3 server restart', () => {
  test('restart interrupts the job and reconciles the Native ledger without replay; Resume reviews the interruption', async () => {
    const fake = gatedHarness();
    const chatId = await createChat('Interrupted across restart', repo(), ['code']);
    try {
      const call = delegateCall('Greeting across restart');
      await geode.model.script([call], 'The harness is still working.');
      await geode.chats.send(chatId, 'Start work that will be interrupted by a restart.');
      const { job } = await waitingJob(chatId, call.id);
      await until(async () => fake.pids(), pids => pids.length === 2, 'the fake process tree');
      expect(fake.pids().every(alive)).toBe(true);
      const ledger = (await route(`/delegations?chat=${chatId}`)).body.delegations[0];
      expect(ledger).toMatchObject({ status: 'running' });
      const bootMarker = join(geode.home, 'safe-mode.json');
      const before = JSON.parse(readFileSync(bootMarker, 'utf8')).boot;
      await geode.model.script('I reviewed the interrupted delegation; it was not replayed.');
      // Request a normal-mode restart through the real owner route, keeping Shards enabled.
      await geode.owner.action({ type: 'shard', input: { operation: 'safe-mode', enabled: false } });
      await until(async () => JSON.parse(readFileSync(bootMarker, 'utf8')).boot, value => typeof value === 'number' && value !== before, 'the restarted server', 60_000);
      const reconciled = await until(async () => {
        try { return await route(`/delegations?chat=${chatId}`); } catch { return undefined; }
      }, value => value?.body.delegations?.[0]?.status === 'interrupted', 'the reconciled Native ledger');
      expect(reconciled!.body.delegations[0]).toMatchObject({ id: ledger.id, status: 'interrupted' });
      expect(await jobs(chatId)).toEqual([expect.objectContaining({ id: job.id, status: 'interrupted' })]);
      expect((await chatView(chatId)).chat.run?.status).toBe('interrupted');
      expect(await geode.model.requests()).toHaveLength(0);
      await expectTreeStopped(fake);
      expect(fake.calls()).toHaveLength(1);
      await geode.owner.action({ type: 'resume', chatId });
      const resumed = await geode.chats.wait(chatId);
      expect(resumed.messages.at(-1)?.text).toBe('I reviewed the interrupted delegation; it was not replayed.');
      const requests = await geode.model.requests();
      expect(requests).toHaveLength(1);
      expect(jobNotes(requests[0]!)).toContain(`"${job.title}" interrupted`);
      expect(fake.calls()).toHaveLength(1);
      expect((await jobs(chatId))[0]).toMatchObject({ id: job.id, status: 'interrupted' });
    } finally {
      await geode.owner.action({ type: 'stop', chatId });
      wrappers({ FAKE_WRITE: 'hello.txt=hi\\n' });
    }
  }, 90_000);
});
