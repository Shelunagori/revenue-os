/** Measures how fast the worker drains pending webhook events for a tenant (events/s). */
import { sql } from 'kysely';
import { createDb, withContext } from '../db/client.js';

const tenantId = process.argv[2]!;
const db = createDb(process.env.DATABASE_URL!, 2);
const pending = async () =>
  withContext(
    db,
    { tenantId, userId: null },
    async (tx) =>
      (
        await sql<{
          n: number;
        }>`SELECT count(*)::int AS n FROM webhook_events WHERE status = 'pending'`.execute(tx)
      ).rows[0]!.n,
  );
const start = Date.now();
const first = await pending();
let left = first;
while (left > 0 && Date.now() - start < 600_000) {
  await new Promise((r) => setTimeout(r, 1000));
  left = await pending();
}
const secs = (Date.now() - start) / 1000;
console.log(
  JSON.stringify({
    pendingAtStart: first,
    left,
    seconds: secs,
    eventsPerSecond: Math.round(first / Math.max(secs, 1)),
  }),
);
await db.destroy();
