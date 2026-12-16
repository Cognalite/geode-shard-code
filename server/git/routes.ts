// HTTP route group for Git inspection, local branch/worktree operations, and GitHub Pull Requests.
import { samePath, type RouteInput } from '@geode/shard-sdk/server';
import { CodeEngine, EngineError } from '../engine';
import { json, parseJsonBody as parseBody, type ExtraRouteHandler } from '../routes';
import { cleanupRepoWorktrees, getThreadWorktreeStatus, handoffThreadToWorktree, switchThreadWorktree } from './coordinator';
import { GitError } from './exec';
import {
  checkoutPullRequest, closePullRequest, commentPullRequest, createPullRequest,
  getPullRequestDetail, listPullRequests, markPullRequestReady, mergePullRequest, reopenPullRequest,
} from './prs';
import {
  branchDiff, branches, commitDetail, createBranch, detectDefaultBranch, diff,
  recentCommits, repositoryRoot, status as gitStatus, switchBranch, withRepoLock, type DiffScope,
} from './service';
import { worktrees } from './worktrees';

const BAD_REQUEST_CODES = new Set([
  'not_a_repository', 'file_not_changed', 'unknown_branch', 'invalid_pr', 'invalid_comment',
  'invalid_name', 'invalid_commit', 'invalid_path', 'detached_head',
]);
const CONFLICT_CODES = new Set(['worktree_exists', 'branch_exists', 'branch_checked_out']);

function mapGitError(error: unknown): never {
  if (error instanceof EngineError) throw error;
  if (error instanceof GitError) {
    const status = BAD_REQUEST_CODES.has(error.code) ? 400 : CONFLICT_CODES.has(error.code) ? 409 : 500;
    throw new EngineError(status, error.code, error.message);
  }
  throw error;
}

interface GitTarget {
  cwd: string;
  defaultBranch?: string | null;
  threadId?: string;
  projectId?: string | null;
  hasWorktreePath?: boolean;
}

async function handleGitSubroute(
  engine: CodeEngine,
  target: GitTarget,
  sub: string,
  method: string,
  input: RouteInput,
  url: URL,
  signal: AbortSignal,
): Promise<Response | null> {
  const emitGitChanged = () => engine.emit(
    'git.changed',
    { ...(target.threadId ? { threadId: target.threadId } : {}), ...(target.projectId ? { projectId: target.projectId } : {}) },
    target.threadId,
  );

  if (sub === 'status' && method === 'GET') {
    const root = await repositoryRoot(target.cwd, { signal });
    if (!root) return json({ isRepo: false, cwd: target.cwd });
    const [st, baseBranch, wtList] = await Promise.all([
      gitStatus(root, { signal }),
      detectDefaultBranch(root, target.defaultBranch, { signal }),
      worktrees(root, { signal }),
    ]);
    const currentWt = wtList.find(w => samePath(w.path, root));
    return json({
      isRepo: true, cwd: target.cwd, status: st, baseBranch,
      isWorktree: Boolean(currentWt && !currentWt.main) || Boolean(target.hasWorktreePath),
      worktrees: wtList,
    });
  }

  if (sub === 'diff' && method === 'GET') {
    const filePath = url.searchParams.get('path');
    const scopeParam = url.searchParams.get('scope');
    const scope: DiffScope = scopeParam === 'staged' || scopeParam === 'unstaged' ? scopeParam : 'all';
    return json({ files: await diff(target.cwd, { signal, scope, ...(filePath ? { paths: [filePath] } : {}) }) });
  }

  if (sub === 'branch-diff' && method === 'GET') {
    const filePath = url.searchParams.get('path');
    return json(await branchDiff(target.cwd, {
      signal,
      base: url.searchParams.get('base') ?? target.defaultBranch ?? null,
      includeDiffs: url.searchParams.get('diffs') !== '0',
      ...(filePath ? { paths: [filePath] } : {}),
    }));
  }

  if (sub === 'commits' && method === 'GET') {
    const limit = Number(url.searchParams.get('limit') || 50);
    return json({ commits: await recentCommits(target.cwd, { signal, limit: Number.isFinite(limit) ? limit : 50 }) });
  }

  const commitMatch = sub.match(/^commits\/([^/]+)$/);
  if (commitMatch && method === 'GET') {
    const filePath = url.searchParams.get('path');
    return json(await commitDetail(target.cwd, decodeURIComponent(commitMatch[1]!), {
      signal,
      includeDiffs: url.searchParams.get('diffs') !== '0',
      ...(filePath ? { paths: [filePath] } : {}),
    }));
  }

  if (sub === 'branches' && method === 'GET') {
    const [branchList, wtList] = await Promise.all([branches(target.cwd, { signal }), worktrees(target.cwd, { signal })]);
    return json({ branches: branchList, worktrees: wtList });
  }

  if ((sub === 'branches/switch' || sub === 'branches/create') && method === 'POST') {
    const body = parseBody<{ branch: string; from?: string }>(input);
    const st = await withRepoLock(
      target.cwd,
      () => sub === 'branches/switch'
        ? switchBranch(target.cwd, body.branch ?? '', { signal })
        : createBranch(target.cwd, body.branch ?? '', { from: body.from, signal }),
      { signal },
    );
    emitGitChanged();
    return json({ status: st });
  }

  // ---- Pull Requests (GitHub CLI `gh`) ----
  if (sub === 'prs' && method === 'GET') return json(await listPullRequests(target.cwd, { signal }));

  if (sub === 'prs' && method === 'POST') {
    const body = parseBody<{ title: string; body?: string; base?: string; draft?: boolean }>(input);
    const pr = await withRepoLock(
      target.cwd,
      () => createPullRequest(target.cwd, { title: body.title ?? '', body: body.body, base: body.base, draft: Boolean(body.draft) }, { signal }),
      { signal },
    );
    emitGitChanged();
    return json({ pr }, 201);
  }

  const prDetailMatch = sub.match(/^prs\/(\d+)$/);
  if (prDetailMatch && method === 'GET') return json({ pr: await getPullRequestDetail(target.cwd, Number(prDetailMatch[1]!), { signal }) });

  const prActionMatch = sub.match(/^prs\/(\d+)\/(checkout|merge|ready|close|reopen|comment)$/);
  if (prActionMatch && method === 'POST') {
    const num = Number(prActionMatch[1]!), action = prActionMatch[2]!;
    if (action === 'checkout') await withRepoLock(target.cwd, () => checkoutPullRequest(target.cwd, num, { signal }), { signal });
    else if (action === 'merge') {
      const body = input.body ? parseBody<{ method?: 'merge' | 'squash' | 'rebase' }>(input) : {};
      await withRepoLock(target.cwd, () => mergePullRequest(target.cwd, num, body.method ?? 'squash', { signal }), { signal });
    } else if (action === 'ready') await markPullRequestReady(target.cwd, num, { signal });
    else if (action === 'close') await closePullRequest(target.cwd, num, { signal });
    else if (action === 'reopen') await reopenPullRequest(target.cwd, num, { signal });
    else {
      await commentPullRequest(target.cwd, num, parseBody<{ body: string }>(input).body ?? '', { signal });
      return json({ ok: true });
    }
    emitGitChanged();
    return json({ ok: true });
  }

  return null;
}

export function createGitRoutes(engine: CodeEngine): ExtraRouteHandler {
  const run = async (fn: () => Promise<Response | null>): Promise<Response | null> => {
    try { return await fn(); } catch (error) { mapGitError(error); }
  };
  return async (input, url, signal) => {
    const path = url.pathname, method = input.method.toUpperCase();

    const wtMatch = path.match(/^\/threads\/([^/]+)\/worktrees$/);
    if (wtMatch && method === 'GET') return run(async () => json(await getThreadWorktreeStatus(engine, decodeURIComponent(wtMatch[1]!), signal)));

    const wtHandoffMatch = path.match(/^\/threads\/([^/]+)\/worktree-handoff$/);
    if (wtHandoffMatch && method === 'POST') {
      const body = input.body ? parseBody<{ name?: string; base?: string; carryChanges?: boolean }>(input) : {};
      return run(async () => json(await handoffThreadToWorktree(engine, decodeURIComponent(wtHandoffMatch[1]!), { ...body, signal }), 201));
    }

    const wtSwitchMatch = path.match(/^\/threads\/([^/]+)\/worktree-switch$/);
    if (wtSwitchMatch && method === 'POST') {
      const body = parseBody<{ path?: string }>(input);
      return run(async () => json(await switchThreadWorktree(engine, decodeURIComponent(wtSwitchMatch[1]!), body.path ?? '', signal)));
    }

    const wtCleanupMatch = path.match(/^\/threads\/([^/]+)\/worktrees\/cleanup$/);
    if (wtCleanupMatch && method === 'POST') {
      const threadId = decodeURIComponent(wtCleanupMatch[1]!);
      const thread = engine.requireThread(threadId);
      const body = input.body ? parseBody<{ dryRun?: boolean }>(input) : {};
      return run(async () => {
        const report = await cleanupRepoWorktrees(engine, thread.cwd, { dryRun: body.dryRun, signal });
        engine.emit('git.changed', { threadId, projectId: thread.projectId }, threadId);
        return json({ report });
      });
    }

    const threadGitMatch = path.match(/^\/threads\/([^/]+)\/git\/(.+)$/);
    if (threadGitMatch) {
      const threadId = decodeURIComponent(threadGitMatch[1]!);
      const sub = threadGitMatch[2]!;
      const thread = engine.requireThread(threadId);
      const project = thread.projectId ? engine.store.getProject(thread.projectId) : null;
      return run(() => handleGitSubroute(
        engine,
        { cwd: thread.cwd, defaultBranch: project?.defaultBranch ?? null, threadId, projectId: thread.projectId, hasWorktreePath: Boolean(thread.worktreePath) },
        threadGitMatch[2]!, method, input, url, signal,
      ));
    }

    const projectGitMatch = path.match(/^\/projects\/([^/]+)\/git\/(.+)$/);
    if (projectGitMatch) {
      const projectId = decodeURIComponent(projectGitMatch[1]!);
      const project = engine.store.getProject(projectId);
      if (!project) throw new EngineError(404, 'project_not_found', 'Project not found.');
      return run(() => handleGitSubroute(
        engine,
        { cwd: project.path, defaultBranch: project.defaultBranch ?? null, projectId },
        projectGitMatch[2]!, method, input, url, signal,
      ));
    }

    return null;
  };
}
