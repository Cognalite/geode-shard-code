export type DiffLineKind = 'add' | 'del' | 'context';
export interface DiffLine { kind: DiffLineKind; text: string; oldLine: number | null; newLine: number | null; noNewline?: boolean }
export interface DiffHunk { header: string; section: string; oldStart: number; newStart: number; lines: DiffLine[] }
export interface ParsedDiff { hunks: DiffHunk[]; binary: boolean; additions: number; deletions: number }
export type SplitRow = { type: 'hunk'; hunk: DiffHunk } | { type: 'line'; left: DiffLine | null; right: DiffLine | null };

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

/** Parse a unified git patch (one file) into hunks with old/new line numbers. */
export function parsePatch(patch: string): ParsedDiff {
  const result: ParsedDiff = { hunks: [], binary: false, additions: 0, deletions: 0 };
  if (!patch) return result;
  let hunk: DiffHunk | null = null;
  let oldLine = 0, newLine = 0, oldLeft = 0, newLeft = 0;
  const len = patch.length;
  let start = 0;
  while (start <= len) {
    const nl = patch.indexOf('\n', start);
    const rawEnd = nl === -1 ? len : nl;
    const end = rawEnd > start && patch.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const c0 = start < end ? patch.charCodeAt(start) : -1;
    if (c0 === 64 /* @ */) {
      const raw = patch.slice(start, end);
      const header = HUNK.exec(raw);
      if (header) {
        oldLine = Number(header[1]); newLine = Number(header[3]);
        oldLeft = Number(header[2] ?? 1); newLeft = Number(header[4] ?? 1);
        hunk = { header: raw, section: header[5] ?? '', oldStart: oldLine, newStart: newLine, lines: [] };
        result.hunks.push(hunk);
        if (nl === -1) break;
        start = nl + 1;
        continue;
      }
    }
    if (c0 === 92 /* \ */) {
      const last = hunk?.lines[hunk.lines.length - 1];
      if (last) last.noNewline = true;
    } else if (!hunk || (oldLeft <= 0 && newLeft <= 0)) {
      if ((c0 === 66 /* B */ && patch.startsWith('Binary files ', start) && patch.endsWith(' differ', end))
        || (c0 === 71 /* G */ && end - start === 16 && patch.startsWith('GIT binary patch', start))) {
        result.binary = true;
      }
    } else if (c0 === 43 /* + */) {
      hunk.lines.push({ kind: 'add', text: patch.slice(start + 1, end), oldLine: null, newLine: newLine++ });
      result.additions++; newLeft--;
    } else if (c0 === 45 /* - */) {
      hunk.lines.push({ kind: 'del', text: patch.slice(start + 1, end), oldLine: oldLine++, newLine: null });
      result.deletions++; oldLeft--;
    } else if (c0 === 32 /* ' ' */ || start === end) {
      hunk.lines.push({ kind: 'context', text: start === end ? '' : patch.slice(start + 1, end), oldLine: oldLine++, newLine: newLine++ });
      oldLeft--; newLeft--;
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return result;
}

/** Side-by-side rows: context on both sides, each run of deletions paired with the additions after it. */
export function splitRows(hunks: readonly DiffHunk[]): SplitRow[] {
  const rows: SplitRow[] = [];
  for (let h = 0; h < hunks.length; h++) {
    const hunk = hunks[h]!;
    rows.push({ type: 'hunk', hunk });
    let dels: DiffLine[] = [], adds: DiffLine[] = [];
    const flush = () => {
      const dl = dels.length, al = adds.length, n = dl > al ? dl : al;
      for (let i = 0; i < n; i++) rows.push({ type: 'line', left: i < dl ? dels[i]! : null, right: i < al ? adds[i]! : null });
      dels = []; adds = [];
    };
    const lines = hunk.lines;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.kind === 'del') { if (adds.length) flush(); dels.push(line); }
      else if (line.kind === 'add') adds.push(line);
      else { if (dels.length || adds.length) flush(); rows.push({ type: 'line', left: line, right: line }); }
    }
    if (dels.length || adds.length) flush();
  }
  return rows;
}

export type TokenKind = 'comment' | 'string' | 'number' | 'keyword' | 'plain';
export interface Token { kind: TokenKind; text: string }

const KEYWORDS = new Set('abstract as async await break case catch class const continue def default defer del delete do elif else enum export extends false final finally fn for from func function go if impl import in interface is lambda let match mod mut new nil None null or package pass private protected pub public raise return self static struct super switch this throw true True False try type typeof use var void while with yield'.split(' '));
const HASH_COMMENT = /\.(py|rb|sh|bash|zsh|ps1|ya?ml|toml|r|pl|ex|exs|conf|ini|mk)$|(^|\/)(Dockerfile|Makefile)$/i;
const PLAIN = /\.(md|mdx|txt|rst|csv|tsv|log|lock|svg)$/i;

const isIdentStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isDigit = (c: number) => c >= 48 && c <= 57;
const isIdent = (c: number) => isIdentStart(c) || isDigit(c);
const isHex = (c: number) => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);

/** Lightweight, language-agnostic single-pass token colouring for one diff line. */
export function tokenize(text: string, path = ''): Token[] {
  const len = text.length;
  if (!len || (path && PLAIN.test(path)) || len > 2000) return [{ kind: 'plain', text }];
  const hash = Boolean(path && HASH_COMMENT.test(path));
  const tokens: Token[] = [];
  let plainStart = 0, i = 0;
  const emit = (kind: TokenKind, start: number, end: number) => {
    if (start > plainStart) tokens.push({ kind: 'plain', text: text.slice(plainStart, start) });
    tokens.push({ kind, text: text.slice(start, end) });
    plainStart = end;
  };
  while (i < len) {
    const c = text.charCodeAt(i);
    if ((hash && c === 35 /* # */) || (!hash && c === 47 /* / */ && i + 1 < len && text.charCodeAt(i + 1) === 47)) {
      emit('comment', i, len);
      return tokens;
    }
    if (c === 47 /* / */ && i + 1 < len && text.charCodeAt(i + 1) === 42 /* * */) {
      const close = text.indexOf('*/', i + 2);
      const end = close === -1 ? len : close + 2;
      emit('comment', i, end);
      i = end;
      continue;
    }
    if (c === 34 /* " */ || c === 39 /* ' */ || c === 96 /* ` */) {
      let j = i + 1;
      while (j < len) {
        const ch = text.charCodeAt(j);
        if (ch === 92 /* \ */) { j += 2; continue; }
        j++;
        if (ch === c) break;
      }
      emit('string', i, j > len ? len : j);
      i = j;
      continue;
    }
    if (isDigit(c)) {
      let j = i + 1;
      if (c === 48 && j < len && (text.charCodeAt(j) === 120 || text.charCodeAt(j) === 88)) {
        j++;
        while (j < len && isHex(text.charCodeAt(j))) j++;
      } else {
        while (j < len && (isDigit(text.charCodeAt(j)) || text.charCodeAt(j) === 95)) j++;
        if (j + 1 < len && text.charCodeAt(j) === 46 && isDigit(text.charCodeAt(j + 1))) {
          j += 2;
          while (j < len && isDigit(text.charCodeAt(j))) j++;
        }
      }
      if (j === len || !isIdent(text.charCodeAt(j))) emit('number', i, j);
      i = j;
      continue;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < len && isIdent(text.charCodeAt(j))) j++;
      if (KEYWORDS.has(text.slice(i, j))) emit('keyword', i, j);
      i = j;
      continue;
    }
    i++;
  }
  if (plainStart < len) tokens.push({ kind: 'plain', text: text.slice(plainStart) });
  return tokens;
}

const norm = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '');
const windowsRoot = (root: string) => /^[a-z]:\//i.test(norm(root));

export function repoRelativePath(path: string, root: string, cwd: string): string {
  const fold = (value: string) => (windowsRoot(root) ? value.toLowerCase() : value);
  const target = norm(path).replace(/^\.\//, ''), base = norm(root);
  if (/^([a-z]:)?\//i.test(target)) return fold(target).startsWith(`${fold(base)}/`) ? target.slice(base.length + 1) : target;
  const folder = norm(cwd);
  const prefix = fold(folder).startsWith(`${fold(base)}/`) ? `${folder.slice(base.length + 1)}/` : '';
  return `${prefix}${target}`;
}

export const sameRepoPath = (a: string, b: string, root: string): boolean =>
  windowsRoot(root) ? a.toLowerCase() === b.toLowerCase() : a === b;
