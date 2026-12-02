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
      shopper: { firstName: 'Maria', itemCount: 2, items: ['Classic Bike', 'Helmet'] },
      contacts: { texts: 1, clicks: 0, calls: 0 },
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
    expect(await screen.findByText('Text sent')).toBeTruthy();
    expect(screen.getByText('Maria, 2 items')).toBeTruthy();
  });

  it('appends live events from the stream to the open timeline', async () => {
    let opened = false;
    const live = `event: journey\nid: 3\ndata: ${JSON.stringify({ id: 3, journeyId: J1, type: 'call_routed', detail: { target: 'ai' }, createdAt: '2026-12-01T12:00:00Z' })}\n\n`;
    route({
      [`GET /api/v1/journeys/${J1}`]: () => {
        opened = true;
        return json(200, detail);
      },
      'GET /api/v1/journeys/stream': () => sseResponse(opened ? [live] : []),
    });
    render(<JourneysPanel />);
    fireEvent.click(await screen.findByText('chk_1'));
    await screen.findByText('Text sent');
    // the stream reconnects (2 s back-off) and now delivers the new event
    expect(await screen.findByText('Call planned', {}, { timeout: 5000 })).toBeTruthy();
  }, 10_000);

  it('simulator: sends a customer reply and fast-forwards the journey', async () => {
    const f = route({
      'POST /api/v1/simulator/inbound': () => json(202, { reply: "Acme: You're unsubscribed" }),
      [`POST /api/v1/simulator/journeys/${J1}/fast-forward`]: () =>
        json(202, { status: 'scheduled' }),
    });
    render(<JourneysPanel />);
    fireEvent.click(await screen.findByText('chk_1'));
    await screen.findByText('Text sent');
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

describe('UI review: carts', () => {
  it('opens the first cart on load, with a coloured status chip and timeline icons', async () => {
    route();
    const { container } = render(<JourneysPanel />);
    expect(await screen.findByText('Text sent')).toBeTruthy(); // no click needed
    expect(screen.getByText('Working on it').className).toMatch(/chip-amber/);
    expect(container.querySelectorAll('ol svg').length).toBe(2);
  });

  it('replying with an empty phone answers as the selected cart (server resolves the phone)', async () => {
    const f = route({
      'POST /api/v1/simulator/inbound': () => json(202, { reply: 'Sure, a person will call.' }),
    });
    render(<JourneysPanel />);
    await screen.findByText('Text sent');
    expect(screen.getByLabelText(/customer phone/i).getAttribute('placeholder')).toBe(
      'Maria, +49*******678',
    );
    fireEvent.change(screen.getByLabelText(/customer reply/i), { target: { value: 'agent' } });
    fireEvent.click(screen.getByRole('button', { name: /send reply/i }));
    await screen.findByText('Sure, a person will call.');
    const post = f.mock.calls.find(
      ([u, i]) => String(u).endsWith('/simulator/inbound') && i?.method === 'POST',
    );
    expect(JSON.parse(String(post![1]!.body))).toEqual({ journeyId: J1, body: 'agent' });
  });
});

describe('UI review: auto-select skips holdout carts', () => {
  it('opens the first cart we contact, not a holdout one', async () => {
    const H = '00000000-0000-0000-0000-0000000000b1';
    const holdout = { ...journeys.journeys[0]!, id: H, isHoldout: true, status: 'holdout' };
    let opened = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/journeys/stream')) return sseResponse([]);
      if (url.endsWith('/journeys?limit=20'))
        return json(200, { journeys: [holdout, journeys.journeys[0]] });
      if (url.endsWith(`/journeys/${J1}`) || url.endsWith(`/journeys/${H}`)) {
        opened = url.split('/').pop()!;
        return json(200, detail);
      }
      return json(404, {});
    });
    render(<JourneysPanel />);
    await screen.findByText('Text sent');
    expect(opened).toBe(J1);
  });
});

describe('UI review round 2: shopper-local times', () => {
  it('the Next column shows contact times in the shopper zone, held to 9:00 AM their time at night', async () => {
    const night = {
      ...journeys.journeys[0]!,
      nextStep: 'voice',
      nextStepAt: '2026-12-02T06:02:00Z', // 1:02 AM in New York
      shopper: { ...journeys.journeys[0]!.shopper, timeZone: 'America/New_York' },
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/journeys/stream')) return sseResponse([]);
      if (url.endsWith('/journeys?limit=20')) return json(200, { journeys: [night] });
      if (url.endsWith(`/journeys/${J1}`)) return json(200, { ...detail, journey: night });
      return json(404, {});
    });
    render(<JourneysPanel />);
    expect(await screen.findByText('Call · Dec 2, 9:00 AM their time')).toBeTruthy();
    expect(await screen.findByText('Dec 1, 5:30 AM their time')).toBeTruthy(); // text sent 10:30Z
  });
});

describe('UI review round 3: timeline story', () => {
  it('a skipped step says which step and why', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/journeys/stream')) return sseResponse([]);
      if (url.endsWith('/journeys?limit=20')) return json(200, journeys);
      if (url.endsWith(`/journeys/${J1}`))
        return json(200, {
          ...detail,
          events: [
            {
              id: 9,
              journeyId: J1,
              type: 'step_skipped',
              detail: { step: 'sms1', reason: 'no_sms_consent' },
              createdAt: '2026-12-01T10:30:00Z',
            },
          ],
        });
      return json(404, {});
    });
    render(<JourneysPanel />);
    expect(await screen.findByText('Skipped first text: no SMS consent')).toBeTruthy();
  });

  it('auto-selects a cart whose timeline has a text, a click and a call', async () => {
    const J2 = '00000000-0000-0000-0000-0000000000a2';
    const plain = { ...journeys.journeys[0]! };
    const full = { ...plain, id: J2, contacts: { texts: 2, clicks: 1, calls: 1 } };
    let opened = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/journeys/stream')) return sseResponse([]);
      if (url.endsWith('/journeys?limit=20')) return json(200, { journeys: [plain, full] });
      if (url.endsWith(`/journeys/${J1}`) || url.endsWith(`/journeys/${J2}`)) {
        opened = url.split('/').pop()!;
        return json(200, detail);
      }
      return json(404, {});
    });
    render(<JourneysPanel />);
    await screen.findByText('Text sent');
    expect(opened).toBe(J2);
  });
});

describe('UI review round 3: pinned example', () => {
  it('when no recent cart has the whole story, a recovered one is pinned on top and opened', async () => {
    const J3 = '00000000-0000-0000-0000-0000000000a3';
    const done = {
      ...journeys.journeys[0]!,
      id: J3,
      status: 'recovered',
      checkout: { ...journeys.journeys[0]!.checkout, externalId: 'chk_done' },
      contacts: { texts: 2, clicks: 1, calls: 1 },
    };
    let opened = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/journeys/stream')) return sseResponse([]);
      if (url.endsWith('/journeys?limit=20')) return json(200, journeys);
      if (url.endsWith('/journeys?status=recovered&limit=50'))
        return json(200, { journeys: [done] });
      if (url.endsWith(`/journeys/${J3}`) || url.endsWith(`/journeys/${J1}`)) {
        opened = url.split('/').pop()!;
        return json(200, detail);
      }
      return json(404, {});
    });
    render(<JourneysPanel />);
    await screen.findByText('Text sent');
    expect(opened).toBe(J3);
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows[0]!.textContent).toContain('chk_done');
    expect(rows[1]!.textContent).toContain('chk_1');
  });
});
