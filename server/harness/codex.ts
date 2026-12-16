// Direct Codex adapter using OpenAI's official `codex app-server` bidirectional JSON-RPC protocol.
// Native permission modes (R4, zero Plan mode; Codex does not expose 'auto'):
//   'supervised'        -> approvalPolicy: 'on-request', sandbox: 'workspace-write'
//   'auto-accept-edits' -> approvalPolicy: 'on-failure', sandbox: 'workspace-write'
//   'full-access'       -> approvalPolicy: 'never',      sandbox: 'danger-full-access'
import { randomUUID } from 'node:crypto';
import {
  EFFORTS,
  HARNESS_NAMES,
  SUPPORTED_PERMISSION_MODES,
  type AttachmentRef,
  type CodeModel,
  type HarnessDetection,
  type HarnessSettings,
  type PermissionMode,
  type RateLimitWindow,
  type TurnUsage,
} from '../../shared/types';
import { normalizeQuestions } from '../mcp/tools';
import { scrubEnv } from './env';
import { StdioJsonRpcProcess } from './jsonrpc';
import { capture, detectCliHarness, drainPending, isObject, num, resolveBinary, str } from './run';
import type { HarnessAdapter, NormalizedAdapterEvent, PendingRequestResponse, StartSessionOptions, TurnInput, WarmSessionHandle } from './types';

export function mapCodexPermission(mode: PermissionMode): { approvalPolicy: string; sandbox: string } {
  return mode === 'full-access'
    ? { approvalPolicy: 'never', sandbox: 'danger-full-access' }
    : mode === 'auto-accept-edits'
      ? { approvalPolicy: 'on-failure', sandbox: 'workspace-write' }
      : { approvalPolicy: 'on-request', sandbox: 'workspace-write' };
}

export function parseCodexAuth(output: string, code: number | null): { authenticated: boolean; summary?: string } {
  if (/logged in using chatgpt/i.test(output)) return { authenticated: true, summary: 'ChatGPT' };
  if (/api key/i.test(output)) return { authenticated: true, summary: 'API key' };
  if (/not logged in/i.test(output) || code === 1) return { authenticated: false };
  return { authenticated: false };
}

export function parseCodexRateLimits(result: unknown): RateLimitWindow[] {
  if (!isObject(result) || !isObject(result.rateLimits)) return [];
  const limits = result.rateLimits;
  const out: RateLimitWindow[] = [];
  for (const key of ['primary', 'secondary'] as const) {
    const entry = limits[key];
    if (!isObject(entry)) continue;
    out.push({
      window: key,
      label: typeof entry.windowDurationMins === 'number' ? `${Math.round(entry.windowDurationMins / 60)}h` : key,
      ...(typeof entry.usedPercent === 'number' ? { usedPercent: entry.usedPercent } : {}),
      ...(typeof entry.resetsAt === 'number' ? { resetAt: entry.resetsAt * 1000 } : {}),
      updatedAt: Date.now(),
    });
  }
  return out;
}

export function parseCodexModels(result: unknown): CodeModel[] {
  if (!isObject(result) || !Array.isArray(result.data)) return [];
  const seen = new Set<string>();
  const catalog: CodeModel[] = [];
  for (const item of result.data) {
    if (!isObject(item) || item.hidden === true) continue;
    const id = str(item.id) ?? str(item.model);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const efforts: string[] = [];
    if (Array.isArray(item.supportedReasoningEfforts)) {
      for (const eff of item.supportedReasoningEfforts) {
        const val = typeof eff === 'string' ? eff : isObject(eff) ? str(eff.reasoningEffort) : undefined;
        if (val && !efforts.includes(val)) efforts.push(val);
      }
    }
    const description = str(item.description), defaultEffort = str(item.defaultReasoningEffort);
    catalog.push({
      id,
      name: str(item.displayName) ?? id,
      ...(description ? { description } : {}),
      efforts,
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(item.isDefault === true ? { isDefault: true } : {}),
    });
  }
  return catalog;
}

export async function readCodexAppServerInfo(
  binaryPath: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ rateLimits: RateLimitWindow[]; models: CodeModel[] }> {
  const proc = new StdioJsonRpcProcess({ command: binaryPath, args: ['app-server'], cwd: process.cwd(), env });
  try {
    await proc.request('initialize', { clientInfo: { name: 'geode-code-mode', version: '2.0.0' } }, signal, 10_000);
    await proc.notify('initialized');
    const [limitsRes, modelsRes] = await Promise.all([
      proc.request('account/rateLimits/read', {}, signal, 10_000).catch(() => null),
      proc.request('model/list', {}, signal, 10_000).catch(() => null),
    ]);
    return { rateLimits: parseCodexRateLimits(limitsRes), models: parseCodexModels(modelsRes) };
  } finally {
    await proc.close();
  }
}

export function detectCodex(settings: HarnessSettings, signal?: AbortSignal): Promise<HarnessDetection> {
  return detectCliHarness('codex', true, settings, signal, async ({ binaryPath, env }) => {
    const status = await capture(binaryPath, ['login', 'status'], { env, timeoutMs: 20_000, signal });
    const auth = parseCodexAuth(`${status.stdout}\n${status.stderr}`, status.code);
    const info = auth.authenticated
      ? await readCodexAppServerInfo(binaryPath, env, signal).catch(() => ({ rateLimits: [], models: [] }))
      : { rateLimits: [], models: [] };
    const discoveredEfforts = [...new Set(info.models.flatMap(m => m.efforts))];
    return {
      authenticated: auth.authenticated,
      usable: auth.authenticated,
      models: info.models.map(m => m.id),
      ...(info.models.length ? { modelCatalog: info.models } : {}),
      efforts: discoveredEfforts.length ? discoveredEfforts : [...EFFORTS.codex],
      ...(auth.summary ? { authSummary: auth.summary } : {}),
      rateLimits: info.rateLimits,
      ...(auth.authenticated ? {} : { reason: 'Codex is not signed in. Run `codex login`.' }),
    };
  });
}

function buildCodexInput(text: string, attachments: readonly AttachmentRef[]): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = text ? [{ type: 'text', text }] : [];
  for (const att of attachments) {
    if (!att.localPath) continue;
    items.push(att.image ? { type: 'localImage', path: att.localPath } : { type: 'text', text: `[Attached file: ${att.name} at ${att.localPath}]` });
  }
  return items;
}

export const codexAdapter: HarnessAdapter = {
  id: 'codex',
  name: HARNESS_NAMES.codex,
  supportedPermissionModes: SUPPORTED_PERMISSION_MODES.codex,
  supportsSteer: true,
  detect: detectCodex,

  async startSession(options: StartSessionOptions): Promise<WarmSessionHandle> {
    const env = scrubEnv('codex', process.env, { ...(options.extraEnv ?? {}), ...options.settings.env });
    const binaryPath = resolveBinary('codex', options.settings.binaryPath, env);

    let currentModel = options.model, currentEffort = options.effort, currentPermission = options.permissionMode;
    let codexThreadId = options.resumeSessionId || '';
    let activeTurnId: string | undefined;
    let activeEmit: ((event: NormalizedAdapterEvent) => void) | undefined;
    let activeDone: { resolve: () => void; reject: (error: Error) => void } | undefined;
    const pendingRequests = new Map<string, (response: PendingRequestResponse) => void>();

    // Additive HTTP MCP server config passed via -c flags without mutating ~/.codex.
    const args = ['app-server', ...options.settings.args];
    for (const http of options.mcpServers?.http ?? []) {
      const safeName = http.name.replace(/[^A-Za-z0-9_-]/g, '_');
      args.push('-c', `mcp_servers.${safeName}.url='${http.url}'`);
      if (http.token) {
        const envKey = `GEODE_MCP_TOKEN_${safeName.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase()}`;
        env[envKey] = http.token;
        args.push('-c', `mcp_servers.${safeName}.bearer_token_env_var='${envKey}'`);
      }
      if (currentPermission === 'full-access' || http.name === 'geode-code') {
        args.push('-c', `mcp_servers.${safeName}.default_tools_approval_mode='approve'`);
      }
    }

    const proc = new StdioJsonRpcProcess({
      command: binaryPath,
      args,
      cwd: options.cwd,
      env,
      onRequest: async (method, params) => {
        const p = isObject(params) ? params : {};
        const requestId = `cdxreq_${randomUUID()}`;

        if (method === 'item/tool/requestUserInput' || method === 'requestUserInput') {
          return new Promise<Record<string, unknown>>(resolve => {
            pendingRequests.set(requestId, resp => resolve({ answers: resp.kind === 'question' ? resp.answers : {} }));
            activeEmit?.({ type: 'question_request', requestId, questions: normalizeQuestions(p.questions, 16) });
          });
        }
        if (method.endsWith('/requestApproval')) {
          if (currentPermission === 'full-access') return { decision: 'acceptForSession' };
          const toolName = method.includes('command') ? 'Command' : method.includes('fileChange') ? 'File edit' : 'MCP tool';
          return new Promise<Record<string, unknown>>(resolve => {
            pendingRequests.set(requestId, resp => {
              if (resp.kind !== 'approval') { resolve({ decision: 'decline' }); return; }
              const decision = resp.decision === 'allow_once' ? 'accept' : resp.decision === 'allow_session' ? 'acceptForSession' : 'decline';
              resolve({ decision, ...(resp.feedback ? { feedback: resp.feedback } : {}) });
            });
            activeEmit?.({
              type: 'approval_request',
              requestId, toolName,
              title: str(p.reason) ?? `Approve ${toolName}`,
              command: str(p.command) ?? (Array.isArray(p.parsedCmd) ? p.parsedCmd.join(' ') : undefined),
              filePath: str(p.path ?? p.cwd),
              input: p,
            });
          });
        }
        return {};
      },
      onNotification: (method, params) => {
        const p = isObject(params) ? params : {};
        if (method === 'item/agentMessage/delta' && str(p.delta)) {
          activeEmit?.({ type: 'text_delta', text: str(p.delta)! });
        } else if ((method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') && str(p.delta)) {
          activeEmit?.({ type: 'reasoning', text: str(p.delta)! });
        } else if (method === 'item/started' && isObject(p.item)) {
          const item = p.item, callId = str(item.id) ?? randomUUID(), itemType = str(item.type) ?? 'tool';
          if (itemType === 'commandExecution' || itemType === 'command_execution') {
            activeEmit?.({ type: 'tool_call', callId, name: 'Bash', input: { command: str(item.command) ?? '' } });
          } else if (itemType === 'mcpToolCall' || itemType === 'mcp_tool_call') {
            activeEmit?.({ type: 'tool_call', callId, name: `${str(item.server) ?? 'mcp'}:${str(item.tool) ?? ''}`, input: item.arguments });
          } else if (itemType === 'fileChange' || itemType === 'file_change') {
            activeEmit?.({ type: 'tool_call', callId, name: 'Edit', input: item.changes });
          }
        } else if (method === 'item/completed' && isObject(p.item)) {
          const item = p.item, callId = str(item.id) ?? '', itemType = str(item.type) ?? '';
          if (itemType === 'commandExecution' || itemType === 'command_execution') {
            activeEmit?.({
              type: 'tool_result', callId, name: 'Bash',
              output: str(item.aggregatedOutput ?? item.output ?? ''),
              error: item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0),
            });
          } else if (itemType === 'mcpToolCall' || itemType === 'mcp_tool_call') {
            activeEmit?.({
              type: 'tool_result', callId, name: `${str(item.server) ?? 'mcp'}:${str(item.tool) ?? ''}`,
              output: typeof item.result === 'string' ? item.result : JSON.stringify(item.result ?? ''),
              error: item.status === 'failed',
            });
          } else if ((itemType === 'fileChange' || itemType === 'file_change') && Array.isArray(item.changes)) {
            for (const ch of item.changes) {
              if (!isObject(ch) || !str(ch.path)) continue;
              const rawKind = str(ch.kind);
              activeEmit?.({ type: 'file_diff', path: str(ch.path)!, diff: str(ch.diff), kind: rawKind === 'add' ? 'add' : rawKind === 'delete' ? 'delete' : 'modify' });
            }
            activeEmit?.({ type: 'tool_result', callId, name: 'Edit', output: `${item.changes.length} file(s) changed`, error: item.status === 'failed' });
          }
        } else if (method === 'thread/tokenUsage/updated' && isObject(p.tokenUsage)) {
          const last = isObject(p.tokenUsage.last) ? p.tokenUsage.last : p.tokenUsage;
          const cached = num(last.cachedInputTokens ?? last.cached_input_tokens);
          activeEmit?.({
            type: 'usage',
            usage: { input: Math.max(0, num(last.inputTokens ?? last.input_tokens) - cached), output: num(last.outputTokens ?? last.output_tokens), ...(cached > 0 ? { cached } : {}) },
          });
        } else if (method === 'account/rateLimits/updated') {
          for (const win of parseCodexRateLimits(p)) activeEmit?.({ type: 'rate_limit', window: win });
        } else if (method === 'turn/completed' || method === 'turn/failed' || method === 'turn/interrupted') {
          const turnObj = isObject(p.turn) ? p.turn : p;
          const statusStr = str(turnObj.status);
          const failed = method === 'turn/failed' || statusStr === 'failed';
          const stopped = method === 'turn/interrupted' || statusStr === 'interrupted';
          const errMsg = isObject(turnObj.error) ? str(turnObj.error.message) : str(p.message);
          activeEmit?.({ type: 'turn_done', status: failed ? 'failed' : stopped ? 'stopped' : 'completed', ...(failed ? { error: errMsg ?? 'Codex turn failed.' } : {}) });
          activeTurnId = undefined;
          const done = activeDone;
          activeDone = undefined;
          activeEmit = undefined;
          done?.resolve();
        }
      },
      onExit: ({ code, stderrTail }) => {
        drainPending(pendingRequests, resolver => resolver({ kind: 'approval', decision: 'deny', feedback: 'Codex process exited.' }));
        const done = activeDone;
        activeDone = undefined;
        activeEmit = undefined;
        done?.reject(new Error(`Codex exited unexpectedly (code ${code ?? 'signal'})${stderrTail ? `: ${stderrTail.slice(-300)}` : ''}`));
      },
    });

    try {
      await proc.request('initialize', { clientInfo: { name: 'geode-code-mode', version: '2.0.0' } }, options.signal, 15_000);
      await proc.notify('initialized');
      const perm = mapCodexPermission(currentPermission);
      const threadParams = {
        cwd: options.cwd,
        ...perm,
        ...(currentModel ? { model: currentModel } : {}),
        ...(currentEffort ? { effort: currentEffort } : {}),
        ...(options.systemPromptAppend ? { developerInstructions: options.systemPromptAppend } : {}),
      };
      const threadRes = codexThreadId
        ? await proc.request<Record<string, unknown>>('thread/resume', { threadId: codexThreadId, ...threadParams }, options.signal, 20_000)
        : await proc.request<Record<string, unknown>>('thread/start', threadParams, options.signal, 20_000);
      const startedThread = isObject(threadRes) && isObject(threadRes.thread) ? threadRes.thread : threadRes;
      if (isObject(startedThread) && str(startedThread.id)) codexThreadId = str(startedThread.id)!;
    } catch (error) {
      await proc.close();
      throw error;
    }

    return {
      harness: 'codex',
      supportsSteer: true,
      get nativeSessionId() { return codexThreadId || undefined; },
      async sendTurn(input: TurnInput, onEvent: (event: NormalizedAdapterEvent) => void, signal: AbortSignal): Promise<void> {
        activeEmit = onEvent;
        if (codexThreadId) onEvent({ type: 'session', sessionId: codexThreadId });
        const perm = mapCodexPermission(input.permissionMode || currentPermission);
        const onAbort = () => {
          if (activeTurnId && codexThreadId) void proc.request('turn/interrupt', { threadId: codexThreadId, turnId: activeTurnId }, undefined, 5_000).catch(() => {});
        };
        const turnPromise = new Promise<void>((resolve, reject) => {
          if (signal.aborted) { onAbort(); resolve(); return; }
          signal.addEventListener('abort', onAbort, { once: true });
          activeDone = {
            resolve: () => { signal.removeEventListener('abort', onAbort); resolve(); },
            reject: err => { signal.removeEventListener('abort', onAbort); reject(err); },
          };
        });
        try {
          const started = await proc.request<Record<string, unknown>>('turn/start', {
            threadId: codexThreadId,
            input: buildCodexInput(input.text, input.attachments),
            ...perm,
            ...(input.model || currentModel ? { model: input.model || currentModel } : {}),
            ...(input.effort || currentEffort ? { effort: input.effort || currentEffort } : {}),
          }, signal, 20_000);
          const turnObj = isObject(started) && isObject(started.turn) ? started.turn : started;
          if (isObject(turnObj) && str(turnObj.id)) activeTurnId = str(turnObj.id);
          await turnPromise;
        } finally {
          signal.removeEventListener('abort', onAbort);
          if (activeDone) { activeDone = undefined; activeEmit = undefined; activeTurnId = undefined; }
        }
      },
      async steer(text: string, attachments: AttachmentRef[] = []): Promise<boolean> {
        if (!activeTurnId || !codexThreadId) return false;
        try {
          await proc.request('turn/steer', { threadId: codexThreadId, turnId: activeTurnId, input: buildCodexInput(text, attachments) }, undefined, 10_000);
          return true;
        } catch { return false; }
      },
      async updateConfig(patch): Promise<void> {
        if (patch.model !== undefined) currentModel = patch.model;
        if (patch.effort !== undefined) currentEffort = patch.effort;
        if (patch.permissionMode !== undefined) currentPermission = patch.permissionMode;
      },
      async resolveRequest(requestId: string, response: PendingRequestResponse): Promise<void> {
        const resolver = pendingRequests.get(requestId);
        if (!resolver) return;
        pendingRequests.delete(requestId);
        resolver(response);
      },
      async cancelTurn(): Promise<void> {
        drainPending(pendingRequests, resolver => resolver({ kind: 'approval', decision: 'deny', feedback: 'Turn stopped.' }));
        if (activeTurnId && codexThreadId) await proc.request('turn/interrupt', { threadId: codexThreadId, turnId: activeTurnId }, undefined, 5_000).catch(() => {});
      },
      async close(): Promise<void> {
        drainPending(pendingRequests, resolver => resolver({ kind: 'approval', decision: 'deny', feedback: 'Session closed.' }));
        await proc.close();
      },
    };
  },
};
