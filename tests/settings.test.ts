import { afterAll, describe, expect, test } from 'bun:test';
import { detectAll, startDelegation, ADAPTERS } from '../server/harness/registry';
import type { Detection, HarnessAdapter, HarnessId } from '../server/harness/types';
import { CODING_PROMPT, gitStatusNote, harnessNote } from '../server/prompt';
import { HarnessStatusCache, handleRoute, SETTINGS_PATH, settingsRevision, type RouteDeps } from '../server/routes';
import { DelegationService } from '../server/delegation-service';
import { memoryKV } from '../server/store';
import { chooseHarness, defaultSettings, normalizeSettings, runSettings, validateSettings } from '../server/settings';
import { status } from '../server/git/service';
import { cleanupTemps, fakeHarnesses, repo } from './helpers';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

afterAll(cleanupTemps);

const detection = (harness: HarnessId, usable: boolean, extra: Partial<Detection> = {}): Detection => ({ harness, name: harness, installed: usable, usable, auth: { mode: usable ? 'plan' : 'unknown' }, ...(usable ? { version: '1.0.0' } : { problem: `${harness} missing` }), ...extra });
const all = (claude: boolean, codex: boolean, pi: boolean, agy = false) => ({ claude: detection('claude', claude), codex: detection('codex', codex), agy: detection('agy', agy), pi: detection('pi', pi) });

describe('Code settings model (D10)', () => {
  test('defaults: full-permission profiles, automatic default, worktrees off, geode/ prefix', () => {
    const value = defaultSettings();
    expect(value).toEqual({
      defaultHarness: 'auto',
      instructions: '',
      harnesses: {
        claude: { enabled: true, binaryPath: '', model: '', effort: '', permission: 'bypassPermissions' },
        codex: { enabled: true, binaryPath: '', model: '', effort: '', permission: 'full', network: true },
        agy: { enabled: true, binaryPath: '', model: '', effort: '', permission: 'dangerously-skip-permissions' },
        pi: { enabled: true, binaryPath: '', model: '', effort: '', permission: 'unrestricted' },
      },
      worktrees: { byDefault: false, location: '', branchPrefix: 'geode/', autoCleanup: false },
      indicators: { branch: true, changes: true, delegations: true, usage: true },
    });
    expect(validateSettings(value)).toEqual({ ok: true, value });
  });

  test('validation reports flat field errors', () => {
    const value = defaultSettings() as unknown as Record<string, any>;
    value.defaultHarness = 'codex';
    value.harnesses.codex.enabled = false;
    value.harnesses.claude.effort = 'ultra';
    value.harnesses.claude.binaryPath = 'claude';
    value.harnesses.pi.model = 'anthropic/x';
    value.harnesses.agy.effort = 'ultra';
    value.harnesses.agy.permission = 'auto';
    value.harnesses.codex.permission = 'bypassPermissions';
    value.instructions = 'x'.repeat(8_001);
    value.worktrees.branchPrefix = '../x';
    value.worktrees.location = 'relative';
    value.indicators.extra = true;
    const result = validateSettings(value);
    expect(result.ok).toBe(false);
    expect(Object.keys((result as { errors: Record<string, string> }).errors).sort()).toEqual([
      'defaultHarness', 'harnesses.agy.effort', 'harnesses.agy.permission', 'harnesses.claude.binaryPath', 'harnesses.claude.effort', 'harnesses.codex.permission',
      'indicators.extra', 'instructions', 'worktrees.branchPrefix', 'worktrees.location',
    ]);
    // Provider-prefixed pi models are the owner's configured providers; 8,000 characters of instructions fit and are trimmed.
    const fits = { ...defaultSettings(), instructions: `  ${'y'.repeat(7_996)}  ` };
    fits.harnesses.pi.model = 'anthropic/claude-x';
    expect(validateSettings(fits)).toMatchObject({ ok: true, value: { instructions: 'y'.repeat(7_996), harnesses: { pi: { model: 'anthropic/claude-x' } } } });
    expect(validateSettings({ ...defaultSettings(), instructions: 5 })).toMatchObject({ ok: false, errors: { instructions: expect.stringContaining('8,000') } });
    expect(validateSettings({})).toMatchObject({ ok: false, errors: { harnesses: 'Required.', defaultHarness: expect.any(String) } });
  });

  test('normalization keeps valid stored values and resets only invalid or missing ones', () => {
    const stored = { defaultHarness: 'pi', harnesses: { claude: { model: 'opus', effort: 'bogus' }, codex: { network: false } }, worktrees: { branchPrefix: 'me/' }, unknown: 1 };
    const value = normalizeSettings(stored);
    expect(value.defaultHarness).toBe('pi');
    expect(value.harnesses.claude).toMatchObject({ model: 'opus', effort: '', permission: 'bypassPermissions' });
    expect(value.harnesses.codex.network).toBe(false);
    expect(value.worktrees.branchPrefix).toBe('me/');
    expect(normalizeSettings(null)).toEqual(defaultSettings());
  });

  test('settings saved before Antigravity and instructions existed normalize to their defaults', () => {
    const { agy: _, ...harnesses } = defaultSettings().harnesses;
    const { instructions: __, ...older } = { ...defaultSettings(), defaultHarness: 'codex' as const, harnesses: { ...harnesses, codex: { ...harnesses.codex, model: 'gpt-6.1-sol' } } };
    expect(validateSettings(older).ok).toBe(false);
    const value = normalizeSettings(older);
    expect(value).toMatchObject({ defaultHarness: 'codex', instructions: '', harnesses: { codex: { model: 'gpt-6.1-sol' }, agy: defaultSettings().harnesses.agy } });
    expect(validateSettings(value).ok).toBe(true);
    expect(normalizeSettings({ ...defaultSettings(), instructions: 'x'.repeat(9_000) }).instructions).toBe('');
  });

  test('harness choice: named, default, automatic order, or raw coding', () => {
    const settings = defaultSettings();
    expect(chooseHarness(settings, all(true, true, true))).toEqual({ harness: 'claude', reason: 'automatic' });
    expect(chooseHarness(settings, all(false, true, true))).toEqual({ harness: 'codex', reason: 'automatic' });
    expect(chooseHarness(settings, all(false, false, true, true))).toEqual({ harness: 'agy', reason: 'automatic' });
    expect(chooseHarness(settings, all(true, true, true), 'pi')).toEqual({ harness: 'pi', reason: 'requested' });
    expect(() => chooseHarness(settings, all(true, false, true), 'codex')).toThrow('codex missing');
    expect(chooseHarness({ ...settings, defaultHarness: 'pi' }, all(true, true, true))).toEqual({ harness: 'pi', reason: 'default' });
    expect(chooseHarness({ ...settings, defaultHarness: 'none' }, all(true, true, true))).toMatchObject({ harness: null, reason: 'none-configured' });
    expect(chooseHarness(settings, all(false, false, false))).toMatchObject({ harness: null, reason: 'none-available' });
    const off = defaultSettings(); off.harnesses.claude.enabled = false;
    expect(chooseHarness(off, all(true, true, true))).toEqual({ harness: 'codex', reason: 'automatic' });
    expect(() => chooseHarness(off, all(true, true, true), 'claude')).toThrow('turned off');
  });

  test('run options come from the harness settings', () => {
    const settings = defaultSettings();
    Object.assign(settings.harnesses.codex, { model: 'gpt-6.1-sol', effort: 'high', permission: 'workspace-write', network: false, binaryPath: '/opt/codex' });
    expect(runSettings(settings, 'codex')).toEqual({ binaryPath: '/opt/codex', model: 'gpt-6.1-sol', effort: 'high', permission: 'workspace-write', network: false });
    expect(runSettings(settings, 'claude')).toEqual({ permission: 'bypassPermissions' });
  });
});

describe('settings and harness routes', () => {
  const setup = (cache = new HarnessStatusCache(30_000, async () => all(true, false, false), async () => [])) => {
    const kv = memoryKV(), events: unknown[] = [];
    const deps: RouteDeps = { kv, harnesses: cache, delegations: new DelegationService(kv), shardId: 'code', label: 'Code', chatFolder: async () => { throw new Error('no chats'); }, emit: (name, data) => { events.push({ name, data }); } };
    const call = (method: string, path: string, body?: unknown) => handleRoute({ method, path, body: () => body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body) }, deps);
    return { kv, deps, events, call };
  };

  test('GET returns defaults with a revision; PUT validates fully, stores and signals forms', async () => {
    const { kv, events, call } = setup();
    const first = await call('GET', SETTINGS_PATH);
    expect(await first.json()).toEqual(defaultSettings());
    expect(first.headers.get('x-code-settings-revision')).toBe(settingsRevision(defaultSettings()));
    const bad = await call('PUT', SETTINGS_PATH, { ...defaultSettings(), defaultHarness: 'gemini' });
    expect(bad.status).toBe(400);
    expect((await bad.json()).fields).toHaveProperty('defaultHarness');
    expect((await call('PUT', SETTINGS_PATH, '{')).status).toBe(400);
    const next = { ...defaultSettings(), defaultHarness: 'none' };
    const saved = await call('PUT', SETTINGS_PATH, next);
    expect(saved.status).toBe(200);
    expect(kv.data.get('settings')).toEqual(next);
    expect(events).toEqual([{ name: 'settings', data: { revision: settingsRevision(next) } }]);
    expect((await call('DELETE', SETTINGS_PATH)).status).toBe(405);
    expect((await call('GET', '/nope')).status).toBe(404);
  });

  test('a PUT based on an older revision is refused without writing', async () => {
    const { kv, call } = setup();
    const base = (await call('GET', SETTINGS_PATH)).headers.get('x-code-settings-revision')!;
    expect((await call('PUT', `${SETTINGS_PATH}?base=${base}`, { ...defaultSettings(), defaultHarness: 'pi' })).status).toBe(200);
    const stale = await call('PUT', `${SETTINGS_PATH}?base=${base}`, { ...defaultSettings(), defaultHarness: 'codex' });
    expect(stale.status).toBe(409);
    expect((await stale.json()).code).toBe('shard_settings_changed');
    expect((kv.data.get('settings') as { defaultHarness: string }).defaultHarness).toBe('pi');
    // Key order is not a change.
    expect(settingsRevision({ a: 1, b: [1, { c: 2, d: 3 }] })).toBe(settingsRevision({ b: [1, { d: 3, c: 2 }], a: 1 }));
  });

  test('the view toggle persists and signals other windows', async () => {
    const { kv, events, call } = setup();
    expect(await (await call('GET', '/state')).json()).toMatchObject({ shardId: 'code', label: 'Code', view: 'chat' });
    expect((await call('PUT', '/view', { view: 'editor' })).status).toBe(400);
    expect((await call('PUT', '/view', { view: 'code' })).status).toBe(200);
    expect(kv.data.get('view')).toEqual({ view: 'code' });
    expect(await (await call('GET', '/state')).json()).toMatchObject({ view: 'code' });
    expect(events).toEqual([{ name: 'view', data: { view: 'code' } }]);
  });

  test('harness status is cached, refreshable and asks Codex for plan usage only when usable', async () => {
    let calls = 0, usageCalls = 0;
    const cache = new HarnessStatusCache(30_000, async () => { calls++; return all(false, true, false); }, async () => { usageCalls++; return [{ harness: 'codex', window: 'primary', usedPercent: 10 }]; });
    const { call } = setup(cache);
    const first = await (await call('GET', '/harnesses')).json();
    expect(first.usage).toEqual({ codex: { reports: [{ harness: 'codex', window: 'primary', usedPercent: 10 }], at: expect.any(Number), source: 'live' } });
    await call('GET', '/harnesses');
    expect([calls, usageCalls]).toEqual([1, 1]);
    await call('GET', '/harnesses?refresh=1');
    expect(calls).toBe(2);
  });

  test('peek answers from the last result and refreshes in the background', async () => {
    let calls = 0;
    const cache = new HarnessStatusCache(0, async () => { calls++; await Bun.sleep(50); return all(true, false, false); }, async () => []);
    expect(await cache.peek(defaultSettings(), 5)).toBeUndefined();
    expect((await cache.peek(defaultSettings(), 1_000))?.detections.claude.usable).toBe(true);
    const started = Date.now();
    expect((await cache.peek(defaultSettings(), 1_000))?.detections.claude.usable).toBe(true);
    expect(Date.now() - started).toBeLessThan(40);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  test('binary path overrides reach detection', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const seen: unknown[] = [];
    const cache = new HarnessStatusCache(30_000, async options => { seen.push(options); return all(true, false, false); }, async () => []);
    const settings = defaultSettings(); settings.harnesses.claude.binaryPath = `${fake.bin}/claude`;
    await cache.get(settings);
    expect(seen).toEqual([{ claude: { binaryPath: `${fake.bin}/claude` }, codex: {}, agy: {}, pi: {} }]);
  });
});

describe('adapter registry', () => {
  test('a detector that throws disables only its own harness', async () => {
    const fake = fakeHarnesses();
    const broken: HarnessAdapter = { ...ADAPTERS.claude, detect: async () => { throw new Error('exploded'); } };
    const result = await detectAll({ codex: { env: fake.env }, agy: { env: fake.env }, pi: { env: fake.env } }, { ...ADAPTERS, claude: broken });
    expect(result.claude).toMatchObject({ usable: false, problem: 'Detection failed: exploded' });
    expect(result.codex.usable).toBe(true);
    expect(result.agy.usable).toBe(true);
    expect(result.pi.usable).toBe(true);
  });

  test('a broken CLI disables only its adapter', async () => {
    const fake = fakeHarnesses();
    const env = fake.with({ FAKE_VERSION: 'broken' });
    const result = await detectAll({ claude: { env }, codex: { env: fake.env }, agy: { env }, pi: { env: fake.env } });
    expect([result.claude.usable, result.codex.usable, result.agy.usable, result.pi.usable]).toEqual([false, true, false, true]);
  });

  test('startDelegation settles once and stop() cancels', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    const delegation = startDelegation('pi', { prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'hang' }) });
    await Bun.sleep(1500);
    delegation.stop();
    expect((await delegation.result).status).toBe('cancelled');
    const thrown = startDelegation('pi', { prompt: 'x', cwd: '/' }, { ...ADAPTERS, pi: { ...ADAPTERS.pi, run: async () => { throw new Error('bug'); } } });
    expect(await thrown.result).toMatchObject({ status: 'failed', error: { code: 'adapter_error', message: 'bug' } });
  });
});

describe('prompt and note drafts (D5)', () => {
  test('the coding prompt is static and states the delegation policy', () => {
    expect(CODING_PROMPT).toContain('the harness does the coding');
    expect(CODING_PROMPT).toContain('straight away: do not explore the code or change anything first');
    // Shard tools are namespaced `shard_<id>__<tool>` by core; this Shard's id is `code`.
    expect(CODING_PROMPT).toContain('`shard_code__delegate` through call_tool');
    expect(CODING_PROMPT).toContain('Omit `task` so the owner\'s message is forwarded to the harness exactly as written');
    expect(CODING_PROMPT).toContain('add no requirements, tests or steps they did not ask for');
    expect(CODING_PROMPT).toContain('end your turn with one short line');
    expect(CODING_PROMPT).toContain('relay it in at most three sentences');
    expect(CODING_PROMPT).toContain('A harness result counts as checked');
    expect(CODING_PROMPT).toContain('If the owner names a harness');
    expect(CODING_PROMPT).toContain('Follow the owner\'s orchestrator instructions when a note gives them, passing `harness`, `model` and `effort`');
    expect(CODING_PROMPT).toContain('When no harness is available, you write the code yourself');
    expect(CODING_PROMPT).not.toMatch(/\$\{|undefined/);
  });

  test('the harness note names the default, other, unavailable and turned-off harnesses with their model and effort', () => {
    const settings = defaultSettings();
    expect(harnessNote(settings, all(true, true, false))).toBe('Default harness: Claude Code 1.0.0 (harness default).\nAlso available: Codex 1.0.0 (harness default).\nUnavailable: Antigravity: agy missing; pi: pi missing.');
    Object.assign(settings.harnesses.codex, { model: 'gpt-6-astra', effort: 'high' });
    settings.harnesses.claude.effort = 'low';
    settings.harnesses.pi.enabled = false;
    expect(harnessNote(settings, all(true, true, false, true))).toBe('Default harness: Claude Code 1.0.0 (low effort).\nAlso available: Codex 1.0.0 (model gpt-6-astra, high effort), Antigravity 1.0.0 (harness default).\nTurned off: pi.');
    expect(harnessNote(settings, all(false, false, false))).toContain('Geode codes directly');
  });

  test('the git-status note summarises branch, tracking and bounded changes', async () => {
    const dir = repo();
    expect(gitStatusNote(await status(dir))).toBe('Git: branch main, no upstream.\nWorking tree clean.');
    for (let index = 0; index < 22; index++) writeFileSync(join(dir, `f${index}.txt`), 'x\n');
    const note = gitStatusNote(await status(dir), [{ id: 'd1', harness: 'codex', title: 'Add tests', folder: dir, startedAt: 0 }]);
    expect(note).toContain('22 changed files (+22 −0):');
    expect(note).toContain('- f0.txt (untracked, +1 −0)');
    expect(note).toContain('- …and 2 more');
    expect(note).toContain('Running delegation: "Add tests" (Codex)');
    expect(gitStatusNote(null)).toBe('This folder is not a git repository.');
  });
});
