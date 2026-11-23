// Same-folder collision policy (D9, O6): one running delegation per working tree.
// A second delegation is refused, never queued, naming the running one and suggesting a worktree.
import { realpath } from 'node:fs/promises';
import { samePath } from '@geode/shard-sdk/server';
import { repositoryRoot } from './git/service';
import { HARNESS_NAMES, type HarnessId } from './harness/types';
import { CodeError } from './errors';

export type RunningDelegation = { id: string; harness: HarnessId; title: string; folder: string; startedAt: number };

export class FolderBusyError extends Error {
  readonly code = 'folder_busy';
  constructor(readonly running: RunningDelegation, readonly key: string) {
    super(`"${running.title}" (${HARNESS_NAMES[running.harness]}, delegation ${running.id}) is already running in ${key}. `
      + 'Start this delegation in a separate worktree (create one with its own branch), or wait for the running one to finish.');
  }
}

/** The collision key: the git work tree containing `folder`, or the folder itself outside git. */
export async function folderKey(folder: string): Promise<string> {
  return await repositoryRoot(folder) ?? await realpath(folder);
}

export class FolderLocks {
  private readonly held = new Map<string, RunningDelegation>();
  private readonly cleaning = new Set<string>();

  private findHeld(path: string): RunningDelegation | undefined {
    for (const [heldPath, running] of this.held) if (samePath(heldPath, path)) return running;
  }

  private isCleaning(path: string): boolean {
    for (const cleaningPath of this.cleaning) if (samePath(cleaningPath, path)) return true;
    return false;
  }

  /** Claims `folder` for `delegation`; returns the release function. Throws FolderBusyError when taken. */
  async acquire(delegation: RunningDelegation): Promise<() => void> {
    const key = await folderKey(delegation.folder);
    if (this.isCleaning(key)) throw new CodeError('folder_busy', `The worktree ${key} is being cleaned up. Choose another worktree or retry once cleanup finishes.`, 409);
    const running = this.findHeld(key);
    if (running && running.id !== delegation.id) throw new FolderBusyError(running, key);
    this.held.set(key, delegation);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.held.get(key)?.id === delegation.id) this.held.delete(key);
    };
  }

  running(): RunningDelegation[] { return [...this.held.values()]; }

  /** Worktree list paths are canonical roots, including missing folders that cannot be realpathed. */
  reserveCleanup(path: string): (() => void) | undefined {
    if (this.findHeld(path) || this.isCleaning(path)) return;
    this.cleaning.add(path);
    return () => { this.cleaning.delete(path); };
  }
}
