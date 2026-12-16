import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Icon, IconButton, Meter, Notice, SegmentedControl, Spinner, useShardSettings } from '@geode/ui';
import {
  HARNESS_IDS, HARNESS_NAMES, USAGE_RANGES,
  type CodeSettings, type CodeUsageSummary, type HarnessDetection, type HarnessId, type UsageRange,
} from '../shared/types';
import { harnessBadgeState, useFloatingPlacement } from './Dropdown';
import { errorMessage, formatCostUsd, formatRelativeTime, formatResetIn, formatTokens } from './format';
import { GaugeIcon, HarnessGlyph } from './icons';
import { call, refreshHarnesses } from './store';

type UsageMode = 'limits' | 'tokens' | 'cost';

const MODE_KEY = 'geode.code.usage.mode';
const RANGE_KEY = 'geode.code.usage.range';
const MODES: readonly UsageMode[] = ['limits', 'tokens', 'cost'];
const RANGE_LABELS: Record<UsageRange, string> = { today: 'Today', '7d': '7d', '30d': '30d', all: 'All' };

function readPref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
  } catch { return fallback; }
}

function writePref(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}

function emptyLimitHint(id: HarnessId, det: HarnessDetection | undefined): string {
  if (!det) return 'Checking CLI status…';
  if (!det.installed) return 'Not installed.';
  if (!det.usable) return det.reason ?? 'Not signed in.';
  if (id === 'agy' && det.version) {
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(det.version.trim());
    if (m && (Number(m[1]) < 1 || (Number(m[1]) === 1 && (Number(m[2]) < 5 || (Number(m[2]) === 5 && Number(m[3]) < 22))))) {
      return 'Update Antigravity to 1.5.22+ to see plan limits.';
    }
  }
  return 'No plan limits reported yet — click Refresh to check.';
}

function limitTone(remainingPercent: number): 'ready' | 'warn' | 'danger' {
  return remainingPercent <= 10 ? 'danger' : remainingPercent <= 25 ? 'warn' : 'ready';
}

function meterTone(remainingPercent: number): 'accent' | 'warning' | 'danger' {
  return remainingPercent <= 10 ? 'danger' : remainingPercent <= 25 ? 'warning' : 'accent';
}

const leftPercent = (usedPercent: number) => Math.min(100, Math.max(0, Math.round(100 - usedPercent)));

function UsagePanel({
  harnesses, enabledIds, mode, range, summary, loading, refreshing, error,
  onModeChange, onRangeChange, onRefresh, onOpenSettings, onClose,
}: {
  harnesses: readonly HarnessDetection[];
  enabledIds: readonly HarnessId[];
  mode: UsageMode;
  range: UsageRange;
  summary: CodeUsageSummary | null;
  loading: boolean;
  refreshing: boolean;
  error: string;
  onModeChange(mode: UsageMode): void;
  onRangeChange(range: UsageRange): void;
  onRefresh(): void;
  onOpenSettings(): void;
  onClose(): void;
}) {
  const byId = useMemo(() => new Map(harnesses.map(h => [h.id, h])), [harnesses]);

  const enabledTokens = useMemo(() => {
    if (!summary) return 0;
    return enabledIds.reduce((acc, id) => acc + (summary.harnesses[id]?.totalTokens ?? 0), 0);
  }, [summary, enabledIds]);

  const enabledCost = useMemo(() => {
    if (!summary) return 0;
    return enabledIds.reduce((acc, id) => acc + (summary.harnesses[id]?.costUsd ?? 0), 0);
  }, [summary, enabledIds]);

  const enabledTurns = useMemo(() => {
    if (!summary) return 0;
    return enabledIds.reduce((acc, id) => acc + (summary.harnesses[id]?.turns ?? 0), 0);
  }, [summary, enabledIds]);

  const latestLimitUpdate = useMemo(() => {
    let latest = 0;
    for (const id of enabledIds) {
      for (const w of byId.get(id)?.rateLimits ?? []) {
        if (typeof w.usedPercent === 'number' && w.updatedAt > latest) latest = w.updatedAt;
      }
    }
    return latest || null;
  }, [enabledIds, byId]);

  const updatedAt = mode === 'limits' ? latestLimitUpdate : (summary?.updatedAt ?? null);

  return <div className="cm-usage-panel">
    <div className="cm-usage-head">
      <strong className="cm-usage-title">
        <GaugeIcon />
        <span>Usage</span>
      </strong>
      <span className="cm-muted cm-usage-count">{enabledIds.length} {enabledIds.length === 1 ? 'CLI' : 'CLIs'}</span>
      <span className="cm-usage-head-actions">
        <IconButton label="Refresh usage" icon={<Icon name="retry" />} disabled={refreshing} onClick={onRefresh} />
        <IconButton label="Close usage popup" icon={<Icon name="close" />} onClick={onClose} />
      </span>
    </div>

    <SegmentedControl
      label="Usage metric"
      className="cm-usage-mode"
      value={mode}
      onChange={onModeChange}
      options={[
        { value: 'limits', label: 'Limits' },
        { value: 'tokens', label: 'Tokens' },
        { value: 'cost', label: 'Cost' },
      ]}
    />

    {mode !== 'limits' && (
      <div className="cm-usage-range-bar">
        <div className="cm-usage-ranges" role="group" aria-label="Usage time range">
          {USAGE_RANGES.map(r => (
            <button key={r} type="button" className="cm-usage-range-btn" aria-pressed={range === r} onClick={() => onRangeChange(r)}>
              {RANGE_LABELS[r]}
            </button>
          ))}
        </div>
        {summary && (
          <span className="cm-usage-total" data-testid="code-usage-total">
            {mode === 'tokens'
              ? `${formatTokens(enabledTokens)} tok${enabledTurns ? ` · ${enabledTurns} ${enabledTurns === 1 ? 'turn' : 'turns'}` : ''}`
              : (formatCostUsd(enabledCost) ?? '$0') + (enabledTurns ? ` · ${enabledTurns} ${enabledTurns === 1 ? 'turn' : 'turns'}` : '')}
          </span>
        )}
      </div>
    )}

    {error && <Notice tone="error">{error}</Notice>}

    {!enabledIds.length ? (
      <div className="cm-usage-empty">
        <p className="cm-muted">No coding CLIs are enabled.</p>
        <Button variant="ghost" className="cm-inline-link-btn" onClick={onOpenSettings}>Open Code settings</Button>
      </div>
    ) : mode !== 'limits' && loading && !summary ? (
      <div className="cm-usage-loading"><Spinner size="small" label="Loading usage" /></div>
    ) : (
      <div className="cm-usage-list">
        {enabledIds.map(id => {
          const det = byId.get(id);
          const badge = harnessBadgeState(det, true);
          const dotTone = badge.tone === 'success' ? 'ready' : badge.tone === 'warning' ? 'warn' : 'off';
          const agg = summary?.harnesses[id];

          if (mode === 'limits') {
            const windows = (det?.rateLimits ?? []).filter(w => typeof w.usedPercent === 'number');
            const lowestLeft = windows.length ? Math.min(...windows.map(w => leftPercent(w.usedPercent!))) : null;
            return <section key={id} className="cm-usage-cli" aria-label={`${HARNESS_NAMES[id]} plan limits`}>
              <div className="cm-usage-cli-head">
                <span className="cm-usage-cli-name">
                  <HarnessGlyph id={id} />
                  <span>{HARNESS_NAMES[id]}</span>
                  <span className="cm-dot" data-tone={dotTone} aria-hidden="true" />
                </span>
                {lowestLeft !== null && <span className="cm-usage-cli-val">{lowestLeft}% left</span>}
              </div>
              {windows.length > 0 ? (
                <div className="cm-usage-meters">
                  {windows.map(w => {
                    const left = leftPercent(w.usedPercent!);
                    const valueText = [`${left}% left`, formatResetIn(w.resetAt), w.overage ? 'overage' : ''].filter(Boolean).join(' · ');
                    return <Meter key={w.window} value={left} label={w.label ?? w.window} tone={meterTone(left)} valueText={valueText} />;
                  })}
                </div>
              ) : (
                <p className="cm-usage-hint">{emptyLimitHint(id, det)}</p>
              )}
            </section>;
          }

          if (mode === 'tokens') {
            const total = agg?.totalTokens ?? 0;
            const share = enabledTokens > 0 ? (total / enabledTokens) * 100 : 0;
            const parts: string[] = [];
            if (agg && agg.turns > 0) {
              parts.push(`${formatTokens(agg.input)} in`, `${formatTokens(agg.output)} out`);
              if (agg.cached > 0) parts.push(`${formatTokens(agg.cached)} cached`);
              if (agg.cacheWrite > 0) parts.push(`${formatTokens(agg.cacheWrite)} write`);
              parts.push(`${agg.turns} ${agg.turns === 1 ? 'turn' : 'turns'}`);
            }
            return <section key={id} className="cm-usage-cli" aria-label={`${HARNESS_NAMES[id]} token usage`}>
              <div className="cm-usage-cli-head">
                <span className="cm-usage-cli-name">
                  <HarnessGlyph id={id} />
                  <span>{HARNESS_NAMES[id]}</span>
                  <span className="cm-dot" data-tone={dotTone} aria-hidden="true" />
                </span>
                <span className="cm-usage-cli-val">{total > 0 ? formatTokens(total) : '0'}</span>
              </div>
              {total > 0 ? <>
                <Meter value={share} label={`${HARNESS_NAMES[id]} share of tokens`} hideLabel tone="accent" />
                <p className="cm-usage-hint">{parts.join(' · ')}</p>
              </> : (
                <p className="cm-usage-hint">No tokens recorded in this period.</p>
              )}
            </section>;
          }

          const cost = agg?.costUsd ?? 0;
          const costText = formatCostUsd(cost);
          const share = enabledCost > 0 ? (cost / enabledCost) * 100 : 0;
          return <section key={id} className="cm-usage-cli" aria-label={`${HARNESS_NAMES[id]} cost usage`}>
            <div className="cm-usage-cli-head">
              <span className="cm-usage-cli-name">
                <HarnessGlyph id={id} />
                <span>{HARNESS_NAMES[id]}</span>
                <span className="cm-dot" data-tone={dotTone} aria-hidden="true" />
              </span>
              <span className="cm-usage-cli-val">{costText ?? '—'}</span>
            </div>
            {cost > 0 ? <>
              <Meter value={share} label={`${HARNESS_NAMES[id]} share of cost`} hideLabel tone="accent" />
              <p className="cm-usage-hint">
                {[
                  `${agg!.costTurns} ${agg!.costTurns === 1 ? 'turn' : 'turns'}`,
                  agg!.totalTokens > 0 ? `${formatTokens(agg!.totalTokens)} tok` : '',
                  agg!.costTurns < agg!.turns ? 'partial' : '',
                ].filter(Boolean).join(' · ')}
              </p>
            </> : (
              <p className="cm-usage-hint">
                {agg && agg.turns > 0
                  ? `Cost not reported by ${HARNESS_NAMES[id]} (${agg.turns} ${agg.turns === 1 ? 'turn' : 'turns'}).`
                  : 'No spend recorded in this period.'}
              </p>
            )}
          </section>;
        })}
      </div>
    )}

    <div className="cm-usage-foot">
      <span className="cm-muted">
        {refreshing ? 'Refreshing…' : updatedAt ? `Updated ${formatRelativeTime(updatedAt)}` : mode === 'limits' ? 'Live plan limits' : 'Recorded locally'}
      </span>
      <Button variant="ghost" className="cm-branch-link-btn" onClick={onOpenSettings}>CLI settings</Button>
    </div>
  </div>;
}

/** Top-bar Usage pill opening a compact floating pop-up with Limits, Tokens, and Cost across enabled CLIs. */
export default function UsageStrip({
  harnesses, settings, usageVersion,
}: {
  harnesses: readonly HarnessDetection[];
  settings: CodeSettings | null;
  usageVersion: number;
}) {
  const openSettings = useShardSettings();
  const [open, setOpen] = useState(false);
  const [mode, setModeState] = useState<UsageMode>(() => readPref(MODE_KEY, MODES, 'limits'));
  const [range, setRangeState] = useState<UsageRange>(() => readPref(RANGE_KEY, USAGE_RANGES, '30d'));
  const [summary, setSummary] = useState<CodeUsageSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const setMode = useCallback((next: UsageMode) => { setModeState(next); writePref(MODE_KEY, next); }, []);
  const setRange = useCallback((next: UsageRange) => { setRangeState(next); writePref(RANGE_KEY, next); }, []);

  const enabledIds = useMemo(
    () => HARNESS_IDS.filter(id => (settings ? settings.harnesses[id].enabled : true)),
    [settings],
  );

  const loadSummary = useCallback(async (targetRange: UsageRange) => {
    setLoading(true); setError('');
    try {
      const next = await call<CodeUsageSummary>(`/usage?range=${encodeURIComponent(targetRange)}`);
      setSummary(next);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open && mode === 'limits') return;
    void loadSummary(range);
  }, [open, mode, range, usageVersion, loadSummary]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true); setError('');
    try {
      const [nextSummary] = await Promise.all([
        call<CodeUsageSummary>(`/usage?range=${encodeURIComponent(range)}`),
        refreshHarnesses(true).catch(() => undefined),
      ]);
      setSummary(nextSummary);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setRefreshing(false);
    }
  }, [range]);

  const pos = useFloatingPlacement(open, triggerRef, panelRef, {
    align: 'end', margin: 12, gap: 6, flipAbove: false, deps: `${mode}:${range}:${enabledIds.length}:${summary?.updatedAt ?? 0}`,
  });

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const path = event.composedPath();
      if ((panelRef.current && path.includes(panelRef.current)) || (triggerRef.current && path.includes(triggerRef.current))) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault(); event.stopPropagation(); setOpen(false); triggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => { document.removeEventListener('pointerdown', onPointerDown); document.removeEventListener('keydown', onKeyDown); };
  }, [open]);

  const lowestLeft = useMemo(() => {
    let lowest: number | null = null;
    for (const id of enabledIds) {
      const det = harnesses.find(h => h.id === id);
      for (const w of det?.rateLimits ?? []) {
        if (typeof w.usedPercent === 'number') {
          const v = leftPercent(w.usedPercent);
          if (lowest === null || v < lowest) lowest = v;
        }
      }
    }
    return lowest;
  }, [enabledIds, harnesses]);

  const enabledTokens = useMemo(
    () => (summary ? enabledIds.reduce((acc, id) => acc + (summary.harnesses[id]?.totalTokens ?? 0), 0) : 0),
    [summary, enabledIds],
  );
  const enabledCost = useMemo(
    () => (summary ? enabledIds.reduce((acc, id) => acc + (summary.harnesses[id]?.costUsd ?? 0), 0) : 0),
    [summary, enabledIds],
  );

  const pillLabel = mode === 'limits'
    ? (lowestLeft !== null ? `${lowestLeft}% left` : 'Usage')
    : mode === 'tokens'
      ? (enabledTokens > 0 ? `${formatTokens(enabledTokens)} tok` : 'Usage')
      : (formatCostUsd(enabledCost) ?? 'Usage');

  return <>
    <button
      ref={triggerRef}
      type="button"
      className="cm-pill cm-usage-trigger"
      data-testid="code-usage-trigger"
      data-open={open || undefined}
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-label={`Usage: ${pillLabel}`}
      title="CLI usage (Limits, Tokens, Cost)"
      onClick={() => setOpen(c => !c)}
    >
      <GaugeIcon />
      <span className="cm-pill-text">{pillLabel}</span>
      {mode === 'limits' && lowestLeft !== null && (
        <span className="cm-dot" data-tone={limitTone(lowestLeft)} aria-hidden="true" />
      )}
    </button>
    {open && createPortal(
      <div
        ref={panelRef}
        role="dialog"
        aria-label="CLI usage"
        data-testid="code-usage-popover"
        className="ui-popover cm-usage-float"
        data-placed={pos ? 'true' : undefined}
        style={pos ?? { top: 0, left: 0 }}
      >
        <UsagePanel
          harnesses={harnesses}
          enabledIds={enabledIds}
          mode={mode}
          range={range}
          summary={summary}
          loading={loading}
          refreshing={refreshing}
          error={error}
          onModeChange={setMode}
          onRangeChange={setRange}
          onRefresh={() => void handleRefresh()}
          onOpenSettings={() => { setOpen(false); openSettings(); }}
          onClose={() => { setOpen(false); triggerRef.current?.focus({ preventScroll: true }); }}
        />
      </div>,
      document.body,
    )}
  </>;
}
