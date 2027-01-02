import { getFareZone, stationKey } from "./fareZones";
import { usesTflNetwork, type RailRide } from "./nationalRailFares";
import type { TravelCost } from "./monthlyCost";
import data from "./outerFares.json";
import { applyRailcard, type Railcard } from "./railcard";

/*
 * Price trips to and from stations beyond Zone 6, which have fares of their
 * own instead of zone fares. scripts/outer_fares.py reads them from TfL's fare
 * finder into outerFares.json. Run it again when fares change, usually each
 * March, and update the two tables below by hand.
 * Check again by 2027-02-20: fares, caps and day returns beyond Zone 6
 */

/** Station in outerFares.json. Each price is text such as "13.5/10 am ampm". */
interface StationData {
  /** Station names by the price of getting there on National Rail. */
  readonly trains?: Readonly<Record<string, string>>;
  /** The same, but only for one train, as other routes cost more or less. */
  readonly direct?: Readonly<Record<string, string>>;
  /** Price through central London to the Tube in most of Zone 1. */
  readonly tubeZone1?: string;
  /** Some other Tube stations by price, also through central London. */
  readonly tubeStations?: Readonly<Record<string, string>>;
  /** Whether trips to the Tube in Zone 1 cost the same on every route. */
  readonly anyRoute?: boolean;
  /** Price through central London to the Elizabeth line at Canary Wharf. */
  readonly canaryWharf?: string;
}

/** Adult pay as you go fare in GBP for one trip, the same in both directions. */
interface StationFare {
  readonly peak: number;
  readonly offPeak: number;
  /** Peaks for trips away from the outer station: am, pm, ampm or never. */
  readonly away: string;
  /** The same, for trips back to it. */
  readonly home: string;
}

/** The same fare for a commute, which has one trip at each end of the day. */
export interface OuterFare {
  readonly peak: number;
  readonly offPeak: number;
  readonly morningPeak: boolean;
  readonly eveningPeak: boolean;
}

const splitNames = (names: string) =>
  names.split(";").map((name) => stationKey(name.trim()));

interface OuterCaps {
  readonly peak: number;
  readonly offPeak: number;
  /** Most that Monday to Sunday costs. */
  readonly weekly: number;
  /** Highest zone that the caps cover. */
  readonly zones: number;
  /** Lowest zone, if it is not Zone 1. */
  readonly lowestZone?: number;
  /** Monthly Travelcard for the same zones, where TfL sells one. */
  readonly travelcard?: number;
  /** Cheaper prices for trips that stay out of Zone 1. */
  readonly outsideZone1?: Partial<OuterCaps>;
  /** Mark stations that take contactless but not Oyster, so no railcards. */
  readonly contactlessOnly?: true;
}

const caps = (
  peak: number,
  offPeak: number,
  weekly: number,
  zones = 6,
  others: Partial<OuterCaps> = {},
): OuterCaps => ({ peak, offPeak, weekly, zones, ...others });

const contactlessOnly = true;

/**
 * Caps in GBP for days and weeks that include one of these stations. Oyster
 * works at all of them unless marked, and at no other station outside the
 * zones. National Rail lists caps for the rest, but does not allow copying:
 * https://www.nationalrail.co.uk/tickets-railcards-and-offers/buying-a-ticket/pay-as-you-go-with-contactless/pay-as-you-go-with-contactless-caps/
 *
 * Source: https://content.tfl.gov.uk/national-rail-adult-fares.pdf ("Adult rate
 * prices beyond Zone 9 2026"), read on 30 December 2026.
 */
const CAPS_BY_STATION: ReadonlyMap<string, OuterCaps> = new Map(
  (
    [
      [
        "Broxbourne; Hertford East; Ware; St Margarets (Herts); Rye House",
        caps(32.3, 24.5, 122, 8, {
          travelcard: 468.5,
          outsideZone1: { lowestZone: 2, weekly: 95.8, travelcard: 367.9 },
        }),
      ],
      ["Gatwick Airport", caps(40.8, 24.1, 129.4)],
      ["Horley; Salfords; Earlswood; Redhill", caps(36, 20, 113.4)],
      ["Merstham", caps(35.9, 20, 106.2)],
      ["Epsom", caps(27.8, 18, 92.6)],
      ["Cuffley", caps(26.2, 19.3, 100.8)],
      ["Bayford", caps(29.7, 23.5, 113.2)],
      ["Hertford North", caps(31, 23.9, 124.2)],
      [
        "Ockendon; Chafford Hundred; Purfleet; Grays",
        caps(32.3, 24.1, 117),
      ],
      ["Radlett", caps(31.9, 20.9, 109.8)],
      ["Potters Bar", caps(30.8, 19.4, 102.4)],
      ["Watford Junction", caps(32.3, 24.1, 117, 8, { travelcard: 449.3 })],
      ["Shenfield", caps(40, 26.8, 138.9, 9, { travelcard: 533.4 })],
      ["Iver", caps(27.1, 20.4, 91.5, 6, { contactlessOnly })],
      ["Langley", caps(30.2, 21.7, 97.9, 6, { contactlessOnly })],
      ["Slough", caps(31.2, 22.4, 113.4, 6, { contactlessOnly })],
      ["Burnham", caps(34.5, 23.5, 119.1, 6, { contactlessOnly })],
      ["Taplow", caps(37.7, 24.9, 125, 6, { contactlessOnly })],
      ["Maidenhead", caps(39.5, 25.6, 128.8, 6, { contactlessOnly })],
      ["Twyford", caps(46.2, 30.3, 146.3, 6, { contactlessOnly })],
      ["Reading", caps(71.3, 37.2, 177.8, 6, { contactlessOnly })],
    ] as const
  ).flatMap(([names, prices]) =>
    splitNames(names).map((name) => [name, prices] as const),
  ),
);

/**
 * Anytime Day Return prices in GBP with a third off, for one direct train
 * between exactly these stations. The 16-25, 26-30 and Veterans railcards cut
 * these tickets at peak times, and so does the Disabled Persons Railcard. There
 * is no free list of ticket prices that may be reused, so add towns by hand.
 *
 * Source: https://www.brfares.com, looked up one at a time on 30 December 2026.
 * Without a railcard, they cost about the same as contactless both ways.
 */
const RAILCARD_RETURNS_GBP: Readonly<
  Record<string, Readonly<Record<string, number>>>
> = {
  hatfield: {
    kingscross: 14.85,
    stpancras: 16.15,
    citythameslink: 16.15,
    blackfriars: 16.15,
    londonbridge: 16.15,
  },
  stalbanscity: { stpancras: 18.1 },
  welwyngardencity: {
    kingscross: 15.35,
    stpancras: 16.7,
    citythameslink: 16.7,
    blackfriars: 16.7,
    londonbridge: 16.7,
  },
};

function parseFare(text: string): StationFare {
  const [prices, away, home] = text.split(" ") as [string, string, string];
  const [peak, offPeak] = prices.split("/").map(Number) as [number, number];
  return { peak, offPeak, away, home };
}

const parseStations = (prices: Readonly<Record<string, string>> = {}) =>
  new Map(
    Object.entries(prices).flatMap(([price, names]) =>
      splitNames(names).map((name) => [name, parseFare(price)] as const),
    ),
  );

interface ParsedStation {
  readonly trains: ReadonlyMap<string, StationFare>;
  readonly direct: ReadonlyMap<string, StationFare>;
  readonly tubeZone1: StationFare | undefined;
  readonly tubeStations: ReadonlyMap<string, StationFare>;
  readonly anyRoute: boolean;
  readonly canaryWharf: StationFare | undefined;
}

let rawStationsByKey: ReadonlyMap<string, StationData> | undefined;
let parsedStations: Map<string, ParsedStation> | undefined;
let noContactlessSet: ReadonlySet<string> | undefined;

function getRawStations(): ReadonlyMap<string, StationData> {
  if (!rawStationsByKey) {
    const map = new Map<string, StationData>();
    for (const [name, station] of Object.entries<StationData>(data.stations)) {
      map.set(stationKey(name), station);
    }
    rawStationsByKey = map;
  }
  return rawStationsByKey;
}

function getStation(key: string): ParsedStation | undefined {
  parsedStations ??= new Map();
  let parsed = parsedStations.get(key);
  if (parsed) return parsed;
  const station = getRawStations().get(key);
  if (!station) return undefined;
  parsed = {
    trains: parseStations(station.trains),
    direct: parseStations(station.direct),
    tubeZone1: station.tubeZone1 ? parseFare(station.tubeZone1) : undefined,
    tubeStations: parseStations(station.tubeStations),
    anyRoute: station.anyRoute ?? false,
    canaryWharf: station.canaryWharf
      ? parseFare(station.canaryWharf)
      : undefined,
  };
  parsedStations.set(key, parsed);
  return parsed;
}

function getNoContactless(): ReadonlySet<string> {
  noContactlessSet ??= new Set(splitNames(data.noContactless));
  return noContactlessSet;
}

/**
 * Tube stations in Zone 1 that can cost less than the others, because of
 * National Rail stations beside them. Some have prices in tubeStations.
 */
const CITY_STATIONS: ReadonlySet<string> = new Set(
  splitNames(
    "Barbican; Farringdon; Liverpool Street; Moorgate; Old Street; Southwark",
  ),
);

/** Mark stations that are outside the numbered fare zones. */
export const OUTSIDE_ZONES = "outside";

/** Return a station's zone, counting those with outer fares as outside. */
export function getHomeZone(stop: string): string | undefined {
  const zone = getFareZone(stop);
  if (zone !== undefined || stop.endsWith(" (Bus)")) return zone;
  const key = stationKey(stop);
  return getRawStations().has(key) || getNoContactless().has(key)
    ? OUTSIDE_ZONES
    : undefined;
}

/** Tell King's Cross from St Pancras, which share a name but not fares. */
function getGateKey(ride: RailRide, stop: string): string {
  const key = stationKey(stop);
  if (key !== "kingscrossstpancras" || ride.mode !== "national_rail") return key;
  return ride.routeName.startsWith("Thameslink") ? "stpancras" : "kingscross";
}

function getFareFrom(rides: readonly RailRide[]): StationFare | undefined {
  const first = rides[0]!;
  const last = rides.at(-1)!;
  const station = getStation(stationKey(first.stops[0]!));
  if (!station) return undefined;
  const end = last.stops.at(-1)!;
  const onTube = rides.map(
    (ride, index) => index > 0 && usesTflNetwork(ride),
  );
  if (!onTube.includes(true)) {
    const to = getGateKey(last, end);
    return (
      station.trains.get(to) ??
      (rides.length === 1 ? station.direct.get(to) : undefined)
    );
  }
  // TfL prices trips that go back to National Rail by their exact route.
  const change = onTube.indexOf(true);
  if (onTube.slice(change).includes(false)) return undefined;
  // Changing to the Tube further out can be cheaper, so only use the price
  // through central London for a change there, unless every route costs it.
  const changesInZone1 = getFareZone(rides[change - 1]!.stops.at(-1)!) === "1";
  if (last.mode === "elizabeth" && stationKey(end) === "canarywharf") {
    // The Elizabeth line has its own gates there, so the Tube's price can
    // differ, and so can this one after riding the Tube too.
    return changesInZone1 && change === rides.length - 1
      ? station.canaryWharf
      : undefined;
  }
  if (changesInZone1 && last.mode === "tube") {
    const fare = station.tubeStations.get(stationKey(end));
    if (fare) return fare;
  }
  // Fares further out often change by station, so only Zone 1 has one price.
  return getFareZone(end) === "1" &&
    !CITY_STATIONS.has(stationKey(end)) &&
    (changesInZone1 || station.anyRoute)
    ? station.tubeZone1
    : undefined;
}

/** Leave the platform and county out of a name such as "Hatfield (Herts)". */
const getName = (stop: string) => stop.replace(/(\s*\([^()]*\))+$/, "");

const reverse = (rides: readonly RailRide[]): RailRide[] =>
  rides
    .map((ride) => ({ ...ride, stops: [...ride.stops].reverse() }))
    .reverse();

/**
 * Price one journey that starts or ends at a station with fares of its own, or
 * say why there is no price. Return null if neither end is such a station.
 */
export function getOuterFare(
  rides: readonly RailRide[],
  homebound: boolean,
): OuterFare | string | null {
  const ends = getEnds(rides);
  const noContactless = getNoContactless();
  const closed = ends.find((stop) => noContactless.has(stationKey(stop)));
  if (closed) return `Fare not known, as ${getName(closed)} has no contactless`;
  const rawStations = getRawStations();
  if (!ends.some((stop) => rawStations.has(stationKey(stop)))) return null;
  const outward = getFareFrom(rides);
  const fare = outward ?? getFareFrom(reverse(rides));
  if (!fare) return `Fare not known for this route to ${getName(ends[1]!)}`;
  // The evening trip goes back to the outer station if the morning one left it.
  const leavesInMorning = (outward !== undefined) !== homebound;
  const [morning, evening] = leavesInMorning
    ? [fare.away, fare.home]
    : [fare.home, fare.away];
  return {
    peak: fare.peak,
    offPeak: fare.offPeak,
    morningPeak: morning.includes("am"),
    eveningPeak: evening.includes("pm"),
  };
}

const getEnds = (rides: readonly RailRide[]) =>
  [rides[0]!.stops[0]!, rides.at(-1)!.stops.at(-1)!] as const;

const reachesZones = (rides: readonly RailRide[]) =>
  getEnds(rides).some((stop) => getHomeZone(stop) !== OUTSIDE_ZONES);

/** Find the caps for a day's journeys, if they are known and cover them all. */
function getCaps(
  journeys: readonly (readonly RailRide[])[],
): OuterCaps | undefined {
  const outside = new Set<string>();
  let highestZone = 0;
  for (const rides of journeys) {
    for (const stop of getEnds(rides)) {
      const zone = getHomeZone(stop);
      if (zone === OUTSIDE_ZONES) outside.add(stationKey(stop));
      else highestZone = Math.max(highestZone, parseInt(zone!, 10));
    }
  }
  const found = CAPS_BY_STATION.get([...outside][0]!);
  // Caps cover trips between one outer station and London, not between two.
  if (!found || outside.size !== 1 || highestZone > found.zones) {
    return undefined;
  }
  const usesZone1 = journeys
    .flat()
    .some((ride) => ride.stops.some((stop) => getFareZone(stop)?.[0] === "1"));
  return usesZone1 ? found : { ...found, ...found.outsideZone1 };
}

/**
 * Price an Anytime Day Return with a railcard, or return null if its price is
 * not known. Tickets are always valid on a direct train, but not on every route
 * with a change.
 */
function getReturnGbp(
  journeys: readonly (readonly RailRide[])[],
  railcard: Railcard,
): number | null {
  const [ride, ...others] = journeys.flat();
  if (!ride || others.length > 0 || ride.mode !== "national_rail") return null;
  // Senior and Gold cards do not cut tickets in the morning peak.
  if (railcard !== "anytime" && railcard !== "disabled") return null;
  const [a, b] = [ride.stops[0]!, ride.stops.at(-1)!].map((stop) =>
    getGateKey(ride, stop),
  ) as [string, string];
  return RAILCARD_RETURNS_GBP[a]?.[b] ?? RAILCARD_RETURNS_GBP[b]?.[a] ?? null;
}

/** One fare that a day's travel is charged. */
export interface PaidFare {
  readonly gbp: number;
  /** Whether it is the off-peak fare. */
  readonly offPeak: boolean;
  /** Whether the trip starts too early for the off-peak daily cap. */
  readonly morningPeak: boolean;
}

/**
 * Price a month of travel to or from a station outside the zones by pay as you
 * go, a Travelcard or a day return with a railcard, whichever is cheapest. Say
 * what else may cost less, because season ticket prices are not known.
 */
export function getOuterTravelCost({
  journeys,
  trainFares,
  busFares,
  officeDays,
  railcard,
}: {
  readonly journeys: readonly (readonly RailRide[])[];
  /** Fares to work and then home, for each journey in turn. */
  readonly trainFares: readonly PaidFare[];
  readonly busFares: readonly PaidFare[];
  readonly officeDays: number;
  readonly railcard: Railcard;
}): TravelCost {
  const found = getCaps(journeys);
  // Contactless takes no railcards, and most stations here do not take Oyster.
  const oyster = found !== undefined && !found.contactlessOnly;
  const plusBus = busFares.length > 0 ? " + bus" : "";
  const getMonthly = (weeklyGbp: number) =>
    Math.round(((weeklyGbp * 52) / 12) * 100) / 100;
  const sum = (fares: readonly { readonly gbp: number }[]) =>
    fares.reduce((total, { gbp }) => total + gbp, 0);

  const getPayAsYouGo = (card: Railcard): TravelCost & { gbp: number } => {
    const paid = trainFares.map(({ gbp, offPeak, morningPeak }) => ({
      gbp: applyRailcard(gbp, offPeak, card),
      morningPeak,
    }));
    const fares = [...paid, ...busFares];
    // The off-peak cap covers trips at any time from 09:30, even if they are
    // charged the evening peak fare.
    const cappedGbp = Math.min(
      sum(fares.filter((fare) => !fare.morningPeak)),
      applyRailcard(found?.offPeak ?? Infinity, true, card),
    );
    const dailyGbp = Math.min(
      sum(fares.filter((fare) => fare.morningPeak)) + cappedGbp,
      applyRailcard(found?.peak ?? Infinity, false, card),
    );
    const weeklyGbp = dailyGbp * officeDays;
    const capped = weeklyGbp > (found?.weekly ?? Infinity);
    // Leave room for rounding, as these add the same fares in another order.
    const dailyCapped = sum(fares) - dailyGbp > 0.001;
    const cap = capped ? "weekly" : dailyCapped ? "daily" : null;
    const [there, back] = [0, 1].map(
      (trip) => `\u00a3${sum(paid.filter((_, i) => i % 2 === trip)).toFixed(2)}`,
    );
    // Show the price of each trip, so that it is not taken for a return.
    const trips =
      there === back ? `${there} each way` : `${there} there, ${back} back`;
    return {
      gbp: getMonthly(capped ? found!.weekly : weeklyGbp),
      upTo: capped,
      note: `${oyster ? "Pay as you go" : "Contactless"}, ${trips}${plusBus}${cap ? `, up to the ${cap} cap` : ""}`,
    };
  };

  let cheapest = getPayAsYouGo(oyster ? railcard : "none");
  if (oyster && railcard !== "none") {
    const saves = cheapest.gbp < getPayAsYouGo("none").gbp;
    cheapest = {
      ...cheapest,
      note: cheapest.note + (saves ? " with railcard" : " (no railcard saving)"),
    };
  }
  if (found?.travelcard !== undefined && found.travelcard <= cheapest.gbp) {
    cheapest = {
      gbp: found.travelcard,
      note: `Monthly Travelcard to Zones ${found.lowestZone ?? 1}-${found.zones}`,
    };
  }
  const returnGbp = getReturnGbp(journeys, railcard);
  const returnMonthlyGbp =
    returnGbp === null
      ? Infinity
      : getMonthly((returnGbp + sum(busFares)) * officeDays);
  const usesReturn = returnMonthlyGbp < cheapest.gbp;
  if (usesReturn) {
    cheapest = {
      gbp: returnMonthlyGbp,
      note: `Anytime Day Return with railcard, \u00a3${returnGbp!.toFixed(2)} a day${plusBus}`,
    };
  }
  // Season tickets, which have no free list of prices, and weekly caps start to
  // matter at four days, or sooner for a price that has reached its weekly cap.
  // Caps are only for trips to London, and cost more than a week of day returns
  // with a railcard.
  const upTo = officeDays >= 4 || cheapest.upTo === true;
  const missesCap =
    upTo && !found && !usesReturn && journeys.some(reachesZones);
  // One day a week is too few for a season ticket to cost less.
  const others = [
    ...(officeDays >= 2 ? ["season ticket"] : []),
    ...(railcard === "none" || returnGbp !== null
      ? []
      : ["day return with a railcard"]),
  ].join(" or ");
  return {
    gbp: cheapest.gbp,
    upTo,
    note: `${missesCap ? "Weekly cap not included, so you will often pay less. " : ""}${cheapest.note}${others && `. A ${others} may cost less`}`,
  };
}
