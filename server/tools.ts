// Code chat tools (`scope: 'marked'`): git status, worktrees and harness delegation.
// Handlers act only on the invoking chat's folder, its repository's worktrees and its own delegations.
import { realpath } from 'node:fs/promises';
import { samePath, type Json, type ShardTool, type ToolInput, type ToolResult } from '@geode/shard-sdk/server';
import { describeDelegation, MAX_TASK_CHARS, MAX_TITLE_CHARS, type DelegationService } from './delegation-service';
import { CodeError, describeError } from './errors';
import { repositoryRoot, status } from './git/service';
import { createWorktree, worktrees } from './git/worktrees';
import { jobHandOff, type Jobs } from './handoff';
import { HARNESS_IDS, HARNESS_NAMES, type HarnessId } from './harness/types';
import { gitStatusNote } from './prompt';
import { readSettings, type HarnessStatusCache } from './routes';
import type { KV } from './store';

export type ToolDeps = { kv: KV; delegations: DelegationService; harnesses: HarnessStatusCache; jobs(): Jobs; log?(message: string, data?: Json): void;
  /** The owner's latest message in a chat, unclipped and without attachments, or undefined. */
  ownerRequest?(chatId: string, signal?: AbortSignal): Promise<string | undefined> };

const fail = (error: unknown): ToolResult => {
  const { code, message } = describeError(error);
  return { text: message, error: true, errorCode: code };
};

const optionalText = (value: unknown, field: string, max: number): string | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > max) throw new CodeError('invalid_arguments', `${field} must be text of at most ${max} characters.`);
  return value.trim() || undefined;
};

/** The chat folder, or a worktree of its repository named by absolute path. */
async function targetFolder(input: ToolInput, worktree?: string, signal?: AbortSignal): Promise<string> {
  if (!worktree) return input.chat.folder;
  const root = await repositoryRoot(input.chat.folder, { signal });
  if (!root) throw new CodeError('not_a_repository', 'This chat folder is not a git repository, so it has no worktrees.');
  const target = await realpath(worktree).catch(() => worktree);
  if (!(await worktrees(root, { signal })).some(tree => samePath(tree.path, target))) throw new CodeError('unknown_worktree', `${worktree} is not a worktree of ${root}.`);
  return target;
}

export function codeTools(deps: () => ToolDeps): Record<string, ShardTool> {
  return {
    git_status: {
      description: 'Git status of this code chat\'s folder (or one of its worktrees): branch, upstream ahead/behind, changed files with line counts, worktrees and running delegations. Read-only.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        worktree: { type: 'string', description: 'Absolute path of a worktree of this repository; omit for the chat folder.' },
      } },
      metadata: { readOnly: true },
      scope: 'marked',
      handler: async (input, signal) => {
        try {
          const folder = await targetFolder(input, optionalText(input.args.worktree, 'worktree', 4096), signal);
          const root = await repositoryRoot(folder, { signal });
          if (!root) return { text: gitStatusNote(null) };
          const { delegations } = deps();
          const current = await status(folder, { signal });
          const running = (await delegations.list({ root }, signal)).filter(record => record.status === 'running');
          const trees = await worktrees(root, { signal });
          const lines = [`Folder: ${folder}`, gitStatusNote(current, running.map(record => ({ id: record.id, harness: record.harness, title: record.title, folder: record.folder, startedAt: record.startedAt })))];
          if (trees.length > 1) lines.push('Worktrees:', ...trees.slice(0, 30).map(tree => `- ${tree.path} (${tree.branch ?? (tree.detached ? 'detached' : 'no branch')}${tree.main ? ', main' : ''}${tree.locked ? ', locked' : ''}${tree.prunable ? ', folder missing' : ''})`));
          return { text: lines.join('\n') };
        } catch (error) { return fail(error); }
      },
    },
    worktree: {
      description: 'Create a git worktree with its own branch for parallel or isolated work, or clean up Code Mode worktrees whose branch is merged (and records of missing ones). Worktrees go to the location and branch prefix set in Code settings. Never removes dirty, locked or unmerged worktrees.',
      parameters: { type: 'object', additionalProperties: false, required: ['operation'], properties: {
        operation: { type: 'string', enum: ['create', 'cleanup'] },
        name: { type: 'string', description: 'create: a short name; it becomes the folder name and, with the branch prefix, the branch.' },
        base: { type: 'string', description: 'create: the commit or branch to start from (default HEAD).' },
      } },
      metadata: { readOnly: false, scope: { kind: 'template', label: '{args.operation} a git worktree of {folder}', target: 'code-worktree:{folder}', operation: '{args.operation}' } },
      scope: 'marked',
      handler: async (input, signal) => {
        try {
          const { kv } = deps();
          const settings = await readSettings(kv, signal);
          const root = await repositoryRoot(input.chat.folder, { signal });
          if (!root) throw new CodeError('not_a_repository', 'This chat folder is not a git repository.');
          if (input.args.operation === 'create') {
            const name = optionalText(input.args.name, 'name', 80);
            if (!name) throw new CodeError('invalid_arguments', 'Name the worktree.');
            const base = optionalText(input.args.base, 'base', 255);
            const tree = await createWorktree(root, { name, branchPrefix: settings.worktrees.branchPrefix, location: settings.worktrees.location, ...(base ? { base } : {}) }, { signal });
            return { text: `Created worktree ${tree.path} on branch ${tree.branch}. Pass this path as \`worktree\` to delegate or git_status.` };
          }
          if (input.args.operation === 'cleanup') {
            const report = await deps().delegations.cleanup(root, settings.worktrees.branchPrefix, signal);
            const lines = [report.removed.length ? `Removed ${report.removed.length}:` : 'Nothing to remove.', ...report.removed.map(entry => `- ${entry.path} (${entry.reason})`)];
            if (report.kept.length) lines.push(`Kept ${report.kept.length}:`, ...report.kept.map(entry => `- ${entry.path} (${entry.reason})`));
            return { text: lines.join('\n') };
          }
          throw new CodeError('invalid_arguments', 'Choose create or cleanup.');
        } catch (error) { return fail(error); }
      },
    },
    delegate: {
      description: 'Hand a substantial coding task to a coding harness (Claude Code, Codex, Antigravity or pi). It runs as a background job in this chat\'s folder (or a worktree) under its own permission rules; Geode does not review its individual edits or commands. Its result arrives as a note when it finishes. A follow-up to the same harness in this chat continues its session. One delegation runs per folder: use a worktree for parallel work.',
      parameters: { type: 'object', additionalProperties: false, required: ['title'], properties: {
        task: { type: 'string', maxLength: MAX_TASK_CHARS, description: 'Omit to forward the owner\'s latest message verbatim (preferred). Write a task only when that message is not the brief: a follow-up after a result, work you split up, or a message that refers to earlier turns.' },
        context: { type: 'string', maxLength: MAX_TASK_CHARS, description: 'Optional facts the harness cannot see from the folder (an earlier decision in this chat, a file the owner pointed at), appended to the forwarded message.' },
        title: { type: 'string', maxLength: MAX_TITLE_CHARS, description: 'A short label for the owner, such as "Add CSV export".' },
        harness: { type: 'string', enum: [...HARNESS_IDS], description: 'Only when the owner or their orchestrator instructions name one; otherwise the default harness from Code settings.' },
        model: { type: 'string', maxLength: 200, description: 'A model id for this delegation, only when the owner or their orchestrator instructions name one; otherwise the harness\'s model from Code settings.' },
        effort: { type: 'string', maxLength: 20, description: 'A reasoning effort the chosen harness accepts (such as low, medium or high), only when the owner or their orchestrator instructions name one.' },
        worktree: { type: 'string', description: 'A name to create a new worktree and branch for this delegation, the absolute path of an existing worktree, or "none" for the chat folder. Omit to use Code settings (the chat folder unless worktrees are on by default).' },
        newSession: { type: 'boolean', description: 'Start a fresh harness session instead of continuing this chat\'s previous one.' },
      } },
      metadata: { readOnly: false, scope: { kind: 'template', label: 'start a coding harness on "{args.title}" in {folder}; once started it acts under its own permission rules, not Geode approvals', target: 'code-delegate:{folder}' } },
      scope: 'marked',
      handler: async (input, signal) => {
        const { kv, delegations, harnesses, jobs, log } = deps();
        const handoff = jobHandOff(jobs, log);
        try {
          const settings = await readSettings(kv, signal);
          const harness = input.args.harness;
          if (harness !== undefined && !(HARNESS_IDS as readonly string[]).includes(harness as string)) throw new CodeError('invalid_arguments', `Choose ${HARNESS_IDS.join(', ')}.`);
          const detections = (await harnesses.get(settings)).detections;
          const extra = optionalText(input.args.context, 'context', MAX_TASK_CHARS);
          let task = typeof input.args.task === 'string' ? input.args.task : '';
          if (!task.trim()) {
            // Forwarding the owner's words verbatim keeps the harness's brief exact and saves retyping it.
            const request = await deps().ownerRequest?.(input.chat.id, signal);
            if (!request) throw new CodeError('task_required', 'The owner\'s latest message could not be forwarded as it is (it is clipped, has attachments or is missing); pass the brief as task.');
            task = request;
          }
          if (extra) task = `${task}\n\nContext from Geode: ${extra}`;
          if (task.length > MAX_TASK_CHARS) throw new CodeError('invalid_arguments', `The brief must be at most ${MAX_TASK_CHARS} characters.`);
          const title = typeof input.args.title === 'string' ? input.args.title : '';
          const worktree = optionalText(input.args.worktree, 'worktree', 4096);
          const model = optionalText(input.args.model, 'model', 200), effort = optionalText(input.args.effort, 'effort', 20);
          // The hand-off starts the Geode job bound to this invocation before the harness runs.
          const started = await delegations.start({
            chatId: input.chat.id, chatFolder: input.chat.folder, task, title,
            ...(harness ? { harness: harness as HarnessId } : {}), ...(worktree ? { worktree } : {}),
            ...(model ? { model } : {}), ...(effort ? { effort } : {}),
            ...(input.args.newSession === true ? { newSession: true } : {}),
          }, settings, detections, handoff.observer, signal);
          return { text: handoff.started(started) };
        } catch (error) { await handoff.failed(error); return fail(error); }
      },
    },
    delegation_status: {
      description: 'The state of this chat\'s delegations: with an id, its progress while running, or its status, changed files, usage and the harness\'s bounded reply once settled; without, a short list of recent ones. Read-only.',
      parameters: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', description: 'A delegation id from delegate.' } } },
      metadata: { readOnly: true },
      scope: 'marked',
      handler: async (input, signal) => {
        try {
          const { delegations } = deps();
          const id = optionalText(input.args.id, 'id', 64);
          if (id) {
            const record = await delegations.get(id, signal);
            if (!record || record.chatId !== input.chat.id) throw new CodeError('unknown_delegation', `No delegation ${id} in this chat.`);
            return { text: describeDelegation(record) };
          }
          const list = (await delegations.list({ chatId: input.chat.id }, signal)).slice(0, 10);
          if (!list.length) return { text: 'No delegations in this chat yet.' };
          return { text: list.map(record => `- ${record.id} "${record.title}" (${HARNESS_NAMES[record.harness]}): ${record.status}${record.status === 'running' ? ` — ${record.progress ?? 'starting'}` : ''}`).join('\n') };
        } catch (error) { return fail(error); }
      },
    },
    delegation_stop: {
      description: 'Stop one of this chat\'s running delegations; the harness and everything it started are stopped, and its job settles with what it did so far. Changes it already made stay in the folder.',
      parameters: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } },
      metadata: { readOnly: false, scope: { kind: 'template', label: 'stop delegation {args.id}', target: 'code-delegation:{args.id}' } },
      scope: 'marked',
      handler: async (input, signal) => {
        try {
          const { delegations } = deps();
          const id = optionalText(input.args.id, 'id', 64) ?? '';
          const record = await delegations.get(id, signal);
          if (!record || record.chatId !== input.chat.id) throw new CodeError('unknown_delegation', `No delegation ${id} in this chat.`);
          // The same stop as the job's cancel handler; the settled delegation then completes its job.
          if (record.status !== 'running' || !await delegations.stopAndWait(id, 'cancelled', AbortSignal.timeout(5_000))) return { text: `Delegation ${id} is not running (${record.status}).` };
          return { text: `Stopped delegation ${id} ("${record.title}"). Its job note reports what it changed before it stopped.` };
        } catch (error) { return fail(error); }
      },
    },
  };
}
