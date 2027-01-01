/** Go through Top areas from an area's details, where the list has no room. */

export interface ListedArea {
  readonly hexId: string;
  readonly name: string;
}

/** The open area's place in the list, and the areas on each side of it. */
export interface Steps extends ListedArea {
  readonly rank: number;
  /** Say how many there are, and of what. */
  readonly total: string;
  readonly previous?: ListedArea;
  readonly next?: ListedArea;
}

export function StepButtons({
  steps: { name, rank, total, previous, next },
  onStep,
}: {
  readonly steps: Steps;
  readonly onStep: (h3Index: string) => void;
}) {
  const draw = (label: string, text: string, to?: ListedArea) => (
    <button
      type="button"
      // Disabling it at either end would drop the focus.
      aria-disabled={!to}
      aria-label={to ? `${label}: ${to.name}` : label}
      onClick={() => to && onStep(to.hexId)}
    >
      {text}
    </button>
  );
  return (
    <nav className="area-steps" aria-label="Top areas">
      {draw("Previous", "\u2039 Previous", previous)}
      <span role="status">
        <span className="sr-only">{name}, </span>
        {`${rank} of ${total}`}
      </span>
      {draw("Next", "Next \u203a", next)}
    </nav>
  );
}
