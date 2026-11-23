import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { attribute, attributeCurrent, snapshot } from '../server/git/attribution';
import { GitError, runGit } from '../server/git/exec';
import { branches, commit, createBranch, diff, push, repositoryRoot, status, switchBranch } from '../server/git/service';
import { cleanupWorktrees, createWorktree, worktreePath, worktrees, worktreeSlug } from '../server/git/worktrees';
import { FolderBusyError, FolderLocks } from '../server/delegations';
import { alive, cleanupTemps, git, groupAlive, repo, tempDir, testOn, waitFor } from './helpers';

afterAll(cleanupTemps);
const code = async (promise: Promise<unknown>) => { try { await promise; return 'resolved'; } catch (error) { return (error as GitError).code; } };

describe('status and diff', () => {
  test('reports branch, changed files with counts and totals', async () => {
    const dir = repo({ 'a.txt': 'one\ntwo\nthree\n', 'gone.txt': 'bye\n', 'img.bin': 'x' });
    writeFileSync(join(dir, 'a.txt'), 'one\n2\nthree\nfour\n');
    rmSync(join(dir, 'gone.txt'));
    writeFileSync(join(dir, 'new.txt'), 'n1\nn2\n');
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub/deep.txt'), 'deep\n');
    writeFileSync(join(dir, 'img.bin'), Buffer.from([0, 1, 2, 0]));
    writeFileSync(join(dir, 'staged.txt'), 's\n');
    git(dir, 'add', 'staged.txt');
    const result = await status(join(dir, 'sub'));
    expect(result).toMatchObject({ root: realpathSync(dir), branch: 'main', ahead: 0, behind: 0 });
    expect(result.head).toMatch(/^[0-9a-f]{40}$/);
    expect(result.files).toEqual([
      { path: 'a.txt', status: 'modified', staged: false, additions: 2, deletions: 1, binary: false },
      { path: 'gone.txt', status: 'deleted', staged: false, additions: 0, deletions: 1, binary: false },
      { path: 'img.bin', status: 'modified', staged: false, additions: 0, deletions: 0, binary: true },
      { path: 'new.txt', status: 'untracked', staged: false, additions: 2, deletions: 0, binary: false },
      { path: 'staged.txt', status: 'added', staged: true, additions: 1, deletions: 0, binary: false },
      { path: 'sub/deep.txt', status: 'untracked', staged: false, additions: 1, deletions: 0, binary: false },
    ]);
    expect(result.totals).toEqual({ files: 6, additions: 6, deletions: 2 });
  });

  test('works before the first commit and outside repositories', async () => {
    const dir = tempDir();
    expect(await repositoryRoot(dir)).toBeNull();
    expect(await code(status(dir))).toBe('not_a_repository');
    git(dir, 'init', '-q', '-b', 'trunk');
    writeFileSync(join(dir, 'x.txt'), 'x\n');
    git(dir, 'add', 'x.txt');
    expect(await status(dir)).toMatchObject({ branch: 'trunk', head: null, files: [{ path: 'x.txt', status: 'added', additions: 1 }] });
    expect((await diff(dir))[0]!.patch).toContain('+x');
  });

  test('ahead/behind follows the upstream', async () => {
    const remote = tempDir();
    git(remote, 'init', '-q', '--bare', '-b', 'main');
    const dir = repo();
    git(dir, 'remote', 'add', 'origin', remote);
    git(dir, 'push', '-q', '-u', 'origin', 'main');
    writeFileSync(join(dir, 'b.txt'), 'b\n');
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'b');
    expect(await status(dir)).toMatchObject({ upstream: 'origin/main', ahead: 1, behind: 0 });
  });

  test('diff covers tracked and untracked files only, bounded per file', async () => {
    const dir = repo({ 'a.txt': 'one\n' });
    writeFileSync(join(dir, 'a.txt'), 'uno\n');
    writeFileSync(join(dir, 'big.txt'), 'line\n'.repeat(10_000));
    const all = await diff(dir, { maxBytesPerFile: 4096 });
    expect(all.map(file => [file.path, file.status, file.truncated])).toEqual([['a.txt', 'modified', false], ['big.txt', 'untracked', true]]);
    expect(all[0]!.patch).toContain('-one\n+uno');
    expect(all[1]!.patch.length).toBeLessThanOrEqual(4096);
    expect(await diff(dir, { paths: ['a.txt', '../../etc/passwd', 'README.md'] })).toHaveLength(1);
  });
});

describe('branches, commit and push', () => {
  test('push ignores matching defaults and push remotes and updates only the current upstream branch', async () => {
    const remote = tempDir(), unintended = tempDir(), dir = repo();
    git(remote, 'init', '-q', '--bare', '-b', 'main');
    git(unintended, 'init', '-q', '--bare', '-b', 'main');
    git(dir, 'remote', 'add', 'origin', remote);
    git(dir, 'remote', 'add', 'unintended', unintended);
    git(dir, 'push', '-q', '-u', 'origin', 'main');
    git(dir, 'switch', '-q', '-c', 'other');
    git(dir, 'push', '-q', '-u', 'origin', 'other');
    git(dir, 'push', '-q', 'unintended', 'main', 'other');
    const otherBefore = git(remote, 'rev-parse', 'other').trim();
    writeFileSync(join(dir, 'other.txt'), 'keep local\n');
    await commit(dir, 'unpublished other branch');
    git(dir, 'switch', '-q', 'main');
    writeFileSync(join(dir, 'README.md'), 'publish current branch\n');
    const current = await commit(dir, 'intended push');
    git(dir, 'config', 'push.default', 'matching');
    // First cover matching on the correct remote, then a pushRemote override.
    expect(await push(dir)).toEqual({ branch: 'main', remote: 'origin', upstream: 'origin/main' });
    expect(git(remote, 'rev-parse', 'main').trim()).toBe(current.sha);
    expect(git(remote, 'rev-parse', 'other').trim()).toBe(otherBefore);
    git(dir, 'config', 'branch.main.pushRemote', 'unintended');
    writeFileSync(join(dir, 'README.md'), 'another current branch change\n');
    const next = await commit(dir, 'still push upstream');
    await push(dir);
    expect(git(remote, 'rev-parse', 'main').trim()).toBe(next.sha);
    expect(git(unintended, 'rev-parse', 'main').trim()).not.toBe(next.sha);
    expect(git(unintended, 'rev-parse', 'other').trim()).toBe(otherBefore);
  });

  test('push resolves remote names containing slashes and an upstream with a different branch name', async () => {
    const remote = tempDir(), dir = repo();
    git(remote, 'init', '-q', '--bare', '-b', 'main');
    git(dir, 'remote', 'add', 'team/origin', remote);
    git(dir, 'push', '-q', '-u', 'team/origin', 'refs/heads/main:refs/heads/published');
    git(dir, 'config', 'push.default', 'simple');
    writeFileSync(join(dir, 'README.md'), 'update published\n');
    const current = await commit(dir, 'update upstream');
    expect(await push(dir)).toEqual({ branch: 'main', remote: 'team/origin', upstream: 'team/origin/published' });
    expect(git(remote, 'rev-parse', 'published').trim()).toBe(current.sha);
    expect(git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads').trim()).toBe('refs/heads/published');
  });

  test('create and switch branches; invalid and unknown names are refused', async () => {
    const dir = repo();
    expect((await createBranch(dir, 'geode/feature')).branch).toBe('geode/feature');
    expect((await switchBranch(dir, 'main')).branch).toBe('main');
    expect((await branches(dir)).map(branch => [branch.name, branch.current])).toEqual([['geode/feature', false], ['main', true]]);
    expect(await code(createBranch(dir, 'bad..name'))).toBe('invalid_name');
    expect(await code(createBranch(dir, '-x'))).toBe('invalid_name');
    expect(await code(createBranch(dir, 'geode/feature'))).toBe('branch_exists');
    expect(await code(switchBranch(dir, 'missing'))).toBe('unknown_branch');
  });

  test('commit stages everything with the message; empty commits and messages are refused', async () => {
    const dir = repo();
    expect(await code(commit(dir, 'nothing'))).toBe('nothing_to_commit');
    writeFileSync(join(dir, 'README.md'), 'changed\n');
    writeFileSync(join(dir, 'new.txt'), 'new\n');
    expect(await code(commit(dir, '   '))).toBe('invalid_message');
    const result = await commit(dir, 'Add new.txt\n\n- and change README');
    expect(result).toMatchObject({ branch: 'main', files: 2 });
    expect(git(dir, 'log', '-1', '--format=%B').trim()).toBe('Add new.txt\n\n- and change README');
    expect((await status(dir)).files).toEqual([]);
  });

  test('push sets the upstream first, then pushes to it; rejection is reported, never forced', async () => {
    const remote = tempDir();
    git(remote, 'init', '-q', '--bare', '-b', 'main');
    const dir = repo();
    expect(await code(push(dir))).toBe('no_remote');
    git(dir, 'remote', 'add', 'origin', remote);
    await createBranch(dir, 'geode/work');
    writeFileSync(join(dir, 'w.txt'), 'w\n');
    await commit(dir, 'work');
    expect(await push(dir)).toEqual({ branch: 'geode/work', remote: 'origin', upstream: 'origin/geode/work' });
    expect(git(remote, 'rev-parse', 'geode/work').trim()).toBe(git(dir, 'rev-parse', 'HEAD').trim());
    writeFileSync(join(dir, 'w.txt'), 'w2\n');
    await commit(dir, 'more');
    expect(await push(dir)).toMatchObject({ upstream: 'origin/geode/work' });
    // Someone else pushes; ours is now behind and must not overwrite theirs.
    const other = tempDir();
    git(other, 'clone', '-q', '-b', 'geode/work', remote, '.');
    git(other, 'config', 'user.email', 'o@example.com'); git(other, 'config', 'user.name', 'O');
    writeFileSync(join(other, 'o.txt'), 'o\n'); git(other, 'add', '-A'); git(other, 'commit', '-q', '-m', 'other'); git(other, 'push', '-q');
    writeFileSync(join(dir, 'w.txt'), 'w3\n');
    await commit(dir, 'conflicting');
    expect(await code(push(dir))).toBe('push_rejected');
    expect(git(remote, 'log', '-1', '--format=%s', 'geode/work').trim()).toBe('other');
    git(dir, 'switch', '-q', '--detach');
    expect(await code(push(dir))).toBe('detached_head');
  });
});

describe('worktrees', () => {
  test('create under the default sibling folder with the branch prefix, and list them', async () => {
    const dir = repo();
    const created = await createWorktree(dir, { name: 'Fix Login Bug!', branchPrefix: 'geode/' });
    expect(created).toMatchObject({ branch: 'geode/fix-login-bug', main: false, detached: false });
    expect(created.path).toBe(realpathSync(join(dir, '..', `${basename(dir)}-worktrees`, 'fix-login-bug')));
    expect((await worktrees(created.path)).map(tree => [tree.branch, tree.main])).toEqual([['main', true], ['geode/fix-login-bug', false]]);
    expect(await code(createWorktree(dir, { name: 'fix login bug', branchPrefix: 'geode/' }))).toBe('worktree_exists');
    expect(await code(createWorktree(dir, { name: '***' }))).toBe('invalid_name');
    expect(await code(createWorktree(dir, { name: 'x', location: 'relative/path' }))).toBe('invalid_location');
  });

  test('a configured location nests by repository name', () => {
    const app = resolve('/src/app'), wt = resolve('/var/wt');
    expect(worktreePath(app, 'task', wt)).toBe(join(wt, 'app', 'task'));
    expect(worktreePath(app, 'task')).toBe(join(resolve('/src'), 'app-worktrees', 'task'));
    expect(worktreeSlug('  Ünïcode & spaces..x  ')).toBe('unicode-spaces.x');
  });

  test('cleanup removes merged clean prefixed worktrees and missing folders only', async () => {
    const dir = repo();
    const location = tempDir();
    const merged = await createWorktree(dir, { name: 'merged', branchPrefix: 'geode/', location });
    const dirty = await createWorktree(dir, { name: 'dirty', branchPrefix: 'geode/', location });
    const open = await createWorktree(dir, { name: 'open', branchPrefix: 'geode/', location });
    const missing = await createWorktree(dir, { name: 'missing', branchPrefix: 'geode/', location });
    const foreign = await createWorktree(dir, { name: 'foreign', branchPrefix: 'other/', location });
    writeFileSync(join(dirty.path, 'scratch.txt'), 'wip\n');
    writeFileSync(join(open.path, 'feature.txt'), 'f\n');
    git(open.path, 'add', '-A'); git(open.path, 'commit', '-q', '-m', 'unmerged work');
    rmSync(missing.path, { recursive: true, force: true });
    const preview = await cleanupWorktrees(dir, { branchPrefix: 'geode/', dryRun: true });
    expect(preview.removed.map(entry => entry.branch).sort()).toEqual(['geode/merged', 'geode/missing']);
    expect(existsSync(merged.path)).toBe(true);
    const report = await cleanupWorktrees(dir, { branchPrefix: 'geode/' });
    expect(report.target).toBe('main');
    expect(Object.fromEntries(report.kept.map(entry => [entry.branch, entry.reason]))).toEqual({ 'geode/dirty': 'uncommitted changes', 'geode/open': 'not merged into main', 'other/foreign': 'not a Code Mode branch' });
    expect(report.removed.map(entry => [entry.branch, entry.reason]).sort()).toEqual([['geode/merged', 'merged into main'], ['geode/missing', 'folder missing']]);
    expect(existsSync(merged.path)).toBe(false);
    expect((await branches(dir)).map(branch => branch.name)).not.toContain('geode/merged');
    expect((await worktrees(dir)).map(tree => tree.branch).sort()).toEqual(['geode/dirty', 'geode/open', 'main', 'other/foreign']);
    expect(existsSync(foreign.path)).toBe(true);
  });
});

describe('delegation attribution', () => {
  test('owner-only edits during a delegation are observations, not reported harness writes', async () => {
    const dir = repo({ 'owner.txt': 'before\n' });
    const before = await snapshot(dir);
    writeFileSync(join(dir, 'owner.txt'), 'owner edit during the run\n');
    const after = await snapshot(dir);
    const changes = await attribute({ id: 'observing', harness: 'claude', cwd: dir, before, after, reported: [] });
    expect(changes.files).toEqual([{ path: 'owner.txt', source: 'git', confidence: 'observed', fingerprint: after.files['owner.txt']! }]);
    expect(attributeCurrent(after, [changes])['owner.txt']).toMatchObject({ delegationId: 'observing', confidence: 'observed', changedSince: false });
  });

  test('changes made during a delegation are attributed to it, combining git state and harness reports', async () => {
    const dir = repo({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' });
    writeFileSync(join(dir, 'b.txt'), 'owner edit before\n');
    const before = await snapshot(dir);
    writeFileSync(join(dir, 'a.txt'), 'harness edit\n');
    writeFileSync(join(dir, 'made-by-shell.txt'), 'x\n');
    writeFileSync(join(dir, 'c.txt'), 'c\n');
    const after = await snapshot(dir);
    const changes = await attribute({ id: 'd1', harness: 'claude', cwd: dir, before, after, reported: ['a.txt', join(dir, 'c.txt'), '/elsewhere/x.txt'] });
    expect(changes.files).toEqual([
      { path: 'a.txt', source: 'both', confidence: 'reported', fingerprint: after.files['a.txt']! },
      { path: 'made-by-shell.txt', source: 'git', confidence: 'observed', fingerprint: after.files['made-by-shell.txt']! },
    ]);
    expect(changes.unchanged).toEqual(['c.txt']);
    // The owner's earlier edit to b.txt stays unattributed; a later edit marks a.txt as changed since.
    writeFileSync(join(dir, 'a.txt'), 'owner tweak after\n');
    const now = await snapshot(dir);
    expect(attributeCurrent(now, [changes])).toEqual({
      'a.txt': { delegationId: 'd1', harness: 'claude', source: 'both', confidence: 'reported', changedSince: true },
      'b.txt': null,
      'made-by-shell.txt': { delegationId: 'd1', harness: 'claude', source: 'git', confidence: 'observed', changedSince: false },
    });
  });

  test('unreported commits are preserved as observations through HEAD movement', async () => {
    const dir = repo();
    const before = await snapshot(dir);
    writeFileSync(join(dir, 'feature.ts'), 'export {};\n');
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'harness commit');
    const after = await snapshot(dir);
    const changes = await attribute({ id: 'd2', harness: 'codex', cwd: join(dir), before, after, reported: [] });
    expect(changes.files).toEqual([{ path: 'feature.ts', source: 'git', confidence: 'observed', fingerprint: 'clean' }]);
    expect(changes.head.after).not.toBe(changes.head.before);
  });

  test('the latest delegation wins for files changed twice', async () => {
    const dir = repo();
    const s0 = await snapshot(dir);
    writeFileSync(join(dir, 'x.txt'), '1\n');
    const s1 = await snapshot(dir);
    const first = await attribute({ id: 'first', harness: 'claude', cwd: dir, before: s0, after: s1, reported: ['x.txt'] });
    writeFileSync(join(dir, 'x.txt'), '2\n');
    const s2 = await snapshot(dir);
    const second = await attribute({ id: 'second', harness: 'pi', cwd: dir, before: s1, after: s2, reported: ['x.txt'] });
    expect(attributeCurrent(s2, [first, second])['x.txt']).toMatchObject({ delegationId: 'second', changedSince: false });
    const observed = await attribute({ id: 'observing', harness: 'pi', cwd: dir, before: s1, after: s2, reported: [] });
    expect(attributeCurrent(s2, [first, observed])['x.txt']).toMatchObject({ delegationId: 'observing', confidence: 'observed' });
  });

  test('old ledgers infer confidence from evidence rather than treating all changes as authored', async () => {
    const now = { root: '/repo', head: null, files: { 'reported.txt': 'a', 'observed.txt': 'b' } };
    const ledger = [{ id: 'old', harness: 'codex', root: now.root, head: { before: null, after: null }, unchanged: [], files: [
      { path: 'reported.txt', source: 'both', fingerprint: 'a' },
      { path: 'observed.txt', source: 'git', fingerprint: 'b' },
    ] }] as unknown as Parameters<typeof attributeCurrent>[1];
    const current = attributeCurrent(now, ledger);
    expect(current['reported.txt']).toMatchObject({ confidence: 'reported' });
    expect(current['observed.txt']).toMatchObject({ confidence: 'observed' });
  });
});

describe('git process trees', () => {
  for (const mode of ['cancel', 'timeout'] as const) {
    test(`git ${mode} stops hooks and their descendants`, async () => {
      const dir = repo(), pidfile = join(tempDir(), 'pids.json');
      const hookScript = join(tempDir(), 'pre-commit.ts');
      writeFileSync(hookScript, `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
child.once('spawn', () => writeFileSync(${JSON.stringify(pidfile)}, JSON.stringify({ root: process.ppid, hook: process.pid, child: child.pid })));
setInterval(() => {}, 1000);
`);
      const hook = join(dir, '.git/hooks/pre-commit');
      writeFileSync(hook, `#!/bin/sh\nexec "${process.execPath.replaceAll('\\', '/')}" "${hookScript.replaceAll('\\', '/')}"\n`, { mode: 0o755 });
      const controller = new AbortController();
      const pending = runGit(dir, ['commit', '--allow-empty', '-m', 'blocked by hook'], {
        signal: controller.signal, timeoutMs: mode === 'timeout' ? 500 : 10_000,
      }).then(result => result, error => error as GitError);
      let pids: { root: number; hook: number; child: number } | undefined;
      try {
        pids = JSON.parse(await waitFor(() => existsSync(pidfile) && readFileSync(pidfile, 'utf8')));
        expect(alive(pids!.child)).toBe(true);
        if (mode === 'cancel') controller.abort();
        else await Bun.sleep(550);
        await waitFor(() => !alive(pids!.hook) && !alive(pids!.child), 1000);
        expect(groupAlive(pids!.root)).toBe(false);
        const result = await pending;
        if (mode === 'cancel') expect(result).toMatchObject({ code: 'cancelled' });
        else { expect(result).not.toBeInstanceOf(GitError); expect(result.code).not.toBe(0); }
      } finally {
        // Also clean up the deliberately exposed leak when this regression runs before the fix.
        controller.abort();
        for (const pid of [pids?.hook, pids?.child]) if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
        await pending;
      }
    });
  }
});

describe('same-folder collisions (O6)', () => {
  test('a second delegation in the same work tree is refused, naming the running one; worktrees are separate', async () => {
    const dir = repo();
    mkdirSync(join(dir, 'pkg'));
    const locks = new FolderLocks();
    const release = await locks.acquire({ id: 'd1', harness: 'claude', title: 'Refactor parser', folder: dir, startedAt: 1 });
    const refused = await locks.acquire({ id: 'd2', harness: 'codex', title: 'Add tests', folder: join(dir, 'pkg'), startedAt: 2 }).catch(error => error);
    expect(refused).toBeInstanceOf(FolderBusyError);
    expect(refused.code).toBe('folder_busy');
    expect(refused.message).toContain('"Refactor parser" (Claude Code, delegation d1) is already running in');
    expect(refused.message).toContain('worktree');
    const tree = await createWorktree(dir, { name: 'parallel', branchPrefix: 'geode/' });
    const other = await locks.acquire({ id: 'd3', harness: 'codex', title: 'Add tests', folder: tree.path, startedAt: 3 });
    expect(locks.running().map(entry => entry.id)).toEqual(['d1', 'd3']);
    release(); other();
    expect(locks.running()).toEqual([]);
    (await locks.acquire({ id: 'd4', harness: 'pi', title: 'Again', folder: dir, startedAt: 4 }))();
  });

  test('concurrent claims for one folder admit exactly one', async () => {
    const dir = repo();
    const locks = new FolderLocks();
    const results = await Promise.allSettled(['a', 'b', 'c'].map(id => locks.acquire({ id, harness: 'claude', title: id, folder: dir, startedAt: 0 })));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  });
});

describe('attribution edge cases', () => {
  test('submodules are fingerprinted by their commit, not hashed as files', async () => {
    const inner = repo({ 'lib.txt': 'v1\n' });
    const outer = repo();
    git(outer, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'vendor/lib');
    git(outer, 'commit', '-q', '-m', 'add submodule');
    const before = await snapshot(outer);
    writeFileSync(join(outer, 'vendor/lib/lib.txt'), 'v2\n');
    git(join(outer, 'vendor/lib'), 'commit', '-q', '-am', 'bump');
    const after = await snapshot(outer);
    expect(after.files['vendor/lib']).toMatch(/^submodule:[0-9a-f]{40}$/);
    const changes = await attribute({ id: 's', harness: 'claude', cwd: outer, before, after, reported: [] });
    expect(changes.files.map(file => file.path)).toEqual(['vendor/lib']);
  });
});

async function assertLiteralDiffs(names: string[], untracked: string) {
  const dir = repo(Object.fromEntries(names.map(name => [name, 'before\n'])));
  for (const [index, name] of names.entries()) writeFileSync(join(dir, name), `change-${index}\n`);
  for (const [index, name] of names.entries()) {
    const selected = await diff(dir, { paths: [name] });
    expect(selected).toHaveLength(1);
    expect(selected[0]!.patch).toContain(`+change-${index}`);
    expect(selected[0]!.patch.match(/^diff --git /gm)).toHaveLength(1);
  }
  const all = await diff(dir);
  expect(all).toHaveLength(names.length);
  for (const file of all) expect(file.patch.match(/^diff --git /gm)).toHaveLength(1);
  writeFileSync(join(dir, untracked), 'untracked\n');
  expect((await diff(dir, { paths: [untracked] }))[0]!.patch).toContain('+untracked');
}

test('file diffs treat bracket globs as literal filenames (R5.3)', async () => {
  await assertLiteralDiffs(['route[1].ts', 'route1.ts', 'route[a-z].ts'], 'new[1].ts');
});

testOn('posix', 'file diffs treat POSIX wildcards and pathspec magic as literal filenames (R5.3)', async () => {
  await assertLiteralDiffs(['route[1].ts', 'route1.ts', 'star*.ts', 'star-other.ts', 'query?.ts', 'query1.ts', ':(glob)*.ts'], 'new[1]*?.ts');
});

testOn('windows', 'file diffs treat Windows-legal glob and special characters as literal filenames (R5.3)', async () => {
  await assertLiteralDiffs(['route[1].ts', 'route1.ts', 'brace{a,b}.ts', 'bang!x.ts', 'hash#1.ts'], 'new[1]{a}.ts');
});
