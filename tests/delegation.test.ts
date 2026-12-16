// Cross-CLI delegation, permission capping, depth-1 guard, async parent wake, Stop cascade, and approval bubbling tests (Stage 08).
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capPermissionMode, DelegationCoordinator } from '../server/delegation';
import { CodeEngine } from '../server/engine';
import { git } from '../server/git/exec';
import { HarnessRegistry } from '../server/harness/registry';
import type { HarnessAdapter, NormalizedAdapterEvent, PendingRequestResponse, TurnInput } from '../server/harness/types';
import { CodeMcpServer } from '../server/mcp/server';
import { registerCoreMcpTools } from '../server/mcp/tools';
import type { HarnessId } from '../shared/types';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitFor(predicate: () => boolean, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(15);
  }
  throw new Error('Timed out waiting for condition.');
}

async function callMcp(url: string, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await res.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return { isError: Boolean(body.result.isError), text: body.result.content[0]!.text };
}

function makeHarness(
  id: HarnessId,
  behavior?: (input: TurnInput, emit: (ev: NormalizedAdapterEvent) => void, signal: AbortSignal, waitResolve: (reqId: string) => Promise<PendingRequestResponse>) => Promise<void>,
): HarnessAdapter {
  return {
    id,
    name: id === 'claude' ? 'Claude Code' : id === 'codex' ? 'Codex' : 'Antigravity',
    supportedPermissionModes: id === 'codex'
      ? ['supervised', 'auto-accept-edits', 'full-access']
      : ['supervised', 'auto-accept-edits', 'auto', 'full-access'],
    supportsSteer: id !== 'agy',
    async detect() {
      return {
        id,
        name: id === 'claude' ? 'Claude Code' : id === 'codex' ? 'Codex' : 'Antigravity',
        installed: true,
        authenticated: true,
        usable: true,
        models: [`${id}-default`],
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
      const pending = new Map<string, (resp: PendingRequestResponse) => void>();
      return {
        harness: id,
        supportsSteer: id !== 'agy',
        nativeSessionId: `${id}_sess`,
        async sendTurn(input, emit, signal) {
          if (behavior) {
            await behavior(input, emit, signal, reqId => new Promise(resolve => { pending.set(reqId, resolve); }));
            return;
          }
          emit({ type: 'text_delta', text: `${id} completed: ${input.text.slice(0, 60)}` });
          emit({ type: 'turn_done', status: 'completed' });
        },
        async updateConfig() {},
        async resolveRequest(requestId, response) {
          const r = pending.get(requestId);
          if (r) { pending.delete(requestId); r(response); }
        },
        async cancelTurn() {
          for (const [k, r] of [...pending]) {
            pending.delete(k);
            r({ kind: 'approval', decision: 'deny', feedback: 'Stopped' });
          }
        },
        async close() {},
      };
    },
  };
}

describe('Cross-CLI Delegation (Stage 08)', () => {
  it('enforces permission ceiling <= parent intersected with target CLI supported modes', () => {
    expect(capPermissionMode('supervised', 'full-access', 'claude')).toBe('supervised');
    expect(capPermissionMode('auto-accept-edits', 'auto', 'claude')).toBe('auto-accept-edits');
    expect(capPermissionMode('auto', undefined, 'codex')).toBe('auto-accept-edits');
    expect(capPermissionMode('full-access', 'full-access', 'codex')).toBe('full-access');
    expect(capPermissionMode('auto', 'auto', 'agy')).toBe('auto');
  });

  it('supports orchestrator_capabilities, worktree wait delegation, async parent wake, depth-1 refusal, and child approval bubbling', async () => {
    const dir = tempDir('geode-deleg-');
    const repoDir = join(dir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.name', 'Test']);
    await git(repoDir, ['config', 'user.email', 'test@geode.invalid']);
    writeFileSync(join(repoDir, 'index.ts'), 'export const x = 1;\n', 'utf8');
    await git(repoDir, ['add', '-A']);
    await git(repoDir, ['commit', '-m', 'init']);

    const parentWakePrompts: string[] = [];
    const registry = new HarnessRegistry({
      claude: makeHarness('claude', async (input, emit) => {
        parentWakePrompts.push(input.text);
        emit({ type: 'text_delta', text: 'Parent processed wake.' });
        emit({ type: 'turn_done', status: 'completed' });
      }),
      codex: makeHarness('codex', async (input, emit, _sig, waitResolve) => {
        if (input.text.includes('NEED_APPROVAL')) {
          emit({ type: 'approval_request', requestId: 'child_apr_1', toolName: 'Bash', title: 'Run tests', command: 'bun test' });
          const resp = await waitResolve('child_apr_1');
          emit({ type: 'text_delta', text: `Codex child got ${resp.kind === 'approval' ? resp.decision : 'other'}` });
          emit({ type: 'turn_done', status: 'completed' });
          return;
        }
        emit({ type: 'text_delta', text: 'Codex worktree result' });
        emit({ type: 'turn_done', status: 'completed' });
      }),
      agy: makeHarness('agy', async (_input, emit) => {
        await Bun.sleep(40);
        emit({ type: 'text_delta', text: 'Antigravity async analysis complete' });
        emit({ type: 'turn_done', status: 'completed' });
      }),
    });

    const storagePath = join(dir, 'storage');
    const engine = new CodeEngine({ storagePath, registry, idleReapMs: 0 });
    const mcp = new CodeMcpServer();
    registerCoreMcpTools({ engine, mcpServer: mcp, storagePath });
    const coordinator = new DelegationCoordinator(engine);
    coordinator.registerMcpTools(mcp);
    const url = (await mcp.start())!;

    try {
      const parent = await engine.createThread({
        harness: 'claude',
        permissionMode: 'supervised',
        cwd: repoDir,
        title: 'Coordinator Thread',
      });
      const parentGrant = mcp.issueThreadGrant({ threadId: parent.id, depth: 0, permissionMode: 'supervised' })!;

      // 1. orchestrator_capabilities respects parent permission ceiling ('supervised')
      const capsRes = await callMcp(url, parentGrant.token, 'orchestrator_capabilities');
      expect(capsRes.isError).toBe(false);
      const caps = JSON.parse(capsRes.text) as { canDelegate: boolean; harnesses: Array<{ id: string; supportedPermissionModes: string[] }> };
      expect(caps.canDelegate).toBe(true);
      expect(caps.harnesses.length).toBe(3);
      for (const h of caps.harnesses) {
        expect(h.supportedPermissionModes).toEqual(['supervised']);
      }

      // 2. Cross-CLI wait delegation (claude -> codex) with worktree isolation + permission capping
      const waitRes = await callMcp(url, parentGrant.token, 'delegate_task', {
        task: 'Verify index.ts',
        title: 'Codex Worktree Check',
        target: { harness: 'codex' },
        isolation: 'worktree',
        mode: 'wait',
        permissionMode: 'full-access', // must be capped down to 'supervised'!
      });
      expect(waitRes.isError).toBe(false);
      const waitData = JSON.parse(waitRes.text) as { taskId: string; childThreadId: string; status: string; summary: string; permissionMode: string; worktreeBranch: string };
      expect(waitData.status).toBe('result_available');
      expect(waitData.summary).toBe('Codex worktree result');
      expect(waitData.permissionMode).toBe('supervised');
      expect(waitData.worktreeBranch).toContain('geode/');
      const child1 = engine.store.getThread(waitData.childThreadId)!;
      expect(child1.parentThreadId).toBe(parent.id);
      expect(existsSync(child1.worktreePath!)).toBe(true);

      // 3. Depth-1 refusal: child thread hides delegation tools on MCP AND coordinator enforces depth-1 cap directly
      const childGrant = mcp.issueThreadGrant({ threadId: child1.id, harness: child1.harness, depth: 1, permissionMode: child1.permissionMode })!;
      const grandchildRes = await callMcp(url, childGrant.token, 'delegate_task', { task: 'Should fail' });
      expect(grandchildRes.isError).toBe(true);
      expect(grandchildRes.text).toMatch(/unavailable|Unknown/i);
      await expect(coordinator.delegateTask({ task: 'Should fail' }, child1.id, 1, new AbortController().signal)).rejects.toThrow(/depth 1/);
      await childGrant.revoke();

      // 4. Child-to-parent approval bubbling resolved directly from parent thread
      const bubblePromise = callMcp(url, parentGrant.token, 'delegate_task', {
        task: 'NEED_APPROVAL run suite',
        title: 'Codex Tester',
        target: { harness: 'codex' },
        mode: 'wait',
      });
      await waitFor(() => engine.getThreadDetail(parent.id).pendingRequests.length === 1);
      const bubbled = engine.getThreadDetail(parent.id).pendingRequests[0]!;
      expect(bubbled.childTitle).toBe('Codex Tester');
      expect(engine.store.getThread(parent.id)!.needsYou).toBe(true);
      // statusBadge must NOT double-count parent + child needs_you
      expect(engine.store.statusBadge().needsYou).toBe(1);

      // Owner approves directly from the parent thread!
      await engine.respondToRequest(parent.id, bubbled.id, { kind: 'approval', decision: 'allow_once' });
      const bubbleRes = await bubblePromise;
      expect(bubbleRes.isError).toBe(false);
      expect(JSON.parse(bubbleRes.text).summary).toBe('Codex child got allow_once');
      expect(engine.store.getThread(parent.id)!.needsYou).toBe(false);

      // 5. Async cross-CLI delegation (claude -> agy) automatically wakes parent without polling
      const asyncRes = await callMcp(url, parentGrant.token, 'delegate_task', {
        task: 'Analyze architecture',
        title: 'Agy Async Reviewer',
        target: { harness: 'agy' },
        mode: 'async',
      });
      expect(asyncRes.isError).toBe(false);
      const asyncData = JSON.parse(asyncRes.text) as { taskId: string; status: string };
      expect(asyncData.status).toBe('working');

      await waitFor(() => parentWakePrompts.some(p => p.includes('Antigravity async analysis complete')));
      expect(parentWakePrompts.some(p => p.includes(asyncData.taskId))).toBe(true);

      // task_status confirms result_available
      const statusRes = await callMcp(url, parentGrant.token, 'task_status', { taskId: asyncData.taskId });
      expect(JSON.parse(statusRes.text).status).toBe('result_available');

      await parentGrant.revoke();
    } finally {
      await mcp.close();
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cascades parent Stop to cancel active delegated children without waking parent and enforces task ownership', async () => {
    const dir = tempDir('geode-deleg-stop-');
    let childAborted = false;
    const registry = new HarnessRegistry({
      claude: makeHarness('claude'),
      codex: makeHarness('codex', async (_input, emit, signal) => {
        await new Promise<void>(resolve => {
          signal.addEventListener('abort', () => { childAborted = true; resolve(); }, { once: true });
          setTimeout(resolve, 10_000);
        });
        emit({ type: 'turn_done', status: 'stopped' });
      }),
    });

    const storagePath = join(dir, 'storage');
    const engine = new CodeEngine({ storagePath, registry, idleReapMs: 0 });
    const mcp = new CodeMcpServer();
    const coordinator = new DelegationCoordinator(engine);
    coordinator.registerMcpTools(mcp);
    const url = (await mcp.start())!;

    try {
      const parent = await engine.createThread({ harness: 'claude', cwd: dir });
      const other = await engine.createThread({ harness: 'claude', cwd: dir });
      const parentGrant = mcp.issueThreadGrant({ threadId: parent.id, depth: 0, permissionMode: 'supervised' })!;
      const otherGrant = mcp.issueThreadGrant({ threadId: other.id, depth: 0, permissionMode: 'supervised' })!;

      const started = await callMcp(url, parentGrant.token, 'delegate_task', {
        task: 'Long running child',
        target: { harness: 'codex' },
        mode: 'async',
      });
      const { taskId, childThreadId } = JSON.parse(started.text) as { taskId: string; childThreadId: string };
      await waitFor(() => engine.isRunning(childThreadId));

      // Unrelated thread cannot read or cancel parent's delegation
      expect((await callMcp(url, otherGrant.token, 'task_status', { taskId })).isError).toBe(true);
      expect((await callMcp(url, otherGrant.token, 'task_cancel', { taskId })).isError).toBe(true);

      // Stopping parent cascades to child
      await engine.stopThread(parent.id);
      expect(childAborted).toBe(true);
      expect(engine.isRunning(childThreadId)).toBe(false);
      expect(engine.store.getDelegation(taskId)!.status).toBe('cancelled');
      // Parent received no wake turn
      expect(engine.getThreadDetail(parent.id).turns.length).toBe(0);

      await parentGrant.revoke();
      await otherGrant.revoke();
    } finally {
      await mcp.close();
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
