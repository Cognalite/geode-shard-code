// Billing-route guards for child environments (D7, orchestrator decision O7).
// These keep delegations on the owner's plans; they are not spend or token caps.
import type { HarnessId } from './types';

/** Anthropic API-key, gateway and cloud-provider routes Claude Code would otherwise bill through. */
const ANTHROPIC_ROUTES = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_VERTEX_PROJECT_ID',
  'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_BASE_URL', 'ANTHROPIC_FOUNDRY_RESOURCE',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_SKIP_BEDROCK_AUTH', 'CLAUDE_CODE_SKIP_VERTEX_AUTH', 'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
  'AWS_BEARER_TOKEN_BEDROCK', 'ANTHROPIC_UNIX_SOCKET',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_USE_GATEWAY',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_CUSTOM_OAUTH_URL',
  'CLAUDE_CODE_HOST_AUTH_ENV_VAR', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST', 'CLAUDE_CODE_HOST_CREDS_FILE',
  'CLAUDE_CODE_REMOTE_TOOLS_PIN_STORED_LOGIN', '_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL',
  'USE_LOCAL_OAUTH', 'USE_STAGING_OAUTH', 'CLAUDE_LOCAL_OAUTH_API_BASE', 'CLAUDE_LOCAL_OAUTH_APPS_BASE',
  'CLAUDE_LOCAL_OAUTH_CONSOLE_BASE', 'CLAUDE_BG_AUTH_SNAPSHOT_PATH',
  'CLAUDE_CODE_ENVIRONMENT_KIND', 'CLAUDE_CODE_SIMPLE',
];
/** Markers an enclosing Claude Code session sets; a delegation is a fresh top-level session. */
const CLAUDE_SESSION_MARKERS = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_EXECPATH', 'CLAUDE_AGENT_SDK_VERSION', 'CLAUDE_PID', 'CLAUDE_EFFORT',
];
/** OpenAI API-key and endpoint routes Codex and pi would otherwise bill through. */
const OPENAI_ROUTES = [
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'OPENAI_ORG_ID', 'OPENAI_ORGANIZATION', 'OPENAI_PROJECT',
  'CODEX_API_KEY', 'AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_BASE_URL', 'AZURE_OPENAI_RESOURCE_NAME',
  'AZURE_OPENAI_API_VERSION', 'AZURE_OPENAI_DEPLOYMENT_NAME_MAP',
];

export const STRIPPED_VARIABLES: Record<HarnessId, readonly string[]> = {
  claude: [...ANTHROPIC_ROUTES, ...CLAUDE_SESSION_MARKERS],
  codex: OPENAI_ROUTES,
  pi: OPENAI_ROUTES,
};

/** A copy of `base` without the harness's billing-route variables (matched case-insensitively, as Windows does). */
export function scrubEnv(harness: HarnessId, base: Record<string, string | undefined> = process.env): Record<string, string> {
  const strip = new Set(STRIPPED_VARIABLES[harness].map(name => name.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || strip.has(name.toUpperCase()) || (harness === 'claude' && /^(ANTHROPIC_|CLAUDE_CODE_(?:USE_|SKIP_.*_AUTH|OAUTH_|HOST_AUTH_))/.test(name.toUpperCase()))) continue;
    env[name] = value;
  }
  // Headless children never prompt in a terminal.
  env.NO_COLOR = '1';
  // The installed CLI filters settings routing/helpers while retaining its stored Claude login.
  if (harness === 'claude') env.CLAUDE_CODE_REMOTE_TOOLS_PIN_STORED_LOGIN = '1';
  return env;
}
