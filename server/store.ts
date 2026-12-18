// Durable SQLite store for Code Mode v2 (${storagePath}/private/code.sqlite).
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  HARNESS_IDS,
  type AttachmentRef,
  type CodeUsageSummary,
  type DelegationRecord,
  type DelegationStatus,
  type GeodeDelegationFile,
  type GeodeDelegationRecord,
  type GeodeDelegationStatus,
  type GeodeDelegationStep,
  type HarnessId,
  type HarnessUsageAggregate,
  type PendingRequestKind,
  type PendingRequestRecord,
  type PendingRequestStatus,
  type PermissionMode,
  type ProjectRecord,
  type ProjectSettingsOverrides,
  type QueuedMessageRecord,
  type StatusBadgeState,
  type ThreadRecord,
  type ThreadStatus,
  type TimelineEventKind,
  type TimelineEventRecord,
  type TurnRecord,
  type TurnStatus,
  type TurnUsage,
  type UsageRange,
} from '../shared/types';

export function sanitizeAttachmentsForPublic(attachments: readonly AttachmentRef[]): AttachmentRef[] {
  return attachments.map(({ localPath: _omit, ...pub }) => pub);
}

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

const optStr = (v: unknown): string | null => (v ? String(v) : null);
const optNum = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export class CodeStore {
  readonly db: Database;
  readonly dbPath: string;
  private closed = false;
  private readonly eventSeq = new Map<string, number>();
  private readonly turnSeq = new Map<string, number>();

  constructor(storagePath: string) {
    this.dbPath = join(storagePath, 'private', 'code.sqlite');
    mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    this.db = new Database(this.dbPath, { create: true });
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        default_branch TEXT,
        settings_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        parent_thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        harness TEXT NOT NULL,
        model TEXT NOT NULL,
        effort TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        cwd TEXT NOT NULL,
        worktree_path TEXT,
        worktree_branch TEXT,
        native_session_id TEXT,
        status TEXT NOT NULL,
        unread INTEGER NOT NULL DEFAULT 0,
        needs_you INTEGER NOT NULL DEFAULT 0,
        automation_hidden INTEGER NOT NULL DEFAULT 0,
        settled_at INTEGER,
        created_at INTEGER NOT NULL,
        last_prompt_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        status TEXT NOT NULL,
        user_text TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        usage_json TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        error TEXT
      );

      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        turn_id TEXT REFERENCES turns(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS delegations (
        id TEXT PRIMARY KEY,
        parent_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        child_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        harness TEXT NOT NULL,
        model TEXT NOT NULL,
        isolation TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT,
        created_at INTEGER NOT NULL,
        finished_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS pending_requests (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        response_json TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS queued_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        text TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS geode_delegations (
        id TEXT PRIMARY KEY,
        parent_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        geode_chat_id TEXT NOT NULL,
        title TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        status TEXT NOT NULL,
        phase TEXT,
        steps_json TEXT NOT NULL,
        summary TEXT,
        error TEXT,
        files_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        finished_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_threads_project_settled ON threads(project_id, settled_at);
      CREATE INDEX IF NOT EXISTS idx_threads_parent ON threads(parent_thread_id);
      CREATE INDEX IF NOT EXISTS idx_turns_thread_seq ON turns(thread_id, seq);
      CREATE INDEX IF NOT EXISTS idx_turns_started_at ON turns(started_at);
      CREATE INDEX IF NOT EXISTS idx_events_thread_seq ON events(thread_id, seq);
      CREATE INDEX IF NOT EXISTS idx_events_thread_turn_seq ON events(thread_id, turn_id, seq);
      CREATE INDEX IF NOT EXISTS idx_events_turn_seq ON events(turn_id, seq);
      CREATE INDEX IF NOT EXISTS idx_pending_requests_thread_status ON pending_requests(thread_id, status);
      CREATE INDEX IF NOT EXISTS idx_delegations_parent ON delegations(parent_thread_id);
      CREATE INDEX IF NOT EXISTS idx_delegations_child ON delegations(child_thread_id);
      CREATE INDEX IF NOT EXISTS idx_geode_delegations_parent ON geode_delegations(parent_thread_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_geode_delegations_chat ON geode_delegations(parent_thread_id, geode_chat_id);
      CREATE INDEX IF NOT EXISTS idx_queued_messages_thread_seq ON queued_messages(thread_id, seq);
    `);
    const columns = this.db.query('PRAGMA table_info(threads)').all() as { name: string }[];
    if (!columns.some(col => col.name === 'automation_hidden')) {
      this.db.exec('ALTER TABLE threads ADD COLUMN automation_hidden INTEGER NOT NULL DEFAULT 0');
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.eventSeq.clear();
    this.turnSeq.clear();
    this.db.close();
  }

  private nextSeq(cache: Map<string, number>, sql: string, threadId: string): number {
    let cur = cache.get(threadId);
    if (cur === undefined) {
      const row = this.db.query(sql).get(threadId) as { max_seq: number };
      cur = Number(row.max_seq);
    }
    const next = cur + 1;
    cache.set(threadId, next);
    return next;
  }

  // ---- KV ----

  getKv<T>(key: string): T | null {
    const row = this.db.query('SELECT value_json FROM kv WHERE key = ?').get(key) as { value_json: string } | null;
    return row ? safeJson<T | null>(row.value_json, null) : null;
  }

  setKv(key: string, value: unknown): void {
    this.db.query(
      'INSERT INTO kv (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
    ).run(key, JSON.stringify(value), Date.now());
  }

  // ---- Projects ----

  private mapProject(row: Record<string, unknown>): ProjectRecord {
    const parsed = safeJson<Record<string, unknown> | null>(row.settings_json, null);
    let settings: ProjectSettingsOverrides = {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const { forwardConnectorsMcp: _legacy, ...rest } = parsed;
      settings = rest as ProjectSettingsOverrides;
    }
    return {
      id: String(row.id),
      name: String(row.name),
      path: String(row.path),
      defaultBranch: optStr(row.default_branch),
      settings,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  listProjects(): ProjectRecord[] {
    return (this.db.query('SELECT * FROM projects ORDER BY updated_at DESC, name ASC').all() as Record<string, unknown>[]).map(r => this.mapProject(r));
  }

  getProject(id: string): ProjectRecord | null {
    const row = this.db.query('SELECT * FROM projects WHERE id = ?').get(id) as Record<string, unknown> | null;
    return row ? this.mapProject(row) : null;
  }

  getProjectByPath(path: string): ProjectRecord | null {
    const row = this.db.query('SELECT * FROM projects WHERE path = ?').get(path) as Record<string, unknown> | null;
    return row ? this.mapProject(row) : null;
  }

  createProject(input: { name: string; path: string; defaultBranch?: string | null; settings?: ProjectSettingsOverrides }): ProjectRecord {
    const now = Date.now(), id = `proj_${randomUUID()}`, settings = input.settings ?? {}, defaultBranch = input.defaultBranch ?? null;
    this.db.query('INSERT INTO projects (id, name, path, default_branch, settings_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.name, input.path, defaultBranch, JSON.stringify(settings), now, now);
    return { id, name: input.name, path: input.path, defaultBranch, settings, createdAt: now, updatedAt: now };
  }

  updateProject(id: string, patch: { name?: string; defaultBranch?: string | null; settings?: ProjectSettingsOverrides }): ProjectRecord | null {
    const existing = this.getProject(id);
    if (!existing) return null;
    const now = Date.now();
    const updated: ProjectRecord = {
      ...existing,
      name: patch.name ?? existing.name,
      defaultBranch: patch.defaultBranch === undefined ? existing.defaultBranch : patch.defaultBranch,
      settings: patch.settings ?? existing.settings,
      updatedAt: now,
    };
    this.db.query('UPDATE projects SET name = ?, default_branch = ?, settings_json = ?, updated_at = ? WHERE id = ?')
      .run(updated.name, updated.defaultBranch, JSON.stringify(updated.settings), now, id);
    return updated;
  }

  deleteProject(id: string): boolean {
    return this.db.query('DELETE FROM projects WHERE id = ?').run(id).changes > 0;
  }

  // ---- Threads ----

  private mapThread(row: Record<string, unknown>): ThreadRecord {
    return {
      id: String(row.id),
      projectId: optStr(row.project_id),
      parentThreadId: optStr(row.parent_thread_id),
      title: String(row.title),
      harness: String(row.harness) as HarnessId,
      model: String(row.model),
      effort: String(row.effort),
      permissionMode: String(row.permission_mode) as PermissionMode,
      cwd: String(row.cwd),
      worktreePath: optStr(row.worktree_path),
      worktreeBranch: optStr(row.worktree_branch),
      nativeSessionId: optStr(row.native_session_id),
      status: String(row.status) as ThreadStatus,
      unread: Number(row.unread) !== 0,
      needsYou: Number(row.needs_you) !== 0,
      ...(Number(row.automation_hidden) !== 0 ? { automationHidden: true } : {}),
      settledAt: optNum(row.settled_at),
      createdAt: Number(row.created_at),
      lastPromptAt: optNum(row.last_prompt_at),
      updatedAt: Number(row.updated_at),
    };
  }

  listThreads(options: { includeChildren?: boolean; includeHidden?: boolean; projectId?: string | null; settled?: boolean } = {}): ThreadRecord[] {
    const clauses: string[] = [];
    const args: (string | number | null)[] = [];
    if (!options.includeChildren) clauses.push('parent_thread_id IS NULL');
    if (!options.includeHidden) clauses.push('automation_hidden = 0');
    if (options.projectId !== undefined) {
      if (options.projectId === null) clauses.push('project_id IS NULL');
      else { clauses.push('project_id = ?'); args.push(options.projectId); }
    }
    if (options.settled === true) clauses.push('settled_at IS NOT NULL');
    if (options.settled === false) clauses.push('settled_at IS NULL');
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.query(`SELECT * FROM threads ${where} ORDER BY COALESCE(last_prompt_at, created_at) DESC, updated_at DESC`).all(...args) as Record<string, unknown>[];
    return rows.map(r => this.mapThread(r));
  }

  listChildThreads(parentThreadId: string): ThreadRecord[] {
    return (this.db.query('SELECT * FROM threads WHERE parent_thread_id = ? ORDER BY created_at ASC').all(parentThreadId) as Record<string, unknown>[]).map(r => this.mapThread(r));
  }

  getThread(id: string): ThreadRecord | null {
    const row = this.db.query('SELECT * FROM threads WHERE id = ?').get(id) as Record<string, unknown> | null;
    return row ? this.mapThread(row) : null;
  }

  createThread(input: {
    id?: string; projectId?: string | null; parentThreadId?: string | null; title: string;
    harness: HarnessId; model: string; effort: string; permissionMode: PermissionMode;
    cwd: string; worktreePath?: string | null; worktreeBranch?: string | null; automationHidden?: boolean;
  }): ThreadRecord {
    const now = Date.now(), id = input.id ?? `thr_${randomUUID()}`;
    const thread: ThreadRecord = {
      id,
      projectId: input.projectId ?? null,
      parentThreadId: input.parentThreadId ?? null,
      title: input.title,
      harness: input.harness,
      model: input.model,
      effort: input.effort,
      permissionMode: input.permissionMode,
      cwd: input.cwd,
      worktreePath: input.worktreePath ?? null,
      worktreeBranch: input.worktreeBranch ?? null,
      nativeSessionId: null,
      status: 'idle',
      unread: false,
      needsYou: false,
      ...(input.automationHidden ? { automationHidden: true } : {}),
      settledAt: null,
      createdAt: now,
      lastPromptAt: null,
      updatedAt: now,
    };
    this.db.query(
      `INSERT INTO threads (
        id, project_id, parent_thread_id, title, harness, model, effort, permission_mode,
        cwd, worktree_path, worktree_branch, native_session_id, status, unread, needs_you,
        automation_hidden, settled_at, created_at, last_prompt_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'idle', 0, 0, ?, NULL, ?, NULL, ?)`,
    ).run(
      id, thread.projectId, thread.parentThreadId, thread.title, thread.harness, thread.model, thread.effort,
      thread.permissionMode, thread.cwd, thread.worktreePath, thread.worktreeBranch, input.automationHidden ? 1 : 0, now, now,
    );
    this.eventSeq.set(id, 0);
    this.turnSeq.set(id, 0);
    return thread;
  }

  updateThread(
    id: string,
    patch: Partial<{
      title: string; harness: HarnessId; model: string; effort: string; permissionMode: PermissionMode;
      cwd: string; worktreePath: string | null; worktreeBranch: string | null; nativeSessionId: string | null;
      status: ThreadStatus; unread: boolean; needsYou: boolean; automationHidden: boolean;
      settledAt: number | null; lastPromptAt: number | null;
    }>,
  ): ThreadRecord | null {
    const existing = this.getThread(id);
    if (!existing) return null;
    const now = Date.now();
    const hidden = patch.automationHidden ?? Boolean(existing.automationHidden);
    const updated: ThreadRecord = {
      id: existing.id,
      projectId: existing.projectId,
      parentThreadId: existing.parentThreadId,
      title: patch.title ?? existing.title,
      harness: patch.harness ?? existing.harness,
      model: patch.model ?? existing.model,
      effort: patch.effort ?? existing.effort,
      permissionMode: patch.permissionMode ?? existing.permissionMode,
      cwd: patch.cwd ?? existing.cwd,
      worktreePath: patch.worktreePath === undefined ? existing.worktreePath : patch.worktreePath,
      worktreeBranch: patch.worktreeBranch === undefined ? existing.worktreeBranch : patch.worktreeBranch,
      nativeSessionId: patch.nativeSessionId === undefined ? existing.nativeSessionId : patch.nativeSessionId,
      status: patch.status ?? existing.status,
      unread: patch.unread ?? existing.unread,
      needsYou: patch.needsYou ?? existing.needsYou,
      ...(hidden ? { automationHidden: true } : {}),
      settledAt: patch.settledAt === undefined ? existing.settledAt : patch.settledAt,
      createdAt: existing.createdAt,
      lastPromptAt: patch.lastPromptAt === undefined ? existing.lastPromptAt : patch.lastPromptAt,
      updatedAt: now,
    };
    this.db.query(
      `UPDATE threads SET
        title = ?, harness = ?, model = ?, effort = ?, permission_mode = ?, cwd = ?,
        worktree_path = ?, worktree_branch = ?, native_session_id = ?,
        status = ?, unread = ?, needs_you = ?, automation_hidden = ?, settled_at = ?, last_prompt_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      updated.title, updated.harness, updated.model, updated.effort, updated.permissionMode, updated.cwd,
      updated.worktreePath, updated.worktreeBranch, updated.nativeSessionId, updated.status,
      updated.unread ? 1 : 0, updated.needsYou ? 1 : 0, hidden ? 1 : 0,
      updated.settledAt, updated.lastPromptAt, now, id,
    );
    return updated;
  }

  deleteThread(id: string): boolean {
    this.eventSeq.delete(id);
    this.turnSeq.delete(id);
    return this.db.query('DELETE FROM threads WHERE id = ?').run(id).changes > 0;
  }

  // ---- Turns ----

  private mapTurn(row: Record<string, unknown>, includeLocalPaths = false): TurnRecord {
    const attachments = safeJson<AttachmentRef[]>(row.attachments_json, []);
    return {
      id: String(row.id),
      threadId: String(row.thread_id),
      seq: Number(row.seq),
      status: String(row.status) as TurnStatus,
      userText: String(row.user_text),
      attachments: includeLocalPaths ? attachments : sanitizeAttachmentsForPublic(attachments),
      usage: safeJson<TurnUsage | null>(row.usage_json, null),
      startedAt: Number(row.started_at),
      finishedAt: optNum(row.finished_at),
      error: optStr(row.error),
    };
  }

  hasTurns(threadId: string): boolean {
    return this.db.query('SELECT 1 FROM turns WHERE thread_id = ? LIMIT 1').get(threadId) !== null;
  }

  listTurns(threadId: string, includeLocalPaths = false): TurnRecord[] {
    return (this.db.query('SELECT * FROM turns WHERE thread_id = ? ORDER BY seq ASC').all(threadId) as Record<string, unknown>[])
      .map(r => this.mapTurn(r, includeLocalPaths));
  }

  getTurn(id: string, includeLocalPaths = false): TurnRecord | null {
    const row = this.db.query('SELECT * FROM turns WHERE id = ?').get(id) as Record<string, unknown> | null;
    return row ? this.mapTurn(row, includeLocalPaths) : null;
  }

  createTurn(threadId: string, userText: string, attachments: AttachmentRef[]): TurnRecord {
    const now = Date.now(), id = `trn_${randomUUID()}`;
    const seq = this.nextSeq(this.turnSeq, 'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM turns WHERE thread_id = ?', threadId);
    this.db.query(
      'INSERT INTO turns (id, thread_id, seq, status, user_text, attachments_json, usage_json, started_at, finished_at, error) VALUES (?, ?, ?, \'running\', ?, ?, NULL, ?, NULL, NULL)',
    ).run(id, threadId, seq, userText, JSON.stringify(attachments), now);
    this.db.query('UPDATE threads SET status = \'running\', last_prompt_at = ?, settled_at = NULL, updated_at = ? WHERE id = ?')
      .run(now, now, threadId);
    return { id, threadId, seq, status: 'running', userText, attachments, usage: null, startedAt: now, finishedAt: null, error: null };
  }

  updateTurn(id: string, patch: { status?: TurnStatus; usage?: TurnUsage | null; finishedAt?: number | null; error?: string | null }): TurnRecord | null {
    const existing = this.getTurn(id, false);
    if (!existing) return null;
    const updated: TurnRecord = {
      ...existing,
      status: patch.status ?? existing.status,
      usage: patch.usage === undefined ? existing.usage : patch.usage,
      finishedAt: patch.finishedAt === undefined ? existing.finishedAt : patch.finishedAt,
      error: patch.error === undefined ? existing.error : patch.error,
    };
    this.db.query('UPDATE turns SET status = ?, usage_json = ?, finished_at = ?, error = ? WHERE id = ?')
      .run(updated.status, updated.usage ? JSON.stringify(updated.usage) : null, updated.finishedAt, updated.error, id);
    return updated;
  }

  /** Aggregate recorded token & cost usage across all threads by CLI harness for a time window. */
  getUsageSummary(range: UsageRange = '30d', now = Date.now()): CodeUsageSummary {
    let since: number | null = null;
    if (range === 'today') {
      const start = new Date(now);
      start.setHours(0, 0, 0, 0);
      since = start.getTime();
    } else if (range === '7d') {
      since = now - 7 * 86_400_000;
    } else if (range === '30d') {
      since = now - 30 * 86_400_000;
    }

    const empty = (harness: HarnessId): HarnessUsageAggregate => ({
      harness, turns: 0, threads: 0, input: 0, output: 0, cached: 0, cacheWrite: 0, totalTokens: 0, costUsd: 0, costTurns: 0, lastActiveAt: null,
    });
    const harnesses: Record<HarnessId, HarnessUsageAggregate> = {
      claude: empty('claude'),
      codex: empty('codex'),
      agy: empty('agy'),
    };
    const threadSets: Record<HarnessId, Set<string>> = { claude: new Set(), codex: new Set(), agy: new Set() };
    const allThreads = new Set<string>();
    const totals = { turns: 0, threads: 0, input: 0, output: 0, cached: 0, cacheWrite: 0, totalTokens: 0, costUsd: 0, costTurns: 0 };

    const rows = (since === null
      ? this.db.query('SELECT t.harness, tr.thread_id, tr.usage_json, tr.started_at FROM turns tr JOIN threads t ON t.id = tr.thread_id WHERE tr.usage_json IS NOT NULL').all()
      : this.db.query('SELECT t.harness, tr.thread_id, tr.usage_json, tr.started_at FROM turns tr JOIN threads t ON t.id = tr.thread_id WHERE tr.usage_json IS NOT NULL AND tr.started_at >= ?').all(since)
    ) as { harness: string; thread_id: string; usage_json: string; started_at: number }[];

    for (const row of rows) {
      const id = row.harness as HarnessId;
      if (!HARNESS_IDS.includes(id)) continue;
      const u = safeJson<TurnUsage | null>(row.usage_json, null);
      if (!u) continue;
      const input = Math.max(0, Math.floor(Number(u.input) || 0));
      const output = Math.max(0, Math.floor(Number(u.output) || 0));
      const cached = Math.max(0, Math.floor(Number(u.cached) || 0));
      const cacheWrite = Math.max(0, Math.floor(Number(u.cacheWrite) || 0));
      const totalTokens = input + output + cached + cacheWrite;
      const cost = typeof u.costUsd === 'number' && Number.isFinite(u.costUsd) && u.costUsd > 0 ? u.costUsd : 0;
      if (totalTokens === 0 && cost === 0) continue;

      const bucket = harnesses[id];
      bucket.turns++;
      bucket.input += input;
      bucket.output += output;
      bucket.cached += cached;
      bucket.cacheWrite += cacheWrite;
      bucket.totalTokens += totalTokens;
      if (cost > 0) { bucket.costUsd += cost; bucket.costTurns++; }
      const started = Number(row.started_at) || 0;
      if (started > (bucket.lastActiveAt ?? 0)) bucket.lastActiveAt = started;
      threadSets[id].add(row.thread_id);
      allThreads.add(row.thread_id);

      totals.turns++;
      totals.input += input;
      totals.output += output;
      totals.cached += cached;
      totals.cacheWrite += cacheWrite;
      totals.totalTokens += totalTokens;
      if (cost > 0) { totals.costUsd += cost; totals.costTurns++; }
    }

    for (const id of HARNESS_IDS) harnesses[id].threads = threadSets[id].size;
    totals.threads = allThreads.size;

    return { range, since, harnesses, totals, updatedAt: now };
  }

  // ---- Events & text_delta compaction ----

  private mapEvent(row: Record<string, unknown>): TimelineEventRecord {
    return {
      id: String(row.id),
      threadId: String(row.thread_id),
      turnId: optStr(row.turn_id),
      seq: Number(row.seq),
      kind: String(row.kind) as TimelineEventKind,
      payload: safeJson<Record<string, unknown>>(row.payload_json, {}),
      createdAt: Number(row.created_at),
    };
  }

  listEvents(threadId: string): TimelineEventRecord[] {
    return (this.db.query('SELECT * FROM events WHERE thread_id = ? ORDER BY seq ASC').all(threadId) as Record<string, unknown>[]).map(r => this.mapEvent(r));
  }

  /** Return concatenated assistant text (`text` and `text_delta`) for a single turn without loading unrelated events. */
  getTurnAssistantText(threadId: string, turnId: string): string {
    const rows = this.db.query(
      'SELECT payload_json FROM events WHERE thread_id = ? AND turn_id = ? AND kind IN (\'text\', \'text_delta\') ORDER BY seq ASC',
    ).all(threadId, turnId) as { payload_json: string }[];
    const parts: string[] = [];
    for (const row of rows) {
      const payload = safeJson<Record<string, unknown>>(row.payload_json, {});
      if (typeof payload.text === 'string' && payload.text) parts.push(payload.text);
    }
    return parts.join('').trim();
  }

  appendEvent(threadId: string, turnId: string | null, kind: TimelineEventKind, payload: Record<string, unknown>): TimelineEventRecord {
    const now = Date.now(), id = `evt_${randomUUID()}`;
    const seq = this.nextSeq(this.eventSeq, 'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events WHERE thread_id = ?', threadId);
    this.db.query('INSERT INTO events (id, thread_id, turn_id, seq, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, threadId, turnId, seq, kind, JSON.stringify(payload), now);
    return { id, threadId, turnId, seq, kind, payload, createdAt: now };
  }

  /** Copy turns (up through `throughTurnSeq`, or all) and their timeline events into a forked thread. */
  copyHistory(sourceThreadId: string, targetThreadId: string, throughTurnSeq?: number): void {
    const sourceTurns = this.listTurns(sourceThreadId, false).filter(t => throughTurnSeq === undefined || t.seq <= throughTurnSeq);
    const sourceEventRows = this.db.query('SELECT turn_id, kind, payload_json, created_at FROM events WHERE thread_id = ? ORDER BY seq ASC')
      .all(sourceThreadId) as { turn_id: string | null; kind: string; payload_json: string; created_at: number }[];
    const turnIdMap = new Map<string, string>();
    const cutoffAt = sourceTurns.length > 0 ? Math.max(...sourceTurns.map(t => t.finishedAt ?? t.startedAt)) : Number.MAX_SAFE_INTEGER;

    const insertTurn = this.db.query(
      'INSERT INTO turns (id, thread_id, seq, status, user_text, attachments_json, usage_json, started_at, finished_at, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insertEvent = this.db.query(
      'INSERT INTO events (id, thread_id, turn_id, seq, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );

    let finalSeq = 0;
    let maxTurnSeq = 0;
    this.db.transaction(() => {
      for (const turn of sourceTurns) {
        const newTurnId = `trn_${randomUUID()}`;
        turnIdMap.set(turn.id, newTurnId);
        if (turn.seq > maxTurnSeq) maxTurnSeq = turn.seq;
        insertTurn.run(
          newTurnId, targetThreadId, turn.seq, turn.status === 'running' ? 'interrupted' : turn.status,
          turn.userText, JSON.stringify(turn.attachments), turn.usage ? JSON.stringify(turn.usage) : null,
          turn.startedAt, turn.finishedAt, turn.error,
        );
      }
      for (const ev of sourceEventRows) {
        if (ev.turn_id !== null) {
          const mappedTurnId = turnIdMap.get(ev.turn_id);
          if (!mappedTurnId) continue;
          insertEvent.run(`evt_${randomUUID()}`, targetThreadId, mappedTurnId, ++finalSeq, ev.kind, ev.payload_json, ev.created_at);
        } else if (ev.created_at <= cutoffAt) {
          insertEvent.run(`evt_${randomUUID()}`, targetThreadId, null, ++finalSeq, ev.kind, ev.payload_json, ev.created_at);
        }
      }
    })();
    this.eventSeq.set(targetThreadId, finalSeq);
    this.turnSeq.set(targetThreadId, maxTurnSeq);
  }

  /** Fold contiguous `text_delta` rows in a completed turn into single `text` rows so reload stays fast. */
  compactTextDeltas(threadId: string, turnId: string): boolean {
    const rows = this.db.query('SELECT id, kind, payload_json FROM events WHERE thread_id = ? AND turn_id = ? ORDER BY seq ASC')
      .all(threadId, turnId) as { id: string; kind: string; payload_json: string }[];
    if (!rows.some(r => r.kind === 'text_delta')) return false;

    const updates: Array<{ id: string; text: string }> = [];
    const idsToDelete: string[] = [];
    let runFirstId: string | null = null;
    let runParts: string[] = [];
    const flush = () => {
      if (!runFirstId) return;
      updates.push({ id: runFirstId, text: runParts.join('') });
      runFirstId = null;
      runParts = [];
    };
    for (const row of rows) {
      if (row.kind === 'text_delta') {
        const payload = safeJson<Record<string, unknown>>(row.payload_json, {});
        runParts.push(String(payload.text ?? ''));
        if (!runFirstId) runFirstId = row.id;
        else idsToDelete.push(row.id);
      } else {
        flush();
      }
    }
    flush();

    const updateStmt = this.db.query('UPDATE events SET kind = \'text\', payload_json = ? WHERE id = ?');
    this.db.transaction(() => {
      for (const item of updates) updateStmt.run(JSON.stringify({ text: item.text }), item.id);
      for (let i = 0; i < idsToDelete.length; i += 500) {
        const chunk = idsToDelete.slice(i, i + 500);
        this.db.query(`DELETE FROM events WHERE id IN (${chunk.map(() => '?').join(',')})`).run(...chunk);
      }
    })();
    return true;
  }

  // ---- Pending Requests ----

  private mapPendingRequest(row: Record<string, unknown>): PendingRequestRecord {
    return {
      id: String(row.id),
      threadId: String(row.thread_id),
      kind: String(row.kind) as PendingRequestKind,
      payload: safeJson<Record<string, unknown>>(row.payload_json, {}),
      status: String(row.status) as PendingRequestStatus,
      response: safeJson<Record<string, unknown> | null>(row.response_json, null),
      createdAt: Number(row.created_at),
      resolvedAt: optNum(row.resolved_at),
    };
  }

  listPendingRequests(threadId: string, onlyPending = false): PendingRequestRecord[] {
    const sql = onlyPending
      ? 'SELECT * FROM pending_requests WHERE thread_id = ? AND status = \'pending\' ORDER BY created_at ASC'
      : 'SELECT * FROM pending_requests WHERE thread_id = ? ORDER BY created_at ASC';
    return (this.db.query(sql).all(threadId) as Record<string, unknown>[]).map(r => this.mapPendingRequest(r));
  }

  /** Returns a thread's own pending requests plus pending requests bubbled from its delegated children. */
  listThreadAndChildPendingRequests(threadId: string): PendingRequestRecord[] {
    const rows = this.db.query(
      `SELECT p.*, t.parent_thread_id AS owner_parent_id, t.title AS owner_title
       FROM pending_requests p
       JOIN threads t ON t.id = p.thread_id
       WHERE p.status = 'pending' AND (p.thread_id = ? OR t.parent_thread_id = ?)
       ORDER BY p.created_at ASC`,
    ).all(threadId, threadId) as Record<string, unknown>[];
    return rows.map(row => {
      const req = this.mapPendingRequest(row);
      return req.threadId !== threadId ? { ...req, childThreadId: req.threadId, childTitle: String(row.owner_title ?? '') } : req;
    });
  }

  getPendingRequest(id: string): PendingRequestRecord | null {
    const row = this.db.query('SELECT * FROM pending_requests WHERE id = ?').get(id) as Record<string, unknown> | null;
    return row ? this.mapPendingRequest(row) : null;
  }

  createPendingRequest(threadId: string, kind: PendingRequestKind, payload: Record<string, unknown>, id = `req_${randomUUID()}`): PendingRequestRecord {
    const now = Date.now();
    this.db.query(
      'INSERT INTO pending_requests (id, thread_id, kind, payload_json, status, response_json, created_at, resolved_at) VALUES (?, ?, ?, ?, \'pending\', NULL, ?, NULL)',
    ).run(id, threadId, kind, JSON.stringify(payload), now);
    this.refreshNeedsYou(threadId);
    return { id, threadId, kind, payload, status: 'pending', response: null, createdAt: now, resolvedAt: null };
  }

  resolvePendingRequest(id: string, status: Exclude<PendingRequestStatus, 'pending'>, response: Record<string, unknown> | null): PendingRequestRecord | null {
    const existing = this.getPendingRequest(id);
    if (!existing) return null;
    const now = Date.now();
    this.db.query('UPDATE pending_requests SET status = ?, response_json = ?, resolved_at = ? WHERE id = ?')
      .run(status, response ? JSON.stringify(response) : null, now, id);
    this.refreshNeedsYou(existing.threadId);
    return { ...existing, status, response, resolvedAt: now };
  }

  refreshNeedsYou(threadId: string): void {
    const thread = this.db.query('SELECT parent_thread_id, needs_you FROM threads WHERE id = ?')
      .get(threadId) as { parent_thread_id: string | null; needs_you: number } | null;
    if (!thread) return;
    const countRow = this.db.query(
      `SELECT COUNT(*) AS cnt FROM pending_requests
       WHERE status = 'pending'
         AND (thread_id = ? OR thread_id IN (SELECT id FROM threads WHERE parent_thread_id = ?))`,
    ).get(threadId, threadId) as { cnt: number };
    const needsYou = Number(countRow.cnt) > 0 ? 1 : 0;
    if (thread.needs_you !== needsYou) {
      this.db.query('UPDATE threads SET needs_you = ?, updated_at = ? WHERE id = ?').run(needsYou, Date.now(), threadId);
    }
    if (thread.parent_thread_id) this.refreshNeedsYou(thread.parent_thread_id);
  }

  // ---- Message Queue ----

  private mapQueued(row: Record<string, unknown>, includeLocalPaths = false): QueuedMessageRecord {
    const attachments = safeJson<AttachmentRef[]>(row.attachments_json, []);
    return {
      id: String(row.id),
      threadId: String(row.thread_id),
      seq: Number(row.seq),
      text: String(row.text),
      attachments: includeLocalPaths ? attachments : sanitizeAttachmentsForPublic(attachments),
      createdAt: Number(row.created_at),
    };
  }

  listQueue(threadId: string, includeLocalPaths = false): QueuedMessageRecord[] {
    return (this.db.query('SELECT * FROM queued_messages WHERE thread_id = ? ORDER BY seq ASC, created_at ASC').all(threadId) as Record<string, unknown>[])
      .map(r => this.mapQueued(r, includeLocalPaths));
  }

  enqueueMessage(threadId: string, text: string, attachments: AttachmentRef[]): QueuedMessageRecord {
    const now = Date.now(), id = `qm_${randomUUID()}`;
    const last = this.db.query('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM queued_messages WHERE thread_id = ?').get(threadId) as { max_seq: number };
    const seq = Number(last.max_seq) + 1;
    this.db.query('INSERT INTO queued_messages (id, thread_id, seq, text, attachments_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, threadId, seq, text, JSON.stringify(attachments), now);
    return { id, threadId, seq, text, attachments: sanitizeAttachmentsForPublic(attachments), createdAt: now };
  }

  popNextQueuedMessage(threadId: string): QueuedMessageRecord | null {
    const row = this.db.query('SELECT * FROM queued_messages WHERE thread_id = ? ORDER BY seq ASC, created_at ASC LIMIT 1').get(threadId) as Record<string, unknown> | null;
    if (!row) return null;
    const item = this.mapQueued(row, true);
    this.db.query('DELETE FROM queued_messages WHERE id = ?').run(item.id);
    return item;
  }

  updateQueuedMessage(threadId: string, messageId: string, text: string): QueuedMessageRecord | null {
    if (!this.db.query('UPDATE queued_messages SET text = ? WHERE id = ? AND thread_id = ?').run(text, messageId, threadId).changes) return null;
    const row = this.db.query('SELECT * FROM queued_messages WHERE id = ? AND thread_id = ?').get(messageId, threadId) as Record<string, unknown> | null;
    return row ? this.mapQueued(row, false) : null;
  }

  deleteQueuedMessage(threadId: string, messageId: string): boolean {
    return this.db.query('DELETE FROM queued_messages WHERE id = ? AND thread_id = ?').run(messageId, threadId).changes > 0;
  }

  reorderQueue(threadId: string, orderedIds: readonly string[]): QueuedMessageRecord[] {
    const current = this.listQueue(threadId, false);
    const byId = new Map(current.map(m => [m.id, m]));
    const nextOrder: QueuedMessageRecord[] = [];
    for (const id of orderedIds) {
      const item = byId.get(id);
      if (item) { nextOrder.push(item); byId.delete(id); }
    }
    for (const leftover of byId.values()) nextOrder.push(leftover);
    const updateStmt = this.db.query('UPDATE queued_messages SET seq = ? WHERE id = ?');
    this.db.transaction(() => {
      nextOrder.forEach((item, index) => { item.seq = index + 1; updateStmt.run(item.seq, item.id); });
    })();
    return nextOrder;
  }

  // ---- Delegations ----

  private mapDelegation(row: Record<string, unknown>): DelegationRecord {
    return {
      id: String(row.id),
      parentThreadId: String(row.parent_thread_id),
      childThreadId: String(row.child_thread_id),
      title: String(row.title),
      harness: String(row.harness) as HarnessId,
      model: String(row.model),
      isolation: String(row.isolation) === 'worktree' ? 'worktree' : 'shared',
      status: String(row.status) as DelegationStatus,
      summary: optStr(row.summary),
      createdAt: Number(row.created_at),
      finishedAt: optNum(row.finished_at),
    };
  }

  listDelegations(parentThreadId: string): DelegationRecord[] {
    return (this.db.query('SELECT * FROM delegations WHERE parent_thread_id = ? ORDER BY created_at ASC').all(parentThreadId) as Record<string, unknown>[]).map(r => this.mapDelegation(r));
  }

  getDelegation(id: string): DelegationRecord | null {
    const row = this.db.query('SELECT * FROM delegations WHERE id = ?').get(id) as Record<string, unknown> | null;
    return row ? this.mapDelegation(row) : null;
  }

  getDelegationByChild(childThreadId: string): DelegationRecord | null {
    const row = this.db.query('SELECT * FROM delegations WHERE child_thread_id = ?').get(childThreadId) as Record<string, unknown> | null;
    return row ? this.mapDelegation(row) : null;
  }

  createDelegation(input: {
    id?: string; parentThreadId: string; childThreadId: string; title: string;
    harness: HarnessId; model: string; isolation: 'shared' | 'worktree';
  }): DelegationRecord {
    const now = Date.now(), id = input.id ?? `del_${randomUUID()}`;
    this.db.query(
      'INSERT INTO delegations (id, parent_thread_id, child_thread_id, title, harness, model, isolation, status, summary, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, \'working\', NULL, ?, NULL)',
    ).run(id, input.parentThreadId, input.childThreadId, input.title, input.harness, input.model, input.isolation, now);
    return {
      id, parentThreadId: input.parentThreadId, childThreadId: input.childThreadId, title: input.title,
      harness: input.harness, model: input.model, isolation: input.isolation, status: 'working', summary: null, createdAt: now, finishedAt: null,
    };
  }

  updateDelegation(id: string, patch: { status?: DelegationStatus; summary?: string | null; finishedAt?: number | null }): DelegationRecord | null {
    const existing = this.getDelegation(id);
    if (!existing) return null;
    const updated: DelegationRecord = {
      ...existing,
      status: patch.status ?? existing.status,
      summary: patch.summary === undefined ? existing.summary : patch.summary,
      finishedAt: patch.finishedAt === undefined ? existing.finishedAt : patch.finishedAt,
    };
    this.db.query('UPDATE delegations SET status = ?, summary = ?, finished_at = ? WHERE id = ?')
      .run(updated.status, updated.summary, updated.finishedAt, id);
    return updated;
  }

  // ---- Geode Chat Delegations ----

  private mapGeodeDelegation(row: Record<string, unknown>): GeodeDelegationRecord {
    return {
      id: String(row.id),
      parentThreadId: String(row.parent_thread_id),
      geodeChatId: String(row.geode_chat_id),
      title: String(row.title),
      provider: String(row.provider),
      model: String(row.model),
      status: String(row.status) as GeodeDelegationStatus,
      phase: optStr(row.phase),
      steps: safeJson<GeodeDelegationStep[]>(row.steps_json, []),
      summary: optStr(row.summary),
      error: optStr(row.error),
      files: safeJson<GeodeDelegationFile[]>(row.files_json, []),
      createdAt: Number(row.created_at),
      finishedAt: optNum(row.finished_at),
    };
  }

  listGeodeDelegations(parentThreadId: string): GeodeDelegationRecord[] {
    return (this.db.query('SELECT * FROM geode_delegations WHERE parent_thread_id = ? ORDER BY created_at ASC').all(parentThreadId) as Record<string, unknown>[]).map(r => this.mapGeodeDelegation(r));
  }

  getGeodeDelegation(id: string): GeodeDelegationRecord | null {
    const row = this.db.query('SELECT * FROM geode_delegations WHERE id = ?').get(id) as Record<string, unknown> | null;
    return row ? this.mapGeodeDelegation(row) : null;
  }

  ownsGeodeChat(parentThreadId: string, geodeChatId: string): boolean {
    const row = this.db.query('SELECT 1 FROM geode_delegations WHERE parent_thread_id = ? AND geode_chat_id = ? LIMIT 1').get(parentThreadId, geodeChatId);
    return Boolean(row);
  }

  listOwnedGeodeChatIds(parentThreadId: string): string[] {
    const rows = this.db.query('SELECT DISTINCT geode_chat_id FROM geode_delegations WHERE parent_thread_id = ?').all(parentThreadId) as Array<{ geode_chat_id: string }>;
    return rows.map(r => r.geode_chat_id).filter(Boolean);
  }

  createGeodeDelegation(input: {
    id?: string; parentThreadId: string; geodeChatId: string; title: string; provider: string; model: string;
  }): GeodeDelegationRecord {
    const now = Date.now(), id = input.id ?? `gdel_${randomUUID()}`;
    this.db.query(
      'INSERT INTO geode_delegations (id, parent_thread_id, geode_chat_id, title, provider, model, status, phase, steps_json, summary, error, files_json, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, \'working\', NULL, \'[]\', NULL, NULL, \'[]\', ?, NULL)',
    ).run(id, input.parentThreadId, input.geodeChatId, input.title, input.provider, input.model, now);
    return {
      id, parentThreadId: input.parentThreadId, geodeChatId: input.geodeChatId, title: input.title,
      provider: input.provider, model: input.model, status: 'working', phase: null, steps: [], summary: null, error: null, files: [], createdAt: now, finishedAt: null,
    };
  }

  updateGeodeDelegation(id: string, patch: {
    status?: GeodeDelegationStatus; phase?: string | null; steps?: GeodeDelegationStep[];
    summary?: string | null; error?: string | null; files?: GeodeDelegationFile[]; finishedAt?: number | null;
  }): GeodeDelegationRecord | null {
    const existing = this.getGeodeDelegation(id);
    if (!existing) return null;
    const updated: GeodeDelegationRecord = {
      ...existing,
      status: patch.status ?? existing.status,
      phase: patch.phase === undefined ? existing.phase : patch.phase,
      steps: patch.steps === undefined ? existing.steps : patch.steps,
      summary: patch.summary === undefined ? existing.summary : patch.summary,
      error: patch.error === undefined ? existing.error : patch.error,
      files: patch.files === undefined ? existing.files : patch.files,
      finishedAt: patch.finishedAt === undefined ? existing.finishedAt : patch.finishedAt,
    };
    this.db.query(
      'UPDATE geode_delegations SET status = ?, phase = ?, steps_json = ?, summary = ?, error = ?, files_json = ?, finished_at = ? WHERE id = ?',
    ).run(updated.status, updated.phase ?? null, JSON.stringify(updated.steps), updated.summary, updated.error ?? null, JSON.stringify(updated.files), updated.finishedAt, id);
    return updated;
  }

  // ---- Aggregate Status & Startup Recovery ----

  statusBadge(): StatusBadgeState {
    const row = this.db.query(
      `SELECT
        SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
        SUM(CASE WHEN needs_you = 1 AND parent_thread_id IS NULL THEN 1 ELSE 0 END) AS needs_you,
        SUM(CASE WHEN unread = 1 AND settled_at IS NULL AND parent_thread_id IS NULL AND automation_hidden = 0 THEN 1 ELSE 0 END) AS unread
       FROM threads`,
    ).get() as { running: number | null; needs_you: number | null; unread: number | null };
    return { running: Number(row.running ?? 0), needsYou: Number(row.needs_you ?? 0), unread: Number(row.unread ?? 0) };
  }

  /** Reconcile leftover running turns/threads/delegations and pending requests from a prior crash/restart. */
  reconcileOnStartup(): { interruptedTurns: number; interruptedThreads: number; cancelledRequests: number; cancelledDelegations: number } {
    const now = Date.now();
    let interruptedTurns = 0, interruptedThreads = 0, cancelledRequests = 0, cancelledDelegations = 0;
    this.db.transaction(() => {
      interruptedTurns = this.db.query(
        'UPDATE turns SET status = \'interrupted\', finished_at = COALESCE(finished_at, ?), error = COALESCE(error, \'Interrupted by restart.\') WHERE status = \'running\'',
      ).run(now).changes;
      interruptedThreads = this.db.query(
        'UPDATE threads SET status = \'interrupted\', needs_you = 0, updated_at = ? WHERE status = \'running\' OR needs_you = 1',
      ).run(now).changes;
      cancelledRequests = this.db.query(
        'UPDATE pending_requests SET status = \'cancelled\', resolved_at = COALESCE(resolved_at, ?) WHERE status = \'pending\'',
      ).run(now).changes;
      cancelledDelegations = this.db.query(
        'UPDATE delegations SET status = \'cancelled\', summary = COALESCE(summary, \'Interrupted by restart.\'), finished_at = COALESCE(finished_at, ?) WHERE status = \'working\'',
      ).run(now).changes + this.db.query(
        'UPDATE geode_delegations SET status = \'cancelled\', summary = COALESCE(summary, \'Interrupted by restart.\'), finished_at = COALESCE(finished_at, ?) WHERE status IN (\'working\', \'needs_approval\')',
      ).run(now).changes;
    })();
    return { interruptedTurns, interruptedThreads, cancelledRequests, cancelledDelegations };
  }
}
