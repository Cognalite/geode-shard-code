// Ordinary owner `git` processes with bounded output, cancellation and no prompts.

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
  let child;
  try {
    child = Bun.spawn(['git', ...args], {
      cwd, env: baseEnv(options.env), stdin: options.stdin === undefined ? 'ignore' : new TextEncoder().encode(options.stdin),
      stdout: 'pipe', stderr: 'pipe', signal: options.signal, timeout: options.timeoutMs ?? 60_000, killSignal: 'SIGKILL', windowsHide: true,
    });
  } catch (error) {
    throw new GitError('git_unavailable', `git could not start: ${error instanceof Error ? error.message : String(error)}`);
  }
  const max = options.maxBytes ?? 32 * 1024 * 1024;
  const reader = child.stdout.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0, truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > max) {
      chunks.push(value.subarray(0, max - size));
      size = max;
      truncated = true;
      child.kill('SIGKILL');
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  const stderr = (await new Response(child.stderr).text().catch(() => '')).slice(-16_384);
  const code = await child.exited;
  if (options.signal?.aborted) throw new GitError('cancelled', 'The git operation was cancelled.');
  const stdout = new TextDecoder().decode(Buffer.concat(chunks));
  return { code: truncated ? 0 : code, stdout, stderr, truncated };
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
