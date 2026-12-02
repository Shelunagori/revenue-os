import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CallsPanel } from '../components/CallsPanel';
import { HumanQueuePanel } from '../components/HumanQueuePanel';

const C1 = '00000000-0000-0000-0000-0000000000c1';
const T1 = '00000000-0000-0000-0000-0000000000d1';
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const call = (status: string) => ({
  id: C1,
  journeyId: C1,
  mode: 'ai',
  provider: 'simulated',
  status,
  outcome: null,
  turns: 0,
  phoneMasked: '+49*******678',
  createdAt: '2026-12-01T12:01:00Z',
  shopper: { firstName: 'Maria', itemCount: 2, items: ['Classic Bike', 'Helmet'] },
});

beforeEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('CallsPanel (simulated voice)', () => {
  it('answer as customer shows the disclosure; speaking appends the agent reply', async () => {
    let status = 'ringing';
    let turns: { seq: number; speaker: string; text: string; at: string }[] = [];
    const f = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/calls')) return json(200, { calls: [call(status)] });
      if (url.endsWith(`/calls/${C1}`)) return json(200, { call: call(status), turns });
      if (url.endsWith('/answer')) {
        status = 'in_progress';
        turns = [
          {
            seq: 1,
            speaker: 'agent',
            text: 'Hi, this is an automated assistant calling on behalf of Acme Store.',
            at: '',
          },
        ];
        return json(200, { say: turns[0]!.text, gather: true, hangup: false });
      }
      if (url.endsWith('/say')) {
        const body = JSON.parse(String(init!.body));
        turns = [
          ...turns,
          { seq: 2, speaker: 'customer', text: body.text, at: '' },
          { seq: 3, speaker: 'agent', text: "Great, I'll text you the link.", at: '' },
        ];
        return json(200, { say: "Great, I'll text you the link.", gather: false, hangup: true });
      }
      return json(404, {});
    });
    render(<CallsPanel />);
    fireEvent.click(await screen.findByText('Maria, 2 items'));
    fireEvent.click(await screen.findByRole('button', { name: /answer as customer/i }));
    expect(await screen.findByText(/automated assistant/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/customer says/i), {
      target: { value: 'yes send the link' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^say$/i }));
    expect(await screen.findByText(/text you the link/)).toBeTruthy();
    expect(
      f.mock.calls.some(
        ([u, i]) =>
          String(u).endsWith('/say') && JSON.parse(String(i!.body)).text === 'yes send the link',
      ),
    ).toBe(true);
  });

  it('send to voicemail posts answeredBy=machine', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/calls')) return json(200, { calls: [call('ringing')] });
      if (url.endsWith(`/calls/${C1}`)) return json(200, { call: call('ringing'), turns: [] });
      if (url.endsWith('/answer')) return json(200, { say: null, gather: false, hangup: true });
      return json(404, {});
    });
    render(<CallsPanel />);
    fireEvent.click(await screen.findByText('Maria, 2 items'));
    fireEvent.click(await screen.findByRole('button', { name: /voicemail/i }));
    await waitFor(() =>
      expect(
        f.mock.calls.some(
          ([u, i]) =>
            String(u).endsWith('/answer') && JSON.parse(String(i!.body)).answeredBy === 'machine',
        ),
      ).toBe(true),
    );
  });
});

describe('HumanQueuePanel', () => {
  const task = {
    id: T1,
    journeyId: C1,
    reason: 'cart_above_threshold',
    status: 'pending',
    notBefore: '2026-12-01T12:00:00Z',
    notAfter: '2026-12-01T20:00:00Z',
    phoneMasked: '+49*******678',
    claimedBy: null,
    attempts: 0,
    totalMinor: 25000,
    currency: 'EUR',
    shopper: { firstName: 'Maria', itemCount: 2, items: ['Classic Bike', 'Helmet'] },
  };

  function route(bridge: boolean) {
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/human-queue')) return json(200, { tasks: [task] });
      if (url.endsWith('/settings/features')) return json(200, { humanBridge: bridge });
      if (url.endsWith('/claim'))
        return json(200, {
          taskId: T1,
          phone: '+4915112345678',
          cart: { totalMinor: 25000, currency: 'EUR', recoveryUrl: null },
          consent: { sms: 'granted', voice: 'granted' },
        });
      if (url.endsWith('/outcome')) return json(200, { status: 'done' });
      if (url.endsWith('/bridge')) return json(202, { callId: C1 });
      return json(404, {});
    });
  }

  it('claim reveals the full phone; recording an outcome posts it', async () => {
    const f = route(false);
    render(<HumanQueuePanel />);
    fireEvent.click(await screen.findByRole('button', { name: /claim/i }));
    expect(await screen.findByText('+4915112345678')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /bridge/i })).toBeNull();
    fireEvent.change(screen.getByLabelText(/outcome/i), { target: { value: 'do_not_call' } });
    fireEvent.click(screen.getByRole('button', { name: /save outcome/i }));
    await waitFor(() =>
      expect(
        f.mock.calls.some(
          ([u, i]) =>
            String(u).endsWith('/outcome') && JSON.parse(String(i!.body)).outcome === 'do_not_call',
        ),
      ).toBe(true),
    );
  });

  it('bridge button appears only when the feature flag is on', async () => {
    const f = route(true);
    render(<HumanQueuePanel />);
    fireEvent.click(await screen.findByRole('button', { name: /claim/i }));
    await screen.findByText('+4915112345678');
    fireEvent.change(screen.getByLabelText(/your phone/i), { target: { value: '+4915199999999' } });
    fireEvent.click(screen.getByRole('button', { name: /bridge/i }));
    await waitFor(() =>
      expect(f.mock.calls.some(([u]) => String(u).endsWith('/bridge'))).toBe(true),
    );
  });
});

describe('plain-language labels', () => {
  it('calls and closer tasks show words, not internal codes', async () => {
    // Frozen clock (Date only, so testing-library timers still run).
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T15:00:00Z'));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/calls'))
        return json(200, { calls: [{ ...call('completed'), outcome: 'link_sent' }] });
      if (url.endsWith('/human-queue'))
        return json(200, {
          tasks: [
            {
              id: T1,
              journeyId: C1,
              reason: 'cart_above_threshold',
              status: 'pending',
              notBefore: '2026-12-01T14:00:00Z',
              notAfter: '2026-12-01T20:00:00Z',
              phoneMasked: '+49*******678',
              claimedBy: null,
              shopper: { firstName: 'Maria', itemCount: 2, items: ['Classic Bike'] },
              attempts: 0,
              totalMinor: 25000,
              currency: 'EUR',
            },
          ],
        });
      if (url.endsWith('/settings/features')) return json(200, { humanBridge: false });
      return json(404, {});
    });
    render(<CallsPanel />);
    expect(await screen.findByText('Talked, sent the cart link')).toBeTruthy();
    expect(screen.queryByText(/link_sent/)).toBeNull();
    cleanupAndRender();
    expect(await screen.findByText(/Big cart/)).toBeTruthy();
    expect(screen.getByText(/window closes in 5 h/i)).toBeTruthy();
    expect(screen.queryByText(/cart_above_threshold/)).toBeNull();
  });
});

function cleanupAndRender() {
  render(<HumanQueuePanel />);
}

describe('UI review: calls open on load, closers are cards', () => {
  it('the first call is opened automatically, so a transcript is visible without clicking', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/calls'))
        return json(200, { calls: [{ ...call('completed'), outcome: 'link_sent', turns: 1 }] });
      if (url.endsWith(`/calls/${C1}`))
        return json(200, {
          call: { ...call('completed'), outcome: 'link_sent' },
          turns: [
            { seq: 1, speaker: 'agent', text: 'Hi, this is an automated assistant.', at: '' },
          ],
        });
      return json(404, {});
    });
    render(<CallsPanel />);
    expect(await screen.findByText('Hi, this is an automated assistant.')).toBeTruthy();
  });

  it('a closer card shows the shopper, cart items, time left and a big Claim button', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T15:00:00Z'));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/human-queue'))
        return json(200, {
          tasks: [
            {
              id: T1,
              journeyId: C1,
              reason: 'customer_request',
              status: 'pending',
              notBefore: '2026-12-01T14:00:00Z',
              notAfter: '2026-12-01T20:00:00Z',
              phoneMasked: '+1*******123',
              claimedBy: null,
              attempts: 0,
              totalMinor: 31900,
              currency: 'USD',
              shopper: { firstName: 'Maria', itemCount: 3, items: ['2 × Classic Bike', 'Helmet'] },
            },
          ],
        });
      if (url.endsWith('/settings/features')) return json(200, { humanBridge: false });
      return json(404, {});
    });
    render(<HumanQueuePanel />);
    expect(await screen.findByText('Maria')).toBeTruthy();
    expect(screen.getByText('Asked for a person')).toBeTruthy();
    expect(screen.getByText(/\$319\.00 cart, 3 items/)).toBeTruthy();
    expect(screen.getByText('2 × Classic Bike, Helmet')).toBeTruthy();
    expect(screen.getByText(/closes in 5 h/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Claim call with Maria' })).toBeTruthy();
  });
});

describe('UI review round 2: calls and closers', () => {
  const C2 = '00000000-0000-0000-0000-0000000000c2';
  it('opens the first call where the shopper talked (a positive one before a stop request); a voicemail call shows one line, not an empty box', async () => {
    const vm = { ...call('voicemail'), outcome: 'voicemail_hangup', turns: 0 };
    const talkedCall = { ...call('completed'), id: C2, outcome: 'link_sent', turns: 4 };
    const stopCall = {
      ...call('completed'),
      id: '00000000-0000-0000-0000-0000000000c3',
      outcome: 'opted_out',
      turns: 3,
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/calls')) return json(200, { calls: [vm, stopCall, talkedCall] });
      if (url.endsWith(`/calls/${C2}`))
        return json(200, {
          call: talkedCall,
          turns: [{ seq: 1, speaker: 'customer', text: 'Yes, text me the link.', at: '' }],
        });
      if (url.endsWith(`/calls/${C1}`)) return json(200, { call: vm, turns: [] });
      return json(404, {});
    });
    render(<CallsPanel />);
    expect(await screen.findByText('Yes, text me the link.')).toBeTruthy();
    fireEvent.click(screen.getAllByText('Voicemail, we hung up')[0]!);
    expect(
      await screen.findByText('Voicemail answered, so we hung up without leaving a message.'),
    ).toBeTruthy();
  });

  it('closers: open call windows first; a closed window gets an outline button and "Opens 9:00 AM their time"', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T03:00:00Z')); // 10 PM in New York, 7 PM in LA
    const base = {
      journeyId: C1,
      reason: 'cart_above_threshold',
      status: 'pending',
      phoneMasked: '+1*******123',
      claimedBy: null,
      attempts: 0,
      totalMinor: 31900,
      currency: 'USD',
    };
    const closedNy = {
      ...base,
      id: T1,
      notBefore: '2026-12-01T14:00:00Z',
      notAfter: '2026-12-02T02:00:00Z',
      shopper: { firstName: 'Nora', itemCount: 1, items: ['Helmet'], timeZone: 'America/New_York' },
    };
    const openLa = {
      ...base,
      id: '00000000-0000-0000-0000-0000000000d2',
      notBefore: '2026-12-01T17:00:00Z',
      notAfter: '2026-12-02T05:00:00Z',
      shopper: {
        firstName: 'Liam',
        itemCount: 1,
        items: ['U-Lock'],
        timeZone: 'America/Los_Angeles',
      },
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/human-queue')) return json(200, { tasks: [closedNy, openLa] });
      if (url.endsWith('/settings/features')) return json(200, { humanBridge: false });
      return json(404, {});
    });
    render(<HumanQueuePanel />);
    const buttons = await screen.findAllByRole('button', { name: /^Claim call with/ });
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Claim call with Liam',
      'Claim call with Nora',
    ]);
    expect(buttons[0]!.className).toMatch(/btn-primary/);
    expect(buttons[1]!.className).toMatch(/btn-quiet/);
    expect(screen.getByText('Opens 9:00 AM their time')).toBeTruthy();
  });
});
