/** A coloured dot that says how a figure compares with the rest of the map. */
import { STEP_COLOURS } from "../../map/figureScales";
import type { ComparedFigure } from "../../worker/types";

interface ComparedDotProps {
  readonly level: ComparedFigure["level"];
  /** Leave this out where the words beside the dot already compare it. */
  readonly matchesPct?: number;
}

export function ComparedDot({ level, matchesPct }: ComparedDotProps) {
  const text =
    matchesPct === undefined
      ? undefined
      : `As good as or better than ${matchesPct < 1 ? "under 1" : matchesPct}% of the map`;
  return (
    <span
      className="compared-dot"
      data-level={level}
      style={{ backgroundColor: STEP_COLOURS[level - 1] }}
      role={text && "img"}
      aria-label={text}
      title={text}
    />
  );
}
