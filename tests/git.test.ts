// Read-only Git inspection, local branch switch/create, and removed mutating routes (404) tests (D10 / D11 / R15).
import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RouteInput, ShardContext } from '@geode/shard-sdk/server';
import { CodeEngine } from '../server/engine';
import { git } from '../server/git/exec';
import { createGitRoutes } from '../server/git/routes';
import { createRoutes } from '../server/routes';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeReq(method: string, path: string, body?: unknown): RouteInput {
  return {
    method,
    path,
    headers: body !== undefined ? [['content-type', 'application/json']] : [],
    ...(body !== undefined ? { body: Buffer.from(JSON.stringify(body), 'utf8').toString('base64') } : {}),
  };
}

async function initRepoWithBareRemote(baseDir: string): Promise<{ repoDir: string; remoteDir: string }> {
  const remoteDir = join(baseDir, 'remote.git');
  const repoDir = join(baseDir, 'repo');
  mkdirSync(remoteDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  await git(remoteDir, ['init', '--bare']);
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Geode Test']);
  await git(repoDir, ['config', 'user.email', 'test@geode.invalid']);
  await git(repoDir, ['remote', 'add', 'origin', remoteDir]);
  writeFileSync(join(repoDir, 'README.md'), '# Demo\nline 2\n', 'utf8');
  await git(repoDir, ['add', '-A']);
  await git(repoDir, ['commit', '-m', 'Initial commit']);
  await git(repoDir, ['push', '-u', 'origin', 'main']);
  return { repoDir, remoteDir };
}

describe('Code Mode read-only Git tab & branch routes (D10 / R15)', () => {
  it('degrades gracefully for plain non-git folders', async () => {
    const dir = tempDir('geode-git-plain-');
    const plain = join(dir, 'plain-folder');
    mkdirSync(plain, { recursive: true });
    const engine = new CodeEngine({ storagePath: join(dir, 'storage'), idleReapMs: 0 });
    const routes = createRoutes(engine, [createGitRoutes(engine)]);
    try {
      const thread = await engine.createThread({ cwd: plain, harness: 'claude' });
      const res = await routes(makeReq('GET', `/threads/${thread.id}/git/status`), new AbortController().signal, {} as ShardContext);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ isRepo: false });
    } finally {
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports read-only working-tree diffs, branch-diff, commits, local branch create/switch, and returns 404 on removed mutation routes', async () => {
    const dir = tempDir('geode-git-readonly-');
    const { repoDir } = await initRepoWithBareRemote(dir);
    const engine = new CodeEngine({ storagePath: join(dir, 'storage'), idleReapMs: 0 });
    const routes = createRoutes(engine, [createGitRoutes(engine)]);
    const ctx = {} as ShardContext;
    const sig = new AbortController().signal;

    try {
      const project = engine.createProject({ path: repoDir, name: 'Demo', defaultBranch: 'main' });
      const thread = await engine.createThread({ projectId: project.id, harness: 'claude' });

      // Removed mutating working-tree endpoints must return 404 (R15)
      for (const removed of ['stage', 'unstage', 'discard', 'commit', 'push', 'commit-and-push']) {
        const res = await routes(makeReq('POST', `/threads/${thread.id}/git/${removed}`, { path: 'README.md', message: 'nope', confirm: true }), sig, ctx);
        expect(res.status).toBe(404);
      }

      // Create a feature branch and switch back/forth cleanly
      const createBranchRes = await routes(makeReq('POST', `/threads/${thread.id}/git/branches/create`, { branch: 'feat/demo' }), sig, ctx);
      expect(createBranchRes.status).toBe(200);
      const switchMain = await routes(makeReq('POST', `/threads/${thread.id}/git/branches/switch`, { branch: 'main' }), sig, ctx);
      expect(switchMain.status).toBe(200);
      const switchFeat = await routes(makeReq('POST', `/threads/${thread.id}/git/branches/switch`, { branch: 'feat/demo' }), sig, ctx);
      expect(switchFeat.status).toBe(200);

      // Modify tracked file + add untracked file with spaces & brackets
      writeFileSync(join(repoDir, 'README.md'), '# Demo\nline 2\nline 3\n', 'utf8');
      const specialName = 'notes [draft] 1.txt';
      writeFileSync(join(repoDir, specialName), 'hello special\n', 'utf8');

      // Status reports both files cleanly
      const stRes = await routes(makeReq('GET', `/threads/${thread.id}/git/status`), sig, ctx);
      expect(stRes.status).toBe(200);
      const stPayload = await stRes.json() as { isRepo: boolean; status: { branch: string; files: Array<{ path: string; status: string }> } };
      expect(stPayload.isRepo).toBe(true);
      expect(stPayload.status.branch).toBe('feat/demo');
      expect(stPayload.status.files.map(f => f.path)).toContain(specialName);
      expect(stPayload.status.files.map(f => f.path)).toContain('README.md');

      // Working-tree diff works for special filename with scope=all
      const diffRes = await routes(makeReq('GET', `/threads/${thread.id}/git/diff?path=${encodeURIComponent(specialName)}&scope=all`), sig, ctx);
      expect(diffRes.status).toBe(200);
      const diffPayload = await diffRes.json() as { files: Array<{ path: string; patch: string }> };
      expect(diffPayload.files.length).toBe(1);
      expect(diffPayload.files[0]!.patch).toContain('+hello special');

      // Commit via git CLI (as coding harnesses do) -> branch-diff and recent commits reflect it immediately
      await git(repoDir, ['add', specialName]);
      await git(repoDir, ['commit', '-m', 'Add special notes']);

      const bDiffRes = await routes(makeReq('GET', `/threads/${thread.id}/git/branch-diff`), sig, ctx);
      expect(bDiffRes.status).toBe(200);
      const bDiffBody = await bDiffRes.json() as { baseBranch: string; files: Array<{ path: string }>; diffs: Array<{ patch: string }> };
      expect(bDiffBody.baseBranch).toBe('main');
      expect(bDiffBody.files.map(f => f.path)).toEqual([specialName]);
      expect(bDiffBody.diffs[0]!.patch).toContain('+hello special');

      const commitsRes = await routes(makeReq('GET', `/threads/${thread.id}/git/commits?limit=50`), sig, ctx);
      expect(commitsRes.status).toBe(200);
      const commitsBody = await commitsRes.json() as { commits: Array<{ sha: string; subject: string }> };
      expect(commitsBody.commits.length).toBe(2);
      expect(commitsBody.commits[0]!.subject).toBe('Add special notes');

      const detailRes = await routes(makeReq('GET', `/threads/${thread.id}/git/commits/${commitsBody.commits[0]!.sha}`), sig, ctx);
      expect(detailRes.status).toBe(200);
      const detailBody = await detailRes.json() as { files: Array<{ path: string }>; diffs: Array<{ patch: string }> };
      expect(detailBody.files.map(f => f.path)).toEqual([specialName]);
      expect(detailBody.diffs[0]!.patch).toContain('+hello special');

      // Project-scoped git routes work before any thread starts (draft right-sidebar & header git popup)
      const projStRes = await routes(makeReq('GET', `/projects/${project.id}/git/status`), sig, ctx);
      expect(projStRes.status).toBe(200);
      const projStBody = await projStRes.json() as { isRepo: boolean; status: { branch: string } };
      expect(projStBody.isRepo).toBe(true);
      expect(projStBody.status.branch).toBe('feat/demo');

      // Pull requests endpoint degrades gracefully on a local repo without a GitHub remote
      const prsRes = await routes(makeReq('GET', `/projects/${project.id}/git/prs`), sig, ctx);
      expect(prsRes.status).toBe(200);
      const prsBody = await prsRes.json() as { available: boolean; currentBranch: string | null; prs: unknown[] };
      expect(prsBody.available).toBe(false);
      expect(prsBody.currentBranch).toBe('feat/demo');
      expect(prsBody.prs).toEqual([]);
    } finally {
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
