import type { Step } from "../map/figureScales";
import type { HexGeometryBatch } from "../shared/h3";
import type { CouncilTaxBand } from "../state/councilTax";
import type { TravelOptions } from "../ui/travelMenus";
import type { AreaPlaces } from "./areaPlaces";
import type { NearStations } from "./nearStations";
import type { RentTrend } from "./rentTrends";
import type { RideFigures, RidesRequest, RideTimingArgs } from "./rideTiming";
import type { TransitNetworkOverlay } from "./transitNetwork";

export type { TransitNetworkOverlay } from "./transitNetwork";

export type ReliabilityMode = "scheduled" | "p50" | "p90";

export type EngineSource = "wasm" | "demo";

export type TransitMode =
  | "national_rail"
  | "tube"
  | "elizabeth"
  | "overground"
  | "dlr"
  | "bus"
  | "tram"
  | "river_bus";

export const RELIABILITY_MODES: readonly ReliabilityMode[] = [
  "scheduled",
  "p50",
  "p90",
] as const;

/** Weekday trip to show. */
export type WeekdayTrip = "morning" | "evening";

export const WEEKDAY_TRIPS: readonly WeekdayTrip[] = [
  "morning",
  "evening",
] as const;

/** How fast the user walks, set against the speed behind the walking data. */
export const WALK_SPEED_OPTIONS = ["slower", "normal", "faster"] as const;
export type WalkSpeed = (typeof WALK_SPEED_OPTIONS)[number];

/** Ways to get to the station, in the order that names and ties go by. */
export const ACCESS_WAYS = ["walk", "cycle", "drive"] as const;
export type ResolvedAccessMode = (typeof ACCESS_WAYS)[number];

/** Every mix of them, in the order that router-wasm numbers them. */
export const ACCESS_MODES = [
  "walk",
  "cycle",
  "walk,cycle",
  "walk,drive",
  "drive",
  "cycle,drive",
  "walk,cycle,drive",
] as const;
export type AccessMode = (typeof ACCESS_MODES)[number];

/** List the ways in a mix. */
export function waysIn(mode: AccessMode): readonly ResolvedAccessMode[] {
  return ACCESS_WAYS.filter((way) => mode.includes(way));
}

/** Return whether a mix includes this way. */
export function hasWay(mode: AccessMode, way: ResolvedAccessMode): boolean {
  return mode.includes(way);
}

/** Keep the ways in a mix that pass a check, or walk if none do. */
export function filterWays(
  mode: AccessMode,
  keep: (way: ResolvedAccessMode) => boolean,
): AccessMode {
  return (waysIn(mode).filter(keep).join(",") || "walk") as AccessMode;
}

/** Leave out driving, for a trip where nobody has their car. */
export function withoutDriving(mode: AccessMode): AccessMode {
  return filterWays(mode, (way) => way !== "drive");
}

const OR_LIST = new Intl.ListFormat("en-GB", { type: "disjunction" });

/** Name the ways in a mix, such as "walk, cycle or drive". */
export function nameWays(mode: AccessMode): string {
  return OR_LIST.format(waysIn(mode));
}

export const DEFAULT_ACCESS_MODE: AccessMode = "walk";

export const MIN_ACCESS_MINS = 5;

export const MAX_ACCESS_MINS = 45;

export const DEFAULT_MAX_ACCESS_MINS = 30;

/** Longest time to a station by each way, where its data stops. */
const MAX_MINS_BY_WAY = { walk: MAX_ACCESS_MINS, cycle: 30, drive: 20 } as const;

/** Return the longest time to a station this way, within the chosen limit. */
export function capAccessMins(
  way: ResolvedAccessMode,
  maxAccessMins: number,
): number {
  return Math.min(maxAccessMins, MAX_MINS_BY_WAY[way]);
}

/** Return the longest station access limit on offer. */
export function maxAccessMinsFor(mode: AccessMode): number {
  return Math.max(...waysIn(mode).map((way) => MAX_MINS_BY_WAY[way]));
}

/** Return the limit used until someone chooses another. */
export function defaultMaxAccessMinsFor(mode: AccessMode): number {
  return Math.min(DEFAULT_MAX_ACCESS_MINS, maxAccessMinsFor(mode));
}

/** Why the real map can't be shown: its data or the browser. */
export type LoadFailure = "data" | "browser";

/** Ways to get to the station, with their longest time. */
export interface AccessChoice {
  readonly accessMode: AccessMode;
  readonly maxAccessMins: number;
}

/**
 * Choose ways to get to the station, leaving out any that the data lacks. Keep
 * the limit only if someone chose it, as driving alone starts with a shorter one.
 */
export function chooseAccess(
  from: AccessChoice,
  data: { readonly hasCycles: boolean; readonly hasDrives: boolean },
  wanted = from.accessMode,
): AccessChoice {
  const hasData = { walk: true, cycle: data.hasCycles, drive: data.hasDrives };
  const accessMode = filterWays(wanted, (way) => hasData[way]);
  const isUsual =
    from.maxAccessMins === defaultMaxAccessMinsFor(from.accessMode);
  return {
    accessMode,
    maxAccessMins: isUsual
      ? defaultMaxAccessMinsFor(accessMode)
      : clampMaxAccessMins(from.maxAccessMins, accessMode),
  };
}

/**
 * Drive only if that saves this many minutes by the timetable, as it costs
 * parking. Match router-core.
 */
export const MIN_DRIVE_SAVING_MINS = 10;

/** Choose whether to drive or go another way, for every kind of day at once. */
export function isWorthDriving(
  byCar: number | null | undefined,
  others: number | null | undefined,
): boolean {
  return (others ?? Infinity) - (byCar ?? Infinity) >= MIN_DRIVE_SAVING_MINS;
}

/** Return whether every way in a mix has data as far as the chosen limit. */
function sharesLimit(mode: AccessMode, maxAccessMins: number): boolean {
  return waysIn(mode).every(
    (way) => capAccessMins(way, maxAccessMins) === maxAccessMins,
  );
}

/** Name the longest trip by each way, such as "30-minute walk or 20-minute drive". */
export function nameAccessTimes(mode: AccessMode, maxAccessMins: number): string {
  if (sharesLimit(mode, maxAccessMins)) return `${maxAccessMins}-minute ${nameWays(mode)}`;
  return OR_LIST.format(
    waysIn(mode).map((way) => `${capAccessMins(way, maxAccessMins)}-minute ${way}`),
  );
}

/** Describe the station access limit, to follow "No station within". */
export function describeAccessLimit(mode: AccessMode, maxAccessMins: number): string {
  const times = nameAccessTimes(mode, maxAccessMins);
  return sharesLimit(mode, maxAccessMins) ? `your ${times} limit` : `a ${times}`;
}

/** Clamp a requested station access limit to the range supported by the access mode. */
export function clampMaxAccessMins(
  value: number | undefined,
  mode: AccessMode,
): number {
  if (value === undefined || !Number.isFinite(value)) {
    return defaultMaxAccessMinsFor(mode);
  }
  return Math.min(maxAccessMinsFor(mode), Math.max(0, Math.round(value)));
}

/**
 * List the limits on changes a commute may have. Changes are rides minus one,
 * so a walk between two stations is part of a change.
 */
export const MAX_CHANGES_OPTIONS = [0, 1, 2] as const;
/** Most changes allowed on each commute, or null for no limit. */
export type MaxChanges = (typeof MAX_CHANGES_OPTIONS)[number] | null;

/** Name a limit on changes in a list of active filters. */
export function formatMaxChanges(maxChanges: NonNullable<MaxChanges>): string {
  return maxChanges === 0
    ? "Direct only"
    : `Up to ${maxChanges} change${maxChanges === 1 ? "" : "s"}`;
}

/** Describe the routes a limit on changes allows, to finish a sentence. */
export function describeAllowedRoute(
  maxChanges: NonNullable<MaxChanges>,
): string {
  return maxChanges === 0
    ? "a direct route"
    : `a route with ${formatMaxChanges(maxChanges).toLowerCase()}`;
}

export type RentBedroomBand = "1bed" | "2bed" | "3bed" | "all";

export const RENT_BEDROOM_BANDS: readonly RentBedroomBand[] = [
  "1bed",
  "2bed",
  "3bed",
  "all",
] as const;

export const DEFAULT_RENT_BEDROOM_BAND: RentBedroomBand = "1bed";

/** Format a compact pill label for the selected rent property size. */
export function formatRentBedroomShortLabel(band: RentBedroomBand): string {
  switch (band) {
    case "1bed":
      return "1-bed";
    case "2bed":
      return "2-bed";
    case "3bed":
      return "3-bed";
    case "all":
      return "All";
  }
}

/** Format a title-cased metric label for the selected rent property size. */
export function formatRentBedroomMetricLabel(band: RentBedroomBand): string {
  switch (band) {
    case "1bed":
      return "1-Bed";
    case "2bed":
      return "2-Bed";
    case "3bed":
      return "3-Bed";
    case "all":
      return "All-Sizes";
  }
}

/**
 * Return the exact monthly rent for the requested bedroom band (0 if missing).
 * A flat's own rent comes first, because it is for one home of a known size.
 */
export function getRentForBand(
  cell: {
    readonly flatRentGbp?: number;
    readonly medianRentGbp: number;
    readonly medianRent1BedGbp?: number;
    readonly medianRent2BedGbp?: number;
    readonly medianRent3BedGbp?: number;
  },
  band: RentBedroomBand,
): number {
  if (cell.flatRentGbp !== undefined) return cell.flatRentGbp;
  switch (band) {
    case "1bed":
      return cell.medianRent1BedGbp ?? 0;
    case "2bed":
      return cell.medianRent2BedGbp ?? 0;
    case "3bed":
      return cell.medianRent3BedGbp ?? 0;
    case "all":
      return cell.medianRentGbp;
  }
}

export interface CommuteTimes {
  readonly morningArriveMins: number;
  readonly eveningDepartMins: number;
}

export const DEFAULT_COMMUTE_TIMES: CommuteTimes = {
  morningArriveMins: 540,
  eveningDepartMins: 1050,
};

function buildTimeOptions(
  startMins: number,
  endMins: number,
  stepMins: number,
): readonly number[] {
  const options: number[] = [];
  for (let mins = startMins; mins <= endMins; mins += stepMins) {
    options.push(mins);
  }
  return options;
}

/** Morning arrival options: 07:30 to 10:00 in 15-minute steps. */
export const MORNING_ARRIVE_OPTIONS: readonly number[] = buildTimeOptions(
  450,
  600,
  15,
);

/** Evening departure options: 16:30 to 19:30 in 15-minute steps. */
export const EVENING_DEPART_OPTIONS: readonly number[] = buildTimeOptions(
  990,
  1170,
  15,
);

/** Times on offer for each trip, in the order of a COMMUTE_BY_TIME answer. */
export const COMMUTE_TIME_OPTIONS: Record<WeekdayTrip, readonly number[]> =
  { morning: MORNING_ARRIVE_OPTIONS, evening: EVENING_DEPART_OPTIONS };

/** When the ETL's timetable.py starts the weekday morning. */
export const TIMETABLE_START_MINS = 360;

/** An area's Scheduled times, and where the timetable stops short of them. */
export interface CommuteByTime {
  readonly times: readonly (number | null)[];
  readonly edgeMins: number;
}

/** Fill any omitted commute times with their defaults. */
export function resolveCommuteTimes(
  times?: Partial<CommuteTimes>,
): CommuteTimes {
  return {
    morningArriveMins:
      times?.morningArriveMins ?? DEFAULT_COMMUTE_TIMES.morningArriveMins,
    eveningDepartMins:
      times?.eveningDepartMins ?? DEFAULT_COMMUTE_TIMES.eveningDepartMins,
  };
}

/** Format minutes past midnight as HH:MM, wrapping past-midnight values cleanly. */
export function formatClockMins(mins: number): string {
  const wrapped = ((Math.round(mins) % 1440) + 1440) % 1440;
  const hours = Math.floor(wrapped / 60);
  const minutes = wrapped % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

/** Name the kind of day that a commute time is for. */
export function formatReliabilityLabel(mode: ReliabilityMode): string {
  switch (mode) {
    case "scheduled":
      return "Scheduled";
    case "p50":
      return "Typical day";
    case "p90":
      return "Bad day";
  }
}

/** Add the short name where there is no small text for it: "Bad day (P90)". */
export function formatFullReliabilityLabel(mode: ReliabilityMode): string {
  const name = formatReliabilityLabel(mode);
  return mode === "scheduled" ? name : `${name} (${mode.toUpperCase()})`;
}

/** Return whether the trip starts at the office and ends at home. */
export function isHomebound(trip: WeekdayTrip): boolean {
  return trip === "evening";
}

/** Say what delay times rest on; the About dialog explains the sources. */
export const RELIABILITY_DATA_NOTICE =
  "Based on average delays, not today's service. See About.";

export interface OfficeHub {
  readonly id: string;
  readonly name: string;
  readonly shortName: string;
  readonly lng: number;
  readonly lat: number;
  /** Station ID in the demo network. */
  readonly primaryStationId: string;
  /** Exact station name in timetable.bin. */
  readonly timetableStation: string;
}

/**
 * Core London employment hubs offered as quick-pick workplace presets. Shared
 * links and saved searches store these IDs, so give any retired ID an entry in
 * LEGACY_OFFICE_HUBS.
 */
export const OFFICE_HUBS: readonly OfficeHub[] = [
  {
    id: "bank_monument",
    name: "Bank",
    shortName: "Bank",
    lng: -0.0886,
    lat: 51.5133,
    primaryStationId: "bank",
    timetableStation: "Bank",
  },
  {
    id: "liverpool_street",
    name: "Liverpool Street",
    shortName: "Liverpool Street",
    lng: -0.0823,
    lat: 51.5178,
    primaryStationId: "liverpool_street",
    timetableStation: "Liverpool Street",
  },
  {
    // Use Dean Street, where Tottenham Court Road is the closest station.
    // Further south, Leicester Square and Piccadilly Circus are closer.
    id: "soho",
    name: "Soho",
    shortName: "Soho",
    lng: -0.133,
    lat: 51.5146,
    primaryStationId: "tottenham_court_road",
    timetableStation: "Tottenham Court Road",
  },
  {
    // Use Hanover Square, where Oxford Circus is the closest station. Further
    // west and south, Bond Street and Green Park are closer.
    id: "mayfair",
    name: "Mayfair",
    shortName: "Mayfair",
    lng: -0.1437,
    lat: 51.514,
    primaryStationId: "oxford_circus",
    timetableStation: "Oxford Circus",
  },
  {
    id: "canary_wharf",
    name: "Canary Wharf",
    shortName: "Canary Wharf",
    lng: -0.0195,
    lat: 51.5035,
    primaryStationId: "canary_wharf",
    timetableStation: "Canary Wharf",
  },
  {
    id: "kings_cross",
    name: "King's Cross",
    shortName: "King's Cross",
    lng: -0.1238,
    lat: 51.5308,
    primaryStationId: "kings_cross",
    timetableStation: "King's Cross St. Pancras",
  },
  {
    id: "victoria",
    name: "Victoria",
    shortName: "Victoria",
    lng: -0.1448,
    lat: 51.4965,
    primaryStationId: "victoria",
    timetableStation: "Victoria",
  },
] as const;

/** Look up a preset office by ID, so callers don't depend on list order. */
export function getOfficeHub(id: string): OfficeHub {
  const hub = OFFICE_HUBS.find((candidate) => candidate.id === id);
  if (!hub) throw new Error(`Unknown office hub: ${id}`);
  return hub;
}

export interface PinInput {
  readonly lng: number;
  readonly lat: number;
  readonly label: string;
  readonly hubId?: string;
  /** Walk from a preset's station that the user added. */
  readonly officeWalkMins?: number;
}

export interface ResolvedPin extends PinInput {
  readonly snappedStationId: string;
  readonly snappedStationName: string;
  readonly snapWalkMins: number;
}

export interface CrimeSummary {
  readonly residentialRatePer1k: number;
  readonly totalRatePer1k: number;
  readonly violenceRatePer1k: number;
  readonly asbOrderRatePer1k: number;
  readonly burglaryRobberyRatePer1k: number;
  readonly vehicleRatePer1k: number;
  readonly percentileRank: number;
  readonly highFootfall: boolean;
  readonly monthsCovered: number;
  readonly latestYearMonth: number;
}

/** Minimum Ofsted rating and school type, as used in links and data. */
export const SCHOOL_KEYS = [
  "expected_any",
  "expected_primary",
  "expected_secondary",
  "good_any",
  "good_primary",
  "good_secondary",
  "outstanding_any",
  "outstanding_primary",
  "outstanding_secondary",
] as const;
export type SchoolKey = (typeof SCHOOL_KEYS)[number];
export const DEFAULT_SCHOOL_KEY: SchoolKey = "good_any";

/**
 * Minutes to the nearest school for each choice. Null means none is in range,
 * and a missing key means the loaded data cannot answer that choice.
 */
export type SchoolWalks = Readonly<Partial<Record<SchoolKey, number | null>>>;

/** Find the closest choice of school that the data can answer, if any. */
export function findSchoolKey(
  known: Readonly<Partial<Record<SchoolKey, unknown>>> | undefined,
  wanted: SchoolKey,
): SchoolKey | undefined {
  const [rating, type] = wanted.split("_");
  return (
    [wanted, `${rating}_any`, `good_${type}`, DEFAULT_SCHOOL_KEY] as SchoolKey[]
  ).find((key) => known?.[key] !== undefined);
}

/** How many places to eat or drink are within a 15-minute walk. */
export interface GoingOut {
  /** Bars and beer gardens count as pubs. */
  readonly pubs: number;
  readonly restaurants: number;
  readonly cafes: number;
}

export interface NeighbourhoodSummary {
  readonly boroughName?: string;
  readonly outcode?: string;
  readonly councilTaxBandDGbp?: number;
  readonly parkWalkMins?: number;
  readonly supermarketWalkMins?: number;
  /**
   * Null when none is within 5 km. Omitted by older data, whose supermarket is
   * the nearest food shop of any size, not only a major chain's.
   */
  readonly convenienceWalkMins?: number | null;
  readonly gymWalkMins?: number;
  readonly schoolWalks?: SchoolWalks;
  readonly gpWalkMins?: number;
  /** Null when none is within 5 km; omitted when the data can't say so. */
  readonly hospitalWalkMins?: number | null;
  readonly gigabitPct?: number;
  /**
   * Homes and businesses that can get 100 Mbps or faster. Null means unknown
   * for this area; omitted by older data.
   */
  readonly broadband100Pct?: number | null;
  /** The same for 30 Mbps. */
  readonly broadband30Pct?: number | null;
  /** Null means unknown for this area; omitted by older data. */
  readonly goingOut?: GoingOut | null;
  /**
   * Share of the land within a 15-minute walk that is green space anyone can
   * use. Null means unknown for this area; omitted by older data.
   */
  readonly greenSpacePct?: number | null;
  readonly medianDownloadMbps?: number;
  readonly no2Ugm3?: number;
  readonly pm25Ugm3?: number;
  /** Null when ONS has no figure here; omitted when the snapshot has none. */
  readonly boroughRentTrend?: RentTrend | null;
  /** Typical road and rail noise. Null means unknown for this area. */
  readonly noiseDb?: number | null;
  /** Share of land at risk of flooding. Null means unknown for this area. */
  readonly floodPct?: number | null;
  /** How these compare with the rest of the map. Demo data has none. */
  readonly compared?: ComparedFigures;
}

/** A figure's place among every area on the map. */
export interface ComparedFigure {
  readonly level: Step;
  /** The share of areas that it is as good as or better than. */
  readonly matchesPct: number;
}

/** Walks go by their place, and the rest have names of their own. */
export type ComparedKey =
  | PlaceKey
  | "green"
  | "gigabit"
  | "mbps100"
  | "mbps30"
  | "no2"
  | "pm25"
  | "noise"
  | "flood";

/** Leaves out figures that are not known. */
export type ComparedFigures = Readonly<
  Partial<Record<ComparedKey, ComparedFigure>>
>;

/**
 * Figures that limit, rank and colour areas, one entry per area in the order
 * of h3Indexes. A column the data cannot answer is left out.
 */
export interface AreaFigures {
  readonly h3Indexes: readonly string[];
  /** Minutes on foot, or 255 when none is in range. */
  readonly parkWalkMins?: Uint8Array;
  readonly supermarketWalkMins?: Uint8Array;
  readonly gymWalkMins?: Uint8Array;
  /** Road and rail noise in dB Lden, 0 for below 40 or 255 when unknown. */
  readonly noiseDb?: Uint8Array;
  readonly schoolWalkMins: Readonly<Partial<Record<SchoolKey, Uint8Array>>>;
  /** Tenths of a microgram per cubic metre, or 0 when unknown. */
  readonly no2Ugm3X10?: Uint16Array;
  /** Share of nearby land that is public green space, or 255 when unknown. */
  readonly greenSpacePct?: Uint8Array;
  /** Yearly pounds, or 0 when unknown. */
  readonly councilTaxBandDGbp?: Uint16Array;
}

/** A walking time that leads to one place, by the figure that shows it. */
export type PlaceKey =
  | "park"
  | "shop"
  | "convenience"
  | "gym"
  | "gp"
  | "hospital"
  | SchoolKey;

export interface NearbyPlace {
  /** Text from OpenStreetMap or Ofsted, or empty when there is none. */
  readonly name: string;
  readonly lat: number;
  readonly lng: number;
  readonly phase?: string;
  /** The highest minimum rating that a school meets. */
  readonly rating?: "expected" | "good" | "outstanding";
  /** Minutes on foot. Left out by data from before there were alternatives. */
  readonly mins?: number;
  /** The next nearest places of the same kind, nearest first. */
  readonly alternatives?: readonly NearbyPlace[];
}

/** The nearest place behind each of an area's walking times, where known. */
export type NearestPlaces = Readonly<Partial<Record<PlaceKey, NearbyPlace>>>;

/** Return rounded monthly council tax from an annual GBP figure. */
export function getMonthlyCouncilTaxGbp(
  yearlyGbp: number | undefined,
): number | null {
  return yearlyGbp !== undefined && Number.isFinite(yearlyGbp) && yearlyGbp > 0
    ? Math.round(yearlyGbp / 12)
    : null;
}

/** Hold every weekday view, so changing view needs no new search. */
export type QuickTripTimes = Pick<
  HexCommuteCell,
  "scheduledMins" | "p50Mins" | "p90Mins"
>;

/** Times to a quick trip place, each null when there is no route. */
export interface QuickTripPlaceTime extends PinInput {
  readonly times: QuickTripTimes;
}

export function getQuickTripMins(
  times: QuickTripTimes,
  mode: ReliabilityMode,
): number | null {
  return times[`${mode}Mins`];
}

/** Name the view beside a quick trip, such as `Soho (Bad day)`. */
export function formatQuickTripLabel(
  name: string,
  mode: ReliabilityMode,
): string {
  return `${name} (${formatReliabilityLabel(mode)})`;
}

/**
 * Format a commute time. Where one is missing but the Scheduled time is known,
 * delays make the journey too late rather than impossible.
 */
export function formatCommuteMins(
  mins: number | null | undefined,
  scheduledMins: number | null = null,
): string {
  if (typeof mins === "number") return `${mins} min`;
  return scheduledMins === null ? "No route" : "Too late to time";
}

/** Format a quick trip time, stating plainly when no route exists. */
export function formatQuickTripMins(mins: number | null): string {
  return mins === null ? "No route" : `${mins}m`;
}

/** Reach every quick trip by 14:00 on a Saturday. */
export const SATURDAY_TRIPS_ARRIVE_MINS = 840;

/**
 * Format a Saturday quick trip. The timetable starts at 12:00, so a trip of
 * over 2 hours means leaving before then, when there may be a quicker one.
 */
export function formatSaturdayTripMins(mins: number | null): string {
  return mins === null || mins > 120
    ? "No trip after 12:00"
    : formatQuickTripMins(mins);
}

/** Leave Soho at 23:30 for the quick trip home late on a Saturday. */
export const SATURDAY_HOME_DEPART_MINS = 1410;

export const SATURDAY_HOME_LABEL = "Home from Soho, Saturday 23:30";

/** Format the trip home, stating plainly when the data cannot time it. */
export function formatSaturdayHome(mins: number | null | undefined): string {
  return mins === undefined
    ? "No Saturday timetable"
    : formatQuickTripMins(mins);
}

export interface QuickCheckTrips {
  /** Times to each of `QUICK_TRIP_PRESETS`, in the same order. */
  readonly presets: readonly QuickTripPlaceTime[];
  /**
   * Timetabled minutes home from Soho late on a Saturday, null when there is
   * no way home, or undefined when the data has no Saturday timetable.
   */
  readonly saturdayHomeMins?: number | null;
  readonly places?: readonly QuickTripPlaceTime[];
}

export interface HexCommuteCell {
  readonly h3Index: string;
  readonly scheduledMins: number | null;
  readonly p50Mins: number | null;
  readonly p90Mins: number | null;
  readonly medianRentGbp: number;
  readonly medianRent1BedGbp?: number;
  readonly medianRent2BedGbp?: number;
  readonly medianRent3BedGbp?: number;
  readonly medianPriceKGbp: number;
  readonly crimeRatePer1k?: number;
  readonly bestStationId?: string;
  readonly bestStationName?: string;
  readonly nearestStationId?: string;
  readonly nearestStationName?: string;
  readonly nearestStationMins?: number;
  readonly coLocatedStations?: readonly {
    readonly id: string;
    readonly name: string;
    readonly mins: number;
  }[];
  readonly walkMins?: number;
  readonly accessMode?: ResolvedAccessMode;
  readonly pinAMins?: number | null;
  readonly pinBMins?: number | null;
}

export interface IsochroneRequest {
  readonly requestId: number;
  /** Set if the map keeps its times, so searches for an open area go on. */
  readonly isTrial?: boolean;
  readonly mode: ReliabilityMode;
  readonly trip: WeekdayTrip;
  readonly pinA: PinInput;
  readonly pinB: PinInput | null;
  readonly maxCutoffMins: number;
  readonly morningArriveMins?: number;
  readonly eveningDepartMins?: number;
  readonly accessMode?: AccessMode;
  readonly maxAccessMins?: number;
  readonly maxChanges?: MaxChanges;
  readonly includeBuses?: boolean;
  readonly includeHighSpeed?: boolean;
}

/** Settings that decide each area's route, as for the map. */
export type AreaRoutesRequest = Omit<
  IsochroneRequest,
  "requestId" | "isTrial" | "maxCutoffMins"
>;

/** One route to or from a workplace, shared by every area that uses it. */
export interface AreaRoute {
  /** Null when there is no route, or empty when it is a walk all the way. */
  readonly legs: readonly RouteLeg[] | null;
  /** Walk between the workplace and its station, which has no leg. */
  readonly officeWalkMins: number;
}

/** The route that area details would show for every area. */
export interface AreaRoutes {
  readonly h3Indexes: readonly string[];
  readonly routes: readonly AreaRoute[];
  /** Position in routes for each area, in the order of h3Indexes. */
  readonly pinA: Uint32Array;
  readonly pinB: Uint32Array | null;
  /** Areas where someone drives to the station. */
  readonly drives: ReadonlySet<string>;
}

/** One transit service shown as a dot, with its name and mode-tag classes. */
export interface RouteLine {
  readonly label: string;
  readonly className: string;
}

/** Transit lines ridden from each area, deduplicated per unique route. */
export interface AreaRouteLines {
  /** Distinct ordered transit-line lists, indexed by `pinA` and `pinB`. */
  readonly lines: readonly (readonly RouteLine[])[];
  /** Position in `lines` for each area, in the order of `h3Indexes`. */
  readonly pinA: Uint32Array;
  readonly pinB: Uint32Array | null;
}

/** Monthly travel for every area, matching what area details show. */
export interface AreaTravel {
  readonly h3Indexes: readonly string[];
  /** Pounds a month in the order of h3Indexes, or NaN without a price. */
  readonly travelGbp: Float64Array;
  /** Areas where a season ticket or weekly cap may make travel cost less. */
  readonly upTo: ReadonlySet<string>;
  /** Ordered unique transit lines for each area's route, when known. */
  readonly routeLines?: AreaRouteLines;
}

export interface IsochroneResponse {
  readonly requestId: number;
  readonly mode: ReliabilityMode;
  readonly cells: readonly HexCommuteCell[];
  /** Packed centres and boundaries for hexes not previously sent to the page. */
  readonly hexGeometry?: HexGeometryBatch;
  readonly computeMs: number;
  readonly engineSource: EngineSource;
  readonly pinA: ResolvedPin;
  readonly pinB: ResolvedPin | null;
  readonly snapshotNotice?: string;
  readonly snapshotModes?: readonly string[];
}

export interface RouteLeg {
  readonly routeName: string;
  readonly operator?: string;
  readonly mode?: TransitMode;
  readonly fromStop: string;
  readonly toStop: string;
  /** Stops passed in between, or undefined when they are not known. */
  readonly viaStops?: readonly string[];
  /** When the train leaves each of `viaStops`, if its trip is known. */
  readonly viaDepartureMins?: readonly number[];
  readonly fromCoords?: readonly [number, number];
  readonly toCoords?: readonly [number, number];
  readonly departureMins?: number;
  readonly durationMins: number;
  readonly cancelRatePct: number;
  readonly p90DelayMins: number;
}

/** The parts of an area's route that decide its price. */
export type PricedRoute = Pick<
  HexExplanation,
  | "legs"
  | "walkMins"
  | "accessMode"
  | "pinAAccessMode"
  | "pinBAccessMode"
  | "pinAWalkMins"
  | "pinAOfficeWalkMins"
  | "pinBLegs"
  | "pinBWalkMins"
  | "pinBOfficeWalkMins"
>;

export interface HexExplanation {
  readonly h3Index: string;
  readonly bestStationName?: string;
  readonly walkMins?: number;
  readonly accessMode?: ResolvedAccessMode;
  readonly directWalkMins?: number;
  readonly scheduledMins: number | null;
  readonly p50Mins: number | null;
  readonly p90Mins: number | null;
  readonly medianRentGbp: number;
  readonly medianRent1BedGbp?: number;
  readonly medianRent2BedGbp?: number;
  readonly medianRent3BedGbp?: number;
  /** Rent of a flat the user saved here. The worker never sets it. */
  readonly flatRentGbp?: number;
  /** Council tax band of that flat, or null when the user left it empty. */
  readonly flatTaxBand?: CouncilTaxBand | null;
  /** Set while only the map's own figures are known. The worker never does. */
  readonly loading?: boolean;
  readonly medianPriceKGbp: number;
  readonly priceSalesCount?: number;
  readonly lastSoldDays?: number;
  readonly crime?: CrimeSummary;
  readonly neighbourhood?: NeighbourhoodSummary;
  readonly quickTrips?: QuickCheckTrips;
  /** Say why `quickTrips` is missing, as searching for it can be slow. */
  readonly quickTripsStatus?: "timing" | "failed";
  /** Set when quick trips are timed on a weekday, as older data needs. */
  readonly weekdayQuickTrips?: boolean;
  readonly homeCoords?: readonly [number, number];
  readonly officeCoords?: readonly [number, number];
  readonly pinBOfficeCoords?: readonly [number, number];
  /** When the scheduled journey leaves and arrives, if it has set times. */
  readonly leaveArriveMins?: readonly [number, number];
  readonly pinBLeaveArriveMins?: readonly [number, number];
  readonly legs: readonly RouteLeg[];
  readonly pinAStationName?: string;
  readonly pinAWalkMins?: number;
  readonly pinAAccessMode?: ResolvedAccessMode;
  readonly pinAOfficeStationName?: string;
  readonly pinAOfficeWalkMins?: number;
  readonly pinBStationName?: string;
  readonly pinBWalkMins?: number;
  readonly pinBAccessMode?: ResolvedAccessMode;
  readonly pinBOfficeStationName?: string;
  readonly pinBOfficeWalkMins?: number;
  readonly pinBDirectWalkMins?: number;
  readonly pinBLegs?: readonly RouteLeg[];
  /** Best route on other trains, if this one uses a high-speed train. */
  readonly normalRoute?: PricedRoute & { readonly mins: number };
  readonly degradationDriver: string;
  readonly reliabilityNotice: string;
  /** Rides to ask about once the details are shown, if there are any. */
  readonly ridesRequest?: RidesRequest;
}

/** One journey by the timetable, in the same terms as the one on show. */
export interface ScheduledJourney {
  /**
   * Null when nothing in the timetable gets there within the chosen limits. A
   * train from outside the timetable still might: see `edgeMins` in `Backups`.
   */
  readonly mins: number | null;
  /** Minutes on the chosen kind of day, or by the timetable for a backup. */
  readonly dayMins: number;
  /**
   * When to leave, and when it arrives. Missing only when `mins` is null.
   * A walk all the way ends at the chosen time, or going home, starts then.
   */
  readonly leaveArriveMins?: readonly [number, number];
  readonly legs: readonly RouteLeg[];
  readonly stationName?: string;
  readonly walkMins?: number;
  readonly directWalkMins?: number;
  /** How to get to the station. */
  readonly accessMode?: ResolvedAccessMode;
  readonly officeStationName: string;
  readonly officeWalkMins: number;
}

/**
 * The best journey on a day when one service isn't running. It can take less
 * time than the main journey, by driving to the station, or by leaving a good
 * deal sooner. So say when it leaves (or gets home) as well as its minutes.
 */
export interface BackupJourney extends ScheduledJourney {
  /** What isn't running, such as "Victoria line", "Thameslink" or "Bus 73". */
  readonly service: string;
  /**
   * How much worse it is, in minutes longer or in leaving sooner (or getting
   * home later) less any minutes saved. Infinite if nothing gets there.
   */
  readonly lossMins: number;
}

/** The best journey by a station in another place, if it costs little more. */
export interface OtherStation extends ScheduledJourney {
  /** How much worse it is on the chosen kind of day, as for a backup. */
  readonly lossMins: number;
}

/** What losing each service would do to the journey to one workplace. */
export interface WorkplaceBackups {
  readonly main: ScheduledJourney;
  readonly otherStation?: OtherStation;
  /** In the order of the journey, without services whose loss costs little. */
  readonly backups: readonly BackupJourney[];
}

/** The answer for each workplace, and where the timetable stops short. */
export interface Backups {
  readonly workplaces: readonly WorkplaceBackups[];
  /**
   * When the timetable starts in the morning, or ends in the evening. A longer
   * way round can need a train from beyond it, so near here, a backup that is
   * missing or slow may only look that way.
   */
  readonly edgeMins: number;
}

/** When to leave for the last train home on one ordinary night. */
export interface LastTrain {
  /** Minutes past midnight, which go over 1440 after the next midnight. */
  readonly leaveMins: number;
  /** Longest gap between trains after midnight, if they run all night. */
  readonly nightGapMins?: number;
}

/** The last trains home, from work on a weeknight and from Soho on a Saturday. */
export interface LastTrains {
  readonly weeknight?: LastTrain;
  readonly saturday?: LastTrain;
}

/** The settings that decide which trains someone can take home. */
export interface LastTrainSearch {
  readonly pin: PinInput;
  readonly accessMode: AccessMode;
  readonly maxAccessMins: number;
  readonly maxChanges: MaxChanges;
  readonly includeHighSpeed: boolean;
}

/** What the cycling, crime and neighbourhood files let the page offer. */
export interface SnapshotExtras {
  readonly hasCycles?: boolean;
  readonly hasCrime?: boolean;
  /** Whether the snapshot can name the places behind walking times. */
  readonly hasPlaces?: boolean;
  readonly hasLateTrains?: boolean;
  readonly areaFigures?: AreaFigures;
  readonly nearStations?: NearStations;
  readonly areaPlaces?: AreaPlaces;
}

export interface WorkerInitConfig {
  readonly snapshotBaseUrl?: string;
  readonly wasmUrl?: string;
}

export type WorkerRequest =
  | {
      readonly type: "INIT";
      readonly requestId: number;
      readonly config: WorkerInitConfig;
    }
  | {
      /** Applies to every later request, so it needs no answer. */
      readonly type: "SET_WALK_SPEED";
      readonly walkSpeed: WalkSpeed;
    }
  | {
      readonly type: "COMPUTE_ISOCHRONE";
      readonly payload: IsochroneRequest;
    }
  | {
      readonly type: "AREA_TRAVEL";
      readonly requestId: number;
      readonly request: AreaRoutesRequest;
      readonly options: TravelOptions;
    }
  | {
      readonly type: "EXPLAIN_HEX";
      readonly requestId: number;
      readonly h3Index: string;
      readonly mode: ReliabilityMode;
      readonly trip: WeekdayTrip;
      readonly pinA: PinInput;
      readonly pinB: PinInput | null;
      readonly morningArriveMins?: number;
      readonly eveningDepartMins?: number;
      readonly accessMode?: AccessMode;
      readonly maxAccessMins?: number;
      readonly maxChanges?: MaxChanges;
      readonly includeBuses?: boolean;
      readonly includeHighSpeed?: boolean;
      readonly quickTripPlaces?: readonly PinInput[];
    }
  | {
      readonly type: "QUICK_TRIPS";
      readonly requestId: number;
      readonly h3Indexes: readonly string[];
      readonly places: readonly PinInput[];
      readonly accessMode: AccessMode;
      readonly maxAccessMins: number;
      readonly includeBuses: boolean;
    }
  | {
      readonly type: "RIDE_TIMING";
      readonly requestId: number;
      readonly numStops: number;
      readonly args: RideTimingArgs;
    }
  | {
      readonly type: "NEAREST_PLACES";
      readonly requestId: number;
      readonly h3Indexes: readonly string[];
    }
  | {
      readonly type: "LAST_TRAINS";
      readonly requestId: number;
      readonly h3Indexes: readonly string[];
      readonly search: LastTrainSearch;
    }
  | {
      readonly type: "COMMUTE_BY_TIME";
      readonly requestId: number;
      readonly h3Index: string;
      readonly request: AreaRoutesRequest;
    }
  | {
      readonly type: "BACKUPS";
      readonly requestId: number;
      readonly h3Index: string;
      readonly request: AreaRoutesRequest;
    }
  | {
      /** Stops looking for backups, so it needs no answer. */
      readonly type: "DROP_BACKUPS";
    }
  | {
      readonly type: "CELLS_TO_LAT_LNG";
      readonly requestId: number;
      readonly h3Indexes: readonly string[];
    };

export type WorkerResponse =
  | (SnapshotExtras & {
      readonly type: "INIT_READY";
      readonly requestId: number;
      readonly engineSource: EngineSource;
      /** Set if the demo is only standing in for the real map. */
      readonly failure?: LoadFailure;
      readonly hasDrives?: boolean;
      readonly hasBuses?: boolean;
      readonly hasHighSpeed?: boolean;
      /** Set when the extras will follow in EXTRAS_READY. */
      readonly extrasLoading?: boolean;
      readonly transitNetwork?: TransitNetworkOverlay;
      readonly notice?: string;
    })
  | {
      readonly type: "EXTRAS_READY";
      /** Missing if the engine failed, so the page starts again. */
      readonly extras?: SnapshotExtras;
      /** Yearly crimes per 1,000 residents by area, for cells already sent. */
      readonly crimeRates: ReadonlyMap<string, number>;
    }
  | {
      readonly type: "BUSES_READY";
      readonly available: boolean;
    }
  | {
      readonly type: "ISOCHRONE_RESULT";
      readonly payload: IsochroneResponse;
    }
  | {
      readonly type: "AREA_TRAVEL_RESULT";
      readonly requestId: number;
      readonly areaTravel: AreaTravel;
    }
  | {
      readonly type: "EXPLAIN_RESULT";
      readonly requestId: number;
      readonly explanation: HexExplanation;
    }
  | {
      readonly type: "QUICK_TRIPS_RESULT";
      readonly requestId: number;
      readonly quickTrips: Readonly<Record<string, QuickCheckTrips>>;
    }
  | {
      readonly type: "RIDE_TIMING_RESULT";
      readonly requestId: number;
      readonly figures: RideFigures;
    }
  | {
      readonly type: "NEAREST_PLACES_RESULT";
      readonly requestId: number;
      readonly places: Readonly<Record<string, NearestPlaces>>;
    }
  | (CommuteByTime & {
      readonly type: "COMMUTE_BY_TIME_RESULT";
      readonly requestId: number;
    })
  | (Backups & {
      readonly type: "BACKUPS_RESULT";
      readonly requestId: number;
    })
  | {
      readonly type: "LAST_TRAINS_RESULT";
      readonly requestId: number;
      readonly lastTrains: Readonly<Record<string, LastTrains | undefined>>;
    }
  | {
      readonly type: "CELLS_TO_LAT_LNG_RESULT";
      readonly requestId: number;
      readonly h3Indexes: readonly string[];
      readonly centers: Float64Array;
    }
  | {
      readonly type: "ERROR";
      readonly requestId: number;
      readonly message: string;
    };

export function getModeMinutes(
  cell: Pick<HexCommuteCell, "scheduledMins" | "p50Mins" | "p90Mins">,
  mode: ReliabilityMode,
): number | null {
  switch (mode) {
    case "scheduled":
      return cell.scheduledMins;
    case "p50":
      return cell.p50Mins;
    case "p90":
      return cell.p90Mins;
  }
}

export function hubToPinInput(hub: OfficeHub): PinInput {
  return {
    lng: hub.lng,
    lat: hub.lat,
    label: hub.name,
    hubId: hub.id,
  };
}
