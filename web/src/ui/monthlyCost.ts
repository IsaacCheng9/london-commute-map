import {
  DEFAULT_COMMUTE_TIMES,
  getMonthlyCouncilTaxGbp,
  getRentForBand,
  type AreaFigures,
  type AreaRoutes,
  type AreaTravel,
  type CommuteTimes,
  type HexCommuteCell,
  type HexExplanation,
  type PricedRoute,
  type RentBedroomBand,
  type RouteLeg,
  type TransitMode,
} from "../worker/types";
import {
  getChargedZones,
  getFareZone,
  isOneFareChange,
} from "./fareZones";
import {
  getNationalRailException,
  getNationalRailFares,
  RAILCARD_RETURNS_GBP,
  type Fares,
  type PricesByZone,
  type RailRide,
} from "./nationalRailFares";
import { addHighSpeedFares, hasHighSpeedFare } from "./highSpeedFares";
import { DEFAULT_OFFICE_DAYS } from "./officeDays";
import {
  getHomeZone,
  getOuterFare,
  getOuterTravelCost,
  OUTSIDE_ZONES,
  type OuterFare,
  type PaidFare,
} from "./outerFares";
import { applyRailcard, DEFAULT_RAILCARD, type Railcard } from "./railcard";
import { buildAreaRouteLines } from "./routeLines";
import type { TravelOptions } from "./travelMenus";

/*
 * Update every price in this file when TfL changes fares, usually each March.
 * Check again by 2027-02-20: TfL fares, caps, Travelcards and bus passes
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

/** Most that buses and trams cost in a day, or the price of three fares. */
export const BUS_TRAM_DAILY_CAP_GBP = 5.55;

/** The Hopper fare makes more buses and trams free for an hour. */
const HOPPER_MINS = 60;

/**
 * Adult pay as you go fares in GBP for one TfL rail journey, by lowest then
 * highest zone travelled through.
 *
 * Source: Tables A1 and A4 of TfL's advice for Mayor's decision MD3464, in
 * force from 1 March 2026: https://www.london.gov.uk/media/111831/download
 * Check a pair of stations at https://tfl.gov.uk/fares/find-fares.
 */
export const TFL_FARES: Fares = {
  peak: {
    1: { 1: 3.1, 2: 3.6, 3: 3.9, 4: 4.8, 5: 5.3, 6: 5.9, 7: 7.1, 8: 8.7, 9: 8.8 },
    2: { 2: 2.3, 3: 2.5, 4: 3.2, 5: 3.4, 6: 3.8, 7: 5.2, 8: 5.9, 9: 5.9 },
    3: { 3: 2.3, 4: 2.5, 5: 3.2, 6: 3.4, 7: 4.2, 8: 5.1, 9: 5.3 },
    4: { 4: 2.3, 5: 2.5, 6: 3.2, 7: 3.4, 8: 4.2, 9: 4.3 },
    5: { 5: 2.3, 6: 2.5, 7: 3.1, 8: 3.4, 9: 3.7 },
    6: { 6: 2.3, 7: 2.3, 8: 3.1, 9: 3.2 },
    7: { 7: 2.1, 8: 2.3, 9: 2.4 },
    8: { 8: 2.1, 9: 2.3 },
    9: { 9: 2.1 },
  },
  offPeak: {
    1: { 1: 3, 2: 3.1, 3: 3.3, 4: 3.6, 5: 3.8, 6: 4, 7: 5.2, 8: 5.2, 9: 5.3 },
    2: { 2: 2.2, 3: 2.3, 4: 2.4, 5: 2.5, 6: 2.6, 7: 3.7, 8: 3.8, 9: 3.8 },
    3: { 3: 2.2, 4: 2.3, 5: 2.4, 6: 2.5, 7: 2.4, 8: 2.4, 9: 2.4 },
    4: { 4: 2.2, 5: 2.3, 6: 2.4, 7: 2.4, 8: 2.4, 9: 2.4 },
    5: { 5: 2.2, 6: 2.3, 7: 2.4, 8: 2.4, 9: 2.4 },
    6: { 6: 2.2, 7: 2.1, 8: 2.3, 9: 2.4 },
    7: { 7: 2, 8: 2.1, 9: 2.2 },
    8: { 8: 2, 9: 2.1 },
    9: { 9: 2 },
  },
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

/** Most that a day's off-peak trips cost, however far they go. */
const OFF_PEAK_CAP_GBP = 16.3;

/** Typical price of a day at a station car park, until someone enters theirs. */
export const DEFAULT_PARKING_GBP = 8;

export interface TravelCost {
  /** Monthly price in GBP, or null when it cannot be worked out. */
  readonly gbp: number | null;
  /** Whether a season ticket or weekly cap may well make it cost less. */
  readonly upTo?: boolean;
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
  // Test each zone once, because a long ride passes many stops in the same one.
  const options = [...new Set(stationZones)].map((zone) =>
    zone.split("/").map(Number),
  );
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

/** Return the adult fare for one journey, or why it has no price. */
export function getRailFareGbp(
  rides: readonly RailRide[],
  offPeak = false,
): number | string {
  const found = getNationalRailFares(rides);
  if (typeof found === "string") return found;
  const fares = found?.fares ?? TFL_FARES;
  const zones = found
    ? found.stops.map((stop) => getFareZone(stop)!)
    : getChargedZones(rides.flatMap((ride) => ride.stops));
  // Always choose the zones by peak fares. Some off-peak fares fall as zones
  // are added, so the cheapest range could include zones the trip never uses.
  const { gbp, low, high } = getCheapestRange(zones, fares.peak);
  // Trips between Heathrow and Zone 1 cost the peak fare all day.
  const peakAllDay =
    low === 1 &&
    rides.some((ride) => ride.stops.some((stop) => stop.startsWith("Heathrow")));
  return offPeak && !peakAllDay ? fares.offPeak[low]![high]! : gbp;
}

/**
 * Price a day return with a railcard for a trip on one National Rail train, or
 * return null when there is none to trust or none could beat pay as you go. The
 * trip can end in Zone 1 or cross it. Tickets are always valid on a direct
 * train, but not on every route with a change, such as from Bickley to London
 * Bridge via Petts Wood.
 */
function getRailcardReturnGbp(
  journeys: readonly { readonly rides: readonly RailRide[] }[],
  railcard: Railcard,
): number | null {
  const [journey, ...others] = journeys;
  if (railcard !== "anytime" || !journey || others.length > 0) return null;
  if (journey.rides.length !== 1) return null;
  const found = getNationalRailFares(journey.rides);
  if (found === null || typeof found === "string") return null;
  const { low, high } = getCheapestRange(
    found.stops.map((stop) => getFareZone(stop)!),
    found.fares.peak,
  );
  // The table covers only trips that use Zone 1. Pay as you go beats the
  // minimum on all the others today, so this matters only if fares change.
  return low === 1 ? (RAILCARD_RETURNS_GBP[high] ?? null) : null;
}

/** Keep only the bus and tram boardings, in minutes, that cost a fare. */
function getPaidBoardings(boardings: readonly number[]): number[] {
  let hopperEnd = -Infinity;
  return [...boardings]
    .sort((a, b) => a - b)
    .filter((mins) => {
      if (mins < hopperEnd) return false;
      hopperEnd = mins + HOPPER_MINS;
      return true;
    });
}

const isMorningPeak = (mins: number) => mins >= 390 && mins < 570;

/** Peak fares apply on weekdays from 06:30 to 09:29 and 16:00 to 18:59. */
const isPeak = (mins: number) =>
  isMorningPeak(mins) || (mins >= 960 && mins < 1140);

/** Note when a fare is charged, as well as how much it is. */
const pay = (gbp: number, offPeak: boolean, start: number): PaidFare => ({
  gbp,
  offPeak,
  morningPeak: isMorningPeak(start),
});

/**
 * Return whether a trip home comes into Zone 1 from outside, so it has no
 * evening peak. It can end on the edge, such as at Vauxhall, if it goes through
 * Zone 1 on the way.
 */
function comesIntoZone1(
  rides: readonly RailRide[],
  work: string,
  home: string,
): boolean {
  return (
    !getFareZone(work)!.startsWith("1") &&
    getFareZone(home)!.startsWith("1") &&
    rides.some((ride) => ride.stops.some((stop) => getFareZone(stop) === "1"))
  );
}

export interface RouteCostOptions extends Partial<TravelOptions> {
  /** When the weekday commute reaches work and leaves it. */
  readonly times?: CommuteTimes;
  /** Whether the legs run from work to home. */
  readonly homebound?: boolean;
  /** Walk between the workplace and its station, which has no leg. */
  readonly officeWalkMins?: number;
}

/**
 * Price one person's commute on a single route for 1 to 5 days a week, using
 * pay as you go, a day return with a railcard or a monthly ticket, whichever is
 * cheapest. Charge peak or off-peak fares by when each trip starts, and assume
 * months of 52/12 weeks.
 */
export function getRouteTravelCost(
  legs: readonly RouteLeg[],
  walkMins: number | undefined,
  {
    officeDays = DEFAULT_OFFICE_DAYS,
    railcard = DEFAULT_RAILCARD,
    times = DEFAULT_COMMUTE_TIMES,
    homebound = false,
    officeWalkMins = 0,
  }: RouteCostOptions = {},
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
  const railJourneys: {
    rides: RailRide[];
    start: number;
    end: number;
    /** Why zone fares do not apply, if they do not. */
    problem?: string;
    /** Fare that replaces them, if there is one. */
    outer?: OuterFare;
  }[] = [];
  let lastRide: RailRide | undefined;
  const busRides: { start: number; end: number }[] = [];
  const highSpeedRides: { start: number; end: number }[] = [];
  // Walks have no departure time, so count back from the first timed ride.
  const firstTimed = legs.findIndex((leg) => leg.departureMins !== undefined);
  const routeStart = legs
    .slice(0, Math.max(0, firstTimed))
    .reduce(
      (start, leg) => start - leg.durationMins,
      legs[firstTimed]?.departureMins ?? 0,
    );
  let mins = routeStart;
  for (const leg of legs) {
    // Use the timetable's times when known, so that waits count.
    const start = leg.departureMins ?? mins;
    mins = start + leg.durationMins;
    if (leg.mode === "bus" || leg.mode === "tram") {
      lastRide = undefined;
      busRides.push({ start, end: mins });
    } else if (hasHighSpeedFare(leg)) {
      highSpeedRides.push({ start, end: mins });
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
      if (!oneFare) railJourneys.push({ rides: [], start, end: mins });
      const journey = railJourneys.at(-1)!;
      journey.rides.push(ride);
      journey.end = mins;
      lastRide = ride;
      for (const stop of ride.stops) {
        const zone = getFareZone(stop);
        // Leave the platform out of a name such as "Woking (Southern)".
        const name = stop.replace(/ \([^()]*\)$/, "");
        const problem =
          zone === undefined
            ? `Zone not known for ${name}`
            : getFareException(leg.mode, name, zone);
        if (problem) journey.problem ??= problem;
      }
    }
  }
  for (const journey of railJourneys) {
    if (!journey.problem) continue;
    const outer = getOuterFare(journey.rides, homebound) ?? journey.problem;
    if (typeof outer === "string") return { gbp: null, note: outer };
    journey.outer = outer;
  }

  const railZones = railJourneys
    .flatMap((journey) => journey.rides)
    .flatMap((ride) =>
      ride.stops.map((stop) => getHomeZone(stop) ?? OUTSIDE_ZONES),
    );
  const paidFor: string[] = (["bus", "tram"] as const).filter((mode) =>
    rides.some((leg) => leg.mode === mode),
  );

  // Work out when each ride starts from the chosen times. The trip in the other
  // direction runs in reverse, so it starts where this one ends.
  const getStarts = ({ start, end }: { start: number; end: number }) => {
    const [toWork, fromWork] = homebound
      ? [end - routeStart, start - routeStart]
      : [mins - start, mins - end];
    return {
      morning: times.morningArriveMins - officeWalkMins - toWork,
      evening: times.eveningDepartMins + officeWalkMins + fromWork,
    };
  };
  if (highSpeedRides.length > 0) {
    // Price the rest as if the high-speed train were a walk of the same length,
    // because it has a fare of its own that no cap or Travelcard covers.
    const rest = legs.map((leg) =>
      hasHighSpeedFare(leg) ? { ...leg, mode: undefined } : leg,
    );
    return addHighSpeedFares(
      getRouteTravelCost(rest, walkMins, {
        officeDays,
        railcard,
        times,
        homebound,
        officeWalkMins,
      }),
      highSpeedRides
        .map(getStarts)
        .flatMap(({ morning, evening }) => [isPeak(morning), isPeak(evening)]),
      officeDays,
      railcard,
    );
  }
  const busStarts = busRides.map(getStarts);
  const busFares = [
    ...getPaidBoardings(busStarts.map((ride) => ride.morning)),
    ...getPaidBoardings(busStarts.map((ride) => ride.evening)),
  ]
    .slice(0, Math.round(BUS_TRAM_DAILY_CAP_GBP / BUS_TRAM_FARE_GBP))
    .map((start) => pay(BUS_TRAM_FARE_GBP, !isPeak(start), start));
  const trainFares: PaidFare[] = [];
  let dailyCap = Infinity;
  let ticket = { gbp: BUS_TRAM_PASS_GBP, note: "Bus & Tram Pass" };
  if (railZones.length > 0) {
    for (const journey of railJourneys) {
      const ends = [
        journey.rides[0]!.stops[0]!,
        journey.rides.at(-1)!.stops.at(-1)!,
      ] as const;
      const [work, home] = homebound ? ends : [ends[1], ends[0]];
      const { morning, evening } = getStarts(journey);
      if (journey.outer) {
        const { peak, offPeak, morningPeak, eveningPeak } = journey.outer;
        for (const [start, hasPeak] of [
          [morning, morningPeak],
          [evening, eveningPeak],
        ] as const) {
          const isDear = hasPeak && isPeak(start);
          trainFares.push(pay(isDear ? peak : offPeak, !isDear, start));
        }
        continue;
      }
      for (const [start, offPeak] of [
        [morning, !isPeak(morning)],
        [
          evening,
          !isPeak(evening) || comesIntoZone1(journey.rides, work, home),
        ],
      ] as const) {
        const gbp = getRailFareGbp(journey.rides, offPeak);
        if (typeof gbp === "string") return { gbp: null, note: gbp };
        trainFares.push(pay(gbp, offPeak, start));
      }
    }
    if (railZones.includes(OUTSIDE_ZONES)) {
      return getOuterTravelCost({
        journeys: railJourneys.map((journey) => journey.rides),
        trainFares,
        busFares,
        officeDays,
        railcard,
      });
    }
    // Any Travelcard covers buses, but trams need at least one of Zones 3-6.
    const card = getCheapestRange(
      paidFor.includes("tram") ? [...railZones, "3/4/5/6"] : railZones,
      TRAVELCARD_GBP,
    );
    const range = getCheapestRange(railZones, TFL_FARES.peak);
    dailyCap = DAILY_CAP_GBP[range.high - 1]!;
    paidFor.unshift(formatZones(range));
    ticket = { gbp: card.gbp, note: `${formatZones(card)} Travelcard` };
  }

  const getMonthly = (dailyGbp: number) => getMonthlyGbp(dailyGbp, officeDays);
  /** Price a month of pay as you go, with daily caps, on one railcard. */
  const getPayAsYouGo = (card: Railcard): number => {
    const fares = [
      ...busFares,
      ...trainFares.map(({ gbp, offPeak }) => ({
        gbp: applyRailcard(gbp, offPeak, card),
        offPeak,
      })),
    ];
    const add = (offPeak: boolean) =>
      fares
        .filter((fare) => fare.offPeak === offPeak)
        .reduce((total, fare) => total + fare.gbp, 0);
    const offPeakCap = Math.min(dailyCap, OFF_PEAK_CAP_GBP);
    const dailyGbp = Math.min(
      add(false) + Math.min(add(true), applyRailcard(offPeakCap, true, card)),
      applyRailcard(dailyCap, false, card),
    );
    return getMonthly(dailyGbp);
  };
  const gbp = getPayAsYouGo(railcard);
  let cheapest =
    gbp < ticket.gbp
      ? { gbp, note: `Pay as you go, ${paidFor.join(" + ")}` }
      : ticket;
  const returnGbp = getRailcardReturnGbp(railJourneys, railcard);
  if (returnGbp !== null) {
    // Buses and trams are paid for separately, up to their own daily cap.
    const busGbp = busFares.reduce((total, fare) => total + fare.gbp, 0);
    const monthlyGbp = getMonthly(returnGbp + busGbp);
    if (monthlyGbp < cheapest.gbp) {
      cheapest = {
        gbp: monthlyGbp,
        note: `Anytime Day Return, ${paidFor.join(" + ")}`,
      };
    }
  }
  if (railcard === "none") return cheapest;
  // Say when the railcard makes no difference, as it often does at peak times.
  const saves = cheapest.gbp < Math.min(getPayAsYouGo("none"), ticket.gbp);
  return {
    gbp: cheapest.gbp,
    note: cheapest.note + (saves ? " with railcard" : " (no railcard saving)"),
  };
}

/** Turn a price for each office day into one for a month of 52/12 weeks. */
const getMonthlyGbp = (dailyGbp: number, officeDays: number) =>
  Math.round(dailyGbp * ((officeDays * 52) / 12) * 100) / 100;

/**
 * Price a month of station parking. Count it once a day for two workplaces, as
 * if they share the car.
 */
const getParkingGbp = ({
  officeDays = DEFAULT_OFFICE_DAYS,
  parkingGbp = DEFAULT_PARKING_GBP,
}: Partial<TravelOptions> = {}) => getMonthlyGbp(parkingGbp, officeDays);

/**
 * Price monthly travel for an area, with parking if anyone drives to the
 * station. An unknown fare stays unknown, as parking alone would look cheap.
 */
export function getTravelCost(
  exp: PricedRoute,
  twoWorkplaces: boolean,
  options?: Omit<RouteCostOptions, "officeWalkMins">,
): TravelCost {
  const fares = getFareCost(exp, twoWorkplaces, options);
  const isDriven = [exp.accessMode, exp.pinAAccessMode, exp.pinBAccessMode]
    .includes("drive");
  const parkingGbp = isDriven ? getParkingGbp(options) : 0;
  if (fares.gbp === null || parkingGbp === 0) return fares;
  return {
    ...fares,
    gbp: fares.gbp + parkingGbp,
    note: `Includes ${formatMonthlyGbp(parkingGbp).replace("/mo", "")} parking. ${fares.note}`,
  };
}

/**
 * Price monthly tickets. With two workplaces, add the cheaper option for each,
 * because the rent and council tax are for the whole home.
 */
function getFareCost(
  exp: PricedRoute,
  twoWorkplaces: boolean,
  options?: Omit<RouteCostOptions, "officeWalkMins">,
): TravelCost {
  const priceA = (walkMins: number | undefined) =>
    getRouteTravelCost(exp.legs, walkMins, {
      ...options,
      officeWalkMins: exp.pinAOfficeWalkMins,
    });
  if (!twoWorkplaces) return priceA(exp.walkMins);
  const a = priceA(exp.pinAWalkMins);
  const b = getRouteTravelCost(exp.pinBLegs ?? [], exp.pinBWalkMins, {
    ...options,
    officeWalkMins: exp.pinBOfficeWalkMins,
  });
  const gbp = addTravelGbp(a.gbp, b.gbp);
  return {
    gbp,
    // Without a sum, travel is left out of the total, so do not mark that.
    upTo: gbp === null ? undefined : a.upTo || b.upTo,
    note: `A: ${a.note} \u00b7 B: ${b.note}`,
  };
}

/** Add two people's travel, or return null if either has no price. */
function addTravelGbp(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b;
}

/**
 * Add up monthly rent, council tax and travel. Return null without a rent or
 * with nothing to add to it, so rent alone is never shown as a total.
 */
export function getMonthlyTotal(
  rentGbp: number,
  councilTaxGbp: number | undefined,
  travelGbp: number | null,
): MonthlyTotal | null {
  const taxGbp = getMonthlyCouncilTaxGbp(councilTaxGbp);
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

/** Return what a total limit leaves for rent, or undefined if not known. */
export const getRentLeft = (
  maxTotalGbp: number | undefined,
  monthlyTaxGbp: number | null,
  travelGbp: number | null,
): number | undefined =>
  maxTotalGbp === undefined || monthlyTaxGbp === null || travelGbp === null
    ? undefined
    : maxTotalGbp - monthlyTaxGbp - travelGbp;

/** Price the route behind every area, once for each different route. */
export function getAreaTravel(
  { h3Indexes, routes, pinA, pinB, drives }: AreaRoutes,
  options: Omit<RouteCostOptions, "officeWalkMins">,
): AreaTravel {
  const prices = routes.map(
    ({ legs, officeWalkMins }) =>
      // Any walk from home will do, as its length does not change the price.
      getRouteTravelCost(legs ?? [], legs ? 0 : undefined, {
        ...options,
        officeWalkMins,
      }),
  );
  const travelGbp = Float64Array.from(pinA, (route, i) => {
    const a = prices[route]!.gbp;
    const gbp = pinB ? addTravelGbp(a, prices[pinB[i]!]!.gbp) : a;
    const parkingGbp = drives.has(h3Indexes[i]!) ? getParkingGbp(options) : 0;
    return (gbp ?? NaN) + parkingGbp;
  });
  const upTo = new Set(
    h3Indexes.filter(
      (_, i) => prices[pinA[i]!]!.upTo || (pinB && prices[pinB[i]!]!.upTo),
    ),
  );
  const routeLines = buildAreaRouteLines({ routes, pinA, pinB });
  return { h3Indexes, travelGbp, upTo, routeLines };
}

/**
 * Work out the total that area details would show for every area. Leave out
 * areas where the rent, council tax or travel is not known, because the parts
 * that are known would look like a cheap total.
 */
export function getAreaTotals(
  cells: readonly HexCommuteCell[],
  travel: AreaTravel,
  figures: AreaFigures,
  rentBedrooms: RentBedroomBand,
): ReadonlyMap<string, number> {
  const rents = new Map(
    cells.map((cell) => [cell.h3Index, getRentForBand(cell, rentBedrooms)]),
  );
  const taxes = new Map(
    figures.h3Indexes.map((h3Index, i) => [
      h3Index,
      figures.councilTaxBandDGbp?.[i],
    ]),
  );
  return new Map(
    travel.h3Indexes.flatMap((h3Index, i) => {
      const travelGbp = travel.travelGbp[i]!;
      const total = getMonthlyTotal(
        rents.get(h3Index) ?? 0,
        taxes.get(h3Index),
        Number.isNaN(travelGbp) ? null : travelGbp,
      );
      return total?.complete ? [[h3Index, total.gbp] as const] : [];
    }),
  );
}

/**
 * Format a monthly price, keeping pence only when there are any. Say "Up to" if
 * it includes travel that a season ticket or weekly cap may make cheaper.
 */
export function formatMonthlyGbp(gbp: number, upTo = false): string {
  const text = gbp.toLocaleString("en-GB", { minimumFractionDigits: 2 });
  return `${upTo ? "Up to " : ""}\u00a3${text.replace(/\.00$/, "")}/mo`;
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
    .map(getHomeZone)
    .find((found) => found !== undefined);
  if (zone === undefined) return null;
  return zone === OUTSIDE_ZONES ? "Outside Zones 1-9" : `Zone ${zone}`;
}
