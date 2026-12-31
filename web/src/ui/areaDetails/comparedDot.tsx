/** A coloured dot that says how a figure compares with the rest of the map. */
import type { ComparedFigure } from "../../worker/types";

export function ComparedDot({ level, matchesPct }: ComparedFigure) {
  const text = `As good as or better than ${matchesPct < 1 ? "under 1" : matchesPct}% of the map`;
  return (
    <span
      className="compared-dot"
      data-level={level}
      role="img"
      aria-label={text}
      title={text}
    />
  );
}
