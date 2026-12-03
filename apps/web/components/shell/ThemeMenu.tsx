'use client';

import { useEffect, useState } from 'react';
import { applyTheme, readTheme, type ThemeChoice } from '../../lib/theme';

export const THEMES: { value: ThemeChoice; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

/** Theme choice, remembered; "System" follows the OS live. */
export function useTheme() {
  const [choice, setChoice] = useState<ThemeChoice>('system');
  useEffect(() => setChoice(readTheme()), []);
  useEffect(() => {
    if (choice !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const on = () => applyTheme('system');
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [choice]);
  return {
    choice,
    set: (c: ThemeChoice) => {
      applyTheme(c);
      setChoice(c);
    },
  };
}
