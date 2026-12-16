// Direct Antigravity adapter using Google's official `agy acp` JSON-RPC protocol (requires agy >= 1.5.5).
// Native permission modes (R4, zero Plan mode):
//   'supervised'        -> mode: 'default'
//   'auto-accept-edits' -> mode: 'accept-edits'
//   'auto'              -> mode: 'auto'
//   'full-access'       -> mode: 'auto' + `--dangerously-skip-permissions` + auto-approve callback
import { randomUUID } from 'node:crypto';
import {
  EFFORTS,
  HARNESS_NAMES,
  SUPPORTED_PERMISSION_MODES,
  type CodeModel,
  type HarnessDetection,
  type HarnessSettings,
  type PermissionMode,
  type RateLimitWindow,
  type SlashItem,
  type TurnUsage,
} from '../../shared/types';
import { scrubEnv } from './env';
import { StdioJsonRpcProcess } from './jsonrpc';
import { buildAttachmentBlocks, capture, detectCliHarness, drainPending, isObject, num, resolveBinary, str } from './run';
import type { HarnessAdapter, NormalizedAdapterEvent, PendingRequestResponse, StartSessionOptions, TurnInput, WarmSessionHandle } from './types';

export const MIN_AGY_VERSION = [1, 5, 5] as const;
export const MIN_AGY_USAGE_VERSION = [1, 5, 22] as const;

export function isAgyVersionAtLeast(version: string, min: readonly [number, number, number]): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let i = 0; i < 3; i++) {
    if (parts[i]! !== min[i]!) return parts[i]! > min[i]!;
  }
  return true;
}

export function isAgyVersionSupported(version: string): boolean {
  return isAgyVersionAtLeast(version, MIN_AGY_VERSION);
}

export function mapAgyPermissionMode(mode: PermissionMode): string {
  return mode === 'full-access' || mode === 'auto' ? 'auto' : mode === 'auto-accept-edits' ? 'accept-edits' : 'default';
}

const extractAgyCommand = (raw: unknown) => isObject(raw) ? str(raw.CommandLine ?? raw.command ?? raw.cmd) : undefined;
const extractAgyFilePath = (raw: unknown) => isObject(raw) ? str(raw.Path ?? raw.TargetFile ?? raw.AbsolutePath ?? raw.file_path ?? raw.filePath ?? raw.path) : undefined;

function extractAgyOutput(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (isObject(raw)) {
    const text = str(raw.output ?? raw.stdout ?? raw.text ?? raw.content);
    if (text !== undefined) return text;
  }
  return raw !== undefined ? JSON.stringify(raw) : '';
}

function extractAgyUsage(u: Record<string, unknown>): TurnUsage {
  const cached = num(u.cachedReadTokens ?? u.cacheReadTokens ?? u.cachedTokens ?? u.cache_read_tokens ?? u.cached_tokens);
  const cacheWrite = num(u.cachedWriteTokens ?? u.cacheWriteTokens ?? u.cache_write_tokens);
  return {
    input: num(u.inputTokens ?? u.input_tokens),
    output: num(u.outputTokens ?? u.output_tokens),
    ...(cached > 0 ? { cached } : {}),
    ...(cacheWrite > 0 ? { cacheWrite } : {}),
  };
}

const AGY_EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const AGY_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i;
const AGY_LABEL_EFFORT_RE = /\s*\((minimal|low|medium|high|extra\s+high|xhigh|max)\)\s*$/i;
const CANCELLED_OUTCOME = { outcome: { outcome: 'cancelled' } };

const selectOption = (opt: { optionId: string } | undefined) =>
  opt ? { outcome: { outcome: 'selected', optionId: opt.optionId } } : CANCELLED_OUTCOME;

export function parseAgyModels(output: string, code: number | null): { authenticated: boolean; models: string[]; modelCatalog: CodeModel[] } {
  if (/sign.?in|log.?in/i.test(output)) return { authenticated: false, models: [], modelCatalog: [] };
  const rawEntries: Array<{ id: string; label: string }> = [];
  for (const line of output.split('\n')) {
    const match = /^([\w.:\-/]+)\t(.*)$/.exec(line.trim());
    if (match) rawEntries.push({ id: match[1]!, label: (match[2] ?? '').trim() });
  }
  if (code !== 0 || !rawEntries.length) return { authenticated: false, models: [], modelCatalog: [] };

  const baseCounts = new Map<string, number>();
  for (const entry of rawEntries) {
    const m = AGY_SUFFIX_RE.exec(entry.id);
    if (m) baseCounts.set(m[1]!, (baseCounts.get(m[1]!) ?? 0) + 1);
  }
  const order: string[] = [];
  const grouped = new Map<string, { name: string; efforts: Set<string>; fromVariants: boolean }>();
  for (const entry of rawEntries) {
    const suffixMatch = AGY_SUFFIX_RE.exec(entry.id);
    if (suffixMatch && ((baseCounts.get(suffixMatch[1]!) ?? 0) > 1 || AGY_LABEL_EFFORT_RE.test(entry.label))) {
      const baseId = suffixMatch[1]!;
      const cleanName = entry.label ? (entry.label.replace(AGY_LABEL_EFFORT_RE, '').trim() || entry.label) : baseId;
      let group = grouped.get(baseId);
      if (!group) {
        group = { name: cleanName, efforts: new Set(), fromVariants: true };
        grouped.set(baseId, group);
        order.push(baseId);
      } else if (group.name === baseId && cleanName !== baseId) {
        group.name = cleanName;
      }
      group.efforts.add(suffixMatch[2]!.toLowerCase());
    } else if (!grouped.has(entry.id)) {
      grouped.set(entry.id, { name: entry.label || entry.id, efforts: new Set(), fromVariants: false });
      order.push(entry.id);
    }
  }
  const modelCatalog: CodeModel[] = order.map(id => {
    const group = grouped.get(id)!;
    return { id, name: group.name || id, efforts: group.fromVariants ? AGY_EFFORT_ORDER.filter(e => group.efforts.has(e)) : [...EFFORTS.agy] };
  });
  return { authenticated: true, models: modelCatalog.map(m => m.id), modelCatalog };
}

const AGY_USAGE_WINDOWS: Record<string, string> = { '5h': '5-hour', weekly: 'Weekly' };

/** Parse `agy usage --json` output into per-pool rate limit windows (requires agy >= 1.5.22). */
export function parseAgyUsageLimits(stdout: string, now = Date.now()): RateLimitWindow[] {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout.trim()); } catch { return []; }
  if (!isObject(parsed) || parsed.status !== 'SUCCESS' || !isObject(parsed.command) || parsed.command.name !== 'usage') return [];
  const data = isObject(parsed.command.data) ? parsed.command.data : null;
  if (!data || !Array.isArray(data.groups)) return [];
  const ranked: Array<{ order: number; item: RateLimitWindow }> = [];
  for (const group of data.groups) {
    if (!isObject(group) || !Array.isArray(group.buckets)) continue;
    const groupName = str(group.name)?.trim() || 'Antigravity';
    for (const bucket of group.buckets) {
      if (!isObject(bucket)) continue;
      const id = str(bucket.id);
      const fraction = typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction)
        ? bucket.remaining_fraction : undefined;
      if (!id || fraction === undefined) continue;
      const winKey = str(bucket.window) ?? '';
      const winLabel = AGY_USAGE_WINDOWS[winKey] ?? (str(bucket.name)?.trim() || 'Quota');
      const rawReset = str(bucket.reset_time);
      const parsedReset = rawReset ? Date.parse(rawReset) : NaN;
      // Untouched buckets report Unix epoch 0 (window has not started).
      const resetAt = Number.isFinite(parsedReset) && parsedReset > 0 ? parsedReset : undefined;
      ranked.push({
        order: winKey === '5h' ? 0 : winKey === 'weekly' ? 1 : 2,
        item: {
          window: id,
          label: `${groupName} · ${winLabel}`,
          usedPercent: Math.min(100, Math.max(0, Math.round((1 - fraction) * 100))),
          ...(resetAt ? { resetAt } : {}),
          updatedAt: now,
        },
      });
    }
  }
  return ranked.sort((a, b) => a.order - b.order).map(e => e.item);
}

export function detectAgy(settings: HarnessSettings, signal?: AbortSignal): Promise<HarnessDetection> {
  return detectCliHarness('agy', false, settings, signal, async ({ binaryPath, version, env }) => {
    if (!isAgyVersionSupported(version)) {
      return { reason: `Antigravity ${version} is too old for ACP mode; upgrade to agy >= 1.5.5.` };
    }
    const [listed, usageRes] = await Promise.all([
      capture(binaryPath, ['models'], { env, timeoutMs: 25_000, signal }),
      isAgyVersionAtLeast(version, MIN_AGY_USAGE_VERSION)
        ? capture(binaryPath, ['usage', '--json'], { env, timeoutMs: 15_000, signal }).catch(() => null)
        : Promise.resolve(null),
    ]);
    const { authenticated, models, modelCatalog } = parseAgyModels(listed.code === 0 ? listed.stdout : `${listed.stdout}\n${listed.stderr}`, listed.code);
    const rateLimits = authenticated && usageRes && usageRes.code === 0 ? parseAgyUsageLimits(usageRes.stdout) : [];
    const discoveredEfforts = [...new Set(modelCatalog.flatMap(m => m.efforts))];
    return {
      authenticated,
      usable: authenticated,
      models,
      ...(modelCatalog.length ? { modelCatalog } : {}),
      efforts: discoveredEfforts.length ? discoveredEfforts : [...EFFORTS.agy],
      ...(authenticated ? { authSummary: 'Signed in' } : { reason: 'Antigravity is not signed in. Run `agy` to sign in.' }),
      rateLimits,
    };
  });
}

export const agyAdapter: HarnessAdapter = {
  id: 'agy',
  name: HARNESS_NAMES.agy,
  supportedPermissionModes: SUPPORTED_PERMISSION_MODES.agy,
  supportsSteer: false,
  detect: detectAgy,

  async startSession(options: StartSessionOptions): Promise<WarmSessionHandle> {
    const env = scrubEnv('agy', process.env, { ...(options.extraEnv ?? {}), ...options.settings.env });
    const binaryPath = resolveBinary('agy', options.settings.binaryPath, env);

    let sessionId = options.resumeSessionId || '';
    let currentPermissionMode: PermissionMode = options.permissionMode;
    let activeEmit: ((event: NormalizedAdapterEvent) => void) | undefined;
    const pendingPermissions = new Map<string, { options: Array<{ optionId: string; kind?: string }>; resolve: (outcome: Record<string, unknown>) => void }>();

    // Additive ACP MCP servers: native HTTP (supported directly by `agy acp`) + optional stdio servers.
    const acpMcpServers: Array<Record<string, unknown>> = [
      ...(options.mcpServers?.http ?? []).map(s => ({
        type: 'http', name: s.name, url: s.url,
        headers: Object.entries({ ...(s.headers ?? {}), ...(s.token ? { Authorization: `Bearer ${s.token}` } : {}) }).map(([name, value]) => ({ name, value })),
      })),
      ...(options.mcpServers?.stdio ?? []).map(s => ({
        name: s.name, command: s.command, args: s.args,
        env: Object.entries(s.env ?? {}).map(([name, value]) => ({ name, value })),
      })),
    ];

    const acpArgs = [
      'acp',
      ...(options.permissionMode === 'full-access' && !options.settings.args.includes('--dangerously-skip-permissions') ? ['--dangerously-skip-permissions'] : []),
      ...options.settings.args,
    ];

    const proc = new StdioJsonRpcProcess({
      command: binaryPath,
      args: acpArgs,
      cwd: options.cwd,
      env,
      onRequest: async (method, params) => {
        if (method !== 'session/request_permission') return {};
        const p = isObject(params) ? params : {};
        const parsedOptions = (Array.isArray(p.options) ? p.options : [])
          .filter(isObject)
          .map(o => ({ optionId: str(o.optionId) ?? '', kind: str(o.kind) }))
          .filter(o => o.optionId);

        if (currentPermissionMode === 'full-access') {
          return selectOption(parsedOptions.find(o => o.kind === 'allow_always') ?? parsedOptions.find(o => o.kind === 'allow_once') ?? parsedOptions[0]);
        }

        const requestId = `agyreq_${randomUUID()}`;
        const toolCall = isObject(p.toolCall) ? p.toolCall : {};
        const command = extractAgyCommand(toolCall.rawInput);
        const filePath = extractAgyFilePath(toolCall.rawInput);
        return new Promise<Record<string, unknown>>(resolve => {
          pendingPermissions.set(requestId, { options: parsedOptions, resolve });
          activeEmit?.({
            type: 'approval_request',
            requestId,
            toolName: command ? 'Bash' : (str(toolCall.title) ?? str(toolCall.kind) ?? 'Tool'),
            title: str(toolCall.title) ?? (command ? `Run ${command}` : 'Approve Antigravity action'),
            ...(command ? { command } : {}),
            ...(filePath ? { filePath } : {}),
            input: toolCall.rawInput,
          });
        });
      },
      onNotification: (method, params) => {
        if (method !== 'session/update' || !isObject(params)) return;
        const update = isObject(params.update) ? params.update : params;
        const kind = str(update.sessionUpdate);
        if (kind === 'agent_message_chunk' && isObject(update.content) && str(update.content.text)) {
          activeEmit?.({ type: 'text_delta', text: str(update.content.text)! });
        } else if (kind === 'agent_thought_chunk' && isObject(update.content) && str(update.content.text)) {
          activeEmit?.({ type: 'reasoning', text: str(update.content.text)! });
        } else if (kind === 'tool_call') {
          const rawTitle = str(update.title), rawKind = str(update.kind);
          const isMcp = Boolean(rawTitle && /^(?:Run\s+)?mcp[_:]/i.test(rawTitle));
          const command = isMcp ? undefined : extractAgyCommand(update.rawInput);
          const filePath = extractAgyFilePath(update.rawInput);
          const isShell = !isMcp && (rawKind === 'execute' || Boolean(command));
          const normalizedInput = isObject(update.rawInput)
            ? { ...update.rawInput, ...(command && !str(update.rawInput.command) ? { command } : {}), ...(filePath && !str(update.rawInput.file_path) && !str(update.rawInput.path) ? { file_path: filePath } : {}) }
            : update.rawInput;
          activeEmit?.({
            type: 'tool_call',
            callId: str(update.toolCallId) ?? randomUUID(),
            name: isShell ? 'Bash' : (rawTitle ?? rawKind ?? 'tool'),
            title: rawTitle ?? (command ?? rawKind ?? 'tool'),
            input: normalizedInput,
          });
        } else if (kind === 'tool_call_update') {
          const status = str(update.status);
          if (status === 'completed' || status === 'failed') {
            activeEmit?.({ type: 'tool_result', callId: str(update.toolCallId) ?? '', name: str(update.title), output: extractAgyOutput(update.rawOutput).slice(0, 16_000), error: status === 'failed' });
            if (Array.isArray(update.locations)) {
              for (const loc of update.locations) {
                if (isObject(loc) && str(loc.path)) activeEmit?.({ type: 'file_diff', path: str(loc.path)!, kind: 'modify' });
              }
            }
          }
        } else if (kind === 'usage_update' && isObject(update.usage)) {
          activeEmit?.({ type: 'usage', usage: extractAgyUsage(update.usage) });
        } else if (kind === 'available_commands_update' && Array.isArray(update.availableCommands)) {
          const items: SlashItem[] = [];
          for (const entry of update.availableCommands) {
            if (!isObject(entry)) continue;
            const name = str(entry.name)?.replace(/^\/+/, '');
            if (!name) continue;
            const hint = isObject(entry.input) ? str(entry.input.hint) : undefined;
            items.push({
              name,
              kind: 'command',
              source: HARNESS_NAMES.agy,
              description: str(entry.description) ?? '',
              ...(hint ? { argumentHint: hint } : {}),
            });
          }
          if (items.length) activeEmit?.({ type: 'commands', items });
        }
      },
      onExit: () => drainPending(pendingPermissions, e => e.resolve(CANCELLED_OUTCOME)),
    });

    let currentModel = options.model, currentEffort = options.effort;
    const acpModelValues = new Set<string>();
    const currentConfigValues = new Map<string, string>();
    const recordSessionConfigOptions = (res: unknown) => {
      if (!isObject(res) || !Array.isArray(res.configOptions)) return;
      for (const opt of res.configOptions) {
        if (!isObject(opt)) continue;
        const id = str(opt.id);
        if (!id) continue;
        const cur = str(opt.currentValue);
        if (cur) currentConfigValues.set(id, cur);
        if (id === 'model' && Array.isArray(opt.options)) {
          for (const choice of opt.options) if (isObject(choice) && str(choice.value)) acpModelValues.add(str(choice.value)!);
        }
      }
    };

    const setConfigOption = async (configId: string, value: string, signal?: AbortSignal) => {
      if (!sessionId || !value || currentConfigValues.get(configId) === value) return;
      try {
        const res = await proc.request<Record<string, unknown>>('session/set_config_option', { sessionId, configId, value }, signal, 10_000);
        currentConfigValues.set(configId, value);
        recordSessionConfigOptions(res);
      } catch (error) {
        console.warn(`[agy] session/set_config_option(${configId}=${value}) failed:`, error instanceof Error ? error.message : String(error));
      }
    };

    const applyConfigOptions = async (patch: { model?: string; effort?: string; permissionMode?: PermissionMode }, signal?: AbortSignal) => {
      if (!sessionId) return;
      if (patch.model !== undefined) currentModel = patch.model;
      if (patch.effort !== undefined) currentEffort = patch.effort;
      if (patch.permissionMode !== undefined) currentPermissionMode = patch.permissionMode;
      if (patch.model !== undefined || (patch.effort !== undefined && currentModel && acpModelValues.size > 0 && !acpModelValues.has(currentModel))) {
        let modelValue = currentModel;
        if (modelValue && acpModelValues.size > 0 && !acpModelValues.has(modelValue)) {
          const candidate = currentEffort ? `${modelValue}-${currentEffort}` : undefined;
          if (candidate && acpModelValues.has(candidate)) modelValue = candidate;
        }
        if (modelValue) await setConfigOption('model', modelValue, signal);
      }
      if (patch.effort) await setConfigOption('thought_level', patch.effort, signal);
      if (patch.permissionMode) await setConfigOption('mode', mapAgyPermissionMode(patch.permissionMode), signal);
    };

    const sessionMeta = options.systemPromptAppend ? { _meta: { antigravity: { systemPrompt: { append: options.systemPromptAppend } } } } : {};
    try {
      await proc.request('initialize', { protocolVersion: 1, clientInfo: { name: 'geode-code-mode', version: '2.0.0' }, clientCapabilities: {} }, options.signal, 15_000);
      const sessionRes = sessionId
        ? await proc.request<Record<string, unknown>>('session/load', { sessionId, cwd: options.cwd, mcpServers: acpMcpServers, ...sessionMeta }, options.signal, 20_000)
        : await proc.request<Record<string, unknown>>('session/new', { cwd: options.cwd, mcpServers: acpMcpServers, ...sessionMeta }, options.signal, 20_000);
      if (!sessionId && isObject(sessionRes) && str(sessionRes.sessionId)) sessionId = str(sessionRes.sessionId)!;
      recordSessionConfigOptions(sessionRes);
      await applyConfigOptions({ model: options.model || undefined, effort: options.effort || undefined, permissionMode: options.permissionMode }, options.signal);
    } catch (error) {
      await proc.close();
      throw error;
    }

    return {
      harness: 'agy',
      supportsSteer: false,
      get nativeSessionId() { return sessionId || undefined; },
      async sendTurn(input: TurnInput, onEvent: (event: NormalizedAdapterEvent) => void, signal: AbortSignal): Promise<void> {
        activeEmit = onEvent;
        if (sessionId) onEvent({ type: 'session', sessionId });
        const promptBlocks = await buildAttachmentBlocks(input.text, input.attachments, (att, data) => ({ type: 'image', mimeType: att.mime, data }));
        const onAbort = () => { if (sessionId) void proc.notify('session/cancel', { sessionId }).catch(() => {}); };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          const result = await proc.request<Record<string, unknown>>('session/prompt', { sessionId, prompt: promptBlocks }, signal, 0);
          if (isObject(result) && isObject(result.usage)) onEvent({ type: 'usage', usage: extractAgyUsage(result.usage) });
          onEvent({ type: 'turn_done', status: isObject(result) && str(result.stopReason) === 'cancelled' ? 'stopped' : 'completed' });
        } finally {
          signal.removeEventListener('abort', onAbort);
          activeEmit = undefined;
        }
      },
      updateConfig: patch => applyConfigOptions(patch),
      async resolveRequest(requestId: string, response: PendingRequestResponse): Promise<void> {
        const entry = pendingPermissions.get(requestId);
        if (!entry) return;
        pendingPermissions.delete(requestId);
        if (response.kind !== 'approval') { entry.resolve(CANCELLED_OUTCOME); return; }
        if (response.decision === 'deny') {
          entry.resolve(selectOption(entry.options.find(o => o.kind === 'reject_once' || o.kind === 'reject_always')));
        } else {
          const wanted = response.decision === 'allow_session' ? 'allow_always' : 'allow_once';
          entry.resolve(selectOption(entry.options.find(o => o.kind === wanted) ?? entry.options.find(o => o.kind === 'allow_once' || o.kind === 'allow_always') ?? entry.options[0]));
        }
      },
      async cancelTurn(): Promise<void> {
        drainPending(pendingPermissions, e => e.resolve(CANCELLED_OUTCOME));
        if (sessionId) await proc.notify('session/cancel', { sessionId }).catch(() => {});
      },
      async close(): Promise<void> {
        drainPending(pendingPermissions, e => e.resolve(CANCELLED_OUTCOME));
        await proc.close();
      },
    };
  },
};
