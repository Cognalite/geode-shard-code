// Worktrees on request (D9): list, create under the configured location and prefix, clean up merged or missing ones.
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { samePath } from '@geode/shard-sdk/server';
import { GitError, failure, git, runGit, type GitOptions } from './exec';
import { checkBranchName, requireRoot } from './service';

type Signal = Pick<GitOptions, 'signal'>;

export type Worktree = {
  path: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  /** Its folder is gone; `git worktree prune` would remove the record. */
  prunable: boolean;
  /** The repository's main worktree. */
  main: boolean;
};

export async function worktrees(folder: string, options: Signal = {}): Promise<Worktree[]> {
  const root = await requireRoot(folder, options);
  const raw = await git(root, ['worktree', 'list', '--porcelain', '-z'], options);
  const list: Worktree[] = [];
  let current: Worktree | undefined;
  for (const field of raw.split('\0')) {
    if (!field) { if (current) list.push(current); current = undefined; continue; }
    const space = field.indexOf(' ');
    const key = space === -1 ? field : field.slice(0, space), value = space === -1 ? '' : field.slice(space + 1);
    if (key === 'worktree') current = { path: resolve(value), head: null, branch: null, detached: false, bare: false, locked: false, prunable: false, main: list.length === 0 };
    else if (!current) continue;
    else if (key === 'HEAD') current.head = /^0+$/.test(value) ? null : value;
    else if (key === 'branch') current.branch = value.replace(/^refs\/heads\//, '');
    else if (key === 'detached') current.detached = true;
    else if (key === 'bare') current.bare = true;
    else if (key === 'locked') current.locked = true;
    else if (key === 'prunable') current.prunable = true;
  }
  if (current) list.push(current);
  return list;
}

/** A folder-safe slug for worktree folders and branch names. */
export function worktreeSlug(name: string): string {
  return name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').replace(/\.{2,}/g, '.').slice(0, 48).replace(/[-.]+$/, '');
}

/** `<location>/<repo>/<slug>` when a location is set, else `<repo parent>/<repo>-worktrees/<slug>`. */
export function worktreePath(mainRoot: string, slug: string, location = ''): string {
  const repo = basename(mainRoot);
  const base = location.trim();
  if (base && !isAbsolute(base)) throw new GitError('invalid_location', 'The worktree location must be an absolute folder.');
  return base ? join(resolve(base), repo, slug) : join(dirname(mainRoot), `${repo}-worktrees`, slug);
}

export async function createWorktree(folder: string, request: { name: string; branchPrefix?: string; location?: string; base?: string }, options: Signal = {}): Promise<Worktree> {
  const root = await requireRoot(folder, options);
  const list = await worktrees(root, options);
  const main = list.find(tree => tree.main)!;
  const slug = worktreeSlug(request.name);
  if (!slug) throw new GitError('invalid_name', 'Name the worktree with at least one letter or digit.');
  const branch = await checkBranchName(root, `${request.branchPrefix ?? ''}${slug}`, options);
  const path = worktreePath(main.path, slug, request.location);
  if (existsSync(path)) throw new GitError('worktree_exists', `${path} already exists. Choose another worktree name.`);
  const exists = (await runGit(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], options)).code === 0;
  const args = exists ? ['worktree', 'add', path, branch] : ['worktree', 'add', '-b', branch, path, ...(request.base ? [request.base] : [])];
  const result = await runGit(root, args, options);
  if (result.code !== 0) throw failure(args, result, /already (checked out|used by worktree)/i.test(result.stderr) ? 'branch_checked_out' : 'git_failed');
  const real = await realpath(path);
  const created = (await worktrees(root, options)).find(tree => samePath(tree.path, real) || samePath(tree.path, path));
  if (!created) throw new GitError('git_failed', `git did not report the new worktree at ${path}.`);
  return created;
}

export type CleanupEntry = { path: string; branch: string | null; reason: string };
export type CleanupReport = { target: string | null; removed: CleanupEntry[]; kept: CleanupEntry[] };

/**
 * Remove worktrees whose folders are gone, and clean worktrees whose prefixed branch is merged into
 * the main worktree's branch (also deleting that branch with a safe `git branch -d`).
 * Dirty, locked, main and current worktrees are always kept. `dryRun` reports without changing anything.
 */
export async function cleanupWorktrees(folder: string, request: { branchPrefix?: string; dryRun?: boolean } = {}, options: Signal & { reserve?(path: string): (() => void) | undefined } = {}): Promise<CleanupReport> {
  const root = await requireRoot(folder, options);
  const list = await worktrees(root, options);
  const main = list.find(tree => tree.main)!;
  const target = main.branch;
  const report: CleanupReport = { target, removed: [], kept: [] };
  let prune = false;
  let canPrune = true;
  const releases: (() => void)[] = [];
  try {
    for (const tree of list) {
      const entry = (reason: string) => ({ path: tree.path, branch: tree.branch, reason });
      if (tree.main || tree.bare) continue;
      if (samePath(tree.path, root)) { report.kept.push(entry('current folder')); continue; }
      if (tree.locked) { report.kept.push(entry('locked')); continue; }
      if (options.reserve) {
        const release = options.reserve(tree.path);
        if (!release) {
          report.kept.push(entry('delegation running or cleanup in progress'));
          if (tree.prunable || !existsSync(tree.path)) canPrune = false;
          continue;
        }
        releases.push(release);
      }
      if (tree.prunable || !existsSync(tree.path)) { report.removed.push(entry('folder missing')); prune = true; continue; }
      if (request.branchPrefix && !tree.branch?.startsWith(request.branchPrefix)) { report.kept.push(entry('not a Code Mode branch')); continue; }
      if (!tree.branch || !target) { report.kept.push(entry('detached')); continue; }
      const merged = (await runGit(root, ['merge-base', '--is-ancestor', tree.branch, target], options)).code === 0;
      if (!merged) { report.kept.push(entry(`not merged into ${target}`)); continue; }
      const dirty = (await git(tree.path, ['status', '--porcelain', '--untracked-files=all'], options)).trim();
      if (dirty) { report.kept.push(entry('uncommitted changes')); continue; }
      if (!request.dryRun) {
        await git(root, ['worktree', 'remove', tree.path], options);
        await git(root, ['branch', '-d', tree.branch], options);
      }
      report.removed.push(entry(`merged into ${target}`));
    }
    if (prune && canPrune && !request.dryRun) await git(root, ['worktree', 'prune'], options);
    return report;
  } finally { for (const release of releases) release(); }
}
