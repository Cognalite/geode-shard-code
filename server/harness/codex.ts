// Codex adapter: `codex exec --json` and `codex exec resume` (verified against codex-cli 0.164.0).
import { scrubEnv } from './env';
import { capture, isObject, num, resolveBinary, str, streamJsonl } from './run';
import { RunState, refused, settle } from './state';
import { startProgram } from '@geode/shard-sdk/server';
import { EFFORTS, PERMISSION_PROFILES, emptyUsage, type DetectOptions, type Detection, type FileKind, type HarnessAdapter, type RateLimitReport, type RunError, type RunOptions, type RunResult, type RunStatus } from './types';

const NAME = 'Codex';
// TOML literal strings avoid double quotes in argv, which Windows .cmd shims refuse.
const toml = (value: string | boolean) => typeof value === 'boolean' ? String(value) : value.includes("'") ? JSON.stringify(value) : `'${value}'`;

/** CLI arguments for one run; `-` reads the prompt from stdin. */
export function codexArgs(options: RunOptions): string[] {
  const permission = options.permission || PERMISSION_PROFILES.codex[0];
  const args = options.resume ? ['exec', 'resume', '--json'] : ['exec', '--json'];
  // Pin the built-in OpenAI provider so a config.toml provider cannot route the run to API billing (D7).
  args.push('-c', `model_provider=${toml('openai')}`, '--skip-git-repo-check', '--ignore-rules');
  if (permission === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
  else {
    args.push('-c', `sandbox_mode=${toml(permission)}`, '-c', `approval_policy=${toml('never')}`);
    if (permission === 'workspace-write') args.push('-c', `sandbox_workspace_write.network_access=${toml(options.network === true)}`);
  }
  if (options.model) args.push('-m', options.model);
  if (options.effort) args.push('-c', `model_reasoning_effort=${toml(options.effort)}`);
  if (options.resume) args.push(options.resume);
  args.push('-');
  return args;
}

function validate(options: RunOptions): RunError | undefined {
  if (options.permission && !(PERMISSION_PROFILES.codex as readonly string[]).includes(options.permission)) return { code: 'invalid_options', message: `Unknown Codex permission profile: ${options.permission}` };
  if (options.effort && !(EFFORTS.codex as readonly string[]).includes(options.effort)) return { code: 'invalid_options', message: `Codex effort must be one of ${EFFORTS.codex.join(', ')}.` };
  if (options.model && !/^[\w.:\-/]+$/.test(options.model)) return { code: 'invalid_options', message: `Invalid Codex model name: ${options.model}` };
  if (options.resume && !/^[\w-]+$/.test(options.resume)) return { code: 'invalid_options', message: 'Invalid Codex session id.' };
  if (!options.prompt.trim()) return { code: 'invalid_options', message: 'The delegation prompt is empty.' };
}

/** Maps `codex login status` output (written to stderr) to an auth mode. */
export function codexAuth(output: string, code: number | null): Detection['auth'] {
  if (/logged in using chatgpt/i.test(output)) return { mode: 'plan', detail: 'ChatGPT' };
  if (/api key/i.test(output)) return { mode: 'api-key', detail: 'API key' };
  if (/not logged in/i.test(output) || code === 1) return { mode: 'signed-out' };
  return { mode: 'unknown', ...(output.trim() ? { detail: output.trim().split('\n').at(-1)!.slice(0, 200) } : {}) };
}

export async function detectCodex(options: DetectOptions = {}): Promise<Detection> {
  const base = { harness: 'codex' as const, name: NAME };
  const env = scrubEnv('codex', options.env);
  let path: string;
  try { path = resolveBinary('codex', options.binaryPath, env); }
  catch (error) { return { ...base, installed: false, auth: { mode: 'unknown' }, usable: false, problem: (error as Error).message }; }
  try {
    const version = await capture(path, ['--version'], { env, timeoutMs: 15_000, signal: options.signal });
    const parsed = /(\d+\.\d+\.\d+[\w.-]*)/.exec(version.stdout);
    if (version.code !== 0 || !parsed) return { ...base, installed: true, path, auth: { mode: 'unknown' }, usable: false, problem: `codex --version failed${version.timedOut ? ' (timed out)' : ''}.` };
    const status = await capture(path, ['login', 'status'], { env, timeoutMs: 20_000, signal: options.signal });
    // Warnings share stderr with the status line; only the status wording matters.
    const auth = codexAuth(`${status.stdout}\n${status.stderr}`, status.code);
    const usable = auth.mode === 'plan';
    return {
      ...base, installed: true, path, version: parsed[1], auth, usable,
      ...(usable ? {} : { problem: auth.mode === 'api-key' ? 'Codex is signed in with an API key; Code Mode delegates only with ChatGPT sign-in. Run `codex login` with your ChatGPT account.' : auth.mode === 'signed-out' ? 'Codex is not signed in. Run `codex login` with your ChatGPT account.' : 'Codex sign-in could not be confirmed as ChatGPT.' }),
    };
  } catch (error) {
    return { ...base, installed: true, path, auth: { mode: 'unknown' }, usable: false, problem: `Codex could not be checked: ${(error as Error).message}` };
  }
}

const fileKind = (kind: unknown): FileKind | undefined => kind === 'add' ? 'add' : kind === 'delete' ? 'delete' : kind === 'update' || kind === 'modify' ? 'modify' : undefined;

export async function runCodex(options: RunOptions): Promise<RunResult> {
  const invalid = validate(options);
  if (invalid) return refused('codex', options, invalid);
  const detection = await detectCodex({ binaryPath: options.binaryPath, env: options.env, signal: options.signal });
  if (options.signal?.aborted) return refused('codex', options, { code: 'cancelled', message: 'The delegation was stopped before it started.' });
  if (!detection.usable || !detection.path) return refused('codex', options, { code: detection.auth.mode === 'api-key' ? 'billing_api_key' : 'harness_unavailable', message: detection.problem ?? 'Codex is unavailable.' });
  const state = new RunState('codex', options);
  if (options.resume) state.session(options.resume);
  state.billing = 'ChatGPT sign-in (codex login status)';
  const usage = emptyUsage();
  let turns = 0, lastError: string | undefined;
  let decided: { status: RunStatus; error?: RunError } | undefined;
  // Plan windows are not in the exec stream. Ask the CLI alongside the run so the result never waits for it;
  // a report that is not ready when the run ends is dropped (the usage indicator refreshes separately).
  let planReports: RateLimitReport[] | undefined;
  const planStop = new AbortController();
  const planSignal = options.signal ? AbortSignal.any([options.signal, planStop.signal]) : planStop.signal;
  const planQuery = codexPlanUsage({ binaryPath: detection.path, env: options.env, signal: planSignal }).then(reports => { planReports = reports; }, () => {});
  const outcome = await streamJsonl(detection.path, codexArgs(options), {
    cwd: options.cwd, env: scrubEnv('codex', options.env), stdin: options.prompt, signal: options.signal,
    onObject(event) {
      const type = str(event.type);
      if (type === 'thread.started' && str(event.thread_id)) state.session(str(event.thread_id)!);
      else if (type === 'turn.started') decided = undefined;
      else if (type === 'turn.completed') {
        const reported = isObject(event.usage) ? event.usage : {};
        const cached = num(reported.cached_input_tokens);
        usage.inputTokens += Math.max(0, num(reported.input_tokens) - cached);
        usage.cacheReadTokens += cached;
        usage.cacheWriteTokens += num(reported.cache_write_input_tokens);
        usage.outputTokens += num(reported.output_tokens);
        usage.reasoningTokens += num(reported.reasoning_output_tokens);
        usage.turns = ++turns;
        state.setUsage({ ...usage });
        decided = { status: 'completed' };
      } else if (type === 'turn.failed') {
        const message = isObject(event.error) ? str(event.error.message) : undefined;
        decided = { status: 'failed', error: { code: 'harness_error', message: codexMessage(message ?? lastError ?? 'Codex reported a failed turn.') } };
      } else if (type === 'error') {
        lastError = str(event.message);
      } else if ((type === 'item.started' || type === 'item.completed') && isObject(event.item)) {
        const item = event.item;
        if (item.type === 'agent_message' && type === 'item.completed' && str(item.text)) {
          state.finalText = str(item.text)!;
          state.progress(str(item.text)!);
        } else if (item.type === 'command_execution' && type === 'item.started') state.progress(`Running: ${str(item.command) ?? ''}`);
        else if (item.type === 'file_change' && Array.isArray(item.changes)) {
          for (const change of item.changes) {
            if (!isObject(change) || !str(change.path)) continue;
            if (type === 'item.completed' && item.status !== 'failed') state.file(str(change.path)!, fileKind(change.kind));
            else if (type === 'item.started') state.progress(`Editing ${str(change.path)}`);
          }
        } else if (item.type === 'mcp_tool_call' && type === 'item.started') state.progress(`Tool: ${str(item.server) ?? ''} ${str(item.tool) ?? ''}`);
        else if (item.type === 'web_search' && type === 'item.started') state.progress(`Searching: ${str(item.query) ?? ''}`);
      }
    },
  });
  const result = settle(state, outcome, decided, NAME);
  // Nothing outlives the delegation: an unfinished plan query is stopped and reaped now.
  planStop.abort();
  await planQuery;
  if (options.signal?.aborted && result.status !== 'refused') return state.result('cancelled', outcome, { code: 'cancelled', message: `The ${NAME} delegation was stopped.` });
  if (result.status !== 'refused' && result.status !== 'cancelled' && planReports?.length) result.rateLimits = planReports;
  return result;
}

/** Codex wraps API errors as JSON text; surface the inner message. */
function codexMessage(message: string): string {
  try {
    const value = JSON.parse(message);
    if (isObject(value) && isObject(value.error) && str(value.error.message)) return str(value.error.message)!;
  } catch { /* plain text */ }
  return message;
}

/**
 * Current ChatGPT plan windows through `codex app-server` (`account/read`, `account/rateLimits/read`).
 * Returns [] when the account is not ChatGPT or the server cannot answer.
 */
export async function codexPlanUsage(options: DetectOptions = {}, timeoutMs = 15_000): Promise<RateLimitReport[]> {
  if (options.signal?.aborted) return [];
  const env = scrubEnv('codex', options.env);
  const path = resolveBinary('codex', options.binaryPath, env);
  const program = startProgram(path, ['app-server'], { cwd: process.cwd(), env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', graceMs: 500 });
  const responses = new Map<number, Record<string, unknown>>();
  let buffer = '';
  const done = new Promise<void>(resolve => {
    const consume = (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 4 * 1024 * 1024) buffer = buffer.slice(-1024 * 1024);
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const text = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        try {
          const value = JSON.parse(text);
          if (isObject(value) && typeof value.id === 'number') responses.set(value.id, value);
        } catch { /* notifications and logs */ }
        if (responses.has(2) && responses.has(3)) resolve();
      }
    };
    void (async () => {
      if (program.stdout) {
        const decoder = new TextDecoder();
        for await (const raw of program.stdout) consume(decoder.decode(raw, { stream: true }));
        const rest = decoder.decode();
        if (rest) consume(rest);
      }
    })().catch(() => {}).finally(() => resolve());
    void program.exited.then(() => resolve());
  });
  if (program.stderr) void (async () => { try { for await (const _ of program.stderr!) {} } catch {} })();
  const payload = [
    { id: 1, method: 'initialize', params: { clientInfo: { name: 'geode-code-mode', version: '1.0.0' } } },
    { method: 'initialized' },
    { id: 2, method: 'account/read', params: {} },
    { id: 3, method: 'account/rateLimits/read' },
  ].map(value => `${JSON.stringify(value)}\n`).join('');
  if (program.stdin) void Promise.resolve().then(async () => { try { await program.stdin!.write(payload); await program.stdin!.flush(); } catch {} });
  const abort = () => void program.stop(500);
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  try {
    await Promise.race([done, Bun.sleep(timeoutMs)]);
  } finally {
    options.signal?.removeEventListener('abort', abort);
    try { await program.stdin?.end(); } catch {}
    await program.stop(500);
  }
  const account = responses.get(2)?.result;
  if (!isObject(account) || !isObject(account.account) || account.account.type !== 'chatgpt') return [];
  return codexRateLimits(responses.get(3)?.result);
}

export function codexRateLimits(result: unknown): RateLimitReport[] {
  if (!isObject(result) || !isObject(result.rateLimits)) return [];
  const limits = result.rateLimits, reports: RateLimitReport[] = [];
  for (const window of ['primary', 'secondary'] as const) {
    const value = limits[window];
    if (!isObject(value)) continue;
    reports.push({
      harness: 'codex', window,
      ...(typeof value.windowDurationMins === 'number' ? { windowMinutes: value.windowDurationMins } : {}),
      ...(typeof value.usedPercent === 'number' ? { usedPercent: value.usedPercent } : {}),
      ...(typeof value.resetsAt === 'number' ? { resetsAt: value.resetsAt } : {}),
      ...(str(limits.rateLimitReachedType) ? { status: str(limits.rateLimitReachedType) } : { status: 'allowed' }),
    });
  }
  return reports;
}

export const codexAdapter: HarnessAdapter = {
  id: 'codex', name: NAME,
  detect: detectCodex,
  run: runCodex,
  planUsage: options => codexPlanUsage(options).catch(() => []),
};
