// Cross-CLI handoff, immediate + background auto-titling, rename guard, and broken-CLI isolation (Stage 04).
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ShardContext } from '@geode/shard-sdk/server';
import { CodeEngine } from '../server/engine';
import { handoffThread } from '../server/handoff';
import { HarnessRegistry } from '../server/harness/registry';
import type { HarnessAdapter } from '../server/harness/types';
import { createRoutes } from '../server/routes';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(15);
  }
  throw new Error('Timed out waiting for condition.');
}

function makeSimpleAdapter(id: 'claude' | 'codex' | 'agy', opts: { brokenDetect?: boolean } = {}): HarnessAdapter {
  return {
    id,
    name: id === 'claude' ? 'Claude Code' : id === 'codex' ? 'Codex' : 'Antigravity',
    supportedPermissionModes: id === 'codex'
      ? ['supervised', 'auto-accept-edits', 'full-access']
      : ['supervised', 'auto-accept-edits', 'auto', 'full-access'],
    supportsSteer: id !== 'agy',
    async detect() {
      if (opts.brokenDetect) throw new Error(`${id} binary exploded`);
      return {
        id,
        name: id === 'claude' ? 'Claude Code' : id === 'codex' ? 'Codex' : 'Antigravity',
        installed: true,
        authenticated: true,
        usable: true,
        models: ['default'],
        efforts: ['medium', 'high'],
        supportedPermissionModes: id === 'codex'
          ? ['supervised', 'auto-accept-edits', 'full-access']
          : ['supervised', 'auto-accept-edits', 'auto', 'full-access'],
        supportsSteer: id !== 'agy',
        rateLimits: [],
        checkedAt: Date.now(),
      };
    },
    async startSession() {
      return {
        harness: id,
        supportsSteer: id !== 'agy',
        nativeSessionId: `${id}_sess_1`,
        async sendTurn(input, onEvent) {
          onEvent({ type: 'file_diff', path: 'src/auth.ts', kind: 'modify' });
          onEvent({ type: 'text_delta', text: `${id} handled: ${input.text.slice(0, 80)}` });
          onEvent({ type: 'turn_done', status: 'completed' });
        },
        async updateConfig() {},
        async resolveRequest() {},
        async cancelTurn() {},
        async close() {},
      };
    },
  };
}

describe('Cross-CLI handoff, auto-titling, and broken-CLI isolation (Stage 04)', () => {
  it('isolates a broken CLI during detection so the remaining CLIs stay usable', async () => {
    const dir = tempDir('geode-code-iso-');
    const registry = new HarnessRegistry({
      claude: makeSimpleAdapter('claude', { brokenDetect: true }),
      codex: makeSimpleAdapter('codex'),
      agy: makeSimpleAdapter('agy'),
    });
    const engine = new CodeEngine({ storagePath: dir, registry, idleReapMs: 0 });
    try {
      const harnesses = await engine.detectHarnesses(true);
      const claude = harnesses.find(h => h.id === 'claude')!;
      const codex = harnesses.find(h => h.id === 'codex')!;
      const agy = harnesses.find(h => h.id === 'agy')!;
      expect(claude.usable).toBe(false);
      expect(claude.reason).toContain('exploded');
      expect(codex.usable).toBe(true);
      expect(agy.usable).toBe(true);
      // Default auto-selection skips broken claude and selects codex
      const thread = await engine.createThread({ cwd: dir });
      expect(thread.harness).toBe('codex');
    } finally {
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hands off a thread to another CLI with bounded summary, honest permission fallback, and HTTP route', async () => {
    const dir = tempDir('geode-code-handoff-');
    const registry = new HarnessRegistry({
      claude: makeSimpleAdapter('claude'),
      codex: makeSimpleAdapter('codex'),
      agy: makeSimpleAdapter('agy'),
    });
    const engine = new CodeEngine({ storagePath: dir, registry, idleReapMs: 0 });
    const routes = createRoutes(engine);

    try {
      const source = await engine.createThread({
        harness: 'claude',
        permissionMode: 'auto',
        cwd: dir,
      });
      await engine.submitPrompt(source.id, { text: 'Refactor OAuth token refresh flow in src/auth.ts' });
      await waitFor(() => !engine.isRunning(source.id));

      // Handoff from claude ('auto') to codex via HTTP route:
      // omitting permissionMode uses Codex's per-CLI setting ('full-access' by default),
      // while explicitly passing unsupported 'auto' falls back honestly to 'supervised'.
      const res = await routes(
        {
          method: 'POST',
          path: `/threads/${source.id}/handoff`,
          headers: [['content-type', 'application/json']],
          body: Buffer.from(JSON.stringify({ harness: 'codex', prompt: 'Add regression tests for refresh flow' }), 'utf8').toString('base64'),
        },
        new AbortController().signal,
        {} as ShardContext,
      );
      expect(res.status).toBe(201);
      const payload = await res.json() as { thread: { id: string; harness: string; permissionMode: string; cwd: string }; summary: string; turn?: { id: string } };
      expect(payload.thread.harness).toBe('codex');
      expect(payload.thread.permissionMode).toBe('full-access');
      expect(payload.thread.cwd).toBe(source.cwd);
      expect(payload.summary).toContain('Handoff from Claude Code');
      expect(payload.summary).toContain('src/auth.ts');
      expect(payload.turn?.id).toBeTruthy();

      const fallback = await handoffThread(engine, source.id, { harness: 'codex', permissionMode: 'auto' });
      expect(fallback.thread.permissionMode).toBe('supervised');

      await waitFor(() => !engine.isRunning(payload.thread.id));
      const targetDetail = engine.getThreadDetail(payload.thread.id);
      expect(targetDetail.events.some(e => e.kind === 'notice' && e.payload.kind === 'handoff')).toBe(true);

      // Rejects invalid harness ('pi') and 'plan' mode
      await expect(handoffThread(engine, source.id, { harness: 'pi' as 'codex' })).rejects.toThrow();
      await expect(handoffThread(engine, source.id, { harness: 'agy', permissionMode: 'plan' as 'auto' })).rejects.toThrow();
    } finally {
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('switches CLI in-place on next message via /turns, seeding bounded handoff summary while keeping userText clean', async () => {
    const dir = tempDir('geode-code-inline-switch-');
    const seenPrompts: { harness: string; text: string }[] = [];
    const makeTrackingAdapter = (id: 'claude' | 'codex' | 'agy'): HarnessAdapter => {
      const base = makeSimpleAdapter(id);
      return {
        ...base,
        async startSession(opts) {
          const handle = await base.startSession(opts);
          return {
            ...handle,
            async sendTurn(input, onEvent, signal) {
              seenPrompts.push({ harness: id, text: input.text });
              return handle.sendTurn(input, onEvent, signal);
            },
          };
        },
      };
    };

    const registry = new HarnessRegistry({
      claude: makeTrackingAdapter('claude'),
      codex: makeTrackingAdapter('codex'),
      agy: makeTrackingAdapter('agy'),
    });
    const engine = new CodeEngine({ storagePath: dir, registry, idleReapMs: 0 });
    const routes = createRoutes(engine);

    try {
      const thread = await engine.createThread({ harness: 'claude', cwd: dir });
      await engine.submitPrompt(thread.id, { text: 'Implement auth middleware in src/auth.ts' });
      await waitFor(() => !engine.isRunning(thread.id));

      const res = await routes(
        {
          method: 'POST',
          path: `/threads/${thread.id}/turns`,
          headers: [['content-type', 'application/json']],
          body: Buffer.from(JSON.stringify({
            text: 'Now write unit tests for it',
            harness: 'codex',
            model: 'default',
            effort: 'high',
          }), 'utf8').toString('base64'),
        },
        new AbortController().signal,
        {} as ShardContext,
      );
      expect(res.status).toBe(201);
      await waitFor(() => !engine.isRunning(thread.id));

      const detail = engine.getThreadDetail(thread.id);
      expect(detail.thread.harness).toBe('codex');
      expect(detail.thread.model).toBe('default');
      expect(detail.thread.effort).toBe('high');
      expect(detail.turns).toHaveLength(2);
      // Clean user message stored in timeline
      expect(detail.turns[1]!.userText).toBe('Now write unit tests for it');
      // CLI actually received the bounded handoff summary + next message
      const codexCall = seenPrompts.find(p => p.harness === 'codex');
      expect(codexCall?.text).toContain('Handoff from Claude Code');
      expect(codexCall?.text).toContain('Now write unit tests for it');
      // Inline switch divider emitted
      expect(detail.events.some(e => e.kind === 'notice' && e.payload.kind === 'cli_switch' && e.payload.toHarness === 'codex')).toBe(true);

      // Fork from turn 1 via HTTP route: copies only turn 1 history and seeds context on next prompt
      const forkRes = await routes(
        {
          method: 'POST',
          path: `/threads/${thread.id}/fork`,
          headers: [['content-type', 'application/json']],
          body: Buffer.from(JSON.stringify({ throughTurnSeq: 1 }), 'utf8').toString('base64'),
        },
        new AbortController().signal,
        {} as ShardContext,
      );
      expect(forkRes.status).toBe(201);
      const { thread: forked } = await forkRes.json() as { thread: { id: string; title: string; nativeSessionId: string | null } };
      expect(forked.id).not.toBe(thread.id);
      expect(forked.title).toContain('(fork)');
      expect(forked.nativeSessionId).toBeNull();
      const forkedDetail = engine.getThreadDetail(forked.id);
      expect(forkedDetail.turns).toHaveLength(1);
      expect(forkedDetail.turns[0]!.userText).toBe('Implement auth middleware in src/auth.ts');

      await engine.submitPrompt(forked.id, { text: 'Take a different approach' });
      await waitFor(() => !engine.isRunning(forked.id));
      const lastPrompt = seenPrompts[seenPrompts.length - 1];
      expect(lastPrompt?.text).toContain('Implement auth middleware in src/auth.ts');
      expect(lastPrompt?.text).toContain('Take a different approach');
    } finally {
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('derives an immediate title, refines asynchronously via context.model.generate, and never overwrites a manual rename', async () => {
    const dir = tempDir('geode-code-title-');
    let resolveGenerate1!: (val: { text: string }) => void;
    let resolveGenerate2!: (val: { text: string }) => void;
    let callCount = 0;

    const fakeContext = {
      ui: { emit: async () => {} },
      model: {
        generate: () => new Promise<{ text: string }>(resolve => {
          callCount += 1;
          if (callCount === 1) resolveGenerate1 = resolve;
          else resolveGenerate2 = resolve;
        }),
      },
    } as unknown as Pick<ShardContext, 'ui' | 'blobs' | 'model' | 'services' | 'check'>;

    const engine = new CodeEngine({
      storagePath: dir,
      registry: new HarnessRegistry({ claude: makeSimpleAdapter('claude') }),
      context: fakeContext,
      idleReapMs: 0,
    });

    try {
      // Case 1: unrenamed thread gets refined asynchronously
      const t1 = await engine.createThread({ harness: 'claude', cwd: dir });
      await engine.submitPrompt(t1.id, { text: 'Fix SSE reconnect loop on Windows server' });
      expect(engine.store.getThread(t1.id)!.title).toBe('Fix SSE reconnect loop on Windows server');
      await waitFor(() => !engine.isRunning(t1.id));

      resolveGenerate1({ text: '"Windows SSE Reconnect Fix"' });
      await waitFor(() => engine.store.getThread(t1.id)!.title === 'Windows SSE Reconnect Fix');
      expect(engine.store.getThread(t1.id)!.title).toBe('Windows SSE Reconnect Fix');

      // Case 2: owner manually renames before background refinement resolves -> refinement must NOT overwrite
      const t2 = await engine.createThread({ harness: 'claude', cwd: dir });
      await engine.submitPrompt(t2.id, { text: 'Clean up unused SQLite indexes' });
      await engine.updateThread(t2.id, { title: 'My Custom Title' });
      resolveGenerate2({ text: 'SQLite Index Cleanup' });
      await Bun.sleep(40);
      expect(engine.store.getThread(t2.id)!.title).toBe('My Custom Title');
    } finally {
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
