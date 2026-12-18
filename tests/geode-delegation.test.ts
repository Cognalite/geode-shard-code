import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  HostAvailabilitySnapshot,
  HostChatDelegateApproval,
  HostChatDelegateFile,
  HostChatDelegateStatusResult,
  HostChatDelegateStep,
  RouteInput,
  ShardContext,
} from '@geode/shard-sdk/server';
import { DelegationCoordinator } from '../server/delegation';
import { CodeEngine } from '../server/engine';
import { GeodeDelegationCoordinator } from '../server/geode-delegation';
import { buildGeodeCodeInstructions } from '../server/mcp/connectors';
import { CodeMcpServer } from '../server/mcp/server';
import { createRoutes } from '../server/routes';
import { applyDetail, applyEnvelope, initialState } from '../ui/state';
import { formatMcpLabel } from '../ui/format';
import { HarnessRegistry } from '../server/harness/registry';
import type { HarnessAdapter } from '../server/harness/types';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeStubRegistry(): HarnessRegistry {
  const reg = new HarnessRegistry();
  const makeAdapter = (id: 'claude' | 'codex' | 'agy'): HarnessAdapter => ({
    id,
    name: id,
    detect: async () => ({
      id,
      name: id,
      installed: true,
      authenticated: true,
      usable: true,
      models: ['default'],
      efforts: ['medium'],
      supportedPermissionModes: ['supervised', 'auto-accept-edits', 'auto', 'full-access'],
      supportsSteer: false,
      rateLimits: [],
      checkedAt: Date.now(),
    }),
    openSession: async () => ({
      sendTurn: async (_prompt, emit) => {
        emit({ type: 'text', text: 'woken' });
        return { nativeSessionId: null, status: 'completed', usage: null };
      },
      cancelTurn: async () => {},
      close: async () => {},
    }),
  });
  reg.register(makeAdapter('claude'));
  reg.register(makeAdapter('codex'));
  reg.register(makeAdapter('agy'));
  return reg;
}

async function rpcCall(url: string, token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  const dataLine = text.split(/\r?\n/).find(l => l.startsWith('data:'));
  const parsed = JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as { result?: unknown; error?: { message: string } };
  if (parsed.error) throw new Error(parsed.error.message);
  return parsed.result;
}

describe('Geode Chat Mode delegation (delegate_to_geode)', () => {
  test('wait mode streams steps, bubbles approvals, stages images/files, enforces chatId ownership, and cleans up on thread delete', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'code-geode-del-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2S0AAAAASUVORK5CYII=', 'base64');
    const serviceCalls: Array<{ service: string; operation: string; args: Record<string, unknown> }> = [];
    const approvalsReceived: Array<{ chatId: string; approvalId: string; decision: string; feedback?: string }> = [];
    const deletedChats: string[] = [];

    let chatCounter = 0;
    const chatStates = new Map<string, {
      title: string;
      status: HostChatDelegateStatusResult['status'];
      steps: HostChatDelegateStep[];
      pendingApprovals: HostChatDelegateApproval[];
      summary?: string;
      files?: HostChatDelegateFile[];
      images?: Array<{ mime: string; data: string }>;
    }>();

    const mockContext: Pick<ShardContext, 'services' | 'check'> = {
      check: false,
      services: {
        async call<T = unknown>(service: string, operation: string, args: Record<string, unknown> = {}): Promise<T> {
          serviceCalls.push({ service, operation, args });
          if (service !== 'chat-delegate') throw new Error(`Unexpected service: ${service}`);
          if (operation === 'start') {
            const chatId = typeof args.chatId === 'string' && args.chatId ? args.chatId : `gchat_${++chatCounter}`;
            const isFollowUp = Boolean(args.chatId);
            if (!isFollowUp) {
              chatStates.set(chatId, {
                title: String(args.title || 'Geode task'),
                status: 'needs_approval',
                steps: [{ id: 's1', kind: 'tool', name: 'browser_open', summary: 'browser_open: http://localhost:3000', status: 'running', at: Date.now() }],
                pendingApprovals: [{
                  id: 'appr_1',
                  toolName: 'browser_submit',
                  title: 'Submit staging login form',
                  description: 'Browser wants to submit form on localhost:3000',
                  grantable: true,
                }],
              });
            } else {
              chatStates.set(chatId, {
                title: String(args.title || 'Follow-up'),
                status: 'completed',
                steps: [{ id: 's2', kind: 'tool', name: 'browser_reload', summary: 'browser_reload', status: 'done', at: Date.now() }],
                pendingApprovals: [],
                summary: 'Re-verified checkout: all green.',
              });
            }
            return {
              chatId,
              runId: `run_${chatId}`,
              title: String(args.title || 'Geode task'),
              provider: 'gemini',
              model: 'gemini-3-flash',
              status: 'working',
            } as T;
          }
          if (operation === 'status') {
            const st = chatStates.get(String(args.chatId));
            if (!st) throw new Error('Chat not found');
            return {
              chatId: String(args.chatId),
              title: st.title,
              provider: 'gemini',
              model: 'gemini-3-flash',
              status: st.status,
              steps: st.steps,
              pendingApprovals: st.pendingApprovals,
              ...(st.summary ? { summary: st.summary } : {}),
              ...(st.files ? { files: st.files } : {}),
              ...(st.images ? { images: st.images } : {}),
            } as T;
          }
          if (operation === 'approve') {
            approvalsReceived.push({
              chatId: String(args.chatId),
              approvalId: String(args.approvalId),
              decision: String(args.decision),
              ...(typeof args.feedback === 'string' ? { feedback: args.feedback } : {}),
            });
            const st = chatStates.get(String(args.chatId))!;
            st.pendingApprovals = [];
            st.status = 'completed';
            st.steps = [{ id: 's1', kind: 'tool', name: 'browser_open', summary: 'browser_open: http://localhost:3000', status: 'done', at: Date.now() }];
            st.summary = 'Checkout verified; captured screenshot.';
            st.files = [{ id: 'att_img1', name: 'checkout.png', mime: 'image/png', size: pngBytes.length, image: true, dataBase64: pngBytes.toString('base64') }];
            st.images = [{ mime: 'image/png', data: pngBytes.toString('base64') }];
            return { ok: true } as T;
          }
          if (operation === 'cancel') {
            const st = chatStates.get(String(args.chatId));
            if (st) st.status = 'cancelled';
            return { chatId: String(args.chatId), status: 'cancelled' } as T;
          }
          if (operation === 'delete') {
            const ids = Array.isArray(args.chatIds) ? args.chatIds as string[] : [];
            deletedChats.push(...ids);
            return { deleted: ids } as T;
          }
          throw new Error(`Unknown op: ${operation}`);
        },
        mcpRelay: async () => { throw new Error('unused'); },
      },
    };

    const engine = new CodeEngine({ storagePath: dir, registry: makeStubRegistry() });
    const mcpServer = new CodeMcpServer();
    const geodeDel = new GeodeDelegationCoordinator({ engine, storagePath: dir, context: mockContext, pollIntervalMs: 25 });
    geodeDel.registerMcpTools(mcpServer);
    const cliDel = new DelegationCoordinator(engine, geodeDel);
    cliDel.registerMcpTools(mcpServer);
    await mcpServer.start();
    cleanups.push(async () => { await engine.shutdown(); await mcpServer.close(); });

    const routes = createRoutes(engine, [cliDel.createRoutes(), geodeDel.createRoutes()]);
    const thread = await engine.createThread({ title: 'Root Code', harness: 'claude', cwd: dir });
    const otherThread = await engine.createThread({ title: 'Other Code', harness: 'claude', cwd: dir });
    const rootGrant = mcpServer.issueThreadGrant({ threadId: thread.id, harness: 'claude', depth: 0, permissionMode: 'auto' })!;
    const childGrant = mcpServer.issueThreadGrant({ threadId: 'child-1', harness: 'claude', depth: 1, permissionMode: 'auto' })!;
    cleanups.push(rootGrant.revoke, childGrant.revoke);

    // 1. Visibility: root sees delegate_to_geode; child does not
    const rootTools = await rpcCall(rootGrant.url, rootGrant.token, 'tools/list') as { tools: Array<{ name: string }> };
    expect(rootTools.tools.map(t => t.name)).toContain('delegate_to_geode');
    const childTools = await rpcCall(childGrant.url, childGrant.token, 'tools/list') as { tools: Array<{ name: string }> };
    expect(childTools.tools.map(t => t.name)).not.toContain('delegate_to_geode');

    // 2. Prompt orientation advertises delegate_to_geode on root only
    const avail: HostAvailabilitySnapshot = {
      permissionMode: 'yolo',
      connectors: [],
      skillsCount: 0,
      loginsCount: 0,
      serversCount: 0,
      chatDelegate: { available: true, provider: 'gemini', model: 'gemini-3-flash', capabilities: ['Web Search', 'Image Generation'] },
    };
    expect(buildGeodeCodeInstructions({ harness: 'claude', isChildThread: false, hasGeodeMcp: true, hasSshAgent: false, connectorsEnabled: true, availability: avail })).toContain('delegate_to_geode');
    expect(buildGeodeCodeInstructions({ harness: 'claude', isChildThread: true, hasGeodeMcp: true, hasSshAgent: false, connectorsEnabled: true, availability: avail })).not.toContain('delegate_to_geode');

    // 3. Call delegate_to_geode (wait mode) -> bubbles approval -> owner approves -> returns summary + image block + staged file
    const waitCallPromise = rpcCall(rootGrant.url, rootGrant.token, 'tools/call', {
      name: 'delegate_to_geode',
      arguments: { task: 'Verify checkout on localhost:3000', title: 'Verify checkout' },
    }) as Promise<{ content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> }>;

    // Wait for bubbled approval card in engine
    let pendingReqId = '';
    const deadline = Date.now() + 4_000;
    while (!pendingReqId && Date.now() < deadline) {
      const reqs = engine.getThreadDetail(thread.id).pendingRequests.filter(r => r.status === 'pending');
      if (reqs.length > 0) pendingReqId = reqs[0]!.id;
      else await Bun.sleep(20);
    }
    expect(pendingReqId).toBeTruthy();
    const pendingReq = engine.getThreadDetail(thread.id).pendingRequests.find(r => r.id === pendingReqId)!;
    expect((pendingReq.payload as { geodeTitle?: string }).geodeTitle).toBe('Verify checkout');

    await engine.respondToRequest(thread.id, pendingReqId, { kind: 'approval', decision: 'allow_session' });
    const mcpRes = await waitCallPromise;
    expect(approvalsReceived).toEqual([{ chatId: 'gchat_1', approvalId: 'appr_1', decision: 'chat' }]);

    const textBlock = mcpRes.content.find(c => c.type === 'text')!;
    const imageBlock = mcpRes.content.find(c => c.type === 'image')!;
    expect(imageBlock?.mimeType).toBe('image/png');
    expect(imageBlock?.data).toBe(pngBytes.toString('base64'));
    const parsed = JSON.parse(textBlock.text!) as { taskId: string; chatId: string; status: string; summary: string; files: Array<{ name: string; path: string }> };
    expect(parsed.status).toBe('result_available');
    expect(parsed.chatId).toBe('gchat_1');
    expect(parsed.summary).toContain('Checkout verified');
    expect(existsSync(parsed.files[0]!.path)).toBe(true);

    // Public detail hides stagedPath but exposes previewUrl, and route serves the PNG bytes
    const detail = engine.getThreadDetail(thread.id);
    expect(detail.geodeDelegations).toHaveLength(1);
    const uiFile = detail.geodeDelegations![0]!.files[0]!;
    expect(uiFile.stagedPath).toBeUndefined();
    expect(uiFile.previewUrl).toContain('/geode-delegations/');
    const routePath = uiFile.previewUrl!.replace(/^\/api\/modules\/code/, '');
    const fileRes = await routes({ method: 'GET', path: routePath, headers: [] } as RouteInput, AbortSignal.timeout(5000), {} as ShardContext);
    expect(fileRes.status).toBe(200);
    expect(fileRes.headers.get('content-type')).toBe('image/png');

    // 4. Multi-turn chatId continuation works for owning thread, rejected for another thread
    const contRes = await rpcCall(rootGrant.url, rootGrant.token, 'tools/call', {
      name: 'delegate_to_geode',
      arguments: { chatId: 'gchat_1', task: 'Reload and verify again' },
    }) as { content: Array<{ type: string; text?: string }> };
    const contParsed = JSON.parse(contRes.content[0]!.text!) as { chatId: string; summary: string };
    expect(contParsed.chatId).toBe('gchat_1');
    expect(contParsed.summary).toContain('Re-verified checkout');

    const otherGrant = mcpServer.issueThreadGrant({ threadId: otherThread.id, harness: 'claude', depth: 0, permissionMode: 'auto' })!;
    cleanups.push(otherGrant.revoke);
    const stolenRes = await rpcCall(otherGrant.url, otherGrant.token, 'tools/call', {
      name: 'delegate_to_geode',
      arguments: { chatId: 'gchat_1', task: 'Hijack attempt' },
    }) as { isError?: boolean; content: Array<{ text?: string }> };
    expect(stolenRes.isError).toBe(true);
    expect(stolenRes.content[0]!.text).toContain('does not belong');

    // 5. Deleting parent Code thread deletes owned hidden Geode chats & staged temp files
    const stagedPath = parsed.files[0]!.path;
    await engine.deleteThread(thread.id);
    expect(deletedChats).toEqual(['gchat_1']);
    expect(existsSync(stagedPath)).toBe(false);
  });

  test('async mode integrates with task_status and task_cancel, and UI store/format handle geode_delegation cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'code-geode-async-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    let cancelledChat = '';
    const mockContext: Pick<ShardContext, 'services' | 'check'> = {
      check: false,
      services: {
        async call<T = unknown>(_service: string, operation: string, args: Record<string, unknown> = {}): Promise<T> {
          if (operation === 'start') {
            return { chatId: 'gchat_async', runId: 'r1', title: 'Async browser task', provider: 'openai', model: 'gpt-5', status: 'working' } as T;
          }
          if (operation === 'status') {
            return {
              chatId: 'gchat_async',
              title: 'Async browser task',
              provider: 'openai',
              model: 'gpt-5',
              status: cancelledChat ? 'cancelled' : 'working',
              phase: 'running tools',
              steps: [{ id: 'st1', kind: 'tool', name: 'web_search', summary: 'web_search: docs', status: 'running', at: Date.now() }],
              pendingApprovals: [],
            } as T;
          }
          if (operation === 'cancel') {
            cancelledChat = String(args.chatId);
            return { chatId: cancelledChat, status: 'cancelled' } as T;
          }
          return { deleted: [] } as T;
        },
        mcpRelay: async () => { throw new Error('unused'); },
      },
    };

    const engine = new CodeEngine({ storagePath: dir, registry: makeStubRegistry() });
    const mcpServer = new CodeMcpServer();
    const geodeDel = new GeodeDelegationCoordinator({ engine, storagePath: dir, context: mockContext, pollIntervalMs: 25 });
    geodeDel.registerMcpTools(mcpServer);
    const cliDel = new DelegationCoordinator(engine, geodeDel);
    cliDel.registerMcpTools(mcpServer);
    await mcpServer.start();
    cleanups.push(async () => { await engine.shutdown(); await mcpServer.close(); });

    const thread = await engine.createThread({ title: 'Async Root', harness: 'claude', cwd: dir });
    const grant = mcpServer.issueThreadGrant({ threadId: thread.id, harness: 'claude', depth: 0, permissionMode: 'auto' })!;
    cleanups.push(grant.revoke);

    const startRes = await rpcCall(grant.url, grant.token, 'tools/call', {
      name: 'delegate_to_geode',
      arguments: { task: 'Long research task', title: 'Async browser task', mode: 'async' },
    }) as { content: Array<{ text?: string }> };
    const started = JSON.parse(startRes.content[0]!.text!) as { taskId: string; chatId: string; status: string };
    expect(started.status).toBe('working');
    expect(started.chatId).toBe('gchat_async');

    await Bun.sleep(60);
    const statusRes = await rpcCall(grant.url, grant.token, 'tools/call', {
      name: 'task_status',
      arguments: { taskId: started.taskId },
    }) as { content: Array<{ text?: string }> };
    const st = JSON.parse(statusRes.content[0]!.text!) as { kind: string; status: string; steps: Array<{ name: string }> };
    expect(st.kind).toBe('geode_chat');
    expect(st.status).toBe('working');
    expect(st.steps[0]?.name).toBe('web_search');

    const cancelRes = await rpcCall(grant.url, grant.token, 'tools/call', {
      name: 'task_cancel',
      arguments: { taskId: started.taskId },
    }) as { content: Array<{ text?: string }> };
    const cancelled = JSON.parse(cancelRes.content[0]!.text!) as { status: string };
    expect(cancelled.status).toBe('cancelled');
    expect(cancelledChat).toBe('gchat_async');

    // UI state reducer & MCP label formatter
    let state = applyDetail(initialState(), engine.getThreadDetail(thread.id));
    const updatedRec = { ...engine.getThreadDetail(thread.id).geodeDelegations![0]!, status: 'result_available' as const, summary: 'All done.' };
    state = applyEnvelope(state, { type: 'geode_delegation.upsert', threadId: thread.id, data: updatedRec, at: Date.now() }).state;
    expect(state.details[thread.id]!.geodeDelegations?.[0]?.summary).toBe('All done.');
    expect(formatMcpLabel('mcp__geode-code__delegate_to_geode', { title: 'Check login' })).toBe('Geode · Check login');
    expect(formatMcpLabel('mcp__geode-code__geode_call_tool', { name: 'image_generate' })).toBe('Geode · image_generate');
  });
});
