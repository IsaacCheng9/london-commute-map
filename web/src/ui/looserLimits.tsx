/** Offer to loosen one limit when no area fits. */
import type { LooserLimit, LooserLimits as Looser } from "./findLooserLimits";

export function LooserLimits({
  looser: { picks, pair },
  onLoosen,
}: {
  readonly looser: Looser;
  readonly onLoosen: (settings: LooserLimit["settings"]) => void;
}) {
  return (
    <div className="looser-limits">
      <p>
        {picks.length > 0
          ? "Loosen one limit to see some:"
          : pair
            ? `Try loosening your ${pair} limits together.`
            : "Try loosening more than one limit."}
      </p>
      {picks.map(({ label, settings }) => (
        <button
          key={label}
          type="button"
          className="hub-chip"
          onClick={() => onLoosen(settings)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
