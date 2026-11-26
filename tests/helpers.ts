import { test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { HarnessEvent, HarnessId } from '../server/harness/types';

const FAKE = join(import.meta.dir, 'fakes', 'fake-cli.ts');
const temps: string[] = [];

export const isWindows = process.platform === 'win32';

/** Marks a test that exercises an OS-specific mechanism; every per-OS test has a counterpart on the other OS. */
export function testOn(os: 'posix' | 'windows', name: string, fn: () => void | Promise<unknown>, timeout?: number) {
  const active = os === 'windows' ? isWindows : !isWindows;
  return active ? test(name, fn, timeout) : test.skip(`${name} (${os}-only)`, fn);
}

export function tempDir(prefix = 'code-mode-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

export function cleanupTemps() {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function fakeExecutablePath(dir: string, name: string): string {
  return join(dir, isWindows ? `${name}.cmd` : name);
}

/** Write a portable executable wrapper (`name` on POSIX, `name.cmd` on Windows) with optional baked env vars. */
export function writeFakeExecutable(dir: string, name: string, script: string, harness: string, vars?: Record<string, string>): string {
  const path = fakeExecutablePath(dir, name);
  const envFile = join(dir, `${name}.env.json`);
  if (vars && Object.keys(vars).length) writeFileSync(envFile, JSON.stringify(vars));
  else if (existsSync(envFile)) rmSync(envFile, { force: true });
  if (isWindows) {
    const setEnv = vars && Object.keys(vars).length ? `set "FAKE_ENV_FILE=${envFile}"\r\n` : '';
    writeFileSync(path, `@echo off\r\nsetlocal\r\n${setEnv}"${process.execPath}" "${script}" ${harness} %*\r\n`);
  } else {
    const prefix = vars && Object.keys(vars).length ? `FAKE_ENV_FILE=${JSON.stringify(envFile)} ` : '';
    writeFileSync(path, `#!/bin/sh\n${prefix}exec "${process.execPath}" "${script}" ${harness} "$@"\n`);
    chmodSync(path, 0o755);
  }
  return path;
}

/** Minimal system PATH that excludes any user-installed claude/codex/agy/pi while keeping OS tools (cmd.exe, git). */
export function systemPath(): string {
  if (!isWindows) return '/usr/bin:/bin';
  const dirs = new Set<string>();
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows';
  dirs.add(join(systemRoot, 'System32'));
  dirs.add(systemRoot);
  const gitBin = Bun.which('git');
  if (gitBin) dirs.add(dirname(gitBin));
  return [...dirs].join(delimiter);
}

export type LogEntry = { harness: string; argv: string[]; stdin?: string; env?: Record<string, string>; cwd?: string; pid?: number; appServer?: boolean };

/** A bin folder with fake `claude`, `codex`, `agy` and `pi` wrappers plus the env to run them. */
export function fakeHarnesses(options: { only?: HarnessId[]; vars?: Record<string, string> } = {}) {
  const bin = tempDir('code-mode-bin-');
  const log = join(bin, 'calls.jsonl');
  for (const harness of options.only ?? ['claude', 'codex', 'agy', 'pi'] as const) writeFakeExecutable(bin, harness, FAKE, harness);
  const base: Record<string, string> = {
    PATH: `${bin}${delimiter}${systemPath()}`,
    HOME: bin,
    FAKE_LOG: log,
  };
  if (isWindows) {
    base.USERPROFILE = bin;
    for (const key of ['SystemRoot', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP'] as const) {
      const value = process.env[key];
      if (value) base[key] = value;
    }
  }
  const env: Record<string, string> = { ...base, ...options.vars };
  return {
    bin, env, log,
    path: (harness: HarnessId) => fakeExecutablePath(bin, harness),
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

/** True while any process in POSIX process group `pid` exists; Windows uses Job Objects instead of groups. */
export function groupAlive(pid: number): boolean {
  if (isWindows) return false;
  try { process.kill(-pid, 0); return true; } catch { return false; }
}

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
