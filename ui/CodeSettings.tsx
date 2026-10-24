// Code settings (D10): harnesses, worktrees, indicators and plan usage. It joins Settings' shared
// Save/Discard; saves name the revision they edited, and values saved elsewhere are reloaded
// unless there is a draft, which then offers Reload instead of overwriting them.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge, Button, Notice, Select, SettingList, SettingRow, SettingsSection, Switch, TextField, settingsDraftSignature, useConnection, useModuleEvent, useModuleRoute, useSettingsSection } from '@geode/ui';
import { UsageList } from './panels';
import { readJson, useShared } from './store';
import { HARNESS_LABELS, HARNESS_ORDER, type CodeSettings as Settings, type HarnessId, type HarnessView } from './types';

const EFFORTS: Record<HarnessId, string[]> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
};
const PROFILES: Record<HarnessId, { value: string; label: string }[]> = {
  claude: [{ value: 'bypassPermissions', label: 'Full access (default)' }, { value: 'acceptEdits', label: 'Accept edits, deny other prompts' }, { value: 'plan', label: 'Plan only, no edits' }],
  codex: [{ value: 'full', label: 'Full access, no sandbox (default)' }, { value: 'workspace-write', label: 'Sandbox: write in the folder' }, { value: 'read-only', label: 'Sandbox: read only' }],
  pi: [{ value: 'unrestricted', label: 'Unrestricted (default)' }, { value: 'read-only', label: 'Read-only tools' }],
};
const INDICATORS: { key: keyof Settings['indicators']; title: string; description: string }[] = [
  { key: 'branch', title: 'Branch', description: 'Current branch and ahead/behind; opens branches and worktrees.' },
  { key: 'changes', title: 'Changes', description: 'Changed-file count; opens the diff by file with Commit.' },
  { key: 'delegations', title: 'Delegations', description: 'Running and recent delegations in this chat, with Stop.' },
  { key: 'usage', title: 'Plan usage', description: 'The busiest plan window any harness reports.' },
];

type Errors = Record<string, string>;

function HarnessBlock({ id, draft, errors, disabled, status, update }: { id: HarnessId; draft: Settings; errors: Errors; disabled: boolean; status?: HarnessView; update(change: (value: Settings) => void): void }) {
  const value = draft.harnesses[id], detection = status?.detections[id];
  const field = (key: string) => `code-${id}-${key}`;
  const error = (key: string) => errors[`harnesses.${id}.${key}`];
  const state = !status ? <Badge tone="neutral">Checking…</Badge> : detection?.usable ? <Badge tone="success" dot>Ready{detection.version ? ` · ${detection.version}` : ''}</Badge> : <Badge tone={detection?.installed ? 'warning' : 'neutral'} dot>{detection?.installed ? 'Not usable' : 'Not installed'}</Badge>;
  const invalid = ['permission', 'model', 'effort', 'binaryPath'].some(key => error(key));
  const profile = PROFILES[id].find(item => item.value === value.permission)?.label.replace(' (default)', '') ?? value.permission;
  const summary = [profile, value.model || 'default model', value.effort ? `${value.effort} effort` : 'default effort'].join(' · ');
  return <SettingsSection id={`code-harness-${id}`} title={HARNESS_LABELS[id]} description={<span className="code-mode-harness-status">{state}<span>{detection && !detection.usable ? detection.problem : id === 'claude' ? 'Claude plan only; API keys are removed from its environment.' : 'ChatGPT sign-in only; API keys are removed from its environment.'}</span></span>}
    aside={<Switch label={`Use ${HARNESS_LABELS[id]}`} checked={value.enabled} disabled={disabled} onChange={checked => update(next => { next.harnesses[id].enabled = checked; })} />} className="code-mode-harness">
    <details className="code-mode-harness-options" open={invalid || undefined}>
      <summary>{summary}</summary>
      <SettingList>
        <SettingRow title="Permissions" description="How much the harness may do on its own. Its approval prompts are never shown; anything a profile does not allow is denied." labelFor={field('permission')}>
          <Select id={field('permission')} value={value.permission} disabled={disabled} options={PROFILES[id]} onChange={event => update(next => { next.harnesses[id].permission = event.target.value; })} aria-invalid={!!error('permission')} />
        </SettingRow>
        {id === 'codex' && <SettingRow title="Network access in the sandbox" description="For the write-in-the-folder sandbox; full access always has network." control="compact">
          <Switch label="Codex network access" checked={draft.harnesses.codex.network} disabled={disabled || draft.harnesses.codex.permission !== 'workspace-write'} onChange={checked => update(next => { next.harnesses.codex.network = checked; })} />
        </SettingRow>}
        <SettingRow title="Model" description={error('model') ?? 'Empty uses the harness’s own default.'} labelFor={field('model')}>
          <TextField id={field('model')} value={value.model} disabled={disabled} spellCheck={false} placeholder="Default" aria-invalid={!!error('model')} onChange={event => update(next => { next.harnesses[id].model = event.target.value.trim(); })} />
        </SettingRow>
        <SettingRow title="Effort" labelFor={field('effort')}>
          <Select id={field('effort')} value={value.effort} disabled={disabled} options={[{ value: '', label: 'Default' }, ...EFFORTS[id].map(effort => ({ value: effort, label: effort }))]} onChange={event => update(next => { next.harnesses[id].effort = event.target.value; })} />
        </SettingRow>
        <SettingRow title="Executable" description={error('binaryPath') ?? (detection?.path ? `Found at ${detection.path}. An absolute path here replaces the PATH lookup.` : 'An absolute path; empty finds it on PATH.')} labelFor={field('binaryPath')}>
          <TextField id={field('binaryPath')} value={value.binaryPath} disabled={disabled} spellCheck={false} placeholder={`PATH: ${id}`} aria-invalid={!!error('binaryPath')} onChange={event => update(next => { next.harnesses[id].binaryPath = event.target.value; })} />
        </SettingRow>
      </SettingList>
    </details>
  </SettingsSection>;
}

export default function CodeSettings({ active = true }: { active?: boolean }) {
  const route = useModuleRoute('/settings/code');
  const connection = useConnection();
  const [saved, setSaved] = useState<Settings>(), [draft, setDraft] = useState<Settings>();
  const [revision, setRevision] = useState(''), [errors, setErrors] = useState<Errors>({}), [error, setError] = useState(''), [stale, setStale] = useState(false);
  const [checking, setChecking] = useState(false);
  const status = useShared<HarnessView>('/harnesses');
  const dirty = !!draft && !!saved && settingsDraftSignature(draft) !== settingsDraftSignature(saved);
  const dirtyRef = useRef(dirty); dirtyRef.current = dirty;
  const revisionRef = useRef(revision); revisionRef.current = revision;
  const load = useCallback(async (force = false) => {
    try {
      const response = await route();
      const value = await readJson<Settings>(response);
      // With a draft open, keep the revision it was edited from: saving it then fails instead of overwriting.
      if (force || !dirtyRef.current) { setSaved(value); setRevision(response.headers.get('x-code-settings-revision') ?? ''); setDraft(value); setErrors({}); setStale(false); }
      else if (response.headers.get('x-code-settings-revision') !== revisionRef.current) setStale(true);
      setError('');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Code settings could not be loaded.'); }
  }, [route]);
  useEffect(() => { void load(); }, [load, connection]);
  useModuleEvent('settings', data => { if ((data as { revision?: string } | null)?.revision !== revisionRef.current) void load(); });
  const { saving } = useSettingsSection({
    dirty,
    save: async () => {
      if (!draft) return;
      const response = await route({ method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(draft) }, revision ? `/settings/code?base=${revision}` : '/settings/code');
      const body = await response.json().catch(() => null) as (Settings & { error?: string; code?: string; fields?: Errors }) | null;
      if (!response.ok) {
        if (body?.code === 'shard_settings_changed') { setStale(true); throw new Error('Code settings: not saved, they changed elsewhere. Reload them, then save again.'); }
        if (body?.fields) setErrors(body.fields);
        throw new Error(`Code settings: ${body?.error ?? 'not saved. Try again.'}`);
      }
      setSaved(body!); setDraft(body!); setRevision(response.headers.get('x-code-settings-revision') ?? ''); setErrors({}); setStale(false); void status.refresh();
    },
    discard: () => { setDraft(saved); setErrors({}); },
  });
  if (!draft) return <p role={error ? 'alert' : 'status'} className={error ? 'settings-error' : 'settings-description'}>{error || 'Loading Code settings…'}{error && <Button variant="ghost" onClick={() => void load(true)}>Try again</Button>}</p>;
  const disabled = saving || !active;
  const update = (change: (value: Settings) => void) => setDraft(current => { if (!current) return current; const next = structuredClone(current); change(next); return next; });
  const view = status.value;
  const recheck = async () => { setChecking(true); try { const response = await route(undefined, '/harnesses?refresh=1'); await readJson(response); await status.refresh(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setChecking(false); } };
  const defaults = [{ value: 'auto', label: 'Automatic (first ready: Claude Code, Codex, pi)' }, { value: 'none', label: 'None — Geode codes directly' },
    ...HARNESS_ORDER.map(id => ({ value: id, label: `${HARNESS_LABELS[id]}${view && !view.detections[id]?.usable ? ' (not ready)' : ''}`, disabled: !draft.harnesses[id].enabled }))];
  return <div className="code-mode-settings">
    {error && <Notice tone="error">{error}</Notice>}
    {stale && <Notice tone="warn" title="Changed elsewhere" actions={<Button onClick={() => void load(true)}>Reload</Button>}>These settings were saved somewhere else after you started editing.</Notice>}
    {Object.keys(errors).length > 0 && <Notice tone="error">Some Code settings need attention: {Object.values(errors)[0]}</Notice>}
    <SettingsSection id="code-delegation" title="Delegation" description="Code chats hand substantial changes to a coding harness on your own plan; quick edits and questions stay in the chat." aside={<Button variant="ghost" busy={checking} onClick={() => void recheck()}>Check again</Button>}>
      <SettingList>
        <SettingRow title="Default harness" description={errors.defaultHarness ?? 'Used unless you name one in a message, for example “use Codex for this”.'} labelFor="code-default-harness">
          <Select id="code-default-harness" value={draft.defaultHarness} disabled={disabled} options={defaults} aria-invalid={!!errors.defaultHarness} onChange={event => update(next => { next.defaultHarness = event.target.value as Settings['defaultHarness']; })} />
        </SettingRow>
      </SettingList>
    </SettingsSection>
    {HARNESS_ORDER.map(id => <HarnessBlock key={id} id={id} draft={draft} errors={errors} disabled={disabled} status={view} update={update} />)}
    <SettingsSection id="code-worktrees" title="Worktrees" description="A worktree gives a delegation its own folder and branch, so several can run at once.">
      <SettingList>
        <SettingRow title="Worktree by default" description="Start each delegation in a new worktree unless asked otherwise." control="compact">
          <Switch label="Worktree by default" checked={draft.worktrees.byDefault} disabled={disabled} onChange={checked => update(next => { next.worktrees.byDefault = checked; })} />
        </SettingRow>
        <SettingRow title="Location" description={errors['worktrees.location'] ?? 'An absolute folder; empty places them beside the repository in <repo>-worktrees.'} labelFor="code-worktree-location">
          <TextField id="code-worktree-location" value={draft.worktrees.location} disabled={disabled} spellCheck={false} placeholder="Beside the repository" aria-invalid={!!errors['worktrees.location']} onChange={event => update(next => { next.worktrees.location = event.target.value; })} />
        </SettingRow>
        <SettingRow title="Branch prefix" description={errors['worktrees.branchPrefix'] ?? 'New worktree branches start with this, for example geode/.'} labelFor="code-branch-prefix">
          <TextField id="code-branch-prefix" value={draft.worktrees.branchPrefix} disabled={disabled} spellCheck={false} aria-invalid={!!errors['worktrees.branchPrefix']} onChange={event => update(next => { next.worktrees.branchPrefix = event.target.value; })} />
        </SettingRow>
        <SettingRow title="Clean up merged worktrees" description="After a delegation, remove clean Code Mode worktrees whose branch is merged, and records of deleted folders. Changed, locked and unmerged ones are kept." control="compact">
          <Switch label="Clean up merged worktrees" checked={draft.worktrees.autoCleanup} disabled={disabled} onChange={checked => update(next => { next.worktrees.autoCleanup = checked; })} />
        </SettingRow>
      </SettingList>
    </SettingsSection>
    <SettingsSection id="code-indicators" title="Indicators" description="Shown in the composer in code view.">
      <SettingList>{INDICATORS.map(item => <SettingRow key={item.key} title={item.title} description={item.description} control="compact">
        <Switch label={`${item.title} indicator`} checked={draft.indicators[item.key]} disabled={disabled} onChange={checked => update(next => { next.indicators[item.key] = checked; })} />
      </SettingRow>)}</SettingList>
    </SettingsSection>
    <SettingsSection id="code-usage" title="Plan usage" description="Each harness’s own rate-limit reports. A Claude Code delegation stops if it would start using extra paid usage.">
      {view ? <UsageList view={view} /> : <p className="settings-description">Checking harnesses…</p>}
    </SettingsSection>
  </div>;
}
