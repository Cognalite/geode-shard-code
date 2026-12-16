import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RouteInput, ShardContext } from '@geode/shard-sdk/server';
import { CodeEngine } from '../server/engine';
import { HarnessRegistry } from '../server/harness/registry';
import type {
  HarnessAdapter,
  NormalizedAdapterEvent,
  PendingRequestResponse,
  StartSessionOptions,
  TurnInput,
  WarmSessionHandle,
} from '../server/harness/types';
import { createRoutes } from '../server/routes';
import { defaultSettings, normalizeSettings, validateSettings } from '../server/settings';
import type { HarnessId } from '../shared/types';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class FakeAdapter implements HarnessAdapter {
  readonly id: HarnessId;
  readonly name: string;
  readonly supportedPermissionModes = ['supervised', 'auto-accept-edits', 'auto', 'full-access'] as const;
  readonly supportsSteer: boolean;

  starts: StartSessionOptions[] = [];
  steered: string[] = [];
  resolved: { requestId: string; response: PendingRequestResponse }[] = [];
  configUpdates: unknown[] = [];
  closedCount = 0;
  turnGate?: () => Promise<void>;
  onTurn?: (input: TurnInput, emit: (event: NormalizedAdapterEvent) => void, signal: AbortSignal) => Promise<void>;

  constructor(id: HarnessId = 'claude', supportsSteer = true) {
    this.id = id;
    this.name = id === 'claude' ? 'Claude Code' : id === 'codex' ? 'Codex' : 'Antigravity';
    this.supportsSteer = supportsSteer;
  }

  async detect() {
    return {
      id: this.id,
      name: this.name,
      installed: true,
      authenticated: true,
      usable: true,
      version: '2.0.0-fake',
      models: ['fake-model-1'],
      efforts: ['low', 'medium', 'high'],
      supportedPermissionModes: [...this.supportedPermissionModes],
      supportsSteer: this.supportsSteer,
      rateLimits: [],
      checkedAt: Date.now(),
    };
  }

  async startSession(options: StartSessionOptions): Promise<WarmSessionHandle> {
    this.starts.push(options);
    const sessionId = options.resumeSessionId || `sess-${this.starts.length}`;
    const adapter = this;
    return {
      harness: this.id,
      supportsSteer: this.supportsSteer,
      nativeSessionId: sessionId,
      async sendTurn(input, emit, signal) {
        emit({ type: 'session', sessionId });
        if (adapter.onTurn) {
          await adapter.onTurn(input, emit, signal);
          return;
        }
        emit({ type: 'text_delta', text: `Reply(` });
        emit({ type: 'text_delta', text: `${input.text})` });
        if (adapter.turnGate) await adapter.turnGate();
        emit({ type: 'usage', usage: { input: 10, output: 5, costUsd: 0 } });
        emit({ type: 'turn_done', status: 'completed' });
      },
      async steer(text) {
        if (!adapter.supportsSteer) return false;
        adapter.steered.push(text);
        return true;
      },
      async updateConfig(patch) {
        adapter.configUpdates.push(patch);
      },
      async resolveRequest(requestId, response) {
        adapter.resolved.push({ requestId, response });
      },
      async cancelTurn() {},
      async close() {
        adapter.closedCount++;
      },
    };
  }
}

function makeRouteInput(method: string, path: string, body?: unknown, headers: [string, string][] = []): RouteInput {
  return {
    method,
    path,
    headers,
    ...(body !== undefined ? { body: Buffer.from(JSON.stringify(body), 'utf8').toString('base64') } : {}),
  };
}

describe('Code Mode v2 foundation (Stage 03)', () => {
  test('settings validation rejects plan/pi, enforces revision conflicts, and falls back unsupported permissions to supervised', async () => {
    const base = defaultSettings();
    expect(validateSettings(base).ok).toBe(true);

    // Rejects 'plan' permission mode and 'pi' harness.
    const withPlan = structuredClone(base) as unknown as Record<string, any>;
    withPlan.harnesses.claude.permissionMode = 'plan';
    expect(validateSettings(withPlan).ok).toBe(false);

    const withPi = structuredClone(base) as unknown as Record<string, any>;
    withPi.harnesses.pi = { enabled: true, binaryPath: '', model: '', effort: '', permissionMode: 'full-access', env: {}, args: [] };
    expect(validateSettings(withPi).ok).toBe(false);

    // Rejects invalid disabledModels / customModels and deduplicates valid ones.
    const withModels = structuredClone(base);
    withModels.harnesses.claude.disabledModels = ['claude-opus-4-6', 'claude-opus-4-6'];
    withModels.harnesses.claude.customModels = ['my-custom-model', 'my-custom-model'];
    const validWithModels = validateSettings(withModels);
    expect(validWithModels.ok).toBe(true);
    if (validWithModels.ok) {
      expect(validWithModels.value.harnesses.claude.disabledModels).toEqual(['claude-opus-4-6']);
      expect(validWithModels.value.harnesses.claude.customModels).toEqual(['my-custom-model']);
    }

    const withBadCustom = structuredClone(base);
    withBadCustom.harnesses.claude.customModels = ['has space'];
    expect(validateSettings(withBadCustom).ok).toBe(false);

    // Codex does not support 'auto'; normalizeSettings falls back to 'supervised'.
    const normalized = normalizeSettings({
      ...base,
      harnesses: {
        ...base.harnesses,
        codex: { ...base.harnesses.codex, permissionMode: 'auto' },
      },
    });
    expect(normalized.harnesses.codex.permissionMode).toBe('supervised');

    // Serialized revision conflict on PUT /settings/code.
    const storage = tempDir('code-settings-rev');
    const engine = new CodeEngine({ storagePath: storage });
    const routes = createRoutes(engine);
    const fakeCtx = {} as ShardContext;
    try {
      const get1 = await routes(makeRouteInput('GET', '/settings/code'), new AbortController().signal, fakeCtx);
      const rev1 = get1.headers.get('x-code-settings-revision')!;
      expect(rev1).toBeTruthy();

      const updated = structuredClone(base);
      updated.forwardConnectorsMcp = false;
      const putOk = await routes(
        makeRouteInput('PUT', `/settings/code?base=${rev1}`, updated),
        new AbortController().signal,
        fakeCtx,
      );
      expect(putOk.status).toBe(200);
      const rev2 = putOk.headers.get('x-code-settings-revision')!;
      expect(rev2).not.toBe(rev1);

      // Stale base revision fails with 409 shard_settings_changed.
      const putConflict = await routes(
        makeRouteInput('PUT', `/settings/code?base=${rev1}`, base),
        new AbortController().signal,
        fakeCtx,
      );
      expect(putConflict.status).toBe(409);
      expect(await putConflict.json()).toMatchObject({ code: 'shard_settings_changed' });
    } finally {
      await engine.shutdown();
    }
  });

  test('SQLite store compacts text_delta on turn completion, omits $0.0000 cost, stages attachments outside project tree, and cleans up on delete', async () => {
    const storage = tempDir('code-store-storage');
    const projectDir = tempDir('code-project-dir');
    const fake = new FakeAdapter('claude');
    const emittedBadges: unknown[] = [];
    const engine = new CodeEngine({
      storagePath: storage,
      registry: new HarnessRegistry({ claude: fake }),
      context: {
        ui: { emit: async (_name: string, data: unknown) => { emittedBadges.push(data); } },
      } as unknown as ShardContext,
    });

    try {
      const project = engine.createProject({ path: projectDir, name: 'Demo Repo' });
      const thread = await engine.createThread({ projectId: project.id, harness: 'claude' });
      expect(thread.title).toBe('New thread');

      // Stage an attachment strictly outside projectDir.
      const att = await engine.attachments.stageBytes(thread.id, 'notes.txt', 'text/plain', new TextEncoder().encode('hello file'));
      expect(att.localPath).toBeTruthy();
      expect(att.localPath!.startsWith(projectDir)).toBe(false);
      expect(existsSync(att.localPath!)).toBe(true);

      const submitted = await engine.submitPrompt(thread.id, { text: 'Fix login bug\nmore details', attachments: [att] });
      expect(submitted.action).toBe('started');

      // Wait for turn completion.
      await new Promise<void>(resolve => {
        const poll = setInterval(() => {
          if (!engine.isRunning(thread.id)) { clearInterval(poll); resolve(); }
        }, 10);
      });

      const detail = engine.getThreadDetail(thread.id);
      // Immediate auto-titling from first prompt.
      expect(detail.thread.title).toBe('Fix login bug');
      expect(detail.thread.nativeSessionId).toBe('sess-1');
      // Contiguous text_delta rows compacted into one 'text' row.
      expect(detail.events.filter(e => e.kind === 'text_delta')).toHaveLength(0);
      const textEvents = detail.events.filter(e => e.kind === 'text');
      expect(textEvents).toHaveLength(1);
      expect(textEvents[0]!.payload.text).toBe('Reply(Fix login bug\nmore details)');
      // Zero cost is stripped (never $0.0000).
      expect(detail.turns[0]!.usage).toEqual({ input: 10, output: 5 });
      // Public turn payload strips server localPath.
      expect(detail.turns[0]!.attachments[0]!.localPath).toBeUndefined();
      // Badge updates emitted.
      expect(emittedBadges.length).toBeGreaterThan(0);

      // Deleting thread cascades SQLite rows and removes private attachments directory.
      await engine.deleteThread(thread.id);
      expect(engine.store.getThread(thread.id)).toBeNull();
      expect(existsSync(att.localPath!)).toBe(false);
    } finally {
      await engine.shutdown();
    }
  });

  test('warm process pool reaps idle sessions and transparently resumes via nativeSessionId', async () => {
    const storage = tempDir('code-warm-pool');
    const fake = new FakeAdapter('claude');
    const engine = new CodeEngine({
      storagePath: storage,
      registry: new HarnessRegistry({ claude: fake }),
      idleReapMs: 120,
    });

    const waitIdle = async (threadId: string) => {
      while (engine.isRunning(threadId)) await Bun.sleep(10);
    };

    try {
      const thread = await engine.createThread({ harness: 'claude' });
      await engine.submitPrompt(thread.id, { text: 'turn 1' });
      await waitIdle(thread.id);
      expect(fake.starts).toHaveLength(1);
      expect(fake.starts[0]!.resumeSessionId).toBeNull();
      expect(engine.hasWarmSession(thread.id)).toBe(true);

      // Second turn before idle reap reuses warm process (no second startSession).
      await engine.submitPrompt(thread.id, { text: 'turn 2' });
      await waitIdle(thread.id);
      expect(fake.starts).toHaveLength(1);

      // Wait past idleReapMs (120ms) -> process reaped cleanly.
      await Bun.sleep(220);
      expect(engine.hasWarmSession(thread.id)).toBe(false);
      expect(fake.closedCount).toBe(1);

      // Third turn transparently resumes using persisted nativeSessionId!
      await engine.submitPrompt(thread.id, { text: 'turn 3' });
      await waitIdle(thread.id);
      expect(fake.starts).toHaveLength(2);
      expect(fake.starts[1]!.resumeSessionId).toBe('sess-1');
    } finally {
      await engine.shutdown();
    }
  });

  test('steering, editable/cancellable/reorderable queue, SSE disconnect cleanup, and startup crash recovery', async () => {
    const storage = tempDir('code-queue-sse');
    const fake = new FakeAdapter('codex', true);
    let releaseTurn!: () => void;
    fake.turnGate = () => new Promise<void>(resolve => { releaseTurn = resolve; });

    const engine = new CodeEngine({
      storagePath: storage,
      registry: new HarnessRegistry({ codex: fake }),
    });
    const routes = createRoutes(engine);

    try {
      const thread = await engine.createThread({ harness: 'codex' });

      // Subscribe via SSE route and verify disconnect cleans up subscriber immediately.
      const sseAbort = new AbortController();
      const sseRes = await routes(makeRouteInput('GET', '/events'), sseAbort.signal, {} as ShardContext);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
      expect(engine.sse.subscriberCount).toBe(1);
      const sseReader = sseRes.body!.getReader();
      const helloChunk = await sseReader.read();
      expect(new TextDecoder().decode(helloChunk.value)).toContain('event: hello');

      // Start first turn (held open by turnGate).
      await engine.submitPrompt(thread.id, { text: 'first' });

      // Steer active turn.
      const steered = await engine.submitPrompt(thread.id, { text: 'adjust course', mode: 'steer' });
      expect(steered.action).toBe('steered');
      expect(fake.steered).toEqual(['adjust course']);

      // Queue 3 messages, edit one, delete one, reorder the remaining two.
      const q1 = (await engine.submitPrompt(thread.id, { text: 'q1', mode: 'queue' })).queued!;
      const q2 = (await engine.submitPrompt(thread.id, { text: 'q2', mode: 'queue' })).queued!;
      const q3 = (await engine.submitPrompt(thread.id, { text: 'q3', mode: 'queue' })).queued!;
      engine.updateQueuedMessage(thread.id, q1.id, 'q1-edited');
      engine.deleteQueuedMessage(thread.id, q2.id);
      const reordered = engine.reorderQueue(thread.id, [q3.id, q1.id]);
      expect(reordered.map(m => m.text)).toEqual(['q3', 'q1-edited']);

      // Release turns so queue drains in reordered sequence!
      fake.turnGate = undefined;
      releaseTurn();
      while (engine.isRunning(thread.id) || engine.store.listQueue(thread.id).length > 0) {
        await Bun.sleep(15);
      }
      const turns = engine.store.listTurns(thread.id);
      expect(turns.map(t => t.userText)).toEqual(['first', 'q3', 'q1-edited']);

      // Disconnect SSE and verify subscriber drops to 0.
      sseAbort.abort();
      await sseReader.cancel().catch(() => {});
      expect(engine.sse.subscriberCount).toBe(0);

      // Simulate crash state in SQLite, then restart new CodeEngine and verify reconcileOnStartup().
      const crashTurn = engine.store.createTurn(thread.id, 'crashed turn', []);
      const crashReq = engine.store.createPendingRequest(thread.id, 'approval', { toolName: 'Bash' });
      await engine.shutdown();

      const restarted = new CodeEngine({ storagePath: storage });
      try {
        const report = restarted.reconcileOnStartup();
        expect(report.interruptedTurns).toBe(1);
        expect(report.cancelledRequests).toBe(1);
        expect(restarted.store.getTurn(crashTurn.id)!.status).toBe('interrupted');
        expect(restarted.store.getPendingRequest(crashReq.id)!.status).toBe('cancelled');
        expect(restarted.store.getThread(thread.id)!.needsYou).toBe(false);
      } finally {
        await restarted.shutdown();
      }
    } finally {
      await engine.shutdown();
    }
  });

  test('per-CLI permission changes in Code Settings propagate to existing threads and warm sessions of that CLI', async () => {
    const storage = tempDir('code-perm-propagate');
    const claude = new FakeAdapter('claude');
    const codex = new FakeAdapter('codex');
    const engine = new CodeEngine({
      storagePath: storage,
      registry: new HarnessRegistry({ claude, codex }),
      idleReapMs: 60_000,
    });

    try {
      const tClaude = await engine.createThread({ harness: 'claude' });
      const tCodex = await engine.createThread({ harness: 'codex' });
      expect(tClaude.permissionMode).toBe('full-access');
      expect(tCodex.permissionMode).toBe('full-access');

      // Warm up the Claude session.
      await engine.submitPrompt(tClaude.id, { text: 'warm up' });
      while (engine.isRunning(tClaude.id)) await Bun.sleep(10);
      expect(engine.hasWarmSession(tClaude.id)).toBe(true);

      // Update Claude's per-CLI permission mode in Code Settings.
      const next = structuredClone(engine.getSettings().settings);
      next.harnesses.claude.permissionMode = 'supervised';
      await engine.putSettings(next);

      expect(engine.store.getThread(tClaude.id)!.permissionMode).toBe('supervised');
      expect(engine.store.getThread(tCodex.id)!.permissionMode).toBe('full-access');
      expect(claude.configUpdates).toContainEqual({ permissionMode: 'supervised' });
      expect(codex.configUpdates).toEqual([]);
    } finally {
      await engine.shutdown();
    }
  });

  test('GET /usage aggregates tokens and cost per CLI across time ranges', async () => {
    const storage = tempDir('code-usage-agg');
    const engine = new CodeEngine({ storagePath: storage });
    const routes = createRoutes(engine);
    const fakeCtx = {} as ShardContext;
    try {
      const tClaude = await engine.createThread({ harness: 'claude' });
      const tCodex = await engine.createThread({ harness: 'codex' });
      const tAgy = await engine.createThread({ harness: 'agy' });

      const c1 = engine.store.createTurn(tClaude.id, 'claude turn', []);
      engine.store.updateTurn(c1.id, { status: 'completed', usage: { input: 1200, output: 300, cached: 500, costUsd: 0.42 }, finishedAt: Date.now() });

      const x1 = engine.store.createTurn(tCodex.id, 'codex turn', []);
      engine.store.updateTurn(x1.id, { status: 'completed', usage: { input: 800, output: 200 }, finishedAt: Date.now() });

      const a1 = engine.store.createTurn(tAgy.id, 'old agy turn', []);
      engine.store.updateTurn(a1.id, { status: 'completed', usage: { input: 5000, output: 1000 }, finishedAt: Date.now() });
      // Backdate the Antigravity turn to 45 days ago so 30d excludes it while all includes it.
      engine.store.db.query('UPDATE turns SET started_at = ? WHERE id = ?').run(Date.now() - 45 * 86_400_000, a1.id);

      const res30 = await routes(makeRouteInput('GET', '/usage?range=30d'), new AbortController().signal, fakeCtx);
      expect(res30.status).toBe(200);
      const body30 = await res30.json() as {
        range: string;
        harnesses: Record<'claude' | 'codex' | 'agy', { turns: number; totalTokens: number; costUsd: number; costTurns: number }>;
        totals: { turns: number; totalTokens: number; costUsd: number };
      };
      expect(body30.range).toBe('30d');
      expect(body30.harnesses.claude.totalTokens).toBe(2000);
      expect(body30.harnesses.claude.costUsd).toBeCloseTo(0.42, 6);
      expect(body30.harnesses.claude.costTurns).toBe(1);
      expect(body30.harnesses.codex.totalTokens).toBe(1000);
      expect(body30.harnesses.codex.costUsd).toBe(0);
      expect(body30.harnesses.agy.turns).toBe(0);
      expect(body30.totals.turns).toBe(2);
      expect(body30.totals.totalTokens).toBe(3000);

      const resAll = await routes(makeRouteInput('GET', '/usage?range=all'), new AbortController().signal, fakeCtx);
      const bodyAll = await resAll.json() as typeof body30;
      expect(bodyAll.harnesses.agy.turns).toBe(1);
      expect(bodyAll.harnesses.agy.totalTokens).toBe(6000);
      expect(bodyAll.totals.turns).toBe(3);
      expect(bodyAll.totals.totalTokens).toBe(9000);
    } finally {
      await engine.shutdown();
    }
  });
});
