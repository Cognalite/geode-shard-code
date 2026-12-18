import { describe, expect, test } from 'bun:test';
import type {
  BootstrapPayload, CodeSettings, DelegationRecord, HarnessDetection, PendingRequestRecord, QueuedMessageRecord, SseEnvelope, ThreadRecord, TimelineEventRecord, TurnRecord,
} from '../shared/types';
import { barLengths, promptPreview, railPrompts, turnExchangeSize } from '../ui/prompt-rail';
import {
  allHarnessModels, applyBootstrap, applyDetail, applyEnvelope, badgeLabel, computeStatusBadge, editQueuedLocally, effortsFor, initialState,
  modelFor, modelLabel, moveQueued, pickerModels, readSidebarCollapse, readWorkspacePref, readWorkspaceWidth, reconcileEffort,
  reorderQueueLocally, settingsLoadOutcome, settingsSaveFailure, SIDEBAR_STORAGE_PREFIX, summarizeProjectThreads, threadDefaults,
  WORKSPACE_STORAGE_PREFIX, writeSidebarCollapse, writeWorkspacePref, writeWorkspaceWidth,
  type CodeClientState,
} from '../ui/state';

const harnessSettings = (permissionMode: 'supervised' | 'auto' = 'supervised') => ({ enabled: true, binaryPath: '', model: '', effort: '', permissionMode, env: {}, args: [] });
const settings: CodeSettings = {
  defaultHarness: 'auto',
  forwardConnectorsMcp: false,
  harnesses: { claude: harnessSettings(), codex: harnessSettings('auto'), agy: harnessSettings() },
  worktrees: { location: '', branchPrefix: 'geode/', autoCleanup: true },
};

const detection = (id: 'claude' | 'codex' | 'agy', usable: boolean): HarnessDetection => ({
  id, name: id, installed: usable, authenticated: usable, usable, models: [], efforts: [], supportedPermissionModes: [], supportsSteer: false, rateLimits: [], checkedAt: 0,
});

function thread(id: string, patch: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id, projectId: null, parentThreadId: null, title: id, harness: 'claude', model: '', effort: '', permissionMode: 'supervised', cwd: '/tmp', worktreePath: null, worktreeBranch: null,
    nativeSessionId: null, status: 'idle', unread: false, needsYou: false, settledAt: null, createdAt: 1, lastPromptAt: null, updatedAt: 1, ...patch,
  };
}

const turn = (id: string, seq: number, patch: Partial<TurnRecord> = {}): TurnRecord => ({
  id, threadId: 't1', seq, status: 'running', userText: 'hi', attachments: [], usage: null, startedAt: seq, finishedAt: null, error: null, ...patch,
});
const event = (id: string, seq: number, kind: TimelineEventRecord['kind'], payload: Record<string, unknown> = {}): TimelineEventRecord => ({
  id, threadId: 't1', turnId: 'u1', seq, kind, payload, createdAt: seq,
});
const queued = (id: string, seq: number, text = id): QueuedMessageRecord => ({ id, threadId: 't1', seq, text, attachments: [], createdAt: seq });
const envelope = (type: SseEnvelope['type'], data: unknown, threadId?: string): SseEnvelope => ({ type, data, at: 0, ...(threadId ? { threadId } : {}) });

function booted(): CodeClientState {
  const boot: BootstrapPayload = {
    projects: [], threads: [thread('t1')], settings, settingsRevision: 'r1', harnesses: [detection('claude', true)], statusBadge: { running: 0, needsYou: 0, unread: 0 },
  };
  const state = applyBootstrap(initialState(), boot);
  return applyDetail(state, { thread: thread('t1'), turns: [], events: [], pendingRequests: [], queue: [], delegations: [] });
}

const apply = (state: CodeClientState, ...envelopes: SseEnvelope[]) => envelopes.reduce((current, next) => applyEnvelope(current, next).state, state);

describe('bootstrap and threads', () => {
  test('bootstrap marks the store ready with settings, harnesses and badge', () => {
    const state = booted();
    expect(state.ready).toBe(true);
    expect(state.settingsRevision).toBe('r1');
    expect(state.threads.map(entry => entry.id)).toEqual(['t1']);
    expect(state.details.t1?.turns).toEqual([]);
  });

  test('thread upserts insert, update, order by latest prompt and ignore stale versions', () => {
    let state = apply(booted(), envelope('thread.upsert', thread('t2', { lastPromptAt: 50, updatedAt: 5 })));
    expect(state.threads.map(entry => entry.id)).toEqual(['t2', 't1']);
    state = apply(state, envelope('thread.upsert', thread('t2', { title: 'Renamed', lastPromptAt: 50, updatedAt: 6 })));
    expect(state.threads.find(entry => entry.id === 't2')?.title).toBe('Renamed');
    state = apply(state, envelope('thread.upsert', thread('t2', { title: 'Old', lastPromptAt: 50, updatedAt: 2 })));
    expect(state.threads.find(entry => entry.id === 't2')?.title).toBe('Renamed');
    state = apply(state, envelope('thread.delete', { id: 't1' }, 't1'));
    expect(state.threads.map(entry => entry.id)).toEqual(['t2']);
    expect(state.details.t1).toBeUndefined();
  });

  test('project delete keeps threads but moves them out of the project', () => {
    let state = apply(booted(), envelope('project.upsert', { id: 'p1', name: 'Repo', path: '/repo', defaultBranch: null, settings: {}, createdAt: 0, updatedAt: 0 }));
    state = apply(state, envelope('thread.upsert', thread('t3', { projectId: 'p1', updatedAt: 3 })));
    state = apply(state, envelope('project.delete', { id: 'p1' }));
    expect(state.projects).toEqual([]);
    expect(state.threads.find(entry => entry.id === 't3')?.projectId).toBeNull();
  });
});

describe('thread detail envelopes', () => {
  test('turns and events stream into the loaded detail in sequence order', () => {
    const state = apply(booted(),
      envelope('turn.upsert', turn('u1', 1), 't1'),
      envelope('event.append', event('e2', 2, 'text_delta', { text: 'lo' }), 't1'),
      envelope('event.append', event('e1', 1, 'text_delta', { text: 'hel' }), 't1'),
      envelope('turn.upsert', turn('u1', 1, { status: 'completed', usage: { input: 5, output: 2 } }), 't1'),
    );
    const detail = state.details.t1!;
    expect(detail.turns).toHaveLength(1);
    expect(detail.turns[0]!.status).toBe('completed');
    expect(detail.events.map(entry => entry.id)).toEqual(['e1', 'e2']);
  });

  test('envelopes for threads without a loaded detail are ignored', () => {
    const state = booted();
    expect(apply(state, envelope('event.append', event('x', 1, 'text'), 'other'))).toBe(state);
  });

  test('compaction asks the store to refetch the detail', () => {
    const result = applyEnvelope(booted(), envelope('events.compacted', { threadId: 't1', turnId: 'u1' }, 't1'));
    expect(result.needs).toEqual({ detail: 't1' });
    expect(applyEnvelope(booted(), envelope('events.compacted', { threadId: 'zz' }, 'zz')).needs).toBeUndefined();
  });

  test('requests upsert by id, keeping bubbled child copies apart', () => {
    const request = (patch: Partial<PendingRequestRecord>): PendingRequestRecord => ({
      id: 'r1', threadId: 't1', kind: 'approval', payload: {}, status: 'pending', response: null, createdAt: 1, resolvedAt: null, ...patch,
    });
    let state = apply(booted(),
      envelope('request.upsert', request({}), 't1'),
      envelope('request.upsert', request({ threadId: 'child', childThreadId: 'child', childTitle: 'Child' }), 't1'),
    );
    expect(state.details.t1!.pendingRequests).toHaveLength(2);
    state = apply(state, envelope('request.upsert', request({ status: 'resolved', response: { decision: 'allow_once' } }), 't1'));
    const own = state.details.t1!.pendingRequests.find(entry => !entry.childThreadId);
    expect(own?.status).toBe('resolved');
    expect(state.details.t1!.pendingRequests.find(entry => entry.childThreadId)?.childTitle).toBe('Child');
  });

  test('queue updates replace the queue in sequence order', () => {
    const state = apply(booted(), envelope('queue.updated', [queued('q2', 2), queued('q1', 1)], 't1'));
    expect(state.details.t1!.queue.map(entry => entry.id)).toEqual(['q1', 'q2']);
  });

  test('delegations upsert under their parent thread', () => {
    const delegation: DelegationRecord = {
      id: 'd1', parentThreadId: 't1', childThreadId: 'c1', title: 'Fix tests', harness: 'codex', model: '', isolation: 'shared', status: 'working', summary: null, createdAt: 1, finishedAt: null,
    };
    let state = apply(booted(), envelope('delegation.upsert', delegation, 't1'));
    state = apply(state, envelope('delegation.upsert', { ...delegation, status: 'result_available', summary: 'Done' }, 't1'));
    expect(state.details.t1!.delegations).toEqual([{ ...delegation, status: 'result_available', summary: 'Done' }]);
  });

  test('a loaded child thread detail stays live and survives a bootstrap that omits the child', () => {
    const child = thread('c1', { parentThreadId: 't1', title: 'Child' });
    let state = applyDetail(booted(), { thread: child, turns: [], events: [], pendingRequests: [], queue: [], delegations: [] });
    state = apply(state,
      envelope('turn.upsert', turn('cu1', 1, { threadId: 'c1' }), 'c1'),
      envelope('event.append', { ...event('ce1', 1, 'text', { text: 'hi' }), threadId: 'c1' }, 'c1'),
      envelope('request.upsert', { id: 'r1', threadId: 'c1', kind: 'approval', payload: {}, status: 'pending', response: null, createdAt: 1, resolvedAt: null }, 'c1'),
      envelope('queue.updated', [{ ...queued('q1', 1), threadId: 'c1' }], 'c1'),
      envelope('thread.upsert', { ...child, status: 'running', needsYou: true, updatedAt: 2 }, 'c1'),
    );
    const detail = state.details.c1!;
    expect([detail.turns.length, detail.events.length, detail.pendingRequests.length, detail.queue.length]).toEqual([1, 1, 1, 1]);
    expect(state.details.t1!.events).toEqual([]);
    state = applyBootstrap(state, { projects: [], threads: [thread('t1')], settings, settingsRevision: 'r2', harnesses: [], statusBadge: { running: 1, needsYou: 0, unread: 0 } });
    expect(state.threads.find(entry => entry.id === 'c1')).toMatchObject({ status: 'running', needsYou: true });
    expect(state.details.c1?.turns).toHaveLength(1);
  });
});

describe('settings, harnesses and badge', () => {
  test('settings updates carry the new revision', () => {
    const state = apply(booted(), envelope('settings.updated', { settings: { ...settings, forwardConnectorsMcp: true }, revision: 'r2' }));
    expect(state.settingsRevision).toBe('r2');
    expect(state.settings?.forwardConnectorsMcp).toBe(true);
  });

  test('harness lists replace detections; a bare signal asks for a refetch', () => {
    const replaced = apply(booted(), envelope('harnesses.updated', [detection('codex', true)]));
    expect(replaced.harnesses.map(entry => entry.id)).toEqual(['codex']);
    const signal = applyEnvelope(booted(), envelope('harnesses.updated', null));
    expect(signal.needs).toEqual({ harnesses: true });
    expect(signal.state.harnessesStale).toBe(true);
  });

  test('status badge follows status.updated and hello', () => {
    let state = apply(booted(), envelope('status.updated', { running: 1, needsYou: 2, unread: 0 }));
    expect(state.statusBadge).toEqual({ running: 1, needsYou: 2, unread: 0 });
    state = apply(state, envelope('hello', { statusBadge: { running: 0, needsYou: 0, unread: 3 } }));
    expect(state.statusBadge.unread).toBe(3);
    expect(badgeLabel(state.statusBadge)).toBe('Code: 3 unread');
    expect(badgeLabel({ running: 1, needsYou: 1, unread: 0 })).toBe('Code: 1 thread needs you, 1 running');
    expect(badgeLabel({ running: 0, needsYou: 0, unread: 0 })).toBeNull();
  });

  test('computed badge matches the server rules for children and settled threads', () => {
    expect(computeStatusBadge([
      thread('a', { status: 'running', needsYou: true }),
      thread('b', { unread: true }),
      thread('c', { unread: true, settledAt: 5 }),
      thread('d', { parentThreadId: 'a', status: 'running', needsYou: true, unread: true }),
    ])).toEqual({ running: 2, needsYou: 1, unread: 1 });
  });
});

describe('queue editing and reordering', () => {
  const queue = [queued('a', 1), queued('b', 2), queued('c', 3)];

  test('moves a message and clamps at the ends', () => {
    expect(moveQueued(queue, 'c', -1)).toEqual(['a', 'c', 'b']);
    expect(moveQueued(queue, 'a', -1)).toEqual(['a', 'b', 'c']);
    expect(moveQueued(queue, 'a', 5)).toEqual(['b', 'c', 'a']);
    expect(moveQueued(queue, 'missing', 1)).toEqual(['a', 'b', 'c']);
  });

  test('optimistic reorder re-sequences and keeps unknown entries last', () => {
    const next = reorderQueueLocally(queue, ['c', 'a']);
    expect(next.map(entry => [entry.id, entry.seq])).toEqual([['c', 1], ['a', 2], ['b', 3]]);
  });

  test('optimistic edit changes only the target text', () => {
    expect(editQueuedLocally(queue, 'b', 'new').map(entry => entry.text)).toEqual(['a', 'new', 'c']);
  });
});

describe('settings revision conflicts', () => {
  test('loads replace clean drafts and flag edited ones that moved on', () => {
    expect(settingsLoadOutcome({ dirty: false, editingRevision: 'r1', incomingRevision: 'r2' })).toBe('replace');
    expect(settingsLoadOutcome({ dirty: true, editingRevision: 'r1', incomingRevision: 'r2' })).toBe('stale');
    expect(settingsLoadOutcome({ dirty: true, editingRevision: 'r1', incomingRevision: 'r1' })).toBe('unchanged');
    expect(settingsLoadOutcome({ dirty: true, force: true, editingRevision: 'r1', incomingRevision: 'r2' })).toBe('replace');
  });

  test('save failures separate conflicts from field errors', () => {
    expect(settingsSaveFailure(409, { code: 'shard_settings_changed', error: 'changed' })).toEqual({
      conflict: true, fields: {}, message: 'Code settings: not saved, they changed elsewhere. Reload them, then save again.',
    });
    const invalid = settingsSaveFailure(400, { code: 'invalid_shard_settings', error: 'Code Mode settings are invalid.', errors: { defaultHarness: 'Choose one.' } });
    expect(invalid.conflict).toBe(false);
    expect(invalid.fields).toEqual({ defaultHarness: 'Choose one.' });
    expect(settingsSaveFailure(500, null).message).toBe('Code settings: not saved. Try again.');
  });
});

describe('new thread defaults', () => {
  test('automatic picks the first enabled ready CLI and keeps permissions native', () => {
    expect(threadDefaults(settings, [detection('claude', false), detection('codex', true)]).harness).toBe('codex');
    expect(threadDefaults(settings, [], null, 'codex').permissionMode).toBe('supervised');
    expect(threadDefaults({ ...settings, harnesses: { ...settings.harnesses, claude: harnessSettings('auto') } }, [], null, 'codex').permissionMode).toBe('supervised');
  });

  test('project overrides win for CLI/model while permissions stay per-CLI', () => {
    const project = { id: 'p', name: 'p', path: '/p', defaultBranch: null, createdAt: 0, updatedAt: 0, settings: { defaultHarness: 'agy' as const, model: 'm1', permissionMode: 'full-access' as const } };
    expect(threadDefaults(settings, [], project)).toEqual({ harness: 'agy', model: 'm1', effort: '', permissionMode: 'supervised' });
    expect(threadDefaults(settings, [], project, 'claude').model).toBe('');
  });
});

describe('model catalog, visibility and effort helpers', () => {
  const richDetection: HarnessDetection = {
    id: 'claude',
    name: 'Claude Code',
    installed: true,
    authenticated: true,
    usable: true,
    models: ['claude-opus-5-5', 'claude-haiku-4-5-20251001'],
    modelCatalog: [
      { id: 'claude-opus-5-5', name: 'Opus 5.5', description: 'Complex work', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], isDefault: true },
      { id: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', description: 'Fastest', efforts: [] },
    ],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportedPermissionModes: ['supervised', 'auto-accept-edits', 'auto', 'full-access'],
    supportsSteer: true,
    rateLimits: [],
    checkedAt: 0,
  };

  test('pickerModels filters disabled models, includes custom models, and keeps active hidden/unlisted selections', () => {
    const hs = { disabledModels: ['claude-opus-5-5'], customModels: ['my-custom'] };
    expect(pickerModels(richDetection, hs).map(m => m.id)).toEqual(['claude-haiku-4-5-20251001', 'my-custom']);
    const withHidden = pickerModels(richDetection, hs, 'claude-opus-5-5');
    expect(withHidden.find(m => m.id === 'claude-opus-5-5')).toMatchObject({ name: 'Opus 5.5', hidden: true });
    const withUnlisted = pickerModels(richDetection, hs, 'legacy-id');
    expect(withUnlisted.find(m => m.id === 'legacy-id')).toMatchObject({ name: 'legacy-id', unlisted: true });
    expect(allHarnessModels(richDetection, hs).map(m => m.id)).toEqual(['claude-opus-5-5', 'claude-haiku-4-5-20251001', 'my-custom']);
  });

  test('modelFor, effortsFor, reconcileEffort and modelLabel respect per-model effort capabilities', () => {
    const hs = { customModels: ['my-custom'] };
    expect(modelFor(richDetection, hs, '')?.id).toBe('claude-opus-5-5');
    expect(modelLabel(richDetection, 'claude-opus-5-5')).toBe('Opus 5.5');
    expect(modelLabel(richDetection, 'my-custom')).toBe('my-custom');

    const opus = modelFor(richDetection, hs, 'claude-opus-5-5');
    const haiku = modelFor(richDetection, hs, 'claude-haiku-4-5-20251001');
    const custom = modelFor(richDetection, hs, 'my-custom');

    expect(effortsFor('claude', richDetection, opus)).toEqual({ efforts: ['low', 'medium', 'high', 'xhigh', 'max'], unknown: false });
    expect(effortsFor('claude', richDetection, haiku)).toEqual({ efforts: [], unknown: false });
    expect(effortsFor('claude', richDetection, custom)).toEqual({ efforts: ['low', 'medium', 'high', 'xhigh', 'max'], unknown: true });

    expect(reconcileEffort('high', ['low', 'medium', 'high'], false)).toBe('high');
    expect(reconcileEffort('xhigh', ['low', 'medium', 'high'], false)).toBe('');
    expect(reconcileEffort('high', [], false)).toBe('');
    expect(reconcileEffort('high', [], true)).toBe('high');
  });
});

describe('sidebar persistence and collapsed-project indicators', () => {
  test('reads and writes sidebar collapse states safely under namespaced keys', () => {
    const map = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); },
    };

    expect(readSidebarCollapse('projects', true, fakeStorage)).toBe(true);
    expect(readSidebarCollapse('settled', false, fakeStorage)).toBe(false);

    writeSidebarCollapse('project:p1', false, fakeStorage);
    expect(map.get(`${SIDEBAR_STORAGE_PREFIX}project:p1`)).toBe('0');
    expect(readSidebarCollapse('project:p1', true, fakeStorage)).toBe(false);

    writeSidebarCollapse('settled', true, fakeStorage);
    expect(readSidebarCollapse('settled', false, fakeStorage)).toBe(true);

    // Degrades gracefully when storage throws or is unavailable
    const throwingStorage = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
    };
    expect(() => writeSidebarCollapse('projects', false, throwingStorage)).not.toThrow();
    expect(readSidebarCollapse('projects', true, throwingStorage)).toBe(true);
    expect(readSidebarCollapse('settled', false, null)).toBe(false);
  });

  test('summarizes needsYou, running, and unread flags for collapsed project headers', () => {
    expect(summarizeProjectThreads([])).toEqual({ needsYou: false, running: false, unread: false });
    expect(summarizeProjectThreads([
      thread('t1', { needsYou: true }),
      thread('t2', { status: 'running' }),
      thread('t3', { unread: true, settledAt: 100 }),
    ])).toEqual({ needsYou: true, running: true, unread: false });
    expect(summarizeProjectThreads([
      thread('t4', { unread: true }),
    ])).toEqual({ needsYou: false, running: false, unread: true });
  });

  test('persists workspace open state and clamped width safely under namespaced keys', () => {
    const map = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); },
    };

    expect(readWorkspacePref('open', false, fakeStorage)).toBe(false);
    writeWorkspacePref('open', true, fakeStorage);
    expect(map.get(`${WORKSPACE_STORAGE_PREFIX}open`)).toBe('1');
    expect(readWorkspacePref('open', false, fakeStorage)).toBe(true);

    expect(readWorkspaceWidth(520, 320, 1200, fakeStorage)).toBe(520);
    writeWorkspaceWidth(640, fakeStorage);
    expect(readWorkspaceWidth(520, 320, 1200, fakeStorage)).toBe(640);
    // Ignores out-of-range persisted widths
    writeWorkspaceWidth(120, fakeStorage);
    expect(readWorkspaceWidth(520, 320, 1200, fakeStorage)).toBe(520);
    writeWorkspaceWidth(9999, fakeStorage);
    expect(readWorkspaceWidth(520, 320, 1200, fakeStorage)).toBe(520);
    // Degrades cleanly on corrupt or unavailable storage
    map.set(`${WORKSPACE_STORAGE_PREFIX}width`, 'not-a-number');
    expect(readWorkspaceWidth(520, 320, 1200, fakeStorage)).toBe(520);
    expect(readWorkspaceWidth(520, 320, 1200, null)).toBe(520);
  });
});

describe('prompt rail helpers', () => {
  test('promptPreview strips quotes/markdown, collapses whitespace, truncates at 120 chars, and falls back to attachments', () => {
    expect(promptPreview('> quoted context\nFix **auth** in [login.ts](file:///login.ts) using `token`')).toBe('Fix auth in login.ts using token');
    expect(promptPreview('> only quoted line')).toBe('only quoted line');
    const long = 'a'.repeat(130);
    expect(promptPreview(long)).toBe(`${'a'.repeat(119)}…`);
    expect(promptPreview('   ', [{ name: 'diff.patch' }, { name: 'trace.log' }])).toBe('diff.patch, trace.log');
    expect(promptPreview('')).toBe('');
  });

  test('barLengths log-scales sizes to 4..18px and centers equal sizes', () => {
    expect(barLengths([])).toEqual([]);
    expect(barLengths([100, 100, 100])).toEqual([11, 11, 11]);
    const lengths = barLengths([10, 200, 5000]);
    expect(lengths[0]).toBeCloseTo(4, 5);
    expect(lengths[2]).toBeCloseTo(18, 5);
    expect(lengths[1]!).toBeGreaterThan(lengths[0]!);
    expect(lengths[1]!).toBeLessThan(lengths[2]!);
  });

  test('railPrompts derives previews, fallback labels, and exchange sizes from turns and events', () => {
    const t1 = turn('u1', 1, { userText: 'Short question', status: 'completed' });
    const t2 = turn('u2', 2, { userText: '', attachments: [], status: 'completed' });
    const groups = new Map<string | null, TimelineEventRecord[]>([
      ['u1', [event('e1', 1, 'text', { text: 'Short reply.' })]],
      ['u2', [
        { ...event('e2', 2, 'tool_call', { name: 'bash', title: 'bun test' }), turnId: 'u2' },
        { ...event('e3', 3, 'file_diff', { path: 'a.ts', diff: '+line\n'.repeat(100) }), turnId: 'u2' },
        { ...event('e4', 4, 'text', { text: 'Long detailed explanation '.repeat(40) }), turnId: 'u2' },
      ]],
    ]);
    expect(turnExchangeSize(t2, groups.get('u2')!)).toBeGreaterThan(turnExchangeSize(t1, groups.get('u1')!));
    const prompts = railPrompts([t1, t2], groups);
    expect(prompts).toEqual([
      { id: 'u1', seq: 1, label: 'Short question', size: turnExchangeSize(t1, groups.get('u1')!) },
      { id: 'u2', seq: 2, label: 'Empty prompt', size: turnExchangeSize(t2, groups.get('u2')!) },
    ]);
  });
});
