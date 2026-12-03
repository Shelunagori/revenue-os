import { CiBar } from './charts';

/** Lift is always measured on the last 30 days, whatever range the page shows (enough holdout). */
export const LIFT_WINDOW_LABEL = 'last 30 days';

type Lift = {
  absolute: number | null;
  ci95: [number, number] | null | readonly number[];
  significant: boolean;
  insufficientData: boolean;
};

export const liftValue = (l: Lift) =>
  l.insufficientData || l.absolute === null
    ? 'Not yet'
    : `${l.absolute >= 0 ? '+' : '−'}${Math.round(Math.abs(l.absolute) * 100)} pts`;

export function LiftDetail({ lift }: { lift: Lift }) {
  if (lift.absolute === null || lift.insufficientData)
    return (
      <p className="mt-3 text-base text-fg-2">
        Not enough holdout shoppers in the {LIFT_WINDOW_LABEL} to tell yet.
      </p>
    );
  const ci = lift.ci95 as [number, number] | null;
  return (
    <>
      <CiBar estimate={lift.absolute} ci={ci} />
      <p className="mt-3 text-base text-fg-2">
        {ci ? `95% CI ${Math.round(ci[0] * 100)}–${Math.round(ci[1] * 100)} pts · ` : ''}
        {lift.significant ? 'significant' : 'could still be chance'}
      </p>
    </>
  );
}
