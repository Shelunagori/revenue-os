import type { Tx } from '../../db/client.js';
import { candidateZones } from '../compliance/quiet-hours.js';

/** What a merchant sees about a shopper in lists: first name and cart contents, never contact data. */
export type Shopper = {
  firstName: string | null;
  itemCount: number;
  items: string[];
  timeZone: string | null;
};

const EMPTY: Shopper = { firstName: null, itemCount: 0, items: [], timeZone: null };

export async function shoppersByJourney(
  tx: Tx,
  journeyIds: string[],
): Promise<(journeyId: string) => Shopper> {
  if (!journeyIds.length) return () => EMPTY;
  const rows = await tx
    .selectFrom('recovery_journeys as j')
    .innerJoin('checkouts as c', 'c.id', 'j.checkout_id')
    .leftJoin('customers as cu', 'cu.id', 'c.customer_id')
    .select([
      'j.id',
      'cu.first_name',
      'c.line_items',
      'c.phone_e164',
      'c.country_code',
      'c.province_code',
    ])
    .where('j.id', 'in', [...new Set(journeyIds)])
    .execute();
  const map = new Map<string, Shopper>();
  for (const r of rows) {
    const lines = Array.isArray(r.line_items)
      ? (r.line_items as { title?: unknown; quantity?: unknown }[])
      : [];
    const qty = (l: { quantity?: unknown }) =>
      Number.isInteger(l.quantity) && (l.quantity as number) > 0 ? (l.quantity as number) : 1;
    map.set(r.id, {
      firstName: r.first_name,
      // the same zone the quiet-hours gate checks first, so labels match what we enforce
      timeZone:
        candidateZones({
          phoneE164: r.phone_e164,
          countryCode: r.country_code,
          province: r.province_code,
        })[0] ?? null,
      itemCount: lines.reduce((s, l) => s + qty(l), 0),
      items: lines
        .slice(0, 5)
        .map((l) => `${qty(l) > 1 ? `${qty(l)} × ` : ''}${String(l.title ?? 'Item').slice(0, 80)}`),
    });
  }
  return (id) => map.get(id) ?? EMPTY;
}
