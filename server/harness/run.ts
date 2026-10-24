// Shared process plumbing for adapters: binary lookup, bounded capture and JSONL streaming.
import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { spawnTree } from '../platform/process-tree';
import type { RunError } from './types';

export class BinaryError extends Error {}

/** The override path (must be an executable file) or a PATH lookup of `name`. */
export function resolveBinary(name: string, override: string | undefined, env: Record<string, string | undefined>): string {
  const wanted = override?.trim();
  if (wanted) {
    if (!isAbsolute(wanted)) throw new BinaryError(`The ${name} path override must be absolute: ${wanted}`);
    try {
      if (!statSync(wanted).isFile()) throw new Error('not a file');
      if (process.platform !== 'win32') accessSync(wanted, constants.X_OK);
    } catch { throw new BinaryError(`The ${name} path override is not an executable file: ${wanted}`); }
    return wanted;
  }
  const found = Bun.which(name, { PATH: env.PATH ?? env.Path ?? '' });
  if (!found) throw new BinaryError(`${name} was not found on PATH.`);
  return found;
}

/** Keeps the last `max` characters of a growing text. */
class Tail {
  private text = '';
  constructor(private readonly max: number) {}
  push(chunk: string) { this.text = (this.text + chunk).slice(-this.max); }
  toString() { return this.text; }
}

export type Captured = { code: number | null; stdout: string; stderr: string; timedOut: boolean };

/** Run a short command (version, auth status) with bounded output and a deadline. */
export async function capture(command: string, args: string[], options: { cwd?: string; env: Record<string, string>; timeoutMs?: number; signal?: AbortSignal; stdin?: string }): Promise<Captured> {
  const tree = spawnTree(command, args, { cwd: options.cwd ?? process.cwd(), env: options.env });
  const stdout = new Tail(256 * 1024), stderr = new Tail(64 * 1024);
  tree.child.stdout!.setEncoding('utf8').on('data', (chunk: string) => stdout.push(chunk));
  tree.child.stderr!.setEncoding('utf8').on('data', (chunk: string) => stderr.push(chunk));
  tree.child.stdin!.on('error', () => {});
  tree.child.stdin!.end(options.stdin ?? '');
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void tree.stop(500); }, options.timeoutMs ?? 15_000);
  const abort = () => void tree.stop(500);
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  try {
    const code = await tree.exited;
    return { code, stdout: stdout.toString(), stderr: stderr.toString(), timedOut };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}

export type StreamControl = {
  /** Kill the tree and settle with this guard outcome. */
  halt(status: 'refused' | 'stopped' | 'failed', error: RunError): void;
};

export type StreamOutcome = {
  exitCode: number | null;
  stderrTail: string;
  cancelled: boolean;
  halted?: { status: 'refused' | 'stopped' | 'failed'; error: RunError };
  /** Lines that were not JSON objects (count only). */
  invalidLines: number;
  spawnError?: string;
};

const MAX_LINE = 16 * 1024 * 1024;

/**
 * Spawn a JSONL-emitting CLI, write the prompt to stdin and dispatch each JSON object line.
 * Lines longer than 16 MiB are skipped without buffering them whole (pi's `agent_end` repeats the transcript).
 */
export async function streamJsonl(command: string, args: string[], options: {
  cwd: string; env: Record<string, string>; stdin: string; signal?: AbortSignal;
  onObject(value: Record<string, unknown>, control: StreamControl): void;
}): Promise<StreamOutcome> {
  let tree;
  try { tree = spawnTree(command, args, { cwd: options.cwd, env: options.env }); }
  catch (error) { return { exitCode: null, stderrTail: '', cancelled: false, invalidLines: 0, spawnError: error instanceof Error ? error.message : String(error) }; }
  const stderr = new Tail(8 * 1024);
  const stdoutClosed = new Promise(resolve => tree.child.stdout!.once('close', resolve));
  let spawnError: string | undefined;
  tree.child.once('error', error => { spawnError = error.message; });
  let halted: StreamOutcome['halted'];
  let cancelled = false, invalidLines = 0;
  const control: StreamControl = {
    halt(status, error) {
      if (halted || cancelled) return;
      halted = { status, error };
      void tree.stop(500);
    },
  };
  let buffer = '', skipping = false;
  const dispatch = (line: string) => {
    const text = line.trim();
    if (!text) return;
    let value: unknown;
    try { value = JSON.parse(text); } catch { invalidLines++; return; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) { invalidLines++; return; }
    if (halted || cancelled) return;
    try { options.onObject(value as Record<string, unknown>, control); }
    catch (error) { control.halt('failed', { code: 'adapter_error', message: error instanceof Error ? error.message : String(error) }); }
  };
  tree.child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    let start = 0;
    for (let index = chunk.indexOf('\n'); index !== -1; index = chunk.indexOf('\n', start)) {
      const piece = chunk.slice(start, index);
      if (skipping) skipping = false; else dispatch(buffer + piece);
      buffer = '';
      start = index + 1;
    }
    if (skipping) return;
    buffer += chunk.slice(start);
    if (buffer.length > MAX_LINE) { buffer = ''; skipping = true; invalidLines++; }
  });
  tree.child.stderr!.setEncoding('utf8').on('data', (chunk: string) => stderr.push(chunk));
  tree.child.stdin!.on('error', () => {});
  tree.child.stdin!.end(options.stdin);
  const abort = () => { if (!halted) cancelled = true; void tree.stop(500); };
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  try {
    const exitCode = await tree.exited;
    // Let buffered stdout drain; a descendant that escaped the group must not hold the run open.
    await Promise.race([stdoutClosed, Bun.sleep(2000)]);
    if (buffer && !skipping) dispatch(buffer);
    return { exitCode, stderrTail: stderr.toString(), cancelled, halted, invalidLines, ...(spawnError ? { spawnError } : {}) };
  } finally {
    options.signal?.removeEventListener('abort', abort);
  }
}

/** Head and tail of `text` within `max` characters, with an omission marker. */
export function boundText(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const marker = `\n…[${text.length - max} characters omitted]…\n`;
  const keep = Math.max(0, max - marker.length);
  const head = Math.ceil(keep * 0.6);
  return { text: text.slice(0, head) + marker + text.slice(text.length - (keep - head)), truncated: true };
}

export const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export const num = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0;
export const str = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;

/** One owner-visible progress line. */
export function line(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
