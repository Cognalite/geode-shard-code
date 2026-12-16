// Normalized interactive CLI adapter contract for Code Mode v2 (Claude Code, Codex, Antigravity).
import type {
  AttachmentRef,
  HarnessDetection,
  HarnessId,
  HarnessSettings,
  PermissionMode,
  RateLimitWindow,
  TurnUsage,
  SlashItem,
} from '../../shared/types';

export interface McpHttpServerConfig {
  name: string;
  url: string;
  token?: string;
  headers?: Record<string, string>;
}

export interface McpStdioServerConfig {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface StartSessionOptions {
  threadId: string;
  cwd: string;
  settings: HarnessSettings;
  model: string;
  effort: string;
  permissionMode: PermissionMode;
  resumeSessionId?: string | null;
  /** Additive MCP servers attached to the session (geode-code loopback + optional Connectors relay). */
  mcpServers?: {
    http?: McpHttpServerConfig[];
    stdio?: McpStdioServerConfig[];
  };
  /** Optional host-injected instructions appended to the CLI's default system prompt. */
  systemPromptAppend?: string;
  /** Optional session-scoped extra environment variables (e.g. Geode built-in SSH_AUTH_SOCK). */
  extraEnv?: Record<string, string>;
  signal?: AbortSignal;
}

export interface TurnInput {
  turnId: string;
  text: string;
  attachments: AttachmentRef[];
  model: string;
  effort: string;
  permissionMode: PermissionMode;
}

export type PendingRequestResponse =
  | { kind: 'approval'; decision: 'allow_once' | 'allow_session' | 'deny'; scope?: 'tool' | 'connector'; feedback?: string }
  | { kind: 'question'; answers: Record<string, string | string[]> }
  | { kind: 'secret'; value?: string; cancelled?: boolean; filePath?: string; ref?: string };

export type NormalizedAdapterEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning'; text: string; done?: boolean }
  | { type: 'tool_call'; callId: string; name: string; input?: unknown; title?: string }
  | { type: 'tool_result'; callId: string; name?: string; output?: string; error?: boolean }
  | { type: 'file_diff'; path: string; diff?: string; kind?: 'add' | 'modify' | 'delete' }
  | {
      type: 'approval_request';
      requestId: string;
      toolName: string;
      title?: string;
      description?: string;
      input?: unknown;
      command?: string;
      filePath?: string;
    }
  | {
      type: 'question_request';
      requestId: string;
      questions: Array<{
        id: string;
        question: string;
        header?: string;
        multiSelect?: boolean;
        options?: Array<{ label: string; description?: string }>;
      }>;
    }
  | { type: 'usage'; usage: TurnUsage }
  | { type: 'rate_limit'; window: RateLimitWindow }
  | { type: 'commands'; items: SlashItem[] }
  | { type: 'notice'; text: string; level?: 'info' | 'warn' }
  | { type: 'turn_done'; status?: 'completed' | 'stopped' | 'failed'; error?: string }
  | { type: 'error'; message: string; fatal?: boolean };

export interface WarmSessionHandle {
  readonly harness: HarnessId;
  readonly supportsSteer: boolean;
  readonly nativeSessionId?: string;
  sendTurn(input: TurnInput, onEvent: (event: NormalizedAdapterEvent) => void, signal: AbortSignal): Promise<void>;
  steer?(text: string, attachments?: AttachmentRef[]): Promise<boolean>;
  updateConfig(patch: { model?: string; effort?: string; permissionMode?: PermissionMode }): Promise<void>;
  resolveRequest(requestId: string, response: PendingRequestResponse): Promise<void>;
  cancelTurn(): Promise<void>;
  close(): Promise<void>;
}

export interface HarnessAdapter {
  readonly id: HarnessId;
  readonly name: string;
  readonly supportedPermissionModes: readonly PermissionMode[];
  readonly supportsSteer: boolean;
  detect(settings: HarnessSettings, signal?: AbortSignal): Promise<HarnessDetection>;
  startSession(options: StartSessionOptions): Promise<WarmSessionHandle>;
}
