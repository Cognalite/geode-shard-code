// The adapter contract every harness (Claude Code, Codex, pi) implements.
// Adapters are pure process drivers: they know nothing about chats, jobs or Geode state.

export const HARNESS_IDS = ['claude', 'codex', 'pi'] as const;
export type HarnessId = typeof HARNESS_IDS[number];

export const HARNESS_NAMES: Record<HarnessId, string> = { claude: 'Claude Code', codex: 'Codex', pi: 'pi' };

/** How the CLI is signed in. Only `plan` may run a delegation (D7). */
export type AuthMode = 'plan' | 'api-key' | 'signed-out' | 'unknown';

export type Detection = {
  harness: HarnessId;
  name: string;
  installed: boolean;
  /** Resolved executable path, when found. */
  path?: string;
  version?: string;
  auth: { mode: AuthMode; detail?: string };
  /** Installed, version readable and signed in with the plan. */
  usable: boolean;
  /** Owner-readable reason when not usable. */
  problem?: string;
};

/** Per-harness permission profiles (D8). The first value of each list is the default. */
export const PERMISSION_PROFILES = {
  claude: ['bypassPermissions', 'acceptEdits', 'plan'],
  codex: ['full', 'workspace-write', 'read-only'],
  pi: ['unrestricted', 'read-only'],
} as const satisfies Record<HarnessId, readonly string[]>;
export type PermissionProfile<H extends HarnessId = HarnessId> = typeof PERMISSION_PROFILES[H][number];

/** Effort values each CLI accepts; '' leaves the CLI's own default. */
export const EFFORTS = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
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
  /** Never started work: missing CLI, wrong sign-in, bad options or a billing guard before the first turn. */
  | 'refused'
  /** Stopped mid-run by a billing guard (for example Claude Code overage). */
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
  /** The billing route the adapter verified before work started, for owner-facing records. */
  billing?: string;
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
  /** Base environment before scrubbing; defaults to `process.env`. */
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
  /** Start (or resume with `options.resume`) one delegation and settle with its bounded result. Never throws. */
  run(options: RunOptions): Promise<RunResult>;
  /** Current plan usage windows, when the CLI can report them outside a run. */
  planUsage?(options?: DetectOptions): Promise<RateLimitReport[]>;
}
