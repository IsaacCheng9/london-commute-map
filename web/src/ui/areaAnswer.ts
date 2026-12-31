/** Answer first: say how long an area takes, what it costs and if it fits. */
import type { AreaDetailsView } from "../app/areaDetails";
import {
  describeCommute,
  describeCost,
  describeLimits,
  type Words,
} from "./areaDetails/answerText";
import type { AreaCosts } from "./areaDetails/figures";
import { make } from "./redraw";

const drawWords = (className: string, words: readonly Words[]) =>
  make(
    "p",
    className,
    ...words.map((part) =>
      typeof part === "string" ? part : make("strong", "", part.bold),
    ),
  );

function drawLimits(view: AreaDetailsView): HTMLElement | null {
  const limits = describeLimits(view);
  if (!limits) return null;
  const { text, isMissed } = limits;
  const mark =
    isMissed === undefined ? "" : isMissed ? " is-missed" : " is-met";
  return make("p", `area-answer__limits${mark}`, text);
}

/** Put the main facts about an area in words, above all of its figures. */
export const drawAnswer = (view: AreaDetailsView, costs: AreaCosts): HTMLElement =>
  make(
    "section",
    "area-answer",
    drawWords("area-answer__commute", describeCommute(view)),
    view.details.loading
      ? make("p", "area-answer__cost loading-mark", "Loading\u2026")
      : drawWords("area-answer__cost", describeCost(view, costs)),
    drawLimits(view),
  );
