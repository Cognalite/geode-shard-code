import { afterAll, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runClaude } from '../server/harness/claude';
import { runCodex } from '../server/harness/codex';
import { runPi } from '../server/harness/pi';
import { runAgy } from '../server/harness/agy';
import { attribute, snapshot } from '../server/git/attribution';
import { cleanupTemps, collect, fakeHarnesses, repo, tempDir } from './helpers';

afterAll(cleanupTemps);

const request = (id: string, path: string) => ({ type: 'tool_use', id, name: 'Edit', input: { file_path: path } });
const response = (id: string, error = false) => ({ type: 'tool_result', tool_use_id: id, is_error: error });
const stream = (events: unknown[]) => {
  const path = join(tempDir(), 'events.jsonl');
  writeFileSync(path, events.map(event => JSON.stringify(event)).join('\n'));
  return path;
};

test('Claude only attributes successful matching write results, not failed or unfinished requests (R5.2)', async () => {
  const fake = fakeHarnesses({ only: ['claude'] });
  const cwd = repo({ 'failed.txt': 'before\n', 'success.txt': 'before\n' });
  const before = await snapshot(cwd);
  const { events, onEvent } = collect();
  const result = await runClaude({ prompt: 'edits', cwd, env: fake.with({ FAKE_EVENTS: stream([
    { type: 'system', subtype: 'init', apiKeySource: 'none' },
    { type: 'assistant', message: { content: [request('failed', 'failed.txt'), request('success', 'success.txt'), request('unfinished', 'unfinished.txt')] } },
    { type: 'user', message: { content: [response('unknown'), response('success'), response('failed', true), response('failed')] } },
    { type: 'result', subtype: 'success', result: 'Done' },
  ]) }), onEvent(event) {
    onEvent(event);
    // The owner changes the file after the request, even though that edit will fail.
    if (event.type === 'progress' && event.text === 'Edit: failed.txt') writeFileSync(join(cwd, 'failed.txt'), 'owner change\n');
    if (event.type === 'file' && event.path === 'success.txt') writeFileSync(join(cwd, 'success.txt'), 'harness change\n');
  } });
  expect(result.status).toBe('completed');
  expect(result.filesTouched).toEqual(['success.txt']);
  expect(events.filter(event => event.type === 'file')).toEqual([{ type: 'file', path: 'success.txt', kind: 'modify' }]);
  const changes = await attribute({ id: 'dtest', harness: 'claude', cwd, before, after: await snapshot(cwd), reported: result.filesTouched });
  expect(changes.files.find(file => file.path === 'failed.txt')).toMatchObject({ source: 'git', confidence: 'observed' });
  expect(changes.files.find(file => file.path === 'success.txt')).toMatchObject({ source: 'both', confidence: 'reported' });
});

test('Codex excludes failed and unfinished file changes (R5.2 audit)', async () => {
  const fake = fakeHarnesses({ only: ['codex'] });
  const change = (id: string, path: string, status: string) => ({ id, type: 'file_change', status, changes: [{ path, kind: 'update' }] });
  const result = await runCodex({ prompt: 'edits', cwd: repo(), env: fake.with({ FAKE_EVENTS: stream([
    { type: 'item.started', item: change('unfinished', 'unfinished.txt', 'in_progress') },
    { type: 'item.completed', item: change('failed', 'failed.txt', 'failed') },
    { type: 'item.completed', item: change('success', 'success.txt', 'completed') },
    { type: 'turn.completed', usage: {} },
  ]) }) });
  expect(result.filesTouched).toEqual(['success.txt']);
});

test('pi excludes failed and unfinished write tool calls (R5.2 audit)', async () => {
  const fake = fakeHarnesses({ only: ['pi'] });
  const result = await runPi({ prompt: 'edits', cwd: repo(), env: fake.with({ FAKE_EVENTS: stream([
    ...['failed', 'success', 'unfinished'].map(id => ({ type: 'tool_execution_start', toolCallId: id, toolName: 'edit', args: { path: `${id}.txt` } })),
    { type: 'tool_execution_end', toolCallId: 'success', isError: false },
    { type: 'tool_execution_end', toolCallId: 'failed', isError: true },
    { type: 'agent_end', messages: [] },
  ]) }) });
  expect(result.filesTouched).toEqual(['success.txt']);
});

test('Antigravity attributes only finished write steps, not unfinished ones or reads', async () => {
  const fake = fakeHarnesses({ only: ['agy'] });
  const step = (index: number, state: string, name: string, path: string) => ({ event: 'step_update', step_update: { step_index: index, state, step_type: 'tool', tool_name: name, tool_info: { name, parameters: { Path: path } } } });
  const result = await runAgy({ prompt: 'edits', cwd: repo(), env: fake.with({ FAKE_EVENTS: stream([
    step(1, 'ACTIVE', 'write_file', 'success.txt'), step(1, 'DONE', 'write_file', 'success.txt'),
    step(2, 'ACTIVE', 'replace_file_content', 'unfinished.txt'),
    step(3, 'DONE', 'view_file', 'read.txt'),
    { event: 'result', result: { status: 'SUCCESS', response: 'Done' } },
  ]) }) });
  expect(result).toMatchObject({ status: 'completed', filesTouched: ['success.txt'] });
});
