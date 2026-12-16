// Shared harness process helpers: binary lookup, bounded short captures, detection scaffolding, and attachment blocks.
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { findExecutable, runProgram } from '@geode/shard-sdk/server';
import {
  EFFORTS,
  HARNESS_NAMES,
  SUPPORTED_PERMISSION_MODES,
  type AttachmentRef,
  type HarnessDetection,
  type HarnessId,
  type HarnessSettings,
} from '../../shared/types';
import { scrubEnv } from './env';

export class BinaryError extends Error {
  constructor(message: string) { super(message); }
}

export function resolveBinary(name: string, override: string | undefined, env: Record<string, string | undefined>): string {
  const wanted = override?.trim();
  if (wanted) {
    if (!isAbsolute(wanted)) throw new BinaryError(`The ${name} path override must be absolute: ${wanted}`);
    const found = findExecutable(wanted, { env });
    if (!found) throw new BinaryError(`The ${name} path override is not an executable file: ${wanted}`);
    return found;
  }
  const found = findExecutable(name, { env });
  if (!found) throw new BinaryError(`${name} was not found on PATH.`);
  return found;
}

export type Captured = { code: number | null; stdout: string; stderr: string; timedOut: boolean };

/** Run a short command (version, auth status, model listing) with bounded output and a deadline. */
export async function capture(
  command: string,
  args: string[],
  options: { cwd?: string; env: Record<string, string>; timeoutMs?: number; signal?: AbortSignal; stdin?: string },
): Promise<Captured> {
  const result = await runProgram(command, args, {
    cwd: options.cwd ?? process.cwd(),
    env: options.env,
    ...(options.stdin !== undefined ? { input: options.stdin } : {}),
    timeoutMs: options.timeoutMs ?? 15_000,
    graceMs: 500,
    signal: options.signal,
    maxOutputBytes: 256 * 1024,
  });
  return { code: result.code, stdout: result.stdout, stderr: result.stderr.slice(-64 * 1024), timedOut: result.timedOut };
}

export function baseDetection(id: HarnessId, supportsSteer: boolean, reason?: string): HarnessDetection {
  return {
    id,
    name: HARNESS_NAMES[id],
    installed: false,
    authenticated: false,
    usable: false,
    models: [],
    efforts: [...EFFORTS[id]],
    supportedPermissionModes: [...SUPPORTED_PERMISSION_MODES[id]],
    supportsSteer,
    rateLimits: [],
    checkedAt: Date.now(),
    ...(reason ? { reason } : {}),
  };
}

/** Common CLI detection lifecycle: resolve binary, check `--version`, then run harness-specific auth/model probe. */
export async function detectCliHarness(
  id: HarnessId,
  supportsSteer: boolean,
  settings: HarnessSettings,
  signal: AbortSignal | undefined,
  inspect: (ctx: { binaryPath: string; version: string; env: Record<string, string>; base: HarnessDetection }) => Promise<Partial<HarnessDetection>>,
): Promise<HarnessDetection> {
  const base = baseDetection(id, supportsSteer);
  const env = scrubEnv(id, process.env, settings.env);
  let binaryPath: string;
  try {
    binaryPath = resolveBinary(id, settings.binaryPath, env);
  } catch (error) {
    return { ...base, reason: (error as Error).message };
  }
  try {
    const ver = await capture(binaryPath, ['--version'], { env, timeoutMs: 15_000, signal });
    const parsed = /(\d+\.\d+\.\d+[\w.-]*)/.exec(ver.stdout);
    if (ver.code !== 0 || !parsed) {
      return { ...base, installed: true, binaryPath, reason: `${id} --version failed${ver.timedOut ? ' (timed out)' : ''}.` };
    }
    const extra = await inspect({ binaryPath, version: parsed[1]!, env, base });
    return { ...base, installed: true, binaryPath, version: parsed[1]!, ...extra };
  } catch (error) {
    return { ...base, installed: true, binaryPath, reason: `${HARNESS_NAMES[id]} check failed: ${(error as Error).message}` };
  }
}

/** Build text + attachment prompt blocks, reading inline image bytes in parallel when requested. */
export async function buildAttachmentBlocks(
  text: string,
  attachments: readonly AttachmentRef[],
  makeImage: (att: AttachmentRef, base64: string) => Record<string, unknown>,
): Promise<Array<Record<string, unknown>>> {
  const blocks: Array<Record<string, unknown>> = text ? [{ type: 'text', text }] : [];
  if (!attachments.length) return blocks;
  const resolved = await Promise.all(attachments.map(async att => {
    if (!att.localPath) return null;
    if (att.image) {
      try {
        return makeImage(att, (await readFile(att.localPath)).toString('base64'));
      } catch { /* fall back to path note */ }
    }
    return { type: 'text', text: `[Attached file: ${att.name} at ${att.localPath}]` };
  }));
  for (const item of resolved) if (item) blocks.push(item);
  return blocks;
}

/** Drain and clear a map of pending request resolvers safely. */
export function drainPending<K, V>(map: Map<K, V>, onEntry: (value: V) => void): void {
  if (!map.size) return;
  const entries = [...map.values()];
  map.clear();
  for (const entry of entries) onEntry(entry);
}

export const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export const num = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0;
export const str = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
