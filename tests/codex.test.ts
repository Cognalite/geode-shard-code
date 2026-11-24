import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { codexArgs, codexPlanUsage, detectCodex, runCodex } from '../server/harness/codex';
import type { RateLimitReport } from '../server/harness/types';
import { alive, cleanupTemps, collect, fakeHarnesses, groupAlive, repo, tempDir, waitFor } from './helpers';

afterAll(cleanupTemps);
const THREAD = '01a16c36-ffbb-7ed3-8971-18fb9738d57f';
const PLAN: RateLimitReport[] = [{ harness: 'codex', window: 'primary', windowMinutes: 10080, usedPercent: 48, resetsAt: 1793382069, status: 'allowed' }];

describe('Codex detection', () => {
  test('reports version and ChatGPT sign-in from stderr', async () => {
    const fake = fakeHarnesses({ only: ['codex'] });
    expect(await detectCodex({ env: fake.env })).toMatchObject({ installed: true, usable: true, version: '0.164.0', auth: { mode: 'plan', detail: 'ChatGPT' } });
  });

  test('API-key, signed-out, unreadable and broken CLIs are unusable', async () => {
    const fake = fakeHarnesses({ only: ['codex'] });
    expect(await detectCodex({ env: fake.with({ FAKE_AUTH: 'apikey' }) })).toMatchObject({ usable: false, auth: { mode: 'api-key' }, problem: expect.stringContaining('ChatGPT sign-in') });
    expect(await detectCodex({ env: fake.with({ FAKE_AUTH: 'signedout' }) })).toMatchObject({ usable: false, auth: { mode: 'signed-out' } });
    expect(await detectCodex({ env: fake.with({ FAKE_AUTH: 'broken' }) })).toMatchObject({ usable: false, auth: { mode: 'unknown' } });
    expect(await detectCodex({ env: fake.with({ FAKE_VERSION: 'broken' }) })).toMatchObject({ installed: true, usable: false });
    expect(await detectCodex({ env: fakeHarnesses({ only: ['pi'] }).env })).toMatchObject({ installed: false, usable: false });
  });

  test('plan usage comes from the app server only for ChatGPT accounts', async () => {
    const fake = fakeHarnesses({ only: ['codex'] });
    expect(await codexPlanUsage({ env: fake.env })).toEqual(PLAN);
    expect(await codexPlanUsage({ env: fake.with({ FAKE_AUTH: 'apikey' }) })).toEqual([]);
  });
});

describe('Codex runs', () => {
  test('a run parses the thread, commands, final message, usage and plan windows', async () => {
    const fake = fakeHarnesses({ only: ['codex'] });
    const cwd = repo();
    const { events, onEvent } = collect();
    const result = await runCodex({ prompt: 'Create hello.txt containing hi', cwd, env: fake.with({ FAKE_WRITE: 'hello.txt=hi\\n' }), onEvent });
    expect(result).toMatchObject({
      harness: 'codex', status: 'completed', exitCode: 0,
      text: `Created [hello.txt](${join(cwd, 'hello.txt')}) with \`hi\` followed by a newline.`,
      usage: { inputTokens: 41420 - 27648, cacheReadTokens: 27648, cacheWriteTokens: 0, outputTokens: 72, reasoningTokens: 0, turns: 1 },
      rateLimits: PLAN,
    });
    // This run edited through a shell command: no harness-reported file; git attribution covers it.
    expect(result.filesTouched).toEqual([]);
    expect(result.sessionId).toMatch(/^01a16c36-/);
    expect(events).toContainEqual({ type: 'progress', text: expect.stringContaining('Running: /bin/bash -lc') });
    const [call] = fake.runs();
    expect(call!.argv).toEqual(['exec', '--json', '-c', "model_provider='openai'", '--skip-git-repo-check', '--ignore-rules', '--dangerously-bypass-approvals-and-sandbox', '-']);
    expect(call!.stdin).toBe('Create hello.txt containing hi');
  });

  test('resume continues the thread and records file changes', async () => {
    const fake = fakeHarnesses({ only: ['codex'] });
    const result = await runCodex({ prompt: 'Replace hello.txt', cwd: repo(), resume: THREAD, env: fake.env });
    expect(result).toMatchObject({ status: 'completed', sessionId: THREAD, filesTouched: ['hello.txt'] });
    expect(fake.runs()[0]!.argv).toEqual(['exec', 'resume', '--json', '-c', "model_provider='openai'", '--skip-git-repo-check', '--ignore-rules', '--dangerously-bypass-approvals-and-sandbox', THREAD, '-']);
  });

  test('sandbox profiles, network, model and effort map to config overrides', () => {
    expect(codexArgs({ prompt: 'x', cwd: '/', permission: 'workspace-write', network: true, model: 'gpt-6.1-sol', effort: 'high' })).toEqual([
      'exec', '--json', '-c', "model_provider='openai'", '--skip-git-repo-check', '--ignore-rules',
      '-c', "sandbox_mode='workspace-write'", '-c', "approval_policy='never'", '-c', 'sandbox_workspace_write.network_access=true',
      '-m', 'gpt-6.1-sol', '-c', "model_reasoning_effort='high'", '-',
    ]);
    expect(codexArgs({ prompt: 'x', cwd: '/', permission: 'workspace-write' })).toContain('sandbox_workspace_write.network_access=false');
    expect(codexArgs({ prompt: 'x', cwd: '/', permission: 'read-only' })).toEqual(['exec', '--json', '-c', "model_provider='openai'", '--skip-git-repo-check', '--ignore-rules', '-c', "sandbox_mode='read-only'", '-c', "approval_policy='never'", '-']);
  });

  test('a failed turn reports the inner API message', async () => {
    const fake = fakeHarnesses({ only: ['codex'] });
    const result = await runCodex({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'failed' }) });
    expect(result).toMatchObject({ status: 'failed', exitCode: 1, error: { code: 'harness_error', message: 'The model is not supported when using Codex with a ChatGPT account.' } });
  });

  test('a crash fails with the stderr tail', async () => {
    const fake = fakeHarnesses({ only: ['codex'] });
    expect(await runCodex({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'crash' }) })).toMatchObject({ status: 'failed', error: { code: 'harness_exited', message: expect.stringContaining('codex: panicked') } });
  });

  test('invalid options refuse without starting a run', async () => {
    const fake = fakeHarnesses({ only: ['codex'] });
    for (const options of [{ permission: 'bypass' }, { effort: 'extreme' }, { model: 'bad model' }, { resume: 'a b' }]) {
      expect(await runCodex({ prompt: 'x', cwd: repo(), env: fake.env, ...options })).toMatchObject({ status: 'refused', error: { code: 'invalid_options' } });
    }
    expect(fake.runs()).toEqual([]);
  });

  test('Stop kills the whole process tree', async () => {
    const fake = fakeHarnesses({ only: ['codex'] });
    const pidfile = join(tempDir(), 'grandchild.pid');
    const controller = new AbortController();
    const running = runCodex({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'hang', FAKE_PIDFILE: pidfile }), signal: controller.signal });
    const grandchild = Number(await waitFor(() => existsSync(pidfile) && readFileSync(pidfile, 'utf8')));
    const root = await waitFor(() => fake.runs()[0]?.pid);
    controller.abort();
    expect(await running).toMatchObject({ status: 'cancelled' });
    await waitFor(() => !alive(grandchild) && !groupAlive(root), 5000);
  });
});

describe('Codex billing guards (D7, O7)', () => {
  test('OpenAI API-key and endpoint variables are stripped from the child', async () => {
    const fake = fakeHarnesses({ only: ['codex'] });
    await runCodex({ prompt: 'x', cwd: repo(), env: fake.with({ OPENAI_API_KEY: 'sk-secret', OPENAI_BASE_URL: 'https://proxy.example', CODEX_API_KEY: 'sk-codex', AZURE_OPENAI_API_KEY: 'az', KEEP_ME: 'yes' }) });
    expect(fake.runs()[0]!.env).toEqual({ KEEP_ME: 'yes' });
  });

  test('API-key sign-in refuses before any run starts', async () => {
    const fake = fakeHarnesses({ only: ['codex'] });
    expect(await runCodex({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_AUTH: 'apikey' }) })).toMatchObject({ status: 'refused', error: { code: 'billing_api_key' } });
    expect(fake.runs()).toEqual([]);
  });

  test('signed-out Codex refuses as unavailable', async () => {
    const fake = fakeHarnesses({ only: ['codex'] });
    expect(await runCodex({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_AUTH: 'signedout' }) })).toMatchObject({ status: 'refused', error: { code: 'harness_unavailable' } });
  });
});


test('already-aborted plan usage never starts an app server (R5.1)', async () => {
  const fake = fakeHarnesses({ only: ['codex'] });
  expect(await codexPlanUsage({ env: fake.env, signal: AbortSignal.abort() })).toEqual([]);
  expect(fake.calls()).toEqual([]);
});

test('a slow plan-usage query never delays the result and is reaped when the run ends', async () => {
  const fake = fakeHarnesses({ only: ['codex'] });
  const pidfile = join(tempDir(), 'usage-child.pid');
  const started = Date.now();
  const result = await runCodex({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'usage-hang', FAKE_PIDFILE: pidfile }) });
  expect(result.status).toBe('completed');
  expect(Date.now() - started).toBeLessThan(5_000);
  const server = fake.calls().find(call => call.appServer);
  if (server?.pid) await waitFor(() => !groupAlive(server.pid!), 2_000);
  if (existsSync(pidfile)) { const child = Number(readFileSync(pidfile, 'utf8')); await waitFor(() => !alive(child), 2_000); }
}, 25_000);

test('Stop during post-run usage cancels the adapter and its process tree (R5.1)', async () => {
  const fake = fakeHarnesses({ only: ['codex'] });
  const pidfile = join(tempDir(), 'usage-child.pid');
  const controller = new AbortController();
  // Hold `codex exec` open while the concurrent `app-server` hangs so Stop cannot lose to normal completion on Windows.
  const running = runCodex({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'run-usage-hang', FAKE_PIDFILE: pidfile }), signal: controller.signal });
  try {
    const child = Number(await waitFor(() => existsSync(pidfile) && readFileSync(pidfile, 'utf8')));
    const root = fake.calls().find(call => call.appServer)!.pid!;
    controller.abort();
    expect(await Promise.race([running, Bun.sleep(2000).then(() => 'deadline')])).toMatchObject({ status: 'cancelled', error: { code: 'cancelled' } });
    await waitFor(() => !alive(child) && !alive(root) && !groupAlive(root), 1000);
  } finally { controller.abort(); await running; }
}, 25_000);
