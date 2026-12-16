import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  Badge, Button, Dialog, Disclosure, FolderPicker, Icon, IconButton, Meter, Notice, SettingGroup, SettingList, SettingRow,
  Spinner, Switch, TextField, useClient, useConnection, useCopyStatus, useModuleEvent, useModuleRoute,
  useSettingsSection, useSettingsSectionMeta, type BadgeTone,
} from '@geode/ui';
import { HARNESS_IDS, HARNESS_NAMES, SUPPORTED_PERMISSION_MODES, type CodeSettings as Settings, type HarnessDetection, type HarnessId, type PermissionMode, type RateLimitWindow } from '../shared/types';
import Dropdown, { cliDropdownOptions, effortDropdownOptions, harnessBadgeState, modelDropdownOptions, reconcileModelEffort, type DropdownOption } from './Dropdown';
import { effortLabel, formatRelativeTime, formatResetIn, permissionDescription, permissionLabel, rovingListKeyDown } from './format';
import { HarnessGlyph } from './icons';
import {
  codeSettingsStore, canonicalSettingsSignature, firstErrorHarness, isSliceDirty, sliceErrors, sliceOfField,
  type CodeSettingsStoreState, type SettingsErrors, type SettingsSlice,
} from './settings-store';
import { allHarnessModels, effortsFor, modelFor, pickerModels } from './state';

type Update = (change: (value: Settings) => void) => void;
const MODEL_ID_RE = /^[\w.:\-[\]/]{1,200}$/;
const SECRET_KEY_RE = /(?:key|token|secret|password|passwd|auth|credential)/i;
const SLICE_TITLES: Record<SettingsSlice, string> = { general: 'General', clis: 'CLIs', git: 'Git & Worktrees' };
const LOGIN_COMMANDS: Record<HarnessId, string> = { claude: 'claude login', codex: 'codex login', agy: 'agy login' };
const parseArgs = (text: string) => text.split('\n').map(l => l.trim()).filter(Boolean);

function useSyncedText(value: string, parse: (text: string) => string) {
  const [text, setText] = useState(value);
  useEffect(() => { if (parse(text) !== value) setText(value); }, [value]);
  return [text, setText] as const;
}

function useCodeSettingsSection(slice: SettingsSlice, active: boolean) {
  const route = useModuleRoute('/settings/code');
  const connection = useConnection();
  const state = useSyncExternalStore(codeSettingsStore.subscribe, codeSettingsStore.getState, codeSettingsStore.getState);

  useEffect(() => {
    void codeSettingsStore.load(route);
    void codeSettingsStore.loadDetections(route).catch(() => {});
  }, [route, connection]);

  useModuleEvent('settings', useCallback(() => { void codeSettingsStore.load(route); }, [route]));

  const dirty = isSliceDirty(state.saved, state.draft, slice);
  const { saving } = useSettingsSection({
    dirty,
    save: () => codeSettingsStore.save(route),
    discard: () => codeSettingsStore.discard(slice),
  });

  const reload = useCallback((force = true) => codeSettingsStore.load(route, force), [route]);
  const recheck = useCallback(() => codeSettingsStore.recheck(route), [route]);
  return { state, dirty, saving, disabled: saving || !active, update: codeSettingsStore.update, reload, recheck };
}

function SectionBanners({ state, slice, onReload }: { state: CodeSettingsStoreState; slice: SettingsSlice; onReload(): void }) {
  const ownFirst = Object.values(sliceErrors(state.errors, slice))[0];
  const foreign = !ownFirst ? Object.entries(state.errors)[0] : undefined;
  return <>
    {state.error && <Notice tone="error">{state.error}</Notice>}
    {state.stale && <Notice tone="warn" title="Changed elsewhere" actions={<Button onClick={onReload}>Reload</Button>}>These settings were saved somewhere else after you started editing.</Notice>}
    {ownFirst && <Notice tone="error">Some Code settings need attention: {ownFirst}</Notice>}
    {foreign && <Notice tone="error">Check {SLICE_TITLES[sliceOfField(foreign[0])]}: {foreign[1]}</Notice>}
  </>;
}

const LoadingFallback = ({ error, onRetry }: { error: string; onRetry(): void }) => (
  <div className="cm-settings">{error
    ? <Notice tone="error" actions={<Button variant="ghost" onClick={onRetry}>Try again</Button>}>{error}</Notice>
    : <Spinner label="Loading Code settings" />}</div>
);

function CopyCommandButton({ command }: { command: string }) {
  const { status, copy } = useCopyStatus(1500);
  const copied = status === 'Copied';
  return <Button variant="ghost" icon={<Icon name={copied ? 'check' : 'copy'} />} onClick={() => void copy(command, 'Copied', '')}>
    {copied ? 'Copied' : `Copy \`${command}\``}
  </Button>;
}

interface EnvRow { uid: number; key: string; value: string; revealed?: boolean }
const envToRows = (env: Record<string, string>, nextId: () => number): EnvRow[] => Object.entries(env).map(([key, value]) => ({ uid: nextId(), key, value }));
const rowsToEnv = (rows: readonly EnvRow[]): Record<string, string> => Object.fromEntries(rows.filter(r => r.key.trim()).map(r => [r.key.trim(), r.value]));

function EnvEditor({ env, disabled, invalid, onChange }: { env: Record<string, string>; disabled: boolean; invalid?: boolean; onChange(env: Record<string, string>): void }) {
  const seq = useRef(0);
  const nextId = () => ++seq.current;
  const [rows, setRows] = useState<EnvRow[]>(() => envToRows(env, nextId));

  useEffect(() => {
    if (canonicalSettingsSignature(rowsToEnv(rows)) !== canonicalSettingsSignature(env)) setRows(envToRows(env, nextId));
  }, [env]);

  const commit = (next: EnvRow[]) => { setRows(next); onChange(rowsToEnv(next)); };
  const patchRow = (uid: number, patch: Partial<EnvRow>, push = true) => {
    const updater = (list: EnvRow[]) => list.map(item => (item.uid === uid ? { ...item, ...patch } : item));
    if (push) commit(updater(rows)); else setRows(updater);
  };

  return <div className="cm-env-editor" aria-invalid={invalid || undefined}>
    {rows.length > 0 && <div className="cm-env-rows">
      {rows.map((row, index) => {
        const isSecret = SECRET_KEY_RE.test(row.key);
        return <div key={row.uid} className="cm-env-row">
          <TextField className="cm-env-key" aria-label={`Environment variable ${index + 1} name`} placeholder="KEY" value={row.key} disabled={disabled} spellCheck={false}
            onChange={e => patchRow(row.uid, { key: e.target.value })} />
          <TextField className="cm-env-val" type={isSecret && !row.revealed ? 'password' : 'text'} aria-label={`Environment variable ${index + 1} value`} placeholder="value" value={row.value} disabled={disabled} spellCheck={false}
            onChange={e => patchRow(row.uid, { value: e.target.value })} />
          {isSecret && <Button variant="ghost" className="cm-env-reveal" disabled={disabled} onClick={() => patchRow(row.uid, { revealed: !row.revealed }, false)}>
            {row.revealed ? 'Hide' : 'Show'}
          </Button>}
          <IconButton className="cm-env-remove" label={`Remove ${row.key || `variable ${index + 1}`}`} icon={<Icon name="close" />} disabled={disabled}
            onClick={() => commit(rows.filter(item => item.uid !== row.uid))} />
        </div>;
      })}
    </div>}
    <Button variant="ghost" className="cm-env-add" icon={<Icon name="plus" />} disabled={disabled || rows.length >= 64}
      onClick={() => setRows(c => [...c, { uid: nextId(), key: '', value: '' }])}>Add variable</Button>
  </div>;
}

function RateLimits({ detection }: { detection: HarnessDetection }) {
  const windows = detection.rateLimits.filter(w => typeof w.usedPercent === 'number');
  if (!windows.length) return null;
  const latest = Math.max(...windows.map(w => w.updatedAt));
  return <SettingGroup title="Plan usage" description={`Updated ${formatRelativeTime(latest)}`}>
    <div className="cm-limits" aria-label={`${detection.name} plan usage`}>
      {windows.map(w => {
        const left = Math.min(100, Math.max(0, Math.round(100 - w.usedPercent!)));
        const tone = left <= 10 ? 'danger' : left <= 25 ? 'warning' : 'accent';
        return <Meter key={w.window} value={left} label={w.label ?? w.window} tone={tone}
          valueText={[`${left}% left`, formatResetIn(w.resetAt), w.overage ? 'using overage' : ''].filter(Boolean).join(' · ')} />;
      })}
    </div>
  </SettingGroup>;
}

function HarnessModelList({ id, name, draft, detection, disabled, error, update }: {
  id: HarnessId; name: string; draft: Settings; detection?: HarnessDetection; disabled: boolean; error?: string; update: Update;
}) {
  const value = draft.harnesses[id];
  const [query, setQuery] = useState('');
  const [newModelId, setNewModelId] = useState('');
  const [addError, setAddError] = useState('');
  const allModels = allHarnessModels(detection, value);
  const disabledSet = new Set(value.disabledModels ?? []);
  const q = query.trim().toLowerCase();
  const filtered = q ? allModels.filter(m => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q)) : allModels;
  const enabledCount = allModels.filter(m => !disabledSet.has(m.id)).length;
  const filteredEnabledCount = filtered.filter(m => !disabledSet.has(m.id)).length;

  const setEnabled = (ids: string[], enabled: boolean) => update(next => {
    const set = new Set(next.harnesses[id].disabledModels ?? []);
    for (const modelId of ids) enabled ? set.delete(modelId) : set.add(modelId);
    next.harnesses[id].disabledModels = [...set];
  });

  const removeCustom = (modelId: string) => update(next => {
    next.harnesses[id].customModels = (next.harnesses[id].customModels ?? []).filter(e => e !== modelId);
    next.harnesses[id].disabledModels = (next.harnesses[id].disabledModels ?? []).filter(e => e !== modelId);
  });

  const submitCustom = () => {
    const trimmed = newModelId.trim();
    if (!trimmed) return;
    if (!MODEL_ID_RE.test(trimmed)) { setAddError('Model IDs cannot contain spaces and must be at most 200 characters.'); return; }
    setAddError('');
    if (allModels.some(m => m.id === trimmed)) {
      if (disabledSet.has(trimmed)) setEnabled([trimmed], true);
      setNewModelId('');
      return;
    }
    update(next => {
      const existing = next.harnesses[id].customModels ?? [];
      if (!existing.includes(trimmed)) next.harnesses[id].customModels = [...existing, trimmed];
      next.harnesses[id].disabledModels = (next.harnesses[id].disabledModels ?? []).filter(e => e !== trimmed);
    });
    setNewModelId('');
  };

  return <div className="cm-models-body" data-testid={`code-models-${id}`}>
    {error && <p className="cm-models-error" role="alert">{error}</p>}
    {allModels.length > 0 && <div className="cm-models-toolbar">
      {allModels.length > 1 && <TextField type="search" className="cm-models-search" aria-label={`Filter ${name} models`} placeholder="Filter models…" value={query} disabled={disabled} onChange={e => setQuery(e.target.value)} />}
      <div className="cm-models-bulk">
        <Button variant="ghost" disabled={disabled || !filtered.length || filteredEnabledCount === filtered.length} onClick={() => setEnabled(filtered.map(m => m.id), true)}>
          {q ? 'Enable matching' : 'Enable all'}
        </Button>
        <Button variant="ghost" disabled={disabled || !filtered.length || filteredEnabledCount === 0} onClick={() => setEnabled(filtered.map(m => m.id), false)}>
          {q ? 'Disable matching' : 'Disable all'}
        </Button>
      </div>
    </div>}
    {filtered.length > 0 ? (
      <ul className="cm-models-list" aria-label={`${name} models`}>
        {filtered.map(model => {
          const enabled = !disabledSet.has(model.id);
          const effortText = model.custom ? 'Effort not reported' : model.efforts.length ? `Effort: ${model.efforts.map(effortLabel).join(', ')}` : 'No reasoning effort';
          return <li key={model.id} className="cm-models-item" data-disabled={!enabled || undefined} data-model-id={model.id}>
            <div className="cm-models-row">
              <div className="cm-models-identity">
                <span className="cm-models-name">{model.name}</span>
                {model.isDefault && <span className="cm-tag">Default</span>}
                {model.custom && <span className="cm-tag cm-tag-accent">Custom</span>}
              </div>
              <div className="cm-models-controls">
                {model.custom && <Button variant="ghost" className="cm-models-remove" disabled={disabled} aria-label={`Remove ${model.name}`} onClick={() => removeCustom(model.id)}>Remove</Button>}
                <Switch label={`Show ${model.name} in the model picker`} checked={enabled} disabled={disabled} onChange={checked => setEnabled([model.id], checked)} />
              </div>
            </div>
            <div className="cm-models-meta"><code>{model.id}</code><span>· {effortText}</span></div>
          </li>;
        })}
      </ul>
    ) : (
      <p className="cm-muted">{allModels.length > 0 ? `No models match “${query.trim()}”.` : `${name} hasn't reported models yet. Check again, or add a model ID below.`}</p>
    )}
    {allModels.length > 0 && enabledCount === 0 && <p className="cm-muted">All models are hidden from the picker. New threads use the default model above.</p>}
    <div className="cm-models-add">
      <TextField className="cm-models-add-input" aria-label={`Add custom model ID for ${name}`} placeholder="Add custom model ID…" value={newModelId} disabled={disabled} spellCheck={false} aria-invalid={!!addError}
        onChange={e => { setNewModelId(e.target.value); if (addError) setAddError(''); }}
        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submitCustom(); } }} />
      <Button disabled={disabled || !newModelId.trim()} onClick={submitCustom}>Add model</Button>
    </div>
    {addError && <p className="cm-models-error" role="alert">{addError}</p>}
  </div>;
}

function HarnessDetail({ id, draft, errors, disabled, detection, update }: { id: HarnessId; draft: Settings; errors: SettingsErrors; disabled: boolean; detection?: HarnessDetection; update: Update }) {
  const value = draft.harnesses[id], name = HARNESS_NAMES[id];
  const field = (key: string) => `cm-${id}-${key}`;
  const error = (key: string) => errors[`harnesses.${id}.${key}`];
  const allModels = allHarnessModels(detection, value);
  const disabledSet = new Set(value.disabledModels ?? []);
  const enabledCount = allModels.filter(m => !disabledSet.has(m.id)).length;
  const selectModels = pickerModels(detection, value, value.model || undefined);
  const activeDefaultModel = modelFor(detection, value, value.model);
  const cliDefaultModel = modelFor(detection, value, '');
  const { efforts: defaultEfforts, unknown: unknownEfforts } = effortsFor(id, detection, activeDefaultModel);
  const defaultModelHidden = !!value.model && disabledSet.has(value.model);
  const modelsError = error('disabledModels') ?? error('customModels');

  const [argsText, setArgsText] = useSyncedText(value.args.join('\n'), text => parseArgs(text).join('\n'));
  const hasAdvanced = !!(value.binaryPath || Object.keys(value.env).length || value.args.length || error('binaryPath') || error('env') || error('args'));
  const [modelsOpen, setModelsOpen] = useState(!!(modelsError || defaultModelHidden));
  const [advancedOpen, setAdvancedOpen] = useState(hasAdvanced);
  useEffect(() => { if (error('binaryPath') || error('env') || error('args')) setAdvancedOpen(true); }, [errors]);
  useEffect(() => { if (modelsError) setModelsOpen(true); }, [modelsError]);

  const state = harnessBadgeState(detection, value.enabled);
  const subtitle = detection ? [detection.version && `Version ${detection.version}`, detection.authSummary].filter(Boolean).join(' · ') : state.label;
  const supportedPermissions = detection?.supportedPermissionModes.length ? detection.supportedPermissionModes : SUPPORTED_PERMISSION_MODES[id];
  const cliDisabled = disabled || !value.enabled;
  const modelCountLabel = !allModels.length ? 'None reported' : enabledCount < allModels.length ? `${enabledCount} of ${allModels.length} enabled` : String(allModels.length);
  const defaultModelDescription = error('model') ?? (defaultModelHidden
    ? <span className="cm-setting-warn">Hidden from the picker; new threads still start on it.</span>
    : selectModels.length ? 'Uses the CLI’s own default model when unset.' : 'Uses the CLI’s own default model. Add custom IDs under Models.');
  const effortDescription = error('effort') ?? (!defaultEfforts.length ? 'This model has no reasoning effort setting.' : 'Leaves the CLI’s own reasoning setting when Default.');

  const modelOptions = modelDropdownOptions(selectModels, {
    value: '',
    label: 'CLI default',
    description: cliDefaultModel ? `Uses ${cliDefaultModel.name}` : `Uses ${name}’s own default`,
    text: `CLI default ${cliDefaultModel?.name ?? ''}`,
  });
  const staleEffort = !!value.effort && !unknownEfforts && !defaultEfforts.includes(value.effort);
  const effortOptions = effortDropdownOptions(defaultEfforts, {
    staleValue: staleEffort ? value.effort : undefined,
    defaultEffort: activeDefaultModel?.defaultEffort,
    emptyDescription: 'Use the CLI’s built-in reasoning effort.',
  });
  const permissionOptions: DropdownOption<PermissionMode>[] = supportedPermissions.map(mode => ({ value: mode, label: permissionLabel(mode), description: permissionDescription(mode) }));

  const envCount = Object.keys(value.env).length;
  const advancedSummary = [value.binaryPath && 'Custom binary', envCount > 0 && `${envCount} env ${envCount === 1 ? 'var' : 'vars'}`, value.args.length > 0 && `${value.args.length} ${value.args.length === 1 ? 'arg' : 'args'}`].filter(Boolean).join(' · ') || 'Executable, environment & launch arguments';

  return <div className="cm-settings-detail">
    <header className="cm-settings-head">
      <span className="cm-settings-icon cm-settings-icon-lg" aria-hidden="true"><HarnessGlyph id={id} /></span>
      <div className="cm-settings-title">
        <div className="cm-settings-title-row"><h4>{name}</h4><Badge tone={state.tone} dot>{state.label}</Badge></div>
        {subtitle && <p>{subtitle}</p>}
      </div>
      <Switch label={`Use ${name}`} checked={value.enabled} disabled={disabled} onChange={checked => update(next => { next.harnesses[id].enabled = checked; })} />
    </header>
    {detection && !detection.usable && (
      <Notice tone="warn" title={state.label} actions={detection.installed && !detection.authenticated ? <CopyCommandButton command={LOGIN_COMMANDS[id]} /> : undefined}>
        {`${detection.reason ?? `${name} is not available.`}${detection.installed ? '' : ' Install it, or set its executable path under Advanced.'}`}
      </Notice>
    )}
    <div className="cm-cli-controls" data-inactive={!value.enabled || undefined}>
      <SettingGroup>
        <SettingList>
          <SettingRow title="Default model" description={defaultModelDescription} labelFor={field('model')}>
            <Dropdown id={field('model')} label="Default model" value={value.model} disabled={cliDisabled} aria-invalid={!!error('model')}
              options={modelOptions} searchPlaceholder={`Filter ${name} models…`}
              onChange={chosen => update(next => {
                next.harnesses[id].model = chosen;
                next.harnesses[id].effort = reconcileModelEffort(id, detection, value, chosen, next.harnesses[id].effort);
              })} />
          </SettingRow>
          <SettingRow title="Default effort" description={effortDescription} labelFor={field('effort')}>
            <Dropdown id={field('effort')} label="Default effort" value={value.effort} disabled={cliDisabled || (!defaultEfforts.length && !staleEffort)} aria-invalid={!!error('effort')}
              options={effortOptions} onChange={effort => update(next => { next.harnesses[id].effort = effort; })} />
          </SettingRow>
          <SettingRow title="Permissions" description={error('permissionMode') ?? `${permissionDescription(value.permissionMode)} Applies to all ${name} threads.`} labelFor={field('permissionMode')}>
            <Dropdown id={field('permissionMode')} label="Permissions" value={value.permissionMode} disabled={cliDisabled} aria-invalid={!!error('permissionMode')}
              options={permissionOptions} onChange={mode => update(next => { next.harnesses[id].permissionMode = mode; })} />
          </SettingRow>
        </SettingList>
      </SettingGroup>
      <Disclosure title="Models" summary={modelCountLabel} open={modelsOpen} onOpenChange={setModelsOpen}>
        <HarnessModelList id={id} name={name} draft={draft} detection={detection} disabled={cliDisabled} error={modelsError} update={update} />
      </Disclosure>
      <Disclosure title="Advanced" summary={advancedSummary} open={advancedOpen} onOpenChange={setAdvancedOpen}>
        <SettingList>
          <SettingRow title="Executable" description={<span className="cm-break">{error('binaryPath') ?? (!value.binaryPath && detection?.binaryPath ? `Found at ${detection.binaryPath}. An absolute path here replaces it.` : 'An absolute path; empty looks it up on PATH.')}</span>} labelFor={field('binaryPath')}>
            <TextField id={field('binaryPath')} value={value.binaryPath} disabled={cliDisabled} spellCheck={false} placeholder={`PATH: ${id}`} aria-invalid={!!error('binaryPath')}
              onChange={e => update(next => { next.harnesses[id].binaryPath = e.target.value; })} />
          </SettingRow>
          <SettingRow title="Environment variables" control="block" description={error('env') ?? 'Added to the environment when this CLI starts. Secret-named values are masked.'}>
            <EnvEditor env={value.env} disabled={cliDisabled} invalid={!!error('env')} onChange={env => update(next => { next.harnesses[id].env = env; })} />
          </SettingRow>
          <SettingRow title="Launch arguments" control="block" description={error('args') ?? 'One argument per line, passed after Code Mode’s own.'} labelFor={field('args')}>
            <TextField multiline id={field('args')} rows={2} value={argsText} disabled={cliDisabled} spellCheck={false} placeholder="--flag" aria-invalid={!!error('args')}
              onChange={e => { setArgsText(e.target.value); const args = parseArgs(e.target.value); update(next => { next.harnesses[id].args = args; }); }} />
          </SettingRow>
        </SettingList>
      </Disclosure>
    </div>
    {detection && <RateLimits detection={detection} />}
  </div>;
}

export function CodeGeneralSettings({ active = true }: { active?: boolean }) {
  const { state, disabled, update, reload } = useCodeSettingsSection('general', active);
  const { draft, errors, detections } = state;
  const subtitle = draft ? `${draft.defaultHarness === 'auto' ? 'Automatic' : HARNESS_NAMES[draft.defaultHarness]} · Connectors ${draft.forwardConnectorsMcp ? 'on' : 'off'}` : undefined;
  useSettingsSectionMeta(useMemo(() => ({ subtitle }), [subtitle]));
  if (!draft) return <LoadingFallback error={state.error} onRetry={() => void reload(true)} />;

  const cliOptions = cliDropdownOptions<Settings['defaultHarness']>(detections, draft, {
    leading: [{ value: 'auto', label: 'Automatic', description: 'Picks the first enabled, ready CLI.' }],
    disableOff: true,
    offDescription: 'Turned off in CLIs',
  });

  return <div className="cm-settings">
    <SectionBanners state={state} slice="general" onReload={() => void reload(true)} />
    <SettingGroup title="Session & Connectors">
      <SettingList>
        <SettingRow title="Default CLI" description={errors.defaultHarness ?? 'Automatic picks the first enabled, ready CLI. Projects can override this.'} labelFor="cm-default-cli">
          <Dropdown id="cm-default-cli" label="Default CLI" value={draft.defaultHarness} options={cliOptions} disabled={disabled} aria-invalid={!!errors.defaultHarness}
            onChange={value => update(next => { next.defaultHarness = value; })} />
        </SettingRow>
        <SettingRow title="Geode Connectors" control="compact" description={errors.forwardConnectorsMcp ?? 'Lets coding CLIs discover and use enabled Geode Connectors, external MCP servers, plugins, and other Shards on demand.'}>
          <Switch label="Geode Connectors" checked={draft.forwardConnectorsMcp} disabled={disabled} onChange={checked => update(next => { next.forwardConnectorsMcp = checked; })} />
        </SettingRow>
      </SettingList>
    </SettingGroup>
  </div>;
}

export function CodeClisSettings({ active = true }: { active?: boolean }) {
  const { state, disabled, update, reload, recheck } = useCodeSettingsSection('clis', active);
  const { draft, errors, detections, checking } = state;
  const [cli, setCli] = useState<HarnessId>('claude');
  const [cliQuery, setCliQuery] = useState('');
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => { const failing = firstErrorHarness(errors); if (failing) setCli(failing); }, [errors]);

  const readyCount = draft ? HARNESS_IDS.filter(id => draft.harnesses[id].enabled && detections.find(e => e.id === id)?.usable).length : 0;
  const enabledCount = draft ? HARNESS_IDS.filter(id => draft.harnesses[id].enabled).length : 0;
  const subtitle = !draft ? undefined : !detections.length ? 'Checking…' : `${readyCount} of ${HARNESS_IDS.length} ready`;
  const tone: BadgeTone | undefined = !draft ? undefined : !detections.length ? 'neutral' : readyCount > 0 ? 'success' : enabledCount > 0 ? 'warning' : 'neutral';
  useSettingsSectionMeta(useMemo(() => ({ subtitle, tone }), [subtitle, tone]));

  if (!draft) return <LoadingFallback error={state.error} onRetry={() => void reload(true)} />;

  const q = cliQuery.trim().toLowerCase();
  const visibleClis = q ? HARNESS_IDS.filter(id => HARNESS_NAMES[id].toLowerCase().includes(q) || id.includes(q)) : HARNESS_IDS;

  return <div className="cm-settings cm-clis-root">
    <SectionBanners state={state} slice="clis" onReload={() => void reload(true)} />
    <div className="cm-cli-mobile-bar">
      <Dropdown label="Coding CLI" value={cli} options={cliDropdownOptions(detections, draft)} align="start" onChange={setCli} />
      <Button variant="ghost" busy={checking} disabled={!active} onClick={() => void recheck()}>Check again</Button>
    </div>
    <div className="cm-clis-layout">
      <aside className="cm-cli-sidebar" aria-label="Coding CLIs">
        <div className="cm-cli-sidebar-head">
          <span className="cm-cli-sidebar-title">CLIs</span>
          <Button variant="ghost" className="cm-cli-recheck" busy={checking} disabled={!active} onClick={() => void recheck()}>Check</Button>
        </div>
        {HARNESS_IDS.length > 5 && <TextField type="search" className="cm-cli-sidebar-search" aria-label="Filter coding CLIs" placeholder="Filter CLIs…" value={cliQuery} onChange={e => setCliQuery(e.target.value)} />}
        <div ref={listRef} className="cm-cli-list" role="listbox" aria-label="Coding CLIs" onKeyDown={e => {
          rovingListKeyDown(e, listRef.current, '[role="option"]');
          const focused = (document.activeElement as HTMLElement | null)?.dataset.cliId as HarnessId | undefined;
          if (focused) setCli(focused);
        }}>
          {visibleClis.map(id => {
            const status = harnessBadgeState(detections.find(e => e.id === id), draft.harnesses[id].enabled);
            const selected = cli === id;
            const hasErr = Object.keys(errors).some(k => k === `harnesses.${id}` || k.startsWith(`harnesses.${id}.`));
            return <button key={id} type="button" role="option" data-cli-id={id} aria-selected={selected} tabIndex={selected ? 0 : -1}
              className={`cm-cli-item${selected ? ' selected' : ''}`} data-inactive={!draft.harnesses[id].enabled || undefined} onClick={() => setCli(id)}>
              <span className="cm-cli-item-glyph" aria-hidden="true"><HarnessGlyph id={id} /></span>
              <span className="cm-cli-item-copy">
                <span className="cm-cli-item-name"><span>{HARNESS_NAMES[id]}</span>{hasErr && <span className="cm-cli-item-err" title="Needs attention" aria-hidden="true" />}</span>
                <span className="cm-cli-item-meta"><span className="cm-dropdown-dot" data-tone={status.tone} aria-hidden="true" /><span>{status.short}</span></span>
              </span>
            </button>;
          })}
          {!visibleClis.length && <p className="cm-muted">No CLIs match “{cliQuery.trim()}”.</p>}
        </div>
      </aside>
      <div className="cm-cli-pane">
        <HarnessDetail key={cli} id={cli} draft={draft} errors={errors} disabled={disabled} detection={detections.find(e => e.id === cli)} update={update} />
      </div>
    </div>
  </div>;
}

export function CodeGitSettings({ active = true }: { active?: boolean }) {
  const { state, disabled, update, reload } = useCodeSettingsSection('git', active);
  const client = useClient();
  const [pickingFolder, setPickingFolder] = useState(false);
  const { draft, errors } = state;
  const subtitle = draft ? (draft.worktrees.autoCleanup ? 'Auto-cleanup on' : (draft.worktrees.branchPrefix || 'Default')) : undefined;
  useSettingsSectionMeta(useMemo(() => ({ subtitle }), [subtitle]));
  if (!draft) return <LoadingFallback error={state.error} onRetry={() => void reload(true)} />;

  return <div className="cm-settings">
    <SectionBanners state={state} slice="git" onReload={() => void reload(true)} />
    <SettingGroup title="Worktrees">
      <SettingList>
        <SettingRow title="Worktree location" description={errors['worktrees.location'] ?? 'An absolute folder; empty creates worktrees in a sibling folder beside each repository.'} labelFor="cm-worktree-location">
          <div className="cm-inline">
            <TextField id="cm-worktree-location" value={draft.worktrees.location} disabled={disabled} spellCheck={false} placeholder="Beside the repository" aria-invalid={!!errors['worktrees.location']}
              onChange={e => update(next => { next.worktrees.location = e.target.value; })} />
            <Button disabled={disabled} onClick={() => setPickingFolder(true)}>Choose…</Button>
          </div>
        </SettingRow>
        <SettingRow title="Branch prefix" description={errors['worktrees.branchPrefix'] ?? <>New worktree branches start with this · preview: <code className="cm-inline-code">{`${draft.worktrees.branchPrefix || ''}fix-auth`}</code></>} labelFor="cm-branch-prefix">
          <TextField id="cm-branch-prefix" value={draft.worktrees.branchPrefix} disabled={disabled} spellCheck={false} placeholder="geode/" aria-invalid={!!errors['worktrees.branchPrefix']}
            onChange={e => update(next => { next.worktrees.branchPrefix = e.target.value; })} />
        </SettingRow>
        <SettingRow title="Clean up worktrees" control="compact" description="When a thread is settled or deleted, remove its clean Code Mode worktree. Worktrees with changes are kept.">
          <Switch label="Clean up worktrees" checked={draft.worktrees.autoCleanup} disabled={disabled} onChange={checked => update(next => { next.worktrees.autoCleanup = checked; })} />
        </SettingRow>
      </SettingList>
    </SettingGroup>
    <Dialog open={pickingFolder} onClose={() => setPickingFolder(false)} title="Choose worktree location" description="Code Mode places new worktrees inside this folder." className="cm-dialog cm-folder-dialog">
      <div className="cm-picker">
        <FolderPicker client={client} embedded initialPath={draft.worktrees.location}
          onSelect={path => { update(next => { next.worktrees.location = path; }); setPickingFolder(false); }}
          onCancel={() => setPickingFolder(false)} />
      </div>
    </Dialog>
  </div>;
}

export default CodeClisSettings;
