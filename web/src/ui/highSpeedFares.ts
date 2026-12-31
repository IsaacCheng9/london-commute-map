import { isHighSpeed } from "../worker/highSpeed";
import type { RouteLeg } from "../worker/types";
import { stationKey } from "./fareZones";
import { applyRailcard, type Railcard } from "./railcard";
import type { TravelCost } from "./monthlyCost";

/**
 * Adult pay as you go fares in GBP between St Pancras and Stratford
 * International, the only stations where these trains take it. Caps and
 * Travelcards leave these fares out, and TfL lists no price that covers a Tube
 * ride too, so pay for the rest of the trip as well. Trains home have an
 * evening peak in both directions.
 *
 * Source: TfL's fare finder, read on 30 December 2026:
 * https://tfl.gov.uk/fares/find-fares/tube-and-rail-fares/single-fare-finder
 * Railcards cut the same prices as on the Tube:
 * https://tfl.gov.uk/info-for/media/press-releases/2015/july/pay-as-you-go-with-oyster-and-contactless-extended-to-high-speed-rail-services
 * Check again by 2027-02-20: high-speed fares
 */
const FARES_GBP = { peak: 7.4, offPeak: 5.1 } as const;

const ENDS = ["kingscrossstpancras", "stratfordinternational"];

/** Return whether a leg is charged the high-speed fares. */
export function hasHighSpeedFare(leg: RouteLeg): boolean {
  const ends = [leg.fromStop, leg.toStop].map(stationKey).sort();
  return (
    leg.mode !== undefined &&
    isHighSpeed(leg.routeName) &&
    ends.every((end, i) => end === ENDS[i])
  );
}

/** Add a month of high-speed fares to the price of the rest of the route. */
export function addHighSpeedFares(
  rest: TravelCost,
  /** Whether each high-speed train of the day is at a peak time. */
  peaks: readonly boolean[],
  officeDays: number,
  railcard: Railcard,
): TravelCost {
  if (rest.gbp === null) return rest;
  const fares = peaks.map((peak) =>
    applyRailcard(peak ? FARES_GBP.peak : FARES_GBP.offPeak, !peak, railcard),
  );
  const dailyGbp = fares.reduce((total, gbp) => total + gbp, 0);
  const monthlyGbp = (dailyGbp * officeDays * 52) / 12;
  return {
    gbp: Math.round((rest.gbp + monthlyGbp) * 100) / 100,
    // Season tickets, which have no free list of prices, start to matter at
    // four days, as for stations outside the zones.
    upTo: officeDays >= 4 || rest.upTo,
    note: [
      `High-speed train, \u00a3${dailyGbp.toFixed(2)} a day, not capped`,
      ...(rest.gbp > 0 ? [rest.note] : []),
      ...(officeDays >= 2 ? ["A season ticket may cost less"] : []),
    ].join(". "),
  };
}
