import { afterAll, describe, expect, test } from 'bun:test';
import { detectAll, startDelegation, ADAPTERS } from '../server/harness/registry';
import type { Detection, HarnessAdapter, HarnessId } from '../server/harness/types';
import { CODING_PROMPT, gitStatusNote, harnessNote } from '../server/prompt';
import { HarnessStatusCache, handleRoute, SETTINGS_PATH, type Store } from '../server/routes';
import { chooseHarness, defaultSettings, normalizeSettings, runSettings, validateSettings } from '../server/settings';
import { status } from '../server/git/service';
import { cleanupTemps, fakeHarnesses, repo } from './helpers';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

afterAll(cleanupTemps);

const detection = (harness: HarnessId, usable: boolean, extra: Partial<Detection> = {}): Detection => ({ harness, name: harness, installed: usable, usable, auth: { mode: usable ? 'plan' : 'unknown' }, ...(usable ? { version: '1.0.0' } : { problem: `${harness} missing` }), ...extra });
const all = (claude: boolean, codex: boolean, pi: boolean) => ({ claude: detection('claude', claude), codex: detection('codex', codex), pi: detection('pi', pi) });

describe('Code settings model (D10)', () => {
  test('defaults: full-permission profiles, automatic default, worktrees off, geode/ prefix', () => {
    const value = defaultSettings();
    expect(value).toEqual({
      defaultHarness: 'auto',
      harnesses: {
        claude: { enabled: true, binaryPath: '', model: '', effort: '', permission: 'bypassPermissions' },
        codex: { enabled: true, binaryPath: '', model: '', effort: '', permission: 'full', network: true },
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
    value.harnesses.codex.permission = 'bypassPermissions';
    value.worktrees.branchPrefix = '../x';
    value.worktrees.location = 'relative';
    value.indicators.extra = true;
    const result = validateSettings(value);
    expect(result.ok).toBe(false);
    expect(Object.keys((result as { errors: Record<string, string> }).errors).sort()).toEqual([
      'defaultHarness', 'harnesses.claude.binaryPath', 'harnesses.claude.effort', 'harnesses.codex.permission',
      'harnesses.pi.model', 'indicators.extra', 'worktrees.branchPrefix', 'worktrees.location',
    ]);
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

  test('harness choice: named, default, automatic order, or raw coding', () => {
    const settings = defaultSettings();
    expect(chooseHarness(settings, all(true, true, true))).toEqual({ harness: 'claude', reason: 'automatic' });
    expect(chooseHarness(settings, all(false, true, true))).toEqual({ harness: 'codex', reason: 'automatic' });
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
  const memory = (): Store & { data: Map<string, unknown> } => {
    const data = new Map<string, unknown>();
    return { data, get: async key => data.get(key) ?? null, set: async (key, value) => { data.set(key, value); } };
  };

  test('GET returns defaults, PUT validates fully and stores', async () => {
    const store = memory(), cache = new HarnessStatusCache(30_000, async () => all(true, false, false), async () => []);
    expect(await (await handleRoute({ method: 'GET', path: SETTINGS_PATH }, store, cache)).json()).toEqual(defaultSettings());
    const bad = await handleRoute({ method: 'PUT', path: SETTINGS_PATH, body: JSON.stringify({ ...defaultSettings(), defaultHarness: 'gemini' }) }, store, cache);
    expect(bad.status).toBe(400);
    expect((await bad.json()).fields).toHaveProperty('defaultHarness');
    expect((await handleRoute({ method: 'PUT', path: SETTINGS_PATH, body: '{' }, store, cache)).status).toBe(400);
    const next = { ...defaultSettings(), defaultHarness: 'none' };
    expect((await handleRoute({ method: 'PUT', path: SETTINGS_PATH, body: JSON.stringify(next) }, store, cache)).status).toBe(200);
    expect(store.data.get('settings')).toEqual(next);
    expect((await handleRoute({ method: 'DELETE', path: SETTINGS_PATH }, store, cache)).status).toBe(405);
    expect((await handleRoute({ method: 'GET', path: '/nope' }, store, cache)).status).toBe(404);
  });

  test('harness status is cached, refreshable and asks Codex for plan usage only when usable', async () => {
    let calls = 0, usageCalls = 0;
    const cache = new HarnessStatusCache(30_000, async () => { calls++; return all(false, true, false); }, async () => { usageCalls++; return [{ harness: 'codex', window: 'primary', usedPercent: 10 }]; });
    const store = memory();
    const first = await (await handleRoute({ method: 'GET', path: '/harnesses' }, store, cache)).json();
    expect(first.usage).toEqual({ codex: [{ harness: 'codex', window: 'primary', usedPercent: 10 }] });
    await handleRoute({ method: 'GET', path: '/harnesses' }, store, cache);
    expect([calls, usageCalls]).toEqual([1, 1]);
    await handleRoute({ method: 'GET', path: '/harnesses?refresh=1' }, store, cache);
    expect(calls).toBe(2);
  });

  test('binary path overrides reach detection', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const seen: unknown[] = [];
    const cache = new HarnessStatusCache(30_000, async options => { seen.push(options); return all(true, false, false); }, async () => []);
    const settings = defaultSettings(); settings.harnesses.claude.binaryPath = `${fake.bin}/claude`;
    await cache.get(settings);
    expect(seen).toEqual([{ claude: { binaryPath: `${fake.bin}/claude` }, codex: {}, pi: {} }]);
  });
});

describe('adapter registry', () => {
  test('a detector that throws disables only its own harness', async () => {
    const fake = fakeHarnesses();
    const broken: HarnessAdapter = { ...ADAPTERS.claude, detect: async () => { throw new Error('exploded'); } };
    const result = await detectAll({ codex: { env: fake.env }, pi: { env: fake.env } }, { ...ADAPTERS, claude: broken });
    expect(result.claude).toMatchObject({ usable: false, problem: 'Detection failed: exploded' });
    expect(result.codex.usable).toBe(true);
    expect(result.pi.usable).toBe(true);
  });

  test('a broken CLI disables only its adapter', async () => {
    const fake = fakeHarnesses();
    const env = fake.with({ FAKE_VERSION: 'broken' });
    const result = await detectAll({ claude: { env }, codex: { env: fake.env }, pi: { env: fake.env } });
    expect([result.claude.usable, result.codex.usable, result.pi.usable]).toEqual([false, true, true]);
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
    expect(CODING_PROMPT).toContain('You decide what to delegate');
    expect(CODING_PROMPT).toContain('substantial changes');
    expect(CODING_PROMPT).toContain('If the owner names a harness');
    expect(CODING_PROMPT).toContain('When no harness is available, do the work yourself');
    expect(CODING_PROMPT).not.toMatch(/\$\{|undefined/);
  });

  test('the harness note names the default, other and unavailable harnesses', () => {
    const settings = defaultSettings();
    expect(harnessNote(settings, all(true, true, false))).toBe('Default harness: Claude Code 1.0.0.\nAlso available: Codex 1.0.0.\nUnavailable: pi: pi missing.');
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
