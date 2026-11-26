import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectPi, piArgs, runPi } from '../server/harness/pi';
import { alive, cleanupTemps, collect, fakeHarnesses, groupAlive, repo, tempDir, waitFor } from './helpers';

afterAll(cleanupTemps);
const DISCOVERY = ['--offline', '--no-approve', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes'];

describe('pi detection', () => {
  test('reports version and a signed-in provider from its model list', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    const detection = await detectPi({ env: fake.env });
    expect(detection).toMatchObject({ installed: true, usable: true, version: '0.85.1', auth: { mode: 'signed-in' } });
    expect(detection.models).toBeUndefined();
    expect(fake.calls()).toEqual([]);
  });

  test('no signed-in provider, an unreadable list and a broken CLI are unusable', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    expect(await detectPi({ env: fake.with({ FAKE_AUTH: 'signedout' }) })).toMatchObject({ usable: false, auth: { mode: 'signed-out' }, problem: expect.stringContaining('/login') });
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
    expect(call!.argv.slice(0, -2)).toEqual(['-p', '--mode', 'json', ...DISCOVERY]);
    expect(call!.argv.at(-2)).toBe('--session-dir');
    expect(call!.stdin).toBe('Create hello.txt containing hi');
  });

  test('resume opens the session and records edits', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    const cwd = repo();
    const first = await runPi({ prompt: 'Create hello.txt', cwd, env: fake.env });
    const result = await runPi({ prompt: 'Append there', cwd, resume: first.sessionId, env: fake.env });
    expect(result).toMatchObject({ status: 'completed', sessionId: first.sessionId, filesTouched: ['hello.txt'], text: 'Appended `there` as the second line.' });
    const [start, resume] = fake.runs();
    expect(resume!.argv.slice(0, -2)).toEqual(['-p', '--mode', 'json', ...DISCOVERY, '--session', first.sessionId!]);
    expect(resume!.argv.at(-1)).toBe(start!.argv.at(-1));
  });

  test('model (provider prefixes included), thinking and the read-only profile map to flags', async () => {
    expect(piArgs({ prompt: 'x', cwd: '/', model: 'anthropic/claude-x', effort: 'high', permission: 'read-only' })).toEqual(['-p', '--mode', 'json', ...DISCOVERY, '--model', 'anthropic/claude-x', '--thinking', 'high', '--tools', 'read,grep,find,ls']);
    const fake = fakeHarnesses({ only: ['pi'] });
    expect(await runPi({ prompt: 'x', cwd: repo(), env: fake.env, model: 'anthropic/claude-x' })).toMatchObject({ status: 'completed' });
    expect(fake.runs()[0]!.argv).toContain('anthropic/claude-x');
    for (const options of [{ model: 'bad model' }, { effort: 'extreme' }, { permission: 'yolo' }]) {
      expect(await runPi({ prompt: 'x', cwd: repo(), env: fake.env, ...options })).toMatchObject({ status: 'refused', error: { code: 'invalid_options' } });
    }
    expect(fake.runs()).toHaveLength(1);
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

describe('pi sign-in and environment (D3)', () => {
  test('API-key and endpoint variables reach the child with the owner\'s pi configuration', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    const vars = { OPENAI_API_KEY: 'sk-secret', ANTHROPIC_API_KEY: 'sk-ant', OPENAI_BASE_URL: 'https://proxy.example', KEEP_ME: 'yes' };
    await runPi({ prompt: 'x', cwd: repo(), env: fake.with(vars) });
    const [call] = fake.runs();
    expect(call!.env).toEqual(vars);
    expect(call!.argv).not.toContain('--provider');
  });

  test('without a signed-in provider the run refuses before starting', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    expect(await runPi({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_AUTH: 'signedout' }) })).toMatchObject({ status: 'refused', error: { code: 'harness_unavailable' } });
    expect(fake.runs()).toEqual([]);
  });
});


describe('pi terminal regressions', () => {
  test('a terminal turn succeeds when agent_end repeats more than 16 MiB', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    expect(await runPi({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'large-agent-end' }) })).toMatchObject({ status: 'completed', text: 'Created `hello.txt` containing `hi`.' });
  });

  test('an oversized transcript cannot hide the final assistant error', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    expect(await runPi({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'large-error-end' }) })).toMatchObject({ status: 'failed', error: { message: 'terminal error' } });
  });

  test('successful assistant text without a terminal signal is incomplete', async () => {
    const fake = fakeHarnesses({ only: ['pi'] });
    expect(await runPi({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'missing-terminal' }) })).toMatchObject({ status: 'failed', error: { code: 'harness_exited' } });
  });
});
