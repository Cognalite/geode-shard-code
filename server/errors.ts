// Errors that carry a stable code for tool results and route answers.
import { GitError } from './git/exec';
import { FolderBusyError } from './delegations';

export class CodeError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}

const GIT_STATUS: Record<string, number> = {
  not_a_repository: 409, nothing_to_commit: 409, nothing_to_push: 409, detached_head: 409, no_remote: 409,
  push_rejected: 409, branch_exists: 409, unknown_branch: 404, invalid_name: 400, invalid_message: 400,
  branch_checked_out: 409, worktree_exists: 409, invalid_location: 400, cancelled: 499,
};

/** `{ code, message, status }` for any error, without leaking stacks. */
export function describeError(error: unknown): { code: string; message: string; status: number } {
  if (error instanceof CodeError) return { code: error.code, message: error.message, status: error.status };
  if (error instanceof FolderBusyError) return { code: error.code, message: error.message, status: 409 };
  if (error instanceof GitError) return { code: error.code, message: error.message, status: GIT_STATUS[error.code] ?? 500 };
  return { code: 'failed', message: error instanceof Error ? error.message : String(error), status: 500 };
}
