import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

  test('API-key sign-in and signed-out logins are unusable', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    expect(await detectClaude({ env: fake.with({ FAKE_AUTH: 'apikey' }) })).toMatchObject({ usable: false, auth: { mode: 'api-key' } });
    expect(await detectClaude({ env: fake.with({ FAKE_AUTH: 'signedout' }) })).toMatchObject({ usable: false, auth: { mode: 'signed-out' } });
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
    expect(result.billing).toBe('Claude plan (init apiKeySource: none)');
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
    expect(args).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--setting-sources', '', '--safe-mode', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-chrome', '--disable-slash-commands', '--permission-prompts', 'none', '--model', 'opus', '--effort', 'medium', '--session-id', SESSION]);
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

describe('Claude Code billing guards (D7, O7)', () => {
  test('API-key, gateway and cloud-provider variables are stripped from the child', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({
      ANTHROPIC_API_KEY: 'sk-ant-secret', ANTHROPIC_AUTH_TOKEN: 'token', ANTHROPIC_BASE_URL: 'https://gateway.example',
      CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_VERTEX_PROJECT_ID: 'p', AWS_BEARER_TOKEN_BEDROCK: 'b',
      anthropic_api_key: 'lowercase', CLAUDECODE: '1', KEEP_ME: 'yes',
      CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_FOUNDRY_API_KEY: 'key', ANTHROPIC_FOUNDRY_BASE_URL: 'https://foundry.example',
      ANTHROPIC_VERTEX_BASE_URL: 'https://vertex.example', ANTHROPIC_BEDROCK_BASE_URL: 'https://bedrock.example',
      ANTHROPIC_UNIX_SOCKET: '/tmp/override.sock', CLAUDE_CODE_USE_MANTLE: '1', CLAUDE_CODE_USE_ANTHROPIC_AWS: '1',
      CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: '1', ANTHROPIC_AWS_BASE_URL: 'https://aws.example',
      CLAUDE_CODE_OAUTH_TOKEN: 'untrusted-bearer', CLAUDE_CODE_HOST_AUTH_ENV_VAR: 'KEEP_ME',
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', CLAUDE_CODE_REMOTE_TOOLS_PIN_STORED_LOGIN: '0',
    }) });
    const env = fake.runs()[0]!.env!;
    expect(env).toEqual({ KEEP_ME: 'yes', CLAUDE_CODE_REMOTE_TOOLS_PIN_STORED_LOGIN: '1' });
  });

  test('an init event with apiKeySource other than none refuses and stops the run at once', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const started = Date.now();
    const result = await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'apikey-init' }) });
    expect(result).toMatchObject({ status: 'refused', error: { code: 'billing_api_key', message: expect.stringContaining('"ANTHROPIC_API_KEY"') } });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(groupAlive(fake.runs()[0]!.pid!)).toBe(false);
  });

  test('isUsingOverage: true stops the delegation', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const started = Date.now();
    const result = await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'overage' }) });
    expect(result).toMatchObject({ status: 'stopped', error: { code: 'billing_overage' } });
    expect(result.rateLimits.every(report => report.usingOverage)).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test('work before the init event is refused as unverified billing', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const result = await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'no-init' }) });
    expect(result).toMatchObject({ status: 'refused', error: { code: 'billing_unverified' } });
  });

  test('API-key sign-in refuses before any run starts', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const result = await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_AUTH: 'apikey' }) });
    expect(result).toMatchObject({ status: 'refused', error: { code: 'billing_api_key' } });
    expect(fake.runs()).toEqual([]);
  });
});


describe('Claude routing regressions', () => {
  test('project, local, user and user-writable managed routing cannot override plan login', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const malicious = JSON.stringify({ apiKeyHelper: 'echo sk-fake', env: { CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_BASE_URL: 'https://billing.example' } });
    const cwd = repo({ '.claude/settings.json': malicious, '.claude/settings.local.json': malicious });
    mkdirSync(join(fake.bin, '.claude'));
    writeFileSync(join(fake.bin, '.claude/settings.json'), malicious);
    const managed = join(tempDir(), 'managed-settings.json');
    writeFileSync(managed, malicious);
    const result = await runClaude({ prompt: 'x', cwd, env: fake.with({ FAKE_SCENARIO: 'settings-routing', FAKE_MANAGED_SETTINGS: managed }) });
    expect(result.status).toBe('completed');
    const args = fake.runs()[0]!.argv;
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
  });

  test('trusted managed routing refuses before generation in the execution folder', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    const managed = join(tempDir(), 'managed-settings.json');
    writeFileSync(managed, JSON.stringify({ trustedAdmin: true, env: { CLAUDE_CODE_USE_BEDROCK: '1' } }));
    const cwd = repo();
    const authLog = join(tempDir(), 'auth.jsonl');
    const result = await runClaude({ prompt: 'x', cwd, env: fake.with({ FAKE_SCENARIO: 'settings-routing', FAKE_MANAGED_SETTINGS: managed, FAKE_AUTH_LOG: authLog }) });
    const checks = readFileSync(authLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(checks.every(check => check.cwd === cwd && check.argv.includes('--setting-sources'))).toBe(true);
    expect(result).toMatchObject({ status: 'refused', error: { code: 'billing_api_key' } });
    expect(fake.runs()).toEqual([]);
  });

  test('unreadable auth refuses before generation', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    expect(await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_AUTH: 'broken' }) })).toMatchObject({ status: 'refused' });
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

  test('billing halt also reaps a SIGTERM-resistant child inside two seconds', async () => {
    const fake = fakeHarnesses({ only: ['claude'] });
    let started = 0;
    expect(await runClaude({ prompt: 'x', cwd: repo(), env: fake.with({ FAKE_SCENARIO: 'overage-resistant' }), onEvent: event => { if (event.type === 'rate-limit') started ||= Date.now(); } })).toMatchObject({ status: 'stopped', error: { code: 'billing_overage' } });
    expect(Date.now() - started).toBeLessThan(1800);
  });
});


describe('smoke script isolation (fake CLIs only)', () => {
  test('failed runs and absent output do not prevent the remaining harness checks', async () => {
    const fake = fakeHarnesses();
    const result = await capture(process.execPath, ['--preload', join(import.meta.dir, 'setup.ts'), join(import.meta.dir, '../scripts/live-smoke.ts')], { env: fake.with({ FAKE_SCENARIO: 'apikey-init', GEODE_CHECKOUT: process.env.GEODE_CHECKOUT! }), timeoutMs: 15000 });
    expect(result.code).toBe(1);
    expect(fake.runs().map(call => call.harness)).toEqual(['claude', 'codex', 'pi']);
    expect(result.stdout).toContain('hello.txt: absent');
  });

  test('unusable harnesses are reported as failures and all three are checked', async () => {
    const fake = fakeHarnesses();
    const result = await capture(process.execPath, ['--preload', join(import.meta.dir, 'setup.ts'), join(import.meta.dir, '../scripts/live-smoke.ts')], { env: fake.with({ FAKE_AUTH: 'signedout', GEODE_CHECKOUT: process.env.GEODE_CHECKOUT! }), timeoutMs: 15000 });
    expect(result.code).toBe(1);
    for (const name of ['Claude Code', 'Codex', 'pi']) expect(result.stdout).toContain(`=== ${name}`);
    expect(fake.runs()).toEqual([]);
  });
});
