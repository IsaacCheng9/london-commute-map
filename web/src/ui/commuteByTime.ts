import {
  COMMUTE_TIME_OPTIONS,
  formatClockMins,
  type CommuteByTime,
  type WeekdayTrip,
} from "../worker/types";

/** Smallest difference worth changing plans for. */
const WORTH_MINS = 5;
/** Extra time worth accepting to stay closer to the chosen time. */
const NEAR_MINS = 2;
const TALLEST_BAR_PX = 56;

/** Chart an area's Scheduled time at each time on offer, and sum it up. */
export function buildCommuteByTime(
  { times, edgeMins: edge }: CommuteByTime,
  trip: WeekdayTrip,
  chosen: number,
  twoWorkplaces: boolean,
): { line: string; value: string; content: HTMLElement[] } {
  const known = times.filter((mins) => mins !== null);
  const best = Math.min(...known);
  const longest = Math.max(...known);
  const isSlow = (mins: number) => mins - best >= WORTH_MINS;
  const homebound = trip === "evening";
  const bars = times.map((mins, i) => {
    const time = COMMUTE_TIME_OPTIONS[trip][i]!;
    // The engine picks from half an hour of journeys. A quicker one may need a
    // train from outside the timetable, so doubt a slow time near its edge.
    const isNearEdge = Math.abs(time - edge) <= 30 + (mins ?? longest);
    const isDoubtful = isNearEdge && isSlow(mins ?? Infinity);
    const gap = Math.abs(time - chosen);
    return { time, clock: formatClockMins(time), mins, gap, isDoubtful };
  });

  const sure = bars
    .filter((bar) => bar.mins !== null && !bar.isDoubtful)
    .sort((a, b) => a.mins! - b.mins! || a.gap - b.gap);
  const slowest = sure.at(-1);
  // Suggest the closest good time, or the quicker of two that are as close.
  const pick = sure
    .filter(({ mins }) => mins! - best <= NEAR_MINS)
    .sort((a, b) => a.gap - b.gap)[0]!;
  const now = formatClockMins(chosen);
  const { mins: nowMins, isDoubtful } = bars.find(({ gap }) => gap === 0)!;
  const isAlone = nowMins === null || isDoubtful;
  const rank = pick.mins === best ? "Quickest" : isAlone ? "Among the quickest" : "Quicker";
  const advice = `${rank} if you ${homebound ? "leave at" : "arrive by"} ${pick.clock}: ${pick.mins} min`;
  const line =
    nowMins === null
      ? `No time for ${now}. ${advice}`
      : isDoubtful
        ? `${now} may look too slow. ${advice}`
        : isSlow(nowMins)
          ? `${advice}, against ${nowMins} min at ${now}`
          : isSlow(slowest!.mins!)
            ? `${now} is among the quickest: ${nowMins} min, against ${slowest!.mins} min at ${slowest!.clock}`
            : sure.length < bars.length
              ? `${now} is among the quickest: ${nowMins} min`
              : `About the same whenever you travel: ${[...new Set([best, slowest!.mins])].join("\u2013")} min`;

  const list = (some: typeof bars) =>
    new Intl.ListFormat("en-GB").format(some.map(({ clock }) => clock));
  const doubtful = bars.filter(({ isDoubtful }) => isDoubtful);
  const missing = bars.filter((bar) => bar.mins === null && !bar.isDoubtful);
  const notes = [
    `Minutes from door to door with no delays${twoWorkplaces ? ", for the longer of the two commutes" : ""}.`,
    doubtful.length > 0 &&
      `The map's timetable ${homebound ? "ends" : "starts"} at ${formatClockMins(edge)}, so ${list(doubtful)} may be missing or look too slow.`,
    missing.length > 0 && `No journey found for ${list(missing)}.`,
  ].filter(Boolean);
  const items = bars.map(({ time, clock, mins, gap }) => {
    // Name the hours, and the chosen time in place of an hour beside it.
    const isNamed = gap === 0 || (time % 60 === 0 && gap > 15);
    const height = ((mins ?? 0) / longest) * TALLEST_BAR_PX;
    // Printing resets every height, but not a minimum.
    return `<li${gap === 0 ? ' aria-current="true"' : ""}><span class="sr-only">${clock}: ${mins === null ? "no time" : `${mins} min`}</span><span aria-hidden="true">${mins ?? "\u2013"}<i style="min-height: ${height}px"></i>${isNamed ? clock : "\u00a0"}</span></li>`;
  });
  const root = document.createElement("div");
  root.className = "inspector-section inspector-disclosure__text";
  root.innerHTML = `<ol class="time-chart" role="list">${items.join("")}</ol><span>${notes.join(" ")}</span>`;
  return { line, value: "Scheduled", content: [root] };
}
