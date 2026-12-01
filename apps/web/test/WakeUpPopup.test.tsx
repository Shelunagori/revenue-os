import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WakeUpPopup } from '../components/WakeUpPopup';

function deferred() {
  let resolve!: (ok: boolean) => void;
  const promise = new Promise<boolean>((r) => (resolve = r));
  return { promise, resolve };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const TEXT = /server is waking up/i;

describe('WakeUpPopup', () => {
  it('never shows when /health answers within 2s', async () => {
    const check = vi.fn().mockResolvedValue(true);
    render(<WakeUpPopup check={check} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.queryByText(TEXT)).toBeNull();
  });

  it('shows after 2s when /health is still pending', async () => {
    const d = deferred();
    render(<WakeUpPopup check={() => d.promise} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1999);
    });
    expect(screen.queryByText(TEXT)).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2);
    });
    expect(screen.getByText(TEXT)).toBeTruthy();
    expect(screen.getByRole('status')).toBeTruthy();
  });

  it('auto-closes once the server is up', async () => {
    const d = deferred();
    render(<WakeUpPopup check={() => d.promise} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(screen.getByText(TEXT)).toBeTruthy();
    await act(async () => {
      d.resolve(true);
    });
    expect(screen.queryByText(TEXT)).toBeNull();
  });

  it('keeps polling while /health fails, then closes', async () => {
    const check = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    render(<WakeUpPopup check={check} pollMs={1000} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    // a failed check counts as "not up": show immediately rather than wait for 2s
    expect(screen.getByText(TEXT)).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(check).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(TEXT)).toBeNull();
  });

  it('re-opens when the api client reports the server unavailable', async () => {
    let up = true;
    const check = vi.fn(() => Promise.resolve(up));
    render(<WakeUpPopup check={check} pollMs={1000} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByText(TEXT)).toBeNull();
    up = false;
    await act(async () => {
      window.dispatchEvent(new Event('api:unavailable'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText(TEXT)).toBeTruthy();
    up = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(screen.queryByText(TEXT)).toBeNull();
  });
});
