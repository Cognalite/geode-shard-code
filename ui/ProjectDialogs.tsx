import { useEffect, useState } from 'react';
import { Button, Dialog, Field, FolderPicker, Notice, SegmentedControl, TextField, useClient } from '@geode/ui';
import type { HarnessId, ProjectRecord, ProjectSettingsOverrides } from '../shared/types';
import Dropdown, { cliDropdownOptions, effortDropdownOptions, modelDropdownOptions, reconcileModelEffort } from './Dropdown';
import { errorMessage } from './format';
import { effortsFor, modelFor, pickerModels } from './state';
import { addProject, cloneProject, getStore, newThread, updateProject } from './store';

type AddMode = 'folder' | 'clone';

export function AddProjectDialog({ open, onClose }: { open: boolean; onClose(): void }) {
  const client = useClient();
  const [mode, setMode] = useState<AddMode>('folder');
  const [url, setUrl] = useState('');
  const [parent, setParent] = useState('');
  const [pickParent, setPickParent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) { setMode('folder'); setUrl(''); setParent(''); setPickParent(false); setError(''); setBusy(false); }
  }, [open]);

  const run = async (task: () => Promise<ProjectRecord>) => {
    setBusy(true); setError('');
    try { newThread((await task()).id); onClose(); } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  };

  return <Dialog open={open} onClose={onClose} title="Add project" className="cm-dialog cm-add-project"
    actions={mode === 'clone' && !pickParent ? <>
      <Button variant="ghost" onClick={onClose}>Cancel</Button>
      <Button variant="primary" busy={busy} disabled={!url.trim() || !parent.trim()} onClick={() => void run(() => cloneProject(url.trim(), parent.trim()))}>Clone</Button>
    </> : undefined}>
    <div className="cm-add-mode">
      <SegmentedControl label="How to add the project" value={mode}
        onChange={next => { setMode(next); setPickParent(false); setError(''); }}
        options={[{ value: 'folder', label: 'Folder' }, { value: 'clone', label: 'Clone' }]} />
    </div>
    {error && <Notice tone="error">{error}</Notice>}
    {mode === 'folder' && <div className="cm-picker" aria-busy={busy}>
      <FolderPicker client={client} embedded confirmLabel="Add project" onSelect={path => void run(() => addProject(path))} onCancel={onClose} />
    </div>}
    {mode === 'clone' && (pickParent
      ? <div className="cm-picker"><FolderPicker client={client} embedded initialPath={parent} confirmLabel="Use this folder" onSelect={path => { setParent(path); setPickParent(false); }} onCancel={() => setPickParent(false)} /></div>
      : <div className="cm-form">
        <Field label="Repository URL"><TextField value={url} spellCheck={false} placeholder="https://github.com/owner/repo.git" onChange={e => setUrl(e.target.value)} /></Field>
        <Field label="Clone into">
          <div className="cm-inline">
            <TextField value={parent} spellCheck={false} placeholder="Choose a destination folder" onChange={e => setParent(e.target.value)} />
            <Button onClick={() => setPickParent(true)}>Browse…</Button>
          </div>
        </Field>
      </div>)}
  </Dialog>;
}

const INHERIT = '';

export function ProjectSettingsDialog({ project, onClose }: { project: ProjectRecord | null; onClose(): void }) {
  const [draft, setDraft] = useState<ProjectSettingsOverrides>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { if (project) { setDraft(project.settings ?? {}); setError(''); } }, [project]);
  if (!project) return null;

  const { settings, harnesses } = getStore().data;
  const cli: HarnessId | undefined = draft.defaultHarness && draft.defaultHarness !== 'auto' ? draft.defaultHarness : undefined;
  const detection = cli ? harnesses.find(e => e.id === cli) : undefined;
  const harnessSettings = cli ? settings?.harnesses[cli] : undefined;
  const models = cli ? pickerModels(detection, harnessSettings, draft.model || undefined) : [];
  const { efforts: cliEfforts } = cli ? effortsFor(cli, detection, modelFor(detection, harnessSettings, draft.model ?? harnessSettings?.model ?? '')) : { efforts: [] as string[] };
  const set = (patch: Partial<ProjectSettingsOverrides>) => setDraft(current => {
    const next: ProjectSettingsOverrides = { ...current, ...patch };
    for (const key of Object.keys(next) as (keyof ProjectSettingsOverrides)[]) if (next[key] === undefined || next[key] === INHERIT) delete next[key];
    return next;
  });
  const save = async () => {
    setBusy(true); setError('');
    try { await updateProject(project.id, { settings: draft }); onClose(); }
    catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  };

  return <Dialog open onClose={onClose} title="Project settings" eyebrow={project.name} className="cm-dialog"
    description="Overrides for new threads in this project. Empty fields use Code settings."
    actions={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} onClick={() => void save()}>Save</Button></>}>
    {error && <Notice tone="error">{error}</Notice>}
    <div className="cm-form">
      <Field label="Default CLI">
        <Dropdown label="Default CLI" align="start" value={draft.defaultHarness ?? INHERIT}
          options={cliDropdownOptions<NonNullable<ProjectSettingsOverrides['defaultHarness']> | ''>(harnesses, settings, {
            leading: [
              { value: INHERIT, label: 'Use Code settings', description: 'Inherit the global Default CLI.' },
              { value: 'auto', label: 'Automatic', description: 'Pick the first enabled, ready CLI.' },
            ],
            offDescription: 'Turned off in CLIs',
          })}
          onChange={value => set({ defaultHarness: value || undefined, model: undefined, effort: undefined })} />
      </Field>
      <Field label="Model" hint={cli ? undefined : 'Choose a default CLI to pick from its models.'}>
        {models.length
          ? <Dropdown label="Model" align="start" value={draft.model ?? INHERIT} searchPlaceholder="Filter models…" options={modelDropdownOptions(models)}
              onChange={chosen => {
                const nextModel = chosen || undefined;
                const reconciled = cli && draft.effort ? reconcileModelEffort(cli, detection, harnessSettings, nextModel ?? harnessSettings?.model ?? '', draft.effort) : draft.effort;
                set({ model: nextModel, ...(reconciled !== draft.effort ? { effort: reconciled || undefined } : {}) });
              }} />
          : <TextField value={draft.model ?? ''} spellCheck={false} placeholder="CLI default" onChange={e => set({ model: e.target.value.trim() || undefined })} />}
      </Field>
      {cli && cliEfforts.length > 0 && <Field label="Effort">
        <Dropdown label="Effort" align="start" value={draft.effort ?? INHERIT} options={effortDropdownOptions(cliEfforts, { emptyLabel: 'CLI default' })}
          onChange={value => set({ effort: value || undefined })} />
      </Field>}
    </div>
  </Dialog>;
}
