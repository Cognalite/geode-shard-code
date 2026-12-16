// GitHub pull request inspection and management via the owner's `gh` CLI (inherits existing `gh auth`).
import { runProgram } from '@geode/shard-sdk/server';
import { GitError, runGit, stderrTail } from './exec';

export interface PullRequestCheck {
  name: string;
  status: string;
  conclusion: string | null;
  url?: string;
}

export interface PullRequestSummary {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
  author: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  reviewDecision: string | null;
  mergeable: string | null;
  checksState: 'pass' | 'fail' | 'pending' | 'none';
  checksTotal: number;
  checksPassed: number;
  checksFailed: number;
  checksPending: number;
}

export interface PullRequestFile { path: string; additions: number; deletions: number }
export interface PullRequestDetail extends PullRequestSummary {
  body: string;
  checks: PullRequestCheck[];
  files: PullRequestFile[];
  commentsCount: number;
}
export interface PullRequestListResult {
  available: boolean;
  reason?: string;
  currentBranch: string | null;
  currentPr: PullRequestSummary | null;
  prs: PullRequestSummary[];
}
export interface GhOptions { signal?: AbortSignal; timeoutMs?: number; maxBytes?: number }

interface GhResult { code: number; stdout: string; stderr: string; notFound?: boolean }

const SUMMARY_FIELDS = 'number,title,url,state,isDraft,headRefName,baseRefName,author,updatedAt,additions,deletions,changedFiles,reviewDecision,mergeable,statusCheckRollup';
const DETAIL_FIELDS = `${SUMMARY_FIELDS},body,files,comments`;
const PASS_OUTCOMES = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAIL_OUTCOMES = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE']);

function ghEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) env[name] = value;
  env.GH_PROMPT_DISABLED = '1';
  env.NO_COLOR = '1';
  env.CLICOLOR = '0';
  return env;
}

async function runGh(cwd: string, args: string[], options: GhOptions = {}): Promise<GhResult> {
  if (options.signal?.aborted) throw new GitError('cancelled', 'The pull request operation was cancelled.');
  try {
    const res = await runProgram('gh', args, {
      cwd,
      env: ghEnv(),
      graceMs: 0,
      timeoutMs: options.timeoutMs ?? 30_000,
      maxOutputBytes: options.maxBytes ?? 8 * 1024 * 1024,
      signal: options.signal,
    });
    if (options.signal?.aborted) throw new GitError('cancelled', 'The pull request operation was cancelled.');
    return { code: res.code ?? 1, stdout: res.stdout, stderr: res.stderr };
  } catch (error) {
    if (error instanceof GitError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if ((error as { code?: string }).code === 'ENOENT' || /ENOENT|not found|cannot find/i.test(message)) {
      return { code: 127, stdout: '', stderr: message, notFound: true };
    }
    throw new GitError('gh_unavailable', `gh could not start: ${message}`);
  }
}

function unavailableReason(result: GhResult): string | null {
  if (result.notFound) return 'GitHub CLI (gh) is not installed.';
  const text = `${result.stderr}\n${result.stdout}`;
  if (/ENOENT|not recognized|command not found/i.test(text)) return 'GitHub CLI (gh) is not installed.';
  if (/not logged into any GitHub hosts|gh auth login|To get started with GitHub CLI/i.test(text)) {
    return 'Sign in with `gh auth login` to view and manage pull requests.';
  }
  if (/no git remotes found|none of the git remotes|not a git repository/i.test(text)) {
    return 'No GitHub remote is configured for this repository.';
  }
  return null;
}

function ghError(action: string, result: GhResult): GitError {
  const detail = stderrTail(result.stderr, 4) || stderrTail(result.stdout, 2) || `exit code ${result.code}`;
  return new GitError('gh_failed', `gh ${action} failed: ${detail}`, result.stderr);
}

type RawCheck = { name?: string; context?: string; status?: string; state?: string; conclusion?: string | null; detailsUrl?: string; targetUrl?: string };
type RawPr = {
  number?: number; title?: string; url?: string; state?: string; isDraft?: boolean;
  headRefName?: string; baseRefName?: string; author?: { login?: string; name?: string } | null;
  updatedAt?: string; additions?: number; deletions?: number; changedFiles?: number;
  reviewDecision?: string | null; mergeable?: string | null; statusCheckRollup?: RawCheck[] | null;
  body?: string | null; files?: { path?: string; additions?: number; deletions?: number }[] | null;
  comments?: unknown[] | null;
};

function normalizeChecks(rollup: RawCheck[] | null | undefined) {
  const checks: PullRequestCheck[] = [];
  let passed = 0, failed = 0, pending = 0;
  for (const raw of Array.isArray(rollup) ? rollup : []) {
    const name = raw.name || raw.context || 'Check';
    const status = (raw.status || raw.state || '').toUpperCase();
    const conclusion = raw.conclusion ? raw.conclusion.toUpperCase() : null;
    const url = raw.detailsUrl || raw.targetUrl;
    checks.push({ name, status: status || 'UNKNOWN', conclusion, ...(url ? { url } : {}) });
    const outcome = conclusion || status;
    if (PASS_OUTCOMES.has(outcome)) passed++;
    else if (FAIL_OUTCOMES.has(outcome)) failed++;
    else pending++;
  }
  const total = checks.length;
  const checksState: PullRequestSummary['checksState'] = !total ? 'none' : failed > 0 ? 'fail' : pending > 0 ? 'pending' : 'pass';
  return { checks, checksState, checksTotal: total, checksPassed: passed, checksFailed: failed, checksPending: pending };
}

function normalizeSummaryWithChecks(raw: RawPr): { summary: PullRequestSummary; checks: PullRequestCheck[] } {
  const { checks, checksState, checksTotal, checksPassed, checksFailed, checksPending } = normalizeChecks(raw.statusCheckRollup);
  return {
    checks,
    summary: {
      number: Number(raw.number ?? 0),
      title: String(raw.title ?? ''),
      url: String(raw.url ?? ''),
      state: String(raw.state ?? 'OPEN').toUpperCase(),
      isDraft: Boolean(raw.isDraft),
      headRefName: String(raw.headRefName ?? ''),
      baseRefName: String(raw.baseRefName ?? ''),
      author: raw.author?.login || raw.author?.name || 'unknown',
      updatedAt: String(raw.updatedAt ?? ''),
      additions: Number(raw.additions ?? 0),
      deletions: Number(raw.deletions ?? 0),
      changedFiles: Number(raw.changedFiles ?? 0),
      reviewDecision: raw.reviewDecision || null,
      mergeable: raw.mergeable || null,
      checksState, checksTotal, checksPassed, checksFailed, checksPending,
    },
  };
}

const normalizeSummary = (raw: RawPr): PullRequestSummary => normalizeSummaryWithChecks(raw).summary;

function normalizeDetail(raw: RawPr): PullRequestDetail {
  const { summary, checks } = normalizeSummaryWithChecks(raw);
  const files: PullRequestFile[] = Array.isArray(raw.files)
    ? raw.files.filter(f => typeof f?.path === 'string').map(f => ({ path: f.path!, additions: Number(f.additions ?? 0), deletions: Number(f.deletions ?? 0) }))
    : [];
  return { ...summary, body: typeof raw.body === 'string' ? raw.body : '', checks, files, commentsCount: Array.isArray(raw.comments) ? raw.comments.length : 0 };
}

function assertPrNumber(num: number): number {
  if (!Number.isInteger(num) || num <= 0) throw new GitError('invalid_pr', 'Pull request number must be a positive integer.');
  return num;
}

async function currentBranchName(cwd: string, signal?: AbortSignal): Promise<string | null> {
  const res = await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], { signal, timeoutMs: 5_000 }).catch(() => null);
  const branch = res?.code === 0 ? res.stdout.trim() : '';
  return branch && branch !== 'HEAD' ? branch : null;
}

async function runPrAction(cwd: string, action: string, prNumber: number, extraArgs: string[], options: GhOptions = {}): Promise<void> {
  const num = assertPrNumber(prNumber);
  const res = await runGh(cwd, ['pr', action, String(num), ...extraArgs], options);
  if (res.code !== 0) throw ghError(`pr ${action}`, res);
}

export async function listPullRequests(cwd: string, options: GhOptions = {}): Promise<PullRequestListResult> {
  const [currentBranch, listRes] = await Promise.all([
    currentBranchName(cwd, options.signal),
    runGh(cwd, ['pr', 'list', '--state', 'open', '--limit', '30', '--json', SUMMARY_FIELDS], options),
  ]);
  if (listRes.code !== 0) {
    const reason = unavailableReason(listRes);
    if (reason) return { available: false, reason, currentBranch, currentPr: null, prs: [] };
    throw ghError('pr list', listRes);
  }
  let rawList: RawPr[] = [];
  try {
    const parsed = JSON.parse(listRes.stdout || '[]');
    if (Array.isArray(parsed)) rawList = parsed as RawPr[];
  } catch {
    throw new GitError('gh_parse_failed', 'Could not parse pull request list from gh.');
  }
  const prs = rawList.map(normalizeSummary);
  let currentPr: PullRequestSummary | null = currentBranch ? (prs.find(pr => pr.headRefName === currentBranch) ?? null) : null;
  if (!currentPr && currentBranch) {
    const viewRes = await runGh(cwd, ['pr', 'view', '--json', SUMMARY_FIELDS], options);
    if (viewRes.code === 0 && viewRes.stdout.trim()) {
      try { currentPr = normalizeSummary(JSON.parse(viewRes.stdout) as RawPr); } catch { /* ignore */ }
    }
  }
  return { available: true, currentBranch, currentPr, prs };
}

export async function getPullRequestDetail(cwd: string, prNumber: number, options: GhOptions = {}): Promise<PullRequestDetail> {
  const num = assertPrNumber(prNumber);
  const res = await runGh(cwd, ['pr', 'view', String(num), '--json', DETAIL_FIELDS], options);
  if (res.code !== 0) throw ghError('pr view', res);
  try {
    return normalizeDetail(JSON.parse(res.stdout) as RawPr);
  } catch {
    throw new GitError('gh_parse_failed', `Could not parse pull request #${num} from gh.`);
  }
}

export async function createPullRequest(
  cwd: string,
  input: { title: string; body?: string; base?: string; draft?: boolean },
  options: GhOptions = {},
): Promise<PullRequestDetail> {
  const title = input.title.trim();
  if (!title) throw new GitError('invalid_pr', 'Enter a pull request title.');
  // Push the current branch upstream if it has no tracking branch yet so `gh pr create` stays non-interactive.
  const upstream = await runGit(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { signal: options.signal, timeoutMs: 5_000 });
  if (upstream.code !== 0) {
    const pushed = await runGit(cwd, ['push', '-u', 'origin', 'HEAD'], { signal: options.signal, timeoutMs: 60_000 });
    if (pushed.code !== 0) {
      throw new GitError('git_push_failed', `Could not push branch before creating PR: ${stderrTail(pushed.stderr, 4) || `exit code ${pushed.code}`}`);
    }
  }
  const args = ['pr', 'create', '--title', title, '--body', input.body ?? ''];
  if (input.base?.trim()) args.push('--base', input.base.trim());
  if (input.draft) args.push('--draft');
  const created = await runGh(cwd, args, { ...options, timeoutMs: 60_000 });
  if (created.code !== 0) throw ghError('pr create', created);
  const urlMatch = created.stdout.match(/\/pull\/(\d+)\b/);
  if (urlMatch) return getPullRequestDetail(cwd, Number(urlMatch[1]), options);
  const viewRes = await runGh(cwd, ['pr', 'view', '--json', DETAIL_FIELDS], options);
  if (viewRes.code !== 0) throw ghError('pr view', viewRes);
  return normalizeDetail(JSON.parse(viewRes.stdout) as RawPr);
}

export const checkoutPullRequest = (cwd: string, prNumber: number, options: GhOptions = {}) =>
  runPrAction(cwd, 'checkout', prNumber, [], { ...options, timeoutMs: 60_000 });

export const mergePullRequest = (cwd: string, prNumber: number, method: 'merge' | 'squash' | 'rebase' = 'squash', options: GhOptions = {}) =>
  runPrAction(cwd, 'merge', prNumber, [method === 'merge' ? '--merge' : method === 'rebase' ? '--rebase' : '--squash'], { ...options, timeoutMs: 60_000 });

export const markPullRequestReady = (cwd: string, prNumber: number, options: GhOptions = {}) =>
  runPrAction(cwd, 'ready', prNumber, [], options);

export const closePullRequest = (cwd: string, prNumber: number, options: GhOptions = {}) =>
  runPrAction(cwd, 'close', prNumber, [], options);

export const reopenPullRequest = (cwd: string, prNumber: number, options: GhOptions = {}) =>
  runPrAction(cwd, 'reopen', prNumber, [], options);

export function commentPullRequest(cwd: string, prNumber: number, body: string, options: GhOptions = {}): Promise<void> {
  const clean = body.trim();
  if (!clean) throw new GitError('invalid_comment', 'Comment cannot be empty.');
  return runPrAction(cwd, 'comment', prNumber, ['--body', clean], options);
}
