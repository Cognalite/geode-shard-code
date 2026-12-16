// Opt-in live smoke: one tiny real run per installed v2 direct-CLI harness with the owner's sign-ins, in throwaway git repos.
// Not part of the test suite. Usage: bun scripts/live-smoke.ts [claude] [codex] [agy]
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodeEngine } from '../server/engine';
import { status as gitStatus } from '../server/git/service';
import { HARNESS_IDS, type HarnessId } from '../shared/types';

async function waitFor(predicate: () => boolean, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(100);
  }
  throw new Error('Timed out waiting for turn completion.');
}

function createThrowawayRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'code-mode-v2-smoke-'));
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['config', 'user.email', 'smoke@example.com'],
    ['config', 'user.name', 'Smoke'],
    ['commit', '-q', '--allow-empty', '-m', 'init'],
  ]) {
    if (Bun.spawnSync(['git', ...args], { cwd: dir }).exitCode !== 0) {
      throw new Error(`git ${args[0]} failed`);
    }
  }
  return dir;
}

async function smoke(id: HarnessId) {
  const storage = mkdtempSync(join(tmpdir(), `code-mode-v2-smoke-db-${id}-`));
  const cwd = createThrowawayRepo();
  const engine = new CodeEngine({ storagePath: storage, idleReapMs: 0 });
  try {
    const detections = await engine.detectHarnesses(true);
    const det = detections.find(d => d.id === id);
    console.log(`\n=== ${id}\ndetect:`, JSON.stringify(det));
    if (!det?.usable) {
      console.log(`Skipping ${id}: ${det?.reason ?? 'not usable'}`);
      return;
    }

    const thread = await engine.createThread({
      harness: id,
      permissionMode: 'full-access',
      cwd,
      effort: 'low',
    });

    await engine.submitPrompt(thread.id, {
      text: 'Create a file named hello.txt in the current folder containing the single word hi and a newline. Reply in one short sentence.',
    });
    await waitFor(() => !engine.isRunning(thread.id));

    const detail = engine.getThreadDetail(thread.id);
    const turn = detail.turns[0];
    const helloPath = join(cwd, 'hello.txt');
    const content = existsSync(helloPath) ? readFileSync(helloPath, 'utf8').replace(/\r\n/g, '\n') : undefined;
    const st = await gitStatus(cwd);
    console.log('turn:', JSON.stringify({ status: turn?.status, error: turn?.error, usage: turn?.usage, sessionId: detail.thread.nativeSessionId }));
    console.log('hello.txt:', content === undefined ? 'absent' : JSON.stringify(content));
    console.log('git files:', st.files.map(f => f.path));
    if (turn?.status !== 'completed' || content !== 'hi\n') {
      process.exitCode = 1;
    }
  } finally {
    await engine.shutdown();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(storage, { recursive: true, force: true });
  }
}

const rawArgs = process.argv.slice(2);
const wanted = (rawArgs.length ? rawArgs : [...HARNESS_IDS]).filter((id): id is HarnessId =>
  (HARNESS_IDS as readonly string[]).includes(id),
);

for (const id of new Set(wanted)) {
  try {
    await smoke(id);
  } catch (error) {
    console.error(`${id} smoke failed:`, error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

process.exit(process.exitCode ?? 0);
