// Antigravity direct `agy acp` JSON-RPC wire-frame replay tests (Stage 04).
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CodeEngine } from '../server/engine';
import { agyAdapter, detectAgy, isAgyVersionSupported, mapAgyPermissionMode, parseAgyModels, parseAgyUsageLimits } from '../server/harness/agy';
import { HarnessRegistry } from '../server/harness/registry';
import { defaultSettings } from '../server/settings';
import { createFakeBinary } from './fakes/spawn-wrapper';

const FAKE_AGY_SCRIPT = resolve(import.meta.dir, 'fakes', 'fake-agy.ts');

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

describe('Antigravity direct ACP adapter (Stage 04)', () => {
  it('enforces agy >= 1.5.5 semver gate and honest permission modes', () => {
    expect(isAgyVersionSupported('1.5.4')).toBe(false);
    expect(isAgyVersionSupported('1.4.99')).toBe(false);
    expect(isAgyVersionSupported('1.5.5')).toBe(true);
    expect(isAgyVersionSupported('1.5.21')).toBe(true);
    expect(isAgyVersionSupported('2.0.0')).toBe(true);

    expect(mapAgyPermissionMode('supervised')).toBe('default');
    expect(mapAgyPermissionMode('auto-accept-edits')).toBe('accept-edits');
    expect(mapAgyPermissionMode('auto')).toBe('auto');
    expect(mapAgyPermissionMode('full-access')).toBe('auto');
  });

  it('refuses agy < 1.5.5 during detection and reports signed-in models for >= 1.5.5', async () => {
    const fake = createFakeBinary('agy', FAKE_AGY_SCRIPT);
    try {
      const base = defaultSettings().harnesses.agy;
      const tooOld = await detectAgy({ ...base, binaryPath: fake.binaryPath, env: { FAKE_AGY_VERSION: '1.5.4' } });
      expect(tooOld.installed).toBe(true);
      expect(tooOld.usable).toBe(false);
      expect(tooOld.reason).toContain('1.5.5');

      const signedOut = await detectAgy({ ...base, binaryPath: fake.binaryPath, env: { FAKE_AGY_AUTH: 'logged_out' } });
      expect(signedOut.installed).toBe(true);
      expect(signedOut.authenticated).toBe(false);
      expect(signedOut.usable).toBe(false);

      const ready = await detectAgy({ ...base, binaryPath: fake.binaryPath, env: { FAKE_AGY_VERSION: '1.5.21' } });
      expect(ready.installed).toBe(true);
      expect(ready.authenticated).toBe(true);
      expect(ready.usable).toBe(true);
      expect(ready.models).toEqual(['gemini-4-neon', 'gemini-3-pro']);
      expect(ready.rateLimits).toEqual([]);

      const withUsage = await detectAgy({ ...base, binaryPath: fake.binaryPath, env: { FAKE_AGY_VERSION: '1.5.22' } });
      expect(withUsage.usable).toBe(true);
      expect(withUsage.rateLimits).toMatchObject([
        { window: 'gemini_5h', label: 'Gemini · 5-hour', usedPercent: 35, resetAt: Date.parse('2026-12-08T18:00:00Z') },
        { window: 'pooled_5h', label: 'Claude / GPT · 5-hour', usedPercent: 60, resetAt: Date.parse('2026-12-08T19:00:00Z') },
        { window: 'gemini_weekly', label: 'Gemini · Weekly', usedPercent: 20 },
      ]);
      expect(withUsage.rateLimits[2]?.resetAt).toBeUndefined();
      expect(parseAgyUsageLimits('not json')).toEqual([]);

      // Grouping effort-suffixed variants into base models with canonical effort order
      const grouped = parseAgyModels([
        'gemini-4-neon-high\tGemini 4 Neon (High)',
        'gemini-4-neon-xhigh\tGemini 4 Neon (Extra High)',
        'gemini-4-neon-low\tGemini 4 Neon (Low)',
        'gemini-pro-orchestrator\tGemini Pro Orchestrator',
        'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
        'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
      ].join('\n'), 0);
      expect(grouped.authenticated).toBe(true);
      expect(grouped.models).toEqual(['gemini-4-neon', 'gemini-pro-orchestrator', 'claude-opus-5-5']);
      expect(grouped.modelCatalog[0]).toEqual({ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high', 'xhigh'] });
      expect(grouped.modelCatalog[1]?.name).toBe('Gemini Pro Orchestrator');
      expect(grouped.modelCatalog[2]).toEqual({ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium'] });
    } finally {
      fake.cleanup();
    }
  });

  it('replays ACP streaming, permissions, live config, stdio MCP bridge attachment, cancel, resume, and crash recovery', async () => {
    const fake = createFakeBinary('agy', FAKE_AGY_SCRIPT);
    const dir = tempDir('geode-code-agy-');
    const recordFile = join(dir, 'agy-record.json');
    const settings = defaultSettings();
    settings.harnesses.agy.binaryPath = fake.binaryPath;
    settings.harnesses.agy.env = { FAKE_AGY_RECORD_FILE: recordFile };

    const engine = new CodeEngine({
      storagePath: dir,
      registry: new HarnessRegistry({ agy: agyAdapter }),
      idleReapMs: 120,
      prepareMcp: async () => ({
        mcpServers: {
          http: [{ name: 'geode-code', url: 'http://127.0.0.1:43210/mcp', token: 'agy_tok' }],
        },
        systemPromptAppend: '<geode_code_mode>Test orientation</geode_code_mode>',
        cleanup: async () => {},
      }),
    });

    try {
      await engine.putSettings(settings);
      const thread = await engine.createThread({
        harness: 'agy',
        model: 'gemini-4-neon',
        effort: 'medium',
        permissionMode: 'supervised',
        cwd: dir,
      });

      // Turn 1 with ACP permission request
      await engine.submitPrompt(thread.id, { text: 'TRIGGER_APPROVAL edit README' });
      await waitFor(() => engine.store.listPendingRequests(thread.id, true).length === 1);
      const perm = engine.store.listPendingRequests(thread.id, true)[0]!;
      expect(perm.kind).toBe('approval');
      await engine.respondToRequest(thread.id, perm.id, { kind: 'approval', decision: 'allow_session' });

      await waitFor(() => !engine.isRunning(thread.id));
      const detail = engine.getThreadDetail(thread.id);
      expect(detail.thread.nativeSessionId).toBe('agy_sess_001');
      expect(detail.turns[0]!.status).toBe('completed');
      expect(detail.turns[0]!.usage).toEqual({ input: 800, output: 200, cached: 100 });
      expect(detail.events.some(e => e.kind === 'reasoning' && e.payload.text === 'Inspecting repo')).toBe(true);
      expect(detail.events.some(e => e.kind === 'file_diff' && e.payload.path === 'README.md')).toBe(true);
      const text = detail.events.filter(e => e.kind === 'text' || e.kind === 'text_delta').map(e => String(e.payload.text)).join('');
      expect(text).toContain('Perm=opt_always');
      expect(text).toContain('Done from Antigravity.');

      // Live mid-thread config update while warm
      await engine.updateThread(thread.id, { model: 'gemini-3-pro', effort: 'high', permissionMode: 'auto' });
      const rec1 = JSON.parse(readFileSync(recordFile, 'utf8')) as {
        argv: string[];
        meta: { antigravity?: { systemPrompt?: { append?: string } } } | null;
        mcpServers: Array<{ type?: string; name: string; url?: string; headers?: Array<{ name: string; value: string }> }>;
        configOptions: Array<{ configId: string; value: string }>;
      };
      expect(rec1.mcpServers.some(s => s.type === 'http' && s.name === 'geode-code' && s.headers?.some(h => h.name === 'Authorization' && h.value === 'Bearer agy_tok'))).toBe(true);
      expect(rec1.meta?.antigravity?.systemPrompt?.append).toContain('Test orientation');
      expect(rec1.configOptions.some(c => c.configId === 'model' && c.value === 'gemini-3-pro')).toBe(true);
      expect(rec1.configOptions.some(c => c.configId === 'mode' && c.value === 'auto')).toBe(true);

      // Reap & resume via session/load
      await waitFor(() => !engine.hasWarmSession(thread.id), 3_000);
      await engine.submitPrompt(thread.id, { text: 'TRIGGER_SLOW' });
      await waitFor(() =>
        engine.hasWarmSession(thread.id)
        && engine.getThreadDetail(thread.id).events.some(e => e.kind === 'text_delta' && e.payload.text === 'Working...'),
      );

      // agy does not support mid-turn steering -> queues cleanly
      const queued = await engine.submitPrompt(thread.id, { text: 'Follow up' });
      expect(queued.action).toBe('queued');

      // Stop cancels via session/cancel
      await engine.stopThread(thread.id);
      expect(engine.getThreadDetail(thread.id).turns[1]!.status).toBe('stopped');

      const rec2 = JSON.parse(readFileSync(recordFile, 'utf8')) as { requests: Array<{ method: string }> };
      expect(rec2.requests.some(r => r.method === 'session/load')).toBe(true);
      expect(rec2.requests.some(r => r.method === 'session/cancel')).toBe(true);

      // Crash recovery
      await engine.submitPrompt(thread.id, { text: 'TRIGGER_CRASH' });
      await waitFor(() => !engine.isRunning(thread.id));
      expect(engine.getThreadDetail(thread.id).turns[2]!.status).toBe('failed');
      expect(engine.hasWarmSession(thread.id)).toBe(false);
    } finally {
      await engine.shutdown();
      fake.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes --dangerously-skip-permissions and auto-approves permissions in full-access mode, and normalizes shell tool calls', async () => {
    const fake = createFakeBinary('agy', FAKE_AGY_SCRIPT);
    const dir = tempDir('geode-code-agy-full-');
    const recordFile = join(dir, 'agy-full-record.json');
    const settings = defaultSettings();
    settings.harnesses.agy.binaryPath = fake.binaryPath;
    settings.harnesses.agy.env = { FAKE_AGY_RECORD_FILE: recordFile };

    const engine = new CodeEngine({
      storagePath: dir,
      registry: new HarnessRegistry({ agy: agyAdapter }),
      idleReapMs: 0,
    });

    try {
      await engine.putSettings(settings);
      const thread = await engine.createThread({
        harness: 'agy',
        model: 'gemini-4-neon',
        effort: 'high',
        permissionMode: 'full-access',
        cwd: dir,
      });

      await engine.submitPrompt(thread.id, { text: 'TRIGGER_APPROVAL TRIGGER_SHELL' });
      await waitFor(() => !engine.isRunning(thread.id));

      const detail = engine.getThreadDetail(thread.id);
      // Zero owner approval prompts created in full-access mode
      expect(detail.pendingRequests).toHaveLength(0);
      expect(detail.turns[0]!.status).toBe('completed');
      const text = detail.events.filter(e => e.kind === 'text' || e.kind === 'text_delta').map(e => String(e.payload.text)).join('');
      expect(text).toContain('Perm=opt_always');

      // Shell tool normalized with name='Bash', command='gh auth status', and unwrapped output
      const shellCall = detail.events.find(e => e.kind === 'tool_call' && e.payload.callId === 'tc_shell');
      expect(shellCall?.payload.name).toBe('Bash');
      expect((shellCall?.payload.input as Record<string, unknown>)?.command).toBe('gh auth status');
      const shellRes = detail.events.find(e => e.kind === 'tool_result' && e.payload.callId === 'tc_shell');
      expect(shellRes?.payload.output).toBe('Logged in as tester');

      const rec = JSON.parse(readFileSync(recordFile, 'utf8')) as { argv: string[]; configOptions: Array<{ configId: string; value: string }> };
      expect(rec.argv).toContain('--dangerously-skip-permissions');
      expect(rec.configOptions.some(c => c.configId === 'mode' && c.value === 'auto')).toBe(true);
    } finally {
      await engine.shutdown();
      fake.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
