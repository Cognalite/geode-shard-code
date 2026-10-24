// pi adapter: `pi -p --mode json` on the ChatGPT (`openai-codex`) provider (verified against pi 0.85.1).
import { scrubEnv } from './env';
import { capture, isObject, num, resolveBinary, str, streamJsonl } from './run';
import { RunState, refused, settle } from './state';
import { EFFORTS, PERMISSION_PROFILES, emptyUsage, type DetectOptions, type Detection, type HarnessAdapter, type RunError, type RunOptions, type RunResult, type RunStatus } from './types';

const NAME = 'pi';
/** ChatGPT sign-in is pi's `openai-codex` OAuth provider; every run is pinned to it (D7). */
export const PI_PROVIDER = 'openai-codex';
const READ_ONLY_TOOLS = 'read,grep,find,ls';
const WRITE_TOOLS = new Set(['write', 'edit']);

/** CLI arguments for one run; print mode reads the prompt from stdin. */
export function piArgs(options: RunOptions): string[] {
  const args = ['-p', '--mode', 'json', '--provider', PI_PROVIDER];
  if (options.model) args.push('--model', options.model);
  if (options.effort) args.push('--thinking', options.effort);
  if (options.resume) args.push('--session', options.resume);
  if ((options.permission || PERMISSION_PROFILES.pi[0]) === 'read-only') args.push('--tools', READ_ONLY_TOOLS);
  return args;
}

function validate(options: RunOptions): RunError | undefined {
  if (options.permission && !(PERMISSION_PROFILES.pi as readonly string[]).includes(options.permission)) return { code: 'invalid_options', message: `Unknown pi permission profile: ${options.permission}` };
  if (options.effort && !(EFFORTS.pi as readonly string[]).includes(options.effort)) return { code: 'invalid_options', message: `pi thinking level must be one of ${EFFORTS.pi.join(', ')}.` };
  // Provider prefixes would bypass the pinned ChatGPT provider.
  if (options.model && (!/^[\w.:\-]+$/.test(options.model) || options.model.includes('/'))) return { code: 'invalid_options', message: `Invalid pi model name (no provider prefix): ${options.model}` };
  if (options.resume && !/^[\w-]+$/.test(options.resume)) return { code: 'invalid_options', message: 'Invalid pi session id.' };
  if (!options.prompt.trim()) return { code: 'invalid_options', message: 'The delegation prompt is empty.' };
}

/** Maps `pi auth check --provider openai-codex --json` to an auth mode. */
export function piAuth(stdout: string): Detection['auth'] {
  let value: unknown;
  try { value = JSON.parse(stdout.trim().split('\n').at(-1) ?? ''); } catch { return { mode: 'unknown', detail: 'unreadable auth check' }; }
  if (!isObject(value)) return { mode: 'unknown' };
  if (value.status !== 'ready') return { mode: 'signed-out', ...(str(value.reason) ? { detail: str(value.reason) } : {}) };
  if (value.authType === 'oauth') return { mode: 'plan', detail: 'ChatGPT' };
  if (value.authType === 'api_key') return { mode: 'api-key', detail: 'API key' };
  return { mode: 'unknown', ...(str(value.authType) ? { detail: str(value.authType) } : {}) };
}

export async function detectPi(options: DetectOptions = {}): Promise<Detection> {
  const base = { harness: 'pi' as const, name: NAME };
  const env = scrubEnv('pi', options.env);
  let path: string;
  try { path = resolveBinary('pi', options.binaryPath, env); }
  catch (error) { return { ...base, installed: false, auth: { mode: 'unknown' }, usable: false, problem: (error as Error).message }; }
  try {
    const version = await capture(path, ['--version'], { env, timeoutMs: 20_000, signal: options.signal });
    const parsed = /(\d+\.\d+\.\d+[\w.-]*)/.exec(`${version.stdout}\n${version.stderr}`);
    if (version.code !== 0 || !parsed) return { ...base, installed: true, path, auth: { mode: 'unknown' }, usable: false, problem: `pi --version failed${version.timedOut ? ' (timed out)' : ''}.` };
    // --no-refresh: detection never rewrites the owner's OAuth credentials.
    const status = await capture(path, ['auth', 'check', '--provider', PI_PROVIDER, '--json', '--no-refresh'], { env, timeoutMs: 20_000, signal: options.signal });
    const auth = piAuth(status.stdout);
    const usable = auth.mode === 'plan';
    return {
      ...base, installed: true, path, version: parsed[1], auth, usable,
      ...(usable ? {} : { problem: auth.mode === 'api-key' ? 'pi uses an API key for the ChatGPT provider; Code Mode delegates only with ChatGPT sign-in. Run `pi` and use /login with your ChatGPT account.' : auth.mode === 'signed-out' ? 'pi is not signed in to ChatGPT. Run `pi` and use /login with your ChatGPT account.' : 'pi sign-in could not be confirmed as ChatGPT.' }),
    };
  } catch (error) {
    return { ...base, installed: true, path, auth: { mode: 'unknown' }, usable: false, problem: `pi could not be checked: ${(error as Error).message}` };
  }
}

const text = (content: unknown) => Array.isArray(content) ? content.filter(block => isObject(block) && block.type === 'text').map(block => str((block as Record<string, unknown>).text) ?? '').join('') : '';

export async function runPi(options: RunOptions): Promise<RunResult> {
  const invalid = validate(options);
  if (invalid) return refused('pi', options, invalid);
  const detection = await detectPi({ binaryPath: options.binaryPath, env: options.env, signal: options.signal });
  if (options.signal?.aborted) return refused('pi', options, { code: 'cancelled', message: 'The delegation was stopped before it started.' });
  if (!detection.usable || !detection.path) return refused('pi', options, { code: detection.auth.mode === 'api-key' ? 'billing_api_key' : 'harness_unavailable', message: detection.problem ?? 'pi is unavailable.' });
  const state = new RunState('pi', options);
  if (options.resume) state.session(options.resume);
  state.billing = `ChatGPT sign-in (${PI_PROVIDER} OAuth)`;
  const usage = emptyUsage();
  let turns = 0, cost = 0, ended = false;
  let last: { stopReason?: string; error?: string } = {};
  const calls = new Map<string, { name: string; path?: string }>();
  const outcome = await streamJsonl(detection.path, piArgs(options), {
    cwd: options.cwd, env: scrubEnv('pi', options.env), stdin: options.prompt, signal: options.signal,
    onObject(event, control) {
      const type = str(event.type);
      if (type === 'session' && str(event.id)) state.session(str(event.id)!);
      else if (type === 'message_end' && isObject(event.message) && event.message.role === 'assistant') {
        const message = event.message;
        if (str(message.provider) && message.provider !== PI_PROVIDER) {
          control.halt('refused', { code: 'billing_provider', message: `pi answered through provider ${str(message.provider)}; Code Mode delegates only through ChatGPT sign-in.` });
          return;
        }
        const reported = isObject(message.usage) ? message.usage : {};
        usage.inputTokens += num(reported.input);
        usage.outputTokens += num(reported.output);
        usage.cacheReadTokens += num(reported.cacheRead);
        usage.cacheWriteTokens += num(reported.cacheWrite);
        usage.reasoningTokens += num(reported.reasoning);
        cost += isObject(reported.cost) ? num(reported.cost.total) : 0;
        usage.turns = ++turns;
        state.setUsage({ ...usage, costUsd: cost });
        const reply = text(message.content);
        if (reply.trim()) { state.finalText = reply; state.progress(reply); }
        last = { ...(str(message.stopReason) ? { stopReason: str(message.stopReason) } : {}), ...(str(message.errorMessage) ? { error: str(message.errorMessage) } : {}) };
      } else if (type === 'tool_execution_start' && str(event.toolCallId)) {
        const args = isObject(event.args) ? event.args : {};
        const name = str(event.toolName) ?? 'tool';
        calls.set(str(event.toolCallId)!, { name, ...(str(args.path) ? { path: str(args.path) } : {}) });
        state.progress(`${name}${str(args.path) ?? str(args.command) ? `: ${str(args.path) ?? str(args.command)}` : ''}`);
      } else if (type === 'tool_execution_end' && str(event.toolCallId)) {
        const call = calls.get(str(event.toolCallId)!);
        calls.delete(str(event.toolCallId)!);
        if (call?.path && WRITE_TOOLS.has(call.name) && event.isError !== true) state.file(call.path, call.name === 'edit' ? 'modify' : undefined);
      } else if (type === 'agent_end') ended = true;
    },
  });
  // pi exits 0 even when the model call failed; the last assistant message decides.
  let decided: { status: RunStatus; error?: RunError } | undefined;
  if (last.stopReason === 'error') decided = { status: 'failed', error: { code: 'harness_error', message: last.error ?? 'pi reported an error.' } };
  else if (last.stopReason === 'aborted') decided = { status: 'failed', error: { code: 'harness_aborted', message: 'pi aborted the run.' } };
  else if (ended && outcome.exitCode === 0) decided = { status: 'completed' };
  return settle(state, outcome, decided, NAME);
}

export const piAdapter: HarnessAdapter = {
  id: 'pi', name: NAME,
  detect: detectPi,
  run: runPi,
};
