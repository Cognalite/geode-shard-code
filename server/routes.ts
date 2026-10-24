// Owner routes for the Code settings page: settings GET/PUT and harness status.
// Kept free of SDK imports so they are testable with a plain store.
import { codexAdapter } from './harness/codex';
import { detectAll } from './harness/registry';
import { HARNESS_IDS, type Detection, type HarnessId, type RateLimitReport } from './harness/types';
import { normalizeSettings, validateSettings, type CodeSettings } from './settings';

export type Store = {
  get(key: string, signal?: AbortSignal): Promise<unknown>;
  set(key: string, value: CodeSettings, signal?: AbortSignal): Promise<void>;
};

export const SETTINGS_KEY = 'settings';
export const SETTINGS_PATH = '/settings/code';

export const readSettings = async (store: Store, signal?: AbortSignal) => normalizeSettings(await store.get(SETTINGS_KEY, signal));

export type HarnessStatus = { detections: Record<HarnessId, Detection>; usage: Partial<Record<HarnessId, RateLimitReport[]>>; checkedAt: number };

/** Detection is a few CLI calls per harness; keep one result briefly and share concurrent requests. */
export class HarnessStatusCache {
  private current?: { at: number; value: Promise<HarnessStatus> };
  constructor(private readonly ttlMs = 30_000, private readonly detect = detectAll, private readonly codexUsage = codexAdapter.planUsage!) {}

  get(settings: CodeSettings, refresh = false): Promise<HarnessStatus> {
    if (!refresh && this.current && Date.now() - this.current.at < this.ttlMs) return this.current.value;
    const value = (async (): Promise<HarnessStatus> => {
      const options = Object.fromEntries(HARNESS_IDS.map(id => [id, settings.harnesses[id].binaryPath ? { binaryPath: settings.harnesses[id].binaryPath } : {}]));
      const detections = await this.detect(options);
      const usage: HarnessStatus['usage'] = {};
      if (detections.codex.usable) usage.codex = await this.codexUsage({ binaryPath: detections.codex.path }).catch(() => []);
      return { detections, usage, checkedAt: Date.now() };
    })();
    this.current = { at: Date.now(), value };
    value.catch(() => { if (this.current?.value === value) this.current = undefined; });
    return value;
  }

  clear() { this.current = undefined; }
}

export async function handleRoute(input: { method: string; path: string; body?: string }, store: Store, harnesses: HarnessStatusCache, signal?: AbortSignal): Promise<Response> {
  const [path, query = ''] = input.path.split('?');
  if (path === SETTINGS_PATH) {
    if (input.method === 'GET') return Response.json(await readSettings(store, signal));
    if (input.method !== 'PUT') return new Response('Method not allowed', { status: 405 });
    let body: unknown;
    try { body = JSON.parse(input.body ?? ''); } catch { return Response.json({ error: 'Enter valid settings.' }, { status: 400 }); }
    const checked = validateSettings(body);
    if (!checked.ok) return Response.json({ error: 'Some Code settings need attention.', fields: checked.errors }, { status: 400 });
    await store.set(SETTINGS_KEY, checked.value, signal);
    harnesses.clear();
    return Response.json(checked.value);
  }
  if (path === '/harnesses') {
    if (input.method !== 'GET') return new Response('Method not allowed', { status: 405 });
    return Response.json(await harnesses.get(await readSettings(store, signal), new URLSearchParams(query).get('refresh') === '1'));
  }
  return new Response('Not found', { status: 404 });
}
