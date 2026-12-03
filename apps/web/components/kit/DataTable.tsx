'use client';

import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type RowSelectionState,
} from '@tanstack/react-table';
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useIsPhone } from '../../lib/use-media';

export type ColMeta = {
  align?: 'right';
  /** server sort key; the header becomes a sort button */
  sortKey?: string;
  /** hide below this breakpoint (keeps phones readable; the table still scrolls) */
  hideBelow?: 'sm' | 'md' | 'lg';
  className?: string;
};
export type Column<T> = ColumnDef<T, unknown> & { meta?: ColMeta };

const HIDE = { sm: 'hidden sm:table-cell', md: 'hidden md:table-cell', lg: 'hidden lg:table-cell' };

export type PageInfo = {
  total: number;
  limit: number;
  page: number; // 1-based, tracked in the URL alongside the cursor
  hasNext: boolean;
  hasPrev: boolean;
  onNext: () => void;
  onPrev: () => void;
  onLimit: (n: number) => void;
};

/**
 * Server-driven table: sorting and paging are requests, not client re-orders.
 * Rows are buttons-in-disguise: click or Enter opens the row.
 */
export function DataTable<T>({
  label,
  columns,
  rows,
  getId,
  sort,
  onSort,
  onRowClick,
  activeId,
  selectable = false,
  page,
  loading = false,
  minWidth = 760,
  mobileCard,
}: {
  label: string;
  columns: Column<T>[];
  rows: T[];
  getId: (r: T) => string;
  sort?: { key: string; dir: 'asc' | 'desc' };
  onSort?: (key: string, dir: 'asc' | 'desc') => void;
  onRowClick?: (r: T) => void;
  activeId?: string | null;
  selectable?: boolean;
  page?: PageInfo;
  loading?: boolean;
  minWidth?: number;
  /** Below 640 px, render each row as a card instead of a table that would be cut off. */
  mobileCard?: (r: T) => ReactNode;
}) {
  const phone = useIsPhone();
  const [selection, setSelection] = useState<RowSelectionState>({});
  const cols: Column<T>[] = selectable
    ? [
        {
          id: '_select',
          header: ({ table }) => (
            <input
              type="checkbox"
              aria-label="Select all rows on this page"
              className="h-4 w-4 accent-[var(--accent)]"
              checked={table.getIsAllRowsSelected()}
              ref={(el) => {
                if (el) el.indeterminate = table.getIsSomeRowsSelected();
              }}
              onChange={table.getToggleAllRowsSelectedHandler()}
            />
          ),
          cell: ({ row }) => (
            <input
              type="checkbox"
              aria-label="Select row"
              className="h-4 w-4 accent-[var(--accent)]"
              checked={row.getIsSelected()}
              onClick={(e) => e.stopPropagation()}
              onChange={row.getToggleSelectedHandler()}
            />
          ),
          meta: { className: 'w-10' },
        },
        ...columns,
      ]
    : columns;

  const table = useReactTable({
    data: rows,
    columns: cols,
    getRowId: getId,
    state: { rowSelection: selection },
    onRowSelectionChange: setSelection,
    enableRowSelection: selectable,
    getCoreRowModel: getCoreRowModel(),
    manualSorting: true,
    manualPagination: true,
  });
  const selected = Object.keys(selection).length;

  return (
    <div className="card overflow-hidden" aria-busy={loading}>
      {selected > 0 && (
        <div className="flex items-center gap-3 border-b border-border bg-subtle px-4 py-2 text-base">
          <span className="font-medium">{selected} selected</span>
          <button className="btn-ghost h-7 px-2" onClick={() => setSelection({})}>
            Clear
          </button>
        </div>
      )}
      {mobileCard && phone ? (
        <ul aria-label={label} className={`divide-y divide-border ${loading ? 'opacity-60' : ''}`}>
          {rows.map((r) => {
            const id = getId(r);
            return (
              <li
                key={id}
                tabIndex={onRowClick ? 0 : undefined}
                aria-current={onRowClick && activeId === id ? true : undefined}
                onClick={onRowClick ? () => onRowClick(r) : undefined}
                onKeyDown={
                  onRowClick
                    ? (e) => e.key === 'Enter' && e.target === e.currentTarget && onRowClick(r)
                    : undefined
                }
                className={`px-4 py-3 ${onRowClick ? 'cursor-pointer hover:bg-subtle' : ''} ${activeId === id ? 'bg-accent-soft/40' : ''}`}
              >
                {mobileCard(r)}
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="relative overflow-x-auto" tabIndex={0} role="region" aria-label={label}>
          <table className="data-table" style={{ minWidth }} aria-label={label}>
            <thead className="bg-subtle">
              {table.getHeaderGroups().map((hg) => (
                <tr key={hg.id}>
                  {hg.headers.map((h) => {
                    const m = (h.column.columnDef as Column<T>).meta ?? {};
                    const sorted = sort && m.sortKey === sort.key ? sort.dir : null;
                    const content = h.isPlaceholder
                      ? null
                      : flexRender(h.column.columnDef.header, h.getContext());
                    return (
                      <th
                        key={h.id}
                        scope="col"
                        aria-sort={
                          sorted ? (sorted === 'asc' ? 'ascending' : 'descending') : undefined
                        }
                        className={`${m.align === 'right' ? 'text-right' : ''} ${m.hideBelow ? HIDE[m.hideBelow] : ''} ${m.className ?? ''}`}
                      >
                        {m.sortKey && onSort ? (
                          <button
                            className={`inline-flex items-center gap-1 hover:text-fg ${sorted ? 'text-fg' : ''}`}
                            onClick={() => onSort(m.sortKey!, sorted === 'desc' ? 'asc' : 'desc')}
                          >
                            {content}
                            {sorted === 'asc' ? (
                              <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                            ) : sorted === 'desc' ? (
                              <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                            ) : null}
                          </button>
                        ) : (
                          content
                        )}
                      </th>
                    );
                  })}
                </tr>
              ))}
            </thead>
            <tbody className={loading ? 'opacity-60' : ''}>
              {table.getRowModel().rows.map((row) => {
                const active = activeId === row.id;
                return (
                  <tr
                    key={row.id}
                    tabIndex={onRowClick ? 0 : undefined}
                    aria-selected={onRowClick ? active : undefined}
                    onClick={onRowClick ? () => onRowClick(row.original) : undefined}
                    onKeyDown={
                      onRowClick
                        ? (e) => {
                            if (e.key === 'Enter') onRowClick(row.original);
                          }
                        : undefined
                    }
                    className={`${onRowClick ? 'cursor-pointer hover:bg-subtle' : ''} ${active ? 'bg-accent-soft/40' : ''}`}
                  >
                    {row.getVisibleCells().map((cell) => {
                      const m = (cell.column.columnDef as Column<T>).meta ?? {};
                      return (
                        <td
                          key={cell.id}
                          className={`${m.align === 'right' ? 'num text-right' : ''} ${m.hideBelow ? HIDE[m.hideBelow] : ''} ${m.className ?? ''}`}
                        >
                          {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {page && <Pager page={page} />}
    </div>
  );
}

export function Pager({ page }: { page: PageInfo }) {
  const from = page.total === 0 ? 0 : (page.page - 1) * page.limit + 1;
  const to = Math.min(page.total, (page.page - 1) * page.limit + page.limit);
  return (
    <nav
      aria-label="Pagination"
      className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-3 text-base text-fg-2"
    >
      <span className="num">
        {from.toLocaleString('en-US')}–{to.toLocaleString('en-US')} of{' '}
        {page.total.toLocaleString('en-US')}
      </span>
      <label className="flex items-center gap-2">
        Rows
        <select
          className="field h-8 px-2"
          value={page.limit}
          onChange={(e) => page.onLimit(Number(e.target.value))}
        >
          {[10, 25, 50].map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </label>
      <span className="ml-auto flex items-center gap-2">
        <span className="num text-fg-3">
          Page {page.page.toLocaleString('en-US')} of{' '}
          {Math.max(1, Math.ceil(page.total / page.limit)).toLocaleString('en-US')}
        </span>
        <button
          className="btn-secondary h-8 w-8 px-0"
          disabled={!page.hasPrev}
          onClick={page.onPrev}
          aria-label="Previous page"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden="true" />
        </button>
        <button
          className="btn-secondary h-8 w-8 px-0"
          disabled={!page.hasNext}
          onClick={page.onNext}
          aria-label="Next page"
        >
          <ChevronRight className="h-4 w-4" aria-hidden="true" />
        </button>
      </span>
    </nav>
  );
}

/** Paging state shared by every list page: cursor + page number + size in the URL. */
export function usePaging(
  url: {
    get: (k: string) => string | undefined;
    set: (p: Record<string, string | number | null>, o?: { keepCursor?: boolean }) => void;
  },
  res: { nextCursor: string | null; prevCursor: string | null; total: number } | null,
): { limit: number; cursor: string | undefined; info: PageInfo | undefined } {
  const limit = [10, 25, 50].includes(Number(url.get('limit'))) ? Number(url.get('limit')) : 10;
  const p = Math.max(1, Number(url.get('p') ?? 1) || 1);
  return {
    limit,
    cursor: url.get('cursor'),
    info: res
      ? {
          total: res.total,
          limit,
          page: p,
          hasNext: !!res.nextCursor,
          hasPrev: !!res.prevCursor,
          onNext: () => url.set({ cursor: res.nextCursor, p: p + 1 }),
          onPrev: () =>
            url.set({ cursor: p - 1 <= 1 ? null : res.prevCursor, p: p - 1 <= 1 ? null : p - 1 }),
          onLimit: (n) => url.set({ limit: n === 10 ? null : n }),
        }
      : undefined,
  };
}

export const Cell = {
  Primary: ({ title, sub }: { title: ReactNode; sub?: ReactNode }) => (
    <span className="block min-w-0">
      <span className="block truncate font-medium text-fg">{title}</span>
      {sub && <span className="block truncate text-sm text-fg-2">{sub}</span>}
    </span>
  ),
};

/** The phone layout of a row: who/what on the left, the amount on the right, status + details below. */
export function RowCard({
  lead,
  title,
  sub,
  value,
  badge,
  meta,
  action,
}: {
  lead?: ReactNode;
  title: ReactNode;
  sub?: ReactNode;
  value?: ReactNode;
  badge?: ReactNode;
  meta?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex items-start gap-3">
      {lead}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate font-medium text-fg">{title}</span>
          {value !== undefined && (
            <span className="num ml-auto shrink-0 font-semibold text-fg">{value}</span>
          )}
        </div>
        {sub && <p className="truncate text-base text-fg-2">{sub}</p>}
        {(badge || meta) && (
          <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-base text-fg-2">
            {badge}
            {meta && <span className="min-w-0">{meta}</span>}
          </p>
        )}
        {action && <div className="mt-2">{action}</div>}
      </div>
    </div>
  );
}
