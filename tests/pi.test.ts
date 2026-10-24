import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectPi, piArgs, runPi } from '../server/harness/pi';
import { groupAlive } from '../server/platform/process-tree';
import { alive, cleanupTemps, collect, fakeHarnesses, repo, tempDir, waitFor } from './helpers';

afterAll(cleanupTemps);
const SESSION = '01a16c38-c321-744a-a576-782043159fa8';

describe('pi detection', () => {
  test('reports version and ChatGPT OAuth sign-in', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    expect(await detectPi({ env: fake.env })).toMatchObject({ installed: true, usable: true, version: '0.85.1', auth: { mode: 'plan', detail: 'ChatGPT' } });
    const check = fake.calls();
    expect(check).toEqual([]);
  });

  test('API-key, signed-out, unreadable and broken CLIs are unusable', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    expect(await detectPi({ env: fake.with({ FAKE_AUTH: 'apikey' }) })).toMatchObject({ usable: false, auth: { mode: 'api-key' } });
    expect(await detectPi({ env: fake.with({ FAKE_AUTH: 'signedout' }) })).toMatchObject({ usable: false, auth: { mode: 'signed-out', detail: 'credentials_not_configured' } });
    expect(await detectPi({ env: fake.with({ FAKE_AUTH: 'broken' }) })).toMatchObject({ usable: false, auth: { mode: 'unknown' } });
    expect(await detectPi({ env: fake.with({ FAKE_VERSION: 'broken' }) })).toMatchObject({ installed: true, usable: false });
  });
});

describe('pi runs', () => {
  test('a run parses the session, tools, files, summed usage and final reply', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    const { events, onEvent } = collect();
    const result = await runPi({ prompt: 'Create hello.txt containing hi', cwd: repo(), env: fake.env, onEvent });
    expect(result).toMatchObject({
      harness: 'pi', status: 'completed', sessionId: expect.stringMatching(/^01a16c38-/), filesTouched: ['hello.txt'],
      text: 'Created `hello.txt` containing `hi`.',
      usage: { inputTokens: 13917 + 131, outputTokens: 23 + 13, cacheReadTokens: 13824, cacheWriteTokens: 0, turns: 2, costUsd: expect.any(Number) },
      rateLimits: [],
    });
    expect(events).toContainEqual({ type: 'progress', text: 'write: hello.txt' });
    const [call] = fake.runs();
    expect(call!.argv).toEqual(['-p', '--mode', 'json', '--provider', 'openai-codex']);
    expect(call!.stdin).toBe('Create hello.txt containing hi');
  });

  test('resume opens the session and records edits', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    const result = await runPi({ prompt: 'Append there', cwd: repo(), resume: SESSION, env: fake.env });
    expect(result).toMatchObject({ status: 'completed', sessionId: SESSION, filesTouched: ['hello.txt'], text: 'Appended `there` as the second line.' });
    expect(fake.runs()[0]!.argv).toEqual(['-p', '--mode', 'json', '--provider', 'openai-codex', '--session', SESSION]);
  });

  test('model, thinking and the read-only profile map to flags; provider prefixes are refused', async () => {
    expect(piArgs({ prompt: 'x', cwd: '/', model: 'gpt-6.1-sol', effort: 'high', permission: 'read-only' })).toEqual(['-p', '--mode', 'json', '--provider', 'openai-codex', '--model', 'gpt-6.1-sol', '--thinking', 'high', '--tools', 'read,grep,find,ls']);
    const fake = fakeHarnesses({ only: ['pi'] });
    expect(await runPi({ prompt: 'x', cwd: repo(), env: fake.env, model: 'anthropic/claude-x' })).toMatchObject({ status: 'refused', error: { code: 'invalid_options' } });
    expect(fake.runs()).toEqual([]);
  });

  test('a model error fails even though pi exits 0', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    const result = await runPi({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'error' }) });
    expect(result).toMatchObject({ status: 'failed', exitCode: 0, error: { code: 'harness_error', message: expect.stringContaining('not supported') } });
  });

  test('Stop kills the whole process tree', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    const pidfile = join(tempDir(), 'grandchild.pid');
    const controller = new AbortController();
    const running = runPi({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'hang', FAKE_PIDFILE: pidfile }), signal: controller.signal });
    const grandchild = Number(await waitFor(() => existsSync(pidfile) && readFileSync(pidfile, 'utf8')));
    const root = await waitFor(() => fake.runs()[0]?.pid);
    controller.abort();
    expect(await running).toMatchObject({ status: 'cancelled' });
    await waitFor(() => !alive(grandchild) && !groupAlive(root), 5000);
  });
});

describe('pi billing guards (D7, O7)', () => {
  test('OpenAI API-key and endpoint variables are stripped from the child', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    await runPi({ prompt: 'x', cwd: repo(), env: fake.with({ OPENAI_API_KEY: 'sk-secret', OPENAI_BASE_URL: 'https://proxy.example', CODEX_API_KEY: 'k', KEEP_ME: 'yes' }) });
    expect(fake.runs()[0]!.env).toEqual({ KEEP_ME: 'yes' });
  });

  test('API-key auth for the ChatGPT provider refuses before any run starts', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    expect(await runPi({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_AUTH: 'apikey' }) })).toMatchObject({ status: 'refused', error: { code: 'billing_api_key' } });
    expect(fake.runs()).toEqual([]);
  });

  test('a reply from another provider stops the run', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    const started = Date.now();
    expect(await runPi({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'wrong-provider' }) })).toMatchObject({ status: 'refused', error: { code: 'billing_provider' } });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
