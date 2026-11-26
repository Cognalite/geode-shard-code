// The adapter contract every harness (Claude Code, Codex, Antigravity, pi) implements.
// Adapters are pure process drivers: they know nothing about chats, jobs or Geode state.

export const HARNESS_IDS = ['claude', 'codex', 'agy', 'pi'] as const;
export type HarnessId = typeof HARNESS_IDS[number];

export const HARNESS_NAMES: Record<HarnessId, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity', pi: 'pi' };

/** How the CLI is signed in: a subscription plan, an API key, or signed in by a method the CLI does not name. */
export type AuthMode = 'plan' | 'api-key' | 'signed-in' | 'signed-out' | 'unknown';

/** Any sign-in the CLI accepts can run a delegation (D3). */
export const authenticated = (mode: AuthMode) => mode === 'plan' || mode === 'api-key' || mode === 'signed-in';

export type Detection = {
  harness: HarnessId;
  name: string;
  installed: boolean;
  /** Resolved executable path, when found. */
  path?: string;
  version?: string;
  auth: { mode: AuthMode; detail?: string };
  /** Installed, version readable and signed in. */
  usable: boolean;
  /** Owner-readable reason when not usable. */
  problem?: string;
  /** Model ids the CLI lists for its sign-in (Antigravity only). */
  models?: string[];
};

/** Per-harness permission profiles (D8). The first value of each list is the default. */
export const PERMISSION_PROFILES = {
  claude: ['bypassPermissions', 'acceptEdits', 'plan'],
  codex: ['full', 'workspace-write', 'read-only'],
  agy: ['dangerously-skip-permissions', 'accept-edits', 'plan'],
  pi: ['unrestricted', 'read-only'],
} as const satisfies Record<HarnessId, readonly string[]>;
export type PermissionProfile<H extends HarnessId = HarnessId> = typeof PERMISSION_PROFILES[H][number];

/** Effort values each CLI accepts; '' leaves the CLI's own default. */
export const EFFORTS = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  agy: ['low', 'medium', 'high', 'xhigh', 'max'],
  pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
} as const satisfies Record<HarnessId, readonly string[]>;

export type Usage = {
  /** Uncached input tokens. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  /** API-equivalent cost the harness itself reports (Claude Code, pi); never a charge. */
  costUsd?: number;
  turns?: number;
};

export const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });

/** One plan rate-limit window as the harness reports it. */
export type RateLimitReport = {
  harness: HarnessId;
  /** `five_hour`, `seven_day` (Claude Code) or `primary`/`secondary` with `windowMinutes` (Codex). */
  window: string;
  windowMinutes?: number;
  /** 0–100. */
  usedPercent?: number;
  /** Epoch seconds. */
  resetsAt?: number;
  status?: string;
  usingOverage?: boolean;
};

export type FileKind = 'add' | 'modify' | 'delete';

export type HarnessEvent =
  | { type: 'session'; sessionId: string }
  /** One short owner-visible line describing the latest activity. */
  | { type: 'progress'; text: string }
  | { type: 'file'; path: string; kind?: FileKind }
  | { type: 'usage'; usage: Usage }
  | { type: 'rate-limit'; report: RateLimitReport };

export type RunStatus =
  | 'completed'
  /** The harness ran and reported a failure. */
  | 'failed'
  /** Stopped through the AbortSignal. */
  | 'cancelled'
  /** Never started work: missing CLI, no sign-in or bad options. */
  | 'refused'
  /** Stopped mid-run by a billing guard; no adapter does this any more, but older records keep it. */
  | 'stopped';

export type RunError = { code: string; message: string; resetsAt?: number };

export type RunResult = {
  harness: HarnessId;
  status: RunStatus;
  sessionId?: string;
  /** The harness's final reply, bounded. */
  text: string;
  truncated: boolean;
  error?: RunError;
  /** Paths the harness reported writing, relative to `cwd` when inside it. */
  filesTouched: string[];
  usage: Usage;
  rateLimits: RateLimitReport[];
  durationMs: number;
  exitCode: number | null;
};

export type RunOptions = {
  prompt: string;
  /** Working folder; the harness acts there. */
  cwd: string;
  /** Resume this harness session (D6 follow-ups). */
  resume?: string;
  model?: string;
  effort?: string;
  permission?: string;
  /** Codex `workspace-write` network access. */
  network?: boolean;
  /** Owner binary path override; otherwise PATH lookup. */
  binaryPath?: string;
  signal?: AbortSignal;
  onEvent?: (event: HarnessEvent) => void;
  /** Base environment for the child; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Bound for the final reply text. */
  maxResultChars?: number;
};

export type DetectOptions = {
  binaryPath?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
};

export interface HarnessAdapter {
  readonly id: HarnessId;
  readonly name: string;
  /** Presence, version and sign-in mode. Never throws; a broken CLI reports `usable: false`. */
  detect(options?: DetectOptions): Promise<Detection>;
  /** The adapter's option checks, so a caller can refuse bad values before anything starts. */
  validate?(options: RunOptions): RunError | undefined;
  /** Start (or resume with `options.resume`) one delegation and settle with its bounded result. Never throws. */
  run(options: RunOptions): Promise<RunResult>;
  /** Current plan usage windows, when the CLI can report them outside a run. */
  planUsage?(options?: DetectOptions): Promise<RateLimitReport[]>;
}
