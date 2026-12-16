// Slash command & skill discovery for Code Mode composer autocomplete.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { HARNESS_NAMES, type HarnessId, type SlashItem } from '../shared/types';

const MAX_READ_BYTES = 8 * 1024;
const MAX_DIR_ENTRIES = 120;

const BUILTIN_COMMANDS: Record<HarnessId, readonly Omit<SlashItem, 'source'>[]> = {
  claude: [
    { name: 'compact', kind: 'command', description: 'Compact conversation context to free up space.', argumentHint: '[instructions]' },
    { name: 'clear', kind: 'command', description: 'Clear conversation history in the Claude session.' },
    { name: 'plan', kind: 'command', description: 'Create a step-by-step plan before editing code.' },
    { name: 'review', kind: 'command', description: 'Review current changes or a pull request.', argumentHint: '[target]' },
    { name: 'init', kind: 'command', description: 'Initialize or update the project CLAUDE.md guide.' },
    { name: 'security-review', kind: 'command', description: 'Audit pending changes for security vulnerabilities.' },
    { name: 'pr-comments', kind: 'command', description: 'Inspect and address pull request review comments.' },
  ],
  codex: [
    { name: 'compact', kind: 'command', description: 'Summarize conversation history to free context.' },
    { name: 'review', kind: 'command', description: 'Review working tree or branch changes.', argumentHint: '[instructions]' },
    { name: 'init', kind: 'command', description: 'Create an AGENTS.md guide for this repository.' },
    { name: 'diff', kind: 'command', description: 'Show the current git diff summary.' },
    { name: 'status', kind: 'command', description: 'Show active session status and model configuration.' },
  ],
  agy: [
    { name: 'plan', kind: 'command', description: 'Create a step-by-step plan before editing code.' },
    { name: 'goal', kind: 'command', description: 'Work thoroughly until the goal is fully achieved.' },
    { name: 'compact', kind: 'command', description: 'Compact conversation context to free up space.' },
    { name: 'grill-me', kind: 'command', description: 'Align on a plan through an interactive design interview.' },
    { name: 'teamwork', kind: 'command', description: 'Coordinate multiple autonomous agents on a large task.' },
    { name: 'learn', kind: 'command', description: 'Persist a solved setup or preference for future tasks.' },
    { name: 'boost', kind: 'command', description: 'Deep planning, multiple perspectives, and rigorous verification.' },
    { name: 'browser', kind: 'command', description: 'Browse the web or interact with a web application.' },
    { name: 'schedule', kind: 'command', description: 'Set a recurring schedule or one-time timer.' },
  ],
};

function readHead(filePath: string): string | null {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return null;
    const raw = readFileSync(filePath, 'utf8');
    return raw.length > MAX_READ_BYTES ? raw.slice(0, MAX_READ_BYTES) : raw;
  } catch {
    return null;
  }
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** Parse lightweight YAML frontmatter (`name`, `description`, `argument-hint`) and fall back to the first prose line. */
export function parseMarkdownMeta(text: string): { name?: string; description?: string; argumentHint?: string } {
  const meta: { name?: string; description?: string; argumentHint?: string } = {};
  let body = text;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (fm) {
    body = text.slice(fm[0].length);
    for (const line of fm[1]!.split(/\r?\n/)) {
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!m) continue;
      const key = m[1]!.toLowerCase();
      const val = unquote(m[2]!);
      if (!val || val === '|' || val === '>') continue;
      if (key === 'name') meta.name = val;
      else if (key === 'description') meta.description = val;
      else if (key === 'argument-hint' || key === 'argument_hint' || key === 'hint') meta.argumentHint = val;
    }
  }
  if (!meta.description) {
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('```') || line.startsWith('<!--')) continue;
      meta.description = line.replace(/^[-*]\s+/, '').slice(0, 140);
      break;
    }
  }
  return meta;
}

function cleanName(raw: string): string {
  return raw.trim().replace(/^\/+/, '').replace(/\s+/g, '-');
}

function scanCommandMarkdownDir(dir: string, source: string, prefix = '', depth = 0): SlashItem[] {
  if (depth > 2 || !existsSync(dir)) return [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }).slice(0, MAX_DIR_ENTRIES); } catch { return []; }
  const out: SlashItem[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...scanCommandMarkdownDir(full, source, prefix ? `${prefix}:${entry.name}` : entry.name, depth + 1));
    } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') {
      const stem = basename(entry.name, extname(entry.name));
      if (!stem || stem.toLowerCase() === 'readme') continue;
      const raw = readHead(full);
      const meta = raw ? parseMarkdownMeta(raw) : {};
      const name = cleanName(prefix ? `${prefix}:${stem}` : stem);
      if (!name) continue;
      out.push({
        name,
        kind: 'command',
        source,
        description: meta.description || `Run /${name}`,
        ...(meta.argumentHint ? { argumentHint: meta.argumentHint } : {}),
      });
    }
  }
  return out;
}

function scanSkillDir(dir: string, source: string): SlashItem[] {
  if (!existsSync(dir)) return [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }).slice(0, MAX_DIR_ENTRIES); } catch { return []; }
  const out: SlashItem[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillFile = join(dir, entry.name, 'SKILL.md');
    const raw = readHead(skillFile);
    if (raw === null) continue;
    const meta = parseMarkdownMeta(raw);
    const name = cleanName(meta.name || entry.name);
    if (!name) continue;
    out.push({
      name,
      kind: 'skill',
      source,
      description: meta.description || `Use ${name} skill`,
      ...(meta.argumentHint ? { argumentHint: meta.argumentHint } : {}),
    });
  }
  return out;
}

export function discoverSlashItems(
  harness: HarnessId,
  options: { cwd?: string | null; home?: string; live?: readonly SlashItem[] } = {},
): SlashItem[] {
  const cwd = options.cwd?.trim() || null;
  const home = options.home ?? homedir();
  const byName = new Map<string, SlashItem>();

  const add = (item: SlashItem, overwrite = false) => {
    const name = cleanName(item.name);
    if (!name || /\s/.test(name)) return;
    const key = name.toLowerCase();
    const prev = byName.get(key);
    if (!prev || overwrite) {
      byName.set(key, {
        ...item,
        name,
        description: item.description || prev?.description || `Run /${name}`,
        ...(item.argumentHint || prev?.argumentHint ? { argumentHint: item.argumentHint ?? prev?.argumentHint } : {}),
      });
    } else if ((!prev.description || prev.description === `Run /${prev.name}`) && item.description) {
      byName.set(key, { ...prev, description: item.description, ...(item.argumentHint && !prev.argumentHint ? { argumentHint: item.argumentHint } : {}) });
    }
  };

  // 1. Curated built-in CLI commands
  for (const cmd of BUILTIN_COMMANDS[harness]) {
    add({ ...cmd, source: HARNESS_NAMES[harness] });
  }

  // 2. Live CLI-reported commands (override/enrich built-ins)
  for (const item of options.live ?? []) add(item, true);

  // 3. User-level & project-level CLI custom commands / workflows
  if (harness === 'claude') {
    for (const item of scanCommandMarkdownDir(join(home, '.claude', 'commands'), 'User command')) add(item, true);
    if (cwd) for (const item of scanCommandMarkdownDir(join(cwd, '.claude', 'commands'), 'Project command')) add(item, true);
  } else if (harness === 'codex') {
    for (const item of scanCommandMarkdownDir(join(home, '.codex', 'prompts'), 'User prompt')) add(item, true);
  } else if (harness === 'agy') {
    for (const item of scanCommandMarkdownDir(join(home, '.gemini', 'antigravity', 'global_workflows'), 'Global workflow')) add(item, true);
    if (cwd) {
      for (const item of scanCommandMarkdownDir(join(cwd, '.agent', 'workflows'), 'Project workflow')) add(item, true);
      for (const item of scanCommandMarkdownDir(join(cwd, '.agents', 'workflows'), 'Project workflow')) add(item, true);
    }
  }

  // 4. User-level & project-level CLI skills (shared .agents/skills + harness-specific skill roots)
  for (const item of scanSkillDir(join(home, '.agents', 'skills'), 'User skill')) add(item, true);
  if (harness === 'claude') {
    for (const item of scanSkillDir(join(home, '.claude', 'skills'), 'User skill')) add(item, true);
  } else if (harness === 'codex') {
    for (const item of scanSkillDir(join(home, '.codex', 'skills'), 'User skill')) add(item, true);
  } else if (harness === 'agy') {
    for (const item of scanSkillDir(join(home, '.gemini', 'antigravity', 'skills'), 'User skill')) add(item, true);
  }

  if (cwd) {
    for (const item of scanSkillDir(join(cwd, '.agents', 'skills'), 'Project skill')) add(item, true);
    if (harness === 'claude') for (const item of scanSkillDir(join(cwd, '.claude', 'skills'), 'Project skill')) add(item, true);
    else if (harness === 'codex') for (const item of scanSkillDir(join(cwd, '.codex', 'skills'), 'Project skill')) add(item, true);
    else if (harness === 'agy') for (const item of scanSkillDir(join(cwd, '.agent', 'skills'), 'Project skill')) add(item, true);
  }

  return [...byName.values()];
}
