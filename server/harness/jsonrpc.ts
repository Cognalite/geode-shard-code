// Bidirectional newline-delimited JSON-RPC 2.0 client/server transport over a ShardProgram stdio pipe.
import { startProgram, type ShardProgram } from '@geode/shard-sdk/server';
import { isObject } from './run';

export type JsonRpcRequestHandler = (method: string, params: unknown, id: string | number) => unknown | Promise<unknown>;
export type JsonRpcNotificationHandler = (method: string, params: unknown) => void;

export interface StdioJsonRpcOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  onRequest?: JsonRpcRequestHandler;
  onNotification?: JsonRpcNotificationHandler;
  onExit?: (info: { code: number | null; stderrTail: string }) => void;
}

export class StdioJsonRpcProcess {
  private readonly program: ShardProgram;
  private nextId = 0;
  private closed = false;
  private stderrTail = '';
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private writeChain = Promise.resolve();

  constructor(private readonly options: StdioJsonRpcOptions) {
    this.program = startProgram(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      graceMs: 500,
    });
    void this.readStdout();
    void this.readStderr();
    void this.program.exited.then(exit => {
      const err = new Error(`${options.command} exited (code ${exit.code ?? 'signal'})${this.stderrTail ? `: ${this.stderrTail.trim().split('\n').slice(-4).join(' | ')}` : ''}`);
      this.rejectAllPending(err);
      this.options.onExit?.({ code: exit.code, stderrTail: this.stderrTail });
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  private rejectAllPending(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }

  private sendRaw(payload: unknown): Promise<void> {
    if (this.closed || !this.program.stdin) return Promise.reject(new Error('JSON-RPC process is closed.'));
    const line = `${JSON.stringify(payload)}\n`;
    const next = this.writeChain.then(async () => {
      if (this.closed || !this.program.stdin) throw new Error('JSON-RPC process is closed.');
      await this.program.stdin.write(line);
      await this.program.stdin.flush();
    });
    this.writeChain = next.catch(() => {});
    return next;
  }

  async request<T = unknown>(method: string, params?: unknown, signal?: AbortSignal, timeoutMs = 60_000): Promise<T> {
    if (this.closed) throw new Error('JSON-RPC process is closed.');
    signal?.throwIfAborted();
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        cleanup();
        reject(new Error(`JSON-RPC request ${method} aborted.`));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          cleanup();
          reject(new Error(`JSON-RPC request ${method} timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        timer.unref();
      }
      this.pending.set(id, {
        resolve: val => { cleanup(); resolve(val as T); },
        reject: err => { cleanup(); reject(err); },
      });
      void this.sendRaw({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }).catch(error => {
        if (!this.pending.delete(id)) return;
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  notify(method: string, params?: unknown): Promise<void> {
    return this.sendRaw({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
  }

  respond(id: string | number, result: unknown): Promise<void> {
    return this.sendRaw({ jsonrpc: '2.0', id, result });
  }

  respondError(id: string | number, code: number, message: string): Promise<void> {
    return this.sendRaw({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private async readStdout(): Promise<void> {
    if (!this.program.stdout) return;
    const decoder = new TextDecoder();
    let buffer = '';
    const MAX_LINE = 16 * 1024 * 1024;
    let skipping = false;
    const processLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try { parsed = JSON.parse(trimmed); } catch { return; }
      if (!isObject(parsed)) return;
      this.handleMessage(parsed);
    };
    try {
      for await (const chunk of this.program.stdout) {
        const text = decoder.decode(chunk, { stream: true });
        let start = 0;
        for (let idx = text.indexOf('\n'); idx !== -1; idx = text.indexOf('\n', start)) {
          const piece = text.slice(start, idx);
          if (skipping) skipping = false;
          else processLine(buffer ? buffer + piece : piece);
          buffer = '';
          start = idx + 1;
        }
        if (skipping) continue;
        buffer += text.slice(start);
        if (buffer.length > MAX_LINE) { buffer = ''; skipping = true; }
      }
      const rest = decoder.decode();
      if (rest && !skipping) buffer += rest;
      if (buffer && !skipping) processLine(buffer);
    } catch {
      // Stream closed during shutdown
    }
  }

  private async readStderr(): Promise<void> {
    if (!this.program.stderr) return;
    const decoder = new TextDecoder();
    try {
      for await (const chunk of this.program.stderr) {
        this.stderrTail = (this.stderrTail + decoder.decode(chunk, { stream: true })).slice(-8192);
      }
      const rest = decoder.decode();
      if (rest) this.stderrTail = (this.stderrTail + rest).slice(-8192);
    } catch {
      // Stream closed
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const hasMethod = typeof msg.method === 'string';
    const hasId = typeof msg.id === 'number' || typeof msg.id === 'string';

    // Response to our outgoing request
    if (!hasMethod && hasId && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) {
      const entry = typeof msg.id === 'number' ? this.pending.get(msg.id) : undefined;
      if (!entry) return;
      this.pending.delete(msg.id as number);
      if (msg.error) {
        const errObj = isObject(msg.error) ? msg.error : {};
        const message = typeof errObj.message === 'string' ? errObj.message : 'JSON-RPC error';
        entry.reject(new Error(message));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Server-initiated request (expects a response)
    if (hasMethod && hasId) {
      const id = msg.id as string | number;
      const method = msg.method as string;
      if (!this.options.onRequest) {
        void this.respondError(id, -32601, `Unhandled client method: ${method}`).catch(() => {});
        return;
      }
      void Promise.resolve()
        .then(() => this.options.onRequest!(method, msg.params, id))
        .then(
          result => this.respond(id, result ?? {}),
          error => this.respondError(id, -32000, error instanceof Error ? error.message : String(error)),
        )
        .catch(() => {});
      return;
    }

    // Server-initiated notification
    if (hasMethod) {
      try {
        this.options.onNotification?.(msg.method as string, msg.params);
      } catch {
        // Notification handlers never crash the reader loop
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending(new Error('JSON-RPC process closed.'));
    try { await this.program.stdin?.end(); } catch {}
    await this.program.stop(500).catch(() => {});
  }
}
