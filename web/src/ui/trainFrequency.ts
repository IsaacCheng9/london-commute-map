import {
  FREQUENT_MINS,
  pickRide,
  type RideFigures,
  type RidesRequest,
  type RideTiming,
} from "../worker/rideTiming";
import type { HexExplanation } from "../worker/types";
import type { RouterWorkerClient } from "../worker/workerClient";
import { notes } from "./figureInfo";

type TimeRide = RouterWorkerClient["timeRide"];

let timeRide: TimeRide | undefined;
/** Keep answers with the area they are for, so a redraw asks nothing new. */
const answers = new WeakMap<RidesRequest, RideTiming | null>();
let queue = Promise.resolve();

/** Connect the figures to the worker that has the timetable. */
export function setRideSource(source: TimeRide): void {
  timeRide = source;
}

/**
 * Time an area's rides, one at a time across all areas, so that a click never
 * waits for more than one. Stop once the area has given way to another.
 */
export async function getTiming(
  request: RidesRequest,
  isWanted: () => boolean,
): Promise<RideTiming | null> {
  if (!answers.has(request)) {
    queue = queue.then(async () => {
      if (answers.has(request)) return;
      const figures: RideFigures[] = [];
      for (const { args } of request.rides) {
        if (!timeRide || !isWanted()) return;
        figures.push(await timeRide(request.numStops, args));
      }
      answers.set(request, pickRide(request, figures));
    });
    await queue;
  }
  return answers.get(request) ?? null;
}

/** Return an answer already found, undefined until then, or null if none. */
export function getKnownTiming({
  ridesRequest,
}: HexExplanation): RideTiming | null | undefined {
  return ridesRequest ? answers.get(ridesRequest) : null;
}

/**
 * Say how often a ride leaves, such as "Every 30 min". Give a single gap only
 * if every gap is within a quarter of the average.
 */
export function formatFrequency({
  gapsMins,
  perHour,
}: Pick<RideTiming, "gapsMins" | "perHour">): string {
  const shortest = Math.min(...gapsMins);
  const longest = Math.max(...gapsMins);
  if (shortest === longest) return `Every ${longest} min`;
  if (longest <= FREQUENT_MINS) return `Every ${shortest}\u2013${longest} min`;
  const mean = gapsMins.reduce((sum, gap) => sum + gap) / gapsMins.length;
  if (shortest >= mean * 0.75 && longest <= mean * 1.25) {
    return `About every ${Math.round(mean)} min`;
  }
  const upTo = `up to ${longest} min apart`;
  return perHour > 0 ? `${perHour} an hour, ${upTo}` : `Up${upTo.slice(2)}`;
}

/** Split the figures into how often, and the rest in order of importance. */
function describe(timing: RideTiming): [often: string, ...rest: string[]] {
  const { workplace, from, to, gapsMins, minsLost } = timing;
  // An unknown delay is one past the timetable's hours, so judge by the gap.
  const frequent =
    Math.max(...gapsMins) <= FREQUENT_MINS && (minsLost ?? 0) <= FREQUENT_MINS;
  return [
    `${workplace ? `${workplace}: ` : ""}${formatFrequency(timing)}`,
    minsLost && !frequent ? `${minsLost} min later if missed` : "",
    [from && `from ${from}`, to && `to ${to}`].filter(Boolean).join(" "),
  ];
}

const joinParts = (parts: readonly (string | undefined)[]) =>
  parts.filter(Boolean).join(" \u00b7 ");

/** Add the figures under a journey's summary, keeping a line for them. */
export function addFrequency(
  fold: HTMLElement,
  { ridesRequest }: HexExplanation,
): void {
  if (!ridesRequest) return;
  const line = document.createElement("span");
  line.className = "fold__frequency";
  line.textContent = "\u2026";
  fold.querySelector(".fold__summary")!.append(line);
  void getTiming(ridesRequest, () => fold.isConnected).then((timing) => {
    if (!timing) return line.remove();
    line.textContent = joinParts(describe(timing));
    const info = fold.querySelector(".fold__info")!;
    const note = info.getAttribute("aria-description");
    info.setAttribute("aria-description", `${notes.frequency}\n\n${note}`);
  });
}

/** Fill a comparison cell with how often, and the rest in smaller text. */
export function fillFrequencyCell(
  cell: HTMLElement,
  { ridesRequest }: HexExplanation,
): void {
  const value = cell.querySelector(".comparison-cell__value")!;
  if (!ridesRequest) {
    value.textContent = "No trains";
    return;
  }
  void getTiming(ridesRequest, () => cell.isConnected).then((timing) => {
    value.textContent = "Not known";
    if (!timing) return;
    const [often, ...rest] = describe(timing);
    // Keep the bold part short, as columns are narrow on phones.
    const [rate, upTo] = often.split(", ");
    value.textContent = rate!;
    value.classList.remove("is-muted");
    const sub = document.createElement("span");
    sub.className = "comparison-cell__sub";
    sub.textContent = joinParts([upTo, ...rest]);
    if (sub.textContent) cell.append(sub);
  });
}
