import {
  getMonthlyCouncilTaxGbp,
  type HexExplanation,
  type RouteLeg,
} from "../worker/types";
import { getFareZone, OUTSIDE_ZONES } from "./fareZones";

/**
 * Adult monthly Travelcard prices in GBP by lowest then highest zone, so
 * TRAVELCARD_GBP[1][3] covers Zones 1-3.
 *
 * Source: https://content.tfl.gov.uk/adult-fares.pdf ("Adult rate prices
 * 2026"), in force from 1 March 2026. The Mayor's decision MD3464 gives the
 * start date:
 * https://www.london.gov.uk/md3464-march-2026-transport-london-fare-changes
 */
export const TRAVELCARD_GBP: Readonly<
  Record<number, Readonly<Record<number, number>>>
> = {
  1: { 1: 171.7, 2: 171.7, 3: 201.6, 4: 246.6, 5: 293.4, 6: 313.4, 7: 341.4, 8: 402.9, 9: 447 },
  2: { 2: 128.7, 3: 128.7, 4: 142.5, 5: 170.9, 6: 214.7, 7: 222.4, 8: 303, 9: 303 },
  3: { 3: 128.7, 4: 128.7, 5: 142.5, 6: 170.9, 7: 222.4, 8: 303, 9: 303 },
  4: { 4: 128.7, 5: 128.7, 6: 142.5, 7: 160.9, 8: 271.5, 9: 271.5 },
  5: { 5: 128.7, 6: 128.7, 7: 160.9, 8: 271.5, 9: 271.5 },
  6: { 6: 128.7, 7: 160.9, 8: 271.5, 9: 271.5 },
  7: { 7: 160.9, 8: 271.5, 9: 271.5 },
  8: { 8: 271.5, 9: 271.5 },
  // The PDF has no Zone 9 only row, so charge the Zones 8-9 price.
  9: { 9: 271.5 },
};

/**
 * Adult monthly Bus & Tram Pass price in GBP, for routes with no rail leg.
 *
 * Source: https://tfl.gov.uk/fares/find-fares/bus-and-tram-fares, in force
 * from 1 November 2026 (Mayor's decision MD3517:
 * https://www.london.gov.uk/md3517-july-2026-fare-changes).
 */
export const BUS_TRAM_PASS_GBP = 100.3;

export interface TravelCost {
  /** Monthly price in GBP, or null when it cannot be worked out. */
  readonly gbp: number | null;
  /** Ticket the price is for, or the reason there is no price. */
  readonly note: string;
}

export interface MonthlyTotal {
  readonly gbp: number;
  readonly complete: boolean;
  /** Parts added together, naming any that are missing. */
  readonly parts: string;
}

/** Return the cheapest Travelcard that covers every station's zone. */
export function getTravelcard(
  stationZones: readonly string[],
): { gbp: number; low: number; high: number } {
  const options = stationZones.map((zone) => zone.split("/").map(Number));
  let best = { gbp: Infinity, low: 1, high: 9 };
  for (let low = 1; low <= 9; low += 1) {
    for (let high = low; high <= 9; high += 1) {
      const gbp = TRAVELCARD_GBP[low]![high]!;
      // A boundary station counts as whichever of its zones is cheaper, so it
      // only needs one of them inside the range.
      const covered = options.every((zones) =>
        zones.some((zone) => zone >= low && zone <= high),
      );
      // On a tie, name the smaller range, which is what the traveller needs.
      const better =
        gbp < best.gbp ||
        (gbp === best.gbp && high - low < best.high - best.low);
      if (covered && better) best = { gbp, low, high };
    }
  }
  return best;
}

/** Price one person's monthly ticket for a single route. */
export function getRouteTravelCost(
  legs: readonly RouteLeg[],
  walkMins: number | undefined,
): TravelCost {
  if (walkMins === undefined) return { gbp: null, note: "No route available" };
  const rides = legs.filter((leg) => leg.mode !== undefined);
  if (rides.length === 0) {
    return { gbp: 0, note: "No ticket needed, you can walk" };
  }
  if (rides.some((leg) => leg.mode === "river_bus")) {
    return { gbp: null, note: "Travelcards do not cover River Bus" };
  }
  // Any Travelcard also covers buses, and trams when it includes Zones 3 to 6,
  // which every tram and rail interchange is in. Only rail sets the zones.
  const railLegs = rides.filter(
    (leg) => leg.mode !== "bus" && leg.mode !== "tram",
  );
  if (railLegs.length === 0) {
    return { gbp: BUS_TRAM_PASS_GBP, note: "Bus & Tram Pass" };
  }

  const zones: string[] = [];
  for (const leg of railLegs) {
    // Without the stops passed on the way, a ride through Zone 1 could look
    // like one that avoids it, so give no price instead of one too low.
    if (!leg.viaStops) {
      return { gbp: null, note: "Stops on this route are not known" };
    }
    for (const stop of [leg.fromStop, ...leg.viaStops, leg.toStop]) {
      const zone = getFareZone(stop);
      if (zone === undefined) {
        return { gbp: null, note: `Zone not known for ${stop}` };
      }
      if (zone === OUTSIDE_ZONES) {
        return { gbp: null, note: `${stop} is outside Zones 1-9` };
      }
      zones.push(zone);
    }
  }
  const { gbp, low, high } = getTravelcard(zones);
  return {
    gbp,
    note: `${low === high ? `Zone ${low}` : `Zones ${low}-${high}`} Travelcard`,
  };
}

/**
 * Price monthly travel for an area. With two workplaces, add one ticket for
 * each, because the rent and council tax are for the whole home.
 */
export function getTravelCost(
  exp: HexExplanation,
  twoWorkplaces: boolean,
): TravelCost {
  if (!twoWorkplaces) return getRouteTravelCost(exp.legs, exp.walkMins);
  const a = getRouteTravelCost(exp.legs, exp.pinAWalkMins);
  const b = getRouteTravelCost(exp.pinBLegs ?? [], exp.pinBWalkMins);
  const note = `A: ${a.note} \u00b7 B: ${b.note}`;
  return a.gbp === null || b.gbp === null
    ? { gbp: null, note }
    : { gbp: a.gbp + b.gbp, note };
}

/**
 * Add up monthly rent, council tax and travel. Return null without a rent or
 * with nothing to add to it, so rent alone is never shown as a total.
 */
export function getMonthlyTotal(
  rentGbp: number,
  councilTaxBandDGbp: number | undefined,
  travelGbp: number | null,
): MonthlyTotal | null {
  const taxGbp = getMonthlyCouncilTaxGbp(councilTaxBandDGbp);
  if (!(rentGbp > 0) || (taxGbp === null && travelGbp === null)) return null;
  return {
    gbp: Math.round(rentGbp + (taxGbp ?? 0) + (travelGbp ?? 0)),
    complete: taxGbp !== null && travelGbp !== null,
    parts:
      taxGbp === null
        ? "Rent + travel, without council tax"
        : travelGbp === null
          ? "Rent + council tax, without travel"
          : "Rent + council tax + travel",
  };
}

/** Format a monthly price, keeping pence only when there are any. */
export function formatMonthlyGbp(gbp: number): string {
  const text = gbp.toLocaleString("en-GB", { minimumFractionDigits: 2 });
  return `\u00a3${text.replace(/\.00$/, "")}/mo`;
}

/**
 * Describe the fare zone of the area's home station, or return null when there
 * is no station (direct walk or bus ride) or its zone is not known.
 */
export function formatHomeZone(exp: HexExplanation): string | null {
  const name = exp.bestStationName;
  // A direct walk puts the workplace in the station name, so only use a name
  // that is on a route.
  const legs = [...exp.legs, ...(exp.pinBLegs ?? [])].filter(
    (leg) => leg.fromStop === name || leg.toStop === name,
  );
  if (name === undefined || legs.length === 0) return null;
  // The first stop can be a bus stop on the walk to a station, so fall back to
  // the station at the other end of that walk.
  const zone = [
    name,
    ...legs
      .filter((leg) => leg.mode === undefined)
      .map((leg) => (leg.fromStop === name ? leg.toStop : leg.fromStop)),
  ]
    .map(getFareZone)
    .find((found) => found !== undefined);
  if (zone === undefined) return null;
  return zone === OUTSIDE_ZONES ? "Outside Zones 1-9" : `Zone ${zone}`;
}
