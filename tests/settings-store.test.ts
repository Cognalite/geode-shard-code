import { describe, expect, test } from 'bun:test';
import { defaultSettings } from '../server/settings';
import type { CodeSettings, HarnessDetection } from '../shared/types';
import {
  createCodeSettingsStore,
  firstErrorHarness,
  isAnyDirty,
  isSliceDirty,
  sliceErrors,
  sliceOfField,
  type SettingsRoute,
} from '../ui/settings-store';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const sampleDetections: HarnessDetection[] = [
  {
    id: 'claude', name: 'Claude Code', installed: true, authenticated: true, usable: true, version: '2.1.0',
    models: ['claude-sonnet-4-6'], efforts: ['low', 'medium', 'high'], supportedPermissionModes: ['supervised', 'full-access'],
    supportsSteer: true, rateLimits: [], checkedAt: 1,
  },
];

describe('shared Code Settings draft store', () => {
  test('tracks dirty state independently per slice and discards per slice', async () => {
    const store = createCodeSettingsStore();
    const initial = defaultSettings();
    const route: SettingsRoute = async (_init, path) => {
      if (path === '/harnesses') return jsonResponse({ harnesses: sampleDetections });
      return jsonResponse(initial, 200, { 'x-code-settings-revision': 'rev-1' });
    };

    await store.load(route);
    expect(isAnyDirty(store.getState().saved, store.getState().draft)).toBe(false);
    expect(isSliceDirty(store.getState().saved, store.getState().draft, 'general')).toBe(false);
    expect(isSliceDirty(store.getState().saved, store.getState().draft, 'clis')).toBe(false);
    expect(isSliceDirty(store.getState().saved, store.getState().draft, 'git')).toBe(false);

    // Edit General and Git slices only; CLIs remains clean
    store.update(draft => {
      draft.forwardConnectorsMcp = false;
      draft.worktrees.branchPrefix = 'feat/';
    });
    expect(isSliceDirty(store.getState().saved, store.getState().draft, 'general')).toBe(true);
    expect(isSliceDirty(store.getState().saved, store.getState().draft, 'clis')).toBe(false);
    expect(isSliceDirty(store.getState().saved, store.getState().draft, 'git')).toBe(true);

    // Discarding only General leaves Git dirty
    store.discard('general');
    expect(isSliceDirty(store.getState().saved, store.getState().draft, 'general')).toBe(false);
    expect(isSliceDirty(store.getState().saved, store.getState().draft, 'git')).toBe(true);
    expect(store.getState().draft?.worktrees.branchPrefix).toBe('feat/');

    // Discarding Git cleans the entire store
    store.discard('git');
    expect(isAnyDirty(store.getState().saved, store.getState().draft)).toBe(false);
  });

  test('coalesces multi-section saves into a single atomic PUT /settings/code (sequential and concurrent)', async () => {
    const store = createCodeSettingsStore();
    let current = defaultSettings();
    let revision = 'rev-1';
    let putCount = 0;
    const putHeaders: string[] = [];

    const route: SettingsRoute = async (init, path) => {
      if (path === '/harnesses') return jsonResponse({ harnesses: sampleDetections });
      if (init?.method === 'PUT') {
        putCount++;
        const revHeader = new Headers(init.headers).get('x-code-settings-revision') ?? '';
        putHeaders.push(revHeader);
        if (revHeader !== revision) {
          return jsonResponse({ error: 'Changed elsewhere', code: 'shard_settings_changed' }, 409);
        }
        await Bun.sleep(10);
        current = JSON.parse(String(init.body)) as CodeSettings;
        revision = `rev-${putCount + 1}`;
        return jsonResponse(current, 200, { 'x-code-settings-revision': revision });
      }
      return jsonResponse(current, 200, { 'x-code-settings-revision': revision });
    };

    await store.load(route);

    // 1. Sequential saves (mirrors Geode's useSettingsDrafts loop over dirty sections)
    store.update(draft => {
      draft.defaultHarness = 'claude';
      draft.harnesses.claude.model = 'claude-sonnet-4-6';
      draft.worktrees.autoCleanup = true;
    });
    expect(isSliceDirty(store.getState().saved, store.getState().draft, 'general')).toBe(true);
    expect(isSliceDirty(store.getState().saved, store.getState().draft, 'clis')).toBe(true);
    expect(isSliceDirty(store.getState().saved, store.getState().draft, 'git')).toBe(true);

    await store.save(route); // section 1: general
    await store.save(route); // section 2: clis (already clean!)
    await store.save(route); // section 3: git (already clean!)

    expect(putCount).toBe(1);
    expect(putHeaders).toEqual(['rev-1']);
    expect(store.getState().revision).toBe('rev-2');
    expect(store.getState().saved?.worktrees.autoCleanup).toBe(true);
    expect(isAnyDirty(store.getState().saved, store.getState().draft)).toBe(false);

    // 2. Concurrent saves in the same tick also coalesce into one PUT
    store.update(draft => {
      draft.forwardConnectorsMcp = false;
      draft.worktrees.branchPrefix = 'code/';
    });
    await Promise.all([store.save(route), store.save(route), store.save(route)]);
    expect(putCount).toBe(2);
    expect(putHeaders).toEqual(['rev-1', 'rev-2']);
    expect(store.getState().revision).toBe('rev-3');
  });

  test('coalesces concurrent initial load and detection fetches across mounted sections', async () => {
    const store = createCodeSettingsStore();
    let getSettingsCount = 0;
    let getHarnessesCount = 0;
    const route: SettingsRoute = async (_init, path) => {
      await Bun.sleep(10);
      if (path === '/harnesses') {
        getHarnessesCount++;
        return jsonResponse({ harnesses: sampleDetections });
      }
      getSettingsCount++;
      return jsonResponse(defaultSettings(), 200, { 'x-code-settings-revision': 'rev-1' });
    };

    await Promise.all([
      store.load(route),
      store.load(route),
      store.load(route),
      store.loadDetections(route),
      store.loadDetections(route),
      store.loadDetections(route),
    ]);
    expect(getSettingsCount).toBe(1);
    expect(getHarnessesCount).toBe(1);
    expect(store.getState().detections).toHaveLength(1);
  });

  test('handles 409 stale conflicts and routes server validation errors to owning sections and CLI tabs', async () => {
    const store = createCodeSettingsStore();
    const initial = defaultSettings();

    // 409 conflict
    let mode: 'conflict' | 'invalid' = 'conflict';
    const route: SettingsRoute = async (init, path) => {
      if (path === '/harnesses') return jsonResponse({ harnesses: sampleDetections });
      if (init?.method === 'PUT') {
        if (mode === 'conflict') {
          return jsonResponse({ code: 'shard_settings_changed', error: 'Changed elsewhere.' }, 409);
        }
        return jsonResponse({
          code: 'invalid_shard_settings',
          error: 'Code Mode settings are invalid.',
          errors: {
            defaultHarness: 'Enable Codex to make it the default.',
            'harnesses.codex.binaryPath': 'Enter an absolute path.',
            'worktrees.branchPrefix': 'Invalid prefix.',
          },
        }, 400);
      }
      return jsonResponse(initial, 200, { 'x-code-settings-revision': 'rev-1' });
    };

    await store.load(route);
    store.update(draft => { draft.worktrees.branchPrefix = 'bad..prefix'; });

    await expect(store.save(route)).rejects.toThrow(/changed elsewhere/i);
    expect(store.getState().stale).toBe(true);

    // 400 validation errors route cleanly across slices and CLI tabs
    mode = 'invalid';
    let caught: Error | undefined;
    try {
      await store.save(route);
    } catch (err) {
      caught = err as Error;
    }
    expect(caught?.name).toBe('FieldsInvalid');
    expect(sliceOfField('defaultHarness')).toBe('general');
    expect(sliceOfField('harnesses.codex.binaryPath')).toBe('clis');
    expect(sliceOfField('worktrees.branchPrefix')).toBe('git');
    expect(sliceErrors(store.getState().errors, 'general')).toEqual({ defaultHarness: 'Enable Codex to make it the default.' });
    expect(sliceErrors(store.getState().errors, 'clis')).toEqual({ 'harnesses.codex.binaryPath': 'Enter an absolute path.' });
    expect(sliceErrors(store.getState().errors, 'git')).toEqual({ 'worktrees.branchPrefix': 'Invalid prefix.' });
    expect(firstErrorHarness(store.getState().errors)).toBe('codex');

    // Discarding one slice clears only that slice's errors
    store.discard('git');
    expect(sliceErrors(store.getState().errors, 'git')).toEqual({});
    expect(sliceErrors(store.getState().errors, 'clis')).toEqual({ 'harnesses.codex.binaryPath': 'Enter an absolute path.' });
  });
});
