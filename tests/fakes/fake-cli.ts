// A fake `claude`, `codex`, `agy` or `pi` replaying recorded streams from tests/fixtures.
// Usage (through a wrapper script): bun fake-cli.ts <claude|codex|agy|pi> ...cli args
// Env: FAKE_SCENARIO, FAKE_AUTH (plan|apikey|signedout|broken), FAKE_VERSION (broken),
//      FAKE_LOG (append argv/stdin/env), FAKE_PIDFILE (hang grandchild pid), FAKE_WRITE (path=content).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { spawn } from 'node:child_process';

const [harness, ...argv] = process.argv.slice(2);
if (process.env.FAKE_ENV_FILE && existsSync(process.env.FAKE_ENV_FILE)) Object.assign(process.env, JSON.parse(readFileSync(process.env.FAKE_ENV_FILE, 'utf8')));
const env = process.env;
const scenario = env.FAKE_SCENARIO ?? 'success';
const auth = env.FAKE_AUTH ?? 'plan';
const fixtures = join(import.meta.dir, '..', 'fixtures');
const out = (text: string) => process.stdout.write(`${text}\n`);
const flag = (name: string) => { const index = argv.indexOf(name); return index === -1 ? undefined : argv[index + 1]; };
const forever = () => new Promise(() => setInterval(() => {}, 1 << 30));

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function log(stdin: string) {
  if (!env.FAKE_LOG) return;
  const watched = Object.fromEntries(Object.entries(env).filter(([name]) => /^(ANTHROPIC|OPENAI|CODEX|AZURE|CLAUDE|AWS_BEARER|KEEP_)/.test(name)));
  appendFileSync(env.FAKE_LOG, `${JSON.stringify({ harness, argv, stdin, env: watched, cwd: process.cwd(), pid: process.pid })}\n`);
}

const jsonEscape = (value: string) => JSON.stringify(value).slice(1, -1);

function lines(file: string, session: string): string[] {
  const cwdSlash = jsonEscape(`${process.cwd()}${sep}`);
  const cwd = jsonEscape(process.cwd());
  return readFileSync(join(fixtures, file), 'utf8').split('\n').filter(Boolean)
    .map(text => text.replaceAll('{{cwd}}/', cwdSlash).replaceAll('{{cwd}}', cwd).replaceAll('{{session}}', session));
}

function sideEffect() {
  if (!env.FAKE_WRITE) return;
  for (const spec of env.FAKE_WRITE.split(';')) {
    const [path, content = ''] = spec.split('=');
    mkdirSync(dirname(join(process.cwd(), path!)), { recursive: true });
    writeFileSync(join(process.cwd(), path!), content.replaceAll('\\n', '\n'));
  }
}

async function hang(prefix: string[]) {
  for (const text of prefix) out(text);
  // A grandchild in the same process group, as a harness shell tool would leave.
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  if (env.FAKE_PIDFILE) writeFileSync(env.FAKE_PIDFILE, String(grandchild.pid));
  await forever();
}

async function claude() {
  if (argv[0] === '--version') {
    if (env.FAKE_VERSION === 'broken') { process.stderr.write('segfault\n'); process.exit(139); }
    return out('2.1.310 (Claude Code)');
  }
  if (argv.includes('auth')) {
    if (auth === 'broken') return out('not json');
    const status = JSON.parse(readFileSync(join(fixtures, 'claude/auth-status.json'), 'utf8'));
    // As claude 2.1.331 reports a login through ANTHROPIC_API_KEY.
    if (auth === 'apikey') Object.assign(status, { authMethod: 'api_key', subscriptionType: undefined, apiKeySource: 'ANTHROPIC_API_KEY' });
    if (auth === 'signedout') { out(JSON.stringify({ loggedIn: false })); process.exit(1); }
    return out(JSON.stringify(status));
  }
  const stdin = await readStdin();
  log(stdin);
  if (env.FAKE_EVENTS) { for (const text of readFileSync(env.FAKE_EVENTS, 'utf8').split('\n').filter(Boolean)) out(text); return; }
  if (scenario === 'term-resistant') process.on('SIGTERM', () => {});
  const session = flag('--resume') ?? flag('--session-id') ?? '00000000-0000-4000-8000-000000000000';
  // The CLI emits `stream_event` lines only with --include-partial-messages.
  const partial = argv.includes('--include-partial-messages');
  const start = lines(flag('--resume') ? 'claude/resume.jsonl' : 'claude/start.jsonl', session).filter(text => partial || !text.startsWith('{"type":"stream_event"'));
  const init = start[0]!;
  // The first model message: its assistant event, with message_start/message_delta around it when partial.
  const first = start.slice(1, start.findIndex(text => text.includes('"rate_limit_event"')));
  if (scenario === 'crash') { process.stderr.write('claude: internal error\n'); process.exit(3); }
  if (scenario === 'crash-mid') { out(init); first.forEach(text => out(text)); process.stderr.write('claude: mid-run crash\n'); process.exit(3); }
  if (scenario === 'hang' || scenario === 'term-resistant') return hang([init]);
  if (scenario === 'hang-working') return hang([init, ...first]);
  // Stopped while the first message streams: its message_start and assistant event, no message_delta yet.
  if (scenario === 'hang-mid-message') return hang([init, ...first.filter(text => !text.includes('"message_delta"'))]);
  // Writes a file and reports usage, then hangs until stopped; a resumed run completes normally.
  if (scenario === 'hang-wrote' && !flag('--resume')) { sideEffect(); return hang(start.slice(0, start.findIndex(text => text.startsWith('{"type":"user"')) + 1)); }
  if (scenario === 'overage' || scenario === 'limit') {
    out(init); first.forEach(text => out(text));
    const event = JSON.parse(start.find(text => text.includes('rate_limit_event'))!);
    if (scenario === 'overage') Object.assign(event.rate_limit_info, { isUsingOverage: true, overageStatus: 'allowed', status: 'allowed_warning' });
    else Object.assign(event.rate_limit_info, { status: 'rejected' });
    out(JSON.stringify(event));
    if (scenario === 'limit') {
      out(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit", session_id: session, num_turns: 1, usage: {} }));
      process.exit(1);
    }
    return out(start.at(-1)!);
  }
  if (scenario === 'error') {
    out(init);
    out(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['tool crashed'], session_id: session, num_turns: 1, usage: { input_tokens: 3, output_tokens: 4 } }));
    process.exit(1);
  }
  if (scenario === 'huge') {
    out(init);
    const result = JSON.parse(start.at(-1)!);
    result.result = `${'start '.repeat(5000)}${'middle '.repeat(20_000)}the end`;
    out(JSON.stringify(result));
    return;
  }
  for (const text of start) { out(text); if (text.includes('"tool_use"')) sideEffect(); }
}

async function codex() {
  if (argv[0] === '--version') {
    if (env.FAKE_VERSION === 'broken') process.exit(2);
    return out('codex-cli 0.164.0');
  }
  if (argv[0] === 'login') {
    const text = { plan: 'Logged in using ChatGPT', apikey: 'API key configured - sk-fake***12345\nAuthentication is checked when you send a request.', signedout: 'Not logged in', broken: '' }[auth] ?? '';
    process.stderr.write('WARNING: proceeding, even though we could not create PATH aliases\n');
    process.stderr.write(`${text}\n`);
    process.exit(auth === 'signedout' ? 1 : 0);
  }
  if (argv[0] === 'app-server') {
    if (env.FAKE_LOG) appendFileSync(env.FAKE_LOG, `${JSON.stringify({ harness, argv, appServer: true, pid: process.pid })}\n`);
    if (scenario === 'usage-hang' || scenario === 'run-usage-hang') { process.on('SIGTERM', () => {}); return hang([]); }
    const replies = new Map(lines('codex/app-server.jsonl', '').map(text => JSON.parse(text)).filter(value => typeof value.id === 'number').map(value => [value.id, value]));
    if (auth === 'apikey') replies.set(2, { id: 2, result: { account: { type: 'apiKey' }, requiresOpenaiAuth: true } });
    let buffer = '';
    process.stdin.setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const request = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1);
        if (typeof request.id === 'number' && replies.has(request.id)) out(JSON.stringify(replies.get(request.id)));
      }
    });
    return forever();
  }
  const stdin = await readStdin();
  log(stdin);
  if (env.FAKE_EVENTS) { for (const text of readFileSync(env.FAKE_EVENTS, 'utf8').split('\n').filter(Boolean)) out(text); return; }
  const resume = argv[1] === 'resume' ? argv.at(-2) : undefined;
  const session = resume ?? '01a16c36-0000-7000-8000-000000000000';
  const stream = lines(resume ? 'codex/resume.jsonl' : 'codex/start.jsonl', session);
  if (scenario === 'crash') { process.stderr.write('codex: panicked\n'); process.exit(101); }
  if (scenario === 'hang') return hang(stream.slice(0, 2));
  if (scenario === 'run-usage-hang') { for (const text of stream.slice(0, 2)) out(text); return forever(); }
  if (scenario === 'failed') {
    out(stream[0]!); out('{"type":"turn.started"}');
    const error = '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The model is not supported when using Codex with a ChatGPT account.","code":"model_not_found"}}';
    out(JSON.stringify({ type: 'error', message: error }));
    out(JSON.stringify({ type: 'turn.failed', error: { message: error } }));
    process.exit(1);
  }
  if (scenario === 'error-only') {
    out(stream[0]!); out('{"type":"turn.started"}');
    out(JSON.stringify({ type: 'error', message: '{"error":{"message":"Upstream stream disconnected."}}' }));
    process.exit(1);
  }
  for (const text of stream) { out(text); if (text.includes('"file_change"') || text.includes('command_execution')) sideEffect(); }
}

async function agy() {
  if (argv[0] === '--version') {
    if (env.FAKE_VERSION === 'broken') process.exit(1);
    return out('1.5.16');
  }
  if (argv[0] === 'models') {
    if (auth === 'broken') { process.stderr.write('agy: internal error\n'); process.exit(1); }
    if (auth === 'signedout') { process.stderr.write('Please sign in to Antigravity by running agy.\n'); process.exit(1); }
    return out('gemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)');
  }
  log(await readStdin());
  // agy 1.5.16 takes the print-mode prompt only as an argument.
  if (!argv.some(arg => arg.startsWith('--print='))) { process.stderr.write('flag needs an argument: -p\n'); process.exit(2); }
  if (env.FAKE_EVENTS) { for (const text of readFileSync(env.FAKE_EVENTS, 'utf8').split('\n').filter(Boolean)) out(text); return; }
  const resume = flag('--resume');
  const session = resume ?? '68850da3-0000-4000-8000-000000000000';
  const stream = lines(resume ? 'agy/resume.jsonl' : 'agy/start.jsonl', session);
  if (scenario === 'crash') { process.stderr.write('agy: panic\n'); process.exit(2); }
  if (scenario === 'hang') return hang(stream.slice(0, 2));
  if (scenario === 'error') {
    out(stream[0]!);
    out(JSON.stringify({ event: 'result', result: { conversation_id: session, status: 'ERROR', error: 'model quota exhausted', response: '', num_turns: 1, usage: {} } }));
    process.exit(1);
  }
  for (const text of stream) { out(text); if (text.includes('"write_file"') && text.includes('"ACTIVE"')) sideEffect(); }
}

async function pi() {
  if (argv[0] === '--version') {
    if (env.FAKE_VERSION === 'broken') { out('Error: Cannot find module'); process.exit(1); }
    return out('0.85.1');
  }
  if (argv.includes('--list-models')) {
    // pi 1.6.0 lists only models whose provider has credentials; without any it prints this notice and exits 0.
    if (auth === 'broken') process.exit(1);
    if (auth === 'signedout') return out('No models available. Use /login to log into a provider via OAuth or API key.');
    return out('provider      model         context  max-out  thinking  images\nopenai-codex  gpt-5.6-luna  272K     128K     yes       yes');
  }
  const stdin = await readStdin();
  log(stdin);
  if (env.FAKE_EVENTS) { for (const text of readFileSync(env.FAKE_EVENTS, 'utf8').split('\n').filter(Boolean)) out(text); return; }
  const resume = flag('--session');
  const session = resume ?? '01a16c38-0000-7000-8000-000000000000';
  const stream = lines(resume ? 'pi/resume.jsonl' : 'pi/start.jsonl', session);
  if (scenario === 'hang') return hang(stream.slice(0, 3));
  if (scenario === 'zero-cost') {
    out(stream[0]!); out('{"type":"agent_start"}'); out('{"type":"turn_start"}');
    const message = { role: 'assistant', content: [{ type: 'text', text: 'Done locally.' }], provider: 'local', model: 'local-1', usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, stopReason: 'stop' };
    out(JSON.stringify({ type: 'message_end', message }));
    out(JSON.stringify({ type: 'turn_end', message, toolResults: [] }));
    out(JSON.stringify({ type: 'agent_end', messages: [message], willRetry: false }));
    return;
  }
  if (scenario === 'error') {
    out(stream[0]!); out('{"type":"agent_start"}'); out('{"type":"turn_start"}');
    const message = { role: 'assistant', content: [], provider: 'openai-codex', model: 'gpt-x', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, stopReason: 'error', errorMessage: "Codex error: The 'gpt-x' model is not supported when using Codex with a ChatGPT account." };
    out(JSON.stringify({ type: 'message_end', message }));
    out(JSON.stringify({ type: 'agent_end', messages: [message], willRetry: false }));
    return;
  }
  for (const text of stream) {
    if (text.includes('"agent_end"') && ['large-agent-end', 'large-error-end', 'missing-terminal'].includes(scenario)) continue;
    if (scenario === 'missing-terminal' && text.includes('"turn_end"')) continue;
    out(text); if (text.includes('"tool_execution_start"')) sideEffect();
  }
  if (scenario === 'large-agent-end' || scenario === 'large-error-end') {
    if (scenario === 'large-error-end') out(JSON.stringify({ type: 'message_end', message: { role: 'assistant', provider: 'openai-codex', stopReason: 'error', errorMessage: 'terminal error' } }));
    await Bun.write(Bun.stdout, JSON.stringify({ type: 'agent_end', messages: ['x'.repeat(17 * 1024 * 1024)] }) + '\n');
  }
}

await ({ claude, codex, agy, pi } as Record<string, () => Promise<unknown>>)[harness!]!();
