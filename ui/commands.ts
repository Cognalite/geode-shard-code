// Pure slash command & skill autocomplete helpers for Code Mode's composer.
import type { SkillSummary } from '@geode/ui';
import type { SlashItem } from '../shared/types';

export const LOCAL_CODE_COMMANDS = [
  { id: 'new', name: 'new', description: 'Start a new Code Mode thread.' },
  { id: 'fork', name: 'fork', description: 'Fork this thread into a new branch of conversation.' },
  { id: 'rename', name: 'rename', description: 'Rename the current thread.', argumentHint: '<title>' },
  { id: 'settings', name: 'settings', description: 'Open Code Mode settings.' },
] as const;

export type LocalCodeCommandId = (typeof LOCAL_CODE_COMMANDS)[number]['id'];

export interface CodeSuggestion {
  key: string;
  name: string;
  description: string;
  match?: [number, number];
  detail: string;
  insert: string;
  kind: 'command' | 'skill';
}

const lower = (text: string) => text.toLocaleLowerCase();

function rank(name: string, query: string): { tier: number; at: number } | undefined {
  if (!query) return { tier: 0, at: 0 };
  const value = lower(name), needle = lower(query);
  if (value === needle) return { tier: 0, at: 0 };
  if (value.startsWith(needle)) return { tier: 1, at: 0 };
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const word = value.search(new RegExp(`[-_:.]${escaped}`));
  if (word >= 0) return { tier: 2, at: word + 1 };
  const at = value.indexOf(needle);
  return at >= 0 ? { tier: 3, at } : undefined;
}

const matchRange = (at: number, length: number, offset = 1): { match?: [number, number] } =>
  (at >= 0 && length ? { match: [offset + at, offset + at + length] } : {});

export function geodeSkillSource(skill: SkillSummary): string {
  const owner = skill.shard ? `Shard · ${skill.shard.name}` : skill.plugin ? `Plugin · ${skill.plugin.name}` : skill.scope.kind === 'global' ? 'Global' : skill.scope.kind === 'chat' ? 'This chat' : 'Project';
  return `Skill · ${owner}${skill.manualOnly ? ' · manual only' : ''}`;
}

export function parseLocalCodeCommand(text: string): { id: LocalCodeCommandId; args: string } | undefined {
  const match = /^\s*\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return undefined;
  const id = lower(match[1]!) as LocalCodeCommandId;
  if (!LOCAL_CODE_COMMANDS.some(c => c.id === id)) return undefined;
  return { id, args: (match[2] ?? '').trim() };
}

interface UnifiedSkill {
  key: string;
  name: string;
  description: string;
  detail: string;
  insertToken: string;
  searchText: string;
}

function mergeSkills(serverItems: readonly SlashItem[], geodeSkills: readonly SkillSummary[]): UnifiedSkill[] {
  const byName = new Map<string, UnifiedSkill>();
  const geodeCounts = new Map<string, number>();
  for (const s of geodeSkills) geodeCounts.set(lower(s.name), (geodeCounts.get(lower(s.name)) ?? 0) + 1);

  for (const item of serverItems) {
    if (item.kind !== 'skill') continue;
    const k = lower(item.name);
    byName.set(k, {
      key: `cli-skill:${k}`,
      name: item.name,
      description: item.description || 'No description',
      detail: item.source.startsWith('Skill') ? item.source : `Skill · ${item.source}`,
      insertToken: item.name,
      searchText: lower(`${item.name} ${item.description}`),
    });
  }

  for (const skill of geodeSkills) {
    const k = lower(skill.name);
    const existing = byName.get(k);
    const unique = (geodeCounts.get(k) ?? 0) <= 1;
    if (existing) {
      if ((!existing.description || existing.description === 'No description') && skill.description) {
        existing.description = skill.description;
        existing.searchText = lower(`${existing.name} ${existing.description} ${skill.sourceId}`);
      }
      continue;
    }
    byName.set(unique ? k : `geode:${skill.sourceId}`, {
      key: `geode-skill:${skill.sourceId}`,
      name: skill.name,
      description: skill.description || 'No description',
      detail: geodeSkillSource(skill),
      insertToken: unique ? skill.name : skill.sourceId,
      searchText: lower(`${skill.name} ${skill.description} ${skill.sourceId}`),
    });
  }

  return [...byName.values()];
}

export function hasSelectedSkillMarker(text: string, serverItems: readonly SlashItem[], geodeSkills: readonly SkillSummary[]): boolean {
  const marker = /^\/skill\s+(\S+)/i.exec(text)?.[1];
  if (!marker) return false;
  const target = lower(marker);
  return serverItems.some(i => i.kind === 'skill' && lower(i.name) === target)
    || geodeSkills.some(s => lower(s.sourceId) === target || lower(s.name) === target);
}

/** Rows for a Code Mode slash draft: CLI commands, local commands and skills under `/name`, or skill picker under `/skill <query>`. */
export function codeSlashSuggestions({
  text,
  serverItems,
  geodeSkills,
}: {
  text: string;
  serverItems: readonly SlashItem[];
  geodeSkills: readonly SkillSummary[];
}): { mode: 'none' | 'commands' | 'skills'; items: CodeSuggestion[] } {
  const match = /^\/([^\s/]*)(?:(\s+)([^\n]*))?$/.exec(text);
  if (!match) return { mode: 'none', items: [] };
  const token = match[1]!, spaced = match[2] !== undefined, tail = match[3] ?? '';
  const mergedSkills = mergeSkills(serverItems, geodeSkills);

  if (lower(token) === 'skill' && spaced) {
    const firstWord = lower(tail.trimStart().split(/\s+/, 1)[0] ?? '');
    if (firstWord && mergedSkills.some(s => lower(s.insertToken) === firstWord || lower(s.name) === firstWord)) {
      return { mode: 'skills', items: [] };
    }
    const query = lower(tail.trim());
    const hits = mergedSkills.filter(s => !query || s.searchText.includes(query));
    const byName = (s: UnifiedSkill) => (query && lower(s.name).includes(query) ? 0 : 1);
    return {
      mode: 'skills',
      items: hits
        .map((skill, index) => ({ skill, index }))
        .sort((a, b) => byName(a.skill) - byName(b.skill) || a.index - b.index)
        .slice(0, 50)
        .map(({ skill }) => {
          const at = query ? lower(skill.name).indexOf(query) : -1;
          return {
            key: skill.key,
            name: `/skill ${skill.name}`,
            description: skill.description,
            ...matchRange(at, query.length, 7),
            detail: skill.detail,
            insert: `/skill ${skill.insertToken} `,
            kind: 'skill',
          };
        }),
    };
  }

  if (spaced && tail.trim()) return { mode: 'commands', items: [] };

  const ranked: { item: CodeSuggestion; tier: number; order: number }[] = [];
  const seenCommands = new Set<string>();
  let order = 0;

  // 1. CLI-native & workspace commands from server
  for (const cmd of serverItems) {
    if (cmd.kind !== 'command') continue;
    const keyName = lower(cmd.name);
    if (keyName === 'skill' || seenCommands.has(keyName)) continue;
    seenCommands.add(keyName);
    const hit = rank(cmd.name, token);
    if (!hit) continue;
    const hint = cmd.argumentHint;
    ranked.push({
      tier: hit.tier,
      order: order++,
      item: {
        key: `cmd:${keyName}`,
        name: `/${cmd.name}`,
        description: cmd.description || `Run /${cmd.name}`,
        ...matchRange(hit.at, token.length),
        detail: [hint, cmd.source].filter(Boolean).join(' · '),
        insert: hint ? `/${cmd.name} ` : `/${cmd.name}`,
        kind: 'command',
      },
    });
  }

  // 2. Local Code Mode composer commands (/new, /fork, /rename, /settings)
  for (const cmd of LOCAL_CODE_COMMANDS) {
    const keyName = lower(cmd.name);
    if (seenCommands.has(keyName)) continue;
    seenCommands.add(keyName);
    const hit = rank(cmd.name, token);
    if (!hit) continue;
    const hint = 'argumentHint' in cmd ? cmd.argumentHint : undefined;
    ranked.push({
      tier: hit.tier,
      order: order++,
      item: {
        key: `local:${cmd.id}`,
        name: `/${cmd.name}`,
        description: cmd.description,
        ...matchRange(hit.at, token.length),
        detail: [hint, 'Code Mode'].filter(Boolean).join(' · '),
        insert: hint ? `/${cmd.name} ` : `/${cmd.name}`,
        kind: 'command',
      },
    });
  }

  // 3. /skill picker command
  const skillPickerHit = rank('skill', token);
  if (skillPickerHit) {
    ranked.push({
      tier: skillPickerHit.tier,
      order: order++,
      item: {
        key: 'skill-picker',
        name: '/skill',
        description: 'Use a skill by name.',
        ...matchRange(skillPickerHit.at, token.length),
        detail: '<name> · Skills',
        insert: '/skill ',
        kind: 'command',
      },
    });
  }

  // 4. Skills directly invocable via /<skill-name>
  for (const skill of mergedSkills) {
    const keyName = lower(skill.name);
    if (seenCommands.has(keyName) || keyName === 'skill') continue;
    const hit = rank(skill.name, token);
    if (!hit) continue;
    const directInsert = skill.insertToken === skill.name ? `/${skill.name} ` : `/skill ${skill.insertToken} `;
    ranked.push({
      tier: hit.tier,
      order: order++,
      item: {
        key: skill.key,
        name: `/${skill.name}`,
        description: skill.description,
        ...matchRange(hit.at, token.length),
        detail: skill.detail,
        insert: directInsert,
        kind: 'skill',
      },
    });
  }

  return {
    mode: 'commands',
    items: ranked
      .sort((a, b) => a.tier - b.tier || a.order - b.order)
      .slice(0, 60)
      .map(entry => entry.item),
  };
}
