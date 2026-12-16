// Managed worktree coordinator: creation, mid-thread handoff, and safe auto-cleanup.
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { samePath } from '@geode/shard-sdk/server';
import type { ThreadRecord } from '../../shared/types';
import { CodeEngine, EngineError } from '../engine';
import { GitError, runGit } from './exec';
import { detectDefaultBranch, repositoryRoot, status as gitStatus, withRepoLock } from './service';
import { cleanupWorktrees, createWorktree, worktreeSlug, worktrees, type CleanupReport, type Worktree } from './worktrees';

export interface CreateManagedWorktreeInput { name?: string; base?: string; signal?: AbortSignal }
export interface WorktreeHandoffInput { name?: string; base?: string; carryChanges?: boolean; signal?: AbortSignal }
export interface WorktreeHandoffResult { thread: ThreadRecord; worktree: Worktree; carriedChanges: boolean }
export interface WorktreeSwitchResult { thread: ThreadRecord; worktree: Worktree }
export interface ThreadWorktreeStatus {
  isRepo: boolean; isWorktree: boolean; cwd: string;
  branch: string | null; baseBranch: string | null; worktrees: Worktree[];
}

async function requireRepoRoot(folder: string, message: string, signal?: AbortSignal): Promise<string> {
  const root = await repositoryRoot(folder, { signal });
  if (!root) throw new EngineError(400, 'not_a_repository', message);
  return root;
}

export async function createManagedWorktree(engine: CodeEngine, folder: string, input: CreateManagedWorktreeInput = {}): Promise<Worktree> {
  const { settings } = engine.getSettings();
  const root = await requireRepoRoot(folder, 'Folder is not inside a git repository.', input.signal);
  const baseSlug = worktreeSlug(input.name?.trim() || '') || `task-${randomBytes(3).toString('hex')}`;
  const { branchPrefix, location } = settings.worktrees;
  return withRepoLock(root, async () => {
    let candidate = baseSlug;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return await createWorktree(
          root,
          { name: candidate, branchPrefix, location, ...(input.base?.trim() ? { base: input.base.trim() } : {}) },
          { signal: input.signal },
        );
      } catch (error) {
        if (error instanceof GitError && (error.code === 'worktree_exists' || error.code === 'branch_checked_out')) {
          candidate = `${baseSlug}-${randomBytes(2).toString('hex')}`;
          continue;
        }
        throw error;
      }
    }
    throw new EngineError(409, 'worktree_exists', 'Could not allocate a unique worktree name.');
  }, { signal: input.signal });
}

/** Move an existing thread into a new managed worktree, optionally carrying uncommitted edits safely. */
export async function handoffThreadToWorktree(engine: CodeEngine, threadId: string, input: WorktreeHandoffInput = {}): Promise<WorktreeHandoffResult> {
  const thread = engine.requireThread(threadId);
  const repoRoot = await requireRepoRoot(thread.cwd, 'This thread folder is not a git repository.', input.signal);
  const sourceStatus = await gitStatus(repoRoot, { signal: input.signal });
  const suggestedName = input.name?.trim() || (thread.title && thread.title !== 'New thread' ? thread.title : undefined);
  const created = await createManagedWorktree(engine, repoRoot, { name: suggestedName, base: input.base, signal: input.signal });

  let carriedChanges = false;
  if (input.carryChanges !== false && sourceStatus.files.length > 0) {
    // Non-destructively replicate tracked diffs + untracked files into the new worktree.
    const diffRes = await runGit(sourceStatus.root, ['diff', 'HEAD', '--binary'], { signal: input.signal });
    if (diffRes.code === 0 && diffRes.stdout.trim()) {
      const applied = await runGit(created.path, ['apply', '--whitespace=nowarn'], { stdin: diffRes.stdout, signal: input.signal });
      if (applied.code === 0) carriedChanges = true;
    }
    const untracked = sourceStatus.files.filter(f => f.status === 'untracked');
    if (untracked.length) {
      const copied = await Promise.all(untracked.map(async file => {
        const dst = join(created.path, file.path);
        try { await mkdir(dirname(dst), { recursive: true }); await copyFile(join(sourceStatus.root, file.path), dst); return true; }
        catch { return false; }
      }));
      if (copied.some(Boolean)) carriedChanges = true;
    }
  }

  const branchName = created.branch ?? created.path;
  const updated = await engine.rebindThreadWorktree(threadId, created.path, branchName);
  const notice = engine.store.appendEvent(threadId, null, 'notice', {
    kind: 'worktree_handoff', worktreePath: created.path, worktreeBranch: branchName, carriedChanges,
    text: `Moved thread to worktree ${branchName} (${created.path})${carriedChanges ? ' with uncommitted edits carried over' : ''}.`,
  });
  engine.emit('event.append', notice, threadId);
  engine.emit('git.changed', { threadId, worktreePath: created.path, branch: branchName }, threadId);
  return { thread: updated, worktree: created, carriedChanges };
}

/** Switch an idle thread cleanly to an existing worktree or back to the main checkout (D11 / R16). */
export async function switchThreadWorktree(engine: CodeEngine, threadId: string, targetPath: string, signal?: AbortSignal): Promise<WorktreeSwitchResult> {
  const thread = engine.requireThread(threadId);
  if (thread.status === 'running' || engine.isRunning(threadId)) {
    throw new EngineError(409, 'thread_running', 'Wait for the current turn to finish before switching worktrees.');
  }
  const cleanPath = typeof targetPath === 'string' ? targetPath.trim() : '';
  if (!cleanPath) throw new EngineError(400, 'invalid_path', 'Target worktree path is required.');
  const repoRoot = await requireRepoRoot(thread.cwd, 'This thread folder is not a git repository.', signal);

  const list = await worktrees(repoRoot, { signal });
  const resolvedTarget = resolve(cleanPath);
  const target = list.find(w => !w.bare && !w.prunable && samePath(w.path, resolvedTarget));
  if (!target) throw new EngineError(404, 'worktree_not_found', 'Target worktree does not belong to this repository.');

  if (samePath(thread.cwd, target.path) && (target.main ? !thread.worktreePath : Boolean(thread.worktreePath))) {
    return { thread, worktree: target };
  }

  const branchLabel = target.branch ?? target.path;
  const updated = await engine.rebindThreadWorktree(threadId, target.path, target.main ? null : branchLabel, { isMainCheckout: target.main });
  const notice = engine.store.appendEvent(threadId, null, 'notice', {
    kind: 'worktree_switch',
    worktreePath: target.main ? null : target.path,
    worktreeBranch: target.main ? null : branchLabel,
    isMainCheckout: target.main,
    text: target.main ? `Switched thread to main checkout (${branchLabel}).` : `Switched thread to worktree ${branchLabel} (${target.path}).`,
  });
  engine.emit('event.append', notice, threadId);
  engine.emit('git.changed', { threadId, cwd: target.path, branch: target.branch }, threadId);
  return { thread: updated, worktree: target };
}

/** Build a reservation callback that protects worktrees owned by active or unsettled threads. */
function buildReservation(engine: CodeEngine, excludeThreadId?: string): (path: string) => (() => void) | undefined {
  const activePaths: string[] = [];
  for (const t of engine.store.listThreads({ includeChildren: true })) {
    if ((excludeThreadId && t.id === excludeThreadId) || !t.worktreePath) continue;
    if (!t.settledAt || engine.isRunning(t.id) || engine.hasWarmSession(t.id)) activePaths.push(resolve(t.worktreePath));
  }
  return (candidatePath: string) => {
    const resolved = resolve(candidatePath);
    return activePaths.some(busy => samePath(busy, resolved)) ? undefined : () => {};
  };
}

/** Safely clean up clean, merged Code Mode worktrees for a repo (never deleting dirty/unmerged/locked/active ones). */
export async function cleanupRepoWorktrees(
  engine: CodeEngine,
  folder: string,
  options: { dryRun?: boolean; excludeThreadId?: string; signal?: AbortSignal } = {},
): Promise<CleanupReport> {
  const { settings } = engine.getSettings();
  const root = await requireRepoRoot(folder, 'Folder is not inside a git repository.', options.signal);
  // Run cleanup from the main worktree so `samePath(tree.path, root)` never skips the settled secondary worktree.
  const main = (await worktrees(root, { signal: options.signal })).find(w => w.main)?.path ?? root;
  return withRepoLock(main, () => cleanupWorktrees(
    main,
    { branchPrefix: settings.worktrees.branchPrefix, dryRun: options.dryRun },
    { signal: options.signal, reserve: buildReservation(engine, options.excludeThreadId) },
  ), { signal: options.signal });
}

/** Hook wired to `engine.onWorktreeCandidateCleanup` on thread settle / delete. */
export async function cleanupThreadWorktree(engine: CodeEngine, thread: ThreadRecord): Promise<CleanupReport | null> {
  if (!thread.worktreePath) return null;
  const project = thread.projectId ? engine.store.getProject(thread.projectId) : null;
  const root = await repositoryRoot(project?.path ?? thread.worktreePath).catch(() => null);
  return root ? cleanupRepoWorktrees(engine, root, { excludeThreadId: thread.id }) : null;
}

export async function getThreadWorktreeStatus(engine: CodeEngine, threadId: string, signal?: AbortSignal): Promise<ThreadWorktreeStatus> {
  const thread = engine.requireThread(threadId);
  const root = await repositoryRoot(thread.cwd, { signal });
  if (!root) return { isRepo: false, isWorktree: false, cwd: thread.cwd, branch: null, baseBranch: null, worktrees: [] };
  const project = thread.projectId ? engine.store.getProject(thread.projectId) : null;
  const [list, baseBranch, headBranch] = await Promise.all([
    worktrees(root, { signal }),
    detectDefaultBranch(root, project?.defaultBranch, { signal }),
    runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal }).then(r => r.code === 0 ? r.stdout.trim() : null),
  ]);
  const current = list.find(w => samePath(w.path, root));
  return {
    isRepo: true,
    isWorktree: Boolean(current && !current.main) || Boolean(thread.worktreePath),
    cwd: thread.cwd,
    branch: headBranch,
    baseBranch,
    worktrees: list,
  };
}
