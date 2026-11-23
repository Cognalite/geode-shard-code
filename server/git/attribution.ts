// Delegation attribution (D4): snapshot the working tree before and after a delegation and
// distinguish reported writes from changes merely observed during the run.
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { samePath } from '@geode/shard-sdk/server';
import { git, runGit, type GitOptions } from './exec';
import { status } from './service';

type Signal = Pick<GitOptions, 'signal'>;

/** Content fingerprints of every changed file; files equal to HEAD are absent. */
export type Snapshot = { root: string; head: string | null; files: Record<string, string> };

export const DELETED = 'deleted';

export async function snapshot(folder: string, options: Signal = {}): Promise<Snapshot> {
  const current = await status(folder, options);
  const files: Record<string, string> = {};
  const present: string[] = [];
  for (const file of current.files) {
    if (file.status === 'deleted') files[file.path] = DELETED;
    // A submodule's own state is its commit; contents inside it are another repository's business.
    else if (file.submodule) files[file.path] = `submodule:${(await runGit(join(current.root, file.path), ['rev-parse', 'HEAD'], options)).stdout.trim()}`;
    else present.push(file.path);
  }
  if (present.length) {
    const batch = await runGit(current.root, ['hash-object', '--stdin-paths'], { ...options, stdin: `${present.join('\n')}\n` });
    const hashes = batch.code === 0 ? batch.stdout.split('\n') : [];
    for (const [index, path] of present.entries()) {
      // A file that vanished or cannot be read mid-run fails the batch; hash the rest one by one.
      files[path] = hashes[index]?.trim() || (await runGit(current.root, ['hash-object', '--', path], options)).stdout.trim() || 'unreadable';
    }
  }
  return { root: current.root, head: current.head, files };
}

export type AttributedFile = {
  path: string;
  /** `both`: reported by the harness and changed; `git`: changed but not reported. */
  source: 'both' | 'git';
  /** Only reported writes have harness evidence; observed changes may have been made by the owner. */
  confidence: 'reported' | 'observed';
  /** Fingerprint after the delegation; `clean` when the delegation committed or reverted it. */
  fingerprint: string;
};

export type DelegationChanges = {
  id: string;
  harness: string;
  root: string;
  head: { before: string | null; after: string | null };
  files: AttributedFile[];
  /** Reported writes that left no net change. */
  unchanged: string[];
};

/** Repository-relative form of a harness path reported relative to `cwd`. Outside paths are dropped. */
export function toRepoPath(root: string, cwd: string, path: string): string | null {
  const absolute = isAbsolute(path) ? path : resolve(cwd, path);
  const inside = relative(root, absolute);
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) return null;
  return inside.split(sep).join('/');
}

export async function attribute(input: { id: string; harness: string; cwd: string; before: Snapshot; after: Snapshot; reported: string[] }, options: Signal = {}): Promise<DelegationChanges> {
  const { before, after } = input;
  const changed = new Set<string>();
  for (const path of new Set([...Object.keys(before.files), ...Object.keys(after.files)])) {
    if (before.files[path] !== after.files[path]) changed.add(path);
  }
  // HEAD movement also exposes committed changes, but does not prove who made them.
  if (after.head && after.head !== before.head) {
    const range = before.head ? [before.head, after.head] : [after.head];
    const committed = before.head
      ? await git(after.root, ['diff', '--name-only', '-z', '--no-renames', ...range, '--'], options)
      : await git(after.root, ['ls-tree', '-r', '--name-only', '-z', after.head], options);
    for (const path of committed.split('\0')) if (path) changed.add(path);
  }
  const reported = new Set(input.reported.map(path => toRepoPath(after.root, input.cwd, path)).filter((path): path is string => !!path));
  const files = [...changed].sort().map(path => ({
    path, source: reported.has(path) ? 'both' as const : 'git' as const,
    confidence: reported.has(path) ? 'reported' as const : 'observed' as const,
    fingerprint: after.files[path] ?? 'clean',
  }));
  return { id: input.id, harness: input.harness, root: after.root, head: { before: before.head, after: after.head }, files, unchanged: [...reported].filter(path => !changed.has(path)).sort() };
}

export type CurrentAttribution = { delegationId: string; harness: string; source: AttributedFile['source']; confidence: AttributedFile['confidence']; changedSince: boolean };

/**
 * For the diff widget: which delegation last reported or observed each currently changed file.
 * An observed entry identifies the run's observation window, never the file's author.
 * `changedSince` is true when the file has changed again after that delegation finished.
 */
export function attributeCurrent(now: Snapshot, ledger: DelegationChanges[]): Record<string, CurrentAttribution | null> {
  const out: Record<string, CurrentAttribution | null> = {};
  for (const path of Object.keys(now.files).sort()) {
    let found: CurrentAttribution | null = null;
    for (let index = ledger.length - 1; index >= 0 && !found; index--) {
      const entry = ledger[index]!;
      if (!samePath(entry.root, now.root)) continue;
      const file = entry.files.find(item => item.path === path);
      if (file) found = {
        delegationId: entry.id, harness: entry.harness, source: file.source,
        // Persisted ledgers from before confidence was explicit still contain the evidence source.
        confidence: file.confidence ?? (file.source === 'both' ? 'reported' : 'observed'),
        changedSince: file.fingerprint !== now.files[path],
      };
    }
    out[path] = found;
  }
  return out;
}
