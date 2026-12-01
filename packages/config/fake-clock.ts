/**
 * Test-only clock shift (Phase 7 review): when FAKE_NOW is set, the JS clock of the
 * test process starts at that instant and keeps ticking, like a machine whose system
 * clock is set to it. Used to prove no test depends on the real time of day:
 *   FAKE_NOW=2026-12-02T03:00:00Z pnpm test
 * Postgres' own now() is not shifted; tests that compare it with JS time must bound
 * by a DB timestamp taken in the test (see seed.test.ts).
 */
const target = process.env.FAKE_NOW;
if (target) {
  const RealDate = Date;
  const offset = RealDate.parse(target) - RealDate.now();
  if (Number.isNaN(offset)) throw new Error(`FAKE_NOW is not a date: ${target}`);
  class ShiftedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...(args as [string]));
    }
    static override now() {
      return RealDate.now() + offset;
    }
  }
  globalThis.Date = ShiftedDate as DateConstructor;
}
