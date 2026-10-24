// The delegate tool's job hand-off: the single place wave 2b wires Geode's background-jobs seam (D3, O4).
//
// WAVE 2B: replace `handOff` with
//   const job = await context.jobs.start({ title, detail, data: { delegationId } });   // during the live tool call
//   observer.progress → context.jobs.progress(job.id, { text: record.progress, data })
//   observer.settled  → context.jobs.complete(job.id, { text: describeDelegation(record), error? })
// and declare `defineShard({ jobs: { cancel: (job) => delegations.stop(job.data.delegationId) } })`.
// Until then a delegation runs detached from the tool call: the tool settles at once with the
// delegation id, the per-turn note lists running and unread delegations, `delegation_status`
// returns results, and chat Stop/deletion stop the harness through the lifecycle subscription.
// There is no wake run and no review-before-completion gate yet.
import type { DelegationRecord, Observer, Started } from './delegation-service';
import { HARNESS_NAMES } from './harness/types';

export type HandOff = {
  /** Observer passed to `DelegationService.start`, created before the run starts. */
  observer: Observer;
  /** Called once the run started; returns the tool's result text. */
  started(started: Started): Promise<string>;
};

export function handOff(): HandOff {
  return {
    observer: {},
    async started({ record, settled }) {
      void settled.catch(() => {});
      return startedText(record);
    },
  };
}

export function startedText(record: DelegationRecord): string {
  const where = record.worktree ? `worktree ${record.folder} (branch ${record.worktree.branch ?? 'detached'})` : record.folder;
  return [
    `Started delegation ${record.id}: "${record.title}" with ${HARNESS_NAMES[record.harness]} in ${where}${record.resumed ? ', continuing this chat\'s previous session' : ''}.`,
    'It runs in the background under the harness\'s own permission rules. Check it with delegation_status (or stop it with delegation_stop); review its changes before you report.',
  ].join('\n');
}
