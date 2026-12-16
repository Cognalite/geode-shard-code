// Unit tests for Code Mode slash command & skill discovery and composer autocomplete ranking.
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SkillSummary } from '@geode/ui';
import { discoverSlashItems, parseMarkdownMeta } from '../server/commands';
import { codeSlashSuggestions, parseLocalCodeCommand } from '../ui/commands';

describe('Code Mode slash commands & skills', () => {
  test('parseMarkdownMeta extracts YAML frontmatter and falls back to first prose line', () => {
    const withFm = parseMarkdownMeta('---\nname: deploy-check\ndescription: "Verify deploy readiness"\nargument-hint: <env>\n---\n# Heading\nBody line');
    expect(withFm).toEqual({ name: 'deploy-check', description: 'Verify deploy readiness', argumentHint: '<env>' });

    const plain = parseMarkdownMeta('# Title\n\n- Run smoke tests on staging\nMore text');
    expect(plain).toEqual({ description: 'Run smoke tests on staging' });
  });

  test('discoverSlashItems merges built-ins, live commands, project commands, and project/user skills', () => {
    const root = mkdtempSync(join(tmpdir(), 'geode-code-slash-'));
    const cwd = join(root, 'repo');
    const home = join(root, 'home');
    try {
      mkdirSync(join(cwd, '.claude', 'commands', 'ops'), { recursive: true });
      writeFileSync(join(cwd, '.claude', 'commands', 'release.md'), '---\ndescription: Cut a release\nargument-hint: <version>\n---\nRelease steps', 'utf8');
      writeFileSync(join(cwd, '.claude', 'commands', 'ops', 'rollback.md'), 'Roll back the last deploy\n', 'utf8');

      mkdirSync(join(cwd, '.agents', 'skills', 'code-review'), { recursive: true });
      writeFileSync(join(cwd, '.agents', 'skills', 'code-review', 'SKILL.md'), '---\nname: code-review\ndescription: Deep code review rubric\n---\nInstructions', 'utf8');

      mkdirSync(join(home, '.claude', 'skills', 'my-style'), { recursive: true });
      writeFileSync(join(home, '.claude', 'skills', 'my-style', 'SKILL.md'), '---\ndescription: Personal style guide\n---\n', 'utf8');

      const items = discoverSlashItems('claude', {
        cwd,
        home,
        live: [{ name: 'compact', kind: 'command', source: 'Claude Code', description: 'Live compact description' }],
      });

      const byName = new Map(items.map(i => [i.name, i]));
      expect(byName.get('compact')?.description).toBe('Live compact description');
      expect(byName.get('release')).toMatchObject({ kind: 'command', source: 'Project command', description: 'Cut a release', argumentHint: '<version>' });
      expect(byName.get('ops:rollback')).toMatchObject({ kind: 'command', source: 'Project command', description: 'Roll back the last deploy' });
      expect(byName.get('code-review')).toMatchObject({ kind: 'skill', source: 'Project skill', description: 'Deep code review rubric' });
      expect(byName.get('my-style')).toMatchObject({ kind: 'skill', source: 'User skill', description: 'Personal style guide' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('codeSlashSuggestions ranks commands and skills, supports /skill picker, and deduplicates Geode skills', () => {
    const serverItems = [
      { name: 'compact', kind: 'command' as const, source: 'Codex', description: 'Summarize context' },
      { name: 'review', kind: 'command' as const, source: 'Codex', description: 'Review changes', argumentHint: '[target]' },
      { name: 'ship-it', kind: 'skill' as const, source: 'Project skill', description: 'Release checklist' },
    ];
    const geodeSkills: SkillSummary[] = [
      {
        sourceId: 'global:global:ship-it',
        name: 'ship-it',
        description: 'Duplicate Geode skill',
        scope: { kind: 'global' },
        root: 'global',
        path: '/skills/ship-it/SKILL.md',
        editable: true,
        manualOnly: false,
      } as unknown as SkillSummary,
      {
        sourceId: 'global:global:debug-db',
        name: 'debug-db',
        description: 'Diagnose SQLite locks',
        scope: { kind: 'global' },
        root: 'global',
        path: '/skills/debug-db/SKILL.md',
        editable: true,
        manualOnly: false,
      } as unknown as SkillSummary,
    ];

    expect(codeSlashSuggestions({ text: 'hello /world', serverItems, geodeSkills }).mode).toBe('none');

    const all = codeSlashSuggestions({ text: '/', serverItems, geodeSkills });
    expect(all.mode).toBe('commands');
    const names = all.items.map(i => i.name);
    expect(names).toContain('/compact');
    expect(names).toContain('/review');
    expect(names).toContain('/new');
    expect(names).toContain('/skill');
    expect(names).toContain('/ship-it');
    expect(names).toContain('/debug-db');
    // Deduplicated ship-it appears only once
    expect(names.filter(n => n === '/ship-it').length).toBe(1);

    const prefix = codeSlashSuggestions({ text: '/rev', serverItems, geodeSkills });
    expect(prefix.items[0]?.name).toBe('/review');
    expect(prefix.items[0]?.insert).toBe('/review ');
    expect(prefix.items[0]?.match).toEqual([1, 4]);

    const skillPicker = codeSlashSuggestions({ text: '/skill db', serverItems, geodeSkills });
    expect(skillPicker.mode).toBe('skills');
    expect(skillPicker.items.map(i => i.name)).toEqual(['/skill debug-db']);
    expect(skillPicker.items[0]?.insert).toBe('/skill debug-db ');

    // Already selected skill marker dismisses picker
    const chosen = codeSlashSuggestions({ text: '/skill debug-db check locks', serverItems, geodeSkills });
    expect(chosen.mode).toBe('skills');
    expect(chosen.items).toEqual([]);

    // Local commands parser
    expect(parseLocalCodeCommand('/rename My Thread')).toEqual({ id: 'rename', args: 'My Thread' });
    expect(parseLocalCodeCommand('/new')).toEqual({ id: 'new', args: '' });
    expect(parseLocalCodeCommand('/compact')).toBeUndefined();
  });
});
