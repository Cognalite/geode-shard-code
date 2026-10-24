// Same-folder collision policy (D9, O6): one running delegation per working tree.
// A second delegation is refused, never queued, naming the running one and suggesting a worktree.
import { realpath } from 'node:fs/promises';
import { repositoryRoot } from './git/service';
import { HARNESS_NAMES, type HarnessId } from './harness/types';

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

  /** Claims `folder` for `delegation`; returns the release function. Throws FolderBusyError when taken. */
  async acquire(delegation: RunningDelegation): Promise<() => void> {
    const key = await folderKey(delegation.folder);
    const running = this.held.get(key);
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
}
