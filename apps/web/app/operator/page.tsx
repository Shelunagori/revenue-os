'use client';

import { AppShell } from '../../components/AppShell';
import { OperatorView } from '../../components/OperatorView';

export default function OperatorPage() {
  return (
    <AppShell operator>
      <h1 className="font-display text-4xl font-semibold text-pine">All merchants</h1>
      <p className="mb-8 mt-2 max-w-prose text-sage">
        Each view of merchant data needs a reason and is written to the audit log. Merchant pages
        show totals only, never shopper details.
      </p>
      <OperatorView />
    </AppShell>
  );
}
