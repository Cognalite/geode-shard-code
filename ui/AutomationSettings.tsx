import { useState } from 'react';
import { Checkbox, Field, SegmentedControl, SettingsIcon, TextField } from '@geode/ui';
import { PERMISSION_LABELS, SUPPORTED_PERMISSION_MODES, type CodeAutomationConfig, type HarnessId, type PermissionMode } from '../shared/types';
import Dropdown, { cliDropdownOptions, effortDropdownOptions, modelDropdownOptions, reconcileModelEffort } from './Dropdown';
import { permissionDescription } from './format';
import { effortsFor, modelFor, pickerModels } from './state';
import { useCodeStore } from './store';

interface TaskSettingsProps { runner?: string; config?: Record<string, unknown>; onChange?: (module: string, value: unknown) => void }
const readConfig = (raw: unknown): CodeAutomationConfig => (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as CodeAutomationConfig : {});

/** Code Mode task settings inside Geode's Automations Configuration form. */
export default function CodeAutomationSettings({ runner, config, onChange }: TaskSettingsProps) {
  const { data } = useCodeStore(runner === 'code');
  const [preferBound, setPreferBound] = useState(false);
  if (runner !== 'code') return null;

  const current = readConfig(config?.code);
  const patch = (next: Partial<CodeAutomationConfig>) => {
    const merged: CodeAutomationConfig = { ...current, ...next };
    for (const key of Object.keys(merged) as (keyof CodeAutomationConfig)[]) if (merged[key] === undefined || merged[key] === '') delete merged[key];
    onChange?.('code', merged);
  };

  const selectedHarness: HarnessId | '' = current.harness ?? '';
  const detected = selectedHarness ? data.harnesses.find(h => h.id === selectedHarness) : undefined;
  const harnessSettings = selectedHarness ? data.settings?.harnesses[selectedHarness] : undefined;
  const models = selectedHarness ? pickerModels(detected, harnessSettings, current.model || undefined) : [];
  const { efforts } = selectedHarness ? effortsFor(selectedHarness, detected, modelFor(detected, harnessSettings, current.model ?? '')) : { efforts: [] as string[] };
  const permissions: readonly PermissionMode[] = selectedHarness
    ? (detected?.supportedPermissionModes.length ? detected.supportedPermissionModes : SUPPORTED_PERMISSION_MODES[selectedHarness])
    : ['supervised', 'auto-accept-edits', 'auto', 'full-access'];
  const visibleThreads = data.threads.filter(t => !t.parentThreadId && !t.automationHidden);
  const threadMode: 'new' | 'bound' = current.bindThreadId || preferBound ? 'bound' : 'new';

  const handleThreadMode = (next: 'new' | 'bound') => {
    setPreferBound(next === 'bound');
    patch(next === 'new' ? { bindThreadId: undefined } : { bindThreadId: current.bindThreadId || visibleThreads[0]?.id || undefined, worktree: undefined });
  };

  return <div className="cm-auto-settings" data-testid="code-automation-settings">
    <div className="cm-auto-grid">
      <Field label="Code project">
        <Dropdown label="Code project" align="start" value={current.projectId ?? ''} disabled={threadMode === 'bound'}
          options={[
            { value: '', label: 'None (working folder / scratch)' },
            ...data.projects.map(p => ({ value: p.id, label: p.name, icon: <SettingsIcon name="folder" />, description: p.path })),
          ]}
          onChange={value => patch({ projectId: value || undefined, ...(value ? {} : { worktree: undefined }) })} />
      </Field>
      <Field label="Coding CLI">
        <Dropdown label="Coding CLI" align="start" value={selectedHarness} disabled={threadMode === 'bound'}
          options={cliDropdownOptions<HarnessId | ''>(data.harnesses, data.settings, { leading: [{ value: '', label: 'Code default' }] })}
          onChange={value => patch({ harness: (value || undefined) as HarnessId | undefined, model: undefined, effort: undefined })} />
      </Field>
    </div>

    {threadMode === 'new' && <div className="cm-auto-grid">
      <Field label="Model">
        {models.length > 0 ? (
          <Dropdown label="Model" align="start" value={current.model ?? ''} searchPlaceholder="Filter models…" options={modelDropdownOptions(models)}
            onChange={value => {
              const nextModel = value || undefined;
              const reconciled = selectedHarness && current.effort ? reconcileModelEffort(selectedHarness, detected, harnessSettings, nextModel ?? '', current.effort) : current.effort;
              patch({ model: nextModel, ...(reconciled !== current.effort ? { effort: reconciled || undefined } : {}) });
            }} />
        ) : (
          <TextField value={current.model ?? ''} placeholder="CLI default" spellCheck={false} onChange={e => patch({ model: e.target.value || undefined })} />
        )}
      </Field>
      <Field label="Permission mode">
        <Dropdown label="Permission mode" align="start" value={current.permissionMode ?? ''}
          options={[
            { value: '', label: 'CLI default', description: 'Use the permission set in Code CLIs settings.' },
            ...permissions.map(mode => ({ value: mode, label: PERMISSION_LABELS[mode], description: permissionDescription(mode) })),
          ]}
          onChange={value => patch({ permissionMode: (value || undefined) as PermissionMode | undefined })} />
      </Field>
    </div>}

    {threadMode === 'new' && efforts.length > 0 && <Field label="Reasoning effort">
      <Dropdown label="Reasoning effort" align="start" value={current.effort ?? ''} options={effortDropdownOptions(efforts, { emptyLabel: 'CLI default' })}
        onChange={value => patch({ effort: value || undefined })} />
    </Field>}

    <div className="cm-auto-thread-mode">
      <Field label="Thread target">
        <SegmentedControl label="Code thread target" value={threadMode}
          options={[{ value: 'new', label: 'New thread per run' }, { value: 'bound', label: 'Bind to thread' }]} onChange={handleThreadMode} />
      </Field>
      {threadMode === 'bound' ? (
        <Field label="Target Code thread" hint="Each trigger posts directly into this thread and wakes it.">
          <Dropdown label="Target Code thread" align="start" value={current.bindThreadId ?? ''}
            options={[{ value: '', label: 'Select a Code thread…' }, ...visibleThreads.map(t => ({ value: t.id, label: t.title }))]}
            onChange={value => patch({ bindThreadId: value || undefined })} />
        </Field>
      ) : (
        <>
          <small className="cm-auto-hint">Each run stays in Automations → Run logs until you click Open in Code.</small>
          {current.projectId && <Checkbox label="Isolate each run in a new git worktree" checked={!!current.worktree} onChange={checked => patch({ worktree: checked || undefined })} />}
        </>
      )}
    </div>
  </div>;
}
