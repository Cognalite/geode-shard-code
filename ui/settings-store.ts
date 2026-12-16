import { HARNESS_IDS, type CodeSettings, type HarnessDetection, type HarnessId, type HarnessSettings } from '../shared/types';
import { settingsLoadOutcome, settingsSaveFailure } from './state';

export type SettingsSlice = 'general' | 'clis' | 'git';
export type SettingsErrors = Record<string, string>;
export type SettingsRoute = (init?: RequestInit, requestPath?: string) => Promise<Response>;

export interface CodeSettingsStoreState {
  saved: CodeSettings | null;
  draft: CodeSettings | null;
  revision: string;
  errors: SettingsErrors;
  error: string;
  stale: boolean;
  detections: HarnessDetection[];
  checking: boolean;
}

/** Fast object-key-order-insensitive canonical JSON signature (avoids JSON.stringify replacer + Object.fromEntries allocations). */
export function canonicalSettingsSignature(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    let out = '[';
    for (let i = 0; i < value.length; i++) {
      if (i) out += ',';
      out += value[i] === undefined ? 'null' : canonicalSettingsSignature(value[i]);
    }
    return `${out}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  let out = '{', first = true;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!, v = obj[k];
    if (v === undefined) continue;
    if (!first) out += ',';
    first = false;
    out += `${JSON.stringify(k)}:${canonicalSettingsSignature(v)}`;
  }
  return `${out}}`;
}

/** Fast targeted clone for CodeSettings (~10x faster than structuredClone on every keystroke). */
function cloneHarness(h: HarnessSettings): HarnessSettings {
  return {
    ...h,
    env: { ...h.env },
    args: h.args.slice(),
    ...(h.disabledModels ? { disabledModels: h.disabledModels.slice() } : {}),
    ...(h.customModels ? { customModels: h.customModels.slice() } : {}),
  };
}

function cloneSettings(s: CodeSettings): CodeSettings {
  return {
    defaultHarness: s.defaultHarness,
    forwardConnectorsMcp: s.forwardConnectorsMcp,
    harnesses: { claude: cloneHarness(s.harnesses.claude), codex: cloneHarness(s.harnesses.codex), agy: cloneHarness(s.harnesses.agy) },
    worktrees: { ...s.worktrees },
  };
}

const arraysEqual = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean => {
  const al = a?.length ?? 0, bl = b?.length ?? 0;
  if (al !== bl) return false;
  for (let i = 0; i < al; i++) if (a![i] !== b![i]) return false;
  return true;
};

const envEqual = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const ak = Object.keys(a), bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i++) { const k = ak[i]!; if (a[k] !== b[k] || !(k in b)) return false; }
  return true;
};

const harnessEqual = (a: HarnessSettings, b: HarnessSettings): boolean =>
  a === b || (
    a.enabled === b.enabled && a.binaryPath === b.binaryPath && a.model === b.model && a.effort === b.effort && a.permissionMode === b.permissionMode
    && arraysEqual(a.args, b.args) && arraysEqual(a.disabledModels, b.disabledModels) && arraysEqual(a.customModels, b.customModels) && envEqual(a.env, b.env)
  );

export function sliceOfField(key: string): SettingsSlice {
  if (key === 'harnesses' || key.startsWith('harnesses.')) return 'clis';
  if (key === 'worktrees' || key.startsWith('worktrees.')) return 'git';
  return 'general';
}

export function sliceErrors(errors: SettingsErrors, slice: SettingsSlice): SettingsErrors {
  const out: SettingsErrors = {};
  for (const [key, value] of Object.entries(errors)) if (sliceOfField(key) === slice) out[key] = value;
  return out;
}

export function firstErrorHarness(errors: SettingsErrors): HarnessId | undefined {
  return HARNESS_IDS.find(id => Object.keys(errors).some(key => key === `harnesses.${id}` || key.startsWith(`harnesses.${id}.`)));
}

export function slicePayload(settings: CodeSettings, slice: SettingsSlice): unknown {
  if (slice === 'general') return { defaultHarness: settings.defaultHarness, forwardConnectorsMcp: settings.forwardConnectorsMcp };
  return slice === 'clis' ? settings.harnesses : settings.worktrees;
}

export function isSliceDirty(saved: CodeSettings | null, draft: CodeSettings | null, slice: SettingsSlice, signature?: (value: unknown) => string): boolean {
  if (!saved || !draft || saved === draft) return false;
  if (!signature || signature === canonicalSettingsSignature) {
    if (slice === 'general') return saved.defaultHarness !== draft.defaultHarness || saved.forwardConnectorsMcp !== draft.forwardConnectorsMcp;
    if (slice === 'git') return saved.worktrees.location !== draft.worktrees.location || saved.worktrees.branchPrefix !== draft.worktrees.branchPrefix || saved.worktrees.autoCleanup !== draft.worktrees.autoCleanup;
    return HARNESS_IDS.some(id => !harnessEqual(saved.harnesses[id], draft.harnesses[id]));
  }
  return signature(slicePayload(saved, slice)) !== signature(slicePayload(draft, slice));
}

export function isAnyDirty(saved: CodeSettings | null, draft: CodeSettings | null, signature?: (value: unknown) => string): boolean {
  if (!saved || !draft || saved === draft) return false;
  if (!signature || signature === canonicalSettingsSignature) {
    return isSliceDirty(saved, draft, 'general') || isSliceDirty(saved, draft, 'git') || isSliceDirty(saved, draft, 'clis');
  }
  return signature(saved) !== signature(draft);
}

export interface CodeSettingsStore {
  getState(): CodeSettingsStoreState;
  subscribe(listener: () => void): () => void;
  load(route: SettingsRoute, force?: boolean): Promise<void>;
  loadDetections(route: SettingsRoute, refresh?: boolean): Promise<void>;
  recheck(route: SettingsRoute): Promise<void>;
  update(change: (draft: CodeSettings) => void): void;
  save(route: SettingsRoute): Promise<void>;
  discard(slice?: SettingsSlice): void;
  reset(): void;
}

async function readSettingsJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as (T & { error?: string }) | null;
  if (!response.ok) throw new Error(body?.error ?? `Code Mode could not complete that (${response.status}).`);
  return body as T;
}

const initialStoreState = (): CodeSettingsStoreState => ({
  saved: null, draft: null, revision: '', errors: {}, error: '', stale: false, detections: [], checking: false,
});

export function createCodeSettingsStore(signature?: (value: unknown) => string): CodeSettingsStore {
  let state: CodeSettingsStoreState = initialStoreState();
  const listeners = new Set<() => void>();
  let inFlightLoad: Promise<void> | null = null;
  let inFlightDetections: Promise<void> | null = null;
  let inFlightSave: Promise<void> | null = null;

  const emit = (patch: Partial<CodeSettingsStoreState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };

  const load = async (route: SettingsRoute, force = false): Promise<void> => {
    if (!force && inFlightLoad) return inFlightLoad;
    const task = (async () => {
      try {
        const response = await route();
        const incoming = await readSettingsJson<CodeSettings>(response);
        const incomingRevision = response.headers.get('x-code-settings-revision') ?? '';
        const dirty = isAnyDirty(state.saved, state.draft, signature);
        const outcome = settingsLoadOutcome({ dirty, force, editingRevision: state.revision, incomingRevision });
        if (outcome === 'replace') emit({ saved: incoming, draft: cloneSettings(incoming), revision: incomingRevision, errors: {}, error: '', stale: false });
        else if (outcome === 'stale') emit({ stale: true });
      } catch (reason) {
        if (!state.draft) emit({ error: reason instanceof Error ? reason.message : String(reason) });
      }
    })();
    inFlightLoad = task;
    try { await task; } finally { if (inFlightLoad === task) inFlightLoad = null; }
  };

  const loadDetections = async (route: SettingsRoute, refresh = false): Promise<void> => {
    if (!refresh && inFlightDetections) return inFlightDetections;
    const task = (async () => {
      const { harnesses } = await readSettingsJson<{ harnesses: HarnessDetection[] }>(await route(undefined, `/harnesses${refresh ? '?refresh=1' : ''}`));
      emit({ detections: harnesses });
    })();
    inFlightDetections = task;
    try { await task; } finally { if (inFlightDetections === task) inFlightDetections = null; }
  };

  const recheck = async (route: SettingsRoute): Promise<void> => {
    emit({ checking: true });
    try { await loadDetections(route, true); }
    catch (reason) { emit({ error: reason instanceof Error ? reason.message : String(reason) }); }
    finally { emit({ checking: false }); }
  };

  const update = (change: (draft: CodeSettings) => void): void => {
    if (!state.draft) return;
    const next = cloneSettings(state.draft);
    change(next);
    emit({ draft: next });
  };

  const save = async (route: SettingsRoute): Promise<void> => {
    if (inFlightSave || !state.draft || !isAnyDirty(state.saved, state.draft, signature)) return inFlightSave ?? undefined;
    const payload = cloneSettings(state.draft), currentRevision = state.revision;
    const task = (async () => {
      const response = await route({
        method: 'PUT',
        headers: { 'content-type': 'application/json', ...(currentRevision ? { 'x-code-settings-revision': currentRevision } : {}) },
        body: JSON.stringify(payload),
      });
      const body = await response.json().catch(() => null) as (CodeSettings & { error?: string; code?: string; errors?: SettingsErrors }) | null;
      if (!response.ok) {
        const failure = settingsSaveFailure(response.status, body);
        emit({ ...(failure.conflict ? { stale: true } : {}), errors: failure.fields });
        const err = new Error(failure.message);
        if (Object.keys(failure.fields).length > 0) err.name = 'FieldsInvalid';
        throw err;
      }
      const nextSaved = body!;
      emit({ saved: nextSaved, draft: cloneSettings(nextSaved), revision: response.headers.get('x-code-settings-revision') ?? '', errors: {}, stale: false, error: '' });
      void loadDetections(route, false).catch(() => {});
    })();
    inFlightSave = task;
    try { await task; } finally { if (inFlightSave === task) inFlightSave = null; }
  };

  const discard = (slice?: SettingsSlice): void => {
    if (!state.saved || !state.draft) return;
    if (!slice) { emit({ draft: cloneSettings(state.saved), errors: {} }); return; }
    const next = cloneSettings(state.draft);
    if (slice === 'general') { next.defaultHarness = state.saved.defaultHarness; next.forwardConnectorsMcp = state.saved.forwardConnectorsMcp; }
    else if (slice === 'clis') next.harnesses = cloneSettings(state.saved).harnesses;
    else next.worktrees = { ...state.saved.worktrees };
    const nextErrors: SettingsErrors = {};
    for (const [k, v] of Object.entries(state.errors)) if (sliceOfField(k) !== slice) nextErrors[k] = v;
    emit({ draft: next, errors: nextErrors });
  };

  const reset = (): void => { inFlightLoad = inFlightDetections = inFlightSave = null; emit(initialStoreState()); };

  return {
    getState: () => state,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    load, loadDetections, recheck, update, save, discard, reset,
  };
}

export const codeSettingsStore = createCodeSettingsStore();
