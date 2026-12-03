import { beforeEach, describe, expect, it, vi } from 'vitest';
import { THEME_KEY, applyTheme, resolveTheme, themeInitScript } from '../lib/theme';

const mq = (dark: boolean) =>
  vi
    .fn()
    .mockReturnValue({ matches: dark, addEventListener: vi.fn(), removeEventListener: vi.fn() });

describe('theme', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
  });

  it('system follows prefers-color-scheme', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });

  it('applyTheme sets data-theme and remembers the choice', () => {
    window.matchMedia = mq(false) as never;
    applyTheme('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(localStorage.getItem(THEME_KEY)).toBe('dark');
    applyTheme('system');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(localStorage.getItem(THEME_KEY)).toBe('system');
  });

  it('the inline head script sets the theme before paint (no flash)', () => {
    window.matchMedia = mq(true) as never;
    localStorage.setItem(THEME_KEY, 'system');
    new Function(themeInitScript)();
    expect(document.documentElement.dataset.theme).toBe('dark');
    localStorage.setItem(THEME_KEY, 'light');
    new Function(themeInitScript)();
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('the inline script survives garbage in storage', () => {
    window.matchMedia = mq(false) as never;
    localStorage.setItem(THEME_KEY, '"><script>');
    new Function(themeInitScript)();
    expect(document.documentElement.dataset.theme).toBe('light');
  });
});
