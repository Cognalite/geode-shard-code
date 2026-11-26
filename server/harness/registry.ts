// The installed adapters in delivery order, isolated so one broken CLI disables only itself.
import { agyAdapter } from './agy';
import { claudeAdapter } from './claude';
import { codexAdapter } from './codex';
import { piAdapter } from './pi';
import { HARNESS_IDS, HARNESS_NAMES, type DetectOptions, type Detection, type HarnessAdapter, type HarnessId, type RunOptions, type RunResult } from './types';

export const ADAPTERS: Record<HarnessId, HarnessAdapter> = { claude: claudeAdapter, codex: codexAdapter, agy: agyAdapter, pi: piAdapter };

/** Detect every harness concurrently; a detector that throws reports only its own harness as unusable. */
export async function detectAll(options: Partial<Record<HarnessId, DetectOptions>> = {}, adapters = ADAPTERS): Promise<Record<HarnessId, Detection>> {
  const entries = await Promise.all(HARNESS_IDS.map(async id => {
    try { return [id, await adapters[id].detect(options[id])] as const; }
    catch (error) {
      return [id, { harness: id, name: HARNESS_NAMES[id], installed: false, auth: { mode: 'unknown' }, usable: false, problem: `Detection failed: ${error instanceof Error ? error.message : String(error)}` } satisfies Detection] as const;
    }
  }));
  return Object.fromEntries(entries) as Record<HarnessId, Detection>;
}

export type Delegation = {
  harness: HarnessId;
  /** Settles once; never rejects. */
  result: Promise<RunResult>;
  /** Stop the harness process tree. */
  stop(): void;
};

/** Start (or resume, with `options.resume`) a delegation that can be stopped independently of the caller's signal. */
export function startDelegation(harness: HarnessId, options: RunOptions, adapters = ADAPTERS): Delegation {
  const controller = new AbortController();
  const forward = () => controller.abort();
  options.signal?.addEventListener('abort', forward, { once: true });
  if (options.signal?.aborted) controller.abort();
  const result = adapters[harness].run({ ...options, signal: controller.signal })
    .catch((error): RunResult => ({
      harness, status: 'failed', text: '', truncated: false, filesTouched: [], rateLimits: [], durationMs: 0, exitCode: null,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      error: { code: 'adapter_error', message: error instanceof Error ? error.message : String(error) },
    }))
    .finally(() => options.signal?.removeEventListener('abort', forward));
  return { harness, result, stop: () => controller.abort() };
}
