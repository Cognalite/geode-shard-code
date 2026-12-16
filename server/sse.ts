// Per-window multiplexed SSE event bus using Geode SDK 3.5 long-lived SSE routes.
import type { SseEnvelope } from '../shared/types';

const encoder = new TextEncoder();
const PING_BYTES = encoder.encode(': ping\n\n');
const encodeFrame = (envelope: SseEnvelope): Uint8Array =>
  encoder.encode(`event: ${envelope.type}\ndata: ${JSON.stringify(envelope)}\n\n`);

interface Subscriber {
  send(chunk: Uint8Array): void;
  close(): void;
}

export class SseHub {
  private readonly subscribers = new Set<Subscriber>();
  private heartbeatTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly heartbeatMs = 20_000) {}

  get subscriberCount(): number { return this.subscribers.size; }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer || !this.subscribers.size) return;
    this.heartbeatTimer = setInterval(() => {
      for (const sub of this.subscribers) {
        try { sub.send(PING_BYTES); } catch { this.remove(sub); }
      }
    }, this.heartbeatMs);
    this.heartbeatTimer.unref();
  }

  private remove(sub: Subscriber): void {
    this.subscribers.delete(sub);
    if (!this.subscribers.size && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  broadcast(envelope: SseEnvelope): void {
    if (!this.subscribers.size) return;
    const frame = encodeFrame(envelope);
    for (const sub of this.subscribers) {
      try { sub.send(frame); } catch { this.remove(sub); }
    }
  }

  subscribe(signal: AbortSignal, initialHello: Record<string, unknown> = {}): Response {
    let sub: Subscriber | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start: controller => {
        const cleanup = () => {
          if (sub) this.remove(sub);
          try { controller.close(); } catch {}
        };
        sub = { send: chunk => controller.enqueue(chunk), close: cleanup };
        if (signal.aborted) { cleanup(); return; }
        this.subscribers.add(sub);
        this.ensureHeartbeat();
        signal.addEventListener('abort', cleanup, { once: true });
        controller.enqueue(encodeFrame({ type: 'hello', data: initialHello, at: Date.now() }));
      },
      cancel: () => { if (sub) this.remove(sub); },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform' },
    });
  }

  close(): void {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = undefined; }
    for (const sub of this.subscribers) sub.close();
    this.subscribers.clear();
  }
}
