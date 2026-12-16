import { describe, expect, test } from 'bun:test';
import { parsePatch, repoRelativePath, sameRepoPath, splitRows, tokenize } from '../ui/diff';

const modified = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 83db48f..bf269f4 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,4 +1,5 @@ export function main() {',
  ' const a = 1;',
  '-const b = 2;',
  '-const c = 3;',
  '+const b = 20;',
  '+const c = 30;',
  '+const d = 40;',
  ' return a;',
  '@@ -10,2 +11,2 @@',
  ' tail();',
  '-old();',
  '+fresh();',
  '',
].join('\n');

describe('parsePatch', () => {
  test('numbers context, deletions and additions per hunk', () => {
    const parsed = parsePatch(modified);
    expect(parsed.binary).toBe(false);
    expect(parsed.additions).toBe(4);
    expect(parsed.deletions).toBe(3);
    expect(parsed.hunks).toHaveLength(2);
    const [first, second] = parsed.hunks;
    expect(first!.section).toBe('export function main() {');
    expect(first!.lines.map(line => [line.kind, line.oldLine, line.newLine])).toEqual([
      ['context', 1, 1], ['del', 2, null], ['del', 3, null], ['add', null, 2], ['add', null, 3], ['add', null, 4], ['context', 4, 5],
    ]);
    expect(second!.lines.map(line => [line.kind, line.text, line.oldLine, line.newLine])).toEqual([
      ['context', 'tail();', 10, 11], ['del', 'old();', 11, null], ['add', 'fresh();', null, 12],
    ]);
  });

  test('new and untracked files count only additions', () => {
    const parsed = parsePatch('diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+hello\n+world\n');
    expect(parsed.hunks[0]!.lines.map(line => [line.kind, line.newLine])).toEqual([['add', 1], ['add', 2]]);
    expect(parsed.additions).toBe(2);
    expect(parsed.deletions).toBe(0);
  });

  test('single-line hunk headers default their count to one', () => {
    const parsed = parsePatch('@@ -3 +3 @@\n-a\n+b\n');
    expect(parsed.hunks[0]!.lines.map(line => [line.kind, line.oldLine, line.newLine])).toEqual([['del', 3, null], ['add', null, 3]]);
  });

  test('marks binary patches and keeps them hunk-free', () => {
    expect(parsePatch('diff --git a/logo.png b/logo.png\nindex 1..2 100644\nBinary files a/logo.png and b/logo.png differ\n')).toEqual({ hunks: [], binary: true, additions: 0, deletions: 0 });
    expect(parsePatch('diff --git a/x.bin b/x.bin\nGIT binary patch\nliteral 3\nKcmZ?\n').binary).toBe(true);
  });

  test('handles special filenames, a missing trailing newline and blank context lines', () => {
    const patch = [
      'diff --git "a/dir with space/[wild]*.md" "b/dir with space/[wild]*.md"',
      '--- "a/dir with space/[wild]*.md"',
      '+++ "b/dir with space/[wild]*.md"',
      '@@ -1,3 +1,3 @@',
      ' first',
      '',
      '-last',
      '\\ No newline at end of file',
      '+last!',
      '\\ No newline at end of file',
    ].join('\r\n');
    const lines = parsePatch(patch).hunks[0]!.lines;
    expect(lines.map(line => [line.kind, line.text, line.noNewline ?? false])).toEqual([
      ['context', 'first', false], ['context', '', false], ['del', 'last', true], ['add', 'last!', true],
    ]);
    expect(lines[1]!.oldLine).toBe(2);
  });

  test('a lone "---"/"+++"-looking line inside a hunk stays a change', () => {
    const lines = parsePatch('@@ -1,1 +1,1 @@\n--- removed dashes\n+++ added pluses\n').hunks[0]!.lines;
    expect(lines.map(line => [line.kind, line.text])).toEqual([['del', '-- removed dashes'], ['add', '++ added pluses']]);
  });

  test('empty and header-only patches have no hunks', () => {
    expect(parsePatch('')).toEqual({ hunks: [], binary: false, additions: 0, deletions: 0 });
    expect(parsePatch('diff --git a/a b/b\nold mode 100644\nnew mode 100755\n').hunks).toEqual([]);
  });
});

describe('splitRows', () => {
  test('pairs each deletion run with the additions after it and mirrors context', () => {
    const rows = splitRows(parsePatch(modified).hunks);
    const shape = rows.map(row => row.type === 'hunk' ? 'hunk' : `${row.left?.oldLine ?? '_'}|${row.right?.newLine ?? '_'}`);
    expect(shape).toEqual(['hunk', '1|1', '2|2', '3|3', '_|4', '4|5', 'hunk', '10|11', '11|12']);
  });

  test('additions that come before deletions are not paired with them', () => {
    const rows = splitRows(parsePatch('@@ -1,2 +1,2 @@\n+new\n-old\n context\n').hunks);
    expect(rows.slice(1).map(row => row.type === 'line' ? [row.left?.kind ?? null, row.right?.kind ?? null] : 'hunk')).toEqual([
      [null, 'add'], ['del', null], ['context', 'context'],
    ]);
  });

  test('an empty patch has no rows', () => {
    expect(splitRows(parsePatch('').hunks)).toEqual([]);
  });
});

describe('tokenize', () => {
  test('colours keywords, strings, numbers and comments and keeps the text intact', () => {
    const text = 'const name = "geode"; // count 42';
    const tokens = tokenize(text, 'src/a.ts');
    expect(tokens.map(token => token.text).join('')).toBe(text);
    expect(tokens.find(token => token.kind === 'keyword')?.text).toBe('const');
    expect(tokens.find(token => token.kind === 'string')?.text).toBe('"geode"');
    expect(tokens.find(token => token.kind === 'comment')?.text).toBe('// count 42');
    expect(tokenize('x = 0x1f + 3.5', 'a.c').filter(token => token.kind === 'number').map(token => token.text)).toEqual(['0x1f', '3.5']);
  });

  test('uses hash comments for scripts and leaves prose plain', () => {
    expect(tokenize('x = 1  # note', 'tool.py').at(-1)).toEqual({ kind: 'comment', text: '# note' });
    expect(tokenize('# Heading with "quotes"', 'README.md')).toEqual([{ kind: 'plain', text: '# Heading with "quotes"' }]);
  });
});

describe('repoRelativePath', () => {
  test('maps absolute, relative and subfolder paths onto the repository', () => {
    expect(repoRelativePath('/work/repo/src/a.ts', '/work/repo', '/work/repo')).toBe('src/a.ts');
    expect(repoRelativePath('./src/a.ts', '/work/repo', '/work/repo')).toBe('src/a.ts');
    expect(repoRelativePath('a.ts', '/work/repo', '/work/repo/pkg')).toBe('pkg/a.ts');
    expect(repoRelativePath('C:\\Work\\Repo\\src\\a.ts', 'c:/work/repo', 'c:/work/repo')).toBe('src/a.ts');
    expect(repoRelativePath('/elsewhere/a.ts', '/work/repo', '/work/repo')).toBe('/elsewhere/a.ts');
  });

  test('compares case-insensitively only under Windows roots', () => {
    expect(sameRepoPath('Src/A.ts', 'src/a.ts', 'C:/repo')).toBe(true);
    expect(sameRepoPath('Src/A.ts', 'src/a.ts', '/repo')).toBe(false);
  });
});
