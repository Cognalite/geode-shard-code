// Shared wire types for Code Mode v2 (server & UI).

export const HARNESS_IDS = ['claude', 'codex', 'agy'] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

export const HARNESS_NAMES: Record<HarnessId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
};

export const PERMISSION_MODES = ['supervised', 'auto-accept-edits', 'auto', 'full-access'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const PERMISSION_LABELS: Record<PermissionMode, string> = {
  supervised: 'Supervised',
  'auto-accept-edits': 'Auto-accept edits',
  auto: 'Auto',
  'full-access': 'Full access',
};

export const SUPPORTED_PERMISSION_MODES: Record<HarnessId, readonly PermissionMode[]> = {
  claude: ['supervised', 'auto-accept-edits', 'auto', 'full-access'],
  codex: ['supervised', 'auto-accept-edits', 'full-access'],
  agy: ['supervised', 'auto-accept-edits', 'auto', 'full-access'],
};

export const EFFORTS: Record<HarnessId, readonly string[]> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  agy: ['low', 'medium', 'high', 'xhigh', 'max'],
};

export interface CodeModel {
  id: string;
  name: string;
  description?: string;
  efforts: string[];
  defaultEffort?: string;
  isDefault?: boolean;
}

export interface RateLimitWindow {
  window: string;
  label?: string;
  usedPercent?: number;
  resetAt?: number;
  overage?: boolean;
  updatedAt: number;
}

export interface HarnessDetection {
  id: HarnessId;
  name: string;
  installed: boolean;
  authenticated: boolean;
  usable: boolean;
  version?: string;
  binaryPath?: string;
  authSummary?: string;
  reason?: string;
  models: string[];
  modelCatalog?: CodeModel[];
  efforts: string[];
  supportedPermissionModes: PermissionMode[];
  supportsSteer: boolean;
  rateLimits: RateLimitWindow[];
  checkedAt: number;
}

export interface HarnessSettings {
  enabled: boolean;
  binaryPath: string;
  model: string;
  effort: string;
  permissionMode: PermissionMode;
  env: Record<string, string>;
  args: string[];
  disabledModels?: string[];
  customModels?: string[];
}

export interface WorktreeSettings {
  location: string;
  branchPrefix: string;
  autoCleanup: boolean;
}

export interface CodeSettings {
  defaultHarness: 'auto' | HarnessId;
  forwardConnectorsMcp: boolean;
  harnesses: Record<HarnessId, HarnessSettings>;
  worktrees: WorktreeSettings;
}

export interface ProjectSettingsOverrides {
  defaultHarness?: 'auto' | HarnessId;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
}

export interface CodeAutomationConfig {
  projectId?: string | null;
  harness?: HarnessId;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  bindThreadId?: string | null;
  worktree?: boolean;
}

export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  defaultBranch: string | null;
  settings: ProjectSettingsOverrides;
  createdAt: number;
  updatedAt: number;
}

export type ThreadStatus = 'idle' | 'running' | 'interrupted' | 'error';

export interface ThreadRecord {
  id: string;
  projectId: string | null;
  parentThreadId: string | null;
  title: string;
  harness: HarnessId;
  model: string;
  effort: string;
  permissionMode: PermissionMode;
  cwd: string;
  worktreePath: string | null;
  worktreeBranch: string | null;
  nativeSessionId: string | null;
  status: ThreadStatus;
  unread: boolean;
  needsYou: boolean;
  automationHidden?: boolean;
  settledAt: number | null;
  createdAt: number;
  lastPromptAt: number | null;
  updatedAt: number;
}

export interface AttachmentRef {
  id: string;
  name: string;
  mime: string;
  size: number;
  image: boolean;
  /** Server-local path inside `<storage>/private/attachments/<threadId>/` (omitted from public browser JSON). */
  localPath?: string;
}

export interface TurnUsage {
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
  /** Only present when reported positive (> 0); never $0.0000. */
  costUsd?: number;
  partial?: boolean;
}

export const USAGE_RANGES = ['today', '7d', '30d', 'all'] as const;
export type UsageRange = (typeof USAGE_RANGES)[number];

export interface HarnessUsageAggregate {
  harness: HarnessId;
  turns: number;
  threads: number;
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
  totalTokens: number;
  costUsd: number;
  costTurns: number;
  lastActiveAt: number | null;
}

export interface CodeUsageSummary {
  range: UsageRange;
  since: number | null;
  harnesses: Record<HarnessId, HarnessUsageAggregate>;
  totals: Omit<HarnessUsageAggregate, 'harness' | 'lastActiveAt'>;
  updatedAt: number;
}

export interface SlashItem {
  name: string;
  kind: 'command' | 'skill';
  source: string;
  description: string;
  argumentHint?: string;
}

export type TurnStatus = 'running' | 'completed' | 'stopped' | 'interrupted' | 'failed';

export interface TurnRecord {
  id: string;
  threadId: string;
  seq: number;
  status: TurnStatus;
  userText: string;
  attachments: AttachmentRef[];
  usage: TurnUsage | null;
  startedAt: number;
  finishedAt: number | null;
  error: string | null;
}

export type TimelineEventKind =
  | 'text_delta'
  | 'text'
  | 'reasoning'
  | 'tool_call'
  | 'tool_result'
  | 'file_diff'
  | 'html_render'
  | 'present_table'
  | 'delegation'
  | 'geode_delegation'
  | 'approval'
  | 'question'
  | 'secret_request'
  | 'notice';

export interface TimelineEventRecord {
  id: string;
  threadId: string;
  turnId: string | null;
  seq: number;
  kind: TimelineEventKind;
  payload: Record<string, unknown>;
  createdAt: number;
}

export type DelegationStatus = 'working' | 'result_available' | 'failed' | 'cancelled';

export interface DelegationRecord {
  id: string;
  parentThreadId: string;
  childThreadId: string;
  title: string;
  harness: HarnessId;
  model: string;
  isolation: 'shared' | 'worktree';
  status: DelegationStatus;
  summary: string | null;
  createdAt: number;
  finishedAt: number | null;
}

export type PendingRequestKind = 'approval' | 'question' | 'secret';
export type PendingRequestStatus = 'pending' | 'resolved' | 'cancelled';

export interface PendingRequestRecord {
  id: string;
  threadId: string;
  kind: PendingRequestKind;
  payload: Record<string, unknown>;
  status: PendingRequestStatus;
  response: Record<string, unknown> | null;
  createdAt: number;
  resolvedAt: number | null;
  /** Set when bubbled up from a delegated child thread. */
  childThreadId?: string;
  childTitle?: string;
}

export interface QueuedMessageRecord {
  id: string;
  threadId: string;
  seq: number;
  text: string;
  attachments: AttachmentRef[];
  createdAt: number;
}

export interface StatusBadgeState {
  running: number;
  needsYou: number;
  unread: number;
}

export interface GeodeDelegationStep {
  id: string;
  kind: 'tool' | 'text';
  name?: string;
  summary: string;
  status: 'running' | 'done' | 'failed';
  at: number;
}

export interface GeodeDelegationFile {
  id: string;
  name: string;
  mime?: string;
  size?: number;
  image?: boolean;
  stagedPath?: string;
  previewUrl?: string;
}

export type GeodeDelegationStatus = 'working' | 'needs_approval' | 'result_available' | 'failed' | 'cancelled';

export interface GeodeDelegationRecord {
  id: string;
  parentThreadId: string;
  geodeChatId: string;
  title: string;
  provider: string;
  model: string;
  status: GeodeDelegationStatus;
  phase?: string | null;
  steps: GeodeDelegationStep[];
  summary: string | null;
  error?: string | null;
  files: GeodeDelegationFile[];
  createdAt: number;
  finishedAt: number | null;
}

export interface ThreadDetailPayload {
  thread: ThreadRecord;
  turns: TurnRecord[];
  events: TimelineEventRecord[];
  pendingRequests: PendingRequestRecord[];
  queue: QueuedMessageRecord[];
  delegations: DelegationRecord[];
  geodeDelegations?: GeodeDelegationRecord[];
}

export interface BootstrapPayload {
  projects: ProjectRecord[];
  threads: ThreadRecord[];
  settings: CodeSettings;
  settingsRevision: string;
  harnesses: HarnessDetection[];
  statusBadge: StatusBadgeState;
}

export type SseEventType =
  | 'hello'
  | 'project.upsert'
  | 'project.delete'
  | 'thread.upsert'
  | 'thread.delete'
  | 'turn.upsert'
  | 'event.append'
  | 'events.compacted'
  | 'request.upsert'
  | 'queue.updated'
  | 'delegation.upsert'
  | 'geode_delegation.upsert'
  | 'harnesses.updated'
  | 'settings.updated'
  | 'status.updated'
  | 'git.changed';

export interface SseEnvelope {
  type: SseEventType;
  threadId?: string;
  data: unknown;
  at: number;
}
