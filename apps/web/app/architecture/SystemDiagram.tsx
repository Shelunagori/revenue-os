'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronLeft, ChevronRight, Pause, Play } from 'lucide-react';
import { Badge, Tabs } from '../../components/kit/primitives';
import { useIsPhone } from '../../lib/use-media';
import { EDGES, KIND, NODES, SCENARIOS, type ArchNode, type NodeId } from './content';

const STEP_MS = 2800;

function useReducedMotion(): boolean {
  const q = '(prefers-reduced-motion: reduce)';
  return useSyncExternalStore(
    (cb) => {
      if (typeof window === 'undefined' || !window.matchMedia) return () => {};
      const m = window.matchMedia(q);
      m.addEventListener('change', cb);
      return () => m.removeEventListener('change', cb);
    },
    () => typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia(q).matches,
    () => false,
  );
}

// Desktop geometry (SVG user units). Column 0 sits outside the tenant boundary.
const W = 176;
const H = 84;
const x = (n: ArchNode) => (n.col === 0 ? 8 : 204 + (n.col - 1) * 198);
const y = (n: ArchNode) => 36 + n.row * 124;
const byId = Object.fromEntries(NODES.map((n) => [n.id, n])) as Record<NodeId, ArchNode>;

/** Straight connector between two boxes, leaving and entering on the facing sides. */
function connector(a: ArchNode, b: ArchNode): string {
  if (a.row === b.row) {
    const [l, r] = a.col < b.col ? [a, b] : [b, a];
    const yy = y(a) + H / 2;
    return a.col < b.col
      ? `M${x(l) + W},${yy} L${x(r)},${yy}`
      : `M${x(r)},${yy} L${x(l) + W},${yy}`;
  }
  if (a.col === b.col) {
    const xx = x(a) + W / 2;
    return a.row < b.row
      ? `M${xx},${y(a) + H} L${xx},${y(b)}`
      : `M${xx},${y(a)} L${xx},${y(b) + H}`;
  }
  // diagonal links are drawn as a gentle curve between centers
  const ax = x(a) + W / 2;
  const ay = y(a) + H / 2;
  const bx = x(b) + W / 2;
  const by = y(b) + H / 2;
  return `M${ax},${ay} Q${(ax + bx) / 2},${Math.min(ay, by) - 30} ${bx},${by}`;
}

function KindChip({ node }: { node: ArchNode }) {
  if (!node.kind) return null;
  const k = KIND[node.kind];
  return (
    <Badge tone={k.tone} className="text-xs">
      {k.label}
    </Badge>
  );
}

export function SystemDiagram() {
  const reduced = useReducedMotion();
  const phone = useIsPhone();
  const [scenarioId, setScenarioId] = useState(SCENARIOS[0]!.id);
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(false);
  const touch = useRef<number | null>(null);

  const scenario = SCENARIOS.find((s) => s.id === scenarioId)!;
  const total = scenario.steps.length;
  const current = scenario.steps[step]!;
  const active = new Set<NodeId>(current.nodes);
  const go = (n: number) => setStep(Math.max(0, Math.min(total - 1, n)));

  useEffect(() => {
    if (!playing) return;
    if (step >= total - 1) {
      setPlaying(false);
      return;
    }
    const t = setTimeout(() => setStep((s) => s + 1), STEP_MS);
    return () => clearTimeout(t);
  }, [playing, step, total]);

  const pick = (id: string) => {
    setScenarioId(id);
    setStep(0);
    setPlaying(false);
  };
  const togglePlay = () => {
    if (!playing && step >= total - 1) setStep(0);
    setPlaying((p) => !p);
  };

  // an edge is "live" when both ends are lit in this step
  const liveEdge = (a: NodeId, b: NodeId) => active.has(a) && active.has(b);
  const animate = !reduced;

  return (
    <div data-motion={reduced ? 'reduced' : 'full'} data-testid="system-diagram">
      <Tabs
        label="Scenario"
        value={scenarioId}
        tabs={SCENARIOS.map((s) => ({ value: s.id, label: s.label }))}
        onChange={pick}
      />

      <ul className="mt-4 flex flex-wrap gap-2" aria-label="Legend">
        {Object.values(KIND).map((k) => (
          <li key={k.label}>
            <Badge tone={k.tone}>{k.label}</Badge>
          </li>
        ))}
      </ul>

      {phone ? (
        <ol className="mt-5 space-y-2" aria-label="System components">
          {NODES.map((n, i) => {
            const on = active.has(n.id);
            return (
              <li
                key={n.id}
                aria-current={on ? 'step' : undefined}
                className={`rounded-card border p-3 ${
                  on ? 'border-accent bg-accent-soft' : 'border-border bg-surface'
                } ${i === 1 ? 'mt-4' : ''}`}
              >
                {i === 1 && (
                  <p className="-mt-1 mb-2 text-xs text-fg-2">
                    Below: inside Postgres row-level security, the tenant boundary
                  </p>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-medium text-fg">{n.title}</p>
                  <KindChip node={n} />
                </div>
                <p className="mt-0.5 text-sm text-fg-2">{n.detail}</p>
              </li>
            );
          })}
        </ol>
      ) : (
        <svg
          viewBox="0 0 1000 420"
          className="mt-5 w-full"
          role="img"
          aria-label={`System diagram. ${current.text}`}
        >
          <defs>
            <marker
              id="arch-arrow"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M0,0 L10,5 L0,10 z" fill="var(--text-3)" />
            </marker>
            <marker
              id="arch-arrow-on"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M0,0 L10,5 L0,10 z" fill="var(--accent)" />
            </marker>
          </defs>

          {/* tenant boundary */}
          <rect
            x="192"
            y="16"
            width="800"
            height="396"
            rx="14"
            fill="none"
            stroke="var(--text-3)"
            strokeDasharray="6 6"
          />
          <text x="208" y="402" fontSize="13" fill="var(--text-2)">
            Postgres with row-level security: the tenant boundary
          </text>

          {EDGES.map(([a, b]) => {
            const on = liveEdge(a, b);
            return (
              <path
                key={`${a}-${b}`}
                d={connector(byId[a], byId[b])}
                stroke={on ? 'var(--accent)' : 'var(--text-3)'}
                strokeWidth={on ? 2.5 : 1.25}
                fill="none"
                markerEnd={`url(#${on ? 'arch-arrow-on' : 'arch-arrow'})`}
                className={on && animate ? 'arch-flow' : undefined}
              />
            );
          })}
          {current.link && (
            <path
              d={connector(byId[current.link[0]], byId[current.link[1]])}
              stroke="var(--accent)"
              strokeWidth={2.5}
              strokeDasharray="6 5"
              fill="none"
              markerEnd="url(#arch-arrow-on)"
              className={animate ? 'arch-flow' : undefined}
            />
          )}

          {NODES.map((n) => {
            const on = active.has(n.id);
            return (
              <foreignObject key={n.id} x={x(n)} y={y(n)} width={W} height={H}>
                <div
                  data-node={n.id}
                  data-active={on || undefined}
                  className={`flex h-full flex-col justify-between rounded-card border px-2.5 py-2 ${
                    on
                      ? 'border-accent bg-accent-soft ring-2 ring-accent'
                      : 'border-border bg-surface'
                  } ${on && animate ? 'arch-pulse' : ''}`}
                >
                  <div>
                    <p className="text-sm font-semibold leading-tight text-fg">{n.title}</p>
                    <p className="mt-0.5 text-xs leading-tight text-fg-2">{n.detail}</p>
                  </div>
                  {n.kind && (
                    <span className="self-start">
                      <KindChip node={n} />
                    </span>
                  )}
                </div>
              </foreignObject>
            );
          })}
        </svg>
      )}

      <div
        className="mt-5 rounded-card border border-border bg-subtle p-4"
        onTouchStart={(e) => (touch.current = e.touches[0]?.clientX ?? null)}
        onTouchEnd={(e) => {
          const start = touch.current;
          const end = e.changedTouches[0]?.clientX;
          touch.current = null;
          if (start == null || end == null || Math.abs(end - start) < 40) return;
          setPlaying(false);
          go(step + (end < start ? 1 : -1));
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight') go(step + 1);
          if (e.key === 'ArrowLeft') go(step - 1);
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setPlaying(false);
              go(step - 1);
            }}
            disabled={step === 0}
            aria-label="Previous step"
          >
            <ChevronLeft size={16} aria-hidden />
          </button>
          <button type="button" className="btn-secondary" onClick={togglePlay}>
            {playing ? <Pause size={16} aria-hidden /> : <Play size={16} aria-hidden />}
            {playing ? 'Pause' : 'Play'}
          </button>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setPlaying(false);
              go(step + 1);
            }}
            disabled={step === total - 1}
            aria-label="Next step"
          >
            <ChevronRight size={16} aria-hidden />
          </button>
          <p className="num ml-auto text-sm text-fg-2" data-testid="step-count">
            Step {step + 1} of {total}
          </p>
        </div>
        <p className="mt-3 text-md text-fg" aria-live="polite" data-testid="step-text">
          {current.text}
        </p>
        {phone && <p className="mt-2 text-xs text-fg-3">Swipe here to move between steps.</p>}
      </div>

      <ol className="mt-4 space-y-1" aria-label={`All steps: ${scenario.label}`}>
        {scenario.steps.map((s, i) => (
          <li key={i}>
            <button
              type="button"
              onClick={() => {
                setPlaying(false);
                setStep(i);
              }}
              aria-current={i === step ? 'step' : undefined}
              className={`w-full rounded-control px-3 py-1.5 text-left text-sm ${
                i === step ? 'bg-accent-soft font-medium text-fg' : 'text-fg-2 hover:bg-muted'
              }`}
            >
              <span className="num mr-2">{i + 1}.</span>
              {s.text}
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}
