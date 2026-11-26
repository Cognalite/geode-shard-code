// Antigravity adapter: `agy --output-format stream-json --print=<prompt>` (verified against agy 1.5.16).
import { scrubEnv } from './env';
import { capture, isObject, num, resolveBinary, str, streamJsonl } from './run';
import { RunState, refused, settle } from './state';
import { EFFORTS, PERMISSION_PROFILES, emptyUsage, type DetectOptions, type Detection, type FileKind, type HarnessAdapter, type RunError, type RunOptions, type RunResult, type RunStatus } from './types';

const NAME = 'Antigravity';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** agy 1.5.16 takes the print-mode prompt only as an argument, and a Windows command line holds 32,767 characters. */
export const MAX_AGY_PROMPT = 30_000;
// Write tools as the stream names them; their `Path` parameter is the file. Other edits are observed through git.
const WRITE_TOOLS: Record<string, FileKind | undefined> = { write_file: undefined, write_to_file: undefined, replace_file_content: 'modify', multi_replace_file_content: 'modify', sed_file: 'modify', notebook_edit: 'modify' };

/** CLI arguments for one run; the prompt is attached to `--print` so a leading dash cannot read as a flag. */
export function agyArgs(options: RunOptions): string[] {
  const permission = options.permission || PERMISSION_PROFILES.agy[0];
  const args = ['--output-format', 'stream-json', '--disable-slash-commands'];
  args.push(...(permission === 'dangerously-skip-permissions' ? ['--dangerously-skip-permissions'] : ['--mode', permission]));
  if (options.model) args.push('--model', options.model);
  if (options.effort) args.push('--effort', options.effort);
  if (options.resume) args.push('--resume', options.resume);
  args.push(`--print=${options.prompt}`);
  return args;
}

export function validateAgy(options: RunOptions): RunError | undefined {
  if (options.permission && !(PERMISSION_PROFILES.agy as readonly string[]).includes(options.permission)) return { code: 'invalid_options', message: `Unknown Antigravity permission profile: ${options.permission}` };
  if (options.effort && !(EFFORTS.agy as readonly string[]).includes(options.effort)) return { code: 'invalid_options', message: `Antigravity effort must be one of ${EFFORTS.agy.join(', ')}.` };
  if (options.model && !/^[\w.:\-/]+$/.test(options.model)) return { code: 'invalid_options', message: `Invalid Antigravity model name: ${options.model}` };
  if (options.resume && !UUID.test(options.resume)) return { code: 'invalid_options', message: 'An Antigravity conversation id is a UUID.' };
  if (!options.prompt.trim()) return { code: 'invalid_options', message: 'The delegation prompt is empty.' };
  if (options.prompt.length > MAX_AGY_PROMPT) return { code: 'invalid_options', message: `Antigravity takes a brief of at most ${MAX_AGY_PROMPT} characters; point it at files instead of pasting them.` };
}

/** Maps `agy models` (`<id>\t<name>` lines; a sign-in request when signed out) to an auth mode and model ids. */
export function agyModels(output: string, code: number | null): { auth: Detection['auth']; models?: string[] } {
  if (/sign.?in|log.?in/i.test(output)) return { auth: { mode: 'signed-out' } };
  const models = output.split('\n').map(line => /^([\w.:\-/]+)\t/.exec(line.trim())?.[1]).filter((id): id is string => !!id);
  if (code === 0 && models.length) return { auth: { mode: 'signed-in' }, models };
  return { auth: { mode: 'unknown', ...(output.trim() ? { detail: output.trim().split('\n').at(-1)!.slice(0, 200) } : {}) } };
}

export async function detectAgy(options: DetectOptions & { cwd?: string } = {}): Promise<Detection> {
  const base = { harness: 'agy' as const, name: NAME };
  const env = scrubEnv('agy', options.env);
  let path: string;
  try { path = resolveBinary('agy', options.binaryPath, env); }
  catch (error) { return { ...base, installed: false, auth: { mode: 'unknown' }, usable: false, problem: (error as Error).message }; }
  try {
    const version = await capture(path, ['--version'], { cwd: options.cwd, env, timeoutMs: 15_000, signal: options.signal });
    const parsed = /(\d+\.\d+\.\d+[\w.-]*)/.exec(version.stdout);
    if (version.code !== 0 || !parsed) return { ...base, installed: true, path, auth: { mode: 'unknown' }, usable: false, problem: `agy --version failed${version.timedOut ? ' (timed out)' : ''}.` };
    // stderr carries only a spinner on success; a sign-in request may use either stream.
    const listed = await capture(path, ['models'], { cwd: options.cwd, env, timeoutMs: 30_000, signal: options.signal });
    const { auth, models } = agyModels(listed.code === 0 ? listed.stdout : `${listed.stdout}\n${listed.stderr}`, listed.code);
    const usable = auth.mode === 'signed-in';
    return {
      ...base, installed: true, path, version: parsed[1], auth, usable,
      ...(models ? { models } : {}),
      ...(usable ? {} : { problem: auth.mode === 'signed-out' ? 'Antigravity is not signed in. Run `agy` to sign in.' : `Antigravity sign-in could not be confirmed${listed.timedOut ? ' (agy models timed out)' : ''}.` }),
    };
  } catch (error) {
    return { ...base, installed: true, path, auth: { mode: 'unknown' }, usable: false, problem: `Antigravity could not be checked: ${(error as Error).message}` };
  }
}

export async function runAgy(options: RunOptions): Promise<RunResult> {
  const invalid = validateAgy(options);
  if (invalid) return refused('agy', options, invalid);
  const detection = await detectAgy({ binaryPath: options.binaryPath, env: options.env, signal: options.signal, cwd: options.cwd });
  if (options.signal?.aborted) return refused('agy', options, { code: 'cancelled', message: 'The delegation was stopped before it started.' });
  if (!detection.usable || !detection.path) return refused('agy', options, { code: 'harness_unavailable', message: detection.problem ?? 'Antigravity is unavailable.' });
  const state = new RunState('agy', options);
  if (options.resume) state.session(options.resume);
  // The result's usage covers the whole (resumed) conversation, so this run's usage is summed per step.
  const usage = emptyUsage();
  const texts = new Map<number, string>();
  let turns = 0, lastText = '';
  let decided: { status: RunStatus; error?: RunError } | undefined;
  const outcome = await streamJsonl(detection.path, agyArgs(options), {
    cwd: options.cwd, env: scrubEnv('agy', options.env), stdin: '', signal: options.signal,
    onObject(event) {
      const kind = str(event.event);
      if (kind === 'init' && str(event.conversation_id)) state.session(str(event.conversation_id)!);
      else if (kind === 'step_update' && isObject(event.step_update)) {
        const step = event.step_update;
        if (str(step.conversation_id)) state.session(str(step.conversation_id)!);
        const index = num(step.step_index), done = step.state === 'DONE';
        if (step.step_type === 'agent_response') {
          const text = (texts.get(index) ?? '') + (str(step.text_delta) ?? '');
          texts.set(index, text);
          if (!done) return;
          const reported = isObject(step.usage) ? step.usage : {};
          usage.inputTokens += num(reported.input_tokens);
          usage.outputTokens += num(reported.output_tokens);
          usage.cacheReadTokens += num(reported.cache_read_tokens);
          usage.reasoningTokens += num(reported.thinking_tokens);
          usage.turns = ++turns;
          state.setUsage({ ...usage });
          if (text.trim()) { lastText = text; state.progress(text); }
        } else if (step.step_type === 'tool') {
          const name = str(step.tool_name) ?? 'tool';
          const parameters = isObject(step.tool_info) && isObject(step.tool_info.parameters) ? step.tool_info.parameters : {};
          const target = str(parameters.Path);
          if (step.state === 'ACTIVE') state.progress(`${name}${target ? `: ${target}` : ''}`);
          else if (done && target && name in WRITE_TOOLS) state.file(target, WRITE_TOOLS[name]);
        }
      } else if (kind === 'result' && isObject(event.result)) {
        const result = event.result;
        if (str(result.conversation_id)) state.session(str(result.conversation_id)!);
        state.finalText = str(result.response) ?? lastText;
        decided = result.status === 'SUCCESS' ? { status: 'completed' }
          : { status: 'failed', error: { code: 'harness_error', message: str(result.error) ?? (state.finalText.trim() || `Antigravity ended with ${String(result.status)}.`) } };
      }
    },
  });
  return settle(state, outcome, decided, NAME);
}

export const agyAdapter: HarnessAdapter = {
  id: 'agy', name: NAME,
  detect: detectAgy,
  validate: validateAgy,
  run: runAgy,
};
