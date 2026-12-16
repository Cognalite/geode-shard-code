// Fake `codex` CLI binary replaying official `codex app-server` JSON-RPC wire frames.
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const version = process.env.FAKE_CODEX_VERSION ?? '0.172.0';
const authMode = process.env.FAKE_CODEX_AUTH ?? 'chatgpt'; // 'chatgpt' | 'apikey' | 'logged_out'
const recordFile = process.env.FAKE_CODEX_RECORD_FILE;

if (args.includes('--version')) {
  process.stdout.write(`codex-cli ${version}\n`);
  process.exit(0);
}

if (args[0] === 'login' && args[1] === 'status') {
  if (authMode === 'logged_out') {
    process.stderr.write('Not logged in\n');
    process.exit(1);
  }
  if (authMode === 'apikey') {
    process.stdout.write('Logged in using API key\n');
    process.exit(0);
  }
  process.stdout.write('Logged in using ChatGPT\n');
  process.exit(0);
}

if (args[0] !== 'app-server') {
  process.stderr.write(`Unknown subcommand: ${args.join(' ')}\n`);
  process.exit(2);
}

const recorded: Record<string, unknown> = {
  argv: args,
  envMcp: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('GEODE_MCP_TOKEN_'))),
  requests: [] as unknown[],
  approvals: [] as unknown[],
  questions: [] as unknown[],
  steers: [] as unknown[],
};

function flushRecord(): void {
  if (!recordFile) return;
  try { writeFileSync(recordFile, JSON.stringify(recorded, null, 2), 'utf8'); } catch {}
}

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

let nextServerReqId = 9000;
const serverPending = new Map<number, (result: unknown) => void>();

function serverRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
  const id = ++nextServerReqId;
  return new Promise(resolve => {
    serverPending.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

let threadId = 'cdx_thread_001';
let turnSeq = 0;
let activeTurnTimer: ReturnType<typeof setTimeout> | undefined;
let activeTurnId: string | undefined;
let spawnedChild: ReturnType<typeof Bun.spawn> | undefined;

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: Record<string, unknown>;
  try { msg = JSON.parse(trimmed); } catch { return; }

  // Response to server-initiated request
  if (!msg.method && typeof msg.id === 'number' && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) {
    const resolver = serverPending.get(msg.id);
    if (resolver) {
      serverPending.delete(msg.id);
      resolver(msg.result);
    }
    return;
  }

  const method = String(msg.method ?? '');
  const id = msg.id;
  const params = (msg.params ?? {}) as Record<string, unknown>;
  (recorded.requests as unknown[]).push({ method, params });
  flushRecord();

  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { serverInfo: { name: 'fake-codex-app-server', version } } });
    return;
  }
  if (method === 'initialized') return;

  if (method === 'account/rateLimits/read') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        rateLimits: {
          primary: { windowDurationMins: 300, usedPercent: 25, resetsAt: 1767225600 },
          secondary: { windowDurationMins: 10080, usedPercent: 10, resetsAt: 1767830400 },
        },
      },
    });
    return;
  }

  if (method === 'model/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        data: [
          {
            id: 'gpt-6.2-sol',
            displayName: 'GPT-6.2-Sol',
            description: 'Fast, go-to model for coding and everyday work.',
            hidden: false,
            isDefault: true,
            defaultReasoningEffort: 'low',
            supportedReasoningEfforts: [
              { reasoningEffort: 'low' },
              { reasoningEffort: 'medium' },
              { reasoningEffort: 'high' },
              { reasoningEffort: 'xhigh' },
              { reasoningEffort: 'max' },
              { reasoningEffort: 'ultra' },
            ],
          },
          {
            id: 'gpt-6-luna',
            displayName: 'GPT-6-Luna',
            description: 'Fast and affordable model for easier tasks.',
            hidden: false,
            isDefault: false,
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: [
              { reasoningEffort: 'low' },
              { reasoningEffort: 'medium' },
              { reasoningEffort: 'high' },
            ],
          },
          {
            id: 'internal-hidden',
            displayName: 'Hidden',
            hidden: true,
            supportedReasoningEfforts: [],
          },
        ],
      },
    });
    return;
  }

  if (method === 'thread/start') {
    threadId = 'cdx_thread_001';
    send({ jsonrpc: '2.0', id, result: { thread: { id: threadId } } });
    return;
  }

  if (method === 'thread/resume') {
    threadId = String(params.threadId || 'cdx_thread_resumed');
    send({ jsonrpc: '2.0', id, result: { thread: { id: threadId } } });
    return;
  }

  if (method === 'turn/steer') {
    (recorded.steers as unknown[]).push(params);
    flushRecord();
    send({ jsonrpc: '2.0', id, result: { accepted: true } });
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: ' [steered]' } });
    return;
  }

  if (method === 'turn/interrupt') {
    if (activeTurnTimer) clearTimeout(activeTurnTimer);
    send({ jsonrpc: '2.0', id, result: { interrupted: true } });
    if (activeTurnId) {
      const tid = activeTurnId;
      activeTurnId = undefined;
      send({ jsonrpc: '2.0', method: 'turn/interrupted', params: { turn: { id: tid, status: 'interrupted' } } });
    }
    return;
  }

  if (method === 'turn/start') {
    const turnId = `cdx_turn_${++turnSeq}`;
    activeTurnId = turnId;
    send({ jsonrpc: '2.0', id, result: { turn: { id: turnId, status: 'inProgress' } } });

    const inputItems = Array.isArray(params.input) ? params.input as Array<Record<string, unknown>> : [];
    const promptText = inputItems.map(i => String(i.text ?? '')).join(' ');

    void (async () => {
      if (promptText.includes('TRIGGER_CRASH')) {
        process.stderr.write('Fatal simulated codex crash\n');
        process.exit(42);
      }

      // Emit malformed line to verify resilience
      process.stdout.write('not-valid-json-noise\n');

      if (promptText.includes('TRIGGER_SLOW')) {
        // Spawn a child process so Stop / close verifies process-tree termination
        const pidFile = process.env.FAKE_CODEX_CHILD_PID_FILE;
        spawnedChild = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
          stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
        });
        if (pidFile) writeFileSync(pidFile, String(spawnedChild.pid), 'utf8');
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'Working...' } });
        activeTurnTimer = setTimeout(() => {
          activeTurnId = undefined;
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } });
        }, 5000);
        return;
      }

      send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { delta: 'Planning Codex edit' } });

      if (promptText.includes('TRIGGER_APPROVAL')) {
        const res = await serverRequest('item/commandExecution/requestApproval', {
          command: 'npm test',
          reason: 'Run test suite',
          cwd: '/workspace',
        });
        (recorded.approvals as unknown[]).push(res);
        flushRecord();
        const decision = (res as Record<string, unknown>)?.decision;
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: `Approval=${String(decision)}` } });
      }

      if (promptText.includes('TRIGGER_QUESTION')) {
        const res = await serverRequest('item/tool/requestUserInput', {
          questions: [
            {
              id: 'framework',
              header: 'Framework',
              question: 'Which test runner?',
              options: [{ label: 'bun:test' }, { label: 'vitest' }],
            },
          ],
        });
        (recorded.questions as unknown[]).push(res);
        flushRecord();
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: `Answer=${JSON.stringify((res as Record<string, unknown>)?.answers ?? {})}` } });
      }

      send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: { item: { id: 'cmd_1', type: 'commandExecution', command: 'echo ok' } },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: { item: { id: 'cmd_1', type: 'commandExecution', aggregatedOutput: 'ok\n', exitCode: 0, status: 'completed' } },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: { item: { id: 'fc_1', type: 'fileChange', changes: [{ path: 'src/index.ts', kind: 'modify' }] } },
      });
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          item: {
            id: 'fc_1',
            type: 'fileChange',
            status: 'completed',
            changes: [{ path: 'src/index.ts', kind: 'modify', diff: '@@ -1 +1 @@\n-old\n+new\n' }],
          },
        },
      });
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'Done from Codex.' } });
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: { tokenUsage: { last: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 150 } } },
      });
      send({
        jsonrpc: '2.0',
        method: 'account/rateLimits/updated',
        params: { rateLimits: { primary: { windowDurationMins: 300, usedPercent: 30, resetsAt: 1767225600 } } },
      });

      activeTurnId = undefined;
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } });
    })();
    return;
  }

  send({ jsonrpc: '2.0', id, result: {} });
});
