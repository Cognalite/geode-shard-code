// The code-chat prompt (D5) and the per-turn harness, git-status and delegation notes.
// The prompt text is static: it is a mark-scoped `systemPrompt` fragment, so it never changes a
// chat's fixed prefix. Facts that change (harness availability, git state) go in per-turn notes.
import type { GitStatus } from './git/service';
import type { RunningDelegation } from './delegations';
import type { DelegationRecord } from './delegation-service';
import { HARNESS_IDS, HARNESS_NAMES, type Detection, type HarnessId } from './harness/types';
import { chooseHarness, type CodeSettings } from './settings';

export const CHAT_MARK_LABEL = 'Code';
export const CODING_PROMPT_ID = 'code-mode';
export const CODING_PROMPT_LABEL = 'Code Mode';

export const CODING_PROMPT = `You are in Code Mode: you lead coding work in the owner's code folder. When a coding harness (Claude Code, Codex or pi, running on the owner's plans) is available, you orchestrate: you hand the work to the harness, take its result, check it and report. The harness does the exploring, coding and testing; your own work stays small so delegating costs little more than using the harness directly. You write code yourself only for quick single-file edits, or when no harness is available. Geode's file, shell and process tools are for looking around, reviewing and checking.

Delegation:
- You decide what to delegate. Answer questions and make quick edits to a single file yourself.
- When a harness is available, delegate every substantial change to the default harness by calling \`shard_code__delegate\` through call_tool, instead of making the change yourself: anything that touches more than one file, adds or changes tests, or needs debugging. A request to fix or build something is a request to get it done; delegating it is how you do it. Delegate straight away: do not explore the code or implement anything first. Pass the owner's request on faithfully as the brief, in their words, with their constraints; add only what the harness cannot see (earlier decisions in this chat, a file the owner pointed at). Do not add requirements, tests or steps the owner did not ask for.
- If the owner names a harness ("use Codex for this"), use that one.
- A follow-up to the same harness in this chat continues its session: say what changed since the last delegation.
- One delegation runs per folder at a time. For parallel work, start the next one in its own worktree.
- A delegation runs as a background job. Its result arrives in a note when it finishes, and your turn waits for it: after delegating, end your turn or do other useful work instead of calling wait or polling. \`shard_code__delegation_status\` shows progress when the owner asks, and \`shard_code__delegation_stop\` stops one. When the result arrives, review it from the harness's report and \`shard_code__git_status\` (changed files and line counts); open a diff or run a check only when the report shows a failure, skipped verification the owner asked for, or changes outside the request. Then report briefly and say which harness made the changes.
- The harness acts under its own permission rules once started. When no harness is available, do the work yourself.

Working rules (for your own edits and your reviews):
- Read the relevant code before changing it. Keep changes small, focused and in the style of the surrounding code.
- Prefer targeted edits to rewriting files, and leave unrelated files alone.
- Verify work: run the project's tests, type checks or a command that exercises the change. Report what failed as well as what passed.
- Never discard, reset or overwrite the owner's uncommitted work. Commit, push or switch branches only when the owner asks.
- Be brief: say what changed, where, and how you checked it.`;

const describe = (detection: Detection | undefined, id: HarnessId) => {
  const name = HARNESS_NAMES[id];
  if (!detection) return `${name} (not checked)`;
  return detection.usable ? `${name}${detection.version ? ` ${detection.version}` : ''}` : `${name}: ${detection.problem ?? 'unavailable'}`;
};

/** Per-turn note: which harnesses can take a delegation and which one is the default. */
export function harnessNote(settings: CodeSettings, detections: Partial<Record<HarnessId, Detection>>): string {
  const choice = chooseHarness(settings, detections);
  const enabled = HARNESS_IDS.filter(id => settings.harnesses[id].enabled);
  const available = enabled.filter(id => detections[id]?.usable);
  const unavailable = enabled.filter(id => !detections[id]?.usable);
  const lines = [choice.harness ? `Default harness: ${describe(detections[choice.harness], choice.harness)}.` : choice.detail];
  const others = available.filter(id => id !== choice.harness);
  if (others.length) lines.push(`Also available: ${others.map(id => describe(detections[id], id)).join(', ')}.`);
  if (unavailable.length) lines.push(`Unavailable: ${unavailable.map(id => describe(detections[id], id)).join('; ')}.`);
  return lines.join('\n');
}

const MAX_NOTE_FILES = 20;

/** Per-turn git-status note for a code chat's folder. */
export function gitStatusNote(current: GitStatus | null, running: RunningDelegation[] = []): string {
  if (!current) return 'This folder is not a git repository.';
  const lines: string[] = [];
  const tracking = current.upstream ? ` tracking ${current.upstream}${current.ahead || current.behind ? ` (${[current.ahead ? `${current.ahead} ahead` : '', current.behind ? `${current.behind} behind` : ''].filter(Boolean).join(', ')})` : ', up to date'}` : ', no upstream';
  lines.push(`Git: ${current.branch ? `branch ${current.branch}` : `detached HEAD${current.head ? ` at ${current.head.slice(0, 12)}` : ''}`}${current.head ? tracking : ', no commits yet'}.`);
  if (!current.files.length) lines.push('Working tree clean.');
  else {
    const { files, additions, deletions } = current.totals;
    lines.push(`${files} changed file${files === 1 ? '' : 's'} (+${additions} −${deletions}):`);
    for (const file of current.files.slice(0, MAX_NOTE_FILES)) lines.push(`- ${file.path} (${file.status}${file.binary ? ', binary' : `, +${file.additions} −${file.deletions}`})`);
    if (files > MAX_NOTE_FILES) lines.push(`- …and ${files - MAX_NOTE_FILES} more`);
  }
  for (const delegation of running) lines.push(`Running delegation: "${delegation.title}" (${HARNESS_NAMES[delegation.harness]}) in ${delegation.folder}.`);
  return lines.join('\n');
}

/**
 * Per-turn note: this chat's running delegations and the folders they hold. Results reach the
 * model through Geode's job notes; progress stays out of context so the note changes only when a
 * delegation starts or ends.
 */
export function delegationsNote(records: DelegationRecord[]): string {
  const running = records.filter(record => record.status === 'running');
  return running.map(record => `Running: ${record.id} "${record.title}" (${HARNESS_NAMES[record.harness]}) in ${record.folder}; that folder takes no other delegation until it ends.`).join('\n');
}
