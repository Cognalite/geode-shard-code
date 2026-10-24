import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { HarnessEvent, HarnessId } from '../server/harness/types';

const FAKE = join(import.meta.dir, 'fakes', 'fake-cli.ts');
const temps: string[] = [];

export function tempDir(prefix = 'code-mode-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

export function cleanupTemps() {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export type LogEntry = { harness: string; argv: string[]; stdin?: string; env?: Record<string, string>; cwd?: string; pid?: number; appServer?: boolean };

/** A bin folder with fake `claude`, `codex` and `pi` wrappers plus the env to run them. */
export function fakeHarnesses(options: { only?: HarnessId[]; vars?: Record<string, string> } = {}) {
  const bin = tempDir('code-mode-bin-');
  const log = join(bin, 'calls.jsonl');
  for (const harness of options.only ?? ['claude', 'codex', 'pi'] as const) {
    const path = join(bin, harness);
    writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" ${harness} "$@"\n`);
    chmodSync(path, 0o755);
  }
  const env: Record<string, string> = { PATH: `${bin}:/usr/bin:/bin`, HOME: bin, FAKE_LOG: log, ...options.vars };
  return {
    bin, env, log,
    with: (vars: Record<string, string>) => ({ ...env, ...vars }),
    calls: (): LogEntry[] => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [],
    runs: (): LogEntry[] => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as LogEntry) : []).filter(entry => !entry.appServer),
  };
}

export function collect() {
  const events: HarnessEvent[] = [];
  return { events, onEvent: (event: HarnessEvent) => { events.push(event); } };
}

export const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

export async function waitFor<T>(probe: () => T | undefined | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await Bun.sleep(25);
  }
}

/** Synchronous git for test setup. */
export function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com', GIT_CONFIG_NOSYSTEM: '1' } });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

/** A throwaway repository with one commit on `main`. */
export function repo(files: Record<string, string> = { 'README.md': 'hello\n' }): string {
  const dir = tempDir('code-mode-repo-');
  // Default worktree location is a sibling folder.
  temps.push(`${dir}-worktrees`);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'commit.gpgsign', 'false');
  for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'initial');
  return dir;
}
