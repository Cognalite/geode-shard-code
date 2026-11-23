// Claude Code adapter: `claude -p --output-format stream-json --verbose` (verified against 2.1.310).
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { temporaryFolder } from '@geode/shard-sdk/server';
import { scrubEnv } from './env';
import { capture, isObject, num, resolveBinary, str, streamJsonl } from './run';
import { RunState, refused, settle } from './state';
import { EFFORTS, PERMISSION_PROFILES, type DetectOptions, type Detection, type FileKind, type HarnessAdapter, type RunError, type RunOptions, type RunResult, type RunStatus } from './types';

const NAME = 'Claude Code';
const WRITE_TOOLS: Record<string, string> = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };
const SETTINGS_ARGS = ['--setting-sources', ''];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** CLI arguments for one run; the prompt goes to stdin. */
export function claudeArgs(options: RunOptions, sessionId: string, mcpConfig = '{"mcpServers":{}}'): string[] {
  const permission = options.permission || PERMISSION_PROFILES.claude[0];
  // Clean launch: no personal MCP servers or claude.ai connectors, Chrome, skills/commands or other customizations, so
  // a delegation costs and behaves like running Claude Code on the task directly (and billing stays predictable).
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', permission, ...SETTINGS_ARGS,
    '--safe-mode', '--strict-mcp-config', '--mcp-config', mcpConfig, '--no-chrome', '--disable-slash-commands'];
  // Harness prompts are never bridged into Geode (D8): tighter profiles deny instead of waiting.
  if (permission !== 'bypassPermissions') args.push('--permission-prompts', 'none');
  if (options.model) args.push('--model', options.model);
  if (options.effort) args.push('--effort', options.effort);
  if (options.resume) args.push('--resume', options.resume);
  else args.push('--session-id', sessionId);
  return args;
}

function validate(options: RunOptions): RunError | undefined {
  if (options.permission && !(PERMISSION_PROFILES.claude as readonly string[]).includes(options.permission)) return { code: 'invalid_options', message: `Unknown Claude Code permission profile: ${options.permission}` };
  if (options.effort && !(EFFORTS.claude as readonly string[]).includes(options.effort)) return { code: 'invalid_options', message: `Claude Code effort must be one of ${EFFORTS.claude.join(', ')}.` };
  if (options.model && !/^[\w.:\-[\]/]+$/.test(options.model)) return { code: 'invalid_options', message: `Invalid Claude Code model name: ${options.model}` };
  if (options.resume && !UUID.test(options.resume)) return { code: 'invalid_options', message: 'A Claude Code session id is a UUID.' };
  if (!options.prompt.trim()) return { code: 'invalid_options', message: 'The delegation prompt is empty.' };
}

export async function detectClaude(options: DetectOptions & { cwd?: string } = {}): Promise<Detection> {
  const base = { harness: 'claude' as const, name: NAME };
  const env = scrubEnv('claude', options.env);
  let path: string;
  try { path = resolveBinary('claude', options.binaryPath, env); }
  catch (error) { return { ...base, installed: false, auth: { mode: 'unknown' }, usable: false, problem: (error as Error).message }; }
  try {
    const version = await capture(path, ['--version'], { env, timeoutMs: 15_000, signal: options.signal });
    const parsed = /(\d+\.\d+\.\d+[\w.-]*)/.exec(version.stdout);
    if (version.code !== 0 || !parsed) return { ...base, installed: true, path, auth: { mode: 'unknown' }, usable: false, problem: `claude --version failed${version.timedOut ? ' (timed out)' : ''}.` };
    const status = await capture(path, [...SETTINGS_ARGS, 'auth', 'status', '--json'], { cwd: options.cwd, env, timeoutMs: 20_000, signal: options.signal });
    const auth = claudeAuth(status.stdout);
    const usable = status.code === 0 && auth.mode === 'plan';
    return {
      ...base, installed: true, path, version: parsed[1], auth, usable,
      ...(usable ? {} : { problem: auth.mode === 'unknown' ? 'Claude Code plan sign-in could not be confirmed.' : auth.mode === 'signed-out' ? 'Claude Code is not signed in. Run `claude auth login` with your Claude plan.' : `Claude Code is using ${auth.detail ?? 'API-key'} billing; Code Mode delegates only on your Claude plan.` }),
    };
  } catch (error) {
    return { ...base, installed: true, path, auth: { mode: 'unknown' }, usable: false, problem: `Claude Code could not be checked: ${(error as Error).message}` };
  }
}

/** Maps `claude auth status --json` to an auth mode. Runs require this preflight and the init/overage stream guards. */
export function claudeAuth(stdout: string): Detection['auth'] {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return { mode: 'unknown', detail: 'unreadable auth status' }; }
  if (!isObject(value)) return { mode: 'unknown' };
  if (value.loggedIn === false) return { mode: 'signed-out' };
  const provider = str(value.apiProvider), method = str(value.authMethod);
  if (provider && provider !== 'firstParty') return { mode: 'api-key', detail: provider };
  if (value.loggedIn === true && provider === 'firstParty' && method === 'claude.ai' && (value.apiKeySource == null || value.apiKeySource === 'none')) return { mode: 'plan', ...(str(value.subscriptionType) ? { detail: str(value.subscriptionType) } : {}) };
  if (method && /api.?key|console|helper/i.test(method)) return { mode: 'api-key', detail: method };
  return { mode: 'unknown', ...(method ? { detail: method } : {}) };
}

export async function runClaude(options: RunOptions): Promise<RunResult> {
  const invalid = validate(options);
  if (invalid) return refused('claude', options, invalid);
  const detection = await detectClaude({ binaryPath: options.binaryPath, env: options.env, signal: options.signal, cwd: options.cwd });
  if (options.signal?.aborted) return refused('claude', options, { code: 'cancelled', message: 'The delegation was stopped before it started.' });
  if (!detection.usable || !detection.path) return refused('claude', options, { code: detection.auth.mode === 'api-key' ? 'billing_api_key' : 'harness_unavailable', message: detection.problem ?? 'Claude Code is unavailable.' });
  const state = new RunState('claude', options);
  const sessionId = options.resume ?? randomUUID();
  state.session(sessionId);
  const pendingWrites = new Map<string, { path: string; kind?: FileKind }>();
  let initSeen = false;
  let decided: { status: RunStatus; error?: RunError } | undefined;
  let limit: RunError | undefined;
  let mcpDir: string | undefined;
  try {
    // Pass the empty MCP config by file so Windows .cmd shims never see double quotes in argv.
    mcpDir = await temporaryFolder('geode-code-claude-');
    const mcpConfig = join(mcpDir, 'mcp.json');
    writeFileSync(mcpConfig, '{"mcpServers":{}}');
    const outcome = await streamJsonl(detection.path, claudeArgs(options, sessionId, mcpConfig), {
    cwd: options.cwd, env: scrubEnv('claude', options.env), stdin: options.prompt, signal: options.signal,
    onObject(event, control) {
      const type = str(event.type);
      if (type === 'system' && event.subtype === 'init') {
        initSeen = true;
        if (str(event.session_id)) state.session(str(event.session_id)!);
        // The preflight verifies stored plan auth; init must independently report no API key.
        if (event.apiKeySource === 'none') state.billing = 'Claude plan (init apiKeySource: none)';
        else {
          control.halt('refused', { code: 'billing_api_key', message: `Claude Code reported API-key billing (apiKeySource: ${JSON.stringify(event.apiKeySource ?? null)}); Code Mode delegates only on your Claude plan. Remove the API key or apiKeyHelper from its configuration.` });
        }
        return;
      }
      if (type === 'system') return;
      if (!initSeen) {
        control.halt('refused', { code: 'billing_unverified', message: 'Claude Code started work before reporting its billing source; the delegation was stopped.' });
        return;
      }
      if (type === 'rate_limit_event' && isObject(event.rate_limit_info)) {
        const info = event.rate_limit_info;
        const usingOverage = info.isUsingOverage === true;
        const windows = isObject(info.unifiedWindows) ? info.unifiedWindows : {};
        for (const [window, value] of Object.entries(windows)) {
          if (!isObject(value)) continue;
          state.rateLimit({
            harness: 'claude', window, usingOverage,
            ...(typeof value.utilization === 'number' ? { usedPercent: Math.round(value.utilization * 1000) / 10 } : {}),
            ...(typeof value.resetsAt === 'number' ? { resetsAt: value.resetsAt } : {}),
            ...(str(value.status) ? { status: str(value.status) } : {}),
          });
        }
        if (!Object.keys(windows).length && str(info.rateLimitType)) {
          state.rateLimit({ harness: 'claude', window: str(info.rateLimitType)!, usingOverage, ...(typeof info.resetsAt === 'number' ? { resetsAt: info.resetsAt } : {}), ...(str(info.status) ? { status: str(info.status) } : {}) });
        }
        if (usingOverage) {
          control.halt('stopped', { code: 'billing_overage', message: 'Claude Code switched to overage (extra usage beyond your plan); the delegation was stopped. It can resume once your plan window resets.', ...(typeof info.resetsAt === 'number' ? { resetsAt: info.resetsAt } : {}) });
        } else if (info.status === 'rejected') {
          limit = { code: 'plan_limit', message: 'Your Claude plan limit was reached.', ...(typeof info.resetsAt === 'number' ? { resetsAt: info.resetsAt } : {}) };
        }
        return;
      }
      if (type === 'assistant' && isObject(event.message) && Array.isArray(event.message.content)) {
        for (const block of event.message.content) {
          if (!isObject(block)) continue;
          if (block.type === 'text' && str(block.text)?.trim()) {
            if (event.parent_tool_use_id == null) state.finalText = str(block.text)!;
            state.progress(str(block.text)!);
          } else if (block.type === 'tool_use' && str(block.name)) {
            const input = isObject(block.input) ? block.input : {};
            const field = WRITE_TOOLS[str(block.name)!];
            const target = field ? str(input[field]) : undefined;
            if (target && str(block.id)) pendingWrites.set(str(block.id)!, { path: target, kind: block.name === 'Write' ? undefined : 'modify' });
            const detail = target ?? str(input.command) ?? str(input.pattern) ?? str(input.description) ?? str(input.file_path) ?? '';
            state.progress(`${block.name}${detail ? `: ${detail}` : ''}`);
          }
        }
        return;
      }
      if (type === 'user' && isObject(event.message) && Array.isArray(event.message.content)) {
        for (const block of event.message.content) {
          if (!isObject(block) || block.type !== 'tool_result' || !str(block.tool_use_id)) continue;
          const id = str(block.tool_use_id)!;
          const write = pendingWrites.get(id);
          pendingWrites.delete(id);
          if (write && block.is_error !== true) state.file(write.path, write.kind);
        }
        return;
      }
      if (type === 'result') {
        if (str(event.session_id)) state.session(str(event.session_id)!);
        const usage = isObject(event.usage) ? event.usage : {};
        state.setUsage({
          inputTokens: num(usage.input_tokens), outputTokens: num(usage.output_tokens),
          cacheReadTokens: num(usage.cache_read_input_tokens), cacheWriteTokens: num(usage.cache_creation_input_tokens),
          reasoningTokens: isObject(usage.output_tokens_details) ? num(usage.output_tokens_details.thinking_tokens) : 0,
          ...(typeof event.total_cost_usd === 'number' ? { costUsd: event.total_cost_usd } : {}),
          ...(typeof event.num_turns === 'number' ? { turns: event.num_turns } : {}),
        });
        const text = str(event.result);
        if (text !== undefined) state.finalText = text;
        if (event.is_error === true || event.subtype !== 'success') {
          const message = text?.trim() || (Array.isArray(event.errors) ? event.errors.map(String).join('\n') : '') || `Claude Code ended with ${String(event.subtype)}.`;
          decided = { status: 'failed', error: limit ?? { code: str(event.subtype) === 'success' ? 'harness_error' : str(event.subtype) ?? 'harness_error', message } };
        } else {
          decided = { status: 'completed' };
        }
      }
    },
  });
    return settle(state, outcome, decided ?? (limit ? { status: 'failed', error: limit } : undefined), NAME);
  } finally {
    if (mcpDir) rmSync(mcpDir, { recursive: true, force: true });
  }
}

export const claudeAdapter: HarnessAdapter = {
  id: 'claude', name: NAME,
  detect: detectClaude,
  run: runClaude,
};
