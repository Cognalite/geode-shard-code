// Standalone stdio-to-HTTP JSON-RPC MCP bridge for `agy acp` (Stage 07).
// Reads newline-delimited JSON-RPC messages on stdin, forwards to GEODE_MCP_BRIDGE_URL with bearer auth,
// writes JSON-RPC responses to stdout, and exits cleanly on stdin EOF.
import { createInterface } from 'node:readline';

const targetUrl = process.env.GEODE_MCP_BRIDGE_URL?.trim();
const bearerToken = process.env.GEODE_MCP_BRIDGE_TOKEN?.trim();

if (!targetUrl) {
  process.stderr.write('GEODE_MCP_BRIDGE_URL is required.\n');
  process.exit(2);
}

function writeOut(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

let inFlight = 0;
let stdinEnded = false;

function maybeExit(): void {
  if (stdinEnded && inFlight === 0) process.exit(0);
}

async function forwardLine(raw: string): Promise<void> {
  const trimmed = raw.trim();
  if (!trimmed) return;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }

  const hasId = typeof parsed.id === 'number' || typeof parsed.id === 'string';
  inFlight += 1;
  try {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (bearerToken) headers.authorization = `Bearer ${bearerToken}`;

    const res = await fetch(targetUrl!, {
      method: 'POST',
      headers,
      body: trimmed,
    });

    if (res.status === 202 || res.status === 204) return;

    const text = await res.text();
    if (!res.ok) {
      if (hasId) {
        writeOut({
          jsonrpc: '2.0',
          id: parsed.id,
          error: { code: -32000, message: `MCP bridge HTTP ${res.status}: ${text.slice(0, 300)}` },
        });
      }
      return;
    }

    const contentType = res.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream')) {
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        try { writeOut(JSON.parse(data)); } catch {}
      }
    } else if (text.trim()) {
      try { writeOut(JSON.parse(text)); } catch {}
    }
  } catch (error) {
    if (hasId) {
      writeOut({
        jsonrpc: '2.0',
        id: parsed.id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
      });
    }
  } finally {
    inFlight -= 1;
    maybeExit();
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => { void forwardLine(line); });
rl.on('close', () => {
  stdinEnded = true;
  maybeExit();
});
