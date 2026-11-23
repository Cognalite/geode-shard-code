// Isolated hook runner: bundle the UI with a tiny lifecycle adapter, so no mock.module
// replacements can leak into the other Native suites. Route calls stay real Promises.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'code-ui-store-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const adapter = `
let active;
export let route;
export const setRoute = value => { route = value; };
export const useModuleRoute = () => route;
export const Inner = () => null;
export const useInner = () => Inner;
export const useCurrentChat = () => ({ chat: null });
export const Badge = 'badge', Button = 'button', Icon = 'icon', Notice = 'notice', Spinner = 'spinner',
  EmptyState = 'empty', FloatingWidget = 'widget', IconButton = 'button', TextField = 'input';
export const jsx = (type, props, key) => ({ type, props, key });
export const jsxs = jsx;
export const jsxDEV = jsx;
export const Fragment = 'fragment';
const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
export function useCallback(fn, deps) {
  const index = active.index++, old = active.slots[index];
  if (!old || !same(old.deps, deps)) active.slots[index] = { deps, value: fn };
  return active.slots[index].value;
}
export const useMemo = (fn, deps) => useCallback(fn, deps)();
export function useEffect(fn, deps) {
  const owner = active, index = owner.index++, old = owner.slots[index];
  if (!old || !same(old.deps, deps)) owner.effects.push(() => {
    old?.cleanup?.(); const slot = { deps, cleanup: undefined }; owner.slots[index] = slot; slot.cleanup = fn();
  });
}
export function useRef(value) {
  const index = active.index++;
  return active.slots[index] ??= { current: value };
}
export function useState(value) {
  const owner = active, slot = useRef(typeof value === 'function' ? value() : value);
  return [slot.current, value => { slot.current = typeof value === 'function' ? value(slot.current) : value; owner.render(); }];
}
export function useSyncExternalStore(subscribe, snapshot) {
  const owner = active;
  useEffect(() => subscribe(() => owner.render()), [subscribe]);
  return snapshot();
}
export function mount(fn) {
  const owner = { index: 0, slots: [], effects: [], value: undefined, dead: false,
    render() {
      if (owner.dead) return;
      const previous = active; active = owner; owner.index = 0;
      owner.value = fn(); active = previous;
      const effects = owner.effects.splice(0); for (const effect of effects) effect();
    },
    unmount() { owner.dead = true; for (const slot of owner.slots) slot?.cleanup?.(); },
  };
  owner.render(); return owner;
}
`;
let sequence = 0;
async function setup(surface: 'store' | 'changes' | 'job' = 'store') {
  const output = join(dir, `store-${sequence++}.mjs`);
  const file = surface === 'store' ? 'store.ts' : surface === 'changes' ? 'Changes.tsx' : 'JobCard.tsx';
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, '../ui', file)], target: 'bun',
    plugins: [{ name: 'isolated-hooks', setup(build) {
      build.onResolve({ filter: /^(react(\/jsx(-dev)?-runtime)?|@geode\/ui)$/ }, () => ({ path: 'hooks', namespace: 'hooks' }));
      build.onLoad({ filter: /.*/, namespace: 'hooks' }, () => ({ contents: adapter, loader: 'js' }));
      build.onResolve({ filter: /^\.\/CodeBar$/ }, () => ({ path: 'bar', namespace: 'bar' }));
      build.onLoad({ filter: /.*/, namespace: 'bar' }, () => ({ contents: 'export const useRefreshKey = () => 0;', loader: 'js' }));
      build.onLoad({ filter: /[\\/]ui[\\/](store\.ts|Changes\.tsx|JobCard\.tsx)$/ }, async args => ({ contents: `${await Bun.file(args.path).text()}\nexport { mount, setRoute, Inner } from 'react';${args.path.endsWith('Changes.tsx') ? '\nexport { Patch, ChangesBody };' : ''}`, loader: args.path.endsWith('tsx') ? 'tsx' : 'ts' }));
    } }],
  });
  if (!built.success) throw new AggregateError(built.logs);
  await Bun.write(output, built.outputs[0]!);
  const store = await import(pathToFileURL(output).href);
  const calls: string[] = [];
  let revision = 0;
  store.setRoute(async (_init: RequestInit, path: string) => {
    calls.push(path);
    return Response.json(surface === 'changes' ? { files: [{ path: 'a.ts', patch: `@@ -1 +1 @@\n-old\n+revision ${++revision}\n` }] } : { revision: ++revision });
  });
  return { ...store, calls };
}
const settle = () => Bun.sleep(0);
const nodes = (tree: any): any[] => Array.isArray(tree) ? tree.flatMap(nodes) : tree && typeof tree === 'object' ? [tree, ...nodes(tree.props?.children)] : [];
const text = (tree: any): string => Array.isArray(tree) ? tree.map(text).join('') : tree && typeof tree === 'object' ? text(tree.props?.children) : tree === undefined || tree === null || typeof tree === 'boolean' ? '' : String(tree);

describe('shared UI route data', () => {
  test('invalidation reloads mounted non-polling subscribers and shares the request', async () => {
    const store = await setup();
    const a = store.mount(() => store.useShared('/git/branches?chat=a'));
    const b = store.mount(() => store.useShared('/git/branches?chat=a'));
    const other = store.mount(() => store.useShared('/harnesses'));
    await settle();
    expect(store.calls).toEqual(['/git/branches?chat=a', '/harnesses']);
    store.invalidate('/git');
    await settle();
    expect(store.calls).toEqual(['/git/branches?chat=a', '/harnesses', '/git/branches?chat=a']);
    expect(a.value.value).toEqual({ revision: 3 });
    expect(b.value.value).toEqual(a.value.value);
    expect(other.value.value).toEqual({ revision: 2 });
    a.unmount(); b.unmount(); other.unmount();
    store.invalidate('/git');
    await settle();
    expect(store.calls).toHaveLength(3);
  });

  test('an invalidation during a request fetches again after that request settles', async () => {
    const store = await setup();
    let finish!: (response: Response) => void;
    let calls = 0;
    store.setRoute(() => { calls++; return calls === 1 ? new Promise<Response>(resolve => { finish = resolve; }) : Promise.resolve(Response.json({ revision: 2 })); });
    const view = store.mount(() => store.useShared('/git?chat=a'));
    store.invalidate('/git');
    store.invalidate('/git');
    finish(Response.json({ revision: 1 }));
    await settle(); await settle();
    expect(calls).toBe(2);
    expect(view.value.value).toEqual({ revision: 2 });
    view.unmount();
  });

  test('a changed refresh key reloads even inside the short shared-request freshness window', async () => {
    const store = await setup();
    let revision = 1;
    const view = store.mount(() => store.useShared('/git/diff?chat=a&path=a.ts', 0, revision));
    await settle();
    revision++;
    view.render();
    await settle();
    expect(store.calls).toHaveLength(2);
    expect(view.value.value).toEqual({ revision: 2 });
    view.unmount();
  });

  test('an expanded patch follows every git summary poll, including unchanged line counts', async () => {
    const store = await setup('changes');
    let summary = { files: 1, additions: 1, deletions: 1 };
    const view = store.mount(() => store.Patch({ chatId: 'chat', path: 'a.ts', refreshKey: summary }));
    // A git poll returns a new snapshot even when the edit has the same line counts.
    await settle();
    summary = { ...summary };
    view.render();
    await settle();
    expect(store.calls).toEqual(['/git/diff?chat=chat&path=a.ts', '/git/diff?chat=chat&path=a.ts']);
    expect(text(view.value)).toContain('revision 2');
    view.unmount();
  });
});

describe('Code Mode job cards and attribution', () => {
  const job = (overrides: Record<string, unknown> = {}) => ({
    id: 'job-1', shardId: 'code', chatId: 'chat', title: 'Update the UI', status: 'completed',
    background: false, createdAt: 1_000, updatedAt: 3_000, settledAt: 3_000, ...overrides,
  });
  test('other Shards retain their inner renderer and Stop callback', async () => {
    const ui = await setup('job');
    const props = { job: job({ shardId: 'other' }), chatId: 'chat', onStop: async () => {} };
    const view = ui.mount(() => ui.default(props));
    expect(view.value.type).toBe(ui.Inner);
    expect(view.value.props).toEqual(props);
    view.unmount();
  });

  test('completion shows structured file objects, usage and readable guard status', async () => {
    const ui = await setup('job');
    const props = { job: job({ status: 'failed', result: { text: 'Plan window reached. Resume after reset.', data: {
      harness: 'codex', status: 'stopped', model: 'gpt-6.1-sol', effort: 'high', sessionId: 'session-1',
      folder: '/repo', worktree: { branch: 'fix/ui', path: '/repo-worktrees/fix' }, durationMs: 65_000,
      usage: { input: 1000, output: 80, cached: 900, costUsd: 0.0123 },
      filesTouched: [{ path: 'reported.ts', source: 'both', confidence: 'reported' }, { path: 'owner.ts', source: 'git', confidence: 'observed' }, { path: 'shell.ts', source: 'git' }, { path: 'write.ts', source: 'harness' }],
    } } }), chatId: 'chat' };
    const outer = ui.mount(() => ui.default(props));
    const view = ui.mount(() => outer.value.type(outer.value.props));
    const content = text(view.value);
    for (const expected of ['Codex', 'Stopped by billing guard', '1m 5s', 'gpt-6.1-sol', 'session-1', '/repo-worktrees/fix', '1,000 input', '80 output', '900 cached', '$0.0123', 'not a plan charge', '4 files', 'reported.ts', 'owner.ts', 'Observed during run', 'Reported by harness']) expect(content).toContain(expected);
    expect(nodes(view.value).some(node => node.type === 'button' && node.props.children === 'Stop')).toBe(false);
    view.unmount(); outer.unmount();
  });

  test('running filesTouched and legacy files counts render; Stop uses owner callback and exposes failure', async () => {
    const ui = await setup('job');
    let stops = 0;
    const record = job({ status: 'running', createdAt: Date.now(), settledAt: undefined, progress: { text: 'Editing UI', data: { harness: 'claude', phase: 'working', filesTouched: 3, files: 2, elapsedMs: 1_000 }, at: Date.now() } });
    const props = { job: record, chatId: 'chat', onStop: async () => { stops++; throw new Error('Stop failed. Try again.'); } };
    const outer = ui.mount(() => ui.default(props));
    const view = ui.mount(() => outer.value.type(outer.value.props));
    expect(text(view.value)).toContain('3 files reported so far');
    expect(text(view.value)).toContain('Claude Code');
    const stop = nodes(view.value).find(node => node.props?.['aria-label'] === 'Stop job Update the UI');
    stop.props.onClick();
    await settle();
    expect(stops).toBe(1);
    expect(text(view.value)).toContain('Stop failed. Try again.');
    delete (record as any).progress.data.filesTouched;
    view.render();
    expect(text(view.value)).toContain('2 files reported so far');
    view.unmount(); outer.unmount();
  });

  test('reported and observed changes from one delegation remain separate and do not overclaim ownership', async () => {
    const ui = await setup('changes');
    const by = { id: 'delegation', harness: 'codex', title: 'Update UI', changedSince: false };
    const summary = { repo: true, running: [], files: [
      { path: 'reported.ts', status: 'modified', additions: 1, deletions: 1, delegation: { ...by, confidence: 'reported' } },
      { path: 'owner.ts', status: 'modified', additions: 1, deletions: 1, delegation: { ...by, confidence: 'observed' } },
    ] };
    const view = ui.mount(() => ui.ChangesBody({ chatId: 'chat', summary }));
    const labels = nodes(view.value).map(node => node.props?.['aria-label']).filter(Boolean);
    expect(labels).toContain('Reported by Update UI');
    expect(labels).toContain('Observed during Update UI');
    expect(text(view.value)).toContain('the harness did not report editing these files');
    view.unmount();
  });
});
