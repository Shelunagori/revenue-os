/** Tiny inline charts. Decorative next to their numbers, so hidden from screen readers. */

export function Sparkline({
  values,
  className = 'h-10 w-full',
}: {
  values: number[];
  className?: string;
}) {
  if (values.length < 2) return <svg className={className} aria-hidden="true" />;
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  const w = 100;
  const h = 32;
  const pts = values
    .map(
      (v, i) =>
        `${(i / (values.length - 1)) * w},${h - 2 - ((v - min) / (max - min || 1)) * (h - 4)}`,
    )
    .join(' ');
  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      className={className}
      aria-hidden="true"
    >
      <polyline
        points={pts}
        fill="none"
        stroke="var(--accent)"
        strokeWidth="1.75"
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * Lift with its confidence interval on a -50…+50 point scale: band = CI, tick = estimate.
 */
export function CiBar({ estimate, ci }: { estimate: number; ci: [number, number] | null }) {
  const pos = (x: number) => `${Math.min(100, Math.max(0, 50 + x * 100))}%`;
  return (
    <div className="relative mt-3 h-2 rounded-full bg-muted" aria-hidden="true">
      {ci && (
        <div
          className="absolute inset-y-0 rounded-full bg-accent-soft"
          style={{
            left: pos(ci[0]),
            right: `calc(100% - ${pos(ci[1])})`,
            background: 'color-mix(in srgb, var(--accent) 35%, transparent)',
          }}
        />
      )}
      <div className="absolute -top-1 h-4 w-0.5 bg-accent-text" style={{ left: pos(estimate) }} />
    </div>
  );
}

export function Meter({ value, tone = 'ink' }: { value: number; tone?: 'ink' | 'accent' }) {
  return (
    <div className="mt-3 h-2 rounded-full bg-muted" aria-hidden="true">
      <div
        className="h-full rounded-full"
        style={{
          width: `${Math.min(100, Math.max(0, value * 100))}%`,
          background: tone === 'accent' ? 'var(--accent)' : 'var(--text)',
        }}
      />
    </div>
  );
}

/** Three-step journey progress: text → call → code. Holdout = all empty (measured only). */
export function JourneyDots({ done, label }: { done: number; label: string }) {
  return (
    <span className="inline-flex items-center gap-1" role="img" aria-label={label}>
      {[0, 1, 2].map((i) => (
        <span key={i} className={`h-1.5 w-8 rounded-full ${i < done ? 'bg-fg' : 'bg-muted'}`} />
      ))}
    </span>
  );
}
