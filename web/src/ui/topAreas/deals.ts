/** Find the longer commutes that save the most, and describe them. */
import { labelArea, namePlace } from "../areaName";

/** Few enough to list on a phone. */
const MAX_DEALS = 5;
/** Ignore a lone hexagon by a station but just inside a cheaper borough. */
const MIN_AREAS = 3;
/** Ignore small savings, as rents are estimates for a whole district. */
const MIN_SAVING_GBP = 50;
const MIN_SAVING_PER_MIN_GBP = 5;
/** Treat commutes closer than this as much the same. */
const MIN_GAP_MINS = 5;

export const CHART_NOTE = `Each dot is an area on the map. The numbered best deals are the quickest places at each price, where at least ${MIN_AREAS} areas around the station do as well. A longer commute must save at least \u00a3${MIN_SAVING_GBP} a month, and \u00a3${MIN_SAVING_PER_MIN_GBP} for each extra minute. Rents are estimates for a whole borough or postcode district, so savings are only a rough guide.`;

export interface ChartDot {
  readonly h3Index: string;
  readonly mins: number;
  readonly gbp: number;
  readonly upTo: boolean;
  readonly station?: string;
}

/** Pick the quickest places at each price, where every step saves enough. */
export function findBestDeals(dots: readonly ChartDot[]): ChartDot[] {
  const cheapest = new Map<string, number[]>();
  const steps: ChartDot[] = [];
  // Sort by time, cost and position as one number, as comparing dots is slow.
  const keys = dots.map(({ mins, gbp }, i) => (mins * 1e5 + gbp) * 1e5 + i);
  for (const key of Float64Array.from(keys).sort()) {
    const dot = dots[key % 1e5]!;
    if (!dot.station) continue;
    const nearby = [...(cheapest.get(dot.station) ?? []), dot.gbp];
    nearby.sort((a, b) => a - b).splice(MIN_AREAS);
    cheapest.set(dot.station, nearby);
    if (nearby.length < MIN_AREAS || dot.gbp < nearby.at(-1)!) continue;
    const last = steps.at(-1) ?? { mins: dot.mins, gbp: Infinity };
    const needed = (dot.mins - last.mins) * MIN_SAVING_PER_MIN_GBP;
    if (last.gbp - dot.gbp >= Math.max(MIN_SAVING_GBP, needed)) steps.push(dot);
  }
  // Keep the cheaper of two close deals, and space them out until they fit.
  for (let gap = MIN_GAP_MINS; ; gap += 1) {
    const deals: ChartDot[] = [];
    for (const step of [...steps].reverse()) {
      if (!deals[0] || deals[0].mins - step.mins >= gap) deals.unshift(step);
    }
    if (deals.length <= MAX_DEALS) return deals;
  }
}

const formatPlace = ({ h3Index, station }: ChartDot) =>
  namePlace(h3Index, station)!;

/** Format what a step saves, to the nearest 10 pounds. */
export const formatSaving = (from: ChartDot, to: ChartDot) =>
  `\u00a3${(Math.round((from.gbp - to.gbp) / 10) * 10).toLocaleString("en-GB")}`;

/** Describe the longer commute that saves the most for each minute. */
export function describeDeals(deals: readonly ChartDot[]): string {
  const [first] = deals;
  if (!first) return "There are too few areas here to pick out the best deals.";
  const steps = deals.slice(1).map((to, i) => {
    const from = deals[i]!;
    return { from, to, rate: (from.gbp - to.gbp) / (to.mins - from.mins) };
  });
  const [best] = steps.sort((a, b) => b.rate - a.rate);
  if (!best) {
    return `Within your limits, a longer commute doesn't save much. The best deal is ${first.mins} min, near ${formatPlace(first)}.`;
  }
  const { from, to } = best;
  // Name the stations if both are in one place.
  const isSame = formatPlace(from) === formatPlace(to);
  const name = (dot: ChartDot) =>
    (isSame && labelArea(dot.h3Index, dot.station).near) || formatPlace(dot);
  return `${to.mins - from.mins} more minutes saves about ${formatSaving(from, to)} a month: ${to.mins} min near ${name(to)}, against ${from.mins} min near ${name(from)}.`;
}
