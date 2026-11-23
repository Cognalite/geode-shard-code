// Git service for the Code widgets and tools (D4): status, diff, branches, commit and push.
// Deliberately absent: per-file discard and hunk staging.
import { readFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { GitError, failure, git, runGit, type GitOptions } from './exec';

export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export type FileStatus = 'modified' | 'added' | 'deleted' | 'untracked' | 'conflicted' | 'type-changed';

export type ChangedFile = {
  /** Repository-relative, `/`-separated. */
  path: string;
  status: FileStatus;
  staged: boolean;
  additions: number;
  deletions: number;
  binary: boolean;
  /** A submodule whose checked-out commit or contents changed. */
  submodule?: boolean;
};

export type GitStatus = {
  root: string;
  /** Null when HEAD is detached. */
  branch: string | null;
  /** Null before the first commit. */
  head: string | null;
  upstream?: string;
  ahead: number;
  behind: number;
  files: ChangedFile[];
  totals: { files: number; additions: number; deletions: number };
};

type Signal = Pick<GitOptions, 'signal'>;

/** The repository top level for `folder`, or null when it is not inside a work tree. */
export async function repositoryRoot(folder: string, options: Signal = {}): Promise<string | null> {
  try { await stat(folder); } catch { return null; }
  const result = await runGit(folder, ['rev-parse', '--show-toplevel'], options);
  if (result.code !== 0) return null;
  return realpath(result.stdout.trim());
}

export async function requireRoot(folder: string, options: Signal = {}): Promise<string> {
  const root = await repositoryRoot(folder, options);
  if (!root) throw new GitError('not_a_repository', `${folder} is not inside a git repository.`);
  return root;
}

const UNTRACKED_COUNT_LIMIT = 1024 * 1024;

async function countUntracked(root: string, path: string): Promise<{ additions: number; binary: boolean }> {
  try {
    const info = await stat(join(root, path));
    if (!info.isFile() || info.size > UNTRACKED_COUNT_LIMIT) return { additions: 0, binary: false };
    const bytes = await readFile(join(root, path));
    if (bytes.includes(0)) return { additions: 0, binary: true };
    const text = bytes.toString('utf8');
    return { additions: text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0, binary: false };
  } catch { return { additions: 0, binary: false }; }
}

/** Branch, ahead/behind and every changed file with line counts against HEAD. */
export async function status(folder: string, options: Signal = {}): Promise<GitStatus> {
  const root = await requireRoot(folder, options);
  const raw = await git(root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--no-renames'], options);
  const result: GitStatus = { root, branch: null, head: null, ahead: 0, behind: 0, files: [], totals: { files: 0, additions: 0, deletions: 0 } };
  const files = new Map<string, ChangedFile>();
  for (const record of raw.split('\0')) {
    if (!record) continue;
    if (record.startsWith('# branch.oid ')) { const oid = record.slice(13); result.head = oid === '(initial)' ? null : oid; continue; }
    if (record.startsWith('# branch.head ')) { const head = record.slice(14); result.branch = head === '(detached)' ? null : head; continue; }
    if (record.startsWith('# branch.upstream ')) { result.upstream = record.slice(18); continue; }
    if (record.startsWith('# branch.ab ')) {
      const match = /\+(\d+) -(\d+)/.exec(record);
      if (match) { result.ahead = Number(match[1]); result.behind = Number(match[2]); }
      continue;
    }
    if (record.startsWith('? ')) { files.set(record.slice(2), { path: record.slice(2), status: 'untracked', staged: false, additions: 0, deletions: 0, binary: false }); continue; }
    const kind = record[0];
    if (kind !== '1' && kind !== 'u') continue;
    const parts = record.split(' ');
    const xy = parts[1]!, path = parts.slice(kind === '1' ? 8 : 10).join(' ');
    const [x, y] = [xy[0]!, xy[1]!];
    const fileStatus: FileStatus = kind === 'u' ? 'conflicted' : x === 'A' ? 'added' : x === 'D' || y === 'D' ? 'deleted' : x === 'T' || y === 'T' ? 'type-changed' : 'modified';
    files.set(path, { path, status: fileStatus, staged: x !== '.', additions: 0, deletions: 0, binary: false, ...(parts[2]!.startsWith('S') ? { submodule: true } : {}) });
  }
  if (files.size) {
    const numstat = await git(root, ['diff', result.head ?? EMPTY_TREE, '--numstat', '-z', '--no-renames', '--no-color', '--no-ext-diff', '--'], options);
    for (const record of numstat.split('\0')) {
      const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(record);
      const file = match && files.get(match[3]!);
      if (!file) continue;
      file.binary = match![1] === '-';
      file.additions = file.binary ? 0 : Number(match![1]);
      file.deletions = file.binary ? 0 : Number(match![2]);
    }
    await Promise.all([...files.values()].filter(file => file.status === 'untracked').map(async file => Object.assign(file, await countUntracked(root, file.path))));
  }
  result.files = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
  result.totals = { files: result.files.length, additions: result.files.reduce((sum, file) => sum + file.additions, 0), deletions: result.files.reduce((sum, file) => sum + file.deletions, 0) };
  return result;
}

export type FileDiff = { path: string; status: FileStatus; patch: string; truncated: boolean; binary: boolean };

/**
 * Working-tree diff against HEAD, one entry per changed file (optionally only `paths`).
 * Only files git reports as changed are diffed, so arbitrary paths cannot be read through it.
 */
export async function diff(folder: string, options: Signal & { paths?: string[]; maxBytesPerFile?: number } = {}): Promise<FileDiff[]> {
  const current = await status(folder, options);
  const wanted = options.paths ? new Set(options.paths) : undefined;
  const max = options.maxBytesPerFile ?? 256 * 1024;
  const out: FileDiff[] = [];
  for (const file of current.files) {
    if (wanted && !wanted.has(file.path)) continue;
    // Git special-cases "/dev/null" in --no-index on every OS; os.devNull (\\.\nul) fails on Windows.
    const args = file.status === 'untracked'
      ? ['diff', '--no-index', '--no-color', '--no-ext-diff', '--', '/dev/null', file.path]
      : ['diff', current.head ?? EMPTY_TREE, '--no-renames', '--no-color', '--no-ext-diff', '--', `:(literal)${file.path}`];
    const result = await runGit(current.root, args, { ...options, maxBytes: max });
    // `--no-index` exits 1 when the files differ.
    if (result.code !== 0 && !(file.status === 'untracked' && result.code === 1)) throw failure(args, result);
    out.push({ path: file.path, status: file.status, patch: result.stdout, truncated: result.truncated, binary: file.binary || /^Binary files /m.test(result.stdout) });
  }
  return out;
}

export type Branch = { name: string; head: string; upstream?: string; current: boolean };

export async function branches(folder: string, options: Signal = {}): Promise<Branch[]> {
  const root = await requireRoot(folder, options);
  const raw = await git(root, ['for-each-ref', '--format=%(refname:short)%00%(objectname)%00%(upstream:short)%00%(HEAD)', 'refs/heads'], options);
  return raw.split('\n').filter(Boolean).map(line => {
    const [name, head, upstream, current] = line.split('\0');
    return { name: name!, head: head!, ...(upstream ? { upstream } : {}), current: current === '*' };
  });
}

/** Validates a branch name with git's own rules. */
export async function checkBranchName(root: string, name: string, options: Signal = {}): Promise<string> {
  const trimmed = name.trim();
  if (!trimmed || trimmed.startsWith('-')) throw new GitError('invalid_name', `"${name}" is not a valid branch name.`);
  const result = await runGit(root, ['check-ref-format', '--branch', trimmed], options);
  if (result.code !== 0) throw new GitError('invalid_name', `"${name}" is not a valid branch name.`);
  return trimmed;
}

/** Switch to an existing branch; git refuses when local changes would be overwritten. */
export async function switchBranch(folder: string, name: string, options: Signal = {}): Promise<GitStatus> {
  const root = await requireRoot(folder, options);
  const branch = await checkBranchName(root, name, options);
  const args = ['switch', '--no-guess', branch];
  const result = await runGit(root, args, options);
  if (result.code !== 0) throw failure(args, result, /invalid reference|did not match/i.test(result.stderr) ? 'unknown_branch' : 'git_failed');
  return status(root, options);
}

/** Create a branch from HEAD (or `from`) and switch to it, carrying local changes. */
export async function createBranch(folder: string, name: string, options: Signal & { from?: string } = {}): Promise<GitStatus> {
  const root = await requireRoot(folder, options);
  const branch = await checkBranchName(root, name, options);
  const args = ['switch', '-c', branch, ...(options.from ? [options.from] : [])];
  const result = await runGit(root, args, options);
  if (result.code !== 0) throw failure(args, result, /already exists/i.test(result.stderr) ? 'branch_exists' : 'git_failed');
  return status(root, options);
}

export const MAX_COMMIT_MESSAGE = 10_000;

/** Stage every working-tree change and commit it with `message`. */
export async function commit(folder: string, message: string, options: Signal = {}): Promise<{ sha: string; branch: string | null; files: number }> {
  const text = message.trim();
  if (!text) throw new GitError('invalid_message', 'Enter a commit message.');
  if (text.length > MAX_COMMIT_MESSAGE) throw new GitError('invalid_message', `Commit messages are limited to ${MAX_COMMIT_MESSAGE} characters.`);
  const root = await requireRoot(folder, options);
  await git(root, ['add', '-A'], options);
  const staged = await runGit(root, ['diff', '--cached', '--quiet'], options);
  if (staged.code === 0) throw new GitError('nothing_to_commit', 'There are no changes to commit.');
  const files = (await git(root, ['diff', '--cached', '--name-only', '-z'], options)).split('\0').filter(Boolean).length;
  await git(root, ['commit', '-q', '--file=-'], { ...options, stdin: `${text}\n` });
  const sha = (await git(root, ['rev-parse', 'HEAD'], options)).trim();
  const branch = (await runGit(root, ['symbolic-ref', '-q', '--short', 'HEAD'], options)).stdout.trim() || null;
  return { sha, branch, files };
}

/** Push the current branch; sets the upstream on first push. Never forces. */
export async function push(folder: string, options: Signal & { remote?: string } = {}): Promise<{ branch: string; remote: string; upstream: string }> {
  const current = await status(folder, options);
  if (!current.branch) throw new GitError('detached_head', 'Switch to a branch before pushing.');
  if (!current.head) throw new GitError('nothing_to_push', 'Commit before pushing.');
  const args = ['push', '--porcelain'];
  let remote: string, upstream: string, destination: string;
  if (current.upstream && !options.remote) {
    // Resolve the configured remote and ref instead of parsing their display name.
    const tracking = (await git(current.root, ['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)', `refs/heads/${current.branch}`], options)).trim().split('\0');
    remote = tracking[0]!;
    destination = tracking[1]!;
    upstream = current.upstream;
  } else {
    const remotes = (await git(current.root, ['remote'], options)).split('\n').filter(Boolean);
    remote = options.remote ?? (remotes.length === 1 ? remotes[0]! : remotes.includes('origin') ? 'origin' : '');
    if (!remote || !remotes.includes(remote)) throw new GitError('no_remote', remotes.length ? `Choose a remote: ${remotes.join(', ')}.` : 'This repository has no remote to push to.');
    args.push('--set-upstream');
    destination = `refs/heads/${current.branch}`;
    upstream = `${remote}/${current.branch}`;
  }
  // An explicit refspec prevents push.default/remote push configuration publishing other branches.
  args.push(remote, `refs/heads/${current.branch}:${destination}`);
  const result = await runGit(current.root, args, { ...options, timeoutMs: 180_000 });
  if (result.code !== 0) throw failure(args, result, /rejected|non-fast-forward|fetch first/i.test(result.stdout + result.stderr) ? 'push_rejected' : 'git_failed');
  return { branch: current.branch, remote, upstream };
}
