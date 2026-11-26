// Child environments for harness CLIs. The owner's own variables (API keys included) pass through.
import type { HarnessId } from './types';

/** Markers an enclosing Claude Code session sets; a delegation is a fresh top-level session. */
const CLAUDE_SESSION_MARKERS = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_EXECPATH', 'CLAUDE_AGENT_SDK_VERSION', 'CLAUDE_PID', 'CLAUDE_EFFORT',
];

/** A copy of `base` for a harness child: Claude session markers removed (matched case-insensitively, as Windows does). */
export function scrubEnv(harness: HarnessId, base: Record<string, string | undefined> = process.env): Record<string, string> {
  const strip = new Set(harness === 'claude' ? CLAUDE_SESSION_MARKERS : []);
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && !strip.has(name.toUpperCase())) env[name] = value;
  }
  // Headless children never prompt in a terminal.
  env.NO_COLOR = '1';
  return env;
}
