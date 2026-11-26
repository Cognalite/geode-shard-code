import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { agyArgs, detectAgy, MAX_AGY_PROMPT, runAgy } from '../server/harness/agy';
import { alive, cleanupTemps, collect, fakeHarnesses, groupAlive, repo, tempDir, waitFor } from './helpers';

afterAll(cleanupTemps);
const CONVERSATION = '68850da3-b8ee-42e7-a9ff-ce06b36befd3';
const BASE = ['--output-format', 'stream-json', '--disable-slash-commands'];

describe('Antigravity detection', () => {
  test('reports version, sign-in and the listed models', async () => {
    const fake = fakeHarnesses({ only: ['agy'] });
    const detection = await detectAgy({ env: fake.env });
    expect(detection).toMatchObject({ harness: 'agy', name: 'Antigravity', installed: true, usable: true, version: '1.5.16', auth: { mode: 'signed-in' }, models: ['gemini-4-neon-high', 'claude-opus-5-5-low'] });
    expect(detection.path).toBe(fake.path('agy'));
  });

  test('a missing, signed-out, unreadable or broken CLI is unusable', async () => {
    const fake = fakeHarnesses({ only: ['agy'] });
    expect(await detectAgy({ env: fakeHarnesses({ only: ['pi'] }).env })).toMatchObject({ installed: false, usable: false, problem: 'agy was not found on PATH.' });
    const signedOut = await detectAgy({ env: fake.with({ FAKE_AUTH: 'signedout' }) });
    expect(signedOut).toMatchObject({ installed: true, usable: false, auth: { mode: 'signed-out' }, problem: 'Antigravity is not signed in. Run `agy` to sign in.' });
    expect(signedOut.models).toBeUndefined();
    expect(await detectAgy({ env: fake.with({ FAKE_AUTH: 'broken' }) })).toMatchObject({ usable: false, auth: { mode: 'unknown' } });
    expect(await detectAgy({ env: fake.with({ FAKE_VERSION: 'broken' }) })).toMatchObject({ installed: true, usable: false, problem: 'agy --version failed.' });
  });
});

describe('Antigravity runs', () => {
  test('a run parses the conversation, write, summed step usage and final reply (recorded 1.5.16 stream)', async () => {
    const fake = fakeHarnesses({ only: ['agy'] });
    const cwd = repo();
    const { events, onEvent } = collect();
    const result = await runAgy({ prompt: 'Create hello.txt containing hi', cwd, env: fake.with({ FAKE_WRITE: 'hello.txt=hi' }), onEvent });
    expect(result).toMatchObject({
      harness: 'agy', status: 'completed', exitCode: 0, sessionId: '68850da3-0000-4000-8000-000000000000', text: 'ok\n', truncated: false,
      filesTouched: ['hello.txt'], rateLimits: [],
      usage: { inputTokens: 10165 + 2441, outputTokens: 301 + 23, cacheReadTokens: 8108, cacheWriteTokens: 0, reasoningTokens: 201 + 21, turns: 2 },
    });
    expect(readFileSync(join(cwd, 'hello.txt'), 'utf8')).toBe('hi');
    expect(events).toContainEqual({ type: 'progress', text: `write_file: ${join(cwd, 'hello.txt')}` });
    expect(events).toContainEqual({ type: 'file', path: 'hello.txt' });
    const [call] = fake.runs();
    expect(call!.argv).toEqual([...BASE, '--dangerously-skip-permissions', '--print=Create hello.txt containing hi']);
  });

  test('resume continues the conversation and counts only this run\'s usage', async () => {
    const fake = fakeHarnesses({ only: ['agy'] });
    const result = await runAgy({ prompt: 'Reply ok', cwd: repo(), resume: CONVERSATION, env: fake.env });
    // The result event reports the whole conversation (23,465 input tokens); the run's own step reported 10,859.
    expect(result).toMatchObject({ status: 'completed', sessionId: CONVERSATION, text: 'ok\n', filesTouched: [], usage: { inputTokens: 10859, outputTokens: 14, reasoningTokens: 12, turns: 1 } });
    expect(fake.runs()[0]!.argv).toEqual([...BASE, '--dangerously-skip-permissions', '--resume', CONVERSATION, '--print=Reply ok']);
  });

  test('model, effort and the tighter permission profiles map to flags', () => {
    expect(agyArgs({ prompt: '-x', cwd: '/', model: 'gemini-4-neon-high', effort: 'xhigh', permission: 'accept-edits' }))
      .toEqual([...BASE, '--mode', 'accept-edits', '--model', 'gemini-4-neon-high', '--effort', 'xhigh', '--print=-x']);
    expect(agyArgs({ prompt: 'x', cwd: '/', permission: 'plan' })).toEqual([...BASE, '--mode', 'plan', '--print=x']);
  });

  test('invalid options and over-long briefs refuse without starting a run', async () => {
    const fake = fakeHarnesses({ only: ['agy'] });
    for (const options of [{ permission: 'auto' }, { effort: 'ultra' }, { model: 'bad model' }, { resume: 'not-a-uuid' }, { prompt: ' ' }, { prompt: 'x'.repeat(MAX_AGY_PROMPT + 1) }]) {
      expect(await runAgy({ prompt: 'x', cwd: repo(), env: fake.env, ...options })).toMatchObject({ status: 'refused', error: { code: 'invalid_options' } });
    }
    expect(fake.runs()).toEqual([]);
  });

  test('API-key variables reach the child', async () => {
    const fake = fakeHarnesses({ only: ['agy'] });
    await runAgy({ prompt: 'x', cwd: repo(), env: fake.with({ ANTHROPIC_API_KEY: 'sk-ant', OPENAI_API_KEY: 'sk', KEEP_ME: 'yes' }) });
    expect(fake.runs()[0]!.env).toEqual({ ANTHROPIC_API_KEY: 'sk-ant', OPENAI_API_KEY: 'sk', KEEP_ME: 'yes' });
  });

  test('signed out refuses before starting', async () => {
    const fake = fakeHarnesses({ only: ['agy'] });
    expect(await runAgy({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_AUTH: 'signedout' }) })).toMatchObject({ status: 'refused', error: { code: 'harness_unavailable' } });
    expect(fake.runs()).toEqual([]);
  });

  test('an error result fails with its reason; a crash fails with the stderr tail', async () => {
    const fake = fakeHarnesses({ only: ['agy'] });
    expect(await runAgy({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'error' }) })).toMatchObject({ status: 'failed', error: { code: 'harness_error', message: 'model quota exhausted' } });
    expect(await runAgy({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'crash' }) })).toMatchObject({ status: 'failed', exitCode: 2, error: { code: 'harness_exited', message: expect.stringContaining('agy: panic') } });
  });

  test('Stop kills the whole process tree', async () => {
    const fake = fakeHarnesses({ only: ['agy'] });
    const pidfile = join(tempDir(), 'grandchild.pid');
    const controller = new AbortController();
    const running = runAgy({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'hang', FAKE_PIDFILE: pidfile }), signal: controller.signal });
    const grandchild = Number(await waitFor(() => existsSync(pidfile) && readFileSync(pidfile, 'utf8')));
    const root = await waitFor(() => fake.runs()[0]?.pid);
    expect(alive(grandchild)).toBe(true);
    controller.abort();
    expect(await running).toMatchObject({ status: 'cancelled', error: { code: 'cancelled' } });
    await waitFor(() => !alive(grandchild) && !groupAlive(root), 5000);
  });
});
