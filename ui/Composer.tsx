import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent } from 'react';
import { Button, Icon, IconButton, Notice, SegmentedControl, SettingsIcon, Spinner, TextField, useClient, useModuleUpload, useShardSettings, type SkillSummary } from '@geode/ui';
import { HARNESS_NAMES, type AttachmentRef, type QueuedMessageRecord, type SlashItem, type ThreadRecord } from '../shared/types';
import { codeSlashSuggestions, hasSelectedSkillMarker, parseLocalCodeCommand, type CodeSuggestion } from './commands';
import Dropdown from './Dropdown';
import { errorMessage } from './format';
import { DownIcon, PaperclipIcon, UpIcon } from './icons';
import CodeModelPicker, { type StagedCliSwitch } from './ModelPicker';
import { moveQueued } from './state';
import {
  call, createThreadFromDraft, deleteQueued, editQueued, forkThread, newThread, renameThread, reorderQueued, reportError, selectThread, sendMessage, stageAttachment, stopThread,
  updateDraft, updateThreadConfig, useCodeStore, type ThreadDraft,
} from './store';

interface Chip { key: string; name: string; blobKey?: string; ref?: AttachmentRef; uploading: boolean; error?: string }

const texts = new Map<string, string>();
const safeName = (name: string) => name.replace(/[^\w.-]+/g, '_').slice(-80) || 'file';

function SuggestionName({ text, match }: { text: string; match?: readonly [number, number] }) {
  if (!match || match[1] <= match[0]) return <span className="suggestion-name">{text}</span>;
  return <span className="suggestion-name">{text.slice(0, match[0])}<mark>{text.slice(match[0], match[1])}</mark>{text.slice(match[1])}</span>;
}

function QueueStrip({ threadId, queue }: { threadId: string; queue: QueuedMessageRecord[] }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [value, setValue] = useState('');
  if (!queue.length) return null;
  const commit = (id: string) => { setEditing(null); if (value.trim()) void editQueued(threadId, id, value.trim()); };
  return <section className="cm-queue" aria-label={`Queued messages (${queue.length})`}>
    <p className="cm-queue-title">Queued · sent after the current turn</p>
    <ol>
      {queue.map((item, index) => <li key={item.id} className="cm-queue-item">
        {editing === item.id
          ? <TextField aria-label="Edit queued message" autoFocus value={value} onChange={e => setValue(e.target.value)} onBlur={() => commit(item.id)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commit(item.id); } if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEditing(null); } }} />
          : <button type="button" className="cm-queue-text" title="Edit" onClick={() => { setValue(item.text); setEditing(item.id); }}>{item.text}{item.attachments.length ? ` · ${item.attachments.length} attached` : ''}</button>}
        <span className="cm-queue-actions">
          <IconButton label="Move up" icon={<UpIcon />} disabled={index === 0} onClick={() => void reorderQueued(threadId, moveQueued(queue, item.id, -1))} />
          <IconButton label="Move down" icon={<DownIcon />} disabled={index === queue.length - 1} onClick={() => void reorderQueued(threadId, moveQueued(queue, item.id, 1))} />
          <IconButton label="Remove queued message" icon={<Icon name="close" />} onClick={() => void deleteQueued(threadId, item.id)} />
        </span>
      </li>)}
    </ol>
  </section>;
}

export interface ComposerProps { thread: ThreadRecord | null; draft: ThreadDraft | null; queue: QueuedMessageRecord[] }

export default function Composer({ thread, draft, queue }: ComposerProps) {
  const { data } = useCodeStore();
  const client = useClient();
  const { upload } = useModuleUpload();
  const openSettings = useShardSettings();
  const textKey = thread?.id ?? 'draft';
  const [text, setTextState] = useState(() => texts.get(textKey) ?? '');
  const [chips, setChips] = useState<Chip[]>([]);
  const [stagedSwitch, setStagedSwitch] = useState<StagedCliSwitch | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [focused, setFocused] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [activeSuggestionIndex, setActiveSuggestionIndex] = useState(0);
  const [serverSlashItems, setServerSlashItems] = useState<SlashItem[]>([]);
  const [geodeSkills, setGeodeSkills] = useState<SkillSummary[]>([]);
  const [slashLoading, setSlashLoading] = useState(false);
  const [slashError, setSlashError] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const suggestionsRef = useRef<HTMLDivElement>(null);
  const caretToEnd = useRef(false);
  const setText = (value: string) => { setTextState(value); if (value) texts.set(textKey, value); else texts.delete(textKey); };

  const config = thread ?? draft;
  const activeSwitch = thread && stagedSwitch && stagedSwitch.harness !== thread.harness ? stagedSwitch : null;
  const harness = activeSwitch ? activeSwitch.harness : config?.harness ?? 'claude';
  const project = data.projects.find(e => e.id === (thread?.projectId ?? draft?.projectId));
  const folder = thread?.cwd ?? project?.path ?? '';

  const slash = useMemo(
    () => codeSlashSuggestions({ text, serverItems: serverSlashItems, geodeSkills }),
    [text, serverSlashItems, geodeSkills],
  );
  const slashItems = slash.items;
  const shouldLoadSlash = !!config && focused && !slashDismissed && slash.mode !== 'none';
  const skillMode = slash.mode === 'skills';
  const showSlash = shouldLoadSlash && (slashItems.length > 0 || (skillMode && !hasSelectedSkillMarker(text, serverSlashItems, geodeSkills)));
  const activeSuggestion = slashItems[activeSuggestionIndex];

  useEffect(() => { setStagedSwitch(null); setSlashDismissed(false); setActiveSuggestionIndex(0); }, [thread?.id, thread?.harness]);
  useEffect(() => {
    if (!shouldLoadSlash) { setSlashLoading(false); return; }
    let live = true;
    setSlashLoading(true); setSlashError('');
    const cmdParams = new URLSearchParams({ harness });
    if (thread) cmdParams.set('threadId', thread.id);
    else if (project) cmdParams.set('projectId', project.id);
    const loadCmds = call<{ items: SlashItem[] }>(`/commands?${cmdParams.toString()}`).then(r => r.items, () => [] as SlashItem[]);
    const loadSkills = client.skills({ mode: 'manual' }).catch(() => {
      if (live) setSlashError('Skills are unavailable right now.');
      return [] as SkillSummary[];
    });
    void Promise.all([loadCmds, loadSkills]).then(([items, skills]) => {
      if (!live) return;
      setServerSlashItems(items);
      setGeodeSkills(skills);
    }).finally(() => { if (live) setSlashLoading(false); });
    return () => { live = false; };
  }, [shouldLoadSlash, harness, thread?.id, project?.id, folder, client]);
  useEffect(() => { if (activeSuggestionIndex >= slashItems.length) setActiveSuggestionIndex(0); }, [activeSuggestionIndex, slashItems.length]);
  useLayoutEffect(() => {
    if (showSlash) suggestionsRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }, [activeSuggestion?.key, showSlash]);
  useLayoutEffect(() => {
    if (!caretToEnd.current) return;
    caretToEnd.current = false;
    const input = textareaRef.current;
    if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
  });
  useLayoutEffect(() => {
    const input = textareaRef.current;
    if (!input) return;
    input.style.height = '0px';
    input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
  }, [text]);

  if (!config) return null;
  const detection = data.harnesses.find(e => e.id === harness);
  const running = thread?.status === 'running';
  const uploading = chips.some(c => c.uploading);

  const selectSuggestion = (item: CodeSuggestion) => {
    setText(item.insert);
    setSlashDismissed(item.insert !== '/skill ');
    setActiveSuggestionIndex(0);
    caretToEnd.current = true;
  };

  const addFiles = (files: FileList | File[]) => {
    for (const file of Array.from(files)) {
      const key = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setChips(c => [...c, { key, name: file.name, uploading: true }]);
      const patch = (change: Partial<Chip>) => setChips(c => c.map(chip => (chip.key === key ? { ...chip, ...change } : chip)));
      void (async () => {
        try {
          const meta = await upload(file, `code-attachments/${key}-${safeName(file.name)}`);
          const ref = thread ? await stageAttachment(thread.id, meta.key, file.name) : undefined;
          patch({ blobKey: meta.key, ref, uploading: false });
        } catch (reason) { patch({ uploading: false, error: reason instanceof Error ? reason.message : 'Upload failed' }); }
      })();
    }
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const message = text.trim();
    const ready = chips.filter(c => !c.error);
    if ((!message && !ready.length) || busy || uploading) return;

    const localCmd = !ready.length ? parseLocalCodeCommand(message) : undefined;
    if (localCmd) {
      setError('');
      if (localCmd.id === 'new') { setText(''); newThread(thread?.projectId ?? draft?.projectId ?? null); return; }
      if (localCmd.id === 'settings') { setText(''); openSettings(); return; }
      if (localCmd.id === 'fork') {
        if (!thread) { setError('Send a message first before forking this thread.'); return; }
        setBusy(true);
        try { await forkThread(thread.id); setText(''); }
        catch (reason) { setError(errorMessage(reason)); }
        finally { setBusy(false); }
        return;
      }
      if (localCmd.id === 'rename') {
        if (!thread) { setError('Send a message first before renaming this thread.'); return; }
        if (!localCmd.args) { setError('Usage: /rename <new title>'); return; }
        setBusy(true);
        try { await renameThread(thread.id, localCmd.args); setText(''); }
        catch (reason) { setError(errorMessage(reason)); }
        finally { setBusy(false); }
        return;
      }
    }

    setBusy(true); setError('');
    let target = thread;
    try {
      if (!target && draft) target = await createThreadFromDraft(draft, false);
      if (!target) return;
      const refs = await Promise.all(ready.map(c => c.ref ?? stageAttachment(target!.id, c.blobKey!, c.name)));
      await sendMessage(target.id, message, refs, 'auto', activeSwitch ?? undefined);
      setText(''); setChips([]); setStagedSwitch(null); texts.delete(target.id);
    } catch (reason) {
      if (target && !thread) { texts.set(target.id, message); reportError(reason); }
      else setError(errorMessage(reason));
    } finally {
      setBusy(false);
      if (target && !thread) selectThread(target.id);
    }
  };

  const keys = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (showSlash && !e.shiftKey) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setSlashDismissed(true); return; }
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && slashItems.length) {
        e.preventDefault();
        setActiveSuggestionIndex(cur => (cur + (e.key === 'ArrowDown' ? 1 : -1) + slashItems.length) % slashItems.length);
        return;
      }
      if (e.key === 'Tab' && activeSuggestion) { e.preventDefault(); selectSuggestion(activeSuggestion); return; }
      if (e.key === 'Enter' && activeSuggestion && activeSuggestion.insert.trim() !== text.trim()) {
        e.preventDefault(); selectSuggestion(activeSuggestion); return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void submit(); }
  };
  const onDrop = (e: DragEvent) => { if (e.dataTransfer.files.length) { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); } };
  const onPaste = (e: ClipboardEvent) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); } };
  const setConfig = (patch: { model?: string; effort?: string }) => { if (thread) void updateThreadConfig(thread.id, patch); else updateDraft(patch); };
  const canSend = !busy && !uploading && (!!text.trim() || chips.some(c => !c.error));
  const sendLabel = running ? (detection?.supportsSteer ? 'Steer' : 'Queue') : 'Send';
  const cliName = HARNESS_NAMES[harness];

  return <div className="cm-composer-wrap">
    {thread && <QueueStrip threadId={thread.id} queue={queue} />}
    <form className="cm-composer" data-dragging={dragging || undefined} onSubmit={e => void submit(e)}
      onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={() => setDragging(false)} onDrop={onDrop}>
      {chips.length > 0 && <ul className="cm-chips" aria-label="Attachments">
        {chips.map(chip => <li key={chip.key} className="cm-chip" data-error={chip.error ? true : undefined} title={chip.error ?? chip.name}>
          {chip.uploading ? <Spinner size="small" label="Uploading" /> : <PaperclipIcon />}
          <span>{chip.name}</span>
          <button type="button" aria-label={`Remove ${chip.name}`} onClick={() => setChips(c => c.filter(e => e.key !== chip.key))}><Icon name="close" /></button>
        </li>)}
      </ul>}
      {showSlash && (
        <div ref={suggestionsRef} id="code-commands" data-part="composer.suggestions" data-testid="code-slash-menu"
          className="suggestion-menu command-suggestions" data-protected-occluder="" role="listbox" aria-label="Code commands and skills">
          {slashItems.map((item, index) => {
            const selected = activeSuggestionIndex === index;
            return <button key={item.key} id={`code-command-${index}`} type="button" role="option" aria-selected={selected} tabIndex={-1}
              data-part="composer.suggestion" data-state={selected ? 'selected' : undefined} className="suggestion-row"
              onMouseDown={e => e.preventDefault()} onClick={() => selectSuggestion(item)}>
              <span className="suggestion-line">
                <SuggestionName text={item.name} match={item.match} />
                <span className="suggestion-description">{item.description}</span>
              </span>
              {selected && item.detail && <span className="suggestion-detail">{item.detail}</span>}
            </button>;
          })}
          {skillMode && slashItems.length === 0 && (
            <p className="suggestion-note" role="status">{slashLoading ? 'Loading skills…' : slashError || 'No matching skills.'}</p>
          )}
        </div>
      )}
      <div className="cm-composer-bar">
        <IconButton className="cm-attach-btn" label="Attach files" icon={<Icon name="plus" />} onClick={() => fileInput.current?.click()} />
        <input ref={fileInput} type="file" multiple hidden onChange={e => { if (e.target.files) addFiles(e.target.files); e.target.value = ''; }} />
        <textarea ref={textareaRef} className="cm-input" aria-label={`Message ${cliName}`} rows={1} value={text} disabled={busy}
          aria-autocomplete="list" aria-haspopup="listbox" aria-expanded={showSlash}
          aria-controls={showSlash ? 'code-commands' : undefined}
          aria-activedescendant={showSlash && activeSuggestion ? `code-command-${activeSuggestionIndex}` : undefined}
          placeholder={running ? `Steer ${cliName} or queue a follow-up…` : activeSwitch ? `Message ${cliName} (switches CLI on send)…` : `Message ${cliName}…`}
          onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
          onChange={e => { setText(e.target.value); setSlashDismissed(false); setActiveSuggestionIndex(0); }}
          onKeyDown={keys} onPaste={onPaste} />
        <div className="cm-composer-foot">
          <CodeModelPicker thread={thread} draft={draft} stagedSwitch={activeSwitch} harnesses={data.harnesses} settings={data.settings} running={running}
            onSelectDraft={updateDraft} onUpdateThread={setConfig} onStageSwitch={setStagedSwitch} />
          {running && thread && (
            <button type="button" className="cm-action cm-stop" aria-label="Stop" title="Stop" onClick={() => void stopThread(thread.id)}><Icon name="stop" /></button>
          )}
          {(!running || !thread || canSend) && (
            <button type="submit" className={`cm-action cm-send${running && thread ? ' cm-send-pill' : ''}`} aria-label={sendLabel} title={sendLabel} disabled={!canSend}>
              {busy ? <Spinner size="small" /> : <><Icon name="send" />{running && thread && <span>{sendLabel}</span>}</>}
            </button>
          )}
        </div>
      </div>
    </form>
    {draft && !thread && (project || data.projects.length > 0) && <div className="cm-composer-below">
      {data.projects.length > 0 && (
        <Dropdown compact align="start" label="Project folder" value={draft.projectId ?? ''} searchPlaceholder="Filter projects…"
          options={[
            { value: '', label: 'No project', description: 'Start a thread in Recents without binding a project folder.' },
            ...data.projects.map(e => ({ value: e.id, label: e.name, icon: <SettingsIcon name="folder" />, description: e.path })),
          ]}
          onChange={nextId => newThread(nextId || null)} />
      )}
      {project && <SegmentedControl label="Where the thread works" value={draft.worktree ? 'worktree' : 'local'}
        options={[{ value: 'local', label: 'Local' }, { value: 'worktree', label: 'Worktree' }]}
        onChange={next => updateDraft({ worktree: next === 'worktree' })} />}
      {project && draft.worktree && <span className="cm-composer-hint">New worktree from {project.defaultBranch ?? 'default branch'}</span>}
    </div>}
    {error && <Notice tone="error">{error}</Notice>}
    {detection && !detection.usable && <div className="cm-composer-status">
      <p className="cm-composer-hint cm-composer-hint-center">{cliName} is not ready: {detection.reason ?? (detection.installed ? 'not signed in' : 'not installed')}.</p>
      <Button variant="ghost" className="cm-inline-link-btn" onClick={openSettings}>Open Code settings</Button>
    </div>}
  </div>;
}
