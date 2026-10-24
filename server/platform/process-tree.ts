// Platform module: spawn a child as the root of its own process tree and stop that whole tree.
// POSIX uses a new session/process group; Windows uses `taskkill /T`.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

const windows = process.platform === 'win32';
const live = new Set<ChildProcess>();
let exitHookInstalled = false;

function signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (windows) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try { process.kill(-child.pid, signal); } catch { /* group already gone */ }
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Server shutdown must not leave harness trees running unattended.
  process.once('exit', () => { for (const child of live) signalTree(child, 'SIGKILL'); });
}

export type TreeProcess = {
  child: ChildProcess;
  /** Resolves with the exit code (null when killed by a signal) once the root exits. */
  exited: Promise<number | null>;
  /** SIGTERM the whole tree, then SIGKILL after `graceMs`. Idempotent. */
  stop(graceMs?: number): Promise<void>;
};

export function spawnTree(command: string, args: string[], options: { cwd: string; env: Record<string, string> }): TreeProcess {
  const child = spawn(command, args, {
    cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'],
    detached: !windows, windowsHide: true,
  });
  live.add(child);
  installExitHook();
  const exited = new Promise<number | null>(resolve => {
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      live.delete(child);
      // Reap anything the harness left behind in its group (background shells, servers).
      signalTree(child, 'SIGKILL');
      resolve(code);
    };
    child.once('exit', code => finish(code));
    child.once('error', () => finish(null));
  });
  let stopping: Promise<void> | undefined;
  const stop = (graceMs = 3000) => stopping ??= (async () => {
    signalTree(child, 'SIGTERM');
    const timer = setTimeout(() => signalTree(child, 'SIGKILL'), graceMs);
    await exited;
    clearTimeout(timer);
  })();
  return { child, exited, stop };
}

/** Whether a POSIX process group still has members (used by tests and leak checks). */
export function groupAlive(pid: number): boolean {
  if (windows) return false;
  try { process.kill(-pid, 0); return true; } catch { return false; }
}
