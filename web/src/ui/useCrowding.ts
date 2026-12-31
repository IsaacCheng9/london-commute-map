/** Follow how busy a journey is, for panels drawn with React. */
import { useLayoutEffect, useState } from "react";
import type { HexExplanation } from "../worker/types";
import { withSummary, type CrowdingSummary } from "./crowding";

/**
 * Return how busy an area's trains are, or null without any rides. It is
 * undefined until the figures have downloaded.
 *
 * If they could not be downloaded, this tries again whenever `redraw` is a new
 * object. Pass the view if it can change while the area's details stay.
 */
export function useCrowding(
  exp: HexExplanation,
  redraw: object = exp,
): CrowdingSummary | null | undefined {
  const [answer, setAnswer] = useState<{
    readonly exp: HexExplanation;
    readonly summary: CrowdingSummary | null;
  }>();
  // Do this before the page is painted, as the figures are often here already.
  useLayoutEffect(() => {
    let isWanted = true;
    withSummary(exp, (summary) => {
      if (isWanted) setAnswer({ exp, summary });
    });
    return () => {
      isWanted = false;
    };
  }, [exp, redraw]);
  // Drop an answer for the last route.
  const isCurrent =
    answer?.exp.legs === exp.legs && answer.exp.pinBLegs === exp.pinBLegs;
  return isCurrent ? answer.summary : undefined;
}
