import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { claudeArgs, detectClaude, runClaude } from '../server/harness/claude';
import { capture } from '../server/harness/run';
import { alive, cleanupTemps, collect, fakeHarnesses, groupAlive, repo, systemPath, tempDir, waitFor } from './helpers';

afterAll(cleanupTemps);
const SESSION = '3f2b9c1e-8a4d-4f6b-9c2e-7d1a5b3e9f00';

describe('Claude Code detection', () => {
  test('reports version, path and plan sign-in', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const detection = await detectClaude({ env: fake.env });
    expect(detection).toMatchObject({ harness: 'claude', installed: true, usable: true, version: '2.1.310', auth: { mode: 'plan', detail: 'max' } });
    expect(detection.path).toBe(fake.path('claude'));
  });

  test('a missing CLI is not installed', async () => {
    const fake = fakeHarnesses({ only: ['codex'] });
    expect(await detectClaude({ env: fake.env })).toMatchObject({ installed: false, usable: false, problem: 'claude was not found on PATH.' });
  });

  test('a broken CLI is installed but unusable', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    expect(await detectClaude({ env: fake.with({ FAKE_VERSION: 'broken' }) })).toMatchObject({ installed: true, usable: false, problem: 'claude --version failed.' });
  });

  test('API-key sign-in is usable; signed-out and unreadable logins are not', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    expect(await detectClaude({ env: fake.with({ FAKE_AUTH: 'apikey' }) })).toMatchObject({ usable: true, auth: { mode: 'api-key', detail: 'api_key' } });
    expect(await detectClaude({ env: fake.with({ FAKE_AUTH: 'signedout' }) })).toMatchObject({ usable: false, auth: { mode: 'signed-out' }, problem: expect.stringContaining('claude auth login') });
    expect(await detectClaude({ env: fake.with({ FAKE_AUTH: 'broken' }) })).toMatchObject({ usable: false, auth: { mode: 'unknown' } });
  });

  test('the binary path override is used and validated', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const env = { ...fake.env, PATH: systemPath() };
    expect(await detectClaude({ env, binaryPath: fake.path('claude') })).toMatchObject({ usable: true, path: fake.path('claude') });
    expect(await detectClaude({ env, binaryPath: 'relative/claude' })).toMatchObject({ installed: false, problem: expect.stringContaining('must be absolute') });
    expect(await detectClaude({ env, binaryPath: join(fake.bin, 'missing') })).toMatchObject({ installed: false, problem: expect.stringContaining('not an executable file') });
  });
});

describe('Claude Code runs', () => {
  test('a run parses session, progress, files, usage, plan windows and the final reply', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const cwd = repo();
    const { events, onEvent } = collect();
    const result = await runClaude({ prompt: 'Create hello.txt containing hi', cwd, env: fake.with({ FAKE_WRITE: 'hello.txt=hi\\n' }), onEvent });
    expect(result).toMatchObject({
      harness: 'claude', status: 'completed', truncated: false, exitCode: 0, filesTouched: ['hello.txt'],
      text: 'I created `hello.txt` in the current directory, containing "hi" followed by a newline.',
      usage: { inputTokens: 4, outputTokens: 120, cacheReadTokens: 44339, cacheWriteTokens: 21836, turns: 2, costUsd: expect.any(Number) },
    });
    expect(result.rateLimits).toEqual([
      { harness: 'claude', window: 'five_hour', usingOverage: false, usedPercent: 22, resetsAt: 1792825200, status: 'allowed' },
      { harness: 'claude', window: 'seven_day', usingOverage: false, usedPercent: 29, resetsAt: 1793156400, status: 'allowed' },
    ]);
    expect(readFileSync(join(cwd, 'hello.txt'), 'utf8')).toBe('hi\n');
    const [call] = fake.runs();
    expect(call!.stdin).toBe('Create hello.txt containing hi');
    expect(call!.argv.slice(0, 6)).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions']);
    const session = call!.argv[call!.argv.indexOf('--session-id') + 1]!;
    expect(result.sessionId).toBe(session);
    expect(events[0]).toEqual({ type: 'session', sessionId: session });
    expect(events).toContainEqual({ type: 'file', path: 'hello.txt' });
    expect(events).toContainEqual({ type: 'progress', text: `Write: ${join(cwd, 'hello.txt')}` });
    expect(events.some(event => event.type === 'usage')).toBe(true);
  });

  test('resume passes the session id and records edits', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const result = await runClaude({ prompt: 'Append there', cwd: repo(), resume: SESSION, env: fake.env });
    expect(result).toMatchObject({ status: 'completed', sessionId: SESSION, filesTouched: ['hello.txt'] });
    const argv = fake.runs()[0]!.argv;
    expect(argv).toContain('--resume');
    expect(argv[argv.indexOf('--resume') + 1]).toBe(SESSION);
    expect(argv).not.toContain('--session-id');
  });

  test('model, effort and tighter permission profiles map to flags', () => {
    const args = claudeArgs({ prompt: 'x', cwd: '/', model: 'opus', effort: 'medium', permission: 'acceptEdits' }, SESSION);
    expect(args).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--safe-mode', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-chrome', '--disable-slash-commands', '--permission-prompts', 'none', '--model', 'opus', '--effort', 'medium', '--session-id', SESSION]);
    expect(claudeArgs({ prompt: 'x', cwd: '/' }, SESSION)).not.toContain('--permission-prompts');
  });

  test('invalid options refuse without starting a run', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    for (const options of [{ permission: 'yolo' }, { effort: 'extreme' }, { resume: 'not-a-uuid' }, { prompt: '  ' }]) {
      const result = await runClaude({ prompt: 'x', cwd: repo(), env: fake.env, ...options });
      expect(result).toMatchObject({ status: 'refused', error: { code: 'invalid_options' } });
    }
    expect(fake.runs()).toEqual([]);
  });

  test('a harness error result fails the delegation with its reason', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const result = await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'error' }) });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'error_during_execution', message: 'tool crashed' } });
  });

  test('a crash without a result fails with the stderr tail', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const result = await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'crash' }) });
    expect(result).toMatchObject({ status: 'failed', exitCode: 3, error: { code: 'harness_exited', message: expect.stringContaining('claude: internal error') } });
  });

  test('a plan limit reports its reset time', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const result = await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'limit' }) });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'plan_limit', resetsAt: 1792825200 } });
  });

  test('the final reply is bounded', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const result = await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'huge' }), maxResultChars: 2000 });
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(2000);
    expect(result.text.startsWith('start start')).toBe(true);
    expect(result.text.endsWith('the end')).toBe(true);
  });

  test('Stop kills the whole process tree', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const pidfile = join(tempDir(), 'grandchild.pid');
    const controller = new AbortController();
    const running = runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'hang', FAKE_PIDFILE: pidfile }), signal: controller.signal });
    const grandchild = Number(await waitFor(() => existsSync(pidfile) && readFileSync(pidfile, 'utf8')));
    const root = await waitFor(() => fake.runs()[0]?.pid);
    expect(alive(grandchild)).toBe(true);
    controller.abort();
    const result = await running;
    expect(result).toMatchObject({ status: 'cancelled', error: { code: 'cancelled' } });
    await waitFor(() => !alive(grandchild) && !groupAlive(root), 5000);
  });

  test('aborting before start refuses without spawning a run', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const controller = new AbortController();
    controller.abort();
    expect(await runClaude({ prompt: 'x', cwd: repo(), env: fake.env, signal: controller.signal })).toMatchObject({ status: 'refused', error: { code: 'cancelled' } });
    expect(fake.runs()).toEqual([]);
  });
});

describe('Claude Code sign-in and environment (D3)', () => {
  test('API keys and other owner variables reach the child; enclosing-session markers do not', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ ANTHROPIC_API_KEY: 'sk-ant-secret', ANTHROPIC_BASE_URL: 'https://gateway.example', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', KEEP_ME: 'yes' }) });
    const [call] = fake.runs();
    expect(call!.env).toEqual({ ANTHROPIC_API_KEY: 'sk-ant-secret', ANTHROPIC_BASE_URL: 'https://gateway.example', CLAUDE_CODE_USE_BEDROCK: '1', KEEP_ME: 'yes' });
    expect(call!.argv).not.toContain('--setting-sources');
  });

  test('an API-key sign-in runs the delegation', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    expect(await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_AUTH: 'apikey' }) })).toMatchObject({ status: 'completed' });
    expect(fake.runs()).toHaveLength(1);
  });

  test('overage is recorded for display and does not stop the run', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const result = await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'overage' }) });
    expect(result.status).toBe('completed');
    expect(result.rateLimits.length).toBeGreaterThan(0);
    expect(result.rateLimits.every(report => report.usingOverage)).toBe(true);
  });

  test('unreadable or signed-out auth refuses before generation', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    expect(await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_AUTH: 'broken' }) })).toMatchObject({ status: 'refused', error: { code: 'harness_unavailable' } });
    expect(await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_AUTH: 'signedout' }) })).toMatchObject({ status: 'refused', error: { code: 'harness_unavailable' } });
    expect(fake.runs()).toEqual([]);
  });

  test('SIGTERM-resistant children settle inside the jobs cancellation deadline', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const controller = new AbortController();
    const running = runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'term-resistant' }), signal: controller.signal });
    const pid = await waitFor(() => fake.runs()[0]?.pid);
    await Bun.sleep(50);
    const started = Date.now();
    controller.abort();
    expect(await running).toMatchObject({ status: 'cancelled' });
    expect(Date.now() - started).toBeLessThan(1800);
    expect(groupAlive(pid)).toBe(false);
  });
});


describe('smoke script isolation (fake CLIs only)', () => {
  test('failed runs and absent output do not prevent the remaining harness checks', async () => {
    const fake = fakeHarnesses();
    const result = await capture(process.execPath, ['--preload', join(import.meta.dir, 'setup.ts'), join(import.meta.dir, '../scripts/live-smoke.ts')], { env: fake.with({ FAKE_SCENARIO: 'crash', GEODE_CHECKOUT: process.env.GEODE_CHECKOUT! }), timeoutMs: 30000 });
    expect(result.code).toBe(1);
    expect(fake.runs().map(call => call.harness)).toEqual(['claude', 'codex', 'agy', 'pi']);
    expect(result.stdout).toContain('hello.txt: absent');
  });

  test('unusable harnesses are reported as failures and all four are checked', async () => {
    const fake = fakeHarnesses();
    const result = await capture(process.execPath, ['--preload', join(import.meta.dir, 'setup.ts'), join(import.meta.dir, '../scripts/live-smoke.ts')], { env: fake.with({ FAKE_AUTH: 'signedout', GEODE_CHECKOUT: process.env.GEODE_CHECKOUT! }), timeoutMs: 30000 });
    expect(result.code).toBe(1);
    for (const name of ['Claude Code', 'Codex', 'Antigravity', 'pi']) expect(result.stdout).toContain(`=== ${name}`);
    expect(fake.runs()).toEqual([]);
  });
});
