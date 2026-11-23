// Owner routes: the view toggle, Code settings, harness status and usage, and the git widgets.
// Git routes take a chat id, never a path: the folder is the chat's own, looked up on the server.
import { createHash } from 'node:crypto';
import { samePath, type Json } from '@geode/shard-sdk/server';
import { attributeCurrent, snapshot } from './git/attribution';
import { branches, commit, createBranch, diff, push, repositoryRoot, status, switchBranch, MAX_COMMIT_MESSAGE } from './git/service';
import { worktrees } from './git/worktrees';
import { codexAdapter } from './harness/codex';
import { detectAll } from './harness/registry';
import { HARNESS_IDS, type Detection, type HarnessId, type RateLimitReport } from './harness/types';
import type { DelegationRecord, DelegationService } from './delegation-service';
import { CodeError, describeError } from './errors';
import { normalizeSettings, validateSettings, type CodeSettings } from './settings';
import type { KV } from './store';

export const SETTINGS_KEY = 'settings';
export const SETTINGS_PATH = '/settings/code';
export const VIEW_KEY = 'view';
/** Geode forwards only `x-` response headers outside its own namespace, and no custom request headers. */
export const REVISION_HEADER = 'x-code-settings-revision';
export type View = 'chat' | 'code';

export const readSettings = async (kv: KV, signal?: AbortSignal) => normalizeSettings(await kv.get(SETTINGS_KEY, signal));
export const readView = async (kv: KV, signal?: AbortSignal): Promise<View> => (await kv.get(VIEW_KEY, signal) as { view?: View } | null)?.view === 'code' ? 'code' : 'chat';

// Routes share a state store but can interleave across awaits. Hold the revision check and write together.
const settingsWrites = new WeakMap<KV, Promise<unknown>>();
async function saveSettings<T>(kv: KV, save: () => Promise<T>): Promise<T> {
  const pending = (settingsWrites.get(kv) ?? Promise.resolve()).catch(() => {}).then(save);
  settingsWrites.set(kv, pending);
  try { return await pending; }
  finally { if (settingsWrites.get(kv) === pending) settingsWrites.delete(kv); }
}

export type HarnessStatus = { detections: Record<HarnessId, Detection>; usage: Partial<Record<HarnessId, RateLimitReport[]>>; checkedAt: number };

/** Detection is a few CLI calls per harness; keep one result and share concurrent requests. */
export class HarnessStatusCache {
  private current?: { at: number; key: string; value: Promise<HarnessStatus>; settled?: HarnessStatus };
  // Indicators poll; detection and Codex usage run at most every five minutes unless refreshed.
  constructor(private readonly ttlMs = 300_000, private readonly detect = detectAll, private readonly codexUsage = codexAdapter.planUsage!) {}

  private key(settings: CodeSettings) { return HARNESS_IDS.map(id => settings.harnesses[id].binaryPath).join('\0'); }

  get(settings: CodeSettings, refresh = false): Promise<HarnessStatus> {
    const key = this.key(settings);
    if (!refresh && this.current && this.current.key === key && Date.now() - this.current.at < this.ttlMs) return this.current.value;
    const value = (async (): Promise<HarnessStatus> => {
      const options = Object.fromEntries(HARNESS_IDS.map(id => [id, settings.harnesses[id].binaryPath ? { binaryPath: settings.harnesses[id].binaryPath } : {}]));
      const detections = await this.detect(options);
      const usage: HarnessStatus['usage'] = {};
      if (detections.codex.usable) usage.codex = await this.codexUsage({ binaryPath: detections.codex.path }).catch(() => []);
      return { detections, usage, checkedAt: Date.now() };
    })();
    const entry = { at: Date.now(), key, value } as NonNullable<typeof this.current>;
    this.current = entry;
    value.then(result => { entry.settled = result; }, () => { if (this.current === entry) this.current = undefined; });
    return value;
  }

  /**
   * For per-turn notes, which have a short deadline: the last result (refreshing it in the
   * background when stale), or the first one if it arrives within `waitMs`.
   */
  async peek(settings: CodeSettings, waitMs = 1_500): Promise<HarnessStatus | undefined> {
    const previous = this.current?.key === this.key(settings) ? this.current.settled : undefined;
    const pending = this.get(settings).catch(() => undefined);
    if (this.current?.settled) return this.current.settled;
    if (previous) return previous;
    return Promise.race([pending, Bun.sleep(waitMs).then(() => undefined)]);
  }

  clear() { this.current = undefined; }
}

export type RouteRequest = { method: string; path: string; body(): string };

export type RouteDeps = {
  kv: KV;
  harnesses: HarnessStatusCache;
  delegations: DelegationService;
  shardId: string;
  label: string;
  /** The working folder of a visible chat; throws CodeError for unknown, hidden or check chats. */
  chatFolder(chatId: string, signal?: AbortSignal): Promise<string>;
  emit(name: string, data?: Json): void;
};

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const failure = (error: unknown) => {
  const { code, message, status } = describeError(error);
  return Response.json({ error: message, code }, { status: status === 499 ? 409 : status });
};
const methodNotAllowed = () => Response.json({ error: 'Method not allowed', code: 'method_not_allowed' }, { status: 405 });

/** Order-independent JSON digest, so key order is not a change. */
export function settingsRevision(value: unknown): string {
  const canonical = (item: unknown): unknown => Array.isArray(item) ? item.map(canonical)
    : item && typeof item === 'object' ? Object.fromEntries(Object.keys(item).sort().map(key => [key, canonical((item as Record<string, unknown>)[key])])) : item;
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex').slice(0, 32);
}

function parseBody(request: RouteRequest): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(request.body() || 'null'); } catch { throw new CodeError('invalid_body', 'Send a JSON object.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CodeError('invalid_body', 'Send a JSON object.');
  return value as Record<string, unknown>;
}

const text = (value: unknown, field: string, max: number) => {
  if (typeof value !== 'string' || !value.trim()) throw new CodeError('invalid_body', `Enter ${field}.`);
  if (value.length > max) throw new CodeError('invalid_body', `${field[0]!.toUpperCase()}${field.slice(1)} is too long.`);
  return value;
};

/** A delegation as the owner's widgets show it: no full brief or reply. */
export function delegationSummary(record: DelegationRecord) {
  return {
    id: record.id, chatId: record.chatId, harness: record.harness, title: record.title, folder: record.folder,
    ...(record.worktree ? { worktree: record.worktree } : {}), ...(record.jobId ? { jobId: record.jobId } : {}), status: record.status, startedAt: record.startedAt,
    ...(record.endedAt ? { endedAt: record.endedAt } : {}), ...(record.progress ? { progress: record.progress } : {}),
    ...(record.error ? { error: record.error.message } : {}),
    files: record.changes?.files.length ?? record.filesTouched?.length ?? 0,
    ...(record.usage ? { usage: record.usage } : {}),
    ...(record.result?.text ? { reply: record.result.text.slice(0, 600) } : {}),
  };
}

async function busyRoot(deps: RouteDeps, root: string): Promise<string | undefined> {
  for (const running of deps.delegations.running()) {
    const runningRoot = await repositoryRoot(running.folder).catch(() => null);
    if (runningRoot && samePath(runningRoot, root)) return running.title;
  }
}

async function chatParam(deps: RouteDeps, value: unknown, signal?: AbortSignal): Promise<string> {
  if (typeof value !== 'string' || !CHAT_ID.test(value)) throw new CodeError('invalid_chat', 'Name a chat.');
  return deps.chatFolder(value, signal);
}

export async function handleRoute(request: RouteRequest, deps: RouteDeps, signal?: AbortSignal): Promise<Response> {
  const url = new URL(request.path, 'http://shard.invalid');
  const path = url.pathname, query = url.searchParams, method = request.method;
  try {
    if (path === '/state') {
      if (method !== 'GET') return methodNotAllowed();
      return Response.json({ shardId: deps.shardId, label: deps.label, view: await readView(deps.kv, signal), indicators: (await readSettings(deps.kv, signal)).indicators });
    }
    if (path === '/view') {
      if (method !== 'PUT') return methodNotAllowed();
      const view = parseBody(request).view;
      if (view !== 'chat' && view !== 'code') throw new CodeError('invalid_view', 'Choose the chat or code view.');
      await deps.kv.set(VIEW_KEY, { view }, signal);
      deps.emit('view', { view });
      return Response.json({ view });
    }
    if (path === SETTINGS_PATH) {
      if (method === 'GET') {
        const value = await readSettings(deps.kv, signal);
        return Response.json(value, { headers: { [REVISION_HEADER]: settingsRevision(value) } });
      }
      if (method !== 'PUT') return methodNotAllowed();
      let body: unknown;
      try { body = JSON.parse(request.body()); } catch { return Response.json({ error: 'Enter valid settings.', code: 'invalid_body' }, { status: 400 }); }
      const checked = validateSettings(body);
      if (!checked.ok) return Response.json({ error: 'Some Code settings need attention.', code: 'invalid_settings', fields: checked.errors }, { status: 400 });
      // The form names the revision it edited (`?base=`), so values stored after it loaded are never overwritten unseen.
      return await saveSettings(deps.kv, async () => {
        signal?.throwIfAborted();
        const base = query.get('base');
        if (base && base !== settingsRevision(await readSettings(deps.kv, signal))) {
          return Response.json({ error: 'These settings changed elsewhere. Reload them, then save again.', code: 'shard_settings_changed' }, { status: 409 });
        }
        await deps.kv.set(SETTINGS_KEY, checked.value as unknown as Json, signal);
        deps.harnesses.clear();
        const revision = settingsRevision(checked.value);
        deps.emit('settings', { revision });
        return Response.json(checked.value, { headers: { [REVISION_HEADER]: revision } });
      });
    }
    if (path === '/harnesses') {
      if (method !== 'GET') return methodNotAllowed();
      const settings = await readSettings(deps.kv, signal);
      const current = await deps.harnesses.get(settings, query.get('refresh') === '1');
      const recorded = await deps.delegations.usage(signal);
      const usage: Partial<Record<HarnessId, { reports: RateLimitReport[]; at: number; source: 'live' | 'last-run' }>> = {};
      for (const id of HARNESS_IDS) {
        if (current.usage[id]?.length) usage[id] = { reports: current.usage[id]!, at: current.checkedAt, source: 'live' };
        else if (recorded[id]?.reports.length) usage[id] = { ...recorded[id]!, source: 'last-run' };
      }
      const running = deps.delegations.running().length;
      return Response.json({ detections: current.detections, usage, checkedAt: current.checkedAt, running });
    }
    if (path === '/delegations') {
      if (method !== 'GET') return methodNotAllowed();
      const chat = query.get('chat');
      if (chat !== null) await chatParam(deps, chat, signal);
      const list = await deps.delegations.list(chat ? { chatId: chat } : {}, signal);
      return Response.json({ delegations: list.slice(0, 50).map(delegationSummary) });
    }
    if (path === '/delegations/stop') {
      if (method !== 'POST') return methodNotAllowed();
      const id = text(parseBody(request).id, 'a delegation', 64);
      // Delegations carried by a job are stopped through Geode's job Stop (the UI does that); this
      // is the same stop for the rest, and the settled delegation completes its job either way.
      if (!await deps.delegations.stopAndWait(id, 'cancelled', AbortSignal.timeout(5_000))) throw new CodeError('not_running', 'That delegation is not running.', 409);
      return Response.json({ stopped: id });
    }
    if (path === '/git') {
      if (method !== 'GET') return methodNotAllowed();
      const folder = await chatParam(deps, query.get('chat'), signal);
      const root = await repositoryRoot(folder, { signal });
      if (!root) return Response.json({ repo: false, folder });
      const [current, now] = await Promise.all([status(folder, { signal }), snapshot(folder, { signal })]);
      const attribution = attributeCurrent(now, await deps.delegations.ledger(root, signal));
      const records = new Map((await deps.delegations.list({ root }, signal)).map(record => [record.id, record]));
      const running = deps.delegations.running().filter(item => records.has(item.id));
      return Response.json({
        repo: true, folder, root, branch: current.branch, head: current.head, upstream: current.upstream ?? null,
        ahead: current.ahead, behind: current.behind, totals: current.totals,
        files: current.files.map(file => {
          const by = attribution[file.path];
          const record = by ? records.get(by.delegationId) : undefined;
          return { ...file, ...(by ? { delegation: { id: by.delegationId, harness: by.harness, title: record?.title ?? by.delegationId, changedSince: by.changedSince, confidence: by.confidence } } : {}) };
        }),
        running: running.map(item => ({ id: item.id, title: item.title, harness: item.harness })),
      });
    }
    if (path === '/git/diff') {
      if (method !== 'GET') return methodNotAllowed();
      const folder = await chatParam(deps, query.get('chat'), signal);
      const paths = query.getAll('path');
      return Response.json({ files: await diff(folder, { signal, ...(paths.length ? { paths } : {}), maxBytesPerFile: 192 * 1024 }) });
    }
    if (path === '/git/branches') {
      if (method !== 'GET') return methodNotAllowed();
      const folder = await chatParam(deps, query.get('chat'), signal);
      const [list, trees] = await Promise.all([branches(folder, { signal }), worktrees(folder, { signal })]);
      return Response.json({ branches: list.slice(0, 200), more: Math.max(0, list.length - 200), worktrees: trees });
    }
    if (path === '/git/switch' || path === '/git/branch' || path === '/git/commit' || path === '/git/push') {
      if (method !== 'POST') return methodNotAllowed();
      const body = parseBody(request);
      const folder = await chatParam(deps, body.chat, signal);
      const root = await repositoryRoot(folder, { signal });
      if (!root) throw new CodeError('not_a_repository', 'This chat folder is not a git repository.', 409);
      if (path !== '/git/push') {
        const busy = await busyRoot(deps, root);
        if (busy) throw new CodeError('delegation_running', `"${busy}" is still running in this folder. Wait for it to finish or stop it first.`, 409);
      }
      let result: unknown;
      if (path === '/git/switch') result = await switchBranch(folder, text(body.branch, 'a branch', 255), { signal });
      else if (path === '/git/branch') result = await createBranch(folder, text(body.name, 'a branch name', 255), { signal });
      else if (path === '/git/commit') result = await commit(folder, text(body.message, 'a commit message', MAX_COMMIT_MESSAGE), { signal });
      else result = await push(folder, { signal });
      deps.emit('git', { root });
      return Response.json({ ok: true, result });
    }
    return Response.json({ error: 'Not found', code: 'not_found' }, { status: 404 });
  } catch (error) {
    return failure(error);
  }
}
