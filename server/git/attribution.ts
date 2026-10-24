// Delegation attribution (D4): snapshot the working tree before and after a delegation and
// combine the difference with the files the harness reported, so each change names its delegation.
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { git, type GitOptions } from './exec';
import { status } from './service';

type Signal = Pick<GitOptions, 'signal'>;

/** Content fingerprints of every changed file; files equal to HEAD are absent. */
export type Snapshot = { root: string; head: string | null; files: Record<string, string> };

export const DELETED = 'deleted';

export async function snapshot(folder: string, options: Signal = {}): Promise<Snapshot> {
  const current = await status(folder, options);
  const files: Record<string, string> = {};
  const present = current.files.filter(file => file.status !== 'deleted');
  for (const file of current.files) if (file.status === 'deleted') files[file.path] = DELETED;
  if (present.length) {
    const hashes = (await git(current.root, ['hash-object', '--stdin-paths'], { ...options, stdin: `${present.map(file => file.path).join('\n')}\n` })).split('\n');
    present.forEach((file, index) => { files[file.path] = hashes[index]?.trim() || 'unreadable'; });
  }
  return { root: current.root, head: current.head, files };
}

export type AttributedFile = {
  path: string;
  /** `harness`: reported by the harness and changed; `git`: changed but not reported (for example by a shell command). */
  source: 'both' | 'git';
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
  // Commits the harness made move HEAD; their files belong to this delegation too.
  if (after.head && after.head !== before.head) {
    const range = before.head ? [before.head, after.head] : [after.head];
    const committed = before.head
      ? await git(after.root, ['diff', '--name-only', '-z', '--no-renames', ...range, '--'], options)
      : await git(after.root, ['ls-tree', '-r', '--name-only', '-z', after.head], options);
    for (const path of committed.split('\0')) if (path) changed.add(path);
  }
  const reported = new Set(input.reported.map(path => toRepoPath(after.root, input.cwd, path)).filter((path): path is string => !!path));
  const files = [...changed].sort().map(path => ({ path, source: reported.has(path) ? 'both' as const : 'git' as const, fingerprint: after.files[path] ?? 'clean' }));
  return { id: input.id, harness: input.harness, root: after.root, head: { before: before.head, after: after.head }, files, unchanged: [...reported].filter(path => !changed.has(path)).sort() };
}

export type CurrentAttribution = { delegationId: string; harness: string; source: AttributedFile['source']; changedSince: boolean };

/**
 * For the diff widget: which delegation last changed each currently changed file.
 * `changedSince` is true when the file has changed again after that delegation finished.
 */
export function attributeCurrent(now: Snapshot, ledger: DelegationChanges[]): Record<string, CurrentAttribution | null> {
  const out: Record<string, CurrentAttribution | null> = {};
  for (const path of Object.keys(now.files).sort()) {
    let found: CurrentAttribution | null = null;
    for (let index = ledger.length - 1; index >= 0 && !found; index--) {
      const entry = ledger[index]!;
      if (entry.root !== now.root) continue;
      const file = entry.files.find(item => item.path === path);
      if (file) found = { delegationId: entry.id, harness: entry.harness, source: file.source, changedSince: file.fingerprint !== now.files[path] };
    }
    out[path] = found;
  }
  return out;
}
