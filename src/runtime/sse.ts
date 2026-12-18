import type { createInteractionHandlers } from './handlers';

type Handlers = ReturnType<typeof createInteractionHandlers>;

export interface SseOptions {
  /** Poll cadence right after activity. */
  pollMs?: number;
  /** Idle polls back off (x1.5) to this cadence; any event snaps back to pollMs. Keeps idle tabs cheap. */
  maxPollMs?: number;
  /** Close after this long; client reconnects with Last-Event-ID (bounded streams). */
  maxMs?: number;
  heartbeatMs?: number;
  signal?: AbortSignal;
}

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-store, no-transform',
  'x-accel-buffering': 'no',
  connection: 'keep-alive',
};

const frame = (e: { sequence: number; type: string }) => `id: ${e.sequence}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;

/**
 * Replay-to-live SSE. Only durable committed events are sent (id = persisted sequence).
 * Heartbeats are comments and never advance the cursor. Ownership checked before the stream opens.
 */
export async function streamEvents(h: Handlers, ownerId: string, workspaceId: string, after: number, opts: SseOptions = {}): Promise<Response> {
  const first = await h.getEvents(ownerId, workspaceId, after);
  if (first.status !== 200) return new Response(JSON.stringify(first.body), { status: first.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

  const { pollMs = 150, maxPollMs = 2_000, maxMs = 25_000, heartbeatMs = 10_000, signal } = opts;
  let delay = pollMs;
  const enc = new TextEncoder();
  let cursor = after;
  let closed = false;
  let onAbort: (() => void) | undefined;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const started = Date.now();
      let lastBeat = started;
      let streamError: unknown = null;
      const send = (s: string) => {
        if (!closed) controller.enqueue(enc.encode(s));
      };
      const close = () => { if (!closed) { closed = true; try { controller.close(); } catch { /* already closed */ } } };
      onAbort = close;
      if (signal) {
        if (signal.aborted) {
          close();
          return;
        }
        signal.addEventListener('abort', close);
      }
      send('retry: 1000\n\n');
      let batch = (first.body as { events: { sequence: number; type: string }[] }).events;
      try {
        while (!closed) {
          for (const e of batch) { send(frame(e)); cursor = e.sequence; }
          delay = batch.length > 0 ? pollMs : Math.min(Math.max(maxPollMs, pollMs), Math.round(delay * 1.5));
          if (Date.now() - lastBeat >= heartbeatMs) { send(': hb\n\n'); lastBeat = Date.now(); }
          if (Date.now() - started >= maxMs) break;
          await new Promise(r => setTimeout(r, Math.min(delay, Math.max(0, maxMs - (Date.now() - started)))));
          if (closed) break;
          const next = await h.getEvents(ownerId, workspaceId, cursor);
          if (next.status !== 200) {
            if (!closed && !signal?.aborted) {
              streamError = new Error(`SSE_UPSTREAM_${next.status}`);
            }
            break;
          }
          batch = (next.body as { events: { sequence: number; type: string }[] }).events;
        }
      } catch (err) {
        if (!closed && !signal?.aborted) {
          streamError = err;
        }
      } finally {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        if (streamError && !closed && !signal?.aborted) {
          closed = true;
          try { controller.error(streamError); } catch { /* already closed */ }
        } else {
          close();
        }
      }
    },
    cancel() {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      closed = true;
    },
  });
  return new Response(stream, { status: 200, headers: SSE_HEADERS });
}
