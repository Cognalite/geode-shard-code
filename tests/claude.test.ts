// Claude Code direct SDK adapter wire-frame replay tests (Stage 04).
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options as SdkOptions, PermissionResult, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { CodeEngine } from '../server/engine';
import {
  createClaudeAdapter,
  mapClaudePermissionMode,
  parseClaudeAuthStatus,
  parseClaudeModels,
  parseClaudeUsageLimits,
} from '../server/harness/claude';
import { HarnessRegistry } from '../server/harness/registry';
import frames from './fixtures/claude-frames.json';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(15);
  }
  throw new Error('Timed out waiting for condition.');
}

describe('Claude Code direct adapter (Stage 04)', () => {
  it('maps honest permission modes without Plan mode and parses claude auth status', () => {
    expect(mapClaudePermissionMode('supervised')).toBe('default');
    expect(mapClaudePermissionMode('auto-accept-edits')).toBe('acceptEdits');
    expect(mapClaudePermissionMode('auto')).toBe('auto');
    expect(mapClaudePermissionMode('full-access')).toBe('bypassPermissions');

    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' })))
      .toEqual({ authenticated: true, summary: 'claude.ai (max)' });
    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: false })))
      .toEqual({ authenticated: false });
    expect(parseClaudeAuthStatus('not json').authenticated).toBe(false);

    const parsedModels = parseClaudeModels([
      { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'Complex work', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', description: 'Fastest' },
    ]);
    expect(parsedModels).toEqual([
      { id: 'claude-opus-5-5', name: 'Opus 5.5', description: 'Complex work', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], isDefault: true },
      { id: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', description: 'Fastest', efforts: [] },
    ]);

    const parsedLimits = parseClaudeUsageLimits({
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 24.4, resets_at: '2026-12-08T18:30:00Z' },
        seven_day: { utilization: 61.8, resets_at: '2026-12-14T00:00:00Z' },
        model_scoped: [{ display_name: 'Opus', utilization: 40, resets_at: '2026-12-14T00:00:00Z' }],
        extra_usage: { is_enabled: true, used_credits: 15, monthly_limit: 50, utilization: 30 },
      },
    }, 1000);
    expect(parsedLimits).toEqual([
      { window: 'five_hour', label: 'Session (5h)', usedPercent: 24, resetAt: Date.parse('2026-12-08T18:30:00Z'), updatedAt: 1000 },
      { window: 'seven_day', label: 'Weekly', usedPercent: 62, resetAt: Date.parse('2026-12-14T00:00:00Z'), updatedAt: 1000 },
      { window: 'seven_day_opus', label: 'Weekly · Opus', usedPercent: 40, resetAt: Date.parse('2026-12-14T00:00:00Z'), updatedAt: 1000 },
      { window: 'monthly_spend', label: 'Monthly spend', usedPercent: 30, updatedAt: 1000 },
    ]);
    expect(parseClaudeUsageLimits({ rate_limits_available: false, rate_limits: null })).toEqual([]);
  });

  it('replays wire frames: streaming, tool calls, file_diff, delta-split cost, rate limits, resume, live config, and additive MCP', async () => {
    const dir = tempDir('geode-code-claude-');
    const capturedCalls: Array<{ options: SdkOptions; inputs: SDKUserMessage[]; setModel: string[]; setMode: string[]; flagSettings: unknown[]; interrupted: number }> = [];

    const mockAdapter = createClaudeAdapter({
      detectFn: async () => ({
        id: 'claude',
        name: 'Claude Code',
        installed: true,
        authenticated: true,
        usable: true,
        version: '2.1.333',
        models: ['claude-sonnet-4-6', 'claude-opus-4-6'],
        efforts: ['low', 'medium', 'high', 'max'],
        supportedPermissionModes: ['supervised', 'auto-accept-edits', 'auto', 'full-access'],
        supportsSteer: true,
        rateLimits: [],
        checkedAt: Date.now(),
      }),
      queryFn: ({ prompt, options }) => {
        const record = {
          options: options ?? {},
          inputs: [] as SDKUserMessage[],
          setModel: [] as string[],
          setMode: [] as string[],
          flagSettings: [] as unknown[],
          interrupted: 0,
        };
        capturedCalls.push(record);
        const isResume = Boolean(options?.resume);

        async function* stream(): AsyncGenerator<SDKMessage, void> {
          let turnIndex = 0;
          for await (const msg of prompt as AsyncIterable<SDKUserMessage>) {
            record.inputs.push(msg);
            turnIndex += 1;
            const list = isResume
              ? (frames.turn2Cumulative as unknown as SDKMessage[])
              : turnIndex === 1
                ? (frames.turn1 as unknown as SDKMessage[])
                : (frames.turn2Cumulative as unknown as SDKMessage[]);
            for (const frame of list) yield frame;
          }
        }

        const gen = stream();
        return Object.assign(gen, {
          setModel: async (m?: string) => { if (m) record.setModel.push(m); },
          setPermissionMode: async (m: string) => { record.setMode.push(m); },
          applyFlagSettings: async (s: unknown) => { record.flagSettings.push(s); },
          interrupt: async () => { record.interrupted += 1; },
          close: () => { void gen.return(undefined); },
        }) as unknown as Query;
      },
    });

    let mcpPrepared = 0;
    const engine = new CodeEngine({
      storagePath: dir,
      registry: new HarnessRegistry({ claude: mockAdapter }),
      idleReapMs: 80,
      prepareMcp: async () => {
        mcpPrepared += 1;
        return {
          mcpServers: { http: [{ name: 'geode-code', url: 'http://127.0.0.1:41234/mcp', token: 'tok_test' }] },
          cleanup: async () => {},
        };
      },
    });

    try {
      const thread = await engine.createThread({
        harness: 'claude',
        model: 'claude-sonnet-4-6',
        effort: 'high',
        permissionMode: 'auto-accept-edits',
        cwd: dir,
      });

      // Turn 1
      await engine.submitPrompt(thread.id, { text: 'Update app.ts' });
      await waitFor(() => !engine.isRunning(thread.id));

      const detail1 = engine.getThreadDetail(thread.id);
      expect(detail1.thread.nativeSessionId).toBe('cl_sess_replay_01');
      expect(detail1.turns[0]!.status).toBe('completed');
      expect(detail1.turns[0]!.usage).toEqual({
        input: 1200,
        output: 350,
        cached: 400,
        cacheWrite: 100,
        costUsd: 0.015,
      });
      expect(detail1.events.some(e => e.kind === 'reasoning' && e.payload.text === 'Checking project files...')).toBe(true);
      expect(detail1.events.some(e => e.kind === 'text' && e.payload.text === 'Hello from Claude!')).toBe(true);
      expect(detail1.events.some(e => e.kind === 'tool_call' && e.payload.name === 'Edit')).toBe(true);
      expect(detail1.events.some(e => e.kind === 'file_diff' && e.payload.path === '/workspace/app.ts')).toBe(true);
      expect(engine.registry.getRateLimits('claude')[0]?.usedPercent).toBe(42);

      // Verify additive MCP server attached without strictMcpConfig
      expect(mcpPrepared).toBe(1);
      expect((capturedCalls[0]!.options.mcpServers as Record<string, unknown>)['geode-code']).toBeDefined();
      expect((capturedCalls[0]!.options as Record<string, unknown>).strictMcpConfig).toBeUndefined();

      // Live mid-thread model, effort & permission change while warm
      await engine.updateThread(thread.id, { model: 'claude-opus-4-6', effort: 'xhigh', permissionMode: 'auto' });
      expect(capturedCalls[0]!.setModel).toEqual(['claude-opus-4-6']);
      expect(capturedCalls[0]!.setMode).toEqual(['auto']);
      expect(capturedCalls[0]!.flagSettings).toEqual([{ effortLevel: 'xhigh' }]);

      // Turn 2 on warm session: cost is delta-split (0.025 - 0.015 = 0.01)
      await engine.submitPrompt(thread.id, { text: 'Second turn' });
      await waitFor(() => !engine.isRunning(thread.id));
      const detail2 = engine.getThreadDetail(thread.id);
      expect(detail2.turns[1]!.usage?.costUsd).toBeCloseTo(0.01, 6);

      // Wait for idle reap then turn 3 transparently resumes with `resume: 'cl_sess_replay_01'`
      await waitFor(() => !engine.hasWarmSession(thread.id), 2_000);
      await engine.submitPrompt(thread.id, { text: 'After reap' });
      await waitFor(() => !engine.isRunning(thread.id));
      expect(capturedCalls.length).toBe(2);
      expect(capturedCalls[1]!.options.resume).toBe('cl_sess_replay_01');
    } finally {
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles canUseTool approvals (allow_once, allow_session with suggestions, deny+feedback) and AskUserQuestion', async () => {
    const dir = tempDir('geode-code-claude-perm-');
    const permResults: Array<PermissionResult | null> = [];

    const mockAdapter = createClaudeAdapter({
      queryFn: ({ prompt, options }) => {
        async function* stream(): AsyncGenerator<SDKMessage, void> {
          for await (const _msg of prompt as AsyncIterable<SDKUserMessage>) {
            const ac = new AbortController();
            const canUse = options!.canUseTool!;
            permResults.push(await canUse('Bash', { command: 'rm -rf tmp' }, {
              signal: ac.signal,
              toolUseID: 'tu_1',
              requestId: 'req_1',
              title: 'Run shell',
              suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' }],
            } as Parameters<typeof canUse>[2]));
            permResults.push(await canUse('Bash', { command: 'echo dangerous' }, {
              signal: ac.signal,
              toolUseID: 'tu_2',
              requestId: 'req_2',
            } as Parameters<typeof canUse>[2]));
            permResults.push(await canUse('AskUserQuestion', {
              questions: [{ header: 'Env', question: 'Target environment?', options: [{ label: 'staging' }, { label: 'prod' }] }],
            }, {
              signal: ac.signal,
              toolUseID: 'tu_3',
              requestId: 'req_3',
            } as Parameters<typeof canUse>[2]));
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'cl_perm_01',
              is_error: false,
              total_cost_usd: 0,
              usage: { input_tokens: 100, output_tokens: 20 },
            } as unknown as SDKMessage;
          }
        }
        const gen = stream();
        return Object.assign(gen, {
          setModel: async () => {},
          setPermissionMode: async () => {},
          interrupt: async () => {},
          close: () => { void gen.return(undefined); },
        }) as unknown as Query;
      },
    });

    const engine = new CodeEngine({
      storagePath: dir,
      registry: new HarnessRegistry({ claude: mockAdapter }),
      idleReapMs: 0,
    });

    try {
      const thread = await engine.createThread({ harness: 'claude', permissionMode: 'supervised', cwd: dir });
      await engine.submitPrompt(thread.id, { text: 'Test permissions' });

      // 1st approval: allow_session (should attach suggestions)
      await waitFor(() => engine.store.listPendingRequests(thread.id, true).length === 1);
      const req1 = engine.store.listPendingRequests(thread.id, true)[0]!;
      expect(req1.kind).toBe('approval');
      await engine.respondToRequest(thread.id, req1.id, { kind: 'approval', decision: 'allow_session' });

      // 2nd approval: deny with feedback
      await waitFor(() => engine.store.listPendingRequests(thread.id, true).length === 1);
      const req2 = engine.store.listPendingRequests(thread.id, true)[0]!;
      await engine.respondToRequest(thread.id, req2.id, { kind: 'approval', decision: 'deny', feedback: 'Use dry-run instead' });

      // 3rd request: AskUserQuestion
      await waitFor(() => engine.store.listPendingRequests(thread.id, true).length === 1);
      const req3 = engine.store.listPendingRequests(thread.id, true)[0]!;
      expect(req3.kind).toBe('question');
      await engine.respondToRequest(thread.id, req3.id, { kind: 'question', answers: { Env: 'staging' } });

      await waitFor(() => !engine.isRunning(thread.id));

      expect(permResults[0]!.behavior).toBe('allow');
      expect((permResults[0] as { updatedPermissions?: unknown[] }).updatedPermissions?.length).toBe(1);
      expect(permResults[1]).toEqual({ behavior: 'deny', message: 'Use dry-run instead' });
      expect(permResults[2]!.behavior).toBe('allow');
      expect((permResults[2] as { updatedInput?: { answers?: unknown } }).updatedInput?.answers).toEqual({ Env: 'staging' });

      // $0.0000 cost must be omitted
      const turn = engine.getThreadDetail(thread.id).turns[0]!;
      expect(turn.usage?.costUsd).toBeUndefined();
    } finally {
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes image attachments inline as base64 blocks without touching project files', async () => {
    const dir = tempDir('geode-code-claude-att-');
    const seenInputs: SDKUserMessage[] = [];
    const mockAdapter = createClaudeAdapter({
      queryFn: ({ prompt }) => {
        async function* stream(): AsyncGenerator<SDKMessage, void> {
          for await (const msg of prompt as AsyncIterable<SDKUserMessage>) {
            seenInputs.push(msg);
            yield { type: 'result', subtype: 'success', session_id: 'cl_att_01', is_error: false } as unknown as SDKMessage;
          }
        }
        const gen = stream();
        return Object.assign(gen, {
          setModel: async () => {},
          setPermissionMode: async () => {},
          interrupt: async () => {},
          close: () => { void gen.return(undefined); },
        }) as unknown as Query;
      },
    });

    const engine = new CodeEngine({ storagePath: dir, registry: new HarnessRegistry({ claude: mockAdapter }), idleReapMs: 0 });
    try {
      const thread = await engine.createThread({ harness: 'claude', cwd: dir });
      const att = await engine.attachments.stageBytes(thread.id, 'shot.png', 'image/png', new Uint8Array([137, 80, 78, 71]));
      await engine.submitPrompt(thread.id, { text: 'Inspect screenshot', attachments: [att] });
      await waitFor(() => !engine.isRunning(thread.id));
      const content = seenInputs[0]!.message.content as unknown as Array<Record<string, unknown>>;
      expect(Array.isArray(content)).toBe(true);
      expect(content.some(b => b.type === 'image')).toBe(true);
      expect(readFileSync(att.localPath!).length).toBe(4);
    } finally {
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
