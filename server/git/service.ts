// Read-only Git service + local branch switching/creation for Code Mode (D10 / D11 / R15 / R16).
// Mutating working-tree operations (stage/unstage/discard/commit/push) are intentionally omitted so coding CLIs handle git directly.
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { GitError, failure, git, runGit, type GitOptions } from './exec';

export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export type FileStatus = 'modified' | 'added' | 'deleted' | 'untracked' | 'conflicted' | 'type-changed' | 'renamed';

export type ChangedFile = {
  /** Repository-relative, `/`-separated. */
  path: string;
  status: FileStatus;
  staged: boolean;
  unstaged: boolean;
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

export type FileDiff = { path: string; status: FileStatus; patch: string; truncated: boolean; binary: boolean };
export type DiffScope = 'all' | 'staged' | 'unstaged';
export type Branch = { name: string; head: string; upstream?: string; current: boolean };
export type BranchDiffResult = { baseBranch: string | null; mergeBase: string | null; files: ChangedFile[]; diffs: FileDiff[] };
export type CommitSummary = { sha: string; shortSha: string; subject: string; author: string; timestamp: number };
export type CommitDetail = { commit: CommitSummary; files: ChangedFile[]; diffs: FileDiff[] };

type Signal = Pick<GitOptions, 'signal' | 'env'>;

const ROOT_CACHE_TTL_MS = 5_000;
const rootCache = new Map<string, { root: string; at: number }>();

/** True when `folder` or any ancestor has a `.git` entry, so plain folders never require `git` on PATH. */
async function hasGitMarker(folder: string): Promise<boolean> {
  if (process.env.GIT_DIR) return true;
  let dir = resolve(folder);
  for (;;) {
    try { await stat(join(dir, '.git')); return true; } catch { /* keep walking up */ }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/** The repository top level for `folder`, or null when it is not inside a work tree. */
export async function repositoryRoot(folder: string, options: Signal = {}): Promise<string | null> {
  try { await stat(folder); } catch { rootCache.delete(resolve(folder)); return null; }
  const useCache = !options.env?.GIT_DIR && !process.env.GIT_DIR;
  const key = resolve(folder);
  if (useCache) {
    const cached = rootCache.get(key);
    if (cached && Date.now() - cached.at < ROOT_CACHE_TTL_MS) {
      try { await stat(join(cached.root, '.git')); return cached.root; } catch { rootCache.delete(key); }
    }
  }
  if (!options.env?.GIT_DIR && !await hasGitMarker(folder)) return null;
  const result = await runGit(folder, ['rev-parse', '--show-toplevel'], options);
  if (result.code !== 0) {
    if (/not a git repository|must be run in a work tree/i.test(result.stderr)) return null;
    throw failure(['rev-parse', '--show-toplevel'], result, /dubious ownership/i.test(result.stderr) ? 'dubious_ownership' : 'git_failed');
  }
  const root = await realpath(result.stdout.trim());
  if (useCache) {
    const now = Date.now();
    rootCache.set(key, { root, at: now });
    rootCache.set(root, { root, at: now });
    if (rootCache.size > 128) rootCache.clear();
  }
  return root;
}

export async function requireRoot(folder: string, options: Signal = {}): Promise<string> {
  const root = await repositoryRoot(folder, options);
  if (!root) throw new GitError('not_a_repository', `${folder} is not inside a git repository.`);
  return root;
}

const UNTRACKED_COUNT_LIMIT = 1024 * 1024;
export const MAX_UNTRACKED_COUNT_FILES = 200;
const MAX_UNTRACKED_TOTAL_BYTES = 4 * 1024 * 1024;
const UNTRACKED_BATCH = 16;
const DIFF_CONCURRENCY = 6;
const BINARY_PATCH_RE = /^(?:Binary files |GIT binary patch)/m;
const NUMSTAT_RE = /^(-|\d+)\t(-|\d+)\t(.*)$/s;

async function mapPool<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

function mapStatusChar(code: string): FileStatus {
  switch (code[0]) {
    case 'A': return 'added';
    case 'D': return 'deleted';
    case 'R': return 'renamed';
    case 'T': return 'type-changed';
    case 'U': return 'conflicted';
    default: return 'modified';
  }
}

function parseNameStatus(raw: string): Map<string, ChangedFile> {
  const files = new Map<string, ChangedFile>();
  const tokens = raw.split('\0').filter(Boolean);
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const filePath = tokens[i + 1]!;
    files.set(filePath, {
      path: filePath,
      status: mapStatusChar(tokens[i]!),
      staged: true,
      unstaged: false,
      additions: 0,
      deletions: 0,
      binary: false,
    });
  }
  return files;
}

function applyNumstat(files: Map<string, ChangedFile>, raw: string): void {
  for (const record of raw.split('\0')) {
    const match = NUMSTAT_RE.exec(record);
    const file = match && files.get(match[3]!);
    if (!file) continue;
    file.binary = match![1] === '-';
    file.additions = file.binary ? 0 : Number(match![1]);
    file.deletions = file.binary ? 0 : Number(match![2]);
  }
}

function parseCommitLine(line: string, fallbackSha = ''): CommitSummary | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const [sha, shortSha, subject, author, ts] = trimmed.split('\0');
  const full = sha || fallbackSha;
  if (!full) return null;
  return { sha: full, shortSha: shortSha ?? full.slice(0, 7), subject: subject ?? '', author: author ?? '', timestamp: Number(ts || 0) * 1000 };
}

/** Split a combined `--no-renames` diff with `core.quotePath=false` into per-path patches. */
function splitCombinedPatch(raw: string): Map<string, string> | null {
  const byPath = new Map<string, string>();
  if (!raw) return byPath;
  const starts: number[] = [];
  let pos = 0;
  while (pos < raw.length) {
    if (raw.startsWith('diff --git ', pos)) starts.push(pos);
    const nl = raw.indexOf('\n', pos);
    if (nl === -1) break;
    pos = nl + 1;
  }
  if (!starts.length) return raw.trim() ? null : byPath;
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i]!;
    const end = i + 1 < starts.length ? starts[i + 1]! : raw.length;
    const nl = raw.indexOf('\n', start);
    const header = nl === -1 ? raw.slice(start) : raw.slice(start, nl);
    if (!header.startsWith('diff --git a/')) return null;
    const rest = header.slice('diff --git a/'.length);
    // With `--no-renames` and unquoted paths, header is `diff --git a/<p> b/<p>`.
    const len = (rest.length - 3) / 2;
    if (!Number.isInteger(len) || len <= 0 || rest.slice(len, len + 3) !== ' b/' || rest.slice(0, len) !== rest.slice(len + 3)) {
      return null;
    }
    byPath.set(rest.slice(0, len), raw.slice(start, end));
  }
  return byPath;
}

/** Fetch per-file diffs for tracked files: single batched git command when possible, bounded pool fallback. */
async function collectTrackedDiffs(
  root: string,
  files: readonly ChangedFile[],
  baseArgs: readonly string[],
  options: Signal & { maxBytesPerFile?: number },
): Promise<FileDiff[]> {
  if (!files.length) return [];
  const max = options.maxBytesPerFile ?? 256 * 1024;
  const singleFile = async (file: ChangedFile): Promise<FileDiff> => {
    const args = [...baseArgs, '--', `:(literal)${file.path}`];
    const res = await runGit(root, args, { ...options, maxBytes: max });
    if (res.code !== 0) throw failure(args, res);
    return { path: file.path, status: file.status, patch: res.stdout, truncated: res.truncated, binary: file.binary || BINARY_PATCH_RE.test(res.stdout) };
  };
  if (files.length === 1) return [await singleFile(files[0]!)];

  const batchSafe = files.every(f => !/["\r\n\t]/.test(f.path));
  if (batchSafe) {
    const batchMax = Math.min(max * files.length + 65_536, 16 * 1024 * 1024);
    const args = ['-c', 'core.quotePath=false', ...baseArgs, '--', ...files.map(f => `:(literal)${f.path}`)];
    const res = await runGit(root, args, { ...options, maxBytes: batchMax });
    if (res.code !== 0) throw failure(args, res);
    if (!res.truncated) {
      const parsed = splitCombinedPatch(res.stdout);
      if (parsed) {
        return files.map(file => {
          const full = parsed.get(file.path) ?? '';
          const truncated = Buffer.byteLength(full, 'utf8') > max;
          const patch = truncated ? Buffer.from(full, 'utf8').subarray(0, max).toString('utf8') : full;
          return { path: file.path, status: file.status, patch, truncated, binary: file.binary || BINARY_PATCH_RE.test(patch) };
        });
      }
    }
  }
  return mapPool(files, DIFF_CONCURRENCY, singleFile);
}

async function countUntracked(root: string, path: string, remainingBytes: number): Promise<{ additions: number; binary: boolean; bytes: number }> {
  try {
    const fullPath = join(root, path);
    const info = await stat(fullPath);
    if (!info.isFile() || info.size > UNTRACKED_COUNT_LIMIT || info.size > remainingBytes) return { additions: 0, binary: false, bytes: 0 };
    const bytes = await readFile(fullPath);
    if (bytes.includes(0)) return { additions: 0, binary: true, bytes: bytes.byteLength };
    const text = bytes.toString('utf8');
    return { additions: text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0, binary: false, bytes: bytes.byteLength };
  } catch { return { additions: 0, binary: false, bytes: 0 }; }
}

async function readPorcelainStatus(root: string, options: Signal, paths?: readonly string[]): Promise<{ result: GitStatus; files: Map<string, ChangedFile> }> {
  const args = ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--no-renames'];
  if (paths?.length) args.push('--', ...paths.map(p => `:(literal)${p}`));
  const raw = await git(root, args, options);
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
    if (record.startsWith('? ')) {
      const p = record.slice(2);
      files.set(p, { path: p, status: 'untracked', staged: false, unstaged: true, additions: 0, deletions: 0, binary: false });
      continue;
    }
    const kind = record[0];
    if (kind !== '1' && kind !== 'u') continue;
    const parts = record.split(' ');
    const xy = parts[1]!, path = parts.slice(kind === '1' ? 8 : 10).join(' ');
    const x = xy[0]!, y = xy[1]!;
    const fileStatus: FileStatus = kind === 'u' ? 'conflicted' : x === 'A' ? 'added' : x === 'D' || y === 'D' ? 'deleted' : x === 'T' || y === 'T' ? 'type-changed' : 'modified';
    files.set(path, {
      path, status: fileStatus, staged: x !== '.', unstaged: y !== '.',
      additions: 0, deletions: 0, binary: false,
      ...(parts[2]!.startsWith('S') ? { submodule: true } : {}),
    });
  }
  return { result, files };
}

/** Branch, ahead/behind and every changed file with line counts against HEAD. */
export async function status(folder: string, options: Signal = {}): Promise<GitStatus> {
  const root = await requireRoot(folder, options);
  const { result, files } = await readPorcelainStatus(root, options);
  if (files.size) {
    const untracked = [...files.values()].filter(f => f.status === 'untracked').slice(0, MAX_UNTRACKED_COUNT_FILES);
    const hasTracked = files.size > untracked.length;
    const countUntrackedAll = async () => {
      let remaining = MAX_UNTRACKED_TOTAL_BYTES;
      for (let i = 0; i < untracked.length && remaining > 0; i += UNTRACKED_BATCH) {
        const batch = untracked.slice(i, i + UNTRACKED_BATCH);
        const counts = await Promise.all(batch.map(file => countUntracked(root, file.path, remaining)));
        for (const [offset, counted] of counts.entries()) {
          batch[offset]!.additions = counted.additions;
          batch[offset]!.binary = counted.binary;
          remaining = Math.max(0, remaining - counted.bytes);
        }
      }
    };
    const [numstat] = await Promise.all([
      hasTracked ? git(root, ['diff', result.head ?? EMPTY_TREE, '--numstat', '-z', '--no-renames', '--no-color', '--no-ext-diff', '--'], options) : Promise.resolve(''),
      untracked.length ? countUntrackedAll() : Promise.resolve(),
    ]);
    if (numstat) applyNumstat(files, numstat);
  }
  result.files = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
  result.totals = {
    files: result.files.length,
    additions: result.files.reduce((sum, f) => sum + f.additions, 0),
    deletions: result.files.reduce((sum, f) => sum + f.deletions, 0),
  };
  return result;
}

/**
 * Working-tree diff (against HEAD, staged index, or unstaged working tree), one entry per changed file.
 * Only files git reports as changed are diffed, so arbitrary paths cannot be read through it.
 */
export async function diff(
  folder: string,
  options: Signal & { paths?: string[]; scope?: DiffScope; maxBytesPerFile?: number } = {},
): Promise<FileDiff[]> {
  const root = await requireRoot(folder, options);
  const wanted = options.paths ? new Set(options.paths) : undefined;
  const { result: current, files: filesMap } = await readPorcelainStatus(root, options, options.paths);
  const scope = options.scope ?? 'all';
  const max = options.maxBytesPerFile ?? 256 * 1024;
  const selected = [...filesMap.values()]
    .filter(file => {
      if (wanted && !wanted.has(file.path)) return false;
      if (scope === 'staged' && !file.staged) return false;
      if (scope === 'unstaged' && !file.unstaged && file.status !== 'untracked') return false;
      return true;
    })
    .sort((a, b) => a.path.localeCompare(b.path));
  if (!selected.length) return [];

  const tracked = selected.filter(f => f.status !== 'untracked');
  const untracked = selected.filter(f => f.status === 'untracked');
  const trackedBaseArgs = scope === 'staged'
    ? ['diff', '--cached', '--no-renames', '--no-color', '--no-ext-diff']
    : scope === 'unstaged'
      ? ['diff', '--no-renames', '--no-color', '--no-ext-diff']
      : ['diff', current.head ?? EMPTY_TREE, '--no-renames', '--no-color', '--no-ext-diff'];

  const [trackedDiffs, untrackedDiffs] = await Promise.all([
    collectTrackedDiffs(root, tracked, trackedBaseArgs, options),
    mapPool(untracked, DIFF_CONCURRENCY, async (file): Promise<FileDiff> => {
      // Git special-cases "/dev/null" in --no-index on every OS; os.devNull (\\.\nul) fails on Windows.
      const args = ['diff', '--no-index', '--no-color', '--no-ext-diff', '--', '/dev/null', file.path];
      const res = await runGit(root, args, { ...options, maxBytes: max });
      // `--no-index` exits 1 when the files differ.
      if (res.code !== 0 && res.code !== 1) throw failure(args, res);
      return { path: file.path, status: file.status, patch: res.stdout, truncated: res.truncated, binary: BINARY_PATCH_RE.test(res.stdout) };
    }),
  ]);

  if (!untrackedDiffs.length) return trackedDiffs;
  if (!trackedDiffs.length) return untrackedDiffs;
  const byPath = new Map<string, FileDiff>();
  for (const d of trackedDiffs) byPath.set(d.path, d);
  for (const d of untrackedDiffs) byPath.set(d.path, d);
  return selected.map(f => byPath.get(f.path)!);
}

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

const repoLocks = new Map<string, Promise<void>>();

/** Serialize mutating git operations per repository root to avoid `.git/index.lock` races. */
export async function withRepoLock<T>(folder: string, fn: () => Promise<T>, options: Signal = {}): Promise<T> {
  const root = await requireRoot(folder, options);
  const prev = repoLocks.get(root) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>(resolve => { release = resolve; });
  const chained = prev.then(() => next);
  repoLocks.set(root, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (repoLocks.get(root) === chained) repoLocks.delete(root);
  }
}

/** Detect the repository's default base branch (origin/HEAD -> main -> master -> current). */
export async function detectDefaultBranch(folder: string, preferred?: string | null, options: Signal = {}): Promise<string | null> {
  const root = await requireRoot(folder, options);
  const pref = preferred?.trim();
  if (pref) {
    const check = await runGit(root, ['rev-parse', '--verify', '--quiet', pref], options);
    if (check.code === 0) return pref;
  }
  const refsRes = await runGit(
    root,
    ['for-each-ref', '--format=%(refname)%00%(symref:short)', 'refs/remotes/origin/HEAD', 'refs/heads/main', 'refs/heads/master'],
    options,
  );
  if (refsRes.code === 0 && refsRes.stdout) {
    let originHead: string | null = null, hasMain = false, hasMaster = false;
    for (const line of refsRes.stdout.split('\n')) {
      const [ref, sym] = line.split('\0');
      if (ref === 'refs/remotes/origin/HEAD' && sym) originHead = sym;
      else if (ref === 'refs/heads/main') hasMain = true;
      else if (ref === 'refs/heads/master') hasMaster = true;
    }
    if (originHead) return originHead;
    if (hasMain) return 'main';
    if (hasMaster) return 'master';
  }
  const head = await runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], options);
  return head.code === 0 && head.stdout.trim() ? head.stdout.trim() : null;
}

/** Branch diff comparing HEAD against merge-base with `baseBranch`. */
export async function branchDiff(
  folder: string,
  options: Signal & { base?: string | null; paths?: string[]; includeDiffs?: boolean; maxBytesPerFile?: number } = {},
): Promise<BranchDiffResult> {
  const root = await requireRoot(folder, options);
  const baseBranch = await detectDefaultBranch(root, options.base, options);
  if (!baseBranch) return { baseBranch: null, mergeBase: null, files: [], diffs: [] };

  const mbRes = await runGit(root, ['merge-base', baseBranch, 'HEAD'], options);
  if (mbRes.code !== 0) return { baseBranch, mergeBase: null, files: [], diffs: [] };
  const mergeBase = mbRes.stdout.trim();

  const [nameStatusRaw, numstatRaw] = await Promise.all([
    git(root, ['diff', '--name-status', '-z', '--no-renames', mergeBase, 'HEAD'], options),
    git(root, ['diff', '--numstat', '-z', '--no-renames', '--no-color', '--no-ext-diff', mergeBase, 'HEAD'], options),
  ]);
  const filesMap = parseNameStatus(nameStatusRaw);
  if (filesMap.size > 0) applyNumstat(filesMap, numstatRaw);

  const files = [...filesMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  let diffs: FileDiff[] = [];
  if (options.includeDiffs !== false && files.length) {
    const wanted = options.paths ? new Set(options.paths) : undefined;
    const selected = wanted ? files.filter(f => wanted.has(f.path)) : files;
    diffs = await collectTrackedDiffs(root, selected, ['diff', mergeBase, 'HEAD', '--no-renames', '--no-color', '--no-ext-diff'], options);
  }
  return { baseBranch, mergeBase, files, diffs };
}

/** Last ~50 local commits reachable from HEAD. */
export async function recentCommits(folder: string, options: Signal & { limit?: number } = {}): Promise<CommitSummary[]> {
  const root = await requireRoot(folder, options);
  const limit = Math.min(Math.max(1, options.limit ?? 50), 100);
  const res = await runGit(root, ['log', '-n', String(limit), '--format=%H%x00%h%x00%s%x00%an%x00%at%x1e'], options);
  if (res.code !== 0) {
    if (/does not have any commits yet|unknown revision/i.test(res.stderr)) return [];
    throw failure(['log'], res);
  }
  const out: CommitSummary[] = [];
  for (const chunk of res.stdout.split('\x1e')) {
    const summary = parseCommitLine(chunk);
    if (summary) out.push(summary);
  }
  return out;
}

/** Read-only file list and diff for a single commit SHA. */
export async function commitDetail(
  folder: string,
  sha: string,
  options: Signal & { paths?: string[]; includeDiffs?: boolean; maxBytesPerFile?: number } = {},
): Promise<CommitDetail> {
  const root = await requireRoot(folder, options);
  const cleanSha = sha.trim();
  if (!cleanSha || cleanSha.startsWith('-') || !/^[0-9a-f]{4,40}$/i.test(cleanSha)) {
    throw new GitError('invalid_commit', `Invalid commit hash: ${sha}`);
  }
  const [headerRaw, nameStatusRaw, numstatRaw] = await Promise.all([
    git(root, ['show', '--no-patch', '--format=%H%x00%h%x00%s%x00%an%x00%at', cleanSha], options),
    git(root, ['diff-tree', '--no-commit-id', '--name-status', '-r', '--root', '-z', '--no-renames', cleanSha], options),
    git(root, ['diff-tree', '--no-commit-id', '--numstat', '-r', '--root', '-z', '--no-renames', cleanSha], options),
  ]);
  const commitInfo = parseCommitLine(headerRaw, cleanSha) ?? { sha: cleanSha, shortSha: cleanSha.slice(0, 7), subject: '', author: '', timestamp: 0 };
  const filesMap = parseNameStatus(nameStatusRaw);
  if (filesMap.size > 0) applyNumstat(filesMap, numstatRaw);

  const files = [...filesMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  let diffs: FileDiff[] = [];
  if (options.includeDiffs !== false && files.length) {
    const wanted = options.paths ? new Set(options.paths) : undefined;
    const selected = wanted ? files.filter(f => wanted.has(f.path)) : files;
    diffs = await collectTrackedDiffs(root, selected, ['show', '--format=', '--no-renames', '--no-color', '--no-ext-diff', commitInfo.sha], options);
  }
  return { commit: commitInfo, files, diffs };
}
