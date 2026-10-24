// Real-server journeys: the built Geode at GEODE_CHECKOUT runs this repository's committed HEAD as a
// Native Shard, with fake harness CLIs set as binary overrides (no real harness ever runs).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { GeodeFixture, TestModelRequest } from '@geode/shard-sdk/testing';
import { CODING_PROMPT } from '../server/prompt';
import { defaultSettings } from '../server/settings';
import { cleanupTemps, git, repo, tempDir } from './helpers';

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
    await geode.chats.wait(chatId);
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
  const screens = process.env.CODE_MODE_SCREENS ?? tempDir('code-mode-screens-');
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
