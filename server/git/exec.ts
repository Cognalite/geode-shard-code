// Ordinary owner `git` processes with bounded output, cancellation and no prompts.
import { spawnTree } from '../platform/process-tree';

export class GitError extends Error {
  constructor(readonly code: string, message: string, readonly stderr = '') { super(message); }
}

export type GitResult = { code: number; stdout: string; stderr: string; truncated: boolean };

export type GitOptions = {
  signal?: AbortSignal;
  stdin?: string;
  /** Stop reading stdout after this many bytes (the result is marked truncated). */
  maxBytes?: number;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
};

const baseEnv = (extra: Record<string, string | undefined> = {}) => {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...process.env, ...extra })) if (value !== undefined) env[name] = value;
  // Never wait on a credential or passphrase prompt; parse stable English output; avoid index lock contention for reads.
  env.GIT_TERMINAL_PROMPT = '0';
  env.LC_ALL = 'C';
  env.GIT_OPTIONAL_LOCKS = '0';
  if (!env.GIT_SSH_COMMAND && !env.GIT_SSH) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  return env;
};

export async function runGit(cwd: string, args: string[], options: GitOptions = {}): Promise<GitResult> {
  if (options.signal?.aborted) throw new GitError('cancelled', 'The git operation was cancelled.');
  let tree;
  try {
    tree = spawnTree('git', args, { cwd, env: baseEnv(options.env) });
  } catch (error) {
    throw new GitError('git_unavailable', `git could not start: ${error instanceof Error ? error.message : String(error)}`);
  }
  const child = tree.child;
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  let spawnError: Error | undefined;
  child.once('error', error => { spawnError = error; });
  const max = options.maxBytes ?? 32 * 1024 * 1024;
  const chunks: Buffer[] = [];
  let size = 0, truncated = false;
  let stderr = '';
  child.stdout!.on('data', (chunk: Buffer) => {
    if (truncated) return;
    if (size + chunk.byteLength > max) {
      chunks.push(chunk.subarray(0, max - size));
      size = max;
      truncated = true;
      void tree.stop(0);
      return;
    }
    chunks.push(chunk);
    size += chunk.byteLength;
  });
  // Drain both pipes concurrently, keeping only the stderr tail.
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-16_384); });
  child.stdin!.on('error', () => {});
  child.stdin!.end(options.stdin ?? '');
  const stop = () => { void tree.stop(0); };
  const timer = setTimeout(stop, options.timeoutMs ?? 60_000);
  options.signal?.addEventListener('abort', stop, { once: true });
  if (options.signal?.aborted) stop();
  try {
    const code = await tree.exited;
    await closed;
    if (options.signal?.aborted) throw new GitError('cancelled', 'The git operation was cancelled.');
    if (spawnError) throw new GitError('git_unavailable', `git could not start: ${spawnError.message}`);
    const stdout = Buffer.concat(chunks).toString('utf8');
    return { code: truncated ? 0 : code ?? 1, stdout, stderr, truncated };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', stop);
  }
}

/** Runs git and throws a GitError naming the command when it fails. */
export async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  const result = await runGit(cwd, args, options);
  if (result.code !== 0) throw failure(args, result);
  return result.stdout;
}

export function failure(args: string[], result: GitResult, code = 'git_failed'): GitError {
  const detail = result.stderr.trim().split('\n').filter(Boolean).slice(-6).join('\n') || `exit code ${result.code}`;
  return new GitError(code, `git ${args[0]} failed: ${detail}`, result.stderr);
}
