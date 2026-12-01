import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JourneysPanel } from '../components/JourneysPanel';
import { parseSse } from '../lib/stream';

const J1 = '00000000-0000-0000-0000-0000000000a1';
const journeys = {
  journeys: [
    {
      id: J1,
      status: 'active',
      isHoldout: false,
      nextStep: 'voice',
      nextStepAt: '2026-12-01T12:00:00Z',
      startedAt: '2026-12-01T10:00:00Z',
      expiresAt: '2026-12-04T10:00:00Z',
      checkout: {
        externalId: 'chk_1',
        source: 'generic',
        totalMinor: 4999,
        currency: 'EUR',
        phoneMasked: '+49*******678',
      },
    },
  ],
};
const detail = {
  journey: journeys.journeys[0],
  events: [
    { id: 1, journeyId: J1, type: 'created', detail: {}, createdAt: '2026-12-01T10:01:00Z' },
    {
      id: 2,
      journeyId: J1,
      type: 'sms_sent',
      detail: { step: 'sms1' },
      createdAt: '2026-12-01T10:30:00Z',
    },
  ],
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function sseResponse(chunks: string[]) {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(c) {
        for (const ch of chunks) c.enqueue(enc.encode(ch));
        c.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

beforeEach(() => vi.restoreAllMocks());

function route(over: Record<string, () => Response> = {}) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const key = `${init?.method ?? 'GET'} ${url}`;
    if (over[key]) return over[key]!();
    if (url.includes('/journeys/stream')) return sseResponse([]);
    if (url.endsWith('/journeys?limit=20')) return json(200, journeys);
    if (url.endsWith(`/journeys/${J1}`)) return json(200, detail);
    if (url.endsWith('/human-queue')) return json(200, { tasks: [] });
    return json(404, {});
  });
}

describe('parseSse', () => {
  it('parses events split across chunks and ignores comments', () => {
    const { events, rest } = parseSse(
      'event: journey\nid: 5\ndata: {"id":5,"type":"sms_sent"}\n\n: keep-alive\n\nevent: journey\nid: 6\ndata: {"id":6',
    );
    expect(events).toEqual([{ id: 5, type: 'sms_sent' }]);
    expect(rest).toBe('event: journey\nid: 6\ndata: {"id":6');
  });
});

describe('JourneysPanel', () => {
  it('lists journeys and shows the timeline of the selected one', async () => {
    route();
    render(<JourneysPanel />);
    fireEvent.click(await screen.findByText('chk_1'));
    expect(await screen.findByText('sms_sent')).toBeTruthy();
    expect(screen.getByText('+49*******678')).toBeTruthy();
  });

  it('appends live events from the stream to the open timeline', async () => {
    let opened = false;
    const live = `event: journey\nid: 3\ndata: ${JSON.stringify({ id: 3, journeyId: J1, type: 'call_routed', detail: { target: 'ai' }, createdAt: '2026-12-01T12:00:00Z' })}\n\n`;
    route({
      [`GET /api/v1/journeys/${J1}`]: () => {
        opened = true;
        return json(200, detail);
      },
      'GET /api/v1/journeys/stream?after=0': () => sseResponse(opened ? [live] : []),
    });
    render(<JourneysPanel />);
    fireEvent.click(await screen.findByText('chk_1'));
    await screen.findByText('sms_sent');
    // the stream reconnects (2 s back-off) and now delivers the new event
    expect(await screen.findByText('call_routed', {}, { timeout: 5000 })).toBeTruthy();
  }, 10_000);

  it('simulator: sends a customer reply and fast-forwards the journey', async () => {
    const f = route({
      'POST /api/v1/simulator/inbound': () => json(202, { reply: "Acme: You're unsubscribed" }),
      [`POST /api/v1/simulator/journeys/${J1}/fast-forward`]: () =>
        json(202, { status: 'scheduled' }),
    });
    render(<JourneysPanel />);
    fireEvent.click(await screen.findByText('chk_1'));
    await screen.findByText('sms_sent');
    fireEvent.change(screen.getByLabelText(/customer phone/i), {
      target: { value: '+4915112345678' },
    });
    fireEvent.change(screen.getByLabelText(/customer reply/i), { target: { value: 'STOP' } });
    fireEvent.click(screen.getByRole('button', { name: /send reply/i }));
    expect(await screen.findByText(/unsubscribed/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /fast-forward/i }));
    await waitFor(() =>
      expect(
        f.mock.calls.some(([u, i]) => String(u).endsWith('/fast-forward') && i?.method === 'POST'),
      ).toBe(true),
    );
  });
});
