// pi adapter: `pi -p --mode json` with the owner's configured providers (runs verified against pi 0.85.1; detection against 1.6.0).
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { scrubEnv } from './env';
import { capture, isObject, num, resolveBinary, str, streamJsonl } from './run';
import { RunState, refused, settle } from './state';
import { EFFORTS, PERMISSION_PROFILES, authenticated, emptyUsage, type DetectOptions, type Detection, type HarnessAdapter, type RunError, type RunOptions, type RunResult, type RunStatus } from './types';

const NAME = 'pi';
const READ_ONLY_TOOLS = 'read,grep,find,ls';
// Headless runs skip startup network checks, project-local files and discovered extensions, skills, templates and themes.
const DISCOVERY_ARGS = ['--offline', '--no-approve', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes'];
const WRITE_TOOLS = new Set(['write', 'edit']);

/** CLI arguments for one run; print mode reads the prompt from stdin. */
export function piArgs(options: RunOptions): string[] {
  const args = ['-p', '--mode', 'json', ...DISCOVERY_ARGS];
  if (options.model) args.push('--model', options.model);
  if (options.effort) args.push('--thinking', options.effort);
  if (options.resume) args.push('--session', options.resume);
  if ((options.permission || PERMISSION_PROFILES.pi[0]) === 'read-only') args.push('--tools', READ_ONLY_TOOLS);
  return args;
}

export function validatePi(options: RunOptions): RunError | undefined {
  if (options.permission && !(PERMISSION_PROFILES.pi as readonly string[]).includes(options.permission)) return { code: 'invalid_options', message: `Unknown pi permission profile: ${options.permission}` };
  if (options.effort && !(EFFORTS.pi as readonly string[]).includes(options.effort)) return { code: 'invalid_options', message: `pi thinking level must be one of ${EFFORTS.pi.join(', ')}.` };
  // `provider/model` picks a provider the owner configured in pi.
  if (options.model && !/^[\w.:\-/]+$/.test(options.model)) return { code: 'invalid_options', message: `Invalid pi model name: ${options.model}` };
  if (options.resume && !/^[\w-]+$/.test(options.resume)) return { code: 'invalid_options', message: 'Invalid pi session id.' };
  if (!options.prompt.trim()) return { code: 'invalid_options', message: 'The delegation prompt is empty.' };
}

/** Maps `pi --list-models` to an auth mode: pi lists only models whose provider has credentials (OAuth, stored or environment key). */
export function piAuth(stdout: string, code: number | null): Detection['auth'] {
  if (/no models available/i.test(stdout)) return { mode: 'signed-out' };
  if (code === 0 && stdout.trim()) return { mode: 'signed-in' };
  return { mode: 'unknown', detail: 'unreadable model list' };
}

export async function detectPi(options: DetectOptions & { cwd?: string } = {}): Promise<Detection> {
  const base = { harness: 'pi' as const, name: NAME };
  const env = { ...scrubEnv('pi', options.env), PI_OFFLINE: '1' };
  let path: string;
  try { path = resolveBinary('pi', options.binaryPath, env); }
  catch (error) { return { ...base, installed: false, auth: { mode: 'unknown' }, usable: false, problem: (error as Error).message }; }
  try {
    const version = await capture(path, ['--version'], { cwd: options.cwd, env, timeoutMs: 20_000, signal: options.signal });
    const parsed = /(\d+\.\d+\.\d+[\w.-]*)/.exec(`${version.stdout}\n${version.stderr}`);
    if (version.code !== 0 || !parsed) return { ...base, installed: true, path, auth: { mode: 'unknown' }, usable: false, problem: `pi --version failed${version.timedOut ? ' (timed out)' : ''}.` };
    const listed = await capture(path, ['--list-models'], { cwd: options.cwd, env, timeoutMs: 20_000, signal: options.signal });
    const auth = piAuth(listed.stdout, listed.code);
    const usable = authenticated(auth.mode);
    return {
      ...base, installed: true, path, version: parsed[1], auth, usable,
      ...(usable ? {} : { problem: auth.mode === 'signed-out' ? 'pi has no signed-in provider. Run `pi` and use /login.' : 'pi sign-in could not be confirmed.' }),
    };
  } catch (error) {
    return { ...base, installed: true, path, auth: { mode: 'unknown' }, usable: false, problem: `pi could not be checked: ${(error as Error).message}` };
  }
}

const text = (content: unknown) => Array.isArray(content) ? content.filter(block => isObject(block) && block.type === 'text').map(block => str((block as Record<string, unknown>).text) ?? '').join('') : '';

export async function runPi(options: RunOptions): Promise<RunResult> {
  const invalid = validatePi(options);
  if (invalid) return refused('pi', options, invalid);
  const detection = await detectPi({ binaryPath: options.binaryPath, env: options.env, signal: options.signal, cwd: options.cwd });
  if (options.signal?.aborted) return refused('pi', options, { code: 'cancelled', message: 'The delegation was stopped before it started.' });
  if (!detection.usable || !detection.path) return refused('pi', options, { code: 'harness_unavailable', message: detection.problem ?? 'pi is unavailable.' });
  const env: Record<string, string> = { ...scrubEnv('pi', options.env), PI_OFFLINE: '1' };
  // Delegation sessions live apart from the owner's interactive ones, keyed by owner home and folder.
  const key = createHash('sha256').update(env.HOME ?? env.USERPROFILE ?? homedir()).update('\0').update(resolve(options.cwd)).digest('hex');
  const sessionDir = join(tmpdir(), `geode-code-pi-sessions-${key}`);
  try { mkdirSync(sessionDir, { recursive: true, mode: 0o700 }); }
  catch { return refused('pi', options, { code: 'harness_unavailable', message: 'pi could not prepare its session folder.' }); }
  const state = new RunState('pi', options);
  if (options.resume) state.session(options.resume);
  const usage = emptyUsage();
  let turns = 0, cost = 0, ended = false;
  let last: { stopReason?: string; error?: string } = {};
  const calls = new Map<string, { name: string; path?: string }>();
  const outcome = await streamJsonl(detection.path, [...piArgs(options), '--session-dir', sessionDir], {
    cwd: options.cwd, env, stdin: options.prompt, signal: options.signal,
    onObject(event) {
      const type = str(event.type);
      if (type === 'session' && str(event.id)) state.session(str(event.id)!);
      else if (type === 'message_end' && isObject(event.message) && event.message.role === 'assistant') {
        const message = event.message;
        ended = false;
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
      // agent_end repeats the entire transcript and may exceed the JSONL bound. The final turn
      // already provides a bounded completion signal; tool-use turns must not count as terminal.
      else if (type === 'turn_end' && last.stopReason === 'stop') ended = true;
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
  validate: validatePi,
  run: runPi,
};
