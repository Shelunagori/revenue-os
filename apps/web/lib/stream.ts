import type { JourneyEvent } from '@revenue-os/shared';
import { getAccessToken, refreshSession } from './api';

/** Minimal SSE parser: returns complete `data:` payloads and the unfinished remainder. */
export function parseSse(buffer: string): { events: unknown[]; rest: string } {
  const blocks = buffer.split('\n\n');
  const rest = blocks.pop() ?? '';
  const events: unknown[] = [];
  for (const block of blocks) {
    const data = block
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => l.slice(6))
      .join('\n');
    if (data) {
      try {
        events.push(JSON.parse(data));
      } catch {
        /* ignore malformed */
      }
    }
  }
  return { events, rest };
}

/**
 * Streams journey events with fetch() (EventSource cannot send a bearer token).
 * Reconnects with the last cursor until aborted.
 */
export async function streamJourneyEvents(
  onEvent: (e: JourneyEvent) => void,
  signal: AbortSignal,
  after?: number,
): Promise<void> {
  // no cursor on the first request: the server starts at "now" (no history replay)
  let cursor: number | undefined = after;
  while (!signal.aborted) {
    try {
      const url = () =>
        cursor === undefined
          ? '/api/v1/journeys/stream'
          : `/api/v1/journeys/stream?after=${cursor}`;
      let res = await fetch(url(), {
        headers: { authorization: `Bearer ${getAccessToken() ?? ''}` },
        credentials: 'same-origin',
        signal,
      });
      if (res.status === 401 && (await refreshSession())) {
        res = await fetch(url(), {
          headers: { authorization: `Bearer ${getAccessToken() ?? ''}` },
          credentials: 'same-origin',
          signal,
        });
      }
      if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const parsed = parseSse(buf + dec.decode(value, { stream: true }));
        buf = parsed.rest;
        for (const e of parsed.events as JourneyEvent[]) {
          cursor = Math.max(cursor ?? 0, e.id);
          onEvent(e);
        }
      }
    } catch {
      if (signal.aborted) return;
    }
    await new Promise((r) => setTimeout(r, 2000)); // back off, then resume from cursor
  }
}
