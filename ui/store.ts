import { useEffect, useSyncExternalStore } from 'react';
import { useModuleRoute } from '@geode/ui';
import type {
  AttachmentRef, BootstrapPayload, HarnessDetection, HarnessId, PendingRequestRecord, PermissionMode,
  ProjectRecord, ProjectSettingsOverrides, QueuedMessageRecord, SseEnvelope, ThreadDetailPayload, ThreadRecord, TurnRecord,
} from '../shared/types';
import { errorMessage } from './format';
import { applyBootstrap, applyDetail, applyEnvelope, editQueuedLocally, initialState, reorderQueueLocally, supportedPermission, threadDefaults, type CodeClientState } from './state';

export type Route = (init?: RequestInit, requestPath?: string) => Promise<Response>;
export type Connection = 'idle' | 'connecting' | 'open' | 'reconnecting';
export interface ThreadDraft { projectId: string | null; harness: HarnessId; model: string; effort: string; permissionMode: PermissionMode; worktree: boolean }
export interface CodeStore { data: CodeClientState; selectedThreadId: string | null; draft: ThreadDraft | null; connection: Connection; error: string; gitVersions: Record<string, number>; usageVersion: number }

export class RouteError extends Error {
  constructor(message: string, readonly code?: string, readonly status = 0, readonly body?: unknown) { super(message); }
}

export async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as (T & { error?: string; code?: string }) | null;
  if (!response.ok) throw new RouteError(body?.error ?? `Code Mode could not complete that (${response.status}).`, body?.code, response.status, body);
  return body as T;
}

export const jsonBody = (body: unknown, method = 'POST'): RequestInit => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

let store: CodeStore = { data: initialState(), selectedThreadId: null, draft: null, connection: 'idle', error: '', gitVersions: {}, usageVersion: 0 };
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const set = (patch: Partial<CodeStore>) => { store = { ...store, ...patch }; for (const listener of listeners) listener(); };
const setData = (data: CodeClientState) => { if (data !== store.data) set({ data }); };

let route: Route | null = null, holders = 0, loop: AbortController | null = null;
let releaseTimer: ReturnType<typeof setTimeout> | undefined;
const detailRequests = new Map<string, Promise<void>>();
const watched = new Map<string, number>();

export async function call<T>(path: string, init?: RequestInit): Promise<T> {
  if (!route) throw new RouteError('Code Mode is not connected yet.');
  return readJson<T>(await route(init, path));
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** Parse `text/event-stream` frames into envelopes until the stream ends or `signal` aborts. */
export async function readEventStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onEnvelope: (envelope: SseEnvelope) => void,
  onBatch?: (envelopes: SseEnvelope[]) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      const chunk = decoder.decode(value, { stream: true });
      buffer += chunk.includes('\r') ? chunk.replace(/\r\n/g, '\n') : chunk;
      const batch: SseEnvelope[] = [];
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
        if (!data) continue;
        try {
          const parsed = JSON.parse(data) as SseEnvelope;
          if (onBatch) batch.push(parsed); else onEnvelope(parsed);
        } catch { continue; }
      }
      if (onBatch && batch.length) onBatch(batch);
    }
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

function dispatchBatch(envelopes: readonly SseEnvelope[]) {
  let nextData = store.data, nextDraft = store.draft, nextSelected = store.selectedThreadId, nextGitVersions: Record<string, number> | null = null;
  let usageBumped = false;
  const needDetails = new Set<string>();
  let needHarnesses = false;

  for (const envelope of envelopes) {
    const { state, needs } = applyEnvelope(nextData, envelope);
    nextData = state;
    if (envelope.type === 'settings.updated' && nextDraft && state.settings) {
      const nextPerm = supportedPermission(nextDraft.harness, state.settings.harnesses[nextDraft.harness].permissionMode);
      if (nextPerm !== nextDraft.permissionMode) nextDraft = { ...nextDraft, permissionMode: nextPerm };
    }
    if (envelope.type === 'thread.delete') {
      if (nextSelected === (envelope.data as { id: string }).id) nextSelected = null;
      usageBumped = true;
    }
    if (envelope.type === 'turn.upsert' && (envelope.data as TurnRecord | null)?.usage) usageBumped = true;
    if (envelope.type === 'git.changed') {
      nextGitVersions ??= { ...store.gitVersions };
      const payload = envelope.data as { threadId?: string; projectId?: string } | null;
      const tid = envelope.threadId ?? payload?.threadId;
      if (tid) nextGitVersions[tid] = (nextGitVersions[tid] ?? 0) + 1;
      if (payload?.projectId) {
        const pKey = `project:${payload.projectId}`;
        nextGitVersions[pKey] = (nextGitVersions[pKey] ?? 0) + 1;
      }
    }
    if (needs?.detail) needDetails.add(needs.detail);
    if (needs?.harnesses) needHarnesses = true;
  }

  const patch: Partial<CodeStore> = {};
  if (nextData !== store.data) patch.data = nextData;
  if (nextDraft !== store.draft) patch.draft = nextDraft;
  if (nextSelected !== store.selectedThreadId) patch.selectedThreadId = nextSelected;
  if (nextGitVersions) patch.gitVersions = nextGitVersions;
  if (usageBumped) patch.usageVersion = store.usageVersion + 1;
  if (Object.keys(patch).length) set(patch);

  for (const id of needDetails) void loadDetail(id, true);
  if (needHarnesses) void refreshHarnesses(false).catch(() => {});
}

const dispatch = (envelope: SseEnvelope) => dispatchBatch([envelope]);

async function resync() {
  const boot = await call<BootstrapPayload>('/bootstrap');
  const keep = [...new Set([store.selectedThreadId, ...watched.keys()])].filter((id): id is string => !!id);
  const details = Object.fromEntries(keep.filter(id => store.data.details[id]).map(id => [id, store.data.details[id]!]));
  setData(applyBootstrap({ ...store.data, details }, boot));
  await Promise.all(keep.map(id => loadDetail(id, true)));
}

async function connect(signal: AbortSignal) {
  let attempt = 0;
  while (!signal.aborted && route) {
    set({ connection: attempt ? 'reconnecting' : 'connecting' });
    try {
      const response = await route({ signal, headers: { accept: 'text/event-stream' } }, '/events');
      if (!response.ok || !response.body) throw new RouteError(`Live updates are unavailable (${response.status}).`, undefined, response.status);
      await resync();
      if (signal.aborted) return;
      set({ connection: 'open' });
      attempt = 0;
      await readEventStream(response.body, signal, dispatch, dispatchBatch);
    } catch (error) {
      if (signal.aborted) return;
      if (!store.data.ready) set({ error: errorMessage(error) });
    }
    attempt++;
    await sleep(Math.min(30_000, 500 * 2 ** Math.min(attempt, 6)) + Math.random() * 400, signal);
  }
}

function retain(next: Route) {
  route = next; holders++; clearTimeout(releaseTimer);
  if (!loop) { loop = new AbortController(); void connect(loop.signal); }
}

function release() {
  holders = Math.max(0, holders - 1);
  if (holders) return;
  clearTimeout(releaseTimer);
  releaseTimer = setTimeout(() => { if (!holders && loop) { loop.abort(); loop = null; set({ connection: 'idle' }); } }, 1500);
}

/** The shared Code Mode store; while `live`, this window holds the one `/events` connection. */
export function useCodeStore(live = true): CodeStore {
  const moduleRoute = useModuleRoute('/');
  useEffect(() => { if (live) { retain(moduleRoute); return release; } }, [moduleRoute, live]);
  return useSyncExternalStore(subscribe, () => store, () => store);
}

export const getStore = (): CodeStore => store;
const report = (error: unknown) => set({ error: errorMessage(error) });
export const clearError = () => set({ error: '' });
export { report as reportError };

async function loadDetail(threadId: string, force = false): Promise<void> {
  if (!force && store.data.details[threadId]) return;
  const inflight = detailRequests.get(threadId);
  if (inflight && !force) return inflight;
  const request = call<ThreadDetailPayload>(`/threads/${encodeURIComponent(threadId)}`)
    .then(detail => setData(applyDetail(store.data, detail)))
    .catch(report)
    .finally(() => { if (detailRequests.get(threadId) === request) detailRequests.delete(threadId); });
  detailRequests.set(threadId, request);
  return request;
}

const patchThread = (id: string, patch: Partial<ThreadRecord>) =>
  setData({ ...store.data, threads: store.data.threads.map(t => (t.id === id ? { ...t, ...patch } : t)) });

async function optimistic<T>(apply: () => void, run: () => Promise<T>): Promise<T | undefined> {
  apply();
  try { return await run(); } catch (error) { report(error); await resync().catch(() => {}); return undefined; }
}

const threadPath = (id: string, suffix = '') => `/threads/${encodeURIComponent(id)}${suffix}`;
const upsertLocalThread = (thread: ThreadRecord) => setData(applyEnvelope(store.data, { type: 'thread.upsert', data: thread, at: Date.now() }).state);

export function selectThread(id: string | null) { set({ selectedThreadId: id, draft: null }); if (id) void loadDetail(id); }

export function newThread(projectId: string | null = null, harness?: HarnessId) {
  const { settings, harnesses, projects } = store.data;
  if (!settings) { set({ selectedThreadId: null, draft: null }); return; }
  const project = projects.find(e => e.id === projectId) ?? null;
  set({ selectedThreadId: null, draft: { projectId: project?.id ?? null, worktree: false, ...threadDefaults(settings, harnesses, project, harness) } });
}

export function updateDraft(patch: Partial<ThreadDraft>) {
  if (!store.draft) return;
  const next = { ...store.draft, ...patch };
  if (patch.harness && patch.harness !== store.draft.harness && store.data.settings) {
    const project = store.data.projects.find(e => e.id === next.projectId) ?? null;
    Object.assign(next, threadDefaults(store.data.settings, store.data.harnesses, project, patch.harness));
    if (patch.model !== undefined) next.model = patch.model;
    if (patch.effort !== undefined) next.effort = patch.effort;
    if (patch.permissionMode !== undefined) next.permissionMode = supportedPermission(patch.harness, patch.permissionMode);
  }
  set({ draft: next });
}

export const ensureDetail = (id: string) => loadDetail(id);

export function watchDetail(id: string): () => void {
  watched.set(id, (watched.get(id) ?? 0) + 1);
  void loadDetail(id);
  return () => { const c = (watched.get(id) ?? 1) - 1; if (c > 0) watched.set(id, c); else watched.delete(id); };
}

export const markRead = (id: string) => optimistic(() => patchThread(id, { unread: false }), () => call(threadPath(id, '/read'), jsonBody({})));

export async function revealAndSelectThread(id: string) {
  try { upsertLocalThread((await call<{ thread: ThreadRecord }>(threadPath(id, '/reveal'), jsonBody({}))).thread); } catch (error) { report(error); }
  selectThread(id);
}

function registerNewThread(thread: ThreadRecord, select: boolean) {
  const data = applyDetail(store.data, { thread, turns: [], events: [], pendingRequests: [], queue: [], delegations: [] });
  set(select ? { data, selectedThreadId: thread.id, draft: null } : { data });
}

export async function startDescribedAutomationThread(text: string): Promise<void> {
  const clean = text.trim();
  if (!clean) return;
  const { settings, harnesses } = store.data;
  const d = settings ? threadDefaults(settings, harnesses, null) : undefined;
  const { thread } = await call<{ thread: ThreadRecord }>('/threads', jsonBody({
    projectId: null, ...(d ? { harness: d.harness, model: d.model, effort: d.effort, permissionMode: d.permissionMode } : {}),
  }));
  registerNewThread(thread, true);
  await sendMessage(thread.id, `Set up an automation for me: ${clean}`, []);
}

export async function renameThread(id: string, title: string) {
  const clean = title.trim();
  if (clean) await optimistic(() => patchThread(id, { title: clean }), () => call(threadPath(id), jsonBody({ title: clean }, 'PATCH')));
}

export const setSettled = (id: string, settled: boolean) => optimistic(
  () => patchThread(id, settled ? { settledAt: Date.now(), unread: false } : { settledAt: null }),
  () => call(threadPath(id, settled ? '/settle' : '/unsettle'), jsonBody({})),
);

export async function deleteThread(id: string) {
  const previous = store.data;
  set({
    ...(store.selectedThreadId === id ? { selectedThreadId: null } : {}),
    data: { ...store.data, threads: store.data.threads.filter(t => t.id !== id) },
  });
  try { await call(threadPath(id), { method: 'DELETE' }); } catch (error) { setData(previous); report(error); }
}

export const updateThreadConfig = (id: string, patch: { model?: string; effort?: string; permissionMode?: PermissionMode }) =>
  optimistic(() => patchThread(id, patch), () => call(threadPath(id), jsonBody(patch, 'PATCH')));

export async function stopThread(id: string) { try { await call(threadPath(id, '/stop'), jsonBody({})); } catch (error) { report(error); } }

export async function stageAttachment(threadId: string, blobKey: string, name: string): Promise<AttachmentRef> {
  return (await call<{ attachment: AttachmentRef }>(threadPath(threadId, '/attachments'), jsonBody({ blobKey, name }))).attachment;
}

export type SubmitResult = { action: 'started' | 'steered' | 'queued'; turn?: TurnRecord; queued?: QueuedMessageRecord };

export async function sendMessage(
  threadId: string, text: string, attachments: AttachmentRef[], mode: 'auto' | 'queue' = 'auto',
  target?: { harness?: HarnessId; model?: string; effort?: string },
): Promise<SubmitResult> {
  const thread = store.data.threads.find(e => e.id === threadId);
  const targetPatch = {
    ...(target?.harness ? { harness: target.harness } : {}),
    ...(target?.model !== undefined ? { model: target.model } : {}),
    ...(target?.effort !== undefined ? { effort: target.effort } : {}),
  };
  if (thread && thread.status !== 'running') patchThread(threadId, { status: 'running', lastPromptAt: Date.now(), ...targetPatch });
  try {
    return await call<SubmitResult>(threadPath(threadId, '/turns'), jsonBody({ text, attachments, mode, ...targetPatch }));
  } catch (error) {
    if (thread) patchThread(threadId, { status: thread.status, harness: thread.harness, model: thread.model, effort: thread.effort });
    throw error;
  }
}

export async function createThreadFromDraft(draft: ThreadDraft, select = true): Promise<ThreadRecord> {
  const { thread } = await call<{ thread: ThreadRecord }>('/threads', jsonBody({
    projectId: draft.projectId, harness: draft.harness, model: draft.model, effort: draft.effort,
    ...(draft.worktree && draft.projectId ? { createWorktree: true } : {}),
  }));
  registerNewThread(thread, select);
  return thread;
}

export async function forkThread(id: string, throughTurnSeq?: number) {
  const { thread } = await call<{ thread: ThreadRecord }>(threadPath(id, '/fork'), jsonBody(throughTurnSeq !== undefined ? { throughTurnSeq } : {}));
  upsertLocalThread(thread);
  selectThread(thread.id);
  return thread;
}

export const respondToRequest = (request: PendingRequestRecord, response: Record<string, unknown>) =>
  call(threadPath(request.threadId, `/requests/${encodeURIComponent(request.id)}/respond`), jsonBody(response));

function patchQueue(threadId: string, change: (queue: QueuedMessageRecord[]) => QueuedMessageRecord[]) {
  const detail = store.data.details[threadId];
  if (detail) setData({ ...store.data, details: { ...store.data.details, [threadId]: { ...detail, queue: change(detail.queue) } } });
}

export const editQueued = (threadId: string, messageId: string, text: string) =>
  optimistic(() => patchQueue(threadId, q => editQueuedLocally(q, messageId, text)), () => call(threadPath(threadId, `/queue/${encodeURIComponent(messageId)}`), jsonBody({ text }, 'PATCH')));
export const deleteQueued = (threadId: string, messageId: string) =>
  optimistic(() => patchQueue(threadId, q => q.filter(i => i.id !== messageId)), () => call(threadPath(threadId, `/queue/${encodeURIComponent(messageId)}`), { method: 'DELETE' }));
export const reorderQueued = (threadId: string, orderedIds: string[]) =>
  optimistic(() => patchQueue(threadId, q => reorderQueueLocally(q, orderedIds)), () => call(threadPath(threadId, '/queue/reorder'), jsonBody({ orderedIds })));

async function mutateProject(path: string, init: RequestInit): Promise<ProjectRecord> {
  const { project } = await call<{ project: ProjectRecord }>(path, init);
  dispatch({ type: 'project.upsert', data: project, at: Date.now() });
  return project;
}

export const addProject = (path: string) => mutateProject('/projects', jsonBody({ path }));
export const cloneProject = (url: string, parentPath: string, name?: string) => mutateProject('/projects/clone', jsonBody({ url, parentPath, ...(name ? { name } : {}) }));
export const updateProject = (id: string, patch: { name?: string; settings?: ProjectSettingsOverrides }) => mutateProject(`/projects/${encodeURIComponent(id)}`, jsonBody(patch, 'PATCH'));

export async function removeProject(id: string) {
  try {
    await call(`/projects/${encodeURIComponent(id)}`, { method: 'DELETE' });
    dispatch({ type: 'project.delete', data: { id }, at: Date.now() });
    if (store.draft?.projectId === id) set({ draft: null });
  } catch (error) { report(error); }
}

export async function refreshHarnesses(refresh = true): Promise<HarnessDetection[]> {
  const { harnesses } = await call<{ harnesses: HarnessDetection[] }>(`/harnesses${refresh ? '?refresh=1' : ''}`);
  setData({ ...store.data, harnesses, harnessesStale: false });
  return harnesses;
}
