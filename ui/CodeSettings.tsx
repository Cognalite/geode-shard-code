// Code settings (D5): a harness rail with the selected harness's options beside it, then the
// orchestrator, worktrees and composer indicators. It joins the Shard popup's shared Save/Discard;
// saves name the revision they edited, and values saved elsewhere are reloaded unless there is a
// draft, which then offers Reload instead of overwriting them.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Badge, Button, Notice, Select, SettingList, SettingRow, SettingsSection, Switch, TextField, settingsDraftSignature, useConnection, useModuleEvent, useModuleRoute, useSettingsSection, type BadgeTone } from '@geode/ui';
import { EFFORTS, PERMISSION_PROFILES } from '../server/harness/types';
import { HarnessGlyph } from './icons';
import { HarnessUsage } from './panels';
import { readJson, useShared } from './store';
import { HARNESS_LABELS, HARNESS_ORDER, type CodeSettings as Settings, type Detection, type HarnessId, type HarnessView } from './types';

const MAX_INSTRUCTIONS = 8_000;
const CUSTOM = '(custom)'; // never a valid model id
const EFFORT_LABELS: Record<string, string> = { off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };
const PROFILE_LABELS: Record<HarnessId, Record<string, string>> = {
  claude: { bypassPermissions: 'Full access', acceptEdits: 'Accept edits, deny other prompts', plan: 'Plan only, no edits' },
  codex: { full: 'Full access, no sandbox', 'workspace-write': 'Sandbox: write in the folder', 'read-only': 'Sandbox: read only' },
  agy: { 'dangerously-skip-permissions': 'Full access', 'accept-edits': 'Accept edits only', plan: 'Plan only, no edits' },
  pi: { unrestricted: 'Unrestricted', 'read-only': 'Read-only tools' },
};
const profiles = (id: HarnessId) => PERMISSION_PROFILES[id].map((value, index) => ({ value, label: `${PROFILE_LABELS[id][value] ?? value}${index ? '' : ' (default)'}` }));
const INDICATORS: { key: keyof Settings['indicators']; title: string; description: string }[] = [
  { key: 'branch', title: 'Branch', description: 'Current branch and ahead/behind; opens branches and worktrees.' },
  { key: 'changes', title: 'Changes', description: 'Changed-file count; opens the diff by file with Commit.' },
  { key: 'delegations', title: 'Delegations', description: 'Running and recent delegations in this chat, with Stop.' },
  { key: 'usage', title: 'Plan usage', description: 'The busiest plan window any harness reports.' },
];

type Errors = Record<string, string>;
type Update = (change: (value: Settings) => void) => void;

/** The rail's one-line state: ready (with version), off, or what is missing. */
function harnessState(detection: Detection | undefined, enabled: boolean): { tone: BadgeTone; label: string } {
  if (!detection) return { tone: 'neutral', label: 'Checking…' };
  if (detection.usable) return enabled ? { tone: 'success', label: `Ready${detection.version ? ` · ${detection.version}` : ''}` } : { tone: 'neutral', label: 'Off' };
  if (!detection.installed) return { tone: 'neutral', label: 'Not installed' };
  return { tone: 'warning', label: detection.auth.mode === 'signed-out' ? 'Not signed in' : 'Not ready' };
}

function signIn(detection: Detection): string {
  const { mode, detail } = detection.auth;
  if (mode === 'plan') return detail ? `${detail} plan` : 'Plan sign-in';
  return mode === 'api-key' ? 'API key' : mode === 'signed-in' ? 'Signed in' : '';
}

function HarnessDetail({ id, draft, errors, disabled, view, update }: { id: HarnessId; draft: Settings; errors: Errors; disabled: boolean; view?: HarnessView; update: Update }) {
  const value = draft.harnesses[id], detection = view?.detections[id], name = HARNESS_LABELS[id];
  const [customModel, setCustomModel] = useState(false);
  const field = (key: string) => `code-${id}-${key}`;
  const error = (key: string) => errors[`harnesses.${id}.${key}`];
  const models = detection?.models?.length ? detection.models : undefined;
  const custom = customModel || (value.model !== '' && !models?.includes(value.model));
  const state = harnessState(detection, value.enabled);
  const subtitle = detection ? [detection.version && `Version ${detection.version}`, signIn(detection)].filter(Boolean).join(' · ') : state.label;
  const modelHelp = models ? 'Harness default uses the model chosen in the harness itself.'
    : id === 'pi' ? 'Empty uses pi’s default model; provider/model picks a provider too.' : 'Empty uses the harness’s own default model.';
  const modelInput = (label?: string) => <TextField id={label ? undefined : field('model')} aria-label={label} value={value.model} disabled={disabled} spellCheck={false} placeholder={label ? 'Model ID' : 'Harness default'} aria-invalid={!!error('model')} onChange={event => update(next => { next.harnesses[id].model = event.target.value.trim(); })} />;
  return <div className="code-mode-harness-detail" role="tabpanel" id="code-harness-panel" aria-labelledby={`code-harness-tab-${id}`} data-harness={id}>
    <header className="code-mode-harness-head">
      <span className="code-mode-harness-icon" aria-hidden="true"><HarnessGlyph id={id} /></span>
      <div className="code-mode-harness-title">
        <h4>{name}</h4>
        {subtitle && <p>{subtitle}</p>}
      </div>
      {detection?.usable && <Switch label={`Use ${name}`} checked={value.enabled} disabled={disabled} onChange={checked => update(next => { next.harnesses[id].enabled = checked; })} />}
    </header>
    {detection && !detection.usable && <Notice tone="warn" title={state.label}>{`${detection.problem ?? `${name} is not available.`}${detection.installed ? '' : ' Install it, or set its executable path below.'}`}</Notice>}
    <SettingList>
      <SettingRow title="Preferred model" description={error('model') ?? modelHelp} labelFor={field('model')}>
        {models ? <>
          <Select id={field('model')} value={custom ? CUSTOM : value.model} disabled={disabled} aria-invalid={!!error('model')}
            options={[{ value: '', label: 'Harness default' }, ...models.map(model => ({ value: model, label: model })), { value: CUSTOM, label: 'Custom model ID…' }]}
            onChange={event => { const chosen = event.target.value; setCustomModel(chosen === CUSTOM); if (chosen !== CUSTOM) update(next => { next.harnesses[id].model = chosen; }); }} />
          {custom && modelInput(`${name} custom model ID`)}
        </> : modelInput()}
      </SettingRow>
      <SettingRow title="Effort" description={error('effort') ?? 'Default leaves the harness’s own setting.'} labelFor={field('effort')}>
        <Select id={field('effort')} value={value.effort} disabled={disabled} aria-invalid={!!error('effort')} options={[{ value: '', label: 'Default' }, ...EFFORTS[id].map(effort => ({ value: effort, label: EFFORT_LABELS[effort] ?? effort }))]} onChange={event => update(next => { next.harnesses[id].effort = event.target.value; })} />
      </SettingRow>
      <SettingRow title="Permissions" description={error('permission') ?? 'Its approval prompts are never shown; anything the profile does not allow is denied.'} labelFor={field('permission')}>
        <Select id={field('permission')} value={value.permission} disabled={disabled} aria-invalid={!!error('permission')} options={profiles(id)} onChange={event => update(next => { next.harnesses[id].permission = event.target.value; })} />
      </SettingRow>
      {id === 'codex' && draft.harnesses.codex.permission === 'workspace-write' && <SettingRow title="Network access in the sandbox" description="Lets commands in the write-in-the-folder sandbox reach the network." control="compact">
        <Switch label="Codex network access" checked={draft.harnesses.codex.network} disabled={disabled} onChange={checked => update(next => { next.harnesses.codex.network = checked; })} />
      </SettingRow>}
      <SettingRow title="Executable" description={error('binaryPath') ?? (!value.binaryPath && detection?.path ? `Found on PATH at ${detection.path}. An absolute path here replaces it.` : 'An absolute path; empty looks it up on PATH.')} labelFor={field('binaryPath')}>
        <TextField id={field('binaryPath')} value={value.binaryPath} disabled={disabled} spellCheck={false} placeholder={`PATH: ${id}`} aria-invalid={!!error('binaryPath')} onChange={event => update(next => { next.harnesses[id].binaryPath = event.target.value; })} />
      </SettingRow>
    </SettingList>
    {!!view?.usage[id]?.reports.length && <section className="code-mode-harness-usage" aria-label={`${name} plan usage`}>
      <h5>Plan usage</h5>
      <HarnessUsage entry={view.usage[id]} />
    </section>}
  </div>;
}

function Harnesses({ draft, errors, disabled, view, update }: { draft: Settings; errors: Errors; disabled: boolean; view?: HarnessView; update: Update }) {
  const [selected, setSelected] = useState<HarnessId>('claude');
  // A save that fails on another harness's field shows that harness.
  useEffect(() => {
    const failing = HARNESS_ORDER.find(id => Object.keys(errors).some(key => key.startsWith(`harnesses.${id}.`)));
    if (failing) setSelected(failing);
  }, [errors]);
  const move = (event: KeyboardEvent) => {
    const index = HARNESS_ORDER.indexOf(selected), last = HARNESS_ORDER.length - 1;
    const next = { ArrowDown: index + 1, ArrowRight: index + 1, ArrowUp: index - 1, ArrowLeft: index - 1, Home: 0, End: last }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const id = HARNESS_ORDER[(next + last + 1) % (last + 1)]!;
    setSelected(id);
    document.getElementById(`code-harness-tab-${id}`)?.focus();
  };
  return <div className="code-mode-harnesses">
    <div className="code-mode-rail" role="tablist" aria-label="Harnesses" aria-orientation="vertical" onKeyDown={move}>
      {HARNESS_ORDER.map(id => {
        const state = harnessState(view?.detections[id], draft.harnesses[id].enabled);
        return <button key={id} type="button" role="tab" id={`code-harness-tab-${id}`} aria-selected={selected === id} aria-controls="code-harness-panel" tabIndex={selected === id ? 0 : -1} data-harness={id} className="code-mode-rail-item" onClick={() => setSelected(id)}>
          <span className="code-mode-harness-icon" aria-hidden="true"><HarnessGlyph id={id} /></span>
          <span className="code-mode-rail-text"><strong>{HARNESS_LABELS[id]}</strong><Badge tone={state.tone} dot>{state.label}</Badge></span>
        </button>;
      })}
    </div>
    <HarnessDetail key={selected} id={selected} draft={draft} errors={errors} disabled={disabled} view={view} update={update} />
  </div>;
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
  const update: Update = change => setDraft(current => { if (!current) return current; const next = structuredClone(current); change(next); return next; });
  const view = status.value;
  const recheck = async () => { setChecking(true); try { const response = await route(undefined, '/harnesses?refresh=1'); await readJson(response); await status.refresh(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setChecking(false); } };
  const defaults = [{ value: 'auto', label: 'Automatic' }, { value: 'none', label: 'None — Geode codes directly' },
    ...HARNESS_ORDER.map(id => ({ value: id, label: `${HARNESS_LABELS[id]}${!draft.harnesses[id].enabled ? ' (off)' : view && !view.detections[id]?.usable ? ' (not ready)' : ''}`, disabled: !draft.harnesses[id].enabled }))];
  const length = draft.instructions.length;
  return <div className="code-mode-settings">
    {error && <Notice tone="error">{error}</Notice>}
    {stale && <Notice tone="warn" title="Changed elsewhere" actions={<Button onClick={() => void load(true)}>Reload</Button>}>These settings were saved somewhere else after you started editing.</Notice>}
    {Object.keys(errors).length > 0 && <Notice tone="error">Some Code settings need attention: {Object.values(errors)[0]}</Notice>}
    <SettingsSection id="code-harnesses" title="Harnesses" description="The coding CLIs code chats delegate to; any sign-in a CLI accepts works." className="code-mode-harness-section"
      aside={<Button variant="ghost" busy={checking} onClick={() => void recheck()}>Check again</Button>}>
      <Harnesses draft={draft} errors={errors} disabled={disabled} view={view} update={update} />
    </SettingsSection>
    <SettingsSection id="code-orchestrator" title="Orchestrator" description="How Geode hands work to the harnesses in code chats.">
      <SettingList>
        <SettingRow title="Default harness" description={errors.defaultHarness ?? 'Automatic uses the first enabled, ready harness in the order above. A harness named in a message wins.'} labelFor="code-default-harness">
          <Select id="code-default-harness" value={draft.defaultHarness} disabled={disabled} options={defaults} aria-invalid={!!errors.defaultHarness} onChange={event => update(next => { next.defaultHarness = event.target.value as Settings['defaultHarness']; })} />
        </SettingRow>
        <SettingRow title="Additional instructions" control="block" labelFor="code-instructions"
          description={errors.instructions ?? 'Guides how Geode delegates: which harness, model and effort to pick for which work. Code chats get it with every turn; other chats never see it.'}>
          <TextField multiline id="code-instructions" rows={4} value={draft.instructions} disabled={disabled} aria-invalid={!!errors.instructions || length > MAX_INSTRUCTIONS} aria-describedby="code-instructions-count"
            placeholder="Example: Use Codex with gpt-6-astra for major tasks, and Claude Code with opus-5.5 for minor tasks."
            onChange={event => update(next => { next.instructions = event.target.value; })} />
          <span id="code-instructions-count" className="code-mode-count" data-over={length > MAX_INSTRUCTIONS || undefined}>{length.toLocaleString('en-US')} / {MAX_INSTRUCTIONS.toLocaleString('en-US')}</span>
        </SettingRow>
      </SettingList>
    </SettingsSection>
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
    <SettingsSection id="code-indicators" title="Composer indicators" description="Shown above the composer in code chats.">
      <SettingList>{INDICATORS.map(item => <SettingRow key={item.key} title={item.title} description={item.description} control="compact">
        <Switch label={`${item.title} indicator`} checked={draft.indicators[item.key]} disabled={disabled} onChange={checked => update(next => { next.indicators[item.key] = checked; })} />
      </SettingRow>)}</SettingList>
    </SettingsSection>
  </div>;
}
