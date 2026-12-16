// HTTP & SSE route dispatcher for Code Mode v2 Shard.
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { routeJson, type RouteInput, type ShardContext } from '@geode/shard-sdk/server';
import { HARNESS_IDS, USAGE_RANGES, type HarnessId, type PermissionMode, type UsageRange } from '../shared/types';
import { CodeEngine, EngineError } from './engine';
import { createManagedWorktree } from './git/coordinator';
import { runGit, stderrTail } from './git/exec';
import { handoffThread, type HandoffRequest } from './handoff';
import type { PendingRequestResponse } from './harness/types';
import { sanitizeAttachmentsForPublic } from './store';

export type ExtraRouteHandler = (
  input: RouteInput,
  url: URL,
  signal: AbortSignal,
  context: ShardContext,
) => Response | null | Promise<Response | null>;

export const json = (data: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  Response.json(data, { status, headers });

export function parseJsonBody<T = Record<string, unknown>>(input: RouteInput): T {
  try { return routeJson<T>(input); }
  catch { throw new EngineError(400, 'invalid_json', 'Request body must be valid JSON.'); }
}

export function createRoutes(engine: CodeEngine, extras: readonly ExtraRouteHandler[] = []) {
  return async (input: RouteInput, signal: AbortSignal, context: ShardContext): Promise<Response> => {
    const url = new URL(`http://shard.invalid${input.path}`);
    const path = url.pathname, method = input.method.toUpperCase();

    try {
      for (const extra of extras) {
        const handled = await extra(input, url, signal, context);
        if (handled) return handled;
      }

      // ---- Bootstrap & Multiplexed SSE ----
      if (path === '/bootstrap' && method === 'GET') return json(await engine.bootstrap(signal));
      if (path === '/events' && method === 'GET') return engine.sse.subscribe(signal, { statusBadge: engine.store.statusBadge() });

      // ---- Settings & Harnesses ----
      if (path === '/settings/code' && method === 'GET') {
        const { settings, revision } = engine.getSettings();
        return json(settings, 200, { 'x-code-settings-revision': revision });
      }
      if (path === '/settings/code' && method === 'PUT') {
        const headerRev = input.headers.find(([k]) => k.toLowerCase() === 'x-code-settings-revision')?.[1];
        const { settings, revision } = await engine.putSettings(parseJsonBody(input), url.searchParams.get('base') ?? headerRev ?? undefined);
        return json(settings, 200, { 'x-code-settings-revision': revision });
      }
      if (path === '/harnesses' && method === 'GET') {
        return json({ harnesses: await engine.detectHarnesses(url.searchParams.get('refresh') === '1', signal) });
      }
      if (path === '/usage' && method === 'GET') {
        const rawRange = url.searchParams.get('range');
        const range: UsageRange = rawRange && (USAGE_RANGES as readonly string[]).includes(rawRange) ? (rawRange as UsageRange) : '30d';
        return json(engine.getUsageSummary(range));
      }
      if (path === '/commands' && method === 'GET') {
        const threadId = url.searchParams.get('threadId');
        const projectId = url.searchParams.get('projectId');
        const thread = threadId ? engine.store.getThread(threadId) : null;
        const project = projectId ? engine.store.getProject(projectId) : null;
        const rawHarness = url.searchParams.get('harness');
        const harness: HarnessId = rawHarness && (HARNESS_IDS as readonly string[]).includes(rawHarness)
          ? (rawHarness as HarnessId)
          : (thread?.harness ?? 'claude');
        const cwd = thread?.cwd ?? project?.path ?? null;
        return json({ items: engine.listSlashItems(harness, cwd) });
      }

      // ---- Projects ----
      if (path === '/projects' && method === 'GET') return json({ projects: engine.listProjects() });
      if (path === '/projects' && method === 'POST') {
        return json({ project: engine.createProject(parseJsonBody<{ path: string; name?: string; defaultBranch?: string | null; settings?: unknown }>(input)) }, 201);
      }
      if (path === '/projects/clone' && method === 'POST') {
        const body = parseJsonBody<{ url: string; parentPath?: string; destinationPath?: string; name?: string }>(input);
        const cloneUrl = typeof body.url === 'string' ? body.url.trim() : '';
        if (!cloneUrl || cloneUrl.startsWith('-') || /\s/.test(cloneUrl)) {
          throw new EngineError(400, 'invalid_clone_url', 'Enter a valid git repository URL.');
        }
        const inferredName = basename(cloneUrl.replace(/\/+$/, '').replace(/\.git$/i, '')) || 'repo';
        let dest = typeof body.destinationPath === 'string' ? body.destinationPath.trim() : '';
        if (!dest && typeof body.parentPath === 'string' && body.parentPath.trim()) {
          dest = join(body.parentPath.trim(), (body.name?.trim() || inferredName).replace(/[\\/:*?"<>|]/g, '-'));
        }
        if (!dest || !isAbsolute(dest)) throw new EngineError(400, 'invalid_project_path', 'Choose an absolute folder to clone into.');
        const resolvedDest = resolve(dest);
        if (existsSync(resolvedDest)) throw new EngineError(409, 'destination_exists', `Folder already exists: ${resolvedDest}`);
        const parentDir = dirname(resolvedDest);
        if (!existsSync(parentDir)) mkdirSync(parentDir, { recursive: true });
        const cloned = await runGit(parentDir, ['clone', '--', cloneUrl, resolvedDest], { signal, timeoutMs: 180_000 });
        if (cloned.code !== 0) {
          throw new EngineError(400, 'git_clone_failed', `git clone failed: ${stderrTail(cloned.stderr, 4).replace(/\n/g, ' ') || `exit code ${cloned.code}`}`);
        }
        return json({ project: engine.createProject({ path: resolvedDest, name: body.name || inferredName }) }, 201);
      }
      const projMatch = path.match(/^\/projects\/([^/]+)$/);
      if (projMatch) {
        const id = decodeURIComponent(projMatch[1]!);
        if (method === 'PATCH') return json({ project: engine.updateProject(id, parseJsonBody<{ name?: string; defaultBranch?: string | null; settings?: unknown }>(input)) });
        if (method === 'DELETE') { engine.deleteProject(id); return json({ ok: true }); }
      }

      // ---- Threads ----
      if (path === '/threads' && method === 'GET') {
        const settledParam = url.searchParams.get('settled');
        return json({
          threads: engine.listThreads({
            includeChildren: url.searchParams.get('includeChildren') === '1',
            projectId: url.searchParams.has('projectId') ? (url.searchParams.get('projectId') || null) : undefined,
            settled: settledParam === '1' ? true : settledParam === '0' ? false : undefined,
          }),
        });
      }
      if (path === '/threads' && method === 'POST') {
        const body = input.body ? parseJsonBody<{
          projectId?: string | null; title?: string; harness?: HarnessId; model?: string; effort?: string;
          permissionMode?: PermissionMode; cwd?: string; worktreePath?: string | null; worktreeBranch?: string | null;
          createWorktree?: boolean; worktreeBase?: string; worktreeName?: string;
        }>(input) : {};
        let worktreePath = body.worktreePath, worktreeBranch = body.worktreeBranch;
        if (body.createWorktree && !worktreePath) {
          const project = body.projectId ? engine.store.getProject(body.projectId) : null;
          const anchor = body.cwd ?? project?.path;
          if (!anchor) throw new EngineError(400, 'invalid_project_path', 'Select a git project to create a worktree thread.');
          const created = await createManagedWorktree(engine, anchor, {
            name: body.worktreeName || body.title,
            base: body.worktreeBase || project?.defaultBranch || undefined,
            signal,
          });
          worktreePath = created.path;
          worktreeBranch = created.branch;
        }
        return json({ thread: await engine.createThread({ ...body, worktreePath, worktreeBranch }) }, 201);
      }

      const threadMatch = path.match(/^\/threads\/([^/]+)$/);
      if (threadMatch) {
        const id = decodeURIComponent(threadMatch[1]!);
        if (method === 'GET') return json(engine.getThreadDetail(id));
        if (method === 'PATCH') return json({ thread: await engine.updateThread(id, parseJsonBody<{ title?: string; model?: string; effort?: string; permissionMode?: PermissionMode }>(input)) });
        if (method === 'DELETE') { await engine.deleteThread(id); return json({ ok: true }); }
      }

      const threadAction = path.match(/^\/threads\/([^/]+)\/(settle|unsettle|read|reveal|turns|stop|attachments|handoff|fork)$/);
      if (threadAction && method === 'POST') {
        const id = decodeURIComponent(threadAction[1]!), action = threadAction[2]!;
        if (action === 'settle') return json({ thread: await engine.settleThread(id) });
        if (action === 'unsettle') return json({ thread: engine.unsettleThread(id) });
        if (action === 'read') return json({ thread: engine.markThreadRead(id) });
        if (action === 'reveal') return json({ thread: engine.revealThread(id) });
        if (action === 'stop') { await engine.stopThread(id); return json({ ok: true }); }
        if (action === 'handoff') return json(await handoffThread(engine, id, parseJsonBody<HandoffRequest>(input)), 201);
        if (action === 'fork') {
          const body = input.body ? parseJsonBody<{ throughTurnSeq?: number }>(input) : {};
          const throughTurnSeq = typeof body.throughTurnSeq === 'number' && Number.isFinite(body.throughTurnSeq) ? body.throughTurnSeq : undefined;
          return json({ thread: await engine.forkThread(id, throughTurnSeq) }, 201);
        }
        if (action === 'turns') {
          const body = parseJsonBody<{
            text: string; attachmentIds?: string[];
            attachments?: { id: string; name?: string; mime?: string; size?: number; image?: boolean }[];
            mode?: 'auto' | 'steer' | 'queue'; harness?: HarnessId; model?: string; effort?: string;
          }>(input);
          const rawRefs = body.attachments?.length ? body.attachments : (body.attachmentIds ?? []).map(aid => ({ id: aid }));
          const result = await engine.submitPrompt(id, {
            text: body.text ?? '',
            attachments: await engine.attachments.resolveStaged(id, rawRefs),
            mode: body.mode,
            ...(body.harness !== undefined ? { harness: body.harness } : {}),
            ...(body.model !== undefined ? { model: body.model } : {}),
            ...(body.effort !== undefined ? { effort: body.effort } : {}),
          });
          return json(result, result.action === 'started' ? 201 : 200);
        }
        if (action === 'attachments') {
          engine.requireThread(id);
          const body = parseJsonBody<{ blobKey?: string; name?: string; mime?: string; dataBase64?: string }>(input);
          const ref = body.blobKey
            ? await engine.attachments.stageFromBlob(context, id, body.blobKey, body.name)
            : typeof body.dataBase64 === 'string'
              ? await engine.attachments.stageBytes(id, body.name ?? 'attachment', body.mime ?? 'application/octet-stream', new Uint8Array(Buffer.from(body.dataBase64, 'base64')))
              : null;
          if (!ref) throw new EngineError(400, 'invalid_attachment', 'Provide blobKey or dataBase64.');
          return json({ attachment: sanitizeAttachmentsForPublic([ref])[0] }, 201);
        }
      }

      // ---- Queue & Pending Requests ----
      const queueReorder = path.match(/^\/threads\/([^/]+)\/queue\/reorder$/);
      if (queueReorder && method === 'POST') {
        const body = parseJsonBody<{ orderedIds: string[] }>(input);
        if (!Array.isArray(body.orderedIds)) throw new EngineError(400, 'invalid_queue_order', 'orderedIds must be an array.');
        return json({ queue: engine.reorderQueue(decodeURIComponent(queueReorder[1]!), body.orderedIds) });
      }
      const queueItem = path.match(/^\/threads\/([^/]+)\/queue\/([^/]+)$/);
      if (queueItem) {
        const id = decodeURIComponent(queueItem[1]!), msgId = decodeURIComponent(queueItem[2]!);
        if (method === 'PATCH') return json({ queue: engine.updateQueuedMessage(id, msgId, parseJsonBody<{ text: string }>(input).text ?? '') });
        if (method === 'DELETE') return json({ queue: engine.deleteQueuedMessage(id, msgId) });
      }
      const reqRespond = path.match(/^\/threads\/([^/]+)\/requests\/([^/]+)\/respond$/);
      if (reqRespond && method === 'POST') {
        return json({ request: await engine.respondToRequest(decodeURIComponent(reqRespond[1]!), decodeURIComponent(reqRespond[2]!), parseJsonBody<PendingRequestResponse>(input)) });
      }

      return json({ error: 'Not found', code: 'not_found' }, 404);
    } catch (error) {
      if (error instanceof EngineError) return json({ error: error.message, code: error.code, ...(error.details ?? {}) }, error.status);
      return json({ error: error instanceof Error ? error.message : String(error), code: 'internal_error' }, 500);
    }
  };
}
