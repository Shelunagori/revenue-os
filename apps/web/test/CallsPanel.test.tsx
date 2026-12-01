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
    fireEvent.click(await screen.findByText('+49*******678'));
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
    fireEvent.click(await screen.findByText('+49*******678'));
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
