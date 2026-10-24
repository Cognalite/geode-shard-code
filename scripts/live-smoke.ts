// Opt-in live smoke: one tiny real run per installed harness on the owner's plans, in throwaway git repos.
// Not part of the test suite. Usage: bun scripts/live-smoke.ts [claude] [codex] [pi]
// Bogus API-key variables are set in the base environment on purpose: the adapters must strip them.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attribute, snapshot } from '../server/git/attribution';
import { ADAPTERS } from '../server/harness/registry';
import type { HarnessId, RunOptions, RunResult } from '../server/harness/types';

const MODELS: Record<HarnessId, Pick<RunOptions, 'model' | 'effort'>> = {
  claude: { model: 'sonnet', effort: 'low' },
  codex: { model: 'gpt-6-luna', effort: 'low' },
  pi: { model: 'gpt-5.6-luna', effort: 'low' },
};
const BOGUS = { ANTHROPIC_API_KEY: 'sk-ant-api03-smoke-bogus', OPENAI_API_KEY: 'sk-smoke-bogus', CODEX_API_KEY: 'sk-smoke-bogus' };

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'code-mode-smoke-'));
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'smoke@example.com'], ['config', 'user.name', 'Smoke'], ['commit', '-q', '--allow-empty', '-m', 'init']]) {
    if (Bun.spawnSync(['git', ...args], { cwd: dir }).exitCode !== 0) throw new Error(`git ${args[0]} failed`);
  }
  return dir;
}

const summary = (result: RunResult) => ({
  status: result.status, error: result.error, sessionId: result.sessionId, billing: result.billing,
  text: result.text.slice(0, 200), filesTouched: result.filesTouched, usage: result.usage, rateLimits: result.rateLimits,
  durationMs: result.durationMs, exitCode: result.exitCode,
});

async function smoke(id: HarnessId) {
  const adapter = ADAPTERS[id];
  const detection = await adapter.detect();
  console.log(`\n=== ${adapter.name}\ndetect:`, JSON.stringify(detection));
  if (!detection.usable) return;
  const cwd = repo();
  try {
    const progress: string[] = [];
    const before = await snapshot(cwd);
    const first = await adapter.run({ prompt: 'Create a file named hello.txt in the current folder containing the single word hi and a newline. Reply in one short sentence.', cwd, ...MODELS[id], env: { ...process.env, ...BOGUS }, onEvent: event => { if (event.type === 'progress') progress.push(event.text); } });
    const after = await snapshot(cwd);
    console.log('run:', JSON.stringify(summary(first), null, 1));
    console.log('progress:', JSON.stringify(progress));
    console.log('hello.txt:', JSON.stringify(readFileSync(join(cwd, 'hello.txt'), 'utf8')));
    console.log('attribution:', JSON.stringify(await attribute({ id: 'smoke-1', harness: id, cwd, before, after, reported: first.filesTouched })));
    if (id === 'claude' && first.sessionId && first.status === 'completed') {
      const again = await adapter.run({ prompt: 'Append a second line with the word there to hello.txt. Reply in one short sentence.', cwd, resume: first.sessionId, ...MODELS[id] });
      console.log('resume:', JSON.stringify(summary(again), null, 1));
      console.log('hello.txt:', JSON.stringify(readFileSync(join(cwd, 'hello.txt'), 'utf8')));
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const wanted = (process.argv.slice(2).length ? process.argv.slice(2) : ['claude', 'codex', 'pi']) as HarnessId[];
for (const id of wanted) await smoke(id);
