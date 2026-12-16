// Cross-CLI thread handoff: builds a bounded summary of a thread and seeds a new thread on another CLI.
import { HARNESS_IDS, HARNESS_NAMES, type HarnessId, type PermissionMode, type ThreadRecord, type TurnRecord } from '../shared/types';
import { CodeEngine, EngineError } from './engine';
import { resolveSupportedPermissionMode } from './settings';

export interface HandoffRequest {
  harness: HarnessId;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  prompt?: string;
  startTurn?: boolean;
}

export interface HandoffResult { thread: ThreadRecord; summary: string; turn?: TurnRecord }

const MAX_SUMMARY_CHARS = 6_000;
const MAX_TURNS_INCLUDED = 8;
const MAX_TURN_TEXT_CHARS = 500;

const truncate = (text: string, max: number): string => {
  const clean = text.trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
};

export function buildHandoffSummary(engine: CodeEngine, sourceThreadId: string): string {
  const { thread, turns, events } = engine.getThreadDetail(sourceThreadId);
  const changedFiles = new Set<string>();
  const assistantByTurn = new Map<string, string[]>();

  for (const ev of events) {
    if (ev.kind === 'file_diff' && typeof ev.payload.path === 'string' && ev.payload.path.trim()) {
      changedFiles.add(ev.payload.path.trim());
    } else if (ev.kind === 'tool_call') {
      const fp = (ev.payload.input as Record<string, unknown> | undefined)?.file_path;
      if (typeof fp === 'string' && fp.trim()) changedFiles.add(fp.trim());
    } else if ((ev.kind === 'text' || ev.kind === 'text_delta') && ev.turnId && typeof ev.payload.text === 'string') {
      let arr = assistantByTurn.get(ev.turnId);
      if (!arr) { arr = []; assistantByTurn.set(ev.turnId, arr); }
      arr.push(ev.payload.text);
    }
  }

  const lines: string[] = [
    `## Handoff from ${HARNESS_NAMES[thread.harness]}`,
    `- **Source thread:** ${thread.title} (${thread.id})`,
    `- **Working directory:** ${thread.cwd}`,
    ...(thread.worktreeBranch ? [`- **Branch:** ${thread.worktreeBranch}`] : []),
  ];
  if (changedFiles.size > 0) {
    lines.push('', '### Files touched', ...[...changedFiles].slice(0, 30).map(f => `- ${f}`));
  }

  const recentTurns = turns.slice(-MAX_TURNS_INCLUDED);
  if (recentTurns.length > 0) {
    lines.push('', '### Recent conversation');
    for (const turn of recentTurns) {
      lines.push(`- **User:** ${truncate(turn.userText, MAX_TURN_TEXT_CHARS)}`);
      const reply = (assistantByTurn.get(turn.id) ?? []).join('').trim();
      if (reply) lines.push(`  **Assistant (${turn.status}):** ${truncate(reply, MAX_TURN_TEXT_CHARS)}`);
      else if (turn.error) lines.push(`  **Error:** ${truncate(turn.error, 200)}`);
    }
  }
  return truncate(lines.join('\n'), MAX_SUMMARY_CHARS);
}

export async function handoffThread(engine: CodeEngine, sourceThreadId: string, input: HandoffRequest): Promise<HandoffResult> {
  const source = engine.requireThread(sourceThreadId);
  if (!(HARNESS_IDS as readonly string[]).includes(input.harness)) {
    throw new EngineError(400, 'invalid_harness', `Unsupported CLI harness: ${String(input.harness)}`);
  }
  if ((input.permissionMode as string | undefined) === 'plan') {
    throw new EngineError(400, 'unsupported_permission_mode', 'Plan mode is not supported.');
  }

  const summary = buildHandoffSummary(engine, sourceThreadId);
  const targetPermission = resolveSupportedPermissionMode(
    input.harness,
    input.permissionMode ?? engine.getSettings().settings.harnesses[input.harness].permissionMode,
  );
  const targetTitle = source.title && source.title !== 'New thread'
    ? `${source.title} (${HARNESS_NAMES[input.harness]})`.slice(0, 120)
    : `Handoff to ${HARNESS_NAMES[input.harness]}`;

  const created = await engine.createThread({
    projectId: source.projectId, title: targetTitle, harness: input.harness,
    model: input.model, effort: input.effort, permissionMode: targetPermission,
    cwd: source.cwd, worktreePath: source.worktreePath, worktreeBranch: source.worktreeBranch,
  });

  const notice = engine.store.appendEvent(created.id, null, 'notice', {
    kind: 'handoff', sourceThreadId: source.id, sourceHarness: source.harness, summary,
    text: `Handed off from ${HARNESS_NAMES[source.harness]} thread "${source.title}".`,
  });
  engine.emit('event.append', notice, created.id);

  const followUp = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  let turn: TurnRecord | undefined;
  if (input.startTurn ?? Boolean(followUp)) {
    const combinedPrompt = followUp
      ? `${summary}\n\n### Next task\n${followUp}`
      : `${summary}\n\nPlease review the handoff context above and confirm you are ready to continue.`;
    turn = (await engine.submitPrompt(created.id, { text: combinedPrompt })).turn;
  }

  return { thread: engine.store.getThread(created.id) ?? created, summary, ...(turn ? { turn } : {}) };
}
