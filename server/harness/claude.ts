// Direct Claude Code adapter using Anthropic's official @anthropic-ai/claude-agent-sdk query().
// Native permission modes (R4, zero Plan mode):
//   'supervised'        -> 'default'
//   'auto-accept-edits' -> 'acceptEdits'
//   'auto'              -> 'auto'
//   'full-access'       -> 'bypassPermissions' (+ allowDangerouslySkipPermissions: true)
import type { EffortLevel, McpServerConfig, Options as SdkOptions, PermissionMode as SdkPermissionMode, PermissionResult, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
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
  type SlashItem,
  type TurnUsage,
} from '../../shared/types';
import { normalizeQuestions } from '../mcp/tools';
import { scrubEnv } from './env';
import { buildAttachmentBlocks, capture, detectCliHarness, drainPending, isObject, num, resolveBinary, str } from './run';
import type { HarnessAdapter, NormalizedAdapterEvent, PendingRequestResponse, StartSessionOptions, TurnInput, WarmSessionHandle } from './types';

const WRITE_TOOLS: Record<string, string> = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };

export function mapClaudePermissionMode(mode: PermissionMode): SdkPermissionMode {
  return mode === 'full-access' ? 'bypassPermissions' : mode === 'auto' ? 'auto' : mode === 'auto-accept-edits' ? 'acceptEdits' : 'default';
}

export function parseClaudeAuthStatus(stdout: string): { authenticated: boolean; summary?: string } {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return { authenticated: false, summary: 'Unreadable auth status' }; }
  if (!isObject(value) || value.loggedIn !== true) return { authenticated: false };
  const method = str(value.authMethod), sub = str(value.subscriptionType), provider = str(value.apiProvider);
  const summary = sub ? `${method ?? 'claude.ai'} (${sub})` : provider && provider !== 'firstParty' ? provider : method ?? 'Signed in';
  return { authenticated: true, summary };
}

export function parseClaudeModels(raw: unknown): CodeModel[] {
  if (!Array.isArray(raw)) return [];
  let defaultResolved: string | undefined;
  for (const item of raw) {
    if (isObject(item) && str(item.value) === 'default') { defaultResolved = str(item.resolvedModel); break; }
  }
  const seen = new Set<string>();
  const catalog: CodeModel[] = [];
  for (const item of raw) {
    if (!isObject(item)) continue;
    const value = str(item.value);
    if (!value || value === 'default') continue;
    const id = str(item.resolvedModel) ?? value;
    if (seen.has(id)) continue;
    seen.add(id);
    const efforts = Array.isArray(item.supportedEffortLevels)
      ? item.supportedEffortLevels.filter((e): e is string => typeof e === 'string' && e.length > 0)
      : [];
    const description = str(item.description);
    catalog.push({
      id,
      name: str(item.displayName) ?? id,
      ...(description ? { description } : {}),
      efforts: item.supportsEffort === false ? [] : efforts,
      ...(defaultResolved && (id === defaultResolved || value === defaultResolved) ? { isDefault: true } : {}),
    });
  }
  if (catalog.length && !catalog.some(m => m.isDefault)) catalog[0]!.isDefault = true;
  return catalog;
}

class AsyncMessageQueue<T> implements AsyncIterable<T> {
  private readonly buffer: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.buffer.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length) this.waiters.shift()!({ value: undefined as unknown as T, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => this.buffer.length
        ? Promise.resolve({ value: this.buffer.shift()!, done: false })
        : this.closed
          ? Promise.resolve({ value: undefined as unknown as T, done: true })
          : new Promise(resolve => this.waiters.push(resolve)),
      return: () => { this.close(); return Promise.resolve({ value: undefined as unknown as T, done: true }); },
    };
  }
}

const CLAUDE_WINDOW_LABELS: Record<string, string> = {
  five_hour: 'Session (5h)',
  seven_day: 'Weekly',
  seven_day_sonnet: 'Weekly · Sonnet',
  seven_day_opus: 'Weekly · Opus',
  seven_day_oauth_apps: 'Weekly · OAuth apps',
};

const clampPercent = (value: number) => Math.min(100, Math.max(0, Math.round(value)));

function parseIsoMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

function percentFromAmounts(used: unknown, limit: unknown): number | undefined {
  if (typeof used !== 'number' || typeof limit !== 'number' || !Number.isFinite(used) || !Number.isFinite(limit) || used < 0 || limit <= 0) {
    return undefined;
  }
  const pct = (used / limit) * 100;
  return Number.isFinite(pct) ? clampPercent(pct) : undefined;
}

/** Parse Claude SDK `get_usage` response (`utilization` is already 0-100). */
export function parseClaudeUsageLimits(response: unknown, now = Date.now()): RateLimitWindow[] {
  if (!isObject(response) || response.rate_limits_available !== true || !isObject(response.rate_limits)) return [];
  const limits = response.rate_limits;
  const out: RateLimitWindow[] = [];
  const seen = new Set<string>();

  for (const key of Object.keys(CLAUDE_WINDOW_LABELS)) {
    const entry = limits[key];
    if (!isObject(entry) || typeof entry.utilization !== 'number' || !Number.isFinite(entry.utilization)) continue;
    const resetAt = parseIsoMs(entry.resets_at);
    seen.add(key);
    out.push({
      window: key,
      label: CLAUDE_WINDOW_LABELS[key]!,
      usedPercent: clampPercent(entry.utilization),
      ...(resetAt ? { resetAt } : {}),
      updatedAt: now,
    });
  }

  if (Array.isArray(limits.model_scoped)) {
    for (const entry of limits.model_scoped) {
      if (!isObject(entry) || typeof entry.display_name !== 'string' || !entry.display_name.trim()) continue;
      if (typeof entry.utilization !== 'number' || !Number.isFinite(entry.utilization)) continue;
      const slug = entry.display_name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
      const winId = `seven_day_${slug || 'model'}`;
      if (seen.has(winId)) continue;
      seen.add(winId);
      const resetAt = parseIsoMs(entry.resets_at);
      out.push({
        window: winId,
        label: `Weekly · ${entry.display_name.trim()}`,
        usedPercent: clampPercent(entry.utilization),
        ...(resetAt ? { resetAt } : {}),
        updatedAt: now,
      });
    }
  }

  let spendPercent: number | undefined;
  if (isObject(limits.spend) && limits.spend.enabled === true && isObject(limits.spend.used) && isObject(limits.spend.limit)) {
    const used = limits.spend.used, limit = limits.spend.limit;
    if (typeof used.currency === 'string' && used.currency.trim() && used.currency === limit.currency && used.exponent === limit.exponent) {
      spendPercent = percentFromAmounts(used.amount_minor, limit.amount_minor);
    }
  }
  if (spendPercent === undefined && isObject(limits.extra_usage) && limits.extra_usage.is_enabled === true) {
    spendPercent = percentFromAmounts(limits.extra_usage.used_credits, limits.extra_usage.monthly_limit)
      ?? (typeof limits.extra_usage.utilization === 'number' && Number.isFinite(limits.extra_usage.utilization) && limits.extra_usage.utilization >= 0
        ? clampPercent(limits.extra_usage.utilization)
        : undefined);
  }
  if (spendPercent !== undefined) {
    out.push({ window: 'monthly_spend', label: 'Monthly spend', usedPercent: spendPercent, updatedAt: now });
  }

  return out;
}

export async function readClaudeProbe(
  binaryPath: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ models: CodeModel[]; rateLimits: RateLimitWindow[] }> {
  if (signal?.aborted) return { models: [], rateLimits: [] };
  const mod = await import('@anthropic-ai/claude-agent-sdk');
  const queue = new AsyncMessageQueue<SDKUserMessage>();
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const q = mod.query({ prompt: queue, options: { pathToClaudeCodeExecutable: binaryPath, cwd: process.cwd(), env, abortController: ac } });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const withTimeout = <T>(promise: Promise<T>, label: string) => Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        if (!timer) timer = setTimeout(() => reject(new Error(`Timed out reading Claude ${label}.`)), 15_000);
        if (ac.signal.aborted) reject(new Error('Aborted'));
        else ac.signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
      }),
    ]);
    const usageFn = typeof q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET === 'function'
      ? () => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }).catch(() => null)
      : () => Promise.resolve(null);
    const [rawModels, rawUsage] = await withTimeout(
      Promise.all([q.supportedModels().catch(() => [] as unknown[]), usageFn()]),
      'capabilities',
    );
    return { models: parseClaudeModels(rawModels), rateLimits: parseClaudeUsageLimits(rawUsage) };
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    queue.close();
    ac.abort();
    if (typeof q.close === 'function') q.close();
  }
}

export async function readClaudeModels(binaryPath: string, env: Record<string, string>, signal?: AbortSignal): Promise<CodeModel[]> {
  return (await readClaudeProbe(binaryPath, env, signal)).models;
}

export function detectClaude(settings: HarnessSettings, signal?: AbortSignal): Promise<HarnessDetection> {
  return detectCliHarness('claude', true, settings, signal, async ({ binaryPath, env }) => {
    const status = await capture(binaryPath, ['auth', 'status', '--json'], { env, timeoutMs: 20_000, signal });
    const auth = parseClaudeAuthStatus(status.stdout);
    const probe = auth.authenticated
      ? await readClaudeProbe(binaryPath, env, signal).catch(() => ({ models: [], rateLimits: [] }))
      : { models: [], rateLimits: [] };
    const discoveredEfforts = [...new Set(probe.models.flatMap(m => m.efforts))];
    return {
      authenticated: auth.authenticated,
      usable: auth.authenticated,
      models: probe.models.map(m => m.id),
      ...(probe.models.length ? { modelCatalog: probe.models } : {}),
      efforts: discoveredEfforts.length ? discoveredEfforts : [...EFFORTS.claude],
      ...(auth.summary ? { authSummary: auth.summary } : {}),
      rateLimits: probe.rateLimits,
      ...(auth.authenticated ? {} : { reason: 'Claude Code is not signed in. Run `claude auth login`.' }),
    };
  });
}

async function buildClaudeUserMessage(text: string, attachments: readonly AttachmentRef[], sessionId: string): Promise<SDKUserMessage> {
  const blocks = await buildAttachmentBlocks(text, attachments, (att, data) => ({
    type: 'image',
    source: { type: 'base64', media_type: att.mime, data },
  }));
  return {
    type: 'user',
    session_id: sessionId,
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: blocks.length === 1 && blocks[0]!.type === 'text' ? String(blocks[0]!.text) : (blocks as unknown as string),
    },
  };
}

export type ClaudeQueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options?: SdkOptions }) => Query;
export interface ClaudeAdapterOptions { queryFn?: ClaudeQueryFn; detectFn?: typeof detectClaude }

function parseClaudeExtraArgs(args: readonly string[]): Record<string, string | null> | undefined {
  if (!args.length) return undefined;
  const out: Record<string, string | null> = {};
  for (let i = 0; i < args.length; i++) {
    const stripped = args[i]?.trim().replace(/^--?/, '');
    if (!stripped) continue;
    const eq = stripped.indexOf('=');
    if (eq > 0) out[stripped.slice(0, eq)] = stripped.slice(eq + 1);
    else if (i + 1 < args.length && !args[i + 1]!.startsWith('-')) out[stripped] = args[++i]!;
    else out[stripped] = null;
  }
  return Object.keys(out).length ? out : undefined;
}

export function createClaudeAdapter(opts: ClaudeAdapterOptions = {}): HarnessAdapter {
  const runQuery = opts.queryFn ?? (async (params: Parameters<typeof import('@anthropic-ai/claude-agent-sdk').query>[0]) =>
    (await import('@anthropic-ai/claude-agent-sdk')).query(params));
  const runDetect = opts.detectFn ?? detectClaude;

  return {
    id: 'claude',
    name: HARNESS_NAMES.claude,
    supportedPermissionModes: SUPPORTED_PERMISSION_MODES.claude,
    supportsSteer: true,
    detect: runDetect,
    async startSession(options: StartSessionOptions): Promise<WarmSessionHandle> {
      const env = scrubEnv('claude', process.env, { ...(options.extraEnv ?? {}), ...options.settings.env });
      const binaryPath = opts.queryFn ? (options.settings.binaryPath || 'claude') : resolveBinary('claude', options.settings.binaryPath, env);

      const inputQueue = new AsyncMessageQueue<SDKUserMessage>();
      const sessionAbort = new AbortController();
      const pendingRequests = new Map<string, {
        toolName: string;
        input: Record<string, unknown>;
        suggestions?: Parameters<NonNullable<SdkOptions['canUseTool']>>[2]['suggestions'];
        resolve: (result: PermissionResult) => void;
      }>();

      let currentSessionId = options.resumeSessionId || '';
      let currentPermissionMode: PermissionMode = options.permissionMode;
      let activeTurnEmit: ((event: NormalizedAdapterEvent) => void) | undefined;
      let activeTurnDone: { resolve: () => void; reject: (error: Error) => void } | undefined;
      let previousSessionCostUsd = 0;
      let closed = false;

      // Additive MCP servers only (never strictMcpConfig, never mutating ~/.claude).
      const mcpServers: Record<string, McpServerConfig> = {};
      for (const http of options.mcpServers?.http ?? []) {
        mcpServers[http.name] = {
          type: 'http', url: http.url,
          headers: { ...(http.headers ?? {}), ...(http.token ? { Authorization: `Bearer ${http.token}` } : {}) },
        };
      }
      for (const stdio of options.mcpServers?.stdio ?? []) {
        mcpServers[stdio.name] = { type: 'stdio', command: stdio.command, args: stdio.args, ...(stdio.env ? { env: stdio.env } : {}) };
      }

      const sdkMode = mapClaudePermissionMode(options.permissionMode);
      const extraArgs = parseClaudeExtraArgs(options.settings.args);
      const sdkOptions: SdkOptions = {
        cwd: options.cwd,
        env,
        pathToClaudeCodeExecutable: binaryPath,
        permissionMode: sdkMode,
        ...(sdkMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.effort ? { effort: options.effort as SdkOptions['effort'] } : {}),
        ...(options.resumeSessionId ? { resume: options.resumeSessionId } : {}),
        ...(options.systemPromptAppend ? { systemPrompt: { type: 'preset', preset: 'claude_code', append: options.systemPromptAppend } } : {}),
        ...(extraArgs ? { extraArgs } : {}),
        ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
        includePartialMessages: true,
        abortController: sessionAbort,
        canUseTool: async (toolName, toolInput, toolOptions) => {
          if (currentPermissionMode === 'full-access' && toolName !== 'AskUserQuestion') {
            return { behavior: 'allow', updatedInput: toolInput };
          }
          const requestId = `clreq_${randomUUID()}`;
          return new Promise<PermissionResult>(resolve => {
            const onAbort = () => { pendingRequests.delete(requestId); resolve({ behavior: 'deny', message: 'Cancelled by user.' }); };
            if (toolOptions.signal.aborted) { onAbort(); return; }
            toolOptions.signal.addEventListener('abort', onAbort, { once: true });
            pendingRequests.set(requestId, {
              toolName, input: toolInput, suggestions: toolOptions.suggestions,
              resolve: result => { toolOptions.signal.removeEventListener('abort', onAbort); resolve(result); },
            });
            if (toolName === 'AskUserQuestion' && Array.isArray(toolInput.questions)) {
              activeTurnEmit?.({ type: 'question_request', requestId, questions: normalizeQuestions(toolInput.questions, 16, true) });
            } else {
              activeTurnEmit?.({
                type: 'approval_request',
                requestId, toolName,
                title: toolOptions.title ?? `Allow ${toolName}`,
                description: toolOptions.decisionReason,
                input: toolInput,
                command: toolName === 'Bash' ? str(toolInput.command) : undefined,
                filePath: str(toolInput.file_path ?? toolInput.path),
              });
            }
          });
        },
      };

      const q = await runQuery({ prompt: inputQueue, options: sdkOptions });

      // Background consumer draining SDKMessage events for the warm session's lifetime.
      const readerLoop = (async () => {
        const seenTools = new Map<string, { name: string; filePath?: string }>();
        const finishTurn = (err?: Error) => {
          const done = activeTurnDone;
          activeTurnDone = undefined;
          activeTurnEmit = undefined;
          if (err) done?.reject(err);
          else done?.resolve();
        };
        try {
          for await (const raw of q as AsyncIterable<SDKMessage>) {
            const msg = raw as unknown as Record<string, unknown>;
            const sid = str(msg.session_id);
            if (sid && sid !== currentSessionId) {
              currentSessionId = sid;
              activeTurnEmit?.({ type: 'session', sessionId: sid });
            }
            const msgType = str(msg.type);
            if (msgType === 'system' && str(msg.subtype) === 'init') {
              const items: SlashItem[] = [];
              if (Array.isArray(msg.slash_commands)) {
                for (const rawCmd of msg.slash_commands) {
                  const name = typeof rawCmd === 'string' ? rawCmd.trim().replace(/^\/+/, '') : '';
                  if (name) items.push({ name, kind: 'command', source: HARNESS_NAMES.claude, description: '' });
                }
              }
              if (Array.isArray(msg.skills)) {
                for (const rawSkill of msg.skills) {
                  const name = typeof rawSkill === 'string' ? rawSkill.trim().replace(/^\/+/, '') : '';
                  if (name) items.push({ name, kind: 'skill', source: HARNESS_NAMES.claude, description: '' });
                }
              }
              if (items.length) activeTurnEmit?.({ type: 'commands', items });
            } else if (msgType === 'stream_event' && isObject(msg.event)) {
              const ev = msg.event;
              if (str(ev.type) === 'content_block_delta' && isObject(ev.delta)) {
                const deltaType = str(ev.delta.type);
                if (deltaType === 'text_delta' && str(ev.delta.text)) activeTurnEmit?.({ type: 'text_delta', text: str(ev.delta.text)! });
                else if (deltaType === 'thinking_delta' && str(ev.delta.thinking)) activeTurnEmit?.({ type: 'reasoning', text: str(ev.delta.thinking)! });
              }
            } else if (msgType === 'assistant' && isObject(msg.message) && Array.isArray(msg.message.content)) {
              for (const block of msg.message.content) {
                if (!isObject(block) || block.type !== 'tool_use') continue;
                const callId = str(block.id) ?? randomUUID();
                const name = str(block.name) ?? 'tool';
                const input = isObject(block.input) ? block.input : {};
                const fileField = WRITE_TOOLS[name];
                seenTools.set(callId, { name, ...(fileField ? { filePath: str(input[fileField]) } : {}) });
                activeTurnEmit?.({ type: 'tool_call', callId, name, input });
              }
            } else if (msgType === 'user' && isObject(msg.message) && Array.isArray(msg.message.content)) {
              for (const block of msg.message.content) {
                if (!isObject(block) || block.type !== 'tool_result') continue;
                const callId = str(block.tool_use_id) ?? '';
                const tracked = seenTools.get(callId);
                seenTools.delete(callId);
                const isError = block.is_error === true;
                const outText = typeof block.content === 'string'
                  ? block.content
                  : Array.isArray(block.content)
                    ? block.content.map(c => (isObject(c) && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join('\n')
                    : '';
                activeTurnEmit?.({ type: 'tool_result', callId, name: tracked?.name, output: outText.slice(0, 16_000), error: isError });
                if (!isError && tracked?.filePath) {
                  activeTurnEmit?.({ type: 'file_diff', path: tracked.filePath, kind: tracked.name === 'Write' ? 'add' : 'modify' });
                }
              }
            } else if (msgType === 'rate_limit_event' && isObject(msg.rate_limit_info)) {
              const info = msg.rate_limit_info;
              const winType = str(info.rateLimitType) ?? 'primary';
              const win: RateLimitWindow = {
                window: winType,
                label: CLAUDE_WINDOW_LABELS[winType] ?? winType,
                ...(typeof info.utilization === 'number' ? { usedPercent: clampPercent(info.utilization * 100) } : {}),
                ...(typeof info.resetsAt === 'number' ? { resetAt: info.resetsAt * 1000 } : {}),
                overage: info.isUsingOverage === true,
                updatedAt: Date.now(),
              };
              activeTurnEmit?.({ type: 'rate_limit', window: win });
            } else if (msgType === 'result') {
              seenTools.clear();
              const rawUsage = isObject(msg.usage) ? msg.usage : {};
              const totalCost = num(msg.total_cost_usd);
              const turnCost = totalCost > previousSessionCostUsd ? totalCost - previousSessionCostUsd : 0;
              if (totalCost > previousSessionCostUsd) previousSessionCostUsd = totalCost;
              const usage: TurnUsage = {
                input: num(rawUsage.input_tokens),
                output: num(rawUsage.output_tokens),
                ...(num(rawUsage.cache_read_input_tokens) > 0 ? { cached: num(rawUsage.cache_read_input_tokens) } : {}),
                ...(num(rawUsage.cache_creation_input_tokens) > 0 ? { cacheWrite: num(rawUsage.cache_creation_input_tokens) } : {}),
                ...(turnCost > 0 ? { costUsd: turnCost } : {}),
              };
              activeTurnEmit?.({ type: 'usage', usage });
              const isError = msg.is_error === true || (str(msg.subtype) && str(msg.subtype) !== 'success');
              if (isError) {
                const errMsg = Array.isArray(msg.errors) && msg.errors.length ? msg.errors.map(String).join('\n') : str(msg.result) ?? 'Claude Code turn failed.';
                activeTurnEmit?.({ type: 'turn_done', status: 'failed', error: errMsg });
              } else {
                activeTurnEmit?.({ type: 'turn_done', status: 'completed' });
              }
              finishTurn();
            }
          }
        } catch (error) {
          finishTurn(error instanceof Error ? error : new Error(String(error)));
        } finally {
          closed = true;
          seenTools.clear();
          finishTurn();
        }
      })();

      return {
        harness: 'claude',
        supportsSteer: true,
        get nativeSessionId() { return currentSessionId || undefined; },
        async sendTurn(input: TurnInput, onEvent: (event: NormalizedAdapterEvent) => void, signal: AbortSignal): Promise<void> {
          if (closed) throw new Error('Claude Code session is closed.');
          activeTurnEmit = onEvent;
          if (currentSessionId) onEvent({ type: 'session', sessionId: currentSessionId });
          const userMsg = await buildClaudeUserMessage(input.text, input.attachments, currentSessionId || options.threadId);
          return new Promise<void>((resolve, reject) => {
            const onAbort = () => { void q.interrupt().catch(() => {}); };
            if (signal.aborted) { onAbort(); resolve(); return; }
            signal.addEventListener('abort', onAbort, { once: true });
            activeTurnDone = {
              resolve: () => { signal.removeEventListener('abort', onAbort); resolve(); },
              reject: err => { signal.removeEventListener('abort', onAbort); reject(err); },
            };
            inputQueue.push(userMsg);
          });
        },
        async steer(text: string, attachments: AttachmentRef[] = []): Promise<boolean> {
          if (closed || !activeTurnDone) return false;
          inputQueue.push(await buildClaudeUserMessage(text, attachments, currentSessionId || options.threadId));
          return true;
        },
        async updateConfig(patch): Promise<void> {
          if (closed) return;
          if (patch.model !== undefined && typeof q.setModel === 'function') await q.setModel(patch.model || undefined).catch(() => {});
          if (patch.effort !== undefined && typeof q.applyFlagSettings === 'function') {
            await q.applyFlagSettings({ effortLevel: (patch.effort || null) as EffortLevel | null }).catch(() => {});
          }
          if (patch.permissionMode !== undefined) {
            currentPermissionMode = patch.permissionMode;
            if (typeof q.setPermissionMode === 'function') await q.setPermissionMode(mapClaudePermissionMode(patch.permissionMode)).catch(() => {});
          }
        },
        async resolveRequest(requestId: string, response: PendingRequestResponse): Promise<void> {
          const entry = pendingRequests.get(requestId);
          if (!entry) return;
          pendingRequests.delete(requestId);
          if (response.kind === 'question') {
            entry.resolve({ behavior: 'allow', updatedInput: { ...entry.input, answers: response.answers } });
          } else if (response.kind === 'approval') {
            entry.resolve(response.decision === 'deny'
              ? { behavior: 'deny', message: response.feedback?.trim() || 'Denied by owner.' }
              : { behavior: 'allow', updatedInput: entry.input, ...(response.decision === 'allow_session' && entry.suggestions?.length ? { updatedPermissions: entry.suggestions } : {}) });
          }
        },
        async cancelTurn(): Promise<void> {
          drainPending(pendingRequests, e => e.resolve({ behavior: 'deny', message: 'Turn stopped.' }));
          await q.interrupt().catch(() => {});
        },
        async close(): Promise<void> {
          if (closed) return;
          closed = true;
          drainPending(pendingRequests, e => e.resolve({ behavior: 'deny', message: 'Session closed.' }));
          inputQueue.close();
          sessionAbort.abort();
          if (typeof q.close === 'function') q.close();
          await Promise.race([readerLoop, Bun.sleep(1500)]);
        },
      };
    },
  };
}

export const claudeAdapter = createClaudeAdapter();
