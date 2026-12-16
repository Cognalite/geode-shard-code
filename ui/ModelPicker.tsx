import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Button, Icon, TextField, useShardSettings } from '@geode/ui';
import { HARNESS_IDS, HARNESS_NAMES, type CodeSettings, type HarnessDetection, type HarnessId, type ThreadRecord } from '../shared/types';
import Dropdown, { effortDropdownOptions, harnessBadgeState, reconcileModelEffort, useFloatingPlacement } from './Dropdown';
import { effortLabel, rovingListKeyDown } from './format';
import { HarnessGlyph } from './icons';
import { effortsFor, modelFor, modelLabel, pickerModels, reportedModels } from './state';
import type { ThreadDraft } from './store';

export interface StagedCliSwitch { harness: HarnessId; model: string; effort: string }

export interface CodeModelPickerProps {
  thread: ThreadRecord | null;
  draft: ThreadDraft | null;
  stagedSwitch: StagedCliSwitch | null;
  harnesses: readonly HarnessDetection[];
  settings: CodeSettings | null;
  running?: boolean;
  onSelectDraft(patch: Partial<ThreadDraft>): void;
  onUpdateThread(patch: { model?: string; effort?: string }): void;
  onStageSwitch(next: StagedCliSwitch | null): void;
}

const shortStatus = (id: HarnessId, det: HarnessDetection | undefined, settings: CodeSettings | null) => {
  const enabled = settings ? settings.harnesses[id].enabled : true;
  const st = harnessBadgeState(det, enabled);
  return {
    label: det?.usable && enabled ? 'ready' : st.label.toLowerCase(),
    tone: st.tone === 'success' ? 'ready' as const : st.tone === 'warning' ? 'warn' as const : 'off' as const,
    disabled: !enabled,
  };
};

export default function CodeModelPicker({
  thread, draft, stagedSwitch, harnesses, settings, running = false, onSelectDraft, onUpdateThread, onStageSwitch,
}: CodeModelPickerProps) {
  const baseConfig = thread ?? draft;
  const openSettings = useShardSettings();
  const effectiveConfig = thread && stagedSwitch
    ? stagedSwitch
    : baseConfig ? { harness: baseConfig.harness, model: baseConfig.model, effort: baseConfig.effort } : null;
  const activeHarness: HarnessId = effectiveConfig?.harness ?? 'claude';
  const isSwitching = Boolean(thread && stagedSwitch && stagedSwitch.harness !== thread.harness);
  const [open, setOpen] = useState(false);
  const [effortOpen, setEffortOpen] = useState(false);
  const [previewHarness, setPreviewHarness] = useState<HarnessId>(activeHarness);
  const [query, setQuery] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const panelId = `cm-model-menu-${useId()}`;
  const isOpen = open && !!effectiveConfig;
  const close = useCallback(() => { setOpen(false); triggerRef.current?.focus({ preventScroll: true }); }, []);
  const position = useFloatingPlacement(isOpen, triggerRef, panelRef, {
    align: 'end', prefer: 'above', gap: 12, margin: 8, preferredHeight: 430, minHeight: 200, fallbackSide: true,
  });

  useEffect(() => { setPreviewHarness(activeHarness); }, [activeHarness]);
  useEffect(() => { setQuery(''); setEffortOpen(false); }, [previewHarness, open]);
  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const path = event.composedPath();
      if ((panelRef.current && path.includes(panelRef.current)) || (triggerRef.current && path.includes(triggerRef.current))) return;
      setOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault(); event.stopPropagation(); close();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => { document.removeEventListener('pointerdown', onPointerDown); document.removeEventListener('keydown', onKeyDown); };
  }, [isOpen, close]);
  useEffect(() => {
    if (!isOpen) return;
    const frame = requestAnimationFrame(() => {
      if (searchRef.current) searchRef.current.focus({ preventScroll: true });
      else (listRef.current?.querySelector<HTMLButtonElement>('[aria-current="true"]:not(:disabled)')
        ?? listRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')
        ?? panelRef.current)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [isOpen]);

  if (!effectiveConfig) return null;

  const isExistingThread = !!thread;
  const activeDetection = harnesses.find(e => e.id === activeHarness);
  const activeSettings = settings?.harnesses[activeHarness];
  const activeDefaultModel = modelFor(activeDetection, activeSettings, '');
  const activeModelName = effectiveConfig.model ? modelLabel(activeDetection, effectiveConfig.model) : (activeDefaultModel?.name ?? HARNESS_NAMES[activeHarness]);
  const activeModel = modelFor(activeDetection, activeSettings, effectiveConfig.model);
  const activeEffortInfo = effortsFor(activeHarness, activeDetection, activeModel);
  const activeStaleEffort = !!effectiveConfig.effort && !activeEffortInfo.unknown && !activeEffortInfo.efforts.includes(effectiveConfig.effort);

  const triggerTitle = [
    HARNESS_NAMES[activeHarness],
    activeModelName,
    effectiveConfig.effort && `${effortLabel(effectiveConfig.effort)} effort`,
    isSwitching && 'Switches CLI on next send',
    running && 'Applies from the next turn',
  ].filter(Boolean).join(' · ');

  const defaultForHarness = (id: HarnessId): StagedCliSwitch => {
    const det = harnesses.find(e => e.id === id), hs = settings?.harnesses[id], model = hs?.model ?? '';
    return { harness: id, model, effort: reconcileModelEffort(id, det, hs, model, hs?.effort ?? '') };
  };

  const renderMenu = (close: () => void) => {
    const previewDetection = harnesses.find(e => e.id === previewHarness);
    const previewSettings = settings?.harnesses[previewHarness];
    const previewStatus = shortStatus(previewHarness, previewDetection, settings);
    const viewingActive = previewHarness === activeHarness;
    const viewingDifferentFromThread = isExistingThread && previewHarness !== thread.harness;
    const blockedByRunning = running && viewingDifferentFromThread;
    const visibleModels = pickerModels(previewDetection, previewSettings, viewingActive && effectiveConfig.model ? effectiveConfig.model : undefined);
    const allReported = reportedModels(previewDetection);
    const previewDefaultModel = modelFor(previewDetection, previewSettings, '');
    const effortTargetModel = viewingActive ? activeModel : previewDefaultModel;
    const effortTargetInfo = viewingActive ? activeEffortInfo : effortsFor(previewHarness, previewDetection, previewDefaultModel);
    const effortTargetValue = viewingActive ? effectiveConfig.effort : (previewSettings?.effort ?? '');
    const effortTargetStale = viewingActive ? activeStaleEffort : (!!effortTargetValue && !effortTargetInfo.unknown && !effortTargetInfo.efforts.includes(effortTargetValue));
    const showEffortSelect = !previewStatus.disabled && !blockedByRunning && (effortTargetInfo.efforts.length > 0 || effortTargetStale);
    const q = query.trim().toLowerCase();
    const filteredModels = q ? visibleModels.filter(m => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q) || (m.description ?? '').toLowerCase().includes(q)) : visibleModels;
    const showDefaultRow = !q || 'cli default'.includes(q) || (previewDefaultModel?.name.toLowerCase().includes(q) ?? false);
    const allHidden = allReported.length > 0 && visibleModels.every(m => m.hidden);
    const needsSettingsAction = !q && (allHidden || previewStatus.disabled || (!!previewDetection && !previewDetection.usable));

    const chooseHarness = (id: HarnessId) => {
      setPreviewHarness(id);
      if (settings && !settings.harnesses[id].enabled) return;
      if (!isExistingThread) { if (id !== activeHarness) onSelectDraft({ harness: id }); return; }
      if (running && id !== thread.harness) return;
      if (id === thread.harness) { if (stagedSwitch) onStageSwitch(null); }
      else if (id !== activeHarness) onStageSwitch(defaultForHarness(id));
    };

    const chooseModel = (modelId: string) => {
      if (previewStatus.disabled || blockedByRunning) return;
      const baseEffort = viewingActive ? effectiveConfig.effort : (previewSettings?.effort ?? '');
      const nextEffort = reconcileModelEffort(previewHarness, previewDetection, previewSettings, modelId, baseEffort);
      if (isExistingThread) {
        if (previewHarness !== thread.harness) onStageSwitch({ harness: previewHarness, model: modelId, effort: nextEffort });
        else { if (stagedSwitch) onStageSwitch(null); onUpdateThread({ model: modelId, ...(nextEffort !== thread.effort ? { effort: nextEffort } : {}) }); }
      } else {
        onSelectDraft({ harness: previewHarness, model: modelId, ...(nextEffort !== effectiveConfig.effort ? { effort: nextEffort } : {}) });
      }
      close();
    };

    const changeEffort = (effort: string) => {
      if (previewStatus.disabled || blockedByRunning) return;
      if (isExistingThread) {
        if (previewHarness !== thread.harness) {
          const base = viewingActive ? effectiveConfig : defaultForHarness(previewHarness);
          onStageSwitch({ harness: previewHarness, model: base.model, effort });
        } else { if (stagedSwitch) onStageSwitch(null); onUpdateThread({ effort }); }
      } else onSelectDraft(viewingActive ? { effort } : { harness: previewHarness, effort });
    };

    return <>
      <div className="cm-provider-list" style={{ '--provider-index': Math.max(0, HARNESS_IDS.indexOf(previewHarness)) } as CSSProperties}>
        {HARNESS_IDS.map(id => {
          const status = shortStatus(id, harnesses.find(e => e.id === id), settings);
          const isCurrent = id === activeHarness;
          return <button key={id} type="button" data-part="menu.item" data-provider={id} data-disabled={status.disabled || undefined}
            className={id === previewHarness ? 'selected' : ''} onMouseEnter={() => { if (!effortOpen) setPreviewHarness(id); }} onClick={() => chooseHarness(id)}>
            <span className="cm-provider-name"><HarnessGlyph id={id} /><span>{HARNESS_NAMES[id]}</span></span>
            <small className="cm-provider-status">
              <span className="cm-dot" data-tone={status.tone} aria-hidden="true" />
              <span>{isCurrent ? (isSwitching ? `next · ${status.label}` : `active · ${status.label}`) : status.label}</span>
            </small>
          </button>;
        })}
      </div>
      <div className="cm-model-list" key={previewHarness}>
        {visibleModels.length > 8 && <div className="cm-model-search">
          <TextField ref={searchRef} type="search" autoFocus value={query} placeholder="Filter models…" aria-label={`Filter ${HARNESS_NAMES[previewHarness]} models`}
            onChange={e => setQuery(e.target.value)} onKeyDown={e => {
              if (e.key === 'ArrowDown') { const first = listRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)'); if (first) { e.preventDefault(); first.focus(); } }
            }} />
        </div>}
        <div className="cm-menu-title">{HARNESS_NAMES[previewHarness]} models</div>
        <div ref={listRef} className="cm-model-items" onKeyDown={e => rovingListKeyDown(e, listRef.current, 'button:not(:disabled)')}>
          {showDefaultRow && <button type="button" data-part="menu.item"
            className={`cm-model-row-btn${viewingActive && effectiveConfig.model === '' ? ' selected' : ''}`}
            disabled={previewStatus.disabled || blockedByRunning} aria-current={viewingActive && effectiveConfig.model === '' ? 'true' : undefined}
            onClick={() => chooseModel('')}>
            <span className="cm-model-row">
              <span className="cm-model-name">CLI default</span>
              {viewingActive && effectiveConfig.model === '' && <span className="cm-check" aria-hidden="true"><Icon name="check" /></span>}
            </span>
            <small className="cm-model-desc">{previewDefaultModel ? `Uses ${previewDefaultModel.name}` : `Uses ${HARNESS_NAMES[previewHarness]}’s own default`}</small>
          </button>}
          {filteredModels.map(model => {
            const active = viewingActive && effectiveConfig.model === model.id;
            const secondLine = model.hidden ? { id: false, text: 'Hidden in Code settings · still in use' }
              : model.unlisted ? { id: false, text: `Not reported by ${HARNESS_NAMES[previewHarness]}` }
                : model.description ? { id: false, text: model.description }
                  : model.name !== model.id ? { id: true, text: model.id } : null;
            return <button key={model.id} type="button" data-part="menu.item" className={`cm-model-row-btn${active ? ' selected' : ''}`}
              disabled={previewStatus.disabled || blockedByRunning} aria-current={active ? 'true' : undefined} onClick={() => chooseModel(model.id)}>
              <span className="cm-model-row">
                <span className="cm-model-title-group"><span className="cm-model-name">{model.name}</span>{model.isDefault && <span className="cm-tag">Default</span>}</span>
                {active && <span className="cm-check" aria-hidden="true"><Icon name="check" /></span>}
              </span>
              {secondLine && (secondLine.id ? <code className="cm-model-id">{secondLine.text}</code> : <small className="cm-model-desc" title={secondLine.text}>{secondLine.text}</small>)}
            </button>;
          })}
          {q && !showDefaultRow && !filteredModels.length && <p className="cm-picker-hint">No models match “{query.trim()}”.</p>}
          {!q && allHidden && <p className="cm-picker-hint">All {HARNESS_NAMES[previewHarness]} models are hidden in Code settings.</p>}
          {!q && !allReported.length && !visibleModels.length && <p className="cm-picker-hint">
            {previewStatus.disabled ? `${HARNESS_NAMES[previewHarness]} is turned off in Code settings.`
              : previewDetection?.usable ? `${HARNESS_NAMES[previewHarness]} didn't report its models. It will use its default model.`
                : `${HARNESS_NAMES[previewHarness]} is ${previewStatus.label}.`}
          </p>}
          {needsSettingsAction && <div className="cm-picker-settings-row">
            <Button variant="ghost" className="cm-inline-link-btn" onClick={() => { close(); openSettings(); }}>Open Code settings</Button>
          </div>}
        </div>
        {viewingDifferentFromThread && <div className="cm-picker-switch-note"><p className="cm-picker-hint">
          {blockedByRunning ? `Wait for the current ${HARNESS_NAMES[thread.harness]} turn to finish before switching CLIs.` : `Continues this thread in ${HARNESS_NAMES[previewHarness]} when you send your next message.`}
        </p></div>}
        {showEffortSelect && <div className="cm-effort-select" data-testid="code-effort-picker">
          <span className="cm-effort-label">Reasoning effort</span>
          <Dropdown label="Reasoning effort" value={effortTargetValue} disabled={previewStatus.disabled} align="start"
            options={effortDropdownOptions(effortTargetInfo.efforts, { staleValue: effortTargetStale ? effortTargetValue : undefined, defaultEffort: effortTargetModel?.defaultEffort })}
            onOpenChange={setEffortOpen} onChange={changeEffort} />
        </div>}
      </div>
    </>;
  };

  return <>
    <button ref={triggerRef} type="button" className="cm-model-button" data-testid="code-model-picker"
      aria-haspopup="dialog" aria-expanded={isOpen} aria-controls={isOpen ? panelId : undefined}
      data-stale={activeStaleEffort ? 'true' : undefined} data-switching={isSwitching ? 'true' : undefined}
      aria-label="Choose model" title={triggerTitle}
      onClick={() => { if (!open) setPreviewHarness(activeHarness); setOpen(cur => !cur); }}>
      <span className="cm-model-button-glyph" aria-hidden="true"><HarnessGlyph id={activeHarness} /></span>
      <span className="cm-model-button-label">{activeModelName}</span>
      {effectiveConfig.effort && <small className="cm-model-button-effort">{effortLabel(effectiveConfig.effort)}</small>}
      <Icon name="chevron" />
    </button>
    {isOpen && createPortal(
      <div ref={panelRef} id={panelId} role="dialog" aria-label="Choose provider, model and reasoning effort" tabIndex={-1}
        className="ui-popover cm-model-menu" data-placed={position ? 'true' : undefined}
        style={position ?? { left: 0, top: 0 }}>
        {renderMenu(close)}
      </div>,
      document.body,
    )}
  </>;
}
