// Managed worktree creation, mid-thread handoff, and safe auto-cleanup tests (Stage 06).
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RouteInput, ShardContext } from '@geode/shard-sdk/server';
import { CodeEngine } from '../server/engine';
import { cleanupThreadWorktree, handoffThreadToWorktree } from '../server/git/coordinator';
import { git } from '../server/git/exec';
import { createGitRoutes } from '../server/git/routes';
import { createRoutes } from '../server/routes';
import { defaultSettings } from '../server/settings';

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

async function initRepo(repoDir: string): Promise<void> {
  mkdirSync(repoDir, { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Geode Test']);
  await git(repoDir, ['config', 'user.email', 'test@geode.invalid']);
  writeFileSync(join(repoDir, 'app.ts'), 'export const v = 1;\n', 'utf8');
  await git(repoDir, ['add', '-A']);
  await git(repoDir, ['commit', '-m', 'Initial']);
}

describe('Code Mode Worktree lifecycle (Stage 06)', () => {
  it('creates worktrees with custom root & geode/ prefix, performs mid-thread handoff carrying edits, and enforces cleanup guards', async () => {
    const dir = tempDir('geode-wt-');
    const repoDir = join(dir, 'demo-repo');
    const customWtRoot = join(dir, 'custom-worktrees');
    await initRepo(repoDir);

    const engine = new CodeEngine({ storagePath: join(dir, 'storage'), idleReapMs: 0 });
    engine.onWorktreeCandidateCleanup = async thread => {
      await cleanupThreadWorktree(engine, thread);
    };
    const routes = createRoutes(engine, [createGitRoutes(engine)]);
    const ctx = {} as ShardContext;
    const sig = new AbortController().signal;

    try {
      const settings = defaultSettings();
      settings.worktrees.location = customWtRoot;
      settings.worktrees.branchPrefix = 'geode/';
      settings.worktrees.autoCleanup = true;
      await engine.putSettings(settings);

      const project = engine.createProject({ path: repoDir, name: 'demo-repo', defaultBranch: 'main' });

      // 1. One-click worktree thread creation via POST /threads
      const createRes = await routes(makeReq('POST', '/threads', {
        projectId: project.id,
        title: 'Clean Merged Feature',
        harness: 'claude',
        createWorktree: true,
      }), sig, ctx);
      expect(createRes.status).toBe(201);
      const { thread: wtMerged } = await createRes.json() as { thread: { id: string; cwd: string; worktreePath: string; worktreeBranch: string } };
      expect(wtMerged.worktreeBranch).toBe('geode/clean-merged-feature');
      expect(wtMerged.worktreePath.startsWith(customWtRoot)).toBe(true);
      expect(existsSync(wtMerged.worktreePath)).toBe(true);

      // 2. Create a second worktree that stays DIRTY (must NEVER be auto-cleaned)
      const createDirty = await routes(makeReq('POST', '/threads', {
        projectId: project.id,
        title: 'Dirty Feature',
        harness: 'claude',
        createWorktree: true,
      }), sig, ctx);
      const { thread: wtDirty } = await createDirty.json() as { thread: { id: string; worktreePath: string } };
      writeFileSync(join(wtDirty.worktreePath, 'uncommitted.txt'), 'keep me\n', 'utf8');

      // 3. Create a third worktree with an UNMERGED commit (must NEVER be auto-cleaned)
      const createUnmerged = await routes(makeReq('POST', '/threads', {
        projectId: project.id,
        title: 'Unmerged Feature',
        harness: 'claude',
        createWorktree: true,
      }), sig, ctx);
      const { thread: wtUnmerged } = await createUnmerged.json() as { thread: { id: string; worktreePath: string } };
      writeFileSync(join(wtUnmerged.worktreePath, 'feature.ts'), 'export const f = true;\n', 'utf8');
      await git(wtUnmerged.worktreePath, ['add', '-A']);
      await git(wtUnmerged.worktreePath, ['commit', '-m', 'Unmerged commit']);

      // 4. Create a fourth worktree that is LOCKED (must NEVER be auto-cleaned)
      const createLocked = await routes(makeReq('POST', '/threads', {
        projectId: project.id,
        title: 'Locked Feature',
        harness: 'claude',
        createWorktree: true,
      }), sig, ctx);
      const { thread: wtLocked } = await createLocked.json() as { thread: { id: string; worktreePath: string } };
      await git(repoDir, ['worktree', 'lock', wtLocked.worktreePath]);

      // Settle all 4 -> ONLY the clean, merged, unlocked worktree is auto-removed!
      await engine.settleThread(wtMerged.id);
      await engine.settleThread(wtDirty.id);
      await engine.settleThread(wtUnmerged.id);
      await engine.settleThread(wtLocked.id);

      expect(existsSync(wtMerged.worktreePath)).toBe(false);
      expect(existsSync(wtDirty.worktreePath)).toBe(true);
      expect(existsSync(wtUnmerged.worktreePath)).toBe(true);
      expect(existsSync(wtLocked.worktreePath)).toBe(true);

      // 5. Mid-thread worktree handoff from local thread carrying uncommitted tracked + untracked edits
      const localThread = await engine.createThread({ projectId: project.id, title: 'Handoff Local', harness: 'claude' });
      engine.store.updateThread(localThread.id, { nativeSessionId: 'old_sess_123' });
      writeFileSync(join(repoDir, 'app.ts'), 'export const v = 2;\n', 'utf8');
      writeFileSync(join(repoDir, 'extra.txt'), 'carried untracked\n', 'utf8');

      const handoff = await handoffThreadToWorktree(engine, localThread.id, { name: 'mid-thread-move' });
      expect(handoff.carriedChanges).toBe(true);
      expect(handoff.thread.worktreeBranch).toBe('geode/mid-thread-move');
      expect(handoff.thread.cwd).toBe(handoff.worktree.path);
      expect(handoff.thread.nativeSessionId).toBeNull();
      expect(readFileSync(join(handoff.worktree.path, 'app.ts'), 'utf8').replace(/\r\n/g, '\n')).toBe('export const v = 2;\n');
      expect(readFileSync(join(handoff.worktree.path, 'extra.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('carried untracked\n');

      // 6. Real worktree switching via POST /threads/:id/worktree-switch (D11 / R16)
      //    a) Switch idle thread to another existing worktree (wtDirty)
      engine.store.updateThread(localThread.id, { nativeSessionId: 'sess_before_switch' });
      const swToDirty = await routes(makeReq('POST', `/threads/${localThread.id}/worktree-switch`, { path: wtDirty.worktreePath }), sig, ctx);
      expect(swToDirty.status).toBe(200);
      const swToDirtyBody = await swToDirty.json() as { thread: { cwd: string; worktreePath: string | null; worktreeBranch: string | null; nativeSessionId: string | null } };
      expect(swToDirtyBody.thread.cwd).toBe(wtDirty.worktreePath);
      expect(swToDirtyBody.thread.worktreePath).toBe(wtDirty.worktreePath);
      expect(swToDirtyBody.thread.worktreeBranch).toBeTruthy();
      expect(swToDirtyBody.thread.nativeSessionId).toBeNull();
      expect(engine.getThreadDetail(localThread.id).events.some(e => e.kind === 'notice' && e.payload.kind === 'worktree_switch')).toBe(true);

      //    b) Switch back to main checkout -> clears worktreePath & worktreeBranch so autoCleanup never deletes main checkout
      const swToMain = await routes(makeReq('POST', `/threads/${localThread.id}/worktree-switch`, { path: repoDir }), sig, ctx);
      expect(swToMain.status).toBe(200);
      const swToMainBody = await swToMain.json() as { thread: { cwd: string; worktreePath: string | null; worktreeBranch: string | null } };
      expect(swToMainBody.thread.cwd).toBe(repoDir);
      expect(swToMainBody.thread.worktreePath).toBeNull();
      expect(swToMainBody.thread.worktreeBranch).toBeNull();
      expect(engine.getThreadDetail(localThread.id).events.some(e => e.kind === 'notice' && e.payload.kind === 'worktree_switch' && e.payload.isMainCheckout === true)).toBe(true);

      //    b2) Switching to the already-current checkout is a clean no-op (keeps nativeSessionId, no duplicate notice)
      const noticesBeforeNoop = engine.getThreadDetail(localThread.id).events.filter(e => e.kind === 'notice' && e.payload.kind === 'worktree_switch').length;
      engine.store.updateThread(localThread.id, { nativeSessionId: 'sess-keep' });
      const swNoop = await routes(makeReq('POST', `/threads/${localThread.id}/worktree-switch`, { path: repoDir }), sig, ctx);
      expect(swNoop.status).toBe(200);
      expect(engine.store.getThread(localThread.id)?.nativeSessionId).toBe('sess-keep');
      expect(engine.getThreadDetail(localThread.id).events.filter(e => e.kind === 'notice' && e.payload.kind === 'worktree_switch').length).toBe(noticesBeforeNoop);

      //    c) Unknown / external path rejected with 404
      const swBadPath = await routes(makeReq('POST', `/threads/${localThread.id}/worktree-switch`, { path: dir }), sig, ctx);
      expect(swBadPath.status).toBe(404);

      //    d) Switching while thread is running rejected with 409
      engine.store.updateThread(localThread.id, { status: 'running' });
      const swWhileRunning = await routes(makeReq('POST', `/threads/${localThread.id}/worktree-switch`, { path: wtDirty.worktreePath }), sig, ctx);
      expect(swWhileRunning.status).toBe(409);
      engine.store.updateThread(localThread.id, { status: 'idle' });
    } finally {
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
