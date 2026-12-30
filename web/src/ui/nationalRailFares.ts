import type { TransitMode } from "../worker/types";
import { getFareZone, stationKey } from "./fareZones";

/** Prices in GBP by lowest then highest zone, so [1][3] covers Zones 1-3. */
export type PricesByZone = Readonly<
  Record<number, Readonly<Record<number, number>>>
>;

/** Prices for one kind of journey, by when it starts. */
export interface Fares {
  readonly peak: PricesByZone;
  readonly offPeak: PricesByZone;
}

/**
 * Adult pay as you go fares in GBP for one journey that uses only National
 * Rail, or National Rail and the Overground.
 *
 * Source: "TOC fares" in Table A1 of TfL's advice for Mayor's decision MD3464,
 * in force from 1 March 2026 and read on 30 December 2026:
 * https://www.london.gov.uk/media/111831/download
 * Update them with the TfL prices in monthlyCost.ts, usually each March.
 * Check again by 2027-02-20: National Rail fares and railcard day returns
 */
export const NATIONAL_RAIL_FARES: Fares = {
  peak: {
    1: { 1: 3.7, 2: 3.9, 3: 4.6, 4: 5.3, 5: 6.6, 6: 8.5 },
    2: { 2: 3, 3: 3.6, 4: 4, 5: 4.8, 6: 5.5 },
    3: { 3: 3, 4: 3.6, 5: 4, 6: 4.8 },
    4: { 4: 3, 5: 3.6, 6: 4 },
    5: { 5: 3, 6: 3.6 },
    6: { 6: 3 },
  },
  offPeak: {
    1: { 1: 3, 2: 3.2, 3: 3.7, 4: 4, 5: 4.4, 6: 5.2 },
    2: { 2: 2.7, 3: 3, 4: 3.2, 5: 3.7, 6: 3.9 },
    3: { 3: 2.7, 4: 3, 5: 3.2, 6: 3.7 },
    4: { 4: 2.7, 5: 3, 6: 3.2 },
    5: { 5: 2.7, 6: 3 },
    6: { 6: 2.7 },
  },
};

/**
 * Fares for one journey that joins National Rail with the Tube, the DLR or the
 * Elizabeth line through central London. Only trips that use Zone 1 cost more.
 *
 * Source: "Through fares" in the same table.
 */
export const THROUGH_FARES: Fares = {
  peak: {
    ...NATIONAL_RAIL_FARES.peak,
    1: { 1: 5.5, 2: 5.9, 3: 6.6, 4: 7.3, 5: 8.8, 6: 10.4 },
  },
  offPeak: {
    ...NATIONAL_RAIL_FARES.offPeak,
    1: { 1: 4.8, 2: 5.1, 3: 5.4, 4: 5.9, 5: 6.3, 6: 7 },
  },
};

/**
 * Whole fares by the train's zones when the change to the Tube is on the edge
 * of Zone 1 and the rest of the trip stays in Zone 1. TfL's table leaves these
 * out, but its fare finder gave them for every pair checked on 30 December
 * 2026, such as 7.70 from East Croydon to Oxford Circus via Vauxhall.
 */
const ZONE_1_EDGE_FARES: Fares = {
  peak: { 2: { 2: 5.9, 3: 6.5, 4: 6.9, 5: 7.7, 6: 8.4 } },
  offPeak: { 2: { 2: 5.1, 3: 5.4, 4: 5.9, 5: 6.3, 6: 6.7 } },
};

const stations = (names: string) => new Set(names.split(";").map(stationKey));

const ZONE_1_EDGE = stations(
  "Battersea Park; Battersea Power Station; Elephant & Castle; Queenstown Road; Vauxhall",
);

/**
 * National Rail operators with their own fares in London. Any operator missing
 * from both lists gets no price, so a new name cannot show a wrong one.
 */
const NATIONAL_RAIL_OPERATORS: ReadonlySet<string> = new Set([
  "Great Northern",
  "South Western Railway",
  "Southeastern",
  // Only within Kent, as highSpeedFares.ts prices the rest.
  "Southeastern High Speed",
  "Southern",
  "Thameslink",
]);

/**
 * Operators that charge TfL's fares on every line inside Zones 1-6.
 *
 * Source: section 2.6 of TfL's "Book 1 Fares and Tickets", March 2025, checked
 * against its fare finder on 30 December 2026:
 * https://foi.tfl.gov.uk/FOI-3904-2425/Book%201%20Fares%20and%20Tickets%20-%20March%202025_Redacted.pdf
 */
const TFL_FARE_OPERATORS: ReadonlySet<string> = new Set([
  "c2c",
  "Chiltern",
  "Great Western Railway",
  "Greater Anglia",
  "London Northwestern",
]);

/**
 * Lines where the other operators charge TfL's fares too, from the same pages.
 * The Peckham line isn't listed there, but TfL's fare finder charged its fares
 * on 30 December 2026. The whole ride must stay on one line.
 */
const TFL_FARE_LINES = [
  `Finsbury Park; Drayton Park; Highbury & Islington; Essex Road; Old Street;
  Moorgate; King's Cross St Pancras; West Hampstead Thameslink; Kentish Town;
  Farringdon; City Thameslink; Blackfriars; Elephant & Castle; London Bridge`,
  `Clapham Junction; Imperial Wharf; West Brompton; Kensington; Shepherd's Bush;
  Wembley Central; Harrow & Wealdstone`,
  `New Cross Gate; Brockley; Honor Oak Park; Forest Hill; Sydenham; Penge West;
  Anerley; Norwood Junction; West Croydon; Crystal Palace`,
  "Queens Road Peckham; Peckham Rye; Denmark Hill",
].map(stations);

/** Elizabeth line stations that count as TfL's network, not National Rail. */
const CENTRAL_ELIZABETH = stations(
  `Bond Street; Tottenham Court Road; Farringdon; Liverpool Street; Whitechapel;
  Canary Wharf; Custom House; Woolwich; Abbey Wood`,
);

/**
 * National Rail trips between these outer and central stations cost TfL's own,
 * lower fare. Tube, DLR or Elizabeth line trains link them too and share the
 * gates, so TfL cannot see which trains were used.
 */
const SHARED_OUTER = stations(
  "Abbey Wood; Greenwich; Wimbledon; Woolwich Arsenal",
);
const SHARED_CENTRAL = stations(
  "Farringdon; Kentish Town; King's Cross St Pancras; West Hampstead Thameslink",
);

/**
 * Changing to the Tube at the first set of stations for a trip that ends at one
 * of the second costs no more than staying on National Rail.
 */
const CITY_CHANGES = stations(
  `Abbey Wood; Finsbury Park; Highbury & Islington; Moorgate; Farringdon;
  Kentish Town; King's Cross St Pancras; West Hampstead Thameslink`,
);
const CITY_ENDS = stations(
  "Barbican; Farringdon; Liverpool Street; Moorgate; Old Street",
);
const GREAT_NORTHERN_CHANGES = stations("Finsbury Park; Highbury & Islington");

/**
 * Changes here never pass through gates. On a trip from one of the outer
 * stations above, TfL may charge its own lower fare instead.
 */
const UNSEEN_CHANGES = stations(
  "Abbey Wood; Farringdon; Greenwich; Kentish Town",
);

/** The only stations where a mixed trip outside Zone 1 has a reliable fare. */
const DOCKLANDS = stations("Canary Wharf; Heron Quays");

const UNCONFIRMED = "Fare not confirmed for this mix of National Rail and TfL";

/**
 * Anytime Day Return prices in GBP into or across Zone 1 with a 16-25, 26-30 or Veterans
 * railcard, by the highest zone the trip is charged for. These railcards cut
 * tickets at peak times too, but not below 12 pounds before 10:00, which is
 * what the Zone 5 ticket costs. Leave out the nearer zones, as pay as you go
 * costs less than that minimum. The 16-25 and Veterans railcards have no
 * minimum in July and August, but use it all year. Update them with the fares
 * above, and check the minimum too.
 *
 * Source: https://www.brfares.com (15.30 and 18.50 without a railcard), the
 * same for all 12 stations checked on 30 December 2026. The minimum is in
 * https://www.railcard.co.uk/26-30-railcard/terms-and-conditions/
 */
export const RAILCARD_RETURNS_GBP: Readonly<Record<number, number>> = { 5: 12, 6: 12.3 };

/** One ride on a Tube, DLR, Overground, Elizabeth line or National Rail train. */
export interface RailRide {
  readonly mode: TransitMode;
  readonly routeName: string;
  /** Every stop from boarding to leaving. */
  readonly stops: readonly string[];
}

/** Read the operator from a route such as "Southern to Victoria". */
const getOperator = (ride: RailRide) => ride.routeName.split(" to ")[0]!;

/** Return why a National Rail ride has no zone fare, or null otherwise. */
export function getNationalRailException(ride: RailRide): string | null {
  if (ride.mode !== "national_rail") return null;
  const operator = getOperator(ride);
  if (operator === "Heathrow Express" || operator === "Gatwick Express") {
    return `Special fares apply on the ${operator}`;
  }
  // Older snapshots don't tell high-speed trains apart, but only they stop here.
  if (
    operator === "Southeastern" &&
    ride.stops.some((stop) => stationKey(stop) === "stratfordinternational")
  ) {
    return "Special fares apply on high-speed trains";
  }
  return NATIONAL_RAIL_OPERATORS.has(operator) ||
    TFL_FARE_OPERATORS.has(operator)
    ? null
    : `Fares not confirmed for ${operator}`;
}

function usesNationalRailFares(ride: RailRide): boolean {
  return (
    ride.mode === "national_rail" &&
    !TFL_FARE_OPERATORS.has(getOperator(ride)) &&
    !TFL_FARE_LINES.some((line) =>
      ride.stops.every((stop) => line.has(stationKey(stop))),
    )
  );
}

/** Return whether a ride counts as TfL's network rather than National Rail. */
export function usesTflNetwork({ mode, stops }: RailRide): boolean {
  return (
    mode === "tube" ||
    mode === "dlr" ||
    (mode === "elizabeth" &&
      stops.some((stop) => CENTRAL_ELIZABETH.has(stationKey(stop))))
  );
}

/**
 * Leave out stops further from the centre than both ends, such as Sutton on a
 * loop train from Sutton Common, because TfL only sees the two ends.
 */
function getChargedStops(rides: readonly RailRide[]): string[] {
  const zones = (stop: string) => getFareZone(stop)!.split("/").map(Number);
  const stops = rides.flatMap((ride) => ride.stops);
  const outermost = Math.max(...zones(stops[0]!), ...zones(stops.at(-1)!));
  return stops.filter((stop) => zones(stop)[0]! <= outermost);
}

/** Fares for a journey, and the stops whose zones to look up in them. */
export interface NationalRailFares {
  readonly fares: Fares;
  readonly stops: readonly string[];
}

/**
 * Choose the fares for one journey. Return null when TfL's own fares apply, or
 * the reason when there is no price to trust. TfL publishes these rules only
 * through its fare finder, so each one was checked there on 30 December 2026.
 */
export function getNationalRailFares(
  rides: readonly RailRide[],
): NationalRailFares | string | null {
  if (!rides.some(usesNationalRailFares)) return null;
  const stops = getChargedStops(rides);
  const ends = [stops[0]!, stops.at(-1)!].map(stationKey);
  const endsIn = (names: ReadonlySet<string>) =>
    ends.some((end) => names.has(end));
  const nationalRail = { fares: NATIONAL_RAIL_FARES, stops };
  if (!rides.some(usesTflNetwork)) {
    return endsIn(SHARED_OUTER) && endsIn(SHARED_CENTRAL) ? null : nationalRail;
  }

  const onTrains = rides.filter((ride) => !usesTflNetwork(ride));
  const onTube = rides.filter(usesTflNetwork);
  const trainStops = getChargedStops(onTrains);
  const tubeZones = onTube
    .flatMap((ride) => ride.stops)
    .map((stop) => getFareZone(stop)!);
  // Name each change between the two networks by its National Rail station.
  const changes = rides.slice(1).flatMap((ride, index) => {
    const last = rides[index]!;
    if (usesTflNetwork(ride) === usesTflNetwork(last)) return [];
    return stationKey(
      usesTflNetwork(ride) ? last.stops.at(-1)! : ride.stops[0]!,
    );
  });
  const changesAt = (names: ReadonlySet<string>) =>
    changes.length === 1 && names.has(changes[0]!);

  // TfL cannot see these changes, so it may charge less than for this route.
  if (
    endsIn(SHARED_OUTER) &&
    changes.some((name) => UNSEEN_CHANGES.has(name))
  ) {
    return UNCONFIRMED;
  }
  if (stops.every((stop) => getFareZone(stop) !== "1")) {
    return endsIn(DOCKLANDS) ? nationalRail : UNCONFIRMED;
  }
  const tubeEnd = usesTflNetwork(rides[0]!) ? ends[0]! : ends[1]!;
  if (
    (changesAt(CITY_CHANGES) && CITY_ENDS.has(tubeEnd)) ||
    (changesAt(GREAT_NORTHERN_CHANGES) && tubeEnd === "kingscrossstpancras")
  ) {
    return nationalRail;
  }
  // It cannot see these either, wherever the trip starts.
  const passesBlackfriars = trainStops.map(stationKey).includes("blackfriars");
  if (
    changes.includes("greenwich") ||
    (changes.includes("farringdon") &&
      passesBlackfriars &&
      !getFareZone(tubeEnd)!.startsWith("1"))
  ) {
    return UNCONFIRMED;
  }
  if (
    changesAt(ZONE_1_EDGE) &&
    trainStops.every((stop) => getFareZone(stop) !== "1") &&
    tubeZones.every((zone) => zone.startsWith("1"))
  ) {
    return { fares: ZONE_1_EDGE_FARES, stops: trainStops };
  }
  return { fares: THROUGH_FARES, stops };
}
