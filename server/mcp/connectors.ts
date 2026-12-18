// Single `geode-code` Discovery Gateway assembly: attaches ONLY the loopback `geode-code` HTTP MCP server
// (plus optional `SSH_AUTH_SOCK` lease) and injects a compact, zero-schema `<geode_code_mode>` manifest.
import {
  createGeodeToolsGateway,
  type HostAvailabilitySnapshot,
  type HostConnectorAvailability,
  type ShardContext,
} from '@geode/shard-sdk/server';
import type { CodeSettings, HarnessId, ThreadRecord } from '../../shared/types';
import type { CodeEngine, McpAttachmentBundle } from '../engine';
import type { McpHttpServerConfig } from '../harness/types';
import type { CodeMcpServer } from './server';

export type { HostAvailabilitySnapshot, HostConnectorAvailability };
export interface PrepareThreadMcpOptions { engine: CodeEngine; mcpServer: CodeMcpServer; context?: Pick<ShardContext, 'services' | 'check'> }

const availabilityFormatter = createGeodeToolsGateway();

export function buildGeodeCodeInstructions(options: {
  harness: HarnessId; isChildThread: boolean; hasGeodeMcp: boolean; hasSshAgent: boolean;
  connectorsEnabled: boolean; availability?: HostAvailabilitySnapshot | null;
}): string | undefined {
  if (!options.hasGeodeMcp && !options.hasSshAgent) return undefined;
  const lines = ['<geode_code_mode>', 'You are running inside Geode Code Mode with the `geode-code` MCP server:'];

  if (options.hasGeodeMcp) {
    lines.push(options.isChildThread
      ? '- Delegated child thread: complete the assigned task directly without nested delegation.'
      : '- Cross-CLI delegation: call `orchestrator_capabilities` then `delegate_task` to spawn Claude Code, Codex, or Antigravity child threads (shared checkout or isolated worktree).');

    lines.push('- Geode Gateway (`geode_discover_tools` → `geode_call_tool`):');
    lines.push(...availabilityFormatter.formatAvailabilityLines({
      availability: options.availability,
      connectorsEnabled: options.connectorsEnabled,
      hasSshAgent: options.hasSshAgent,
      leadingHostGroups: ['Automations'],
      extraHostGroups: ['Workspace Threads'],
      ...(options.isChildThread ? {} : { chatDelegateToolName: 'delegate_to_geode' }),
    }));

    const uiTools = ['`worktree_handoff`', '`request_secret`', '`html_render`', ...(options.harness === 'agy' ? ['`ask_user`'] : [])];
    lines.push(`- Workspace & UI: ${uiTools.join(', ')}.`);
  } else {
    lines.push('- Geode built-in SSH agent is active on `SSH_AUTH_SOCK` for non-gated saved SSH servers.');
  }

  lines.push('</geode_code_mode>');
  return lines.join('\n');
}

export async function prepareThreadMcp(
  opts: PrepareThreadMcpOptions, thread: ThreadRecord, settings: CodeSettings,
): Promise<McpAttachmentBundle | undefined> {
  const cleanups: Array<() => Promise<void>> = [];
  const httpServers: McpHttpServerConfig[] = [];
  const extraEnv: Record<string, string> = {};

  const codeGrant = opts.mcpServer.issueThreadGrant({
    threadId: thread.id, harness: thread.harness, depth: thread.parentThreadId ? 1 : 0, permissionMode: thread.permissionMode,
  });
  if (codeGrant) {
    cleanups.push(codeGrant.revoke);
    httpServers.push({ name: 'geode-code', url: codeGrant.url, token: codeGrant.token });
  }

  const serviceCall = !opts.context?.check ? opts.context?.services?.call : undefined;
  let availability: HostAvailabilitySnapshot | null = null;
  if (serviceCall) {
    availability = await serviceCall<HostAvailabilitySnapshot>('tools', 'availability', { folder: thread.cwd }).catch(() => null);
  }

  let hasSshAgent = false;
  if (serviceCall && (availability === null || availability.serversCount > 0)) {
    const lease = await serviceCall<{ active: boolean; leaseId?: string; authSock?: string }>('servers', 'ssh-agent-open', {}).catch(() => null);
    if (lease?.active && lease.leaseId && lease.authSock) {
      hasSshAgent = true;
      extraEnv.SSH_AUTH_SOCK = lease.authSock;
      const leaseId = lease.leaseId;
      cleanups.push(async () => { await serviceCall('servers', 'ssh-agent-close', { leaseId }).catch(() => {}); });
    }
  }

  if (!httpServers.length && !hasSshAgent) return undefined;
  const systemPromptAppend = buildGeodeCodeInstructions({
    harness: thread.harness, isChildThread: Boolean(thread.parentThreadId), hasGeodeMcp: Boolean(codeGrant),
    hasSshAgent, connectorsEnabled: settings.forwardConnectorsMcp, availability,
  });

  return {
    mcpServers: httpServers.length ? { http: httpServers } : {},
    ...(Object.keys(extraEnv).length ? { extraEnv } : {}),
    ...(systemPromptAppend ? { systemPromptAppend } : {}),
    cleanup: async () => { for (const fn of cleanups.splice(0)) await fn().catch(() => {}); },
  };
}
