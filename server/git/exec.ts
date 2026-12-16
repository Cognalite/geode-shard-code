// Ordinary owner `git` processes with bounded output, cancellation and no prompts.
import { findExecutable, startProgram, type ShardProgram } from '@geode/shard-sdk/server';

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

const cachedGitBin = findExecutable('git');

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

export function stderrTail(text: string, lines = 6): string {
  return text.trim().split('\n').filter(Boolean).slice(-lines).join('\n');
}

export async function runGit(cwd: string, args: string[], options: GitOptions = {}): Promise<GitResult> {
  if (options.signal?.aborted) throw new GitError('cancelled', 'The git operation was cancelled.');
  const bin = !options.env?.PATH && cachedGitBin ? cachedGitBin : 'git';
  let program: ShardProgram;
  try {
    program = startProgram(bin, args, {
      cwd,
      env: baseEnv(options.env),
      stdin: options.stdin !== undefined ? 'pipe' : 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      graceMs: 0,
      timeoutMs: options.timeoutMs ?? 60_000,
      signal: options.signal,
    });
  } catch (error) {
    throw new GitError('git_unavailable', `git could not start: ${error instanceof Error ? error.message : String(error)}`);
  }
  const max = options.maxBytes ?? 32 * 1024 * 1024;
  const chunks: Uint8Array[] = [];
  let size = 0, truncated = false, stderr = '';
  const stdoutDone = (async () => {
    const reader = program.stdout?.getReader();
    if (!reader) return;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (size + value.byteLength > max) {
          chunks.push(value.subarray(0, max - size));
          size = max;
          truncated = true;
          void program.stop(0);
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        size += value.byteLength;
      }
    } catch { /* Stopped early */ }
    finally { reader.releaseLock(); }
  })();
  // Drain both pipes concurrently, keeping only the stderr tail.
  const stderrDone = (async () => {
    if (!program.stderr) return;
    const decoder = new TextDecoder();
    for await (const raw of program.stderr) stderr = (stderr + decoder.decode(raw, { stream: true })).slice(-16_384);
    const rest = decoder.decode();
    if (rest) stderr = (stderr + rest).slice(-16_384);
  })().catch(() => {});
  if (options.stdin !== undefined && program.stdin) {
    void Promise.resolve().then(async () => {
      try { await program.stdin!.write(options.stdin!); await program.stdin!.end(); } catch { /* git may exit without reading. */ }
    });
  }
  const [exit] = await Promise.all([program.exited, stdoutDone, stderrDone]);
  if (options.signal?.aborted) throw new GitError('cancelled', 'The git operation was cancelled.');
  return { code: truncated ? 0 : exit.code ?? 1, stdout: Buffer.concat(chunks).toString('utf8'), stderr, truncated };
}

/** Runs git and throws a GitError naming the command when it fails. */
export async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  const result = await runGit(cwd, args, options);
  if (result.code !== 0) throw failure(args, result);
  return result.stdout;
}

export function failure(args: string[], result: GitResult, code = 'git_failed'): GitError {
  return new GitError(code, `git ${args[0]} failed: ${stderrTail(result.stderr) || `exit code ${result.code}`}`, result.stderr);
}
