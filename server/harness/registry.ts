// Registry of direct CLI adapters (Claude Code, Codex, Antigravity) with cached detection & rate limits.
import { HARNESS_IDS, type CodeSettings, type HarnessDetection, type HarnessId, type RateLimitWindow, type SlashItem } from '../../shared/types';
import { agyAdapter } from './agy';
import { claudeAdapter } from './claude';
import { codexAdapter } from './codex';
import { baseDetection } from './run';
import type { HarnessAdapter } from './types';

const DEFAULT_ADAPTERS: Record<HarnessId, HarnessAdapter> = { claude: claudeAdapter, codex: codexAdapter, agy: agyAdapter };

export class HarnessRegistry {
  private readonly adapters = new Map<HarnessId, HarnessAdapter>();
  private readonly detections = new Map<HarnessId, HarnessDetection>();
  private readonly rateLimits = new Map<HarnessId, Map<string, RateLimitWindow>>();
  private readonly commands = new Map<HarnessId, SlashItem[]>();

  constructor(adapters?: Partial<Record<HarnessId, HarnessAdapter>>) {
    for (const id of HARNESS_IDS) {
      this.adapters.set(id, adapters?.[id] ?? DEFAULT_ADAPTERS[id]);
      this.rateLimits.set(id, new Map());
    }
  }

  register(adapter: HarnessAdapter): void { this.adapters.set(adapter.id, adapter); }

  get(id: HarnessId): HarnessAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new Error(`Unknown harness: ${id}`);
    return adapter;
  }

  recordRateLimit(harness: HarnessId, report: RateLimitWindow): void {
    let map = this.rateLimits.get(harness);
    if (!map) { map = new Map(); this.rateLimits.set(harness, map); }
    map.set(report.window, report);
    const cached = this.detections.get(harness);
    if (cached) cached.rateLimits = [...map.values()];
  }

  getRateLimits(harness: HarnessId): RateLimitWindow[] {
    return [...(this.rateLimits.get(harness)?.values() ?? [])];
  }

  recordCommands(harness: HarnessId, items: readonly SlashItem[]): void {
    if (!items.length) return;
    this.commands.set(harness, [...items]);
  }

  getCommands(harness: HarnessId): SlashItem[] {
    return [...(this.commands.get(harness) ?? [])];
  }

  async detectAll(settings: CodeSettings, options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<HarnessDetection[]> {
    return Promise.all(HARNESS_IDS.map(async id => {
      if (!options.refresh && this.detections.has(id)) {
        const cached = this.detections.get(id)!;
        return { ...cached, rateLimits: this.mergeRateLimits(id, cached.rateLimits) };
      }
      const adapter = this.get(id);
      let detected: HarnessDetection;
      try {
        detected = await adapter.detect(settings.harnesses[id], options.signal);
      } catch (error) {
        detected = baseDetection(id, adapter.supportsSteer, error instanceof Error ? error.message : String(error));
      }
      for (const rl of detected.rateLimits) this.recordRateLimit(id, rl);
      detected = { ...detected, rateLimits: this.mergeRateLimits(id, detected.rateLimits) };
      this.detections.set(id, detected);
      return detected;
    }));
  }

  private mergeRateLimits(id: HarnessId, fresh: readonly RateLimitWindow[]): RateLimitWindow[] {
    const map = new Map<string, RateLimitWindow>();
    for (const item of this.rateLimits.get(id)?.values() ?? []) map.set(item.window, item);
    for (const item of fresh) map.set(item.window, item);
    return [...map.values()];
  }

  /** Choose the effective default harness given settings + detections. */
  pickDefaultHarness(settings: CodeSettings, detections: readonly HarnessDetection[]): HarnessId {
    if (settings.defaultHarness !== 'auto' && settings.harnesses[settings.defaultHarness].enabled) return settings.defaultHarness;
    return detections.find(d => d.usable && settings.harnesses[d.id].enabled)?.id
      ?? HARNESS_IDS.find(id => settings.harnesses[id].enabled)
      ?? 'claude';
  }
}
