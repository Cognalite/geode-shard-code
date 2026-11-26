// Per-turn notes (D5) for code chats only: harness availability, git status and this chat's delegations.
import type { ContextFragment, ContextInput } from '@geode/shard-sdk/server';
import type { DelegationService } from './delegation-service';
import { repositoryRoot, status } from './git/service';
import { delegationsNote, gitStatusNote, harnessNote } from './prompt';
import { readSettings, type HarnessStatusCache } from './routes';
import type { KV } from './store';

export type ContextDeps = { kv: KV; harnesses: HarnessStatusCache; delegations: DelegationService; shardId: string };

/** Each fragment gets an equal share of the budget, so the notes stay small whatever the repository. */
export function bound(fragments: ContextFragment[], maxChars: number): ContextFragment[] {
  const share = Math.max(200, Math.floor(maxChars / Math.max(1, fragments.length)) - 80);
  return fragments.map(fragment => fragment.text.length > share ? { ...fragment, text: `${fragment.text.slice(0, share)}\n…(shortened)` } : fragment);
}

export async function codeContext(input: ContextInput, deps: ContextDeps, signal?: AbortSignal): Promise<ContextFragment[]> {
  if (!input.chat.marks?.includes(deps.shardId)) return [];
  const settings = await readSettings(deps.kv, signal);
  const fragments: ContextFragment[] = [];
  const current = await deps.harnesses.peek(settings);
  fragments.push({ id: 'harnesses', label: 'Code Mode: harnesses', text: current ? harnessNote(settings, current.detections) : 'Harness availability is still being checked; delegate reports it if none is available.' });
  // Per turn rather than in the static prompt, so edits reach open chats without changing their fixed prefix.
  if (settings.instructions) fragments.push({ id: 'orchestrator-instructions', label: 'Code Mode: orchestrator instructions', text: `The owner's orchestrator instructions:\n${settings.instructions}`, quietRemoval: true });
  const folder = input.chat.folder;
  if (folder && await repositoryRoot(folder, { signal }).catch(() => null)) {
    fragments.push({ id: 'git', label: 'Code Mode: git status', text: gitStatusNote(await status(folder, { signal })) });
  }
  const note = delegationsNote(await deps.delegations.list({ chatId: input.chat.id }, signal));
  if (note) fragments.push({ id: 'delegations', label: 'Code Mode: delegations', text: note, quietRemoval: true });
  return bound(fragments, input.budget.maxChars);
}
