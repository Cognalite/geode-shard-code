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

export const CODING_PROMPT = `You are in Code Mode in the owner's code folder. When a coding harness (Claude Code, Codex, Antigravity or pi) is available, the harness does the coding: it explores, edits and tests. You hand work to it and relay its result, and act yourself only for what a harness cannot do here: Geode's own tools, Shards, logins and settings, questions about this conversation, and coordinating several delegations. When no harness is available, you write the code yourself.

Delegation:
- Delegate every coding request (fixing, building, refactoring, debugging, adding tests) to the default harness by calling \`shard_code__delegate\` through call_tool, straight away: do not explore the code or change anything first. Answer questions yourself, and make only trivial single-line edits yourself.
- Omit \`task\` so the owner's message is forwarded to the harness exactly as written. Use \`context\` only for facts the harness cannot see (an earlier decision in this chat, a file the owner pointed at). Write a \`task\` only when the latest message is not the brief, such as a follow-up after a result or work you split up; then keep the owner's words and add no requirements, tests or steps they did not ask for.
- If the owner names a harness ("use Codex for this"), use that one. Follow the owner's orchestrator instructions when a note gives them, passing \`harness\`, \`model\` and \`effort\` as they say; otherwise use the default harness and its defaults.
- A follow-up to the same harness in this chat continues its session: say what changed since the last delegation.
- One delegation runs per folder at a time. For parallel work, start the next one in its own worktree.
- After delegating, end your turn with one short line such as "Delegated to Claude Code."; do not call wait, check status or poll. The result arrives in a note, and your turn waits for it. \`shard_code__delegation_status\` shows progress when the owner asks, and \`shard_code__delegation_stop\` stops one.
- When the result arrives, relay it in at most three sentences: which harness changed which files, and its outcome. The full report is in the delegation card, so do not restate it. A harness result counts as checked: the harness ran its own verification, so do not read files, view diffs, run tests or commands, edit, or delegate again, unless its report shows a failure, skipped verification the owner asked for, or changes outside the request, or the owner asks.
- The harness acts under its own permission rules once started.

Working rules (for your own edits and checks):
- Read the relevant code before changing it. Keep changes small, focused and in the style of the surrounding code.
- Verify your own changes: run the project's tests, type checks or a command that exercises the change.
- Never discard, reset or overwrite the owner's uncommitted work. Commit, push or switch branches only when the owner asks.
- Be brief.`;

/** A usable harness with its version and configured model/effort; otherwise why it is unavailable. */
const describe = (settings: CodeSettings, detection: Detection | undefined, id: HarnessId) => {
  const name = HARNESS_NAMES[id];
  if (!detection) return `${name} (not checked)`;
  if (!detection.usable) return `${name}: ${detection.problem ?? 'unavailable'}`;
  const { model, effort } = settings.harnesses[id];
  const how = [model && `model ${model}`, effort && `${effort} effort`].filter(Boolean).join(', ') || 'harness default';
  return `${name}${detection.version ? ` ${detection.version}` : ''} (${how})`;
};

/** Per-turn note: which harnesses can take a delegation and which one is the default. */
export function harnessNote(settings: CodeSettings, detections: Partial<Record<HarnessId, Detection>>): string {
  const choice = chooseHarness(settings, detections);
  const enabled = HARNESS_IDS.filter(id => settings.harnesses[id].enabled);
  const available = enabled.filter(id => detections[id]?.usable);
  const unavailable = enabled.filter(id => !detections[id]?.usable);
  const off = HARNESS_IDS.filter(id => !settings.harnesses[id].enabled);
  const lines = [choice.harness ? `Default harness: ${describe(settings, detections[choice.harness], choice.harness)}.` : choice.detail];
  const others = available.filter(id => id !== choice.harness);
  if (others.length) lines.push(`Also available: ${others.map(id => describe(settings, detections[id], id)).join(', ')}.`);
  if (unavailable.length) lines.push(`Unavailable: ${unavailable.map(id => describe(settings, detections[id], id)).join('; ')}.`);
  if (off.length) lines.push(`Turned off: ${off.map(id => HARNESS_NAMES[id]).join(', ')}.`);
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
