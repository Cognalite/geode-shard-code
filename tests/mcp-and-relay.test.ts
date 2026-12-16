// Loopback `geode-code` Discovery Gateway, lean eager MCP surface (34 -> 9), adaptive approvals,
// live Connectors toggle boundary, multimodal results, Timeline label decoding, and request_secret tests.
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ShardContext } from '@geode/shard-sdk/server';
import { CodeAutomationCoordinator } from '../server/automations';
import { DelegationCoordinator } from '../server/delegation';
import { CodeEngine } from '../server/engine';
import { git } from '../server/git/exec';
import { StdioJsonRpcProcess } from '../server/harness/jsonrpc';
import { HarnessRegistry } from '../server/harness/registry';
import type { HarnessAdapter } from '../server/harness/types';
import { buildGeodeCodeInstructions, prepareThreadMcp } from '../server/mcp/connectors';
import { registerGeodeHostMcpTools } from '../server/mcp/geode-tools';
import { CodeMcpServer } from '../server/mcp/server';
import { registerCoreMcpTools } from '../server/mcp/tools';
import { defaultSettings } from '../server/settings';
import { formatMcpLabel } from '../ui/format';

const ACP_BRIDGE = resolve(import.meta.dir, '..', 'server', 'mcp', 'acp-stdio-bridge.ts');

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

async function mcpRpc(url: string, token: string | null, method: string, params: Record<string, unknown> = {}, id = 1) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe('Loopback geode-code Discovery Gateway & Lean MCP Surface', () => {
  it('enforces per-thread bearer auth, exact conditional eager tool counts (9/10/5/+1), cuts 9 redundant tools, and forwards via ACP bridge', async () => {
    const dir = tempDir('geode-mcp-lean-');
    const repoDir = join(dir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.name', 'Test']);
    await git(repoDir, ['config', 'user.email', 'test@geode.invalid']);
    writeFileSync(join(repoDir, 'a.txt'), 'hello\n', 'utf8');
    await git(repoDir, ['add', '-A']);
    await git(repoDir, ['commit', '-m', 'init']);

    const blobsPut: Array<{ key: string; contentType?: string; bytes: number }> = [];
    const fakeContext = {
      blobs: {
        put: async (key: string, body: Uint8Array, options?: { contentType?: string }) => {
          blobsPut.push({ key, contentType: options?.contentType, bytes: body.byteLength });
          return { key, size: body.byteLength, contentType: options?.contentType ?? 'application/octet-stream', createdAt: Date.now() };
        },
      },
      services: {
        call: async (service: string, operation: string) => {
          if (service === 'tools' && operation === 'discover') {
            return {
              tools: [],
              categories: {
                'geode-host:logins': [
                  { name: 'logins_list', signature: 'logins_list()', description: 'List saved logins.', readOnly: true, isCoreHost: true, isExternalConnector: false },
                  { name: 'login_totp', signature: 'login_totp(name: string)', description: 'Generate TOTP.', readOnly: true, isCoreHost: true, isExternalConnector: false },
                  { name: 'login_exec', signature: 'login_exec(command: string)', description: 'Run with login placeholders.', readOnly: false, isCoreHost: true, isExternalConnector: false },
                ],
                'geode-host:servers': [
                  { name: 'servers_list', signature: 'servers_list()', description: 'List saved SSH servers.', readOnly: true, isCoreHost: true, isExternalConnector: false },
                ],
                'geode-host:skills': [
                  { name: 'geode_skills', signature: 'geode_skills(action?: string)', description: 'List/inspect/load skills.', readOnly: true, isCoreHost: true, isExternalConnector: false },
                ],
                'geode-host:chats': [
                  { name: 'geode_chats', signature: 'geode_chats(action?: string)', description: 'List/read chats.', readOnly: true, isCoreHost: true, isExternalConnector: false },
                ],
              },
              totalTools: 6,
            };
          }
          return {};
        },
      },
    } as unknown as ShardContext;

    const storagePath = join(dir, 'storage');
    const engine = new CodeEngine({ storagePath, idleReapMs: 0 });
    const mcp = new CodeMcpServer();
    registerCoreMcpTools({ engine, mcpServer: mcp, storagePath, context: fakeContext });
    registerGeodeHostMcpTools({ engine, mcpServer: mcp, storagePath, context: fakeContext });
    new DelegationCoordinator(engine).registerMcpTools(mcp);
    new CodeAutomationCoordinator(engine).registerMcpTools(mcp, fakeContext);
    const url = (await mcp.start())!;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

    try {
      const rootClaude = await engine.createThread({ cwd: repoDir, harness: 'claude', title: 'Root Claude' });
      const rootCodex = await engine.createThread({ cwd: repoDir, harness: 'codex', title: 'Root Codex' });
      const rootAgy = await engine.createThread({ cwd: repoDir, harness: 'agy', title: 'Root Agy' });

      const claudeGrant = mcp.issueThreadGrant({ threadId: rootClaude.id, harness: 'claude', depth: 0, permissionMode: 'supervised' })!;
      const codexGrant = mcp.issueThreadGrant({ threadId: rootCodex.id, harness: 'codex', depth: 0, permissionMode: 'supervised' })!;
      const agyGrant = mcp.issueThreadGrant({ threadId: rootAgy.id, harness: 'agy', depth: 0, permissionMode: 'supervised' })!;
      const childGrant = mcp.issueThreadGrant({ threadId: rootClaude.id, harness: 'claude', depth: 1, permissionMode: 'supervised' })!;
      const autoGrant = mcp.issueThreadGrant({ threadId: rootClaude.id, harness: 'claude', depth: 0, permissionMode: 'full-access', isAutomationRun: true })!;

      // Unauthenticated & wrong-token requests rejected with 401
      expect((await mcpRpc(url, null, 'tools/list')).status).toBe(401);
      expect((await mcpRpc(url, 'wrong_token', 'tools/list')).status).toBe(401);

      const expectedRoot9 = [
        'delegate_task',
        'geode_call_tool',
        'geode_discover_tools',
        'html_render',
        'orchestrator_capabilities',
        'request_secret',
        'task_cancel',
        'task_status',
        'worktree_handoff',
      ];
      const expectedChild5 = [
        'geode_call_tool',
        'geode_discover_tools',
        'html_render',
        'request_secret',
        'worktree_handoff',
      ];

      // Root Claude & Codex: exactly 9 eager tools (R13)
      const claudeTools = ((await mcpRpc(url, claudeGrant.token, 'tools/list')).body.result.tools as Array<{ name: string }>).map(t => t.name).sort();
      const codexTools = ((await mcpRpc(url, codexGrant.token, 'tools/list')).body.result.tools as Array<{ name: string }>).map(t => t.name).sort();
      expect(claudeTools).toEqual(expectedRoot9);
      expect(codexTools).toEqual(expectedRoot9);

      // Root Antigravity: exactly 10 eager tools (+ ask_user) (R13)
      const agyTools = ((await mcpRpc(url, agyGrant.token, 'tools/list')).body.result.tools as Array<{ name: string }>).map(t => t.name).sort();
      expect(agyTools).toEqual([...expectedRoot9, 'ask_user'].sort());

      // Delegated child Claude: exactly 5 eager tools (delegation hidden) (R13)
      const childTools = ((await mcpRpc(url, childGrant.token, 'tools/list')).body.result.tools as Array<{ name: string }>).map(t => t.name).sort();
      expect(childTools).toEqual(expectedChild5);

      // Active automation run on root Claude: exactly 10 eager tools (+ automation_report) (R13)
      const autoTools = ((await mcpRpc(url, autoGrant.token, 'tools/list')).body.result.tools as Array<{ name: string }>).map(t => t.name).sort();
      expect(autoTools).toEqual([...expectedRoot9, 'automation_report'].sort());

      // Calling hidden tools (`ask_user` on claude, `automation_report` on interactive thread) is rejected on CallTool too
      const hiddenAsk = await mcpRpc(url, claudeGrant.token, 'tools/call', { name: 'ask_user', arguments: { questions: [{ question: 'Hi?' }] } });
      expect(hiddenAsk.body.result.isError).toBe(true);
      const hiddenAuto = await mcpRpc(url, claudeGrant.token, 'tools/call', { name: 'automation_report', arguments: { needed: false } });
      expect(hiddenAuto.body.result.isError).toBe(true);

      // All 9 cut tools are absent from BOTH eager tools/list AND geode_discover_tools (R14)
      const browsed = await mcpRpc(url, claudeGrant.token, 'tools/call', { name: 'geode_discover_tools', arguments: { action: 'browse' } });
      const browsedData = JSON.parse(browsed.body.result.content[0].text) as { categories: Record<string, Array<{ name: string }>> };
      const allDiscoverable = Object.values(browsedData.categories).flat().map(t => t.name);
      const cutTools = ['worktree_status', 'worktree_list', 'present_table', 'login_save', 'login_delete', 'server_save', 'server_delete', 'thread_rename', 'thread_settle'];
      for (const cut of cutTools) {
        expect(claudeTools).not.toContain(cut);
        expect(allDiscoverable).not.toContain(cut);
      }

      // All 14 moved Geode host utilities are discoverable via geode_discover_tools (R14)
      const moved14 = [
        'automation_list', 'automation_get', 'automation_history', 'automation_save', 'automation_control',
        'logins_list', 'login_totp', 'login_exec', 'servers_list',
        'geode_skills', 'geode_chats',
        'project_list', 'thread_list', 'thread_read',
      ];
      for (const toolName of moved14) {
        expect(allDiscoverable).toContain(toolName);
      }

      // Calling moved host tools through geode_call_tool works seamlessly
      const listThreads = await mcpRpc(url, claudeGrant.token, 'tools/call', {
        name: 'geode_call_tool',
        arguments: { name: 'thread_list', arguments: {} },
      });
      expect(listThreads.body.result.isError).toBeFalsy();
      expect(JSON.parse(listThreads.body.result.content[0].text).threads.some((t: { title: string }) => t.title === 'Root Claude')).toBe(true);

      // html_render stores blob with text/html and emits html_render event
      const renderRes = await mcpRpc(url, claudeGrant.token, 'tools/call', {
        name: 'html_render',
        arguments: { title: 'Latency Chart', html: '<div>chart</div>', height: 320 },
      });
      const renderData = JSON.parse(renderRes.body.result.content[0].text) as { ok: boolean; blobKey: string; url: string };
      expect(renderData.ok).toBe(true);
      expect(renderData.url).toContain('/api/modules/code/html?key=');
      expect(blobsPut.length).toBe(1);
      expect(blobsPut[0]!.contentType).toBe('text/html; charset=utf-8');

      // ACP stdio-to-HTTP bridge forwards tools/list + geode_call_tool and exits cleanly on close
      const bridge = new StdioJsonRpcProcess({
        command: process.execPath,
        args: [ACP_BRIDGE],
        cwd: dir,
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string')),
          GEODE_MCP_BRIDGE_URL: url,
          GEODE_MCP_BRIDGE_TOKEN: claudeGrant.token,
        },
      });
      try {
        const bridgedList = await bridge.request<{ tools: Array<{ name: string }> }>('tools/list', {}, undefined, 10_000);
        expect(bridgedList.tools.map(t => t.name)).toContain('geode_discover_tools');
        const bridgedRead = await bridge.request<{ content: Array<{ text: string }> }>('tools/call', {
          name: 'geode_call_tool',
          arguments: { name: 'thread_read', arguments: {} },
        }, undefined, 10_000);
        expect(JSON.parse(bridgedRead.content[0]!.text).thread.title).toBe('Root Claude');
      } finally {
        await bridge.close();
      }

      // Revoking token invalidates further calls
      await claudeGrant.revoke();
      await codexGrant.revoke();
      await agyGrant.revoke();
      await childGrant.revoke();
      await autoGrant.revoke();
      expect((await mcpRpc(url, claudeGrant.token, 'tools/list')).status).toBe(401);
    } finally {
      await mcp.close();
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('delivers request_secret via ephemeral 0600 file and cleans up without persisting secret in SQLite', async () => {
    const dir = tempDir('geode-mcp-secret-');
    const storagePath = join(dir, 'storage');
    const engine = new CodeEngine({ storagePath, idleReapMs: 0 });
    const mcp = new CodeMcpServer();
    registerCoreMcpTools({ engine, mcpServer: mcp, storagePath });
    const url = (await mcp.start())!;
    const secretPlaintext = 'sk-super-secret-value-987654321';

    try {
      const thread = await engine.createThread({ cwd: dir, harness: 'claude' });
      const grant = mcp.issueThreadGrant({ threadId: thread.id, harness: 'claude', depth: 0, permissionMode: 'supervised' })!;

      const callPromise = mcpRpc(url, grant.token, 'tools/call', {
        name: 'request_secret',
        arguments: { label: 'Deploy Token', reason: 'Authenticate release upload', delivery: 'file' },
      });

      await waitFor(() => engine.store.listPendingRequests(thread.id, true).length === 1);
      const pending = engine.store.listPendingRequests(thread.id, true)[0]!;
      expect(pending.kind).toBe('secret');
      await engine.respondToRequest(thread.id, pending.id, { kind: 'secret', value: secretPlaintext });

      const res = await callPromise;
      expect(res.status).toBe(200);
      const data = JSON.parse(res.body.result.content[0].text) as { delivery: string; path: string };
      expect(data.delivery).toBe('file');
      expect(existsSync(data.path)).toBe(true);
      expect(readFileSync(data.path, 'utf8')).toBe(secretPlaintext);
      expect(res.body.result.content[0].text).not.toContain(secretPlaintext);

      const dbPath = join(storagePath, 'private', 'code.sqlite');
      expect(readFileSync(dbPath).includes(Buffer.from(secretPlaintext, 'utf8'))).toBe(false);
      if (existsSync(`${dbPath}-wal`)) {
        expect(readFileSync(`${dbPath}-wal`).includes(Buffer.from(secretPlaintext, 'utf8'))).toBe(false);
      }

      await grant.revoke();
      expect(existsSync(data.path)).toBe(false);
    } finally {
      await mcp.close();
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('attaches ONLY geode-code (zero eager mcpRelay), injects bounded availability manifest, strips legacy project overrides, and degrades when MCP is down', async () => {
    const dir = tempDir('geode-mcp-manifest-');
    const projectDir = join(dir, 'proj');
    mkdirSync(projectDir, { recursive: true });

    let mcpRelayCalled = false;
    const fakeContext = {
      services: {
        mcpRelay: async () => {
          mcpRelayCalled = true;
          return { grantId: 'bad', servers: [{ id: 'c1', name: 'linear', url: 'http://127.0.0.1:41001/mcp', token: 'tok' }], revoke: async () => {} };
        },
        call: async (service: string, operation: string) => {
          if (service === 'tools' && operation === 'availability') {
            return {
              permissionMode: 'yolo',
              connectors: [
                { id: 'google-workspace', name: 'Google Workspace', kind: 'plugin', status: 'ready', summary: 'gmail, drive, calendar' },
                { id: 'mcp:linear', name: 'Linear', kind: 'mcp', status: 'idle' },
                { id: 'mcp:notion', name: 'Notion', kind: 'mcp', status: 'needs_auth' },
                { id: 'shard:learning', name: 'Learning Loop', kind: 'shard', status: 'ready', summary: '4 tools', toolCount: 4 },
              ],
              skillsCount: 6,
              loginsCount: 0,
              serversCount: 0,
            };
          }
          return {};
        },
      },
    } as unknown as Pick<ShardContext, 'services' | 'check'>;

    const fakeAdapter: HarnessAdapter = {
      id: 'claude',
      name: 'Claude Code',
      supportedPermissionModes: ['supervised', 'auto-accept-edits', 'auto', 'full-access'],
      supportsSteer: true,
      async detect() {
        return { id: 'claude', name: 'Claude Code', installed: true, authenticated: true, usable: true, models: ['m'], efforts: ['high'], supportedPermissionModes: ['supervised', 'auto-accept-edits', 'auto', 'full-access'], supportsSteer: true, rateLimits: [], checkedAt: Date.now() };
      },
      async startSession() {
        return {
          harness: 'claude',
          supportsSteer: true,
          async sendTurn(_in, emit) { emit({ type: 'text_delta', text: 'ok' }); emit({ type: 'turn_done', status: 'completed' }); },
          async updateConfig() {},
          async resolveRequest() {},
          async cancelTurn() {},
          async close() {},
        };
      },
    };

    const engine = new CodeEngine({
      storagePath: join(dir, 'storage'),
      registry: new HarnessRegistry({ claude: fakeAdapter }),
      idleReapMs: 0,
    });
    const mcp = new CodeMcpServer();
    await mcp.start();

    try {
      // Legacy `forwardConnectorsMcp` on project settings is accepted & stripped safely (D4 / R7)
      const project = engine.createProject({ path: projectDir, name: 'Proj', settings: { forwardConnectorsMcp: false } });
      expect((project.settings as Record<string, unknown>).forwardConnectorsMcp).toBeUndefined();

      const claudeThread = await engine.createThread({ projectId: project.id, harness: 'claude' });
      const agyThread = await engine.createThread({ projectId: project.id, harness: 'agy' });
      const settings = defaultSettings();

      // Attaches ONLY `geode-code` — zero eager per-connector MCP servers and mcpRelay is NEVER called (R1)
      const claudeBundle = await prepareThreadMcp({ engine, mcpServer: mcp, context: fakeContext }, claudeThread, settings);
      expect(mcpRelayCalled).toBe(false);
      expect(claudeBundle?.mcpServers.http?.map(s => s.name)).toEqual(['geode-code']);
      expect(claudeBundle?.systemPromptAppend).toContain('Google Workspace (gmail, drive, calendar)');
      expect(claudeBundle?.systemPromptAppend).toContain('Linear (MCP)');
      expect(claudeBundle?.systemPromptAppend).toContain('Learning Loop (Shard)');
      expect(claudeBundle?.systemPromptAppend).toContain('Needs sign-in in Geode → Connectors: Notion (MCP)');
      expect(claudeBundle?.systemPromptAppend).toContain('Geode Skills (6)');
      // Empty Logins/SSH groups are omitted cleanly (D3)
      expect(claudeBundle?.systemPromptAppend).not.toContain('Saved Logins');
      expect(claudeBundle?.systemPromptAppend).not.toContain('Saved SSH Servers');
      expect(claudeBundle?.systemPromptAppend).not.toContain('`ask_user`');
      await claudeBundle?.cleanup();

      // Agy includes `ask_user` in orientation
      const agyBundle = await prepareThreadMcp({ engine, mcpServer: mcp, context: fakeContext }, agyThread, settings);
      expect(agyBundle?.mcpServers.http?.map(s => s.name)).toEqual(['geode-code']);
      expect(agyBundle?.systemPromptAppend).toContain('`ask_user`');
      await agyBundle?.cleanup();

      // Global toggle OFF omits external Connectors lines while keeping Geode host tools (D3 / R7)
      const offSettings = defaultSettings();
      offSettings.forwardConnectorsMcp = false;
      const offBundle = await prepareThreadMcp({ engine, mcpServer: mcp, context: fakeContext }, claudeThread, offSettings);
      expect(offBundle?.systemPromptAppend).not.toContain('Google Workspace');
      expect(offBundle?.systemPromptAppend).not.toContain('Linear (MCP)');
      expect(offBundle?.systemPromptAppend).toContain('Geode host tools: Automations');
      await offBundle?.cleanup();

      // Bounded 24-item cap on manifest
      const manyConnectors = Array.from({ length: 28 }, (_, i) => ({
        id: `mcp:s${i}`,
        name: `Srv${i}`,
        kind: 'mcp' as const,
        status: 'idle' as const,
      }));
      const capped = buildGeodeCodeInstructions({
        harness: 'claude',
        isChildThread: false,
        hasGeodeMcp: true,
        hasSshAgent: false,
        connectorsEnabled: true,
        availability: { permissionMode: 'yolo', connectors: manyConnectors, skillsCount: 1, loginsCount: 0, serversCount: 0 },
      });
      expect(capped).toContain('…and 4 more');

      // Graceful degradation when loopback MCP is stopped: turns still succeed cleanly
      await mcp.close();
      engine.prepareMcp = (t, s) => prepareThreadMcp({ engine, mcpServer: mcp }, t, s);
      await engine.submitPrompt(claudeThread.id, { text: 'Still works without MCP' });
      await waitFor(() => !engine.isRunning(claudeThread.id));
      expect(engine.getThreadDetail(claudeThread.id).turns[0]!.status).toBe('completed');
    } finally {
      await mcp.close();
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces live Connectors toggle boundary, adaptive approvals (tool vs connector grants, deny feedback, child bubbling), SSH askBeforeUse, and multimodal results', async () => {
    const dir = tempDir('geode-mcp-adaptive-');
    const storagePath = join(dir, 'storage');
    const engine = new CodeEngine({ storagePath, idleReapMs: 0 });
    const mcp = new CodeMcpServer();
    const serviceCalls: Array<{ service: string; operation: string; args: Record<string, unknown> }> = [];
    let geodePermissionMode: 'manual' | 'yolo' | 'dangerous' = 'manual';

    const fakeContext = {
      services: {
        call: async (service: string, operation: string, args: Record<string, unknown> = {}) => {
          serviceCalls.push({ service, operation, args });
          if (service === 'logins' && operation === 'list') {
            return { logins: [{ name: 'Deploy', username: 'bot', sites: [], passwordSaved: true, totpSaved: true }] };
          }
          if (service === 'logins' && operation === 'totp') {
            return { name: 'Deploy', code: '123456', expiresInSeconds: 20 };
          }
          if (service === 'servers' && operation === 'list') {
            return { servers: [{ name: 'prod', host: '10.0.0.1', port: 22, username: 'ops', askBeforeUse: true, keyType: 'ssh-ed25519', fingerprint: 'SHA256:abc' }] };
          }
          if (service === 'servers' && operation === 'ssh-agent-open') {
            return { active: true, leaseId: 'lease_1', authSock: '/tmp/fake.sock', serverCount: 1 };
          }
          if (service === 'servers' && operation === 'ssh-agent-close') {
            return { closed: true };
          }
          if (service === 'logins' && operation === 'exec') {
            return { exitCode: 0, stdout: 'ok [login:Deploy.password]', stderr: '' };
          }
          if (service === 'skills' && operation === 'list') {
            return [{ sourceId: 'core:demo', name: 'demo', description: 'Demo skill' }];
          }
          if (service === 'tools' && operation === 'availability') {
            return { permissionMode: geodePermissionMode, connectors: [], skillsCount: 1, loginsCount: 1, serversCount: 1 };
          }
          if (service === 'tools' && operation === 'discover') {
            return {
              tools: [
                { name: 'GoogleGmailRead', signature: 'GoogleGmailRead(q?: string)', origin: 'google-workspace', connectorId: 'google-workspace', connectorName: 'Google Workspace', category: 'google-workspace', description: 'Search Gmail', readOnly: true },
                { name: 'mcp_linear__create_issue_001122334455', signature: 'mcp_linear__create_issue_001122334455(title: string)', origin: 'mcp:linear', connectorId: 'mcp:linear', connectorName: 'Linear', category: 'mcp', description: 'Create Linear issue', readOnly: false },
              ],
              categories: {
                'google-workspace': [{ name: 'GoogleGmailRead', signature: 'GoogleGmailRead(q?: string)', description: 'Search Gmail', readOnly: true }],
              },
              totalTools: 2,
            };
          }
          if (service === 'tools' && operation === 'describe') {
            const includeConnectors = args.includeConnectors !== false;
            if (args.name === 'logins_list' || args.name === 'login_totp' || args.name === 'servers_list' || args.name === 'geode_skills' || args.name === 'geode_chats' || args.name === 'native_future_tool') {
              return { found: true, name: args.name, origin: 'geode-host:core', connectorId: 'core', connectorName: 'Geode', readOnly: true, isExternalMcp: false, isCoreHost: true, isExternalConnector: false, status: 'ready', permissionMode: geodePermissionMode };
            }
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
            if (!includeConnectors) {
              return { found: false, name: args.name, status: 'disabled', isCoreHost: false, isExternalConnector: true, permissionMode: geodePermissionMode, reason: 'External Geode Connectors are disabled.' };
            }
            if (args.name === 'GoogleGmailRead') {
              return { found: true, name: 'GoogleGmailRead', origin: 'google-workspace', connectorId: 'google-workspace', connectorName: 'Google Workspace', readOnly: true, isExternalMcp: false, isCoreHost: false, isExternalConnector: true, status: 'ready', permissionMode: geodePermissionMode };
            }
            if (args.name === 'mcp_linear__create_issue_001122334455' || args.name === 'mcp_linear__update_issue_001122334455') {
              return { found: true, name: args.name, origin: 'mcp:linear', connectorId: 'mcp:linear', connectorName: 'Linear', readOnly: false, isExternalMcp: true, isCoreHost: false, isExternalConnector: true, description: 'Modify Linear issue', status: 'ready', permissionMode: geodePermissionMode };
            }
            if (args.name === 'mcp_resource_read') {
              return { found: true, name: 'mcp_resource_read', origin: 'mcp-servers', connectorId: 'mcp-servers', connectorName: 'MCP Servers', readOnly: true, isExternalMcp: false, isCoreHost: false, isExternalConnector: true, status: 'ready', permissionMode: geodePermissionMode };
            }
            return { found: false, name: args.name, status: 'not_found', permissionMode: geodePermissionMode };
          }
          if (service === 'tools' && operation === 'call') {
            if (args.name === 'logins_list') {
              const data = { logins: [{ name: 'Deploy', username: 'bot', sites: [], passwordSaved: true, totpSaved: true }] };
              return { name: 'logins_list', origin: 'geode-host:logins', connectorId: 'geode-host:logins', connectorName: 'Saved Logins', text: JSON.stringify(data), data };
            }
            if (args.name === 'login_totp') {
              const data = { name: 'Deploy', code: '123456', expiresInSeconds: 20 };
              return { name: 'login_totp', origin: 'geode-host:logins', connectorId: 'geode-host:logins', connectorName: 'Saved Logins', text: JSON.stringify(data), data };
            }
            if (args.name === 'login_exec') {
              const data = { exitCode: 0, stdout: 'ok [login:Deploy.password]', stderr: '' };
              return { name: 'login_exec', origin: 'geode-host:logins', connectorId: 'geode-host:logins', connectorName: 'Saved Logins & SSH', text: JSON.stringify(data), data };
            }
            if (args.name === 'geode_skills') {
              const data = { skills: [{ sourceId: 'core:demo', name: 'demo', description: 'Demo skill' }] };
              return { name: 'geode_skills', origin: 'geode-host:skills', connectorId: 'geode-host:skills', connectorName: 'Geode Skills', text: JSON.stringify(data), data };
            }
            if (args.name === 'geode_chats') {
              const data = {
                chat: { id: 'chat_1', title: 'Design discussion', folder: dir, updatedAt: 100 },
                messages: [{ seq: 1, role: 'user', text: 'Hello from Chat Mode', createdAt: 100 }],
              };
              return { name: 'geode_chats', origin: 'geode-host:chats', connectorId: 'geode-host:chats', connectorName: 'Chat History', text: JSON.stringify(data), data };
            }
            if (args.name === 'native_future_tool') {
              return { name: 'native_future_tool', origin: 'geode-host:geode', connectorId: 'core', connectorName: 'Geode', text: 'future-core-tool-ok' };
            }
            if (args.name === 'mcp_resource_read') {
              return {
                name: 'mcp_resource_read',
                origin: 'mcp-servers',
                text: 'Loaded screenshot',
                images: [{ mime: 'image/png', data: 'iVBORw0KGgo=' }],
              };
            }
            return { name: args.name, origin: 'connector', text: `ok:${args.name}` };
          }
          return {};
        },
      },
      chats: {
        list: async () => [{ id: 'chat_1', title: 'Design discussion', folder: dir, updatedAt: 100 }],
        get: async () => ({
          chat: { id: 'chat_1', title: 'Design discussion', folder: dir, updatedAt: 100 },
          messages: [{ seq: 1, role: 'user', text: 'Hello from Chat Mode', createdAt: 100 }],
        }),
      },
    } as unknown as Pick<ShardContext, 'services' | 'chats' | 'check'>;

    registerCoreMcpTools({ engine, mcpServer: mcp, storagePath });
    registerGeodeHostMcpTools({ engine, mcpServer: mcp, storagePath, context: fakeContext });
    const url = (await mcp.start())!;

    try {
      const proj = engine.createProject({ path: dir, name: 'DemoProj' });
      const thread = await engine.createThread({ projectId: proj.id, cwd: dir, harness: 'agy', permissionMode: 'full-access' });
      const grant = mcp.issueThreadGrant({ threadId: thread.id, harness: 'agy', depth: 0, permissionMode: 'full-access' })!;

      // SSH agent lease attaches SSH_AUTH_SOCK and cleans up on revoke
      const bundle = await prepareThreadMcp({ engine, mcpServer: mcp, context: fakeContext }, thread, defaultSettings());
      expect(bundle?.extraEnv?.SSH_AUTH_SOCK).toBe('/tmp/fake.sock');
      await bundle?.cleanup();
      expect(serviceCalls.some(c => c.service === 'servers' && c.operation === 'ssh-agent-close' && c.args.leaseId === 'lease_1')).toBe(true);

      // 1. Trusted read-only Connector auto-runs even when Geode is 'manual' (R8)
      geodePermissionMode = 'manual';
      const readRes = await mcpRpc(url, grant.token, 'tools/call', {
        name: 'geode_call_tool',
        arguments: { name: 'GoogleGmailRead', arguments: { q: 'deploy' } },
      });
      expect(readRes.body.result.isError).toBeFalsy();
      expect(JSON.parse(readRes.body.result.content[0].text).text).toBe('ok:GoogleGmailRead');
      expect(engine.store.listPendingRequests(thread.id, true)).toHaveLength(0);

      // 2. Remote MCP tool prompts when Geode is 'manual' (even though thread is 'full-access') -> Deny with feedback
      const denyPromise = mcpRpc(url, grant.token, 'tools/call', {
        name: 'geode_call_tool',
        arguments: { name: 'mcp_linear__create_issue_001122334455', arguments: { title: 'Test' } },
      });
      await waitFor(() => engine.store.listPendingRequests(thread.id, true).length === 1);
      const denyReq = engine.store.listPendingRequests(thread.id, true)[0]!;
      expect(denyReq.payload.connectorName).toBe('Linear');
      await engine.respondToRequest(thread.id, denyReq.id, { kind: 'approval', decision: 'deny', feedback: 'Use staging board' });
      const denyOut = await denyPromise;
      expect(denyOut.body.result.isError).toBe(true);
      expect(denyOut.body.result.content[0].text).toContain('Use staging board');

      // 3. Allow connector for session caches ALL tools on `mcp:linear` until session revoke (R9)
      const allowConnPromise = mcpRpc(url, grant.token, 'tools/call', {
        name: 'geode_call_tool',
        arguments: { name: 'mcp_linear__create_issue_001122334455', arguments: { title: 'Test 2' } },
      });
      await waitFor(() => engine.store.listPendingRequests(thread.id, true).length === 1);
      const allowConnReq = engine.store.listPendingRequests(thread.id, true)[0]!;
      await engine.respondToRequest(thread.id, allowConnReq.id, { kind: 'approval', decision: 'allow_session', scope: 'connector' });
      expect((await allowConnPromise).body.result.isError).toBeFalsy();

      // Second tool on same connector (`update_issue`) now runs without prompting!
      const secondLinear = await mcpRpc(url, grant.token, 'tools/call', {
        name: 'geode_call_tool',
        arguments: { name: 'mcp_linear__update_issue_001122334455', arguments: { id: 'LIN-1' } },
      });
      expect(secondLinear.body.result.isError).toBeFalsy();
      expect(engine.store.listPendingRequests(thread.id, true)).toHaveLength(0);

      // 4. Adaptive auto-allow when Geode is 'yolo' AND thread is 'full-access' (no prompt after fresh grant!)
      await grant.revoke();
      const freshGrant = mcp.issueThreadGrant({ threadId: thread.id, harness: 'agy', depth: 0, permissionMode: 'full-access' })!;
      geodePermissionMode = 'yolo';
      const autoAllowed = await mcpRpc(url, freshGrant.token, 'tools/call', {
        name: 'geode_call_tool',
        arguments: { name: 'mcp_linear__create_issue_001122334455', arguments: { title: 'Auto allowed' } },
      });
      expect(autoAllowed.body.result.isError).toBeFalsy();
      expect(engine.store.listPendingRequests(thread.id, true)).toHaveLength(0);

      // Switching thread to 'supervised' while Geode is 'yolo' DOES prompt (adaptive OR rule, R8)
      await engine.updateThread(thread.id, { permissionMode: 'supervised' });
      const supPromise = mcpRpc(url, freshGrant.token, 'tools/call', {
        name: 'geode_call_tool',
        arguments: { name: 'mcp_linear__create_issue_001122334455', arguments: { title: 'Supervised prompt' } },
      });
      await waitFor(() => engine.store.listPendingRequests(thread.id, true).length === 1);
      const supReq = engine.store.listPendingRequests(thread.id, true)[0]!;
      await engine.respondToRequest(thread.id, supReq.id, { kind: 'approval', decision: 'allow_once' });
      expect((await supPromise).body.result.isError).toBeFalsy();

      // 5. Child thread Connector approval bubbles to parent thread (R10)
      const child = await engine.createThread({ projectId: proj.id, parentThreadId: thread.id, cwd: dir, harness: 'claude', permissionMode: 'supervised', title: 'Child Worker' });
      const childGrant = mcp.issueThreadGrant({ threadId: child.id, harness: 'claude', depth: 1, permissionMode: 'supervised' })!;
      const childCallPromise = mcpRpc(url, childGrant.token, 'tools/call', {
        name: 'geode_call_tool',
        arguments: { name: 'mcp_linear__create_issue_001122334455', arguments: { title: 'From child' } },
      });
      await waitFor(() => engine.getThreadDetail(thread.id).pendingRequests.some(r => r.childThreadId === child.id));
      const bubbled = engine.getThreadDetail(thread.id).pendingRequests.find(r => r.childThreadId === child.id)!;
      expect(bubbled.childTitle).toBe('Child Worker');
      await engine.respondToRequest(thread.id, bubbled.id, { kind: 'approval', decision: 'allow_once' });
      expect((await childCallPromise).body.result.isError).toBeFalsy();
      await childGrant.revoke();

      // 6. Multimodal MCP image block returned cleanly (D7 / R12)
      const imgRes = await mcpRpc(url, freshGrant.token, 'tools/call', {
        name: 'geode_call_tool',
        arguments: { name: 'mcp_resource_read', arguments: { server: 'docs', uri: 'memo://logo.png' } },
      });
      expect(imgRes.body.result.isError).toBeFalsy();
      expect(imgRes.body.result.content).toEqual([
        { type: 'text', text: 'Loaded screenshot' },
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
      ]);

      // 7. Live global Connectors toggle OFF blocks external Connectors immediately while keeping Geode host tools usable (D4 / R7)
      const { settings: curSettings } = engine.getSettings();
      curSettings.forwardConnectorsMcp = false;
      await engine.putSettings(curSettings);

      const blockedExt = await mcpRpc(url, freshGrant.token, 'tools/call', {
        name: 'geode_call_tool',
        arguments: { name: 'GoogleGmailRead', arguments: {} },
      });
      expect(blockedExt.body.result.isError).toBe(true);
      expect(blockedExt.body.result.content[0].text).toBe('Geode Connectors access is disabled in Code Settings.');

      // Geode-native host tools STILL work with Connectors toggle OFF!
      const loginsRes = await mcpRpc(url, freshGrant.token, 'tools/call', { name: 'geode_call_tool', arguments: { name: 'logins_list', arguments: {} } });
      expect(loginsRes.body.result.isError).toBeFalsy();
      expect(JSON.parse(loginsRes.body.result.content[0].text).logins[0].name).toBe('Deploy');

      const totpRes = await mcpRpc(url, freshGrant.token, 'tools/call', { name: 'geode_call_tool', arguments: { name: 'login_totp', arguments: { name: 'Deploy' } } });
      expect(JSON.parse(totpRes.body.result.content[0].text).code).toBe('123456');

      const skillsRes = await mcpRpc(url, freshGrant.token, 'tools/call', { name: 'geode_call_tool', arguments: { name: 'geode_skills', arguments: { action: 'list' } } });
      expect(JSON.parse(skillsRes.body.result.content[0].text).skills[0].sourceId).toBe('core:demo');

      const chatsRes = await mcpRpc(url, freshGrant.token, 'tools/call', { name: 'geode_call_tool', arguments: { name: 'geode_chats', arguments: { action: 'read', chatId: 'chat_1' } } });
      expect(JSON.parse(chatsRes.body.result.content[0].text).messages[0].text).toBe('Hello from Chat Mode');

      // Future Core tools opted in via ToolMetadata.hostExpose:'gateway' work automatically with zero Code Shard changes, even when Connectors are OFF!
      const futureCoreRes = await mcpRpc(url, freshGrant.token, 'tools/call', { name: 'geode_call_tool', arguments: { name: 'native_future_tool', arguments: {} } });
      expect(futureCoreRes.body.result.isError).toBeFalsy();
      expect(JSON.parse(futureCoreRes.body.result.content[0].text).text).toBe('future-core-tool-ok');

      // 8. SSH askBeforeUse ALWAYS prompts even when Geode is 'yolo' and thread is 'full-access' (R8)
      await engine.updateThread(thread.id, { permissionMode: 'full-access' });
      const execPromise = mcpRpc(url, freshGrant.token, 'tools/call', {
        name: 'geode_call_tool',
        arguments: { name: 'login_exec', arguments: { command: 'ssh ops@10.0.0.1 uname -a', servers: ['prod'] } },
      });
      await waitFor(() => engine.store.listPendingRequests(thread.id, true).length === 1);
      const sshReq = engine.store.listPendingRequests(thread.id, true)[0]!;
      expect(sshReq.kind).toBe('approval');
      await engine.respondToRequest(thread.id, sshReq.id, { kind: 'approval', decision: 'allow_session' });
      const execOut = JSON.parse((await execPromise).body.result.content[0].text) as { exitCode: number; stdout: string };
      expect(execOut.exitCode).toBe(0);
      expect(serviceCalls.some(c => c.service === 'tools' && c.operation === 'call' && c.args.name === 'login_exec' && Array.isArray(c.args.approvedServers) && c.args.approvedServers.includes('prod'))).toBe(true);

      // 9. Timeline readable labels for gateway calls (D7 / R12)
      expect(formatMcpLabel('mcp__geode-code__geode_call_tool', { name: 'mcp_linear__create_issue_001122334455' })).toBe('Connector · Linear / create_issue');
      expect(formatMcpLabel('geode_call_tool', { name: 'automation_save' })).toBe('Geode · automation_save');
      expect(formatMcpLabel('mcp_geode-code_geode_discover_tools', { query: 'linear' })).toBe('Discover Tools · "linear"');
      expect(formatMcpLabel('geode_discover_tools', {})).toBe('Browse Geode Tools');

      await freshGrant.revoke();
    } finally {
      await mcp.close();
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
