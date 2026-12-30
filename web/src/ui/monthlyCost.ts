import {
  getMonthlyCouncilTaxGbp,
  type HexExplanation,
  type RouteLeg,
  type TransitMode,
} from "../worker/types";
import {
  getChargedZones,
  getFareZone,
  isOneFareChange,
  OUTSIDE_ZONES,
} from "./fareZones";
import {
  getNationalRailException,
  getNationalRailFares,
  type PricesByZone,
  type RailRide,
} from "./nationalRailFares";
import { DEFAULT_OFFICE_DAYS } from "./officeDays";

/*
 * Update every price in this file when TfL changes fares, usually each March.
 * As of 30 December 2026, TfL's draft budget assumes a 4.2% rise in March
 * 2027, but the Mayor has not announced any new prices:
 * https://www.london.gov.uk/tfl-fares-increase-expected-soon
 */

/**
 * Adult monthly Travelcard prices in GBP by lowest then highest zone, so
 * TRAVELCARD_GBP[1][3] covers Zones 1-3.
 *
 * Source: https://content.tfl.gov.uk/adult-fares.pdf ("Adult rate prices
 * 2026"), in force from 1 March 2026. The Mayor's decision MD3464 gives the
 * start date:
 * https://www.london.gov.uk/md3464-march-2026-transport-london-fare-changes
 */
export const TRAVELCARD_GBP: PricesByZone = {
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

/** Adult pay as you go bus or tram fare in GBP, from the same page and date. */
export const BUS_TRAM_FARE_GBP = 1.85;

/** Most that buses and trams cost in a day, with or without rail trips. */
export const BUS_TRAM_DAILY_CAP_GBP = 5.55;

/** The Hopper fare makes more buses and trams free for an hour. */
const HOPPER_MINS = 60;

/**
 * Adult peak pay as you go fares in GBP for one TfL rail journey, by lowest
 * then highest zone travelled through.
 *
 * Source: Tables A1 and A4 of TfL's advice for Mayor's decision MD3464, in
 * force from 1 March 2026: https://www.london.gov.uk/media/111831/download
 * Check a pair of stations at https://tfl.gov.uk/fares/find-fares.
 */
export const PEAK_FARE_GBP: PricesByZone = {
  1: { 1: 3.1, 2: 3.6, 3: 3.9, 4: 4.8, 5: 5.3, 6: 5.9, 7: 7.1, 8: 8.7, 9: 8.8 },
  2: { 2: 2.3, 3: 2.5, 4: 3.2, 5: 3.4, 6: 3.8, 7: 5.2, 8: 5.9, 9: 5.9 },
  3: { 3: 2.3, 4: 2.5, 5: 3.2, 6: 3.4, 7: 4.2, 8: 5.1, 9: 5.3 },
  4: { 4: 2.3, 5: 2.5, 6: 3.2, 7: 3.4, 8: 4.2, 9: 4.3 },
  5: { 5: 2.3, 6: 2.5, 7: 3.1, 8: 3.4, 9: 3.7 },
  6: { 6: 2.3, 7: 2.3, 8: 3.1, 9: 3.2 },
  7: { 7: 2.1, 8: 2.3, 9: 2.4 },
  8: { 8: 2.1, 9: 2.3 },
  9: { 9: 2.1 },
};

/**
 * Adult peak daily caps in GBP by highest zone, starting at Zone 1. They cover
 * buses and trams too, and come from the same PDF as the Travelcards.
 *
 * Leave out the weekly caps that cover every zone of a trip. A monthly ticket
 * costs 3.84 weekly caps and a month has 4.33 weeks, so the ticket is already
 * cheaper by the time one of those applies, however many days are travelled.
 *
 * Leave out the weekly bus and tram cap too. TfL offers it only to people who
 * take just buses and trams, so it does not apply to trips with rail:
 * https://tfl.gov.uk/how-to-pay/pay-as-you-go/fare-capping
 */
export const DAILY_CAP_GBP = [
  8.9, 8.9, 10.5, 12.8, 15.3, 16.3, 17.8, 21, 23.3,
] as const;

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

/** Return the cheapest zones in a price table that cover every station. */
export function getCheapestRange(
  stationZones: readonly string[],
  prices: PricesByZone,
): { gbp: number; low: number; high: number } {
  const options = stationZones.map((zone) => zone.split("/").map(Number));
  let best = { gbp: Infinity, low: 1, high: 9 };
  for (let low = 1; low <= 9; low += 1) {
    for (let high = low; high <= 9; high += 1) {
      // National Rail's tables stop at Zone 6.
      const gbp = prices[low]?.[high] ?? Infinity;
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

function formatZones({ low, high }: { low: number; high: number }): string {
  return low === high ? `Zone ${low}` : `Zones ${low}-${high}`;
}

/** Return why zone fares do not apply at a stop, or null if they do. */
function getFareException(
  mode: TransitMode,
  stop: string,
  zone: string,
): string | null {
  if (mode === "tube" || mode === "dlr") return null;
  // The Elizabeth line charges more to Heathrow, and some train stations beyond
  // Zone 6 have their own fares. The Overground from Kenton to Wembley Central
  // is also 10p cheaper to Euston, which is too small to lose the price over.
  if (stop.startsWith("Heathrow")) return `Special fares apply at ${stop}`;
  return parseInt(zone, 10) > 6 ? `Fare not confirmed for ${stop}` : null;
}

/** Return the adult peak fare for one journey, or why it has no price. */
export function getRailFareGbp(rides: readonly RailRide[]): number | string {
  const fares = getNationalRailFares(rides);
  if (typeof fares === "string") return fares;
  if (!fares) {
    const zones = getChargedZones(rides.flatMap((ride) => ride.stops));
    return getCheapestRange(zones, PEAK_FARE_GBP).gbp;
  }
  const zones = fares.stops.map((stop) => getFareZone(stop)!);
  return getCheapestRange(zones, fares.prices).gbp + fares.extraGbp;
}

/** Count the fares for buses and trams boarded at these times in minutes. */
function countBusFares(boardings: readonly number[]): number {
  let hopperEnd = -Infinity;
  return boardings.filter((mins) => {
    if (mins < hopperEnd) return false;
    hopperEnd = mins + HOPPER_MINS;
    return true;
  }).length;
}

/**
 * Price one person's commute on a single route for 1 to 5 days a week, using
 * pay as you go or a monthly ticket, whichever is cheaper. Assume peak fares
 * both ways and months of 52/12 weeks.
 */
export function getRouteTravelCost(
  legs: readonly RouteLeg[],
  walkMins: number | undefined,
  officeDays = DEFAULT_OFFICE_DAYS,
): TravelCost {
  if (walkMins === undefined) return { gbp: null, note: "No route available" };
  const rides = legs.filter((leg) => leg.mode !== undefined);
  if (rides.length === 0) {
    return { gbp: 0, note: "No ticket needed" };
  }
  if (rides.some((leg) => leg.mode === "river_bus")) {
    return { gbp: null, note: "River Bus fares are not included" };
  }

  // Changing trains keeps one fare going, but a bus or tram ride in between
  // starts another, and so does a walk to a station that TfL does not link.
  const railJourneys: RailRide[][] = [];
  let lastRide: RailRide | undefined;
  const boardings: number[] = [];
  const homeBoardings: number[] = [];
  let mins = 0;
  for (const leg of legs) {
    // Use the timetable's times when known, so that waits count.
    const start = leg.departureMins ?? mins;
    mins = start + leg.durationMins;
    if (leg.mode === "bus" || leg.mode === "tram") {
      lastRide = undefined;
      boardings.push(start);
      // The trip home runs in reverse, so it boards where this ride ends.
      homeBoardings.unshift(-mins);
    } else if (leg.mode !== undefined) {
      // Without the stops passed on the way, a ride through Zone 1 could look
      // like one that avoids it, so give no price instead of one too low.
      if (!leg.viaStops) {
        return { gbp: null, note: "Stops on this route are not known" };
      }
      const ride: RailRide = {
        mode: leg.mode,
        routeName: leg.routeName,
        stops: [leg.fromStop, ...leg.viaStops, leg.toStop],
      };
      const oneFare =
        lastRide &&
        isOneFareChange(
          lastRide.stops.at(-1)!,
          leg.fromStop,
          [lastRide.mode, leg.mode].includes("national_rail"),
        );
      const unpriced = getNationalRailException(ride);
      if (unpriced) return { gbp: null, note: unpriced };
      if (!oneFare) railJourneys.push([]);
      railJourneys.at(-1)!.push(ride);
      lastRide = ride;
      for (const stop of ride.stops) {
        const zone = getFareZone(stop);
        // Leave the platform out of a name such as "Woking (Southern)".
        const name = stop.replace(/ \([^()]*\)$/, "");
        if (zone === undefined) {
          return { gbp: null, note: `Zone not known for ${name}` };
        }
        if (zone === OUTSIDE_ZONES) {
          return { gbp: null, note: `${name} is outside Zones 1-9` };
        }
        const exception = getFareException(leg.mode, name, zone);
        if (exception) return { gbp: null, note: exception };
      }
    }
  }

  const railZones = railJourneys
    .flat()
    .flatMap((ride) => ride.stops.map((stop) => getFareZone(stop)!));
  const paidFor: string[] = (["bus", "tram"] as const).filter((mode) =>
    rides.some((leg) => leg.mode === mode),
  );
  const busFares = countBusFares(boardings) + countBusFares(homeBoardings);
  let dailyGbp = Math.min(busFares * BUS_TRAM_FARE_GBP, BUS_TRAM_DAILY_CAP_GBP);
  let ticket = { gbp: BUS_TRAM_PASS_GBP, note: "Bus & Tram Pass" };
  if (railZones.length > 0) {
    for (const rides of railJourneys) {
      const fare = getRailFareGbp(rides);
      if (typeof fare === "string") return { gbp: null, note: fare };
      dailyGbp += 2 * fare;
    }
    // Any Travelcard covers buses, but trams need at least one of Zones 3-6.
    const card = getCheapestRange(
      paidFor.includes("tram") ? [...railZones, "3/4/5/6"] : railZones,
      TRAVELCARD_GBP,
    );
    const range = getCheapestRange(railZones, PEAK_FARE_GBP);
    dailyGbp = Math.min(dailyGbp, DAILY_CAP_GBP[range.high - 1]!);
    paidFor.unshift(formatZones(range));
    ticket = { gbp: card.gbp, note: `${formatZones(card)} Travelcard` };
  }
  const gbp = Math.round(dailyGbp * ((officeDays * 52) / 12) * 100) / 100;
  return gbp < ticket.gbp
    ? { gbp, note: `Pay as you go, ${paidFor.join(" + ")}` }
    : ticket;
}

/**
 * Price monthly travel for an area. With two workplaces, add the cheaper option
 * for each, because the rent and council tax are for the whole home.
 */
export function getTravelCost(
  exp: HexExplanation,
  twoWorkplaces: boolean,
  officeDays = DEFAULT_OFFICE_DAYS,
): TravelCost {
  const price = (legs: readonly RouteLeg[], walkMins: number | undefined) =>
    getRouteTravelCost(legs, walkMins, officeDays);
  if (!twoWorkplaces) return price(exp.legs, exp.walkMins);
  const a = price(exp.legs, exp.pinAWalkMins);
  const b = price(exp.pinBLegs ?? [], exp.pinBWalkMins);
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
