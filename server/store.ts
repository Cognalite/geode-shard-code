// The Shard's own key-value state, kept behind a small interface so services test with a plain map.
import type { Json } from '@geode/shard-sdk/server';

export interface KV {
  get(key: string, signal?: AbortSignal): Promise<unknown>;
  set(key: string, value: Json, signal?: AbortSignal): Promise<void>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
  /** Every entry whose key starts with `prefix`, in key order. */
  list(prefix: string, signal?: AbortSignal): Promise<{ key: string; value: unknown }[]>;
}

/** In-memory KV for tests and checks without a context. */
export function memoryKV(): KV & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async key => structuredClone(data.get(key) ?? null),
    set: async (key, value) => { data.set(key, structuredClone(value)); },
    delete: async key => { data.delete(key); },
    list: async prefix => [...data.entries()].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => ({ key, value: structuredClone(value) })),
  };
}

type StateApi = {
  get(key: string, signal?: AbortSignal): Promise<Json | null>;
  set(key: string, value: Json, signal?: AbortSignal): Promise<void>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }, signal?: AbortSignal): Promise<{ entries: { key: string; value: Json }[]; nextCursor?: string }>;
};

/** KV over `context.state`, paging through `list`. */
export function stateKV(state: () => StateApi): KV {
  return {
    get: (key, signal) => state().get(key, signal),
    set: (key, value, signal) => state().set(key, value, signal),
    delete: (key, signal) => state().delete(key, signal),
    async list(prefix, signal) {
      const out: { key: string; value: unknown }[] = [];
      let cursor: string | undefined;
      do {
        const page = await state().list({ prefix, limit: 100, ...(cursor ? { cursor } : {}) }, signal);
        out.push(...page.entries);
        cursor = page.nextCursor;
      } while (cursor);
      return out;
    },
  };
}
