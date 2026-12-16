// Codex direct `codex app-server` JSON-RPC wire-frame replay tests (Stage 04).
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CodeEngine } from '../server/engine';
import { codexAdapter, detectCodex, mapCodexPermission, parseCodexAuth, parseCodexModels } from '../server/harness/codex';
import { HarnessRegistry } from '../server/harness/registry';
import { defaultSettings } from '../server/settings';
import { createFakeBinary } from './fakes/spawn-wrapper';

const FAKE_CODEX_SCRIPT = resolve(import.meta.dir, 'fakes', 'fake-codex.ts');

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(20);
  }
  throw new Error('Timed out waiting for condition.');
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('Codex direct app-server adapter (Stage 04)', () => {
  it('enforces honest native permissions (no auto/plan) and parses login status', () => {
    expect(mapCodexPermission('supervised')).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write' });
    expect(mapCodexPermission('auto-accept-edits')).toEqual({ approvalPolicy: 'on-failure', sandbox: 'workspace-write' });
    expect(mapCodexPermission('full-access')).toEqual({ approvalPolicy: 'never', sandbox: 'danger-full-access' });
    expect(codexAdapter.supportedPermissionModes).toEqual(['supervised', 'auto-accept-edits', 'full-access']);

    expect(parseCodexAuth('Logged in using ChatGPT\n', 0)).toEqual({ authenticated: true, summary: 'ChatGPT' });
    expect(parseCodexAuth('Logged in using API key\n', 0)).toEqual({ authenticated: true, summary: 'API key' });
    expect(parseCodexAuth('Not logged in\n', 1)).toEqual({ authenticated: false });
  });

  it('detects version, login status, and account/rateLimits/read cleanly', async () => {
    const fake = createFakeBinary('codex', FAKE_CODEX_SCRIPT);
    try {
      const base = defaultSettings().harnesses.codex;
      const ok = await detectCodex({ ...base, binaryPath: fake.binaryPath, env: { FAKE_CODEX_AUTH: 'chatgpt' } });
      expect(ok.installed).toBe(true);
      expect(ok.authenticated).toBe(true);
      expect(ok.usable).toBe(true);
      expect(ok.version).toBe('0.172.0');
      expect(ok.authSummary).toBe('ChatGPT');
      expect(ok.rateLimits.length).toBe(2);
      expect(ok.rateLimits[0]?.usedPercent).toBe(25);
      expect(ok.models).toEqual(['gpt-6.2-sol', 'gpt-6-luna']);
      expect(ok.modelCatalog).toEqual([
        {
          id: 'gpt-6.2-sol',
          name: 'GPT-6.2-Sol',
          description: 'Fast, go-to model for coding and everyday work.',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          defaultEffort: 'low',
          isDefault: true,
        },
        {
          id: 'gpt-6-luna',
          name: 'GPT-6-Luna',
          description: 'Fast and affordable model for easier tasks.',
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
        },
      ]);
      expect(parseCodexModels({ data: [{ id: 'a', hidden: true }] })).toEqual([]);

      const loggedOut = await detectCodex({ ...base, binaryPath: fake.binaryPath, env: { FAKE_CODEX_AUTH: 'logged_out' } });
      expect(loggedOut.installed).toBe(true);
      expect(loggedOut.authenticated).toBe(false);
      expect(loggedOut.usable).toBe(false);
    } finally {
      fake.cleanup();
    }
  });

  it('replays streaming, approvals, requestUserInput, file diffs, steering, additive MCP, resume, and crash recovery', async () => {
    const fake = createFakeBinary('codex', FAKE_CODEX_SCRIPT);
    const dir = tempDir('geode-code-codex-');
    const recordFile = join(dir, 'codex-record.json');
    const settings = defaultSettings();
    settings.harnesses.codex.binaryPath = fake.binaryPath;
    settings.harnesses.codex.env = { FAKE_CODEX_RECORD_FILE: recordFile };

    const engine = new CodeEngine({
      storagePath: dir,
      registry: new HarnessRegistry({ codex: codexAdapter }),
      idleReapMs: 120,
      prepareMcp: async () => ({
        mcpServers: { http: [{ name: 'geode-code', url: 'http://127.0.0.1:49999/mcp', token: 'secret_cdx_tok' }] },
        cleanup: async () => {},
      }),
    });

    try {
      await engine.putSettings(settings);
      // Requesting unsupported 'auto' must fall back honestly to 'supervised'
      const thread = await engine.createThread({
        harness: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
        permissionMode: 'auto',
        cwd: dir,
      });
      expect(thread.permissionMode).toBe('supervised');

      // Turn 1: approval + question + tool call + file diff + malformed stdout tolerance
      await engine.submitPrompt(thread.id, { text: 'TRIGGER_APPROVAL TRIGGER_QUESTION fix index.ts' });

      await waitFor(() => engine.store.listPendingRequests(thread.id, true).length === 1);
      const approval = engine.store.listPendingRequests(thread.id, true)[0]!;
      expect(approval.kind).toBe('approval');
      await engine.respondToRequest(thread.id, approval.id, { kind: 'approval', decision: 'allow_session' });

      await waitFor(() => engine.store.listPendingRequests(thread.id, true).length === 1);
      const question = engine.store.listPendingRequests(thread.id, true)[0]!;
      expect(question.kind).toBe('question');
      await engine.respondToRequest(thread.id, question.id, { kind: 'question', answers: { framework: 'bun:test' } });

      await waitFor(() => !engine.isRunning(thread.id));
      const detail = engine.getThreadDetail(thread.id);
      expect(detail.thread.nativeSessionId).toBe('cdx_thread_001');
      expect(detail.turns[0]!.status).toBe('completed');
      expect(detail.turns[0]!.usage).toEqual({ input: 800, output: 150, cached: 200 });
      expect(detail.events.some(e => e.kind === 'reasoning' && e.payload.text === 'Planning Codex edit')).toBe(true);
      expect(detail.events.some(e => e.kind === 'file_diff' && e.payload.path === 'src/index.ts')).toBe(true);
      const text = detail.events.filter(e => e.kind === 'text' || e.kind === 'text_delta').map(e => String(e.payload.text)).join('');
      expect(text).toContain('Approval=acceptForSession');
      expect(text).toContain('bun:test');
      expect(text).toContain('Done from Codex.');

      // Additive MCP passed via -c flags + env var (never writing ~/.codex)
      const recorded = JSON.parse(readFileSync(recordFile, 'utf8')) as { argv: string[]; envMcp: Record<string, string>; requests: Array<{ method: string }> };
      expect(recorded.argv.some(a => a.includes('mcp_servers.geode-code.url='))).toBe(true);
      expect(recorded.envMcp.GEODE_MCP_TOKEN_GEODE_CODE).toBe('secret_cdx_tok');

      // Wait for idle reap, then Turn 2 resumes via thread/resume
      await waitFor(() => !engine.hasWarmSession(thread.id), 3_000);
      await engine.submitPrompt(thread.id, { text: 'Second turn after reap' });
      await waitFor(() => !engine.isRunning(thread.id));
      const recordedAfterResume = JSON.parse(readFileSync(recordFile, 'utf8')) as { requests: Array<{ method: string }> };
      expect(recordedAfterResume.requests.some(r => r.method === 'thread/resume')).toBe(true);

      // Crash recovery: Turn 3 triggers unexpected exit -> marked failed + warm session reaped cleanly
      await engine.submitPrompt(thread.id, { text: 'TRIGGER_CRASH' });
      await waitFor(() => !engine.isRunning(thread.id));
      const detailAfterCrash = engine.getThreadDetail(thread.id);
      expect(detailAfterCrash.turns[2]!.status).toBe('failed');
      expect(engine.hasWarmSession(thread.id)).toBe(false);
    } finally {
      await engine.shutdown();
      fake.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('steers an active turn and terminates the full process tree on Stop + close', async () => {
    const fake = createFakeBinary('codex', FAKE_CODEX_SCRIPT);
    const dir = tempDir('geode-code-codex-stop-');
    const pidFile = join(dir, 'child.pid');
    const recordFile = join(dir, 'record.json');
    const settings = defaultSettings();
    settings.harnesses.codex.binaryPath = fake.binaryPath;
    settings.harnesses.codex.env = { FAKE_CODEX_CHILD_PID_FILE: pidFile, FAKE_CODEX_RECORD_FILE: recordFile };

    const engine = new CodeEngine({
      storagePath: dir,
      registry: new HarnessRegistry({ codex: codexAdapter }),
      idleReapMs: 0,
    });

    try {
      await engine.putSettings(settings);
      const thread = await engine.createThread({ harness: 'codex', cwd: dir });
      await engine.submitPrompt(thread.id, { text: 'TRIGGER_SLOW long task' });

      await waitFor(() => existsSync(pidFile), 5_000);
      const childPid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(childPid).toBeGreaterThan(0);

      // Mid-turn steer succeeds
      const steerRes = await engine.submitPrompt(thread.id, { text: 'Focus on tests only' });
      expect(steerRes.action).toBe('steered');

      // Stop interrupts the turn
      await engine.stopThread(thread.id);
      expect(engine.isRunning(thread.id)).toBe(false);
      expect(engine.getThreadDetail(thread.id).turns[0]!.status).toBe('stopped');

      // Reaping/closing terminates the spawned process tree
      await engine.reapWarmSession(thread.id);
      await waitFor(() => !isPidAlive(childPid), 5_000);
      expect(isPidAlive(childPid)).toBe(false);
    } finally {
      await engine.shutdown();
      fake.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
