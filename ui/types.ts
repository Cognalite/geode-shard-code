// Route payloads as the UI reads them (shapes defined by `server/routes.ts`).
import type { ChangedFile } from '../server/git/service';
import type { Worktree } from '../server/git/worktrees';
import type { Detection, HarnessId, RateLimitReport, Usage } from '../server/harness/types';
import type { CodeSettings } from '../server/settings';

export type { CodeSettings, Detection, HarnessId, RateLimitReport, Worktree };

export type GitFile = ChangedFile & { delegation?: { id: string; harness: HarnessId; title: string; confidence?: 'reported' | 'observed'; changedSince: boolean } };
export type GitSummary =
  | { repo: false; folder: string }
  | { repo: true; folder: string; root: string; branch: string | null; head: string | null; upstream: string | null; ahead: number; behind: number;
      totals: { files: number; additions: number; deletions: number }; files: GitFile[]; running: { id: string; title: string; harness: HarnessId }[] };
export type FileDiff = { path: string; status: string; patch: string; truncated: boolean; binary: boolean };
export type BranchList = { branches: { name: string; head: string; upstream?: string; current: boolean }[]; more: number; worktrees: Worktree[] };
export type DelegationSummary = {
  id: string; chatId: string; harness: HarnessId; title: string; folder: string; worktree?: { path: string; branch: string | null };
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'refused' | 'stopped' | 'interrupted';
  startedAt: number; endedAt?: number; progress?: string; error?: string; files: number; usage?: Usage; reply?: string;
};
export type HarnessView = {
  detections: Record<HarnessId, Detection>;
  usage: Partial<Record<HarnessId, { reports: RateLimitReport[]; at: number; source: 'live' | 'last-run' }>>;
  checkedAt: number;
  running: number;
};

export const HARNESS_LABELS: Record<HarnessId, string> = { claude: 'Claude Code', codex: 'Codex', pi: 'pi' };
export const HARNESS_ORDER: HarnessId[] = ['claude', 'codex', 'pi'];
