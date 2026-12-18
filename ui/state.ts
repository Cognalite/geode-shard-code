import {
  EFFORTS, HARNESS_IDS, SUPPORTED_PERMISSION_MODES,
  type BootstrapPayload, type CodeModel, type CodeSettings, type DelegationRecord, type GeodeDelegationRecord,
  type HarnessDetection, type HarnessId, type HarnessSettings, type PendingRequestRecord, type PermissionMode,
  type ProjectRecord, type QueuedMessageRecord, type SseEnvelope, type StatusBadgeState, type ThreadDetailPayload,
  type ThreadRecord, type TimelineEventRecord, type TurnRecord,
} from '../shared/types';

export type ThreadDetail = Omit<ThreadDetailPayload, 'thread'>;

export interface CodeClientState {
  ready: boolean;
  projects: ProjectRecord[];
  threads: ThreadRecord[];
  settings: CodeSettings | null;
  settingsRevision: string;
  harnesses: HarnessDetection[];
  statusBadge: StatusBadgeState;
  details: Record<string, ThreadDetail>;
  harnessesStale: boolean;
}

export const EMPTY_BADGE: StatusBadgeState = { running: 0, needsYou: 0, unread: 0 };

export const initialState = (): CodeClientState => ({
  ready: false, projects: [], threads: [], settings: null, settingsRevision: '',
  harnesses: [], statusBadge: EMPTY_BADGE, details: {}, harnessesStale: false,
});

export function applyBootstrap(state: CodeClientState, boot: BootstrapPayload): CodeClientState {
  const rootIds = new Set(boot.threads.map(t => t.id));
  const preservedChildren = state.threads.filter(t => t.parentThreadId && !rootIds.has(t.id));
  return {
    ...state, ready: true, projects: boot.projects,
    threads: preservedChildren.length ? [...boot.threads, ...preservedChildren] : boot.threads,
    settings: boot.settings, settingsRevision: boot.settingsRevision,
    harnesses: boot.harnesses, statusBadge: boot.statusBadge, harnessesStale: false,
  };
}

export function applyDetail(state: CodeClientState, payload: ThreadDetailPayload): CodeClientState {
  const { thread, ...detail } = payload;
  return { ...upsertThread(state, thread), details: { ...state.details, [thread.id]: detail } };
}

function upsertBy<T extends { id: string }>(list: readonly T[], item: T, compare?: (a: T, b: T) => number): T[] {
  const index = list.findIndex(e => e.id === item.id);
  const next = index < 0 ? [...list, item] : list.map((e, at) => (at === index ? item : e));
  return compare ? next.sort(compare) : next;
}

/** O(1) amortized append/tail-update fast path for sequence-ordered turns & streaming events (avoids O(N log N) sort per token). */
function upsertBySeq<T extends { id: string; seq: number }>(list: readonly T[], item: T): T[] {
  const len = list.length;
  if (len === 0) return [item];
  const last = list[len - 1]!;
  if (item.seq > last.seq && item.id !== last.id) {
    const next = list.slice();
    next.push(item);
    return next;
  }
  if (last.id === item.id && (len === 1 || item.seq >= list[len - 2]!.seq)) {
    const next = list.slice();
    next[len - 1] = item;
    return next;
  }
  const existingIdx = list.findIndex(e => e.id === item.id);
  if (existingIdx >= 0) {
    const next = list.slice();
    next[existingIdx] = item;
    if ((existingIdx > 0 && next[existingIdx - 1]!.seq > item.seq) || (existingIdx + 1 < len && next[existingIdx + 1]!.seq < item.seq)) {
      next.sort(bySeq);
    }
    return next;
  }
  // Binary search insertion point for out-of-order sequence item.
  let lo = 0, hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid]!.seq <= item.seq) lo = mid + 1; else hi = mid;
  }
  const next = list.slice();
  next.splice(lo, 0, item);
  return next;
}

const threadOrder = (a: ThreadRecord, b: ThreadRecord) =>
  (b.lastPromptAt ?? b.createdAt) - (a.lastPromptAt ?? a.createdAt) || b.updatedAt - a.updatedAt;

function upsertThread(state: CodeClientState, thread: ThreadRecord): CodeClientState {
  const existing = state.threads.find(e => e.id === thread.id);
  if (existing && existing.updatedAt > thread.updatedAt) return state;
  return { ...state, threads: upsertBy(state.threads, thread, threadOrder) };
}

function patchDetail(state: CodeClientState, threadId: string | undefined, change: (detail: ThreadDetail) => ThreadDetail): CodeClientState {
  if (!threadId) return state;
  const detail = state.details[threadId];
  if (!detail) return state;
  return { ...state, details: { ...state.details, [threadId]: change(detail) } };
}

const bySeq = (a: { seq: number }, b: { seq: number }) => a.seq - b.seq;
const requestKey = (r: PendingRequestRecord) => `${r.id}:${r.childThreadId ?? ''}`;

export function applyEnvelope(state: CodeClientState, envelope: SseEnvelope): { state: CodeClientState; needs?: { detail?: string; harnesses?: boolean } } {
  const { type, data, threadId } = envelope;
  switch (type) {
    case 'hello': {
      const badge = (data as { statusBadge?: StatusBadgeState } | null)?.statusBadge;
      return { state: badge ? { ...state, statusBadge: badge } : state };
    }
    case 'project.upsert':
      return { state: { ...state, projects: upsertBy(state.projects, data as ProjectRecord, (a, b) => a.name.localeCompare(b.name)) } };
    case 'project.delete': {
      const id = (data as { id: string }).id;
      return { state: { ...state, projects: state.projects.filter(p => p.id !== id), threads: state.threads.map(t => (t.projectId === id ? { ...t, projectId: null } : t)) } };
    }
    case 'thread.upsert':
      return { state: upsertThread(state, data as ThreadRecord) };
    case 'thread.delete': {
      const id = (data as { id: string }).id;
      const details = { ...state.details };
      delete details[id];
      return { state: { ...state, threads: state.threads.filter(t => t.id !== id), details } };
    }
    case 'turn.upsert': {
      const turn = data as TurnRecord;
      return { state: patchDetail(state, threadId ?? turn.threadId, d => ({ ...d, turns: upsertBySeq(d.turns, turn) })) };
    }
    case 'event.append': {
      const event = data as TimelineEventRecord;
      return { state: patchDetail(state, threadId ?? event.threadId, d => ({ ...d, events: upsertBySeq(d.events, event) })) };
    }
    case 'events.compacted': {
      const target = threadId ?? (data as { threadId?: string }).threadId;
      return { state, needs: target && state.details[target] ? { detail: target } : undefined };
    }
    case 'request.upsert': {
      const req = data as PendingRequestRecord;
      return {
        state: patchDetail(state, threadId ?? req.threadId, d => {
          const key = requestKey(req);
          const next = d.pendingRequests.filter(e => requestKey(e) !== key);
          next.push(req);
          next.sort((a, b) => a.createdAt - b.createdAt);
          return { ...d, pendingRequests: next };
        }),
      };
    }
    case 'queue.updated':
      return { state: patchDetail(state, threadId, d => ({ ...d, queue: [...(data as QueuedMessageRecord[])].sort(bySeq) })) };
    case 'delegation.upsert': {
      const delegation = data as DelegationRecord;
      return { state: patchDetail(state, threadId ?? delegation.parentThreadId, d => ({ ...d, delegations: upsertBy(d.delegations, delegation) })) };
    }
    case 'geode_delegation.upsert': {
      const delegation = data as GeodeDelegationRecord;
      return { state: patchDetail(state, threadId ?? delegation.parentThreadId, d => ({ ...d, geodeDelegations: upsertBy(d.geodeDelegations ?? [], delegation) })) };
    }
    case 'harnesses.updated':
      if (Array.isArray(data)) return { state: { ...state, harnesses: data as HarnessDetection[], harnessesStale: false } };
      return { state: { ...state, harnessesStale: true }, needs: { harnesses: true } };
    case 'settings.updated': {
      const { settings, revision } = data as { settings: CodeSettings; revision: string };
      return { state: { ...state, settings, settingsRevision: revision } };
    }
    case 'status.updated':
      return { state: { ...state, statusBadge: data as StatusBadgeState } };
    default:
      return { state };
  }
}

export function computeStatusBadge(threads: readonly ThreadRecord[]): StatusBadgeState {
  let running = 0, needsYou = 0, unread = 0;
  for (const t of threads) {
    if (t.status === 'running') running++;
    if (t.parentThreadId) continue;
    if (t.needsYou) needsYou++;
    if (t.unread && t.settledAt === null) unread++;
  }
  return { running, needsYou, unread };
}

export function badgeLabel(badge: StatusBadgeState): string | null {
  const parts = [
    badge.needsYou && `${badge.needsYou} ${badge.needsYou === 1 ? 'thread needs' : 'threads need'} you`,
    badge.running && `${badge.running} running`,
    badge.unread && `${badge.unread} unread`,
  ].filter(Boolean);
  return parts.length ? `Code: ${parts.join(', ')}` : null;
}

export function moveQueued(queue: readonly QueuedMessageRecord[], id: string, delta: number): string[] {
  const ids = [...queue].sort(bySeq).map(item => item.id);
  const from = ids.indexOf(id);
  if (from < 0) return ids;
  const to = Math.max(0, Math.min(ids.length - 1, from + delta));
  ids.splice(to, 0, ...ids.splice(from, 1));
  return ids;
}

export function reorderQueueLocally(queue: readonly QueuedMessageRecord[], orderedIds: readonly string[]): QueuedMessageRecord[] {
  const byId = new Map(queue.map(item => [item.id, item]));
  const seen = new Set(orderedIds);
  const ordered = orderedIds.map(id => byId.get(id)).filter((item): item is QueuedMessageRecord => !!item);
  return [...ordered, ...queue.filter(item => !seen.has(item.id))].map((item, i) => ({ ...item, seq: i + 1 }));
}

export const editQueuedLocally = (queue: readonly QueuedMessageRecord[], id: string, text: string): QueuedMessageRecord[] =>
  queue.map(item => (item.id === id ? { ...item, text } : item));

export function settingsLoadOutcome(input: { dirty: boolean; force?: boolean; editingRevision: string; incomingRevision: string }): 'replace' | 'stale' | 'unchanged' {
  if (input.force || !input.dirty) return 'replace';
  return input.incomingRevision !== input.editingRevision ? 'stale' : 'unchanged';
}

export type SettingsSaveFailure = { conflict: boolean; fields: Record<string, string>; message: string };

export function settingsSaveFailure(status: number, body: { error?: string; code?: string; errors?: Record<string, string> } | null): SettingsSaveFailure {
  if (status === 409 || body?.code === 'shard_settings_changed') {
    return { conflict: true, fields: {}, message: 'Code settings: not saved, they changed elsewhere. Reload them, then save again.' };
  }
  return { conflict: false, fields: body?.errors ?? {}, message: `Code settings: ${body?.error ?? 'not saved. Try again.'}` };
}

export function threadDefaults(settings: CodeSettings, harnesses: readonly HarnessDetection[], project?: ProjectRecord | null, harness?: HarnessId) {
  const override = project?.settings ?? {};
  const preferred = harness
    ?? (override.defaultHarness && override.defaultHarness !== 'auto' ? override.defaultHarness : undefined)
    ?? (settings.defaultHarness !== 'auto' ? settings.defaultHarness : undefined)
    ?? HARNESS_IDS.find(id => settings.harnesses[id].enabled && harnesses.find(e => e.id === id)?.usable)
    ?? HARNESS_IDS.find(id => settings.harnesses[id].enabled)
    ?? 'claude';
  const base = settings.harnesses[preferred];
  const sameCli = !harness || !override.defaultHarness || override.defaultHarness === 'auto' || override.defaultHarness === harness;
  return {
    harness: preferred,
    model: (sameCli ? override.model : undefined) ?? base.model,
    effort: (sameCli ? override.effort : undefined) ?? base.effort,
    permissionMode: supportedPermission(preferred, base.permissionMode),
  };
}

export function supportedPermission(harness: HarnessId, mode: PermissionMode): PermissionMode {
  const supported = SUPPORTED_PERMISSION_MODES[harness];
  return supported.includes(mode) ? mode : supported[0]!;
}

export interface PickerModel extends CodeModel { custom?: boolean; hidden?: boolean; unlisted?: boolean }

export function reportedModels(detection: HarnessDetection | undefined): CodeModel[] {
  if (!detection) return [];
  if (detection.modelCatalog?.length) return detection.modelCatalog;
  return detection.models.map(id => ({ id, name: id, efforts: detection.efforts.length ? [...detection.efforts] : [] }));
}

export function allHarnessModels(detection: HarnessDetection | undefined, harnessSettings: Pick<HarnessSettings, 'customModels'> | undefined): PickerModel[] {
  const reported = reportedModels(detection);
  const custom = harnessSettings?.customModels;
  if (!custom?.length) return reported.map(m => ({ ...m }));
  const seen = new Set(reported.map(m => m.id));
  const out: PickerModel[] = reported.map(m => ({ ...m }));
  for (const id of custom) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: id, efforts: [], custom: true });
  }
  return out;
}

export function pickerModels(detection: HarnessDetection | undefined, harnessSettings: Pick<HarnessSettings, 'disabledModels' | 'customModels'> | undefined, keepId?: string): PickerModel[] {
  const disabled = new Set(harnessSettings?.disabledModels ?? []);
  const all = allHarnessModels(detection, harnessSettings);
  const visible = all.filter(m => !disabled.has(m.id));
  if (keepId && !visible.some(m => m.id === keepId)) {
    const known = all.find(m => m.id === keepId);
    visible.push(known ? { ...known, hidden: true } : { id: keepId, name: keepId, efforts: [], unlisted: true });
  }
  return visible;
}

export function modelFor(detection: HarnessDetection | undefined, harnessSettings: Pick<HarnessSettings, 'customModels'> | undefined, id: string): PickerModel | undefined {
  const reported = reportedModels(detection);
  if (!id) return reported.find(m => m.isDefault);
  const hit = reported.find(m => m.id === id);
  if (hit) return hit;
  if (harnessSettings?.customModels?.includes(id)) return { id, name: id, efforts: [], custom: true };
  return { id, name: id, efforts: [], unlisted: true };
}

export function effortsFor(harness: HarnessId, detection: HarnessDetection | undefined, model: PickerModel | undefined): { efforts: string[]; unknown: boolean } {
  const fallback = detection?.efforts.length ? [...detection.efforts] : [...EFFORTS[harness]];
  if (!detection) return { efforts: fallback, unknown: true };
  if (!model || model.custom || model.unlisted) {
    const union = [...new Set(reportedModels(detection).flatMap(m => m.efforts))];
    return { efforts: union.length ? union : fallback, unknown: true };
  }
  return { efforts: [...model.efforts], unknown: false };
}

export const reconcileEffort = (effort: string, efforts: readonly string[], unknown = false): string =>
  !effort || unknown || efforts.includes(effort) ? effort : '';

export const modelLabel = (detection: HarnessDetection | undefined, id: string): string =>
  !id ? '' : reportedModels(detection).find(m => m.id === id)?.name ?? id;

export const SIDEBAR_STORAGE_PREFIX = 'geode-code:sidebar:';
export const WORKSPACE_STORAGE_PREFIX = 'geode-code:workspace:';

const resolveStorage = <T>(storage: T | null | undefined): T | null =>
  (storage === undefined ? (typeof localStorage !== 'undefined' ? (localStorage as unknown as T) : null) : storage);

function readBoolPref(fullKey: string, fallback: boolean, storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const raw = resolveStorage(storage)?.getItem(fullKey);
    if (raw === '1') return true;
    if (raw === '0') return false;
  } catch {}
  return fallback;
}

function writePref(fullKey: string, value: string, storage?: Pick<Storage, 'setItem'> | null): void {
  try { resolveStorage(storage)?.setItem(fullKey, value); } catch {}
}

export const readWorkspacePref = (key: 'open', fallback: boolean, storage?: Pick<Storage, 'getItem'> | null) => readBoolPref(`${WORKSPACE_STORAGE_PREFIX}${key}`, fallback, storage);
export const writeWorkspacePref = (key: 'open', value: boolean, storage?: Pick<Storage, 'setItem'> | null) => writePref(`${WORKSPACE_STORAGE_PREFIX}${key}`, value ? '1' : '0', storage);
export const readSidebarCollapse = (key: string, fallback: boolean, storage?: Pick<Storage, 'getItem'> | null) => readBoolPref(`${SIDEBAR_STORAGE_PREFIX}${key}`, fallback, storage);
export const writeSidebarCollapse = (key: string, open: boolean, storage?: Pick<Storage, 'setItem'> | null) => writePref(`${SIDEBAR_STORAGE_PREFIX}${key}`, open ? '1' : '0', storage);

export function readWorkspaceWidth(fallback: number, min: number, max: number, storage?: Pick<Storage, 'getItem'> | null): number {
  try {
    const raw = resolveStorage(storage)?.getItem(`${WORKSPACE_STORAGE_PREFIX}width`);
    const num = raw ? Number(raw) : NaN;
    if (Number.isFinite(num) && num >= min && num <= max) return Math.round(num);
  } catch {}
  return fallback;
}

export const writeWorkspaceWidth = (width: number, storage?: Pick<Storage, 'setItem'> | null) =>
  writePref(`${WORKSPACE_STORAGE_PREFIX}width`, String(Math.round(width)), storage);

export function summarizeProjectThreads(threads: readonly ThreadRecord[]): { needsYou: boolean; running: boolean; unread: boolean } {
  let needsYou = false, running = false, unread = false;
  for (const t of threads) {
    if (t.needsYou) needsYou = true;
    if (t.status === 'running') running = true;
    if (t.unread && !t.settledAt) unread = true;
  }
  return { needsYou, running, unread };
}
