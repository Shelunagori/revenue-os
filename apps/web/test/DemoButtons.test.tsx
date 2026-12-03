import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DemoButtons } from '../components/DemoButtons';
import { getAccessToken } from '../lib/api';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
beforeEach(() => vi.restoreAllMocks());

describe('landing: one-click demo', () => {
  it.each([
    ['Try as merchant', 'merchant', '/app'],
    ['Try as operator', 'operator', '/operator'],
  ])('%s logs in without a password and opens %s', async (label, as, path) => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      json(200, {
        accessToken: `tok-${as}`,
        user: { role: as === 'merchant' ? 'owner' : 'platform_admin' },
      }),
    );
    const go = vi.fn();
    render(<DemoButtons onDone={go} />);
    fireEvent.click(screen.getByRole('button', { name: label }));
    await waitFor(() => expect(go).toHaveBeenCalledWith(path));
    expect(JSON.parse(String(f.mock.calls[0]![1]!.body))).toEqual({ as });
    expect(getAccessToken()).toBe(`tok-${as}`);
  });

  it('explains what to do when the demo is not seeded', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      json(404, { error: { code: 'NOT_FOUND', message: 'Demo data is not seeded' } }),
    );
    render(<DemoButtons onDone={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try as merchant' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});
