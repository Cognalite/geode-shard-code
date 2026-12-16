// Child environments for coding CLI processes. The owner's own variables (API keys included) pass through.
import type { HarnessId } from '../../shared/types';

/** Markers an enclosing Claude Code session sets; a Code Mode session is a fresh top-level session. */
const CLAUDE_SESSION_MARKERS = new Set([
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_EXECPATH', 'CLAUDE_AGENT_SDK_VERSION', 'CLAUDE_PID', 'CLAUDE_EFFORT',
]);

/** Markers an enclosing Antigravity/ACP or SSH session sets that interfere with standalone `agy` auth/session routing. */
const AGY_SESSION_EXACT = new Set(['GEMINI_HOME', 'SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY']);

/** Copy `base` for a harness child, removing nesting markers and overlaying optional per-harness env vars. */
export function scrubEnv(
  harness: HarnessId,
  base: Record<string, string | undefined> = process.env,
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    const upper = name.toUpperCase();
    if (harness === 'claude' && CLAUDE_SESSION_MARKERS.has(upper)) continue;
    if (harness === 'agy' && (AGY_SESSION_EXACT.has(upper) || upper.startsWith('ANTIGRAVITY_') || upper.startsWith('AGY_'))) continue;
    env[name] = value;
  }
  Object.assign(env, extra);
  env.NO_COLOR = '1';
  return env;
}
