import type { CommuteByTime, WeekdayTrip } from "../worker/types";
import { describeByTime } from "./areaDetails/byTimeText";

const TALLEST_BAR_PX = 56;

/** Chart an area's Scheduled time at each time on offer, and sum it up. */
export function buildCommuteByTime(
  byTime: CommuteByTime,
  trip: WeekdayTrip,
  chosen: number,
  twoWorkplaces: boolean,
): { line: string; value: string; content: HTMLElement[] } {
  const { line, note, bars } = describeByTime(
    byTime,
    trip,
    chosen,
    twoWorkplaces,
  );
  const items = bars.map(({ clock, mins, share, isChosen, isNamed }) => {
    // Printing resets every height, but not a minimum.
    return `<li${isChosen ? ' aria-current="true"' : ""}><span class="sr-only">${clock}: ${mins === null ? "no time" : `${mins} min`}</span><span aria-hidden="true">${mins ?? "\u2013"}<i style="min-height: ${share * TALLEST_BAR_PX}px"></i>${isNamed ? clock : "\u00a0"}</span></li>`;
  });
  const root = document.createElement("div");
  root.className = "inspector-section inspector-disclosure__text";
  root.innerHTML = `<ol class="time-chart" role="list">${items.join("")}</ol><span>${note}</span>`;
  return { line, value: "Scheduled", content: [root] };
}
