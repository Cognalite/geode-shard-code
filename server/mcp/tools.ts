// Lean `geode-code` MCP tools:
// Eager: `worktree_handoff`, `html_render`, `request_secret`, and `ask_user` (agy only).
// Discoverable via `geode_discover_tools` / `geode_call_tool`: `project_list`, `thread_list`, `thread_read`.
import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ShardContext } from '@geode/shard-sdk/server';
import type { CodeEngine } from '../engine';
import { handoffThreadToWorktree } from '../git/coordinator';
import { EMPTY_SCHEMA, boolProp, enumProp, objSchema, strProp, type CodeMcpServer } from './server';

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const textEncoder = new TextEncoder();

export interface NormalizedQuestion {
  id: string;
  question: string;
  header?: string;
  multiSelect: boolean;
  options?: Array<{ label: string; description?: string }>;
}

/** Shared structured-question normalizer used by `ask_user`, Claude `AskUserQuestion`, and Codex `requestUserInput`. */
export function normalizeQuestions(raw: unknown, limit = 8, preferHeaderId = false): NormalizedQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: NormalizedQuestion[] = [];
  for (let i = 0; i < raw.length && out.length < limit; i++) {
    const q = raw[i];
    if (!q || typeof q !== 'object') continue;
    const rec = q as Record<string, unknown>;
    const text = typeof rec.question === 'string' ? rec.question.trim() : '';
    if (!text) continue;
    const options = Array.isArray(rec.options)
      ? rec.options
          .filter((o): o is Record<string, unknown> => !!o && typeof o === 'object' && typeof (o as Record<string, unknown>).label === 'string')
          .slice(0, 12)
          .map(o => ({
            label: String(o.label).trim().slice(0, 160),
            ...(typeof o.description === 'string' && o.description.trim() ? { description: o.description.trim().slice(0, 300) } : {}),
          }))
      : [];
    const rawId = typeof rec.id === 'string' && rec.id.trim()
      ? rec.id.trim()
      : preferHeaderId && typeof rec.header === 'string' && rec.header.trim()
        ? rec.header.trim()
        : '';
    out.push({
      id: rawId ? rawId.slice(0, 64) : `q${out.length + 1}`,
      question: text.slice(0, 600),
      ...(typeof rec.header === 'string' && rec.header.trim() ? { header: rec.header.trim().slice(0, 80) } : {}),
      multiSelect: rec.multiSelect === true,
      ...(options.length ? { options } : {}),
    });
  }
  return out;
}

const clampInt = (v: unknown, fallback: number, min: number, max: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(min, Math.floor(v)), max) : fallback;

export interface RegisterCoreMcpToolsOptions {
  engine: CodeEngine;
  mcpServer: CodeMcpServer;
  storagePath: string;
  context?: Pick<ShardContext, 'blobs' | 'check'>;
  htmlRouteBase?: string;
}

export function registerCoreMcpTools(opts: RegisterCoreMcpToolsOptions): void {
  const { engine, mcpServer, storagePath, context } = opts;
  const htmlRouteBase = opts.htmlRouteBase ?? '/api/modules/code/html';

  mcpServer.registerTool({
    name: 'worktree_handoff',
    description: 'Move the calling thread into a new managed git worktree and branch, optionally carrying uncommitted changes.',
    inputSchema: objSchema({
      name: strProp('Short name/slug for the new worktree and branch.'),
      base: strProp('Optional base branch/ref to branch from.'),
      carryChanges: boolProp('Copy uncommitted working-tree edits into the new worktree (default true).'),
    }),
    async handler(args, ctx) {
      const res = await handoffThreadToWorktree(engine, ctx.threadId, {
        name: typeof args.name === 'string' ? args.name : undefined,
        base: typeof args.base === 'string' ? args.base : undefined,
        carryChanges: typeof args.carryChanges === 'boolean' ? args.carryChanges : true,
        signal: ctx.signal,
      });
      return { threadId: res.thread.id, worktreePath: res.worktree.path, worktreeBranch: res.worktree.branch, carriedChanges: res.carriedChanges };
    },
  });

  mcpServer.registerTool({
    name: 'html_render',
    description: 'Render a self-contained HTML diagram, chart, or interactive mockup inline in the Code Mode timeline via Geode HTML sandbox.',
    inputSchema: objSchema({
      title: strProp('Short title for the rendered visual.'),
      html: strProp('Complete self-contained HTML document or fragment.'),
      height: { type: 'number', description: 'Preferred height in CSS pixels (80–2000).' },
    }, ['title', 'html']),
    async handler(args, ctx) {
      const title = typeof args.title === 'string' ? args.title.trim().slice(0, 160) : '';
      const html = typeof args.html === 'string' ? args.html : '';
      if (!title) throw new Error('html_render requires a non-empty title.');
      if (!html.trim()) throw new Error('html_render requires non-empty html.');
      const bytes = textEncoder.encode(html);
      if (bytes.byteLength > MAX_HTML_BYTES) throw new Error(`html_render payload exceeds ${MAX_HTML_BYTES} bytes.`);
      const height = clampInt(typeof args.height === 'number' ? Math.round(args.height) : undefined, 420, 80, 2000);
      const artifactId = `html_${randomUUID()}`, blobKey = `html/${ctx.threadId}/${artifactId}.html`;
      if (context?.blobs?.put) {
        await context.blobs.put(blobKey, bytes, { contentType: 'text/html; charset=utf-8' }, ctx.signal);
      } else {
        const dir = join(storagePath, 'private', 'html');
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, `${artifactId}.html`), bytes);
      }
      const url = `${htmlRouteBase}?key=${encodeURIComponent(blobKey)}&id=${encodeURIComponent(artifactId)}&title=${encodeURIComponent(title)}`;
      const ev = engine.store.appendEvent(ctx.threadId, null, 'html_render', { artifactId, title, blobKey, url, height });
      engine.emit('event.append', ev, ctx.threadId);
      return { ok: true, artifactId, title, blobKey, url, height };
    },
  });

  mcpServer.registerTool({
    name: 'ask_user',
    description: 'Prompt the owner with one or more structured clarifying questions (single choice, multi-select, or free-text) in an interactive card and wait for their answers.',
    inputSchema: objSchema({
      questions: {
        type: 'array', minItems: 1, maxItems: 8,
        items: objSchema({
          id: strProp('Stable key for this question in the returned answers map.'),
          header: strProp('Optional short section header.'),
          question: strProp('Clear question text shown to the owner.'),
          multiSelect: boolProp('Allow selecting multiple options (default false).'),
          options: { type: 'array', items: objSchema({ label: strProp(), description: strProp() }, ['label']) },
        }, ['question']),
      },
    }, ['questions']),
    visible: ctx => ctx.harness === 'agy',
    async handler(args, ctx) {
      const questions = normalizeQuestions(args.questions);
      if (!questions.length) throw new Error('ask_user requires at least one non-empty question.');
      const response = await engine.waitForOwnerRequest(ctx.threadId, 'question', { questions }, ctx.signal);
      return response.kind !== 'question' ? { cancelled: true } : { answers: response.answers };
    },
  });

  mcpServer.registerTool({
    name: 'request_secret',
    description: 'Prompt the owner with a masked single-line input card for a secret. Returns an ephemeral 0600 file path or opaque ref without exposing the plaintext in transcripts or SQLite.',
    inputSchema: objSchema({
      label: strProp('Short label for the secret input (e.g. "NPM Publish Token").'),
      reason: strProp('Why the secret is needed.'),
      placeholder: strProp(),
      url: strProp('Optional sign-in or token creation URL.'),
      delivery: enumProp(['file', 'ref'], 'Deliver via private ephemeral 0600 file (default) or opaque one-use ref.'),
    }, ['label']),
    async handler(args, ctx) {
      const label = typeof args.label === 'string' ? args.label.trim().slice(0, 120) : '';
      if (!label) throw new Error('request_secret requires a non-empty label.');
      const delivery = args.delivery === 'ref' ? 'ref' : 'file';
      const response = await engine.waitForOwnerRequest(ctx.threadId, 'secret', {
        label,
        ...(typeof args.reason === 'string' && args.reason.trim() ? { reason: args.reason.trim().slice(0, 400) } : {}),
        ...(typeof args.placeholder === 'string' ? { placeholder: args.placeholder.slice(0, 120) } : {}),
        ...(typeof args.url === 'string' && /^https?:\/\//i.test(args.url.trim()) ? { url: args.url.trim() } : {}),
        delivery,
      }, ctx.signal);
      if (response.kind !== 'secret' || response.cancelled || !response.value) return { cancelled: true };
      if (delivery === 'ref') {
        const secretRef = mcpServer.storeSecretRef(response.value);
        ctx.registerCleanup(() => { mcpServer.consumeSecretRef(secretRef); });
        return { delivery: 'ref', secretRef };
      }
      const secretsDir = join(storagePath, 'private', 'secrets');
      await mkdir(secretsDir, { recursive: true });
      const filePath = join(secretsDir, `secret-${randomUUID()}.txt`);
      await writeFile(filePath, response.value, { encoding: 'utf8', mode: 0o600 });
      ctx.registerCleanup(() => unlink(filePath).catch(() => {}));
      return { delivery: 'file', path: filePath };
    },
  });

  mcpServer.registerLocalHostToolGroup(
    { category: 'threads', origin: 'geode-host:threads', connectorId: 'geode-host:threads', connectorName: 'Workspace Threads' },
    [
      {
        name: 'project_list',
        keywords: ['project', 'projects', 'workspace', 'repo', 'repository', 'folder', 'list'],
        description: 'List registered Code Mode projects with their IDs, display names, folder paths, and default branches.',
        inputSchema: EMPTY_SCHEMA,
        readOnly: true,
        async handler() {
          return { projects: engine.listProjects().map(p => ({ id: p.id, name: p.name, path: p.path, defaultBranch: p.defaultBranch, updatedAt: p.updatedAt })) };
        },
      },
      {
        name: 'thread_list',
        keywords: ['thread', 'threads', 'workspace', 'sessions', 'list', 'code'],
        description: 'List Code Mode threads newest first, optionally filtered by projectId or settled state.',
        inputSchema: objSchema({ projectId: strProp(), settled: boolProp(), includeChildren: boolProp(), limit: { type: 'number' } }),
        readOnly: true,
        async handler(args) {
          const list = engine.listThreads({
            projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
            settled: typeof args.settled === 'boolean' ? args.settled : undefined,
            includeChildren: args.includeChildren === true,
          }).slice(0, clampInt(args.limit, 30, 1, 100));
          return {
            threads: list.map(t => ({
              id: t.id, projectId: t.projectId, parentThreadId: t.parentThreadId, title: t.title, harness: t.harness,
              model: t.model, status: t.status, settledAt: t.settledAt, cwd: t.cwd, worktreeBranch: t.worktreeBranch, updatedAt: t.updatedAt,
            })),
          };
        },
      },
      {
        name: 'thread_read',
        keywords: ['thread', 'threads', 'read', 'transcript', 'history', 'turns', 'workspace'],
        description: 'Read a Code Mode thread metadata, recent turns, and timeline summary (read-only; redacts secret inputs).',
        inputSchema: objSchema({
          threadId: strProp('Thread ID to read (defaults to the calling thread).'),
          turnLimit: { type: 'number', description: 'Max recent turns to return (default 10, max 30).' },
        }),
        readOnly: true,
        async handler(args, ctx) {
          const targetId = typeof args.threadId === 'string' && args.threadId.trim() ? args.threadId.trim() : ctx.threadId;
          const thread = engine.store.getThread(targetId);
          if (!thread) throw new Error(`Thread not found: ${targetId}`);
          const recentTurns = engine.store.listTurns(targetId).slice(-clampInt(args.turnLimit, 10, 1, 30));
          const recentTurnIds = new Set(recentTurns.map(t => t.id));
          const events = engine.store.listEvents(targetId)
            .filter(e => (!e.turnId || recentTurnIds.has(e.turnId)) && e.kind !== 'secret_request')
            .slice(-120)
            .map(e => ({ id: e.id, turnId: e.turnId, kind: e.kind, payload: e.payload, createdAt: e.createdAt }));
          return {
            thread: { id: thread.id, title: thread.title, harness: thread.harness, model: thread.model, status: thread.status, cwd: thread.cwd, worktreeBranch: thread.worktreeBranch, settledAt: thread.settledAt },
            turns: recentTurns,
            events,
          };
        },
      },
    ],
  );
}
