// Module state shared by the composer bar, the widgets and the always-mounted overlay host.
// The view lives here, not in component state: the composer remounts whenever a chat opens.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useModuleRoute } from '@geode/ui';

export type View = 'chat' | 'code';
export type Indicators = { branch: boolean; changes: boolean; delegations: boolean; usage: boolean };
export type CodeState = { loaded: boolean; view: View; shardId?: string; label: string; indicators: Indicators; error?: string };
export type Panel = 'changes' | null;

let state: CodeState = { loaded: false, view: 'chat', label: 'Code', indicators: { branch: true, changes: true, delegations: true, usage: true } };
let panel: { open: Panel; chatId?: string } = { open: null };
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function setCodeState(patch: Partial<CodeState>) { state = { ...state, ...patch }; notify(); }
export function useCodeState(): CodeState { return useSyncExternalStore(subscribe, () => state, () => state); }
export function openPanel(open: Panel, chatId?: string) { panel = { open, ...(chatId ? { chatId } : {}) }; notify(); }
export function usePanel() { return useSyncExternalStore(subscribe, () => panel, () => panel); }

export class RouteError extends Error { constructor(message: string, readonly code?: string, readonly status = 0) { super(message); } }

/** JSON from one of this Shard's routes; failures throw RouteError with the route's message. */
export async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as (T & { error?: string; code?: string }) | null;
  if (!response.ok) throw new RouteError(body?.error ?? `Code Mode could not complete that (${response.status}).`, body?.code, response.status);
  return body as T;
}

export const post = (body: unknown, method = 'POST'): RequestInit => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** One route call bound to this module: `call(path, init?)`. */
export function useRouteCall() {
  const route = useModuleRoute('/');
  return useCallback(<T,>(path: string, init?: RequestInit) => route(init, path).then(readJson<T>), [route]);
}

/** Switch the view now, persist it, and roll back if saving fails. */
export async function chooseView(call: ReturnType<typeof useRouteCall>, view: View) {
  const previous = state.view;
  if (previous === view) return;
  setCodeState({ view, error: undefined });
  try { await call('/view', post({ view }, 'PUT')); }
  catch (error) { setCodeState({ view: previous, error: error instanceof Error ? error.message : 'The view could not be saved.' }); }
}

/**
 * Data from a route, shared by every component asking for the same key, refreshed on an
 * interval while the window is visible and whenever `refreshKey` changes.
 */
type Entry = { value?: unknown; error?: string; loading: boolean; at: number; invalidated?: boolean; inflight?: Promise<void> };
const cache = new Map<string, Entry>();
const reloaders = new Map<string, Set<() => void>>();
const reload = (key: string) => { reloaders.get(key)?.values().next().value?.(); };
const dataListeners = new Set<() => void>();
const dataSubscribe = (listener: () => void) => { dataListeners.add(listener); return () => { dataListeners.delete(listener); }; };
const dataNotify = () => { for (const listener of dataListeners) listener(); };
const EMPTY: Entry = { loading: false, at: 0 };

export function useShared<T>(key: string | null, intervalMs = 0, refreshKey: unknown = 0): { value?: T; error?: string; loading: boolean; refresh(): Promise<void> } {
  const call = useRouteCall();
  const entry = useSyncExternalStore(dataSubscribe, () => (key && cache.get(key)) || EMPTY, () => EMPTY);
  const load = useCallback(async (force = false) => {
    if (!key) return;
    const current = cache.get(key);
    if (current?.inflight) return current.inflight;
    if (!force && current && Date.now() - current.at < 400) return;
    const next: Entry = { ...(current ?? { at: 0 }), loading: true, invalidated: false };
    const settled = (patch: Partial<Entry>) => {
      const invalidated = cache.get(key)?.invalidated;
      cache.set(key, { ...patch, invalidated, loading: false, at: invalidated ? 0 : Date.now() });
    };
    next.inflight = call<T>(key).then(value => settled({ value }), error => {
      settled({ value: cache.get(key)?.value, error: error instanceof Error ? error.message : String(error) });
    }).finally(() => {
      dataNotify();
      // A signal received during the request must not be erased by its older response.
      if (cache.get(key)?.invalidated) reload(key);
    });
    cache.set(key, next);
    dataNotify();
    return next.inflight;
  }, [call, key]);
  useEffect(() => {
    if (!key) return;
    const listeners = reloaders.get(key) ?? new Set<() => void>();
    const refresh = () => { void load(true); };
    listeners.add(refresh); reloaders.set(key, listeners);
    return () => { listeners.delete(refresh); if (!listeners.size) reloaders.delete(key); };
  }, [key, load]);
  const requested = useRef({ key, refreshKey });
  useEffect(() => {
    const changed = requested.current.key === key && !Object.is(requested.current.refreshKey, refreshKey);
    requested.current = { key, refreshKey };
    void load(changed);
  }, [key, load, refreshKey]);
  useEffect(() => {
    if (!key || !intervalMs) return;
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, intervalMs);
    return () => clearInterval(timer);
  }, [key, intervalMs, load]);
  return { value: entry.value as T | undefined, error: entry.error, loading: entry.loading, refresh: useCallback(() => load(true), [load]) };
}

/** Refresh every shared key starting with `prefix` (after an action or a server signal). */
export function invalidate(prefix: string) {
  for (const [key, entry] of cache) if (key.startsWith(prefix)) {
    cache.set(key, { ...entry, at: 0, invalidated: true });
    reload(key);
  }
  dataNotify();
}

/** Changes at most every `ms` milliseconds while `value` keeps changing. */
export function useThrottled<T>(value: T, ms: number): T {
  const [current, setCurrent] = useState(value);
  const last = useRef(0);
  useEffect(() => {
    const wait = Math.max(0, ms - (Date.now() - last.current));
    const timer = setTimeout(() => { last.current = Date.now(); setCurrent(value); }, wait);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return current;
}
