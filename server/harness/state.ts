// Per-run bookkeeping shared by adapters: session id, files, usage, rate limits and the final result.
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { boundText, line, type StreamOutcome } from './run';
import { emptyUsage, type FileKind, type HarnessEvent, type HarnessId, type RateLimitReport, type RunError, type RunOptions, type RunResult, type RunStatus, type Usage } from './types';

export const DEFAULT_RESULT_CHARS = 32_000;

export class RunState {
  sessionId?: string;
  billing?: string;
  finalText = '';
  usage: Usage = emptyUsage();
  readonly files = new Map<string, FileKind | undefined>();
  readonly rateLimits = new Map<string, RateLimitReport>();
  private readonly started = Date.now();

  constructor(readonly harness: HarnessId, private readonly options: RunOptions) {}

  private emit(event: HarnessEvent) {
    try { this.options.onEvent?.(event); } catch { /* observers never break a run */ }
  }

  session(id: string) {
    if (!id || id === this.sessionId) return;
    this.sessionId = id;
    this.emit({ type: 'session', sessionId: id });
  }

  progress(text: string) {
    const value = line(text);
    if (value) this.emit({ type: 'progress', text: value });
  }

  /** Records a harness-reported write; paths inside `cwd` become relative. */
  file(path: string, kind?: FileKind) {
    if (!path) return;
    const absolute = isAbsolute(path) ? path : resolve(this.options.cwd, path);
    const inside = relative(this.options.cwd, absolute);
    const key = inside && !inside.startsWith('..') && !isAbsolute(inside) ? inside.split(sep).join('/') : absolute;
    const previous = this.files.get(key);
    this.files.set(key, previous === 'add' && kind === 'modify' ? 'add' : kind ?? previous);
    this.emit({ type: 'file', path: key, ...(kind ? { kind } : {}) });
  }

  setUsage(usage: Usage) {
    this.usage = usage;
    this.emit({ type: 'usage', usage });
  }

  rateLimit(report: RateLimitReport) {
    this.rateLimits.set(report.window, report);
    this.emit({ type: 'rate-limit', report });
  }

  result(status: RunStatus, outcome: Pick<StreamOutcome, 'exitCode'> | undefined, error?: RunError): RunResult {
    const bounded = boundText(this.finalText, this.options.maxResultChars ?? DEFAULT_RESULT_CHARS);
    return {
      harness: this.harness, status,
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      text: bounded.text, truncated: bounded.truncated,
      ...(error ? { error } : {}),
      filesTouched: [...this.files.keys()],
      usage: this.usage,
      rateLimits: [...this.rateLimits.values()],
      durationMs: Date.now() - this.started,
      exitCode: outcome?.exitCode ?? null,
      ...(this.billing ? { billing: this.billing } : {}),
    };
  }
}

/** The settled status for a stream that ended without the adapter deciding otherwise. */
export function settle(state: RunState, outcome: StreamOutcome, decided: { status: RunStatus; error?: RunError } | undefined, name: string): RunResult {
  if (outcome.spawnError) return state.result('refused', outcome, { code: 'spawn_failed', message: `${name} could not start: ${outcome.spawnError}` });
  if (outcome.halted) return state.result(outcome.halted.status, outcome, outcome.halted.error);
  if (outcome.cancelled) return state.result('cancelled', outcome, { code: 'cancelled', message: `The ${name} delegation was stopped.` });
  if (decided) return state.result(decided.status, outcome, decided.error);
  const detail = outcome.stderrTail.trim().split('\n').slice(-5).join('\n');
  return state.result('failed', outcome, { code: 'harness_exited', message: `${name} exited (code ${outcome.exitCode ?? 'signal'}) without a final result.${detail ? `\n${detail}` : ''}` });
}

export const refused = (harness: HarnessId, options: RunOptions, error: RunError): RunResult => new RunState(harness, options).result('refused', undefined, error);
