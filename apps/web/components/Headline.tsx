import type { ReactNode } from 'react';

/** The one big number each page leads with, in a plain sentence. */
export function Headline({
  label,
  value,
  note,
}: {
  label: string;
  value: ReactNode;
  note?: ReactNode;
}) {
  return (
    <div className="mb-10">
      <p className="page-title">{label}</p>
      <p className="headline-num mt-1">{value}</p>
      {note && <p className="mt-2 text-sage">{note}</p>}
    </div>
  );
}
