import { describe, expect, test } from 'bun:test';
import { SUPPORTED_PERMISSION_MODES } from '../shared/types';
import { effortLabel, formatCostUsd, formatRelativeTime, formatTokens, permissionLabel, sumThreadUsage, usageSummary } from '../ui/format';

describe('cost formatting', () => {
  test('never renders a zero, negative or missing cost', () => {
    for (const value of [0, -0, -1, Number.NaN, Number.POSITIVE_INFINITY, null, undefined]) expect(formatCostUsd(value)).toBeNull();
  });

  test('renders positive costs without $0.0000', () => {
    expect(formatCostUsd(0.00004)).toBe('<$0.01');
    expect(formatCostUsd(0.42)).toBe('$0.42');
    expect(formatCostUsd(12.3)).toBe('$12');
    for (const value of [0.00001, 0.004, 0.42, 3, 120]) expect(formatCostUsd(value)).not.toContain('0.0000');
  });

  test('usage summaries omit cost unless one was reported', () => {
    expect(usageSummary({ input: 1200, output: 340, costUsd: 0 })).toBe('1.2k in · 340 out');
    expect(usageSummary({ input: 1200, output: 340 })).toBe('1.2k in · 340 out');
    expect(usageSummary({ input: 1200, output: 340, cached: 5000, costUsd: 0.5, partial: true })).toBe('1.2k in · 340 out · 5k cached · $0.50+');
    expect(usageSummary(null)).toBeNull();
    expect(usageSummary({ input: 0, output: 0, costUsd: 1 })).toBeNull();
  });
});

describe('token totals', () => {
  test('formats token counts compactly', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(1000)).toBe('1k');
    expect(formatTokens(12_345)).toBe('12k');
    expect(formatTokens(2_500_000)).toBe('2.5M');
    expect(formatTokens(-5)).toBe('0');
  });

  test('sums usage across turns and keeps cost absent when none was positive', () => {
    const totals = sumThreadUsage([
      { usage: { input: 100, output: 20, cached: 50 } },
      { usage: null },
      { usage: { input: 300, output: 40, cacheWrite: 10, costUsd: 0 } },
    ]);
    expect(totals).toEqual({ input: 400, output: 60, cached: 50, cacheWrite: 10, partial: false, turns: 2 });
    expect(totals.costUsd).toBeUndefined();
  });

  test('sums only positive costs and carries partial usage', () => {
    const totals = sumThreadUsage([
      { usage: { input: 10, output: 1, costUsd: 0.25 } },
      { usage: { input: 10, output: 1, costUsd: -1, partial: true } },
      { usage: { input: 10, output: 1, costUsd: 0.5 } },
    ]);
    expect(totals.costUsd).toBeCloseTo(0.75);
    expect(totals.partial).toBe(true);
    expect(formatCostUsd(totals.costUsd)).toBe('$0.75');
  });
});

describe('labels', () => {
  test('permission labels cover every natively supported mode and never Plan', () => {
    expect(permissionLabel('supervised')).toBe('Supervised');
    expect(permissionLabel('auto-accept-edits')).toBe('Auto-accept edits');
    expect(permissionLabel('auto')).toBe('Auto');
    expect(permissionLabel('full-access')).toBe('Full access');
    for (const modes of Object.values(SUPPORTED_PERMISSION_MODES)) {
      for (const mode of modes) expect(permissionLabel(mode)).not.toBe(mode);
      expect(modes).not.toContain('plan' as never);
    }
    expect(SUPPORTED_PERMISSION_MODES.codex).not.toContain('auto');
  });

  test('effort and relative time labels', () => {
    expect(effortLabel('')).toBe('Default');
    expect(effortLabel('xhigh')).toBe('Extra high');
    const now = 1_000_000_000_000;
    expect(formatRelativeTime(now - 10_000, now)).toBe('just now');
    expect(formatRelativeTime(now - 5 * 60_000, now)).toBe('5m ago');
    expect(formatRelativeTime(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(formatRelativeTime(now - 2 * 86_400_000, now)).toBe('2d ago');
    expect(formatRelativeTime(null, now)).toBe('');
  });
});
