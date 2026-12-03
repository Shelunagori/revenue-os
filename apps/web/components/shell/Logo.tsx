/**
 * Revenue OS mark (docs/design/mockups): a rounded square with a "come back" arrow, an arc
 * sweeping up into an arrowhead (a shopper returning to the cart). Colours come from the
 * --logo-* tokens: mint on navy in light, dark on mint in dark.
 */
export function LogoMark({ className = 'h-8 w-8' }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="var(--logo-bg)" />
      <g
        fill="none"
        stroke="var(--logo-fg)"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M9.5 19.5a7 7 0 0 0 12.5-4.3V9" />
        <path d="M18.6 12.2 22 8.8l3.4 3.4" />
      </g>
    </svg>
  );
}

export function Logo() {
  return (
    <span className="flex items-center gap-2.5">
      <LogoMark className="h-8 w-8 shrink-0" />
      <span className="text-md font-semibold text-fg">Revenue OS</span>
    </span>
  );
}
