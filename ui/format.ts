import type { KeyboardEvent } from 'react';
import { PERMISSION_LABELS, type PermissionMode, type TurnRecord, type TurnUsage } from '../shared/types';

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A positive reported cost as dollars, or null: Code Mode never shows `$0.0000`. */
export function formatCostUsd(cost: number | null | undefined): string | null {
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) return null;
  return cost < 0.01 ? '<$0.01' : `$${cost.toFixed(cost < 10 ? 2 : 0)}`;
}

export function formatTokens(count: number | null | undefined): string {
  const n = typeof count === 'number' && Number.isFinite(count) && count > 0 ? count : 0;
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '')}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

export interface UsageTotals { input: number; output: number; cached: number; cacheWrite: number; costUsd?: number; partial: boolean; turns: number }

export function sumThreadUsage(turns: readonly Pick<TurnRecord, 'usage'>[]): UsageTotals {
  const totals: UsageTotals = { input: 0, output: 0, cached: 0, cacheWrite: 0, partial: false, turns: 0 };
  for (const { usage } of turns) {
    if (!usage) continue;
    totals.turns++;
    totals.input += usage.input || 0;
    totals.output += usage.output || 0;
    totals.cached += usage.cached || 0;
    totals.cacheWrite += usage.cacheWrite || 0;
    if (usage.partial) totals.partial = true;
    if (typeof usage.costUsd === 'number' && usage.costUsd > 0) totals.costUsd = (totals.costUsd ?? 0) + usage.costUsd;
  }
  return totals;
}

export function usageSummary(usage: Pick<TurnUsage, 'input' | 'output' | 'cached' | 'costUsd' | 'partial'> | null | undefined): string | null {
  if (!usage || (!usage.input && !usage.output)) return null;
  const parts = [`${formatTokens(usage.input)} in`, `${formatTokens(usage.output)} out`];
  if (usage.cached) parts.push(`${formatTokens(usage.cached)} cached`);
  const cost = formatCostUsd(usage.costUsd);
  if (cost) parts.push(`${cost}${usage.partial ? '+' : ''}`);
  return parts.join(' · ');
}

export function formatResetIn(resetAt: number | null | undefined, now = Date.now()): string {
  if (!resetAt) return '';
  const minutes = Math.max(0, Math.round((resetAt - now) / 60_000));
  if (minutes < 60) return `resets in ${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `resets in ${hours}h` : `resets in ${Math.round(hours / 24)}d`;
}

export function formatRelativeTime(timestamp: number | null | undefined, now = Date.now()): string {
  if (!timestamp) return '';
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function formatDuration(ms: number | null, subSecondLabel = '<1s'): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1_000) return subSecondLabel;
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60), s = seconds % 60;
    return s ? `${m}m ${s}s` : `${m}m`;
  }
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

export const permissionLabel = (mode: PermissionMode | string): string => (PERMISSION_LABELS as Record<string, string>)[mode] ?? mode;

const PERMISSION_DESCRIPTIONS: Record<PermissionMode, string> = {
  supervised: 'Asks before editing files or running commands.',
  'auto-accept-edits': 'Edits files automatically; asks before commands.',
  auto: 'Runs routine edits and commands; asks on risky actions.',
  'full-access': 'Runs edits and commands without asking.',
};
export const permissionDescription = (mode: PermissionMode | string): string => (PERMISSION_DESCRIPTIONS as Record<string, string>)[mode] ?? '';

const EFFORT_LABELS: Record<string, string> = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };
export const effortLabel = (effort: string): string => (effort ? EFFORT_LABELS[effort] ?? effort : 'Default');

/** Shared ArrowDown/ArrowUp/Home/End keyboard navigation for listboxes and menus. */
export function rovingListKeyDown(event: KeyboardEvent<HTMLElement>, container: HTMLElement | null, selector: string, stop = false): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const items = [...(container?.querySelectorAll<HTMLElement>(selector) ?? [])];
  if (!items.length) return;
  event.preventDefault();
  if (stop) event.stopPropagation();
  const cur = items.indexOf(document.activeElement as HTMLElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (cur + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
  items[next]?.focus();
}

const LOCAL_GEODE_HOST_TOOLS = new Set([
  'automation_list', 'automation_get', 'automation_history', 'automation_save', 'automation_control',
  'logins_list', 'login_totp', 'login_exec', 'servers_list', 'geode_skills', 'geode_chats',
  'project_list', 'thread_list', 'thread_read', 'image_generate', 'image_edit', 'shard_search',
]);

const titleCase = (value: string) => value.split(/[-_]+/).filter(Boolean).map(p => p[0]!.toUpperCase() + p.slice(1)).join(' ') || value;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** Human-readable timeline label for MCP tool calls, decoding `geode_call_tool` and `geode_discover_tools`. */
export function formatMcpLabel(name: string, input?: Record<string, unknown>): string {
  const bare = name.replace(/^Run\s+/i, '').replace(/^mcp__[^_]+(?:-[^_]+)*__/, '').replace(/^mcp_[^_]+(?:-[^_]+)*_/, '').replace(/^geode-code[:/]/i, '');
  if (bare === 'delegate_to_geode') {
    const title = str(input?.title)?.trim() ?? str(input?.task)?.trim().slice(0, 60);
    return title ? `Geode · ${title}` : 'Geode · delegate task';
  }
  if (bare === 'geode_call_tool') {
    const target = str(input?.name);
    if (!target) return 'Connector · call tool';
    if (LOCAL_GEODE_HOST_TOOLS.has(target)) return `Geode · ${target}`;
    const m = /^mcp_([^_]+(?:_[^_]+)*)__([A-Za-z0-9_-]+)_[a-f0-9]{12}$/.exec(target);
    if (m) return `Connector · ${titleCase(m[1]!)} / ${m[2]!}`;
    return /^Google[A-Z]/.test(target) ? `Connector · Google Workspace / ${target}` : `Connector · ${target}`;
  }
  if (bare === 'geode_discover_tools') {
    const query = str(input?.query)?.trim();
    if (query) return `Discover Tools · "${query}"`;
    if (Array.isArray(input?.queries)) {
      const first = str(input.queries[0])?.trim();
      if (first) return input.queries.length > 1 ? `Discover Tools · "${first}" (+${input.queries.length - 1})` : `Discover Tools · "${first}"`;
    }
    if (input?.action === 'load' && Array.isArray(input?.names) && str(input.names[0])?.trim()) return `Load Tool Schema · ${str(input.names[0])!.trim()}`;
    const category = str(input?.category)?.trim();
    return category ? `Browse Tools · ${category}` : 'Browse Geode Tools';
  }
  if (/^mcp__/.test(name)) return name.replace(/^mcp__/, '').replace(/__/g, ' · ');
  const agy = /^(?:Run\s+)?mcp_([^_]+)_(.+)$/i.exec(name);
  return agy ? `${agy[1]} · ${agy[2]}` : name;
}
