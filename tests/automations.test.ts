// Code Mode Automation Runner, discoverable automation host tools, and background Connector gating tests.
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AutomationRunnerProgress, ShardContext } from '@geode/shard-sdk/server';
import { CodeAutomationCoordinator } from '../server/automations';
import { CodeEngine } from '../server/engine';
import { registerGeodeHostMcpTools } from '../server/mcp/geode-tools';
import { CodeMcpServer } from '../server/mcp/server';
import { defaultSettings } from '../server/settings';
import { createFakeBinary } from './fakes/spawn-wrapper';

const FAKE_CODEX_SCRIPT = resolve(import.meta.dir, 'fakes', 'fake-codex.ts');

async function rpcMcp(url: string, token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return res.json() as Promise<{ result?: { tools?: Array<{ name: string }>; content?: { text?: string }[]; isError?: boolean }; error?: { message: string } }>;
}

async function callMcp(url: string, token: string, tool: string, args: Record<string, unknown> = {}) {
  const body = await rpcMcp(url, token, 'tools/call', { name: tool, arguments: args });
  if (body.error) throw new Error(body.error.message);
  const text = body.result?.content?.[0]?.text ?? '';
  let data: unknown = text;
  try { data = text ? JSON.parse(text) : null; } catch {}
  return { isError: body.result?.isError === true, text, data };
}

describe('Code Mode Automations (runner + discoverable host tools + background Connector policy)', () => {
  test('runs unbound/bound automations, gates automation_report to active runs, discovers/invokes automation_* via gateway, and enforces background Connector gating', async () => {
    const storagePath = mkdtempSync(join(tmpdir(), 'geode-code-auto-'));
    const fakeCodex = createFakeBinary('codex', FAKE_CODEX_SCRIPT);
    const serviceCalls: { service: string; operation: string; args: Record<string, unknown> }[] = [];
    let geodePermissionMode: 'manual' | 'yolo' | 'dangerous' = 'manual';

    const mockContext = {
      ui: { emit: async () => {} },
      services: {
        call: async (service: string, operation: string, args: Record<string, unknown> = {}) => {
          serviceCalls.push({ service, operation, args });
          if (service === 'automations') {
            if (operation === 'list') return { automations: [], runners: [{ id: 'code', label: 'Code' }] };
            if (operation === 'save') return { automation: { id: 'auto_1', revision: 1, ...args.config as object } };
            if (operation === 'get') return { automation: { id: args.id }, runs: [] };
            if (operation === 'history') return { runs: [] };
            if (operation === 'control') return { status: 'ok' };
          }
          if (service === 'servers' && operation === 'list') {
            return { servers: [{ name: 'prod', host: '10.0.0.1', port: 22, username: 'ops', askBeforeUse: true }] };
          }
          if (service === 'tools' && operation === 'availability') {
            return { permissionMode: geodePermissionMode, connectors: [], skillsCount: 0, loginsCount: 0, serversCount: 0 };
          }
          if (service === 'tools' && operation === 'describe') {
            if (args.name === 'login_exec') {
              const requested = (args.arguments as { servers?: string[] } | undefined)?.servers ?? [];
              const requiringApproval = requested.filter(s => s.toLowerCase() === 'prod');
              return {
                found: true,
                name: 'login_exec',
                origin: 'geode-host:logins',
                connectorId: 'geode-host:logins',
                connectorName: 'Saved Logins & SSH',
                readOnly: false,
                isExternalMcp: false,
                isCoreHost: true,
                isExternalConnector: false,
                ...(requiringApproval.length ? { sshServersRequiringApproval: requiringApproval } : {}),
                status: 'ready',
                permissionMode: geodePermissionMode,
              };
            }
            if (args.name === 'gmail_search') {
              return { found: true, name: 'gmail_search', origin: 'google-workspace', connectorId: 'google-workspace', connectorName: 'Google Workspace', readOnly: true, isExternalMcp: false, isCoreHost: false, isExternalConnector: true, status: 'ready', permissionMode: geodePermissionMode };
            }
            if (args.name === 'mcp_linear__create_issue_001122334455') {
              return { found: true, name: args.name, origin: 'mcp:linear', connectorId: 'mcp:linear', connectorName: 'Linear', readOnly: false, isExternalMcp: true, isCoreHost: false, isExternalConnector: true, status: 'ready', permissionMode: geodePermissionMode };
            }
            return { found: false, name: args.name, status: 'not_found', permissionMode: geodePermissionMode };
          }
          if (service === 'tools' && operation === 'call') {
            return { name: args.name, origin: 'connector', text: `ran:${args.name}` };
          }
          if (service === 'tools' && operation === 'discover') {
            return { tools: [], categories: {}, totalTools: 0 };
          }
          return {};
        },
        mcpRelay: async () => ({ grantId: 'g', servers: [], revoke: async () => {} }),
      },
    } as unknown as ShardContext;

    const engine = new CodeEngine({ storagePath, context: mockContext });
    const mcpServer = new CodeMcpServer();
    registerGeodeHostMcpTools({ engine, mcpServer, storagePath, context: mockContext });
    const coordinator = new CodeAutomationCoordinator(engine);
    coordinator.registerMcpTools(mcpServer, mockContext);
    await mcpServer.start();

    try {
      const settings = defaultSettings();
      settings.defaultHarness = 'codex';
      settings.harnesses.codex.binaryPath = fakeCodex.binaryPath;
      settings.harnesses.codex.enabled = true;
      settings.harnesses.claude.enabled = false;
      settings.harnesses.agy.enabled = false;
      await engine.putSettings(settings);

      // 1) Unbound automation run creates a hidden thread (not in sidebar), reports runnerRef, and can be revealed.
      const progressUpdates: AutomationRunnerProgress[] = [];
      const controller = new AbortController();
      const unboundResult = await coordinator.runAutomation(
        {
          runId: 'run_unbound_1',
          automationId: 'auto_unbound',
          automationName: 'Nightly Check',
          config: {
            name: 'Nightly Check',
            action: 'task',
            prompt: 'Say hello from unbound automation',
            trigger: { type: 'timer', delayMs: 1000 },
            runner: 'code',
            shardConfig: { code: { harness: 'codex', permissionMode: 'full-access' } },
          },
          trigger: { type: 'timer' },
        },
        controller.signal,
        async update => { progressUpdates.push(update); },
      );

      expect(unboundResult.error).toBeUndefined();
      const unboundThreadId = String(unboundResult.runnerRef?.threadId ?? '');
      expect(unboundThreadId).toBeTruthy();
      expect(unboundResult.runnerRef?.bound).toBe(false);
      expect(progressUpdates.some(u => u.runnerRef?.threadId === unboundThreadId)).toBe(true);

      // Hidden from default sidebar list until revealed
      expect(engine.listThreads().some(t => t.id === unboundThreadId)).toBe(false);
      expect(engine.store.getThread(unboundThreadId)?.automationHidden).toBe(true);

      // 1b) Background automation Connector & SSH gating (D6 / R10) on the hidden automation thread
      const bgGrant = mcpServer.issueThreadGrant({
        threadId: unboundThreadId,
        harness: 'codex',
        depth: 0,
        permissionMode: 'full-access',
        isAutomationRun: true,
      })!;
      const bgTools = (await rpcMcp(bgGrant.url, bgGrant.token, 'tools/list')).result?.tools?.map(t => t.name) ?? [];
      expect(bgTools).toContain('automation_report');

      // Trusted read-only Connector tool always runs in background
      const bgRead = await callMcp(bgGrant.url, bgGrant.token, 'geode_call_tool', { name: 'gmail_search', arguments: {} });
      expect(bgRead.isError).toBe(false);

      // Non-read-only MCP tool blocked when Geode is 'manual'
      geodePermissionMode = 'manual';
      const bgWriteBlocked = await callMcp(bgGrant.url, bgGrant.token, 'geode_call_tool', {
        name: 'mcp_linear__create_issue_001122334455',
        arguments: { title: 'Auto issue' },
      });
      expect(bgWriteBlocked.isError).toBe(true);
      expect(bgWriteBlocked.text).toContain('cannot run in background automation runs');

      // Non-read-only MCP tool auto-runs when Geode is 'yolo' AND automation thread is 'full-access'
      geodePermissionMode = 'yolo';
      const bgWriteAllowed = await callMcp(bgGrant.url, bgGrant.token, 'geode_call_tool', {
        name: 'mcp_linear__create_issue_001122334455',
        arguments: { title: 'Auto issue' },
      });
      expect(bgWriteAllowed.isError).toBe(false);

      // SSH server with askBeforeUse=true is ALWAYS rejected in background runs even under yolo + full-access
      const bgSshBlocked = await callMcp(bgGrant.url, bgGrant.token, 'geode_call_tool', {
        name: 'login_exec',
        arguments: { command: 'ssh ops@10.0.0.1 id', servers: ['prod'] },
      });
      expect(bgSshBlocked.isError).toBe(true);
      expect(bgSshBlocked.text).toContain('askBeforeUse');
      await bgGrant.revoke();

      const revealed = engine.revealThread(unboundThreadId);
      expect(revealed.automationHidden).toBeUndefined();
      expect(engine.listThreads().some(t => t.id === unboundThreadId)).toBe(true);

      // 2) Bound automation run posts directly into an existing thread.
      const existing = await engine.createThread({ title: 'Bound Thread', harness: 'codex', permissionMode: 'full-access' });
      const boundResult = await coordinator.runAutomation(
        {
          runId: 'run_bound_1',
          automationId: 'auto_bound',
          automationName: 'Wake Thread',
          config: {
            name: 'Wake Thread',
            action: 'task',
            prompt: 'Follow-up check',
            trigger: { type: 'hook' },
            runner: 'code',
            shardConfig: { code: { bindThreadId: existing.id } },
          },
          trigger: { type: 'hook', eventId: 'evt_1' },
        },
        new AbortController().signal,
        async () => {},
      );
      expect(boundResult.error).toBeUndefined();
      expect(boundResult.runnerRef?.threadId).toBe(existing.id);
      expect(boundResult.runnerRef?.bound).toBe(true);
      expect(engine.store.listTurns(existing.id)).toHaveLength(1);

      // 3) Interactive thread hides automation_report & automation_* from eager tools/list,
      //    and discovers + invokes automation_save/list/control via geode_discover_tools / geode_call_tool.
      const endpoint = mcpServer.issueThreadGrant({ threadId: existing.id, harness: 'codex', depth: 0, permissionMode: existing.permissionMode })!;
      const eagerTools = (await rpcMcp(endpoint.url, endpoint.token, 'tools/list')).result?.tools?.map(t => t.name) ?? [];
      expect(eagerTools).not.toContain('automation_report');
      expect(eagerTools).not.toContain('automation_save');
      expect(eagerTools).not.toContain('automation_list');

      const discovered = await callMcp(endpoint.url, endpoint.token, 'geode_discover_tools', { action: 'search', query: 'schedule timer automation' });
      expect(discovered.isError).toBe(false);
      const discoveredNames = ((discovered.data as { tools: Array<{ name: string }> }).tools ?? []).map(t => t.name);
      expect(discoveredNames).toContain('automation_save');
      expect(discoveredNames).toContain('automation_list');

      const saved = await callMcp(endpoint.url, endpoint.token, 'geode_call_tool', {
        name: 'automation_save',
        arguments: {
          bindToCurrentThread: true,
          config: {
            name: 'CLI Timer',
            action: 'task',
            prompt: 'Check CI status',
            trigger: { type: 'timer', delayMs: 60_000 },
          },
        },
      });
      expect(saved.isError).toBe(false);
      const saveCall = serviceCalls.find(c => c.service === 'automations' && c.operation === 'save')!;
      expect((saveCall.args.config as Record<string, unknown>).runner).toBe('code');
      const codeShardCfg = ((saveCall.args.config as Record<string, unknown>).shardConfig as Record<string, unknown>).code as Record<string, unknown>;
      expect(codeShardCfg.harness).toBe('codex');
      expect(codeShardCfg.bindThreadId).toBe(existing.id);

      const listed = await callMcp(endpoint.url, endpoint.token, 'geode_call_tool', { name: 'automation_list', arguments: {} });
      expect(listed.isError).toBe(false);
      expect(serviceCalls.some(c => c.service === 'automations' && c.operation === 'list')).toBe(true);

      const controlled = await callMcp(endpoint.url, endpoint.token, 'geode_call_tool', { name: 'automation_control', arguments: { id: 'auto_1', operation: 'pause' } });
      expect(controlled.isError).toBe(false);
      expect(serviceCalls.some(c => c.service === 'automations' && c.operation === 'control')).toBe(true);

      // 4) Non-read-only local host tool (automation_save) requires adaptive approval on auto-accept-edits threads (D8)
      const guardedThread = await engine.createThread({ title: 'Guarded Thread', harness: 'claude', permissionMode: 'auto-accept-edits' });
      const guardedGrant = mcpServer.issueThreadGrant({ threadId: guardedThread.id, harness: 'claude', depth: 0, permissionMode: 'auto-accept-edits' })!;
      const pendingSave = callMcp(guardedGrant.url, guardedGrant.token, 'geode_call_tool', {
        name: 'automation_save',
        arguments: {
          config: { name: 'Guarded Timer', action: 'task', prompt: 'Check', trigger: { type: 'timer', delayMs: 60_000 } },
        },
      });
      let approvalReqId = '';
      for (let i = 0; i < 40; i += 1) {
        const reqs = engine.store.listPendingRequests(guardedThread.id);
        if (reqs.length > 0) {
          approvalReqId = reqs[0]!.id;
          break;
        }
        await Bun.sleep(25);
      }
      expect(approvalReqId).toBeTruthy();
      await engine.respondToRequest(guardedThread.id, approvalReqId, { kind: 'approval', decision: 'deny', feedback: 'Not right now' });
      const deniedSave = await pendingSave;
      expect(deniedSave.isError).toBe(true);
      expect(deniedSave.text).toContain('Not right now');
      await guardedGrant.revoke();
    } finally {
      await engine.shutdown();
      await mcpServer.close();
      fakeCodex.cleanup();
      rmSync(storagePath, { recursive: true, force: true });
    }
  }, 60_000);
});
