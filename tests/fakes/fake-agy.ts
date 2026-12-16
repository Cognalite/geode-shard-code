// Fake `agy` CLI binary replaying official `agy acp` JSON-RPC wire frames.
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const version = process.env.FAKE_AGY_VERSION ?? '1.5.21';
const authMode = process.env.FAKE_AGY_AUTH ?? 'signed_in'; // 'signed_in' | 'logged_out'
const recordFile = process.env.FAKE_AGY_RECORD_FILE;

if (args.includes('--version')) {
  process.stdout.write(`Antigravity CLI v${version}\n`);
  process.exit(0);
}

if (args[0] === 'models') {
  if (authMode === 'logged_out') {
    process.stderr.write('Please sign in first.\n');
    process.exit(1);
  }
  process.stdout.write('gemini-4-neon\tGemini 4 Neon\ngemini-3-pro\tGemini 3 Pro\n');
  process.exit(0);
}

if (args[0] === 'usage') {
  if (authMode === 'logged_out') {
    process.stderr.write('Error: Please sign in to view account usage.\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini',
            buckets: [
              { id: 'gemini_5h', name: '5h', window: '5h', remaining_fraction: 0.65, reset_time: '2026-12-08T18:00:00Z' },
              { id: 'gemini_weekly', name: 'weekly', window: 'weekly', remaining_fraction: 0.8, reset_time: '1970-01-01T00:00:00Z' },
            ],
          },
          {
            name: 'Claude / GPT',
            buckets: [
              { id: 'pooled_5h', name: '5h', window: '5h', remaining_fraction: 0.4, reset_time: '2026-12-08T19:00:00Z' },
            ],
          },
        ],
      },
    },
  }));
  process.exit(0);
}

if (args[0] !== 'acp') {
  process.stderr.write(`Unknown subcommand: ${args.join(' ')}\n`);
  process.exit(2);
}

const recorded: Record<string, unknown> = {
  argv: args,
  requests: [] as unknown[],
  configOptions: [] as unknown[],
  mcpServers: [] as unknown[],
  permissionOutcomes: [] as unknown[],
};

function flushRecord(): void {
  if (!recordFile) return;
  try { writeFileSync(recordFile, JSON.stringify(recorded, null, 2), 'utf8'); } catch {}
}

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

let nextServerReqId = 5000;
const serverPending = new Map<number, (result: unknown) => void>();

function serverRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
  const id = ++nextServerReqId;
  return new Promise(resolve => {
    serverPending.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

let sessionId = 'agy_sess_001';
let activePromptId: string | number | undefined;
let activeTimer: ReturnType<typeof setTimeout> | undefined;

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: Record<string, unknown>;
  try { msg = JSON.parse(trimmed); } catch { return; }

  if (!msg.method && typeof msg.id === 'number' && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) {
    const resolver = serverPending.get(msg.id);
    if (resolver) {
      serverPending.delete(msg.id);
      resolver(msg.result);
    }
    return;
  }

  const method = String(msg.method ?? '');
  const id = msg.id as string | number | undefined;
  const params = (msg.params ?? {}) as Record<string, unknown>;
  (recorded.requests as unknown[]).push({ method, params });
  flushRecord();

  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentInfo: { name: 'fake-agy', version } } });
    return;
  }

  if (method === 'session/new') {
    sessionId = 'agy_sess_001';
    recorded.mcpServers = params.mcpServers ?? [];
    recorded.meta = params._meta ?? null;
    flushRecord();
    send({ jsonrpc: '2.0', id, result: { sessionId } });
    return;
  }

  if (method === 'session/load') {
    sessionId = String(params.sessionId || 'agy_sess_loaded');
    recorded.mcpServers = params.mcpServers ?? [];
    recorded.meta = params._meta ?? null;
    flushRecord();
    send({ jsonrpc: '2.0', id, result: { sessionId } });
    return;
  }

  if (method === 'session/set_config_option') {
    (recorded.configOptions as unknown[]).push(params);
    flushRecord();
    send({ jsonrpc: '2.0', id, result: { ok: true } });
    return;
  }

  if (method === 'session/cancel') {
    if (activeTimer) clearTimeout(activeTimer);
    if (activePromptId !== undefined) {
      const pid = activePromptId;
      activePromptId = undefined;
      send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (method === 'session/prompt') {
    const promptBlocks = Array.isArray(params.prompt) ? params.prompt as Array<Record<string, unknown>> : [];
    const promptText = promptBlocks.map(b => String(b.text ?? '')).join(' ');
    activePromptId = id;

    void (async () => {
      if (promptText.includes('TRIGGER_CRASH')) {
        process.stderr.write('Simulated agy crash\n');
        process.exit(9);
      }

      process.stdout.write('malformed-acp-frame\n');

      if (promptText.includes('TRIGGER_SLOW')) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } } },
        });
        activeTimer = setTimeout(() => {
          if (activePromptId === id) {
            activePromptId = undefined;
            send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
          }
        }, 5000);
        return;
      }

      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Inspecting repo' } } },
      });

      if (promptText.includes('TRIGGER_APPROVAL')) {
        const res = await serverRequest('session/request_permission', {
          toolCall: { title: 'Run shell command', kind: 'execute', rawInput: { command: 'bun test' } },
          options: [
            { optionId: 'opt_once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'opt_always', kind: 'allow_always', name: 'Allow always' },
            { optionId: 'opt_reject', kind: 'reject_once', name: 'Deny' },
          ],
        });
        (recorded.permissionOutcomes as unknown[]).push(res);
        flushRecord();
        const selected = ((res as Record<string, unknown>)?.outcome as Record<string, unknown>)?.optionId;
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Perm=${String(selected)} ` } } },
        });
      }

      if (promptText.includes('TRIGGER_SHELL')) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc_shell',
              title: 'gh auth status',
              kind: 'execute',
              rawInput: { CommandLine: 'gh auth status', WaitMsBeforeAsync: 5000 },
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc_shell',
              title: 'gh auth status',
              status: 'completed',
              rawOutput: { output: 'Logged in as tester', exit_code: 0 },
            },
          },
        });
      }

      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc_1', title: 'Edit file', rawInput: { path: 'README.md' } } },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc_1',
            title: 'Edit file',
            status: 'completed',
            rawOutput: 'ok',
            locations: [{ path: 'README.md' }],
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done from Antigravity.' } } },
      });

      if (activePromptId === id) {
        activePromptId = undefined;
        send({
          jsonrpc: '2.0',
          id,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 800, outputTokens: 200, cachedReadTokens: 100 },
          },
        });
      }
    })();
    return;
  }

  if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
});
