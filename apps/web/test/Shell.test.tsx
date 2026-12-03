import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '../components/shell/CommandPalette';
import { Sidebar } from '../components/shell/Sidebar';
import { mockApi, nav, page, renderInShell, resetNav } from './harness';

vi.mock('next/navigation', async () => (await import('./harness')).navMock);
vi.mock('../lib/auth', () => ({ useAuth: () => ({ logout: vi.fn(), refresh: vi.fn() }) }));
Element.prototype.scrollIntoView = vi.fn();
window.matchMedia = ((q: string) => ({
  matches: false,
  media: q,
  addEventListener: () => {},
  removeEventListener: () => {},
})) as unknown as typeof window.matchMedia;
beforeEach(() => {
  vi.restoreAllMocks();
  resetNav('/app/recovery');
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

describe('App shell', () => {
  it('sidebar marks the current page and shows live counts in words for screen readers', () => {
    renderInShell(<Sidebar />);
    const nav_ = screen.getByRole('navigation', { name: 'Main' });
    expect(nav_.querySelector('[aria-current="page"]')?.textContent).toContain('Recovery');
    expect(screen.getByLabelText('68 in progress')).toBeTruthy();
    expect(screen.getByLabelText('6 waiting')).toBeTruthy();
  });
  it('theme menu switches to dark and remembers it', async () => {
    renderInShell(<Sidebar />);
    const trigger = screen.getByRole('button', { name: 'Account' });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /Dark/ }));
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('dark'));
    expect(localStorage.getItem('ros-theme')).toBe('dark');
  });
  it('⌘K palette jumps to a page', async () => {
    mockApi([
      ['/journeys', page([])],
      ['/billing/credits', page([])],
    ]);
    const close = vi.fn();
    renderInShell(<CommandPalette open onOpenChange={close} />);
    fireEvent.click(await screen.findByRole('option', { name: /Wallet & billing/ }));
    expect(nav.pushed).toContain('/app/wallet');
    expect(close).toHaveBeenCalledWith(false);
  });
});
