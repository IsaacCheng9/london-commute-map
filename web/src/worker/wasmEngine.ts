import { cellToLatLng, latLngToCell } from "h3-js";
import {
  capWithDirectWalk,
  directWalkCapMins,
  estimateDirectWalkMins,
  formatDirectWalkDriver,
  getDirectWalkAlternative,
  isDirectWalkBetterOrEqual,
} from "./directWalk";
import { HIGH_SPEED_SHIFT, isHighSpeed } from "./highSpeed";
import { compareFigures } from "./comparedFigures";
import { nameService, splitStop } from "./services";
import {
  findAreaPlaces,
  MISSING_PLACES,
  type AreaPlaces,
  type PlaceRow,
} from "./areaPlaces";
import {
  findNearStations,
  isSouthOfThames,
  type NearStations,
} from "./nearStations";
import { GATWICK_PIN, isAtGatwick, type Gateway } from "./gatwick";
import { QUICK_TRIP_PRESETS, findGateways } from "./quickTripPresets";
import type { RentTrend } from "./rentTrends";
import { nameOffice } from "../ui/officeWalk";
import type { RideFigures, RidesRequest, RideTimingArgs } from "./rideTiming";
import {
  findTripStops,
  findViaStops,
  findWindowEnd,
  SATURDAY_AFTERNOON_MASK,
  SATURDAY_LATE_MASK,
  WEEKDAY_EVENING_MASK,
  hasTripsInWindow,
  readRouteStops,
  type PassedStop,
  type RouteStops,
} from "./routeStops";
import {
  CRIME_FLAG_HIGH_FOOTFALL,
  NEIGHBOURHOOD_NO_DATA_U16,
  NEIGHBOURHOOD_NO_DATA_U8,
  formatH3Index,
  type AccessTable,
  type CrimeSnapshot,
  type H3WalkSnapshot,
  type NeighbourhoodSnapshot,
  type RemoteSnapshotBundle,
  type RentSnapshot,
} from "./snapshotClient";
import {
  extractTransitNetworkFromTimetable,
  stripPlatformSuffix,
  type TransitNetworkOverlay,
} from "./transitNetwork";
import {
  COMMUTE_TIME_OPTIONS,
  DEFAULT_ACCESS_MODE,
  DEFAULT_COMMUTE_TIMES,
  DEFAULT_MAX_ACCESS_MINS,
  OFFICE_HUBS,
  RELIABILITY_DATA_NOTICE,
  RELIABILITY_MODES,
  SATURDAY_HOME_DEPART_MINS,
  SATURDAY_TRIPS_ARRIVE_MINS,
  SCHOOL_KEYS,
  TIMETABLE_START_MINS,
  ACCESS_MODES,
  clampMaxAccessMins,
  capAccessMins,
  describeAccessLimit,
  filterWays,
  hasWay,
  isWorthDriving,
  waysIn,
  withoutDriving,
  describeAllowedRoute,
  getOfficeHub,
  hubToPinInput,
  isHomebound,
  resolveCommuteTimes,
  type AccessMode,
  type AreaFigures,
  type AreaRoute,
  type AreaRoutes,
  type AreaRoutesRequest,
  type BackupJourney,
  type CommuteTimes,
  type CrimeSummary,
  type HexCommuteCell,
  type HexExplanation,
  type IsochroneRequest,
  type IsochroneResponse,
  type LastTrainSearch,
  type MaxChanges,
  type NeighbourhoodSummary,
  type OtherStation,
  type PinInput,
  type QuickCheckTrips,
  type QuickTripTimes,
  type ReliabilityMode,
  type ResolvedAccessMode,
  type ResolvedPin,
  type RouteLeg,
  type ScheduledJourney,
  type SchoolKey,
  type WalkSpeed,
  type WeekdayTrip,
  type WorkplaceBackups,
} from "./types";
import { WALK_SPEEDS_KMH, scaleWalkMins, scaleWalksBytes } from "./walkSpeed";

// Match the wasm-bindgen exports and serde field names in router-wasm.
type QueryArgs = [
  direction: number,
  time: number,
  mask: number,
  draws: number,
  seed: bigint,
];
type AccessArgs = [
  accessMode: number,
  maxAccessMins: number,
  maxChanges?: number,
];
type HexMinutes = Uint16Array | readonly number[];

interface Times {
  scheduled_mins: HexMinutes;
  p50_mins: HexMinutes;
  p90_mins: HexMinutes;
  num_hexes: number;
}

const knownU8 = (value: number): number | null =>
  value < NEIGHBOURHOOD_NO_DATA_U8 ? value : null;

/**
 * List the school columns the file can answer. Older files lack some, and a
 * file built without ratings or school types leaves whole columns blank. That
 * must not read as "no school nearby", so skip any choice blank everywhere.
 */
function answerableSchoolColumns(
  nb: NeighbourhoodSnapshot | undefined,
): (readonly [SchoolKey, Uint8Array])[] {
  const columns = {
    good_any: nb?.schoolWalkMins,
    ...nb?.schoolOptionWalkMins,
  };
  const known = (key: SchoolKey) =>
    columns[key]?.some((mins) => mins < NEIGHBOURHOOD_NO_DATA_U8) ?? false;
  const hasTypes = known("good_primary") || known("good_secondary");
  return SCHOOL_KEYS.flatMap((key) => {
    const column = columns[key];
    const [rating, type] = key.split("_");
    const answerable =
      known(`${rating}_any` as SchoolKey) && (type === "any" || hasTypes);
    return column && answerable ? [[key, column] as const] : [];
  });
}

// Simulated days behind P50 and P90. More are steadier but take longer, and
// a day with buses takes about ten times as long as one without.
export const DEFAULT_WASM_NUM_DRAWS = 100;
export const BUS_WASM_NUM_DRAWS = 50;

export interface WasmEngineOptions {
  readonly numDraws?: number;
  readonly expectedCycleStopNames?: readonly (string | undefined)[];
  readonly walkSpeed?: WalkSpeed;
}

const modes = {
  NationalRail: "national_rail",
  Dlr: "dlr",
  Tube: "tube",
  Overground: "overground",
  Elizabeth: "elizabeth",
  Bus: "bus",
  Tram: "tram",
  RiverBus: "river_bus",
} as const;

interface JourneyLeg {
  kind: "Transit" | "Transfer";
  route_name?: string;
  mode?: keyof typeof modes;
  from_stop_id?: number;
  from_stop_name: string;
  to_stop_id?: number;
  to_stop_name: string;
  departure_mins?: number;
  duration_mins: number;
  p_cancel_bps: number;
  p90_delay_s: number;
}

interface Explanation {
  hex_index: number | bigint;
  h3_index: bigint | string;
  best_station_name?: string;
  walk_mins?: number;
  access_mode?: string;
  scheduled_mins: number;
  p50_mins: number;
  p90_mins: number;
  /** When to leave home, or on the way back, the workplace or its station. */
  departure_mins?: number;
  legs: JourneyLeg[];
  dominant_risk?: {
    route_name: string;
    from_stop_name: string;
    to_stop_name: string;
    p_cancel_bps: number;
    p90_delay_s: number;
  };
}

interface HexRoutes {
  hex_routes: number[];
  /** The way each area uses, by its place in the mix. Older engines lack it. */
  hex_ways?: number[];
  routes: JourneyLeg[][];
}

/** Most changes on any journey, from DEFAULT_MAX_ROUNDS in router-core. */
const MAX_ENGINE_CHANGES = 3;

/**
 * Leave out a bus if losing it costs less than this, as someone would just take
 * the next one. The way round any other service is worth showing if it costs
 * any time, as people have to know where to go.
 */
const MIN_BUS_LOSS_MINS = 5;

/** Leave out another station that costs more than this, counted as below. */
const MAX_OTHER_STATION_LOSS_MINS = 10;

/** What an area can't use for its journey, to find what it would do instead. */
interface JourneyChanges {
  /** Go by the timetable alone, as if none of these routes' trips ran. */
  readonly closedRoutes?: Uint16Array;
  /** Go by the best journey on the chosen kind of day without these stops. */
  readonly leftOut?: Uint16Array;
}

/** Marks a hex without a reachable station, as in router-core. */
const NO_ROUTE = 65535;

interface Router {
  num_stops(): number;
  num_hexes(): number;
  stop_name(stop: number): string | undefined;
  /** Missing from an engine that the browser cached before it was added. */
  workplace_stop?(h3Index: bigint): number | undefined;
  /** Returns the stops behind such a number, each followed by its walk. */
  stops_near?(workplaceStop: number): ArrayLike<number>;
  load_cycles(cyclesBytes: Uint8Array): void;
  has_cycles(): boolean;
  load_walks(walksBytes: Uint8Array): void;
  /** Missing from an engine that the browser cached before it was added. */
  load_drives?(drivesBytes: Uint8Array): void;
  hex_h3_indices_for_access(
    accessMode: number,
  ): BigUint64Array | readonly (bigint | number)[];
  query_isochrone_with_access(
    stop: number,
    ...args: [...QueryArgs, ...AccessArgs]
  ): Times;
  explain_hex_with_access(
    hex: number,
    stop: number,
    ...args: [...QueryArgs, ...AccessArgs]
  ): Explanation;
  /** Missing from an engine that the browser cached before it was added. */
  hex_routes_with_access?(
    stop: number,
    direction: number,
    time: number,
    mask: number,
    ...access: AccessArgs
  ): HexRoutes;
  /** Missing from an older cached engine too. */
  ride_timing?(...args: RideTimingArgs): RideFigures;
  /** Missing from older cached engines too, as is the one after it. */
  route_names?(): readonly string[];
  explain_hex_without_routes?(
    hex: number,
    stop: number,
    direction: number,
    time: number,
    mask: number,
    accessMode: number,
    maxAccessMins: number,
    maxChanges: number | undefined,
    closedRoutes: Uint16Array,
  ): Explanation;
  /** Missing from older cached engines too. */
  explain_hex_by_other_station?(
    hex: number,
    stop: number,
    ...args: [...QueryArgs, number, number, number | undefined, Uint16Array, number]
  ): Explanation;
}

/** The engine's reader for timetable_late.bin. */
export interface LateTrainsRouter {
  journeys_home(
    homeStops: Uint16Array,
    fromStop: number,
    mask: number,
    maxChanges?: number,
  ): Uint16Array;
}

export interface WasmRouterBindings {
  default(from?: { module_or_path: string }): Promise<unknown>;
  /** Missing from engines built before the last trains home. */
  LateTrains?: new (timetable: Uint8Array) => LateTrainsRouter;
  WasmRouter: {
    from_snapshots(
      timetable: Uint8Array,
      delays: Uint8Array,
      walks: Uint8Array,
      rents?: Uint8Array,
    ): Router;
  };
}

interface Target extends ResolvedPin {
  stop: number;
}

/** A stop near work, with the walk between them. */
type OfficeStop = Pick<Target, "stop" | "snapWalkMins">;

function timeForTrip(trip: WeekdayTrip, times: CommuteTimes): number {
  return trip === "evening" ? times.eveningDepartMins : times.morningArriveMins;
}

type TimedTrip = WeekdayTrip | "saturdayAfternoon" | "saturdayLate";

function queryArgs(
  trip: TimedTrip,
  walk: number,
  targetTimeMins: number,
  numDraws: number,
  maskShift: number,
): QueryArgs {
  // Allow the office walk after arriving at work and before boarding for home.
  // The masks match the WINDOW_* constants in router-core.
  switch (trip) {
    case "morning":
      return [0, targetTimeMins - walk, 1 << maskShift, numDraws, 42n];
    case "evening":
      return [1, targetTimeMins + walk, 4 << maskShift, numDraws, 42n];
    // Skip the simulated delays on a Saturday, as only the timetabled time is
    // shown.
    case "saturdayAfternoon":
      return [
        0,
        targetTimeMins - walk,
        SATURDAY_AFTERNOON_MASK << maskShift,
        0,
        42n,
      ];
    case "saturdayLate":
      return [1, targetTimeMins + walk, SATURDAY_LATE_MASK << maskShift, 0, 42n];
  }
}

function minutes(value: number, walk: number): number | null {
  return value === 65535 ? null : value + walk;
}

function transferLabel(leg: JourneyLeg): string {
  if (stripPlatformSuffix(leg.to_stop_name) === leg.from_stop_name) {
    return "Station entry";
  }
  if (stripPlatformSuffix(leg.from_stop_name) === leg.to_stop_name) {
    return "Station exit";
  }
  return "Transfer";
}

/** Say which ride is likeliest to go wrong, and how badly. */
function describeRisk(risk: NonNullable<Explanation["dominant_risk"]>): string {
  const [from] = splitStop(risk.from_stop_name);
  const [to] = splitStop(risk.to_stop_name);
  const cancelled = (risk.p_cancel_bps / 100).toFixed(1);
  const lateMins = Math.round(Math.max(0, risk.p90_delay_s) / 60);
  return `Biggest risk \u2013 ${nameService(risk.route_name)}: ${from} \u2192 ${to}, ${cancelled}% cancelled, ${lateMins} min late on a bad day (P90)`;
}

type PassedStopFields = Pick<RouteLeg, "viaStops" | "viaDepartureMins">;

function routeLeg(
  leg: JourneyLeg,
  fromCoords?: readonly [number, number],
  toCoords?: readonly [number, number],
  passedStops?: PassedStopFields,
): RouteLeg {
  return {
    routeName:
      leg.route_name ||
      (leg.kind === "Transfer" ? transferLabel(leg) : "Transit"),
    mode: leg.mode && modes[leg.mode],
    fromStop: leg.from_stop_name,
    toStop: leg.to_stop_name,
    ...passedStops,
    ...(fromCoords ? { fromCoords } : {}),
    ...(toCoords ? { toCoords } : {}),
    departureMins: leg.departure_mins,
    durationMins: leg.duration_mins,
    cancelRatePct: leg.p_cancel_bps / 100,
    p90DelayMins: leg.p90_delay_s / 60,
  };
}

function isBusStopName(name: string | undefined): boolean {
  return name !== undefined && name.endsWith(" (Bus)");
}

function minNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

/** Give the number that router-wasm knows a mix of ways by. */
function accessModeCode(mode: AccessMode): number {
  return ACCESS_MODES.indexOf(mode);
}

/** Build the access and changes arguments that every routing call accepts. */
function accessArgs(
  mode: AccessMode,
  maxAccessMins: number,
  maxChanges: MaxChanges,
): AccessArgs {
  const code = accessModeCode(mode);
  return maxChanges === null
    ? [code, maxAccessMins]
    : [code, maxAccessMins, maxChanges];
}

function parseResolvedAccessMode(
  raw: string | undefined,
): ResolvedAccessMode | undefined {
  return raw === "walk" || raw === "cycle" || raw === "drive"
    ? raw
    : undefined;
}

type NearestStations = ReadonlyMap<string, { stop: number; mins: number }>;

/**
 * Find the nearest station to each area by cycling or driving. Those tables
 * hold rail stations only, so this never gives a " (Bus)" stop.
 */
function findNearestStations(table: H3WalkSnapshot): NearestStations {
  const nearest = new Map<string, { stop: number; mins: number }>();
  for (let stop = 0; stop < table.header.numStations; stop++) {
    for (
      let i = table.stationEdgeOffsets[stop]!;
      i < table.stationEdgeOffsets[stop + 1]!;
      i++
    ) {
      const mins = table.edgeWalkMins[i]!;
      const h3 = table.hexH3Indices[table.edgeHexIds[i]!];
      if (h3 && mins < (nearest.get(h3)?.mins ?? Infinity)) {
        nearest.set(h3, { stop, mins });
      }
    }
  }
  return nearest;
}

/** Share what one file gives between the engines, as both of them need it. */
function sharePerFile<K extends object, V>(read: (file: K) => V) {
  const known = new WeakMap<K, V>();
  return (file: K): V => {
    const value = known.get(file) ?? read(file);
    known.set(file, value);
    return value;
  };
}

const shareNearestStations = sharePerFile(findNearestStations);
const shareAreaIds = sharePerFile(
  (h3Indices: readonly string[]): ReadonlyMap<string, number> =>
    new Map(h3Indices.map((h3, id) => [h3, id])),
);

/** The data without the files that only the router reads. */
export type KeptSnapshots = Omit<
  RemoteSnapshotBundle,
  "timetableBytes" | "delaysBytes" | "rentsBytes" | "cyclesBytes" | "complete"
>;

/** Leave out the files that the router has its own copy of, to free them. */
export function dropRouterFiles({
  timetableBytes,
  delaysBytes,
  rentsBytes,
  cyclesBytes,
  complete,
  ...kept
}: RemoteSnapshotBundle): KeptSnapshots {
  return kept;
}

/** Read what the page needs from a timetable, without keeping the file. */
function readTimetable(bytes: Uint8Array) {
  /** Check for trips in a time window, with none if the file is unreadable. */
  const runsIn = (window: number): boolean => {
    try {
      return hasTripsInWindow(bytes, window);
    } catch {
      return false;
    }
  };
  let routeStops: RouteStops = new Map();
  try {
    routeStops = readRouteStops(bytes);
  } catch {
    // Only the travel price and crowding need these stops, so keep the route
    // working.
  }
  return {
    routeStops,
    hasHighSpeed: runsIn(0xff << HIGH_SPEED_SHIFT),
    hasSaturdayAfternoon: runsIn(SATURDAY_AFTERNOON_MASK),
    hasSaturdayLate: runsIn(SATURDAY_LATE_MASK),
  };
}

/**
 * Keep the areas of this many mixes of ways besides walking, so that switching
 * back is quick. One search needs three when it weighs up driving: the chosen
 * mix, the same without driving, and driving alone.
 */
const MAX_KEPT_CELL_TABLES = 3;

interface AccessCellTable {
  readonly indices: readonly string[];
  readonly hexIds: ReadonlyMap<string, number>;
  readonly hexLatLngs: readonly (readonly [number, number])[];
}

/** List the areas of a mix of ways, sharing the places that `known` has. */
function buildAccessCellTable(
  indices: readonly string[],
  known?: AccessCellTable,
): AccessCellTable {
  const hexIds = new Map<string, number>();
  const hexLatLngs = indices.map((h3, id) => {
    hexIds.set(h3, id);
    const knownId = known?.hexIds.get(h3);
    return knownId === undefined ? cellToLatLng(h3) : known!.hexLatLngs[knownId]!;
  });
  return { indices, hexIds, hexLatLngs };
}

type TripLookup = (id: number) => QuickTripTimes;

/** One workplace station and the times from every hex to it. */
interface TargetTimes {
  readonly target: Target;
  readonly result: Times;
}

/**
 * Look up per-hex commute times across one or more target stops.
 *
 * Accepts either Uint16Array (current router-wasm output) or plain number[]
 * (older cached engines and test fixtures) in one flat loop.
 */
function buildTripLookup(
  results: readonly TargetTimes[],
  directWalkFor: (id: number) => number,
  walkCap: number,
): TripLookup {
  const entries = results.map(({ target, result }) => ({
    snapWalkMins: target.snapWalkMins,
    scheduled: result.scheduled_mins,
    p50: result.p50_mins,
    p90: result.p90_mins,
  }));
  return (id) => {
    const directWalk = directWalkFor(id);
    let scheduled: number | null = null;
    let p50: number | null = null;
    let p90: number | null = null;
    for (const { snapWalkMins, scheduled: s, p50: m, p90: b } of entries) {
      scheduled = minNullable(scheduled, minutes(s[id]!, snapWalkMins));
      p50 = minNullable(p50, minutes(m[id]!, snapWalkMins));
      p90 = minNullable(p90, minutes(b[id]!, snapWalkMins));
    }
    return {
      scheduledMins: capWithDirectWalk(scheduled, directWalk, walkCap),
      p50Mins: capWithDirectWalk(p50, directWalk, walkCap),
      p90Mins: capWithDirectWalk(p90, directWalk, walkCap),
    };
  };
}

/** Results for one trip, with the stations behind each workplace's times. */
interface TripResult {
  readonly time: number;
  readonly lookup: TripLookup;
  readonly pins: readonly (readonly TargetTimes[])[];
}

interface TargetTiming {
  readonly target: Target;
  readonly directWalk: number;
  readonly walkOnly: boolean;
  readonly total: number;
  readonly scheduledTotal: number;
}

/** Time a trip through one workplace station, or on foot if that is faster. */
function timeTarget(
  target: Target,
  mode: ReliabilityMode,
  times: { scheduled_mins: number; p50_mins: number; p90_mins: number },
  directWalk: number,
  walkCap: number,
): TargetTiming {
  const active =
    mode === "p90"
      ? times.p90_mins
      : mode === "p50"
        ? times.p50_mins
        : times.scheduled_mins;
  const transitTotal = minutes(active, target.snapWalkMins);
  const scheduledTotal = minutes(times.scheduled_mins, target.snapWalkMins);
  return {
    target,
    directWalk,
    walkOnly: isDirectWalkBetterOrEqual(transitTotal, directWalk, walkCap),
    total: capWithDirectWalk(transitTotal, directWalk, walkCap) ?? Infinity,
    scheduledTotal:
      capWithDirectWalk(scheduledTotal, directWalk, walkCap) ?? Infinity,
  };
}

/**
 * Choose the workplace station to show, keeping the first on a full tie. On
 * equal times, prefer less travelling, so that directions don't walk on from
 * the right station to another one beside it. This leaves out the walk from
 * home, which hex_routes_with_access doesn't give.
 */
function pickTarget<T extends TargetTiming & { readonly legMins: number }>(
  timings: readonly T[],
): T {
  const rank = ({ total, scheduledTotal, legMins, target }: T) => [
    total,
    scheduledTotal,
    legMins + target.snapWalkMins,
    target.snapWalkMins,
  ];
  return timings.reduce((best, candidate) => {
    const bestRank = rank(best);
    const candidateRank = rank(candidate);
    const i = candidateRank.findIndex((mins, i) => mins !== bestRank[i]);
    return i >= 0 && candidateRank[i]! < bestRank[i]! ? candidate : best;
  });
}

/** Take out the walk to a searched workplace, which has no name there. */
function splitOfficeWalk(target: Target, legs: readonly JourneyLeg[]) {
  const walk = legs.find((leg) => !leg.from_stop_name || !leg.to_stop_name);
  return {
    legs: legs.filter((leg) => leg !== walk),
    officeStationName: walk
      ? walk.from_stop_name || walk.to_stop_name
      : target.snappedStationName,
    officeWalkMins: walk?.duration_mins ?? target.snapWalkMins,
  };
}

function sumLegMins(legs: readonly { readonly duration_mins: number }[]): number {
  return legs.reduce((sum, leg) => sum + leg.duration_mins, 0);
}

/**
 * Return what losing a service costs: the extra minutes, or how much sooner to
 * leave for work (or later to get home) less any minutes saved on the way,
 * whichever is more. Don't add the two up, as a longer journey that arrives at
 * the same time also leaves sooner, and that is the same loss.
 */
function getLossMins(
  main: ScheduledJourney,
  backup: ScheduledJourney,
  homebound: boolean,
  day: "mins" | "dayMins" = "mins",
): number {
  if (backup.mins === null) return Infinity;
  const extraMins = backup[day]! - main[day]!;
  const leavesSoonerMins = main.leaveArriveMins![0] - backup.leaveArriveMins![0];
  const worseMins = homebound ? extraMins - leavesSoonerMins : leavesSoonerMins;
  return Math.max(extraMins, worseMins + Math.min(extraMins, 0));
}

/** Name a station's place, which can have a stop for each kind of train. */
function namePlace(stop: string): string {
  const name = stop.replace(/( \([^()]*\))+$/, "").replace(/ (DLR|Tram|Thameslink)$/, "");
  return name === "Monument" ? "Bank" : name;
}

/** Return the pin to time a place by, with the key its search is held under. */
function resolveTripPin(place: PinInput): { pin: PinInput; pinKey: string } {
  // Use the station for both terminals, as its trains serve them.
  const pin = isAtGatwick(place) ? GATWICK_PIN : place;
  return { pin, pinKey: `${pin.hubId ?? ""}/${pin.lat}/${pin.lng}` };
}

type NearestStation = Pick<
  HexCommuteCell,
  | "nearestStationId"
  | "nearestStationName"
  | "nearestStationMins"
  | "accessMode"
>;

export class WasmEngine {
  public readonly hasCycles: boolean;
  public readonly hasCrime: boolean;
  public readonly hasHighSpeed: boolean;

  private readonly router: Router;
  private readonly stops = new Map<string, number>();
  private readonly stopNames = new Map<number, string>();
  private readonly stopCoords = new Map<number, readonly [number, number]>();
  private readonly stopCoordsByName = new Map<
    string,
    readonly [number, number]
  >();
  private readonly rentIds: ReadonlyMap<string, number>;
  private readonly crimeIds: ReadonlyMap<string, number>;
  private readonly neighbourhoodIds: ReadonlyMap<string, number>;
  private quickTripCache?: {
    readonly key: string;
    readonly lookups: ReadonlyMap<string, TripLookup | null>;
  };
  private readonly nearestWalk = new Map<
    string,
    { stop: number; mins: number }
  >();
  private readonly nearestRailWalk = new Map<
    string,
    { stop: number; mins: number; readonly normalMins: number }
  >();
  private nearestCycle?: NearestStations;
  private nearestDrive?: NearestStations;
  private readonly canonicalRailStationsByHex = new Map<
    string,
    { readonly id: string; readonly name: string; readonly mins: number }[]
  >();
  /** Tables besides the walking one, with the latest used last. */
  private readonly cellTables: Map<AccessMode, AccessCellTable>;
  private readonly walkTable: AccessCellTable;
  private cached?: {
    key: string;
    trips: Partial<Record<WeekdayTrip, TripResult>>;
  };

  private readonly rents: RentSnapshot;
  private readonly crime?: CrimeSnapshot;
  private readonly neighbourhood?: NeighbourhoodSnapshot;
  private readonly rentTrends?: ReadonlyMap<string, RentTrend>;
  private readonly schoolColumns: readonly (readonly [
    SchoolKey,
    Uint8Array,
  ])[];
  private readonly knowsHospitals: boolean;
  private readonly numDraws: number;
  private readonly walkSpeed: WalkSpeed;
  private readonly timetable: ReturnType<typeof readTimetable>;
  private readonly snapshots: KeptSnapshots;
  /** Time quick trips on a weekday if the data has no Saturday afternoon. */
  private readonly weekdayQuickTrips: boolean;

  constructor(
    bindings: WasmRouterBindings,
    snapshots: RemoteSnapshotBundle,
    options?: WasmEngineOptions,
  );
  /** Take over the router of an engine, which nothing may use afterwards. */
  constructor(
    bindings: WasmRouterBindings,
    snapshots: KeptSnapshots,
    options: WasmEngineOptions,
    previous: WasmEngine,
  );
  constructor(
    private readonly bindings: WasmRouterBindings,
    snapshots: KeptSnapshots & Partial<RemoteSnapshotBundle>,
    private readonly options?: WasmEngineOptions,
    previous?: WasmEngine,
  ) {
    // Only the check on the place names needs the raw neighbourhood file.
    this.snapshots = {
      ...dropRouterFiles(snapshots as RemoteSnapshotBundle),
      neighbourhoodBytes: undefined,
    };
    this.walkSpeed = options?.walkSpeed ?? "normal";
    this.numDraws = options?.numDraws ?? DEFAULT_WASM_NUM_DRAWS;
    this.timetable =
      previous?.timetable ?? readTimetable(snapshots.timetableBytes!);
    this.hasHighSpeed = this.timetable.hasHighSpeed;
    this.weekdayQuickTrips = !this.timetable.hasSaturdayAfternoon;
    this.rents = snapshots.rents;
    this.crime = snapshots.crime;
    this.neighbourhood = snapshots.neighbourhood;
    // Without borough names every area would read "Not available", so skip it.
    const areas = snapshots.neighbourhood;
    if (areas?.boroughNameIdx.some((idx) => areas.stringTable[idx])) {
      this.rentTrends = snapshots.manifest?.rentTrends;
    }
    this.schoolColumns = answerableSchoolColumns(snapshots.neighbourhood);
    // A blank means none nearby only in data built from the NHS list. Older
    // data missed hospitals outside its street map of London. Leave out GPs,
    // as the build drops branch surgeries it cannot confirm.
    this.knowsHospitals = Boolean(
      snapshots.manifest?.sources?.neighbourhood?.split(" + ").includes("NHS") &&
        areas?.hospitalWalkMins?.some((v) => v < NEIGHBOURHOOD_NO_DATA_U8),
    );
    this.hasCrime = Boolean(
      snapshots.crime && snapshots.crime.header.numHexes > 0,
    );
    const { walks, rents, crime } = snapshots;
    this.rentIds = shareAreaIds(rents.hexH3Indices);
    this.crimeIds = shareAreaIds(crime?.hexH3Indices ?? []);
    this.neighbourhoodIds = shareAreaIds(areas?.hexH3Indices ?? []);
    this.walkTable =
      previous?.walkTable ?? buildAccessCellTable(walks.hexH3Indices);
    this.cellTables = previous?.cellTables ?? new Map();
    this.nearestDrive = previous?.nearestDrive;
    if (previous) {
      this.router = previous.router;
      if (this.walkSpeed !== previous.walkSpeed) {
        this.router.load_walks(scaleWalksBytes(snapshots, this.walkSpeed));
      }
    } else {
      const scaledWalks = scaleWalksBytes(snapshots, this.walkSpeed);
      this.router =
        bindings.WasmRouter.from_snapshots.length >= 4
          ? bindings.WasmRouter.from_snapshots(
              snapshots.timetableBytes!,
              snapshots.delaysBytes!,
              scaledWalks,
              snapshots.rentsBytes!,
            )
          : bindings.WasmRouter.from_snapshots(
              snapshots.timetableBytes!,
              snapshots.delaysBytes!,
              scaledWalks,
            );
    }
    if (this.router.num_hexes() !== this.walkTable.hexIds.size)
      throw new Error("Walk table size mismatch.");

    const count = this.router.num_stops();
    for (let stop = 0; stop < count; stop++) {
      const name = this.router.stop_name(stop);
      if (name) {
        this.stops.set(name, stop);
        this.stopNames.set(stop, name);
      }
    }

    const expectedCycleStopNames = options?.expectedCycleStopNames;
    const cyclesAligned =
      expectedCycleStopNames === undefined ||
      expectedCycleStopNames.every(
        (expectedName, stop) =>
          expectedName !== undefined &&
          this.stopNames.get(stop) === expectedName,
      );
    if (snapshots.cyclesBytes && cyclesAligned) {
      try {
        this.router.load_cycles(snapshots.cyclesBytes);
      } catch {
        // Fall back to walk-only mode if router rejects the cycling table.
      }
    }
    this.hasCycles = cyclesAligned && this.router.has_cycles();
    // Invert the station CSR once so a dropped pin needs one H3 lookup.
    // Derive each bus entrance stop's approximate coordinate from its closest
    // mapped hex; rail stops use their canonical entrance hex below.
    for (let stop = 0; stop < walks.header.numStations; stop++) {
      const stopName = this.stopNames.get(stop)?.trim();
      const isBusStop = isBusStopName(stopName);
      let bestH3: string | undefined;
      let bestWalk = Infinity;
      for (
        let i = walks.stationEdgeOffsets[stop]!;
        i < walks.stationEdgeOffsets[stop + 1]!;
        i++
      ) {
        const id = walks.edgeHexIds[i]!;
        const walk = walks.edgeWalkMins[i]!;
        const h3 = walks.hexH3Indices[id];
        if (h3 && walk < (this.nearestWalk.get(h3)?.mins ?? Infinity)) {
          this.nearestWalk.set(h3, { stop, mins: walk });
        }
        if (
          h3 &&
          !isBusStop &&
          walk < (this.nearestRailWalk.get(h3)?.mins ?? Infinity)
        ) {
          this.nearestRailWalk.set(h3, { stop, mins: walk, normalMins: walk });
        }
        if (
          isBusStop &&
          (walk < bestWalk ||
            (walk === bestWalk &&
              h3 !== undefined &&
              (bestH3 === undefined || h3 < bestH3)))
        ) {
          bestWalk = walk;
          bestH3 = h3;
        }
      }
      if (isBusStop && bestH3) {
        const [lat, lng] = cellToLatLng(bestH3);
        const coords: readonly [number, number] = [lng, lat];
        this.stopCoords.set(stop, coords);
        const name = this.router.stop_name(stop);
        if (name) this.stopCoordsByName.set(name, coords);
      }
    }
    // Change the speed only after choosing stations. Rounding makes some walks
    // equal, so choosing afterwards could move a workplace to a farther one.
    for (const nearest of [this.nearestWalk, this.nearestRailWalk]) {
      for (const walk of nearest.values()) {
        walk.mins = scaleWalkMins(walk.mins, this.walkSpeed);
      }
    }
    const cyclesSnapshot =
      this.hasCycles && snapshots.cycles ? snapshots.cycles : undefined;
    this.nearestCycle = cyclesSnapshot && shareNearestStations(cyclesSnapshot);
    // Place each rail station in the hex that the snapshot gives, if there is a
    // walk to it. Older snapshots give none, but made that hex the closest, so
    // choose one by minimising (walkMins, cycleMins, h3Index), using cycle times
    // solely to break ties between walk hexes.
    for (let stop = 0; stop < walks.header.numStations; stop++) {
      const rawName = this.stopNames.get(stop);
      const stopName = rawName?.trim();
      if (!stopName || isBusStopName(stopName)) continue;
      let minWalk = Infinity;
      const tiedH3: string[] = [];
      for (
        let i = walks.stationEdgeOffsets[stop]!;
        i < walks.stationEdgeOffsets[stop + 1]!;
        i++
      ) {
        const h3 = walks.hexH3Indices[walks.edgeHexIds[i]!];
        if (!h3) continue;
        const walk = walks.edgeWalkMins[i]!;
        const isOwn = h3 === snapshots.manifest?.stationAreas?.[stop];
        if (isOwn || walk < minWalk) {
          minWalk = walk;
          tiedH3.length = 0;
          tiedH3.push(h3);
          if (isOwn) break;
        } else if (walk === minWalk) {
          tiedH3.push(h3);
        }
      }
      if (tiedH3.length === 0) continue;

      // Edges arrive in ascending H3 order, so < keeps the lowest H3 index.
      let bestH3 = tiedH3[0]!;
      if (
        tiedH3.length > 1 &&
        cyclesSnapshot &&
        stop < cyclesSnapshot.header.numStations
      ) {
        const tiedSet = new Set(tiedH3);
        let bestCycle = Infinity;
        for (
          let i = cyclesSnapshot.stationEdgeOffsets[stop]!;
          i < cyclesSnapshot.stationEdgeOffsets[stop + 1]!;
          i++
        ) {
          const h3 =
            cyclesSnapshot.hexH3Indices[cyclesSnapshot.edgeHexIds[i]!];
          if (!h3 || !tiedSet.has(h3)) continue;
          const cycle = cyclesSnapshot.edgeWalkMins[i]!;
          if (cycle < bestCycle) {
            bestCycle = cycle;
            bestH3 = h3;
          }
        }
      }
      const [lat, lng] = cellToLatLng(bestH3);
      const coords: readonly [number, number] = [lng, lat];
      this.stopCoords.set(stop, coords);
      if (rawName) this.stopCoordsByName.set(rawName, coords);
      const mins = scaleWalkMins(minWalk, this.walkSpeed);
      const entry = { id: String(stop), name: stopName, mins };
      const list = this.canonicalRailStationsByHex.get(bestH3);
      if (list) {
        list.push(entry);
      } else {
        this.canonicalRailStationsByHex.set(bestH3, [entry]);
      }
    }
    // Map platform stops (e.g. "Bank (Northern)") back to their entrance coords.
    for (let stop = walks.header.numStations; stop < count; stop++) {
      const name = this.router.stop_name(stop);
      if (!name) continue;
      const coords = this.lookupBaseStopCoords(name);
      if (coords) {
        this.stopCoords.set(stop, coords);
        this.stopCoordsByName.set(name, coords);
      }
    }
  }

  /** Return this engine, or replace it for another walking speed or data. */
  public atWalkSpeed(
    walkSpeed: WalkSpeed,
    source: KeptSnapshots = this.snapshots,
  ): WasmEngine {
    if (walkSpeed === this.walkSpeed && source === this.snapshots) return this;
    const options = { ...this.options, walkSpeed };
    return new WasmEngine(this.bindings, source, options, this);
  }

  /**
   * Add the drive times, which list stations in the rail timetable's order.
   * Throw if they don't fit this timetable.
   */
  public addDrives(drives: AccessTable, rail: WasmEngine): void {
    if (this.nearestDrive) return;
    for (let stop = 0; stop < drives.snapshot.header.numStations; stop++) {
      if (this.stopName(stop) !== rail.stopName(stop)) {
        throw new Error("Drive times are for other stations.");
      }
    }
    this.router.load_drives!(drives.bytes);
    this.nearestDrive = shareNearestStations(drives.snapshot);
  }

  public stopName(stop: number): string | undefined {
    return this.stopNames.get(stop);
  }

  public extractTransitNetwork(
    timetableBytes: Uint8Array,
  ): TransitNetworkOverlay {
    return extractTransitNetworkFromTimetable(
      timetableBytes,
      this.stopCoordsByName,
    );
  }

  private lookupBaseStopCoords(
    name: string,
  ): readonly [number, number] | undefined {
    const baseName = stripPlatformSuffix(name);
    if (!baseName) return undefined;
    const baseStop = this.stops.get(baseName);
    if (baseStop !== undefined) {
      const coords = this.stopCoords.get(baseStop);
      if (coords) return coords;
    }
    return this.stopCoordsByName.get(baseName);
  }

  private resolveStopCoords(
    stopId: number | undefined,
    stopName: string,
  ): readonly [number, number] | undefined {
    if (stopId !== undefined) {
      const byId = this.stopCoords.get(stopId);
      if (byId) return byId;
    }
    return (
      this.stopCoordsByName.get(stopName) ?? this.lookupBaseStopCoords(stopName)
    );
  }

  private mapLegs(
    legs: readonly JourneyLeg[],
    windowMask: number,
  ): RouteLeg[] {
    // Support older snapshots built before platform access times were added,
    // letting zero-minute entrance-to-platform transfers share coordinates
    // when a platform stop does not follow the "Station (Line)" naming pattern.
    const inferredById = new Map<number, readonly [number, number]>();
    const inferredByName = new Map<string, readonly [number, number]>();
    for (const leg of legs) {
      if (leg.kind !== "Transfer" || leg.duration_mins !== 0) continue;
      const from = this.resolveStopCoords(leg.from_stop_id, leg.from_stop_name);
      const to = this.resolveStopCoords(leg.to_stop_id, leg.to_stop_name);
      if (from && !to) {
        if (leg.to_stop_id !== undefined) inferredById.set(leg.to_stop_id, from);
        inferredByName.set(leg.to_stop_name, from);
      } else if (to && !from) {
        if (leg.from_stop_id !== undefined)
          inferredById.set(leg.from_stop_id, to);
        inferredByName.set(leg.from_stop_name, to);
      }
    }
    const resolve = (stopId: number | undefined, stopName: string) =>
      this.resolveStopCoords(stopId, stopName) ??
      (stopId !== undefined ? inferredById.get(stopId) : undefined) ??
      inferredByName.get(stopName);
    return legs.map((leg) =>
      routeLeg(
        leg,
        resolve(leg.from_stop_id, leg.from_stop_name),
        resolve(leg.to_stop_id, leg.to_stop_name),
        this.describePassedStops(leg, windowMask),
      ),
    );
  }

  /** Name the stops a rail leg passes and when it leaves them. */
  private describePassedStops(
    leg: JourneyLeg,
    windowMask: number,
  ): PassedStopFields {
    const { route_name: route, from_stop_id: from, to_stop_id: to } = leg;
    if (
      leg.kind !== "Transit" ||
      route === undefined ||
      from === undefined ||
      to === undefined
    ) {
      return {};
    }
    const { routeStops } = this.timetable;
    const departure = leg.departure_mins;
    const trip =
      departure === undefined
        ? undefined
        : findTripStops(
            routeStops,
            route,
            from,
            to,
            departure,
            departure + leg.duration_mins,
            windowMask,
          );
    const passed: readonly PassedStop[] | undefined =
      trip ??
      findViaStops(routeStops, route, from, to)?.map((stop) => ({ stop }));
    if (!passed) return {};
    const named = passed
      .map(({ stop, departureMins }) => ({
        name: this.stopNames.get(stop) ?? "",
        departureMins,
      }))
      // National Rail trains call at an arrival and a departure stop in turn,
      // so keep the second for its departure time.
      .filter(({ name }, index, stops) => name !== stops[index + 1]?.name);
    return {
      viaStops: named.map(({ name }) => name),
      ...(trip
        ? { viaDepartureMins: named.map((stop) => stop.departureMins!) }
        : {}),
    };
  }

  /** Pick the kind of search: timetables without high-speed trains have one. */
  private maskShift(includeHighSpeed = true): number {
    return this.hasHighSpeed && includeHighSpeed ? HIGH_SPEED_SHIFT : 0;
  }

  private resolveEffectiveAccessMode(mode?: AccessMode): AccessMode {
    const isReady = {
      walk: true,
      cycle: this.hasCycles,
      drive: this.nearestDrive !== undefined,
    };
    return filterWays(mode ?? DEFAULT_ACCESS_MODE, (way) => isReady[way]);
  }

  /** Return an area's nearest station by a way that people may use. */
  private nearestBy(way: "cycle" | "drive", mode: AccessMode, h3Index: string) {
    const nearest = way === "cycle" ? this.nearestCycle : this.nearestDrive;
    return hasWay(mode, way) ? nearest?.get(h3Index) : undefined;
  }

  private getCellTable(accessMode: AccessMode): AccessCellTable {
    if (accessMode === "walk") return this.walkTable;
    const existing = this.cellTables.get(accessMode);
    if (existing) {
      this.cellTables.delete(accessMode);
      this.cellTables.set(accessMode, existing);
      return existing;
    }

    const raw = this.router.hex_h3_indices_for_access(
      accessModeCode(accessMode),
    );
    const indices = Array.from(raw, (value) => formatH3Index(BigInt(value)));
    const table = buildAccessCellTable(indices, this.walkTable);
    this.cellTables.set(accessMode, table);
    if (this.cellTables.size > MAX_KEPT_CELL_TABLES) {
      this.cellTables.delete(this.cellTables.keys().next().value!);
    }
    return table;
  }

  private resolveTargets(pin: PinInput): readonly Target[] {
    const hub = OFFICE_HUBS.find((h) => h.id === pin.hubId);
    if (hub) {
      const stop = this.stops.get(hub.timetableStation);
      const name = stop === undefined ? undefined : this.router.stop_name(stop);
      if (stop === undefined || !name) {
        throw new Error(
          `No station in the snapshot for ${pin.label}. Choose a supported hub or drop a pin inside a mapped cell.`,
        );
      }
      return [
        {
          ...pin,
          stop,
          snappedStationId: String(stop),
          snappedStationName: name,
          snapWalkMins: pin.officeWalkMins ?? 0,
        },
      ];
    }

    const cell = latLngToCell(pin.lat, pin.lng, 9);
    const walkEdge = this.nearestWalk.get(cell);
    const railEdge = this.nearestRailWalk.get(cell);
    const targets: Target[] = [];
    const pushTarget = (edge: { stop: number; mins: number } | undefined) => {
      // Max Time to Station is for home. Keep dropped workplaces within 30 minutes.
      if (!edge || edge.mins > DEFAULT_MAX_ACCESS_MINS) return;
      const name = this.router.stop_name(edge.stop);
      if (!name) return;
      targets.push({
        ...pin,
        stop: edge.stop,
        snappedStationId: String(edge.stop),
        snappedStationName: name,
        snapWalkMins: edge.mins,
      });
    };

    // Keep the nearest rail stop alongside a closer bus stop so bus-inclusive
    // snapshots never degrade rail commutes for non-hub workplace pins.
    pushTarget(railEdge);
    // Try every station in the pin's own area too, because a quiet neighbour,
    // such as a river pier, can have the shortest walk.
    for (const { id, mins } of this.canonicalRailStationsByHex.get(cell) ?? []) {
      const stop = Number(id);
      if (stop !== railEdge?.stop) pushTarget({ stop, mins });
    }
    if (walkEdge && walkEdge.stop !== railEdge?.stop) {
      pushTarget(walkEdge);
    }

    if (targets.length === 0) {
      // Business parks and countryside have no homes, so the map skips them.
      if (!walkEdge) {
        throw new Error(
          `The map doesn't cover ${pin.label}. Choose a supported hub or drop a pin on a mapped area.`,
        );
      }
      throw new Error(
        `No mapped station within a ${DEFAULT_MAX_ACCESS_MINS}-minute walk of ${pin.label}. Choose a supported hub or drop a pin closer to a station.`,
      );
    }
    // Let the engine choose between every stop nearby and count the walk.
    const stop = this.router.workplace_stop?.(BigInt("0x" + cell));
    return stop === undefined
      ? targets
      : [
          {
            ...targets[0]!,
            stop,
            snappedStationName: "the quickest station or stop nearby",
            snapWalkMins: 0,
          },
        ];
  }

  /** List the stops that people can use, with the walk to work from each. */
  private listStops(targets: readonly Target[]): readonly OfficeStop[] {
    return targets.flatMap((target) => {
      if (target.stop < this.numStops) return [target];
      const near = this.router.stops_near!(target.stop);
      return Array.from({ length: near.length / 2 }, (_, i) => ({
        stop: near[2 * i]!,
        snapWalkMins: near[2 * i + 1]!,
      }));
    });
  }

  /** Return each loaded gateway to a place, with its allowance as the walk. */
  private gatewayTargets(
    pin: PinInput,
    gateways: readonly Gateway[],
  ): readonly Target[] {
    const targets = gateways.flatMap(({ stopNames, ...gateway }) => {
      const name = stopNames.find((candidate) => this.stops.has(candidate));
      if (name === undefined) return [];
      const stop = this.stops.get(name)!;
      return {
        ...pin,
        stop,
        snappedStationId: String(stop),
        snappedStationName: name,
        snapWalkMins: scaleWalkMins(gateway.allowanceMins, this.walkSpeed),
      };
    });
    if (targets.length === 0) {
      throw new Error(`No station for ${pin.label} in the snapshot.`);
    }
    return targets;
  }

  private housing(h3: string) {
    const id = this.rentIds.get(h3);
    const { rents } = this;
    return {
      medianRentGbp: id === undefined ? 0 : rents.medianRentGbp[id]!,
      medianRent1BedGbp: id === undefined ? 0 : rents.medianRent1BedGbp[id]!,
      medianRent2BedGbp: id === undefined ? 0 : rents.medianRent2BedGbp[id]!,
      medianRent3BedGbp: id === undefined ? 0 : rents.medianRent3BedGbp[id]!,
      medianPriceKGbp: id === undefined ? 0 : rents.medianPriceKGbp[id]!,
    };
  }

  private priceSample(
    h3: string,
  ): Pick<HexExplanation, "priceSalesCount" | "lastSoldDays"> {
    const id = this.rentIds.get(h3);
    if (id === undefined) return {};
    const { rents } = this;
    if (rents.medianPriceKGbp[id]! === 0) return {};
    const priceSalesCount = rents.priceSalesCount[id]!;
    const lastSoldDays = rents.lastSoldDays[id]!;
    return {
      ...(priceSalesCount > 0 ? { priceSalesCount } : {}),
      ...(lastSoldDays > 0 ? { lastSoldDays } : {}),
    };
  }

  private crimeCell(h3: string): Pick<HexCommuteCell, "crimeRatePer1k"> {
    if (!this.crime) return {};
    const id = this.crimeIds.get(h3);
    if (id === undefined) return {};
    const residentialRateX10 = this.crime.residentialRateX10[id]!;
    if (residentialRateX10 === 0) return {};
    return {
      crimeRatePer1k: residentialRateX10 / 10,
    };
  }

  /** Collect the crime rates that cells show, for a map drawn without them. */
  public getCrimeRates(): ReadonlyMap<string, number> {
    return new Map(
      [...this.crimeIds.keys()].flatMap((h3) => {
        const { crimeRatePer1k } = this.crimeCell(h3);
        return crimeRatePer1k === undefined
          ? []
          : [[h3, crimeRatePer1k] as const];
      }),
    );
  }

  /** Find the stations near each other, to list them as one place. */
  public getNearStations(): NearStations {
    const nb = this.neighbourhood;
    const southBank = nb?.hexH3Indices.filter((_, id) =>
      isSouthOfThames(
        nb.stringTable[nb.outcodeIdx[id]!]!,
        nb.stringTable[nb.boroughNameIdx[id]!]!,
      ),
    );
    return findNearStations(
      this.snapshots.walks,
      this.canonicalRailStationsByHex,
      new Set(southBank),
    );
  }

  /** Find the place that each area is in, or undefined without boroughs. */
  public getAreaPlaces(listed: readonly PlaceRow[]): AreaPlaces | undefined {
    const nb = this.neighbourhood;
    if (!nb || listed.length === 0) return undefined;
    const rows = [...listed];
    for (const name of MISSING_PLACES) {
      const coords = this.stopCoordsByName.get(name);
      if (coords) rows.push([name, coords[1], coords[0], 0]);
    }
    const places = findAreaPlaces(
      rows,
      nb.hexH3Indices.map((h3Index, id) => {
        const borough = nb.stringTable[nb.boroughNameIdx[id]!];
        const walk = this.nearestRailWalk.get(h3Index);
        const station = walk && {
          name: this.stopNames.get(walk.stop)!,
          // Choosing another walking speed must not rename an area.
          mins: walk.normalMins,
        };
        return { h3Index, borough, station };
      }),
    );
    return { names: rows.map(([name]) => name), places };
  }

  private crimeSummary(h3: string): CrimeSummary | undefined {
    if (!this.crime) return undefined;
    const id = this.crimeIds.get(h3);
    if (id === undefined) return undefined;
    const residentialRateX10 = this.crime.residentialRateX10[id]!;
    if (residentialRateX10 === 0) return undefined;
    return {
      residentialRatePer1k: residentialRateX10 / 10,
      totalRatePer1k: this.crime.totalRateX10[id]! / 10,
      violenceRatePer1k: this.crime.violenceRateX10[id]! / 10,
      asbOrderRatePer1k: this.crime.asbOrderRateX10[id]! / 10,
      burglaryRobberyRatePer1k: this.crime.burglaryRobberyRateX10[id]! / 10,
      vehicleRatePer1k: this.crime.vehicleRateX10[id]! / 10,
      percentileRank: this.crime.percentileRank[id]!,
      highFootfall:
        (this.crime.hexFlags[id]! & CRIME_FLAG_HIGH_FOOTFALL) !== 0,
      monthsCovered: this.crime.header.monthsCovered,
      latestYearMonth: this.crime.header.latestYearMonth,
    };
  }

  private neighbourhoodSummary(h3: string): NeighbourhoodSummary | undefined {
    if (!this.neighbourhood) return undefined;
    const id = this.neighbourhoodIds.get(h3);
    if (id === undefined) return undefined;
    const nb = this.neighbourhood;
    const boroughRaw = nb.stringTable[nb.boroughNameIdx[id]!];
    const outcodeRaw = nb.stringTable[nb.outcodeIdx[id]!];
    const bandD = nb.councilTaxBandDGbp[id]!;
    const parkRaw = nb.parkWalkMins[id]!;
    const shopRaw = nb.supermarketWalkMins[id]!;
    const gymRaw = nb.gymWalkMins[id]!;
    const gpRaw = nb.gpWalkMins?.[id];
    const hospitalRaw = nb.hospitalWalkMins?.[id];
    const gigabitRaw = nb.gigabitPct[id]!;
    const mbpsRaw = nb.medianDownloadMbps[id]!;
    const no2Raw = nb.no2Ugm3X10[id]!;
    const pm25Raw = nb.pm25Ugm3X10[id]!;

    const summary: NeighbourhoodSummary = {
      ...(boroughRaw ? { boroughName: boroughRaw } : {}),
      ...(outcodeRaw ? { outcode: outcodeRaw } : {}),
      ...(bandD > 0 ? { councilTaxBandDGbp: bandD } : {}),
      ...(parkRaw < NEIGHBOURHOOD_NO_DATA_U8 ? { parkWalkMins: parkRaw } : {}),
      ...(shopRaw < NEIGHBOURHOOD_NO_DATA_U8
        ? { supermarketWalkMins: shopRaw }
        : {}),
      ...(gymRaw < NEIGHBOURHOOD_NO_DATA_U8 ? { gymWalkMins: gymRaw } : {}),
      ...(this.schoolColumns.length > 0
        ? {
            schoolWalks: Object.fromEntries(
              this.schoolColumns.map(([key, column]) => [
                key,
                column[id]! < NEIGHBOURHOOD_NO_DATA_U8 ? column[id]! : null,
              ]),
            ),
          }
        : {}),
      ...(gpRaw !== undefined && gpRaw < NEIGHBOURHOOD_NO_DATA_U8
        ? { gpWalkMins: gpRaw }
        : {}),
      ...(hospitalRaw !== undefined && hospitalRaw < NEIGHBOURHOOD_NO_DATA_U8
        ? { hospitalWalkMins: hospitalRaw }
        : this.knowsHospitals
          ? { hospitalWalkMins: null }
          : {}),
      ...(gigabitRaw <= 100 ? { gigabitPct: gigabitRaw } : {}),
      ...(mbpsRaw > 0 ? { medianDownloadMbps: mbpsRaw } : {}),
      ...(no2Raw > 0 ? { no2Ugm3: no2Raw / 10 } : {}),
      ...(pm25Raw > 0 ? { pm25Ugm3: pm25Raw / 10 } : {}),
      ...(this.rentTrends
        ? { boroughRentTrend: this.rentTrends.get(boroughRaw ?? "") ?? null }
        : {}),
      ...(nb.noiseDb && nb.floodPct
        ? {
            noiseDb: knownU8(nb.noiseDb[id]!),
            floodPct: knownU8(nb.floodPct[id]!),
          }
        : {}),
      ...(nb.convenienceWalkMins
        ? { convenienceWalkMins: knownU8(nb.convenienceWalkMins[id]!) }
        : {}),
      ...(nb.broadband100Pct && nb.broadband30Pct
        ? {
            broadband100Pct: knownU8(nb.broadband100Pct[id]!),
            broadband30Pct: knownU8(nb.broadband30Pct[id]!),
          }
        : {}),
      ...(nb.goingOut
        ? {
            // The map data has all three counts for an area, or none of them.
            goingOut:
              nb.goingOut.pubs[id]! === NEIGHBOURHOOD_NO_DATA_U16
                ? null
                : {
                    pubs: nb.goingOut.pubs[id]!,
                    restaurants: nb.goingOut.restaurants[id]!,
                    cafes: nb.goingOut.cafes[id]!,
                  },
          }
        : {}),
      ...(nb.greenSpacePct
        ? { greenSpacePct: knownU8(nb.greenSpacePct[id]!) }
        : {}),
    };
    if (Object.keys(summary).length === 0) return undefined;
    return { ...summary, compared: compareFigures(nb, id, this.schoolColumns) };
  }

  /** Collect the figures that limit, rank and colour areas. */
  public getAreaFigures(): AreaFigures | undefined {
    const nb = this.neighbourhood;
    if (!nb) return undefined;
    // Leave out a column that is blank everywhere, so a limit on it shows as
    // unavailable instead of hiding the whole map.
    const ifKnown = <K extends string, T extends Uint8Array | Uint16Array>(
      key: K,
      column: T | undefined,
      unknown: number,
    ) =>
      (column?.some((v: number) => v !== unknown)
        ? { [key]: column }
        : {}) as Partial<Record<K, T>>;
    const columns = {
      ...ifKnown("parkWalkMins", nb.parkWalkMins, NEIGHBOURHOOD_NO_DATA_U8),
      ...ifKnown(
        "supermarketWalkMins",
        nb.supermarketWalkMins,
        NEIGHBOURHOOD_NO_DATA_U8,
      ),
      ...ifKnown("gymWalkMins", nb.gymWalkMins, NEIGHBOURHOOD_NO_DATA_U8),
      ...ifKnown("noiseDb", nb.noiseDb, NEIGHBOURHOOD_NO_DATA_U8),
      ...ifKnown("no2Ugm3X10", nb.no2Ugm3X10, 0),
      ...ifKnown("greenSpacePct", nb.greenSpacePct, NEIGHBOURHOOD_NO_DATA_U8),
      ...ifKnown("councilTaxBandDGbp", nb.councilTaxBandDGbp, 0),
    };
    if (Object.keys(columns).length === 0 && this.schoolColumns.length === 0) {
      return undefined;
    }
    return {
      h3Indexes: nb.hexH3Indices,
      schoolWalkMins: Object.fromEntries(this.schoolColumns),
      ...columns,
    };
  }

  /** Time trips home from Soho late on Saturday, if the timetable has any. */
  private searchSaturdayHome(
    accessMode: AccessMode,
    maxAccessMins: number,
  ): TripLookup | undefined {
    try {
      if (!this.timetable.hasSaturdayLate) return undefined;
      return this.queryPin(
        this.resolveTargets(hubToPinInput(getOfficeHub("soho"))),
        "saturdayLate",
        SATURDAY_HOME_DEPART_MINS,
        accessMode,
        maxAccessMins,
        null,
      ).lookup;
    } catch {
      // Leave this one time unknown, so the rest of the area still opens.
      return undefined;
    }
  }

  /** List the places that need a new search before quick trips are known. */
  private findUntimedTrips(
    accessMode: AccessMode,
    maxAccessMins: number,
    places: readonly PinInput[],
  ): readonly PinInput[] {
    const cache = this.quickTripCache;
    const isCurrent = cache?.key === `${accessMode}/${maxAccessMins}`;
    return [...QUICK_TRIP_PRESETS, ...places].filter(
      (place) => !isCurrent || !cache.lookups.has(resolveTripPin(place).pinKey),
    );
  }

  /** List the stations to time a quick trip through. */
  private quickTripTargets(pin: PinInput): readonly Target[] {
    const gateways = findGateways(pin);
    return gateways
      ? this.gatewayTargets(pin, gateways)
      : this.resolveTargets(pin);
  }

  /**
   * Run the slow searches behind quick trips, pausing after each. The router
   * keeps them, so `quickCheckTrips` is quick afterwards.
   */
  public *searchQuickTrips(
    accessMode: AccessMode,
    maxAccessMins: number,
    places: readonly PinInput[],
  ): Generator<void, void> {
    accessMode = this.resolveEffectiveAccessMode(accessMode);
    for (const place of this.findUntimedTrips(
      accessMode,
      maxAccessMins,
      places,
    )) {
      let targets: readonly Target[];
      try {
        targets = this.quickTripTargets(resolveTripPin(place).pin);
      } catch {
        // `quickCheckTrips` times a place without a station by walking.
        continue;
      }
      for (const target of targets) {
        this.queryQuickTrip([target], accessMode, maxAccessMins);
        yield;
      }
    }
  }

  private queryQuickTrip(
    targets: readonly Target[],
    accessMode: AccessMode,
    maxAccessMins: number,
  ): TripLookup {
    const timeBy = (mode: AccessMode) =>
      this.queryPin(
        targets,
        this.weekdayQuickTrips ? "morning" : "saturdayAfternoon",
        this.weekdayQuickTrips
          ? DEFAULT_COMMUTE_TIMES.morningArriveMins
          : SATURDAY_TRIPS_ARRIVE_MINS,
        mode,
        clampMaxAccessMins(maxAccessMins, mode),
        // Quick trips are occasional, so allow any number of changes.
        null,
      ).lookup;
    if (
      targets.length === 1 ||
      accessMode === "drive" ||
      !hasWay(accessMode, "drive")
    ) {
      return timeBy(accessMode);
    }
    // The router weighs up driving for one station near the place. With several,
    // compare the best drive with the best of the other ways over all of them.
    const { indices } = this.getCellTable(accessMode);
    const [timeOthers, timeDrive] = [withoutDriving(accessMode), "drive" as const].map((mode) => {
      const lookup = timeBy(mode);
      const { hexIds } = this.getCellTable(mode);
      return (id: number) => {
        const own = hexIds.get(indices[id]!);
        return own === undefined
          ? { scheduledMins: null, p50Mins: null, p90Mins: null }
          : lookup(own);
      };
    });
    return (id) => {
      const [other, drive] = [timeOthers!(id), timeDrive!(id)];
      return isWorthDriving(drive.scheduledMins, other.scheduledMins) ? drive : other;
    };
  }

  /** Time quick trips from an area without routing to the workplaces. */
  public quickCheckTrips(
    h3Index: string,
    accessMode: AccessMode,
    maxAccessMins: number,
    places: readonly PinInput[],
  ): QuickCheckTrips {
    accessMode = this.resolveEffectiveAccessMode(accessMode);
    const table = this.getCellTable(accessMode);
    const hexId = table.hexIds.get(h3Index);
    if (hexId === undefined) throw new Error(`Unknown H3 cell: ${h3Index}`);
    const key = `${accessMode}/${maxAccessMins}`;
    const cached =
      this.quickTripCache?.key === key ? this.quickTripCache.lookups : undefined;
    // Keep only the current places, so removed ones free their results.
    const lookups = new Map<string, TripLookup | null>();
    const timesTo = (place: PinInput): QuickTripTimes => {
      const { pin, pinKey } = resolveTripPin(place);
      let lookup = lookups.get(pinKey) ?? cached?.get(pinKey);
      if (lookup === undefined) {
        try {
          lookup = this.queryQuickTrip(
            this.quickTripTargets(pin),
            accessMode,
            maxAccessMins,
          );
        } catch {
          lookup = null;
        }
      }
      lookups.set(pinKey, lookup);
      if (lookup) return lookup(hexId);
      // A place with no station nearby can still be a short walk away.
      const walk = capWithDirectWalk(
        null,
        this.directWalkMinsFor(hexId, pin, table),
        directWalkCapMins(maxAccessMins),
      );
      return { scheduledMins: walk, p50Mins: walk, p90Mins: walk };
    };
    const addTimes = (pin: PinInput) => ({ ...pin, times: timesTo(pin) });
    const presets = QUICK_TRIP_PRESETS.map(addTimes);
    const placeTimes = places.map(addTimes);
    const saturdayHome =
      cached?.get("saturday") ??
      this.searchSaturdayHome(accessMode, maxAccessMins);
    if (saturdayHome) lookups.set("saturday", saturdayHome);
    this.quickTripCache = { key, lookups };
    return {
      presets,
      saturdayHomeMins: saturdayHome?.(hexId).scheduledMins,
      ...(placeTimes.length > 0 ? { places: placeTimes } : {}),
    };
  }

  /** List the stations near work and home, with none at work if no train helps. */
  public lateTrip(
    h3Index: string,
    { pin, accessMode, maxAccessMins }: LastTrainSearch,
  ): { targets: readonly OfficeStop[]; homeStops: Uint16Array } {
    // The car may be parked at a station without the later train, so with
    // driving count only the stations that people can reach without it.
    const mode = withoutDriving(this.resolveEffectiveAccessMode(accessMode));
    const table = this.getCellTable(mode);
    const hexId = table.hexIds.get(h3Index);
    const homeStops = new Set<number>();
    const addNear = (way: "walk" | "cycle", speed: WalkSpeed) => {
      const access = this.snapshots[`${way}s`];
      if (!access || !hasWay(mode, way)) return;
      const maxMins = capAccessMins(way, maxAccessMins);
      const id = access.hexH3Indices.indexOf(h3Index);
      for (let stop = 0; stop < access.header.numStations; stop++) {
        const end = access.stationEdgeOffsets[stop + 1]!;
        for (let i = access.stationEdgeOffsets[stop]!; i < end; i++) {
          if (access.edgeHexIds[i] !== id) continue;
          const mins = scaleWalkMins(access.edgeWalkMins[i]!, speed);
          if (mins <= maxMins) homeStops.add(stop);
        }
      }
    };
    addNear("walk", this.walkSpeed);
    addNear("cycle", "normal");
    const targets = this.listStops(this.resolveTargets(pin));
    const nearest = Math.min(...targets.map((target) => target.snapWalkMins));
    const needsNoTrain =
      hexId === undefined ||
      homeStops.size === 0 ||
      this.directWalkMinsFor(hexId, pin, table) <= directWalkCapMins(maxAccessMins) ||
      targets.some(
        ({ stop, snapWalkMins }) => snapWalkMins === nearest && homeStops.has(stop),
      );
    return {
      targets: needsNoTrain
        ? []
        : targets.filter(({ stop }) => !homeStops.has(stop)),
      homeStops: Uint16Array.from(homeStops),
    };
  }

  private formatNearestStation(
    edge: { stop: number; mins: number } | undefined,
    accessMode: ResolvedAccessMode = "walk",
  ): NearestStation {
    if (!edge) return {};
    const stationName = this.stopNames.get(edge.stop)?.trim();
    if (!stationName) return {};
    return {
      nearestStationId: String(edge.stop),
      nearestStationName: stationName,
      nearestStationMins: edge.mins,
      ...(accessMode !== "walk" && { accessMode }),
    };
  }

  private nearestStation(
    h3Index: string,
    accessMode: AccessMode,
    maxAccessMins: number,
  ): NearestStation {
    const maxWalkMins = hasWay(accessMode, "walk")
      ? capAccessMins("walk", maxAccessMins)
      : -1;
    const railWalk = this.nearestRailWalk.get(h3Index);
    const cycle = this.nearestBy("cycle", accessMode, h3Index);
    const drive = this.nearestBy("drive", accessMode, h3Index);
    // Prefer rail stations over ubiquitous bus clusters, and walking there to
    // a ride that takes as long, as router-core does.
    const near = [
      ...(railWalk && railWalk.mins <= maxWalkMins ? [railWalk] : []),
      ...(cycle && cycle.mins <= capAccessMins("cycle", maxAccessMins)
        ? [cycle]
        : []),
    ].sort((a, b) => a.mins - b.mins)[0];
    // Most people near a station go there without the car, even if they have one.
    if (near) {
      return this.formatNearestStation(near, near === cycle ? "cycle" : "walk");
    }
    if (drive && drive.mins <= capAccessMins("drive", maxAccessMins)) {
      return this.formatNearestStation(drive, "drive");
    }

    // Fall back to bus-inclusive walk edges only when no rail station is within
    // reach, so genuine bus-only hexes still display their bus stop.
    const walk = this.nearestWalk.get(h3Index);
    const validWalk = walk && walk.mins <= maxWalkMins ? walk : undefined;
    return this.formatNearestStation(validWalk);
  }

  private directWalkMinsFor(
    hexId: number,
    pin: PinInput,
    table: AccessCellTable,
  ): number {
    const [lat, lng] = table.hexLatLngs[hexId]!;
    // The office could be on any side of its preset, so go there first.
    return (
      estimateDirectWalkMins(
        lat,
        lng,
        pin.lat,
        pin.lng,
        WALK_SPEEDS_KMH[this.walkSpeed],
      ) +
      (pin.officeWalkMins ?? 0)
    );
  }

  private queryPin(
    targets: readonly Target[],
    trip: TimedTrip,
    targetTimeMins: number,
    accessMode: AccessMode,
    maxAccessMins: number,
    maxChanges: MaxChanges,
    // Quick trips are occasional, so they always allow high-speed trains.
    maskShift = this.maskShift(),
    numDraws = this.numDraws,
  ): { lookup: TripLookup; results: readonly TargetTimes[] } {
    const table = this.getCellTable(accessMode);
    const n = table.indices.length;
    const results = targets.map((target) => {
      const args = queryArgs(
        trip,
        target.snapWalkMins,
        targetTimeMins,
        numDraws,
        maskShift,
      );
      const result = this.router.query_isochrone_with_access(
        target.stop,
        ...args,
        ...accessArgs(accessMode, maxAccessMins, maxChanges),
      );
      if (
        result.num_hexes !== n ||
        result.scheduled_mins.length !== n ||
        result.p50_mins.length !== n ||
        result.p90_mins.length !== n
      ) {
        throw new Error("Router result does not match the walk table.");
      }
      return { target, result };
    });
    const primary = targets[0]!;
    const walkCap = directWalkCapMins(maxAccessMins);
    const lookup = buildTripLookup(
      results,
      (id) => this.directWalkMinsFor(id, primary, table),
      walkCap,
    );
    return { lookup, results };
  }

  private horizons(
    a: readonly Target[],
    b: readonly Target[] | null,
    trip: WeekdayTrip,
    times: CommuteTimes,
    accessMode: AccessMode,
    maxAccessMins: number,
    maxChanges: MaxChanges,
    maskShift: number,
  ): TripLookup {
    const targetKey = (targets: readonly Target[] | null) =>
      targets
        ? targets
            .map((t) => `${t.stop}:${t.snapWalkMins}:${t.lat}:${t.lng}`)
            .join(",")
        : "";
    const key = [
      targetKey(a),
      targetKey(b),
      accessMode,
      maxAccessMins,
      maxChanges,
      maskShift,
    ].join("/");
    const entry = this.cached?.key === key ? this.cached : { key, trips: {} };
    this.cached = entry;

    const run = (targetTimeMins: number): TripResult => {
      if (b) {
        // Query each pin separately so per-pin direct-walk caps apply before taking max.
        const left = this.queryPin(
          a,
          trip,
          targetTimeMins,
          accessMode,
          maxAccessMins,
          maxChanges,
          maskShift,
        );
        const right = this.queryPin(
          b,
          trip,
          targetTimeMins,
          accessMode,
          maxAccessMins,
          maxChanges,
          maskShift,
        );
        const max = (x: number | null, y: number | null) =>
          x === null || y === null ? null : Math.max(x, y);
        const lookup: TripLookup = (id) => {
          const x = left.lookup(id);
          const y = right.lookup(id);
          return {
            scheduledMins: max(x.scheduledMins, y.scheduledMins),
            p50Mins: max(x.p50Mins, y.p50Mins),
            p90Mins: max(x.p90Mins, y.p90Mins),
          };
        };
        const pins = [left.results, right.results];
        return { time: targetTimeMins, lookup, pins };
      }
      const { lookup, results } = this.queryPin(
        a,
        trip,
        targetTimeMins,
        accessMode,
        maxAccessMins,
        maxChanges,
        maskShift,
      );
      return { time: targetTimeMins, lookup, pins: [results] };
    };

    const time = timeForTrip(trip, times);
    const cachedTrip = entry.trips[trip];
    const result = cachedTrip?.time === time ? cachedTrip : run(time);
    entry.trips[trip] = result;
    return result.lookup;
  }

  public computeIsochrone(request: IsochroneRequest): IsochroneResponse {
    const start = performance.now();
    const targetsA = this.resolveTargets(request.pinA);
    const targetsB = request.pinB && this.resolveTargets(request.pinB);
    const pinA = targetsA[0]!;
    const pinB = targetsB ? targetsB[0]! : null;
    const times = resolveCommuteTimes(request);
    const accessMode = this.resolveEffectiveAccessMode(request.accessMode);
    const maxAccessMins = clampMaxAccessMins(
      request.maxAccessMins,
      accessMode,
    );
    const table = this.getCellTable(accessMode);
    const lookup = this.horizons(
      targetsA,
      targetsB,
      request.trip,
      times,
      accessMode,
      maxAccessMins,
      request.maxChanges ?? null,
      this.maskShift(request.includeHighSpeed),
    );
    const walkCap = directWalkCapMins(maxAccessMins);
    const cells = table.indices.flatMap((h3Index, id) => {
      // Leave out cells whose only station is a walk beyond both 30 minutes
      // and the chosen limit, so longer walk data never alters the default map.
      if (
        (this.nearestWalk.get(h3Index)?.mins ?? 0) > walkCap &&
        !this.nearestBy("cycle", accessMode, h3Index) &&
        !this.nearestBy("drive", accessMode, h3Index)
      ) {
        return [];
      }
      const horizons = lookup(id);
      let station = this.nearestStation(h3Index, accessMode, maxAccessMins);
      if (
        !station.nearestStationId &&
        this.directWalkMinsFor(id, pinA, table) <= walkCap &&
        (pinB === null ||
          this.directWalkMinsFor(id, pinB, table) <= walkCap)
      ) {
        // Prefer a rail station (walk or cycle) over a closer bus stop when
        // rescuing direct-walk hexes beyond maxAccessMins.
        const rail = this.nearestRailWalk.get(h3Index);
        const drive = this.nearestBy("drive", accessMode, h3Index);
        const cycle = this.nearestCycle?.get(h3Index);
        if (rail && rail.mins <= walkCap) {
          station = this.formatNearestStation(rail);
        } else if (drive) station = this.formatNearestStation(drive, "drive");
        else if (cycle) station = this.formatNearestStation(cycle, "cycle");
        else {
          station = this.formatNearestStation(this.nearestWalk.get(h3Index));
        }
      }
      const canonicalStations = this.canonicalRailStationsByHex.get(h3Index);
      return {
        h3Index,
        ...horizons,
        ...this.housing(h3Index),
        ...this.crimeCell(h3Index),
        ...station,
        ...(canonicalStations ? { coLocatedStations: canonicalStations } : {}),
      };
    });
    return {
      requestId: request.requestId,
      mode: request.mode,
      pinA,
      pinB,
      cells,
      engineSource: "wasm",
      computeMs: performance.now() - start,
    };
  }

  public get numStops(): number {
    return this.router.num_stops();
  }

  /** Time one ride from a request that explainHex made. */
  public timeRide(args: RideTimingArgs): RideFigures {
    return this.router.ride_timing!(...args);
  }

  /** List a journey's rides, naming each station where it changes. */
  private listRides(
    legs: readonly JourneyLeg[],
    getArgs: (leg: JourneyLeg, index: number) => RideTimingArgs,
  ): RidesRequest["rides"] {
    if (!this.router.ride_timing) return [];
    const rides = legs.filter(({ kind }) => kind === "Transit");
    const name = (stop: string) => stripPlatformSuffix(stop) ?? stop;
    return rides.map((leg, i) => ({
      ...(i > 0 ? { from: name(leg.from_stop_name) } : {}),
      ...(i < rides.length - 1 ? { to: name(leg.to_stop_name) } : {}),
      args: getArgs(leg, i),
    }));
  }

  /** Find the route that explainHex would show for every area at once. */
  public areaRoutes(request: AreaRoutesRequest): AreaRoutes {
    const search = this.searchAreaRoutes(request);
    let step = search.next();
    while (!step.done) step = search.next();
    return step.value;
  }

  /** Do the same as `areaRoutes`, pausing between the slow parts. */
  public *searchAreaRoutes(
    request: AreaRoutesRequest,
  ): Generator<void, AreaRoutes> {
    const { mode, trip } = request;
    const targetsA = this.resolveTargets(request.pinA);
    const targetsB = request.pinB && this.resolveTargets(request.pinB);
    const times = resolveCommuteTimes(request);
    const accessMode = this.resolveEffectiveAccessMode(request.accessMode);
    const maxAccessMins = clampMaxAccessMins(request.maxAccessMins, accessMode);
    const maxChanges = request.maxChanges ?? null;
    const maskShift = this.maskShift(request.includeHighSpeed);
    const walkCap = directWalkCapMins(maxAccessMins);
    const table = this.getCellTable(accessMode);
    // Reuse the map's times, which decide between stations and walking.
    this.horizons(
      targetsA,
      targetsB,
      trip,
      times,
      accessMode,
      maxAccessMins,
      maxChanges,
      maskShift,
    );
    const { pins } = this.cached!.trips[trip]!;

    if (!this.router.hex_routes_with_access) {
      throw new Error("This version of the engine cannot list routes.");
    }
    const findRoutes = (
      results: readonly TargetTimes[],
      shift: number,
      allowed = accessMode,
    ) => {
      const ways = waysIn(allowed);
      const own = this.getCellTable(allowed);
      const options = results.map(({ target, result }) => {
        const args = queryArgs(
          trip,
          target.snapWalkMins,
          timeForTrip(trip, times),
          this.numDraws,
          shift,
        );
        const [direction, time, mask] = args;
        const { hex_routes: hexRoutes, routes: legLists, hex_ways: hexWays } =
          this.router.hex_routes_with_access!(
            target.stop,
            direction,
            time,
            mask,
            ...accessArgs(allowed, maxAccessMins, maxChanges),
          );
        if (hexRoutes.length !== own.indices.length) {
          throw new Error("Router routes do not match the walk table.");
        }
        const legMins = legLists.map(sumLegMins);
        const walkLegs: readonly JourneyLeg[] = [];
        return { target, result, hexRoutes, legLists, legMins, walkLegs, mask, hexWays };
      });
      return own.indices.map((_, id) => {
        const { walkOnly, option, total } = pickTarget(
          options.map((option) => ({
            option,
            legMins: option.legMins[option.hexRoutes[id]!] ?? 0,
            ...timeTarget(
              option.target,
              mode,
              {
                scheduled_mins: option.result.scheduled_mins[id]!,
                p50_mins: option.result.p50_mins[id]!,
                p90_mins: option.result.p90_mins[id]!,
              },
              this.directWalkMinsFor(id, option.target, own),
              walkCap,
            ),
          })),
        );
        const { target, mask, walkLegs, legLists, hexRoutes } = option;
        const route = hexRoutes[id]!;
        const legs = walkOnly
          ? walkLegs
          : route === NO_ROUTE
            ? null
            : legLists[route]!;
        return {
          legs,
          total,
          mask,
          target,
          isDriven:
            !walkOnly && ways[option.hexWays?.[id] ?? -1] === "drive",
        };
      });
    };

    // Start with the route for areas that have none, then describe only the
    // routes that areas use, as each one takes time to describe and price.
    const routes: AreaRoute[] = [{ legs: null, officeWalkMins: 0 }];
    const indexes = new Map<readonly JourneyLeg[], number>();
    const drives = new Set<string>();
    const addRoute = (
      route: ReturnType<typeof findRoutes>[number],
      id: number,
    ): number => {
      const { legs, mask, target } = route;
      if (!legs) return 0;
      if (route.isDriven) drives.add(table.indices[id]!);
      const known = indexes.get(legs);
      if (known !== undefined) return known;
      const { officeWalkMins, legs: rides } = splitOfficeWalk(target, legs);
      const described = rides.map((leg) =>
        routeLeg(leg, undefined, undefined, this.describePassedStops(leg, mask)),
      );
      const index = routes.push({ legs: described, officeWalkMins }) - 1;
      indexes.set(legs, index);
      return index;
    };
    const pinRoutes: Uint32Array[] = [];
    for (const results of pins) {
      yield;
      const best = findRoutes(results, maskShift);
      const isFast = best.map(
        ({ legs }) =>
          maskShift > 0 &&
          (legs ?? []).some((leg) => isHighSpeed(leg.route_name)),
      );
      // The engine always searches for every area, so only do it if needed.
      const normals: ((id: number) => (typeof best)[number] | undefined)[] = [];
      for (const isDriven of [true, false]) {
        if (!best.some((route, id) => isFast[id] && route.isDriven === isDriven)) {
          normals.push(() => undefined);
          continue;
        }
        // Leave out drives for areas that don't drive, so that every one of
        // them has a route to compare.
        const allowed = isDriven ? accessMode : withoutDriving(accessMode);
        const normalResults: TargetTimes[] = [];
        for (const { target } of results) {
          yield;
          const { results: found } = this.queryPin(
            [target],
            trip,
            timeForTrip(trip, times),
            allowed,
            maxAccessMins,
            maxChanges,
            0,
            // Only P50 and P90 need the simulated delays, which take the
            // longest.
            mode === "scheduled" ? 0 : undefined,
          );
          normalResults.push(...found);
        }
        yield;
        const normal = findRoutes(normalResults, 0, allowed);
        const { hexIds } = this.getCellTable(allowed);
        normals.push((id) => normal[hexIds.get(table.indices[id]!)!]);
      }
      const [byCar, others] = normals;
      yield;
      pinRoutes.push(
        Uint32Array.from(best, (route, id) => {
          const other = isFast[id] && (route.isDriven ? byCar : others)!(id);
          const avoidsHighSpeed =
            other &&
            other.total <= route.total &&
            other.isDriven === route.isDriven;
          return addRoute(avoidsHighSpeed ? other : route, id);
        }),
      );
    }
    const [pinA, pinB] = pinRoutes;
    return {
      h3Indexes: table.indices,
      routes,
      pinA: pinA!,
      pinB: pinB ?? null,
      drives,
    };
  }

  /** Find where the timetable stops short of a trip, as new data can differ. */
  public findTimetableEdge(trip: WeekdayTrip): number {
    return trip === "morning"
      ? TIMETABLE_START_MINS
      : findWindowEnd(this.timetable.routeStops, WEEKDAY_EVENING_MASK);
  }

  /**
   * Find the Scheduled time that an area would show at each time on offer,
   * pausing after each search.
   */
  public *commuteByTime(
    h3Index: string,
    request: AreaRoutesRequest,
  ): Generator<void, (number | null)[]> {
    const { trip, pinA, pinB, maxChanges = null } = request;
    const accessMode = this.resolveEffectiveAccessMode(request.accessMode);
    const maxAccessMins = clampMaxAccessMins(request.maxAccessMins, accessMode);
    const id = this.getCellTable(accessMode).hexIds.get(h3Index)!;
    const shift = this.maskShift(request.includeHighSpeed);
    // Leave out delays, as they take over ten times as long.
    const args = [accessMode, maxAccessMins, maxChanges, shift, 0] as const;
    const times: (number | null)[] = [];
    for (const time of COMMUTE_TIME_OPTIONS[trip]) {
      let longest = 0;
      for (const pin of pinB ? [pinA, pinB] : [pinA]) {
        const targets = this.resolveTargets(pin);
        const { lookup } = this.queryPin(targets, trip, time, ...args);
        longest = Math.max(longest, lookup(id).scheduledMins ?? Infinity);
        yield;
      }
      times.push(Number.isFinite(longest) ? longest : null);
    }
    return times;
  }

  /**
   * Find the best scheduled journey on a day when each service that an area's
   * shown journey rides isn't running, one service at a time. Pause before
   * each, and leave out any whose loss costs next to nothing.
   */
  public *findBackups(
    h3Index: string,
    request: AreaRoutesRequest,
  ): Generator<void, WorkplaceBackups[]> {
    const { pinA, pinB, trip } = request;
    const homebound = isHomebound(trip);
    const time = timeForTrip(trip, resolveCommuteTimes(request));
    const planTo = (
      targets: readonly Target[],
      changes: JourneyChanges = {},
    ): ScheduledJourney => {
      const { pin } = this.planJourneys(
        h3Index,
        changes.closedRoutes ? { ...request, mode: "scheduled" } : request,
        changes,
      ).choosePin(targets);
      const mins = pin.walkOnly ? pin.directWalk : pin.scheduledTotal;
      const isReachable = Number.isFinite(mins);
      // A walk all the way has no set times, so go by the chosen time.
      const anyTime = homebound
        ? ([time, time + mins] as const)
        : ([time - mins, time] as const);
      return {
        mins: isReachable ? mins : null,
        dayMins: pin.total,
        ...(isReachable ? { leaveArriveMins: pin.leaveArriveMins ?? anyTime } : {}),
        legs: pin.legs,
        stationName: pin.stationName,
        walkMins: pin.walkMins,
        directWalkMins: pin.directWalkAlt,
        accessMode: pin.accessMode,
        officeStationName: pin.officeStationName,
        officeWalkMins: pin.officeWalkMins,
      };
    };
    const findOtherStation = (
      targets: readonly Target[],
      main: ScheduledJourney,
    ): OtherStation | undefined => {
      const canFind = this.router.explain_hex_by_other_station !== undefined;
      if (!canFind || !main.legs.length || !Number.isFinite(main.dayMins)) return;
      // Find where the first train is, or the last going home, as a bus can
      // take people to it.
      const findTrain = ({ legs }: ScheduledJourney) => {
        const rides = legs.filter(({ mode }) => mode);
        if (homebound) rides.reverse();
        const train = rides.find(({ mode }) => mode !== "bus");
        const stop = train?.[homebound ? "toStop" : "fromStop"];
        return stop && namePlace(stop);
      };
      const mainPlaces = [namePlace(main.stationName!), findTrain(main)];
      const leftOut = new Set<number>();
      const leaveOut = (isUnwanted: (name: string) => boolean) => {
        for (const [stop, name] of this.stopNames) {
          if (isUnwanted(name)) leftOut.add(stop);
        }
      };
      leaveOut((name) => isBusStopName(name) || mainPlaces.includes(namePlace(name)));
      for (let numTried = -1; leftOut.size > numTried; ) {
        const other = planTo(targets, { leftOut: Uint16Array.from(leftOut) });
        if (other.dayMins > main.dayMins + MAX_OTHER_STATION_LOSS_MINS) return;
        const lossMins = getLossMins(main, other, homebound, "dayMins");
        const place = findTrain(other);
        // Look past a station that people only walk through to another's trains.
        const isBoarded = place === namePlace(other.stationName!);
        const isAnother = isBoarded && !mainPlaces.includes(place);
        if (isAnother && lossMins <= MAX_OTHER_STATION_LOSS_MINS) {
          return { ...other, lossMins };
        }
        // Leave out this stop alone, as others in the same place may do. Stop
        // at a walk all the way, which has no stop to leave out.
        numTried = leftOut.size;
        leaveOut((name) => name === other.stationName);
      }
    };
    const routeNames = this.router.route_names!();
    const workplaces: WorkplaceBackups[] = [];
    for (const place of pinB ? [pinA, pinB] : [pinA]) {
      const targets = this.resolveTargets(place);
      const main = planTo(targets);
      yield;
      const otherStation = findOtherStation(targets, main);
      const rides = main.legs.filter((leg) => leg.mode);
      const modes = new Map(
        rides.map((leg) => [nameService(leg.routeName), leg.mode]),
      );
      const backups: BackupJourney[] = [];
      for (const [service, mode] of modes) {
        yield;
        const closedRoutes = Uint16Array.from(
          routeNames.flatMap((name, route) =>
            nameService(name) === service ? [route] : [],
          ),
        );
        const backup = planTo(targets, { closedRoutes });
        const lossMins = getLossMins(main, backup, homebound);
        // Someone who didn't need their car before has to know that they do.
        const startsDriving =
          backup.accessMode === "drive" && main.accessMode !== "drive";
        const minLossMins = mode === "bus" ? MIN_BUS_LOSS_MINS : 1;
        if (lossMins < minLossMins && !startsDriving) continue;
        backups.push({ service, lossMins, ...backup });
      }
      workplaces.push({ main, backups, otherStation });
    }
    return workplaces;
  }

  /**
   * Return functions that find an area's journey to each workplace, with any
   * changes to what it can use.
   */
  private planJourneys(
    h3Index: string,
    {
      mode,
      trip,
      accessMode,
      maxAccessMins,
      maxChanges = null,
      includeHighSpeed = true,
      ...times
    }: Omit<AreaRoutesRequest, "pinA" | "pinB">,
    { closedRoutes, leftOut }: JourneyChanges = {},
  ) {
    const effectiveAccessMode = this.resolveEffectiveAccessMode(accessMode);
    const resolvedMaxAccessMins = clampMaxAccessMins(
      maxAccessMins,
      effectiveAccessMode,
    );
    const walkCap = directWalkCapMins(resolvedMaxAccessMins);
    const table = this.getCellTable(effectiveAccessMode);
    const id = table.hexIds.get(h3Index);
    if (id === undefined) throw new Error(`Unknown H3 cell: ${h3Index}`);
    const resolvedTimes = resolveCommuteTimes(times);
    const homebound = isHomebound(trip);
    const maskShift = this.maskShift(includeHighSpeed);
    const explainTarget = (
      target: Target,
      targets: readonly Target[],
      shift: number,
      allowed: AccessMode,
    ) => {
      const ownId = this.getCellTable(allowed).hexIds.get(h3Index)!;
      const args = queryArgs(
        trip,
        target.snapWalkMins,
        timeForTrip(trip, resolvedTimes),
        // Skip the simulated delays as areaRoutes does, to share its search.
        mode === "scheduled" && shift < maskShift ? 0 : this.numDraws,
        shift,
      );
      const access = accessArgs(allowed, resolvedMaxAccessMins, maxChanges);
      const [direction, time, mask] = args;
      const exp = leftOut
        ? this.router.explain_hex_by_other_station!(
            ...[ownId, target.stop, ...args, access[0], access[1], access[2]] as const,
            ...[leftOut, RELIABILITY_MODES.indexOf(mode)] as const,
          )
        : closedRoutes
        ? this.router.explain_hex_without_routes!(
            ownId,
            target.stop,
            direction,
            time,
            mask,
            access[0],
            access[1],
            access[2],
            closedRoutes,
          )
        : this.router.explain_hex_with_access(
            ownId,
            target.stop,
            ...args,
            ...access,
          );
      if (
        Number(exp.hex_index) !== ownId ||
        BigInt(exp.h3_index) !== BigInt("0x" + h3Index)
      )
        throw new Error("Router returned the wrong cell.");
      const timing = timeTarget(
        target,
        mode,
        exp,
        this.directWalkMinsFor(id, target, table),
        walkCap,
      );
      const { directWalk, walkOnly, scheduledTotal } = timing;
      const { departure_mins: departure } = exp;
      const leaveMins =
        walkOnly || departure === undefined
          ? undefined
          : departure - (homebound ? target.snapWalkMins : 0);
      const resolvedAccessMode: ResolvedAccessMode | undefined = walkOnly
        ? "walk"
        : parseResolvedAccessMode(exp.access_mode);
      // Someone who doesn't drive has no car at the station to go home in.
      const rideAccessMode =
        resolvedAccessMode === "drive"
          ? effectiveAccessMode
          : withoutDriving(effectiveAccessMode);
      const limit = describeAccessLimit(
        effectiveAccessMode,
        resolvedMaxAccessMins,
      );
      const fallbackDriver = !exp.best_station_name
        ? maxChanges === null
          ? `No reachable station within ${limit}.`
          : `No station within ${limit} has ${describeAllowedRoute(maxChanges)}.`
        : "No dominant risk reported.";
      const { legs, ...office } = splitOfficeWalk(target, exp.legs);
      const stops = this.listStops(targets);
      return {
        ...timing,
        ...office,
        stationName: walkOnly ? target.label : exp.best_station_name,
        walkMins: walkOnly ? directWalk : exp.walk_mins,
        accessMode: resolvedAccessMode,
        directWalkAlt: getDirectWalkAlternative(directWalk, walkCap),
        legMins: sumLegMins(exp.legs),
        leaveArriveMins:
          leaveMins === undefined
            ? undefined
            : ([leaveMins, leaveMins + scheduledTotal] as const),
        legs: walkOnly ? [] : this.mapLegs(legs, args[2]),
        rides:
          leaveMins === undefined
            ? []
            : this.listRides(legs, (leg, i) => [
                leg.from_stop_id!,
                leg.to_stop_id!,
                leg.departure_mins!,
                leaveMins + scheduledTotal,
                args[2],
                (maxChanges ?? MAX_ENGINE_CHANGES) - i,
                Uint16Array.from(stops, ({ stop }) => stop),
                Uint8Array.from(stops, ({ snapWalkMins }) => snapWalkMins),
                homebound
                  ? this.getCellTable(rideAccessMode).hexIds.get(h3Index)
                  : undefined,
                accessModeCode(rideAccessMode),
                resolvedMaxAccessMins,
              ]),
        driver: walkOnly
          ? formatDirectWalkDriver(nameOffice(target), directWalk, homebound)
          : exp.dominant_risk
            ? describeRisk(exp.dominant_risk)
            : fallbackDriver,
      };
    };
    const explainPin = (
      targets: readonly Target[],
      shift: number,
      allowed = effectiveAccessMode,
    ) => {
      const timings = targets.map((target) =>
        explainTarget(target, targets, shift, allowed),
      );
      const shortest = Math.min(
        ...timings.map(({ scheduledTotal }) => scheduledTotal),
      );
      return { ...pickTarget(timings), shortest };
    };
    // Find the route that unticking high-speed trains would give.
    const explainNormal = (targets: readonly Target[]) =>
      explainPin(targets, 0);
    // Avoid high-speed trains that save no time, as they cost more. Decide for
    // each workplace, as areaRoutes does.
    const choosePin = (targets: readonly Target[]) => {
      const best = explainPin(targets, maskShift);
      const isFast =
        maskShift > 0 && best.legs.some((leg) => isHighSpeed(leg.routeName));
      // Leave out drives if the best route has none, as areaRoutes does.
      const leavesOutDrives =
        hasWay(effectiveAccessMode, "drive") && best.accessMode !== "drive";
      const other = isFast
        ? explainPin(
            targets,
            0,
            leavesOutDrives ? withoutDriving(effectiveAccessMode) : undefined,
          )
        : null;
      const isSlower = other !== null && other.total > best.total;
      // A drive may not be worth it to slower trains. Don't swap it for
      // another way then, as every kind of day must go the same way.
      const stopsDriving =
        best.accessMode === "drive" && other?.accessMode !== "drive";
      const avoidsHighSpeed = other !== null && !isSlower && !stopsDriving;
      const pin = avoidsHighSpeed ? other : best;
      const shownMins = pin.walkOnly ? pin.directWalk : pin.scheduledTotal;
      return {
        pin,
        normal: !isSlower ? null : leavesOutDrives ? explainNormal(targets) : other,
        avoidsHighSpeed,
        // Another station near work, or a high-speed train, can be quicker by
        // the timetable but not in this view.
        isTimeByOtherRoute: shownMins > best.shortest,
      };
    };
    return {
      id,
      home: table.hexLatLngs[id]!,
      effectiveAccessMode,
      resolvedMaxAccessMins,
      resolvedTimes,
      maskShift,
      explainNormal,
      choosePin,
    };
  }

  public explainHex(
    h3Index: string,
    mode: ReliabilityMode,
    trip: WeekdayTrip,
    pinA: PinInput,
    pinB: PinInput | null,
    times?: Partial<CommuteTimes>,
    accessMode?: AccessMode,
    maxAccessMins?: number,
    quickTripPlaces: readonly PinInput[] = [],
    maxChanges: MaxChanges = null,
    includeHighSpeed = true,
  ): HexExplanation {
    const {
      id,
      home: [homeLat, homeLng],
      effectiveAccessMode,
      resolvedMaxAccessMins,
      resolvedTimes,
      maskShift,
      explainNormal,
      choosePin,
    } = this.planJourneys(h3Index, {
      ...times,
      mode,
      trip,
      accessMode,
      maxAccessMins,
      maxChanges,
      includeHighSpeed,
    });
    const targetsA = this.resolveTargets(pinA);
    const targetsB = pinB && this.resolveTargets(pinB);
    const primaryA = targetsA[0]!;
    const primaryB = targetsB ? targetsB[0]! : null;
    const chosenA = choosePin(targetsA);
    const chosenB = targetsB && choosePin(targetsB);
    const left = chosenA.pin;
    const right = chosenB && chosenB.pin;
    const usesHighSpeed = Boolean(chosenA.normal ?? chosenB?.normal);
    const normalA = usesHighSpeed
      ? (chosenA.normal ?? explainNormal(targetsA))
      : null;
    const normalB =
      normalA &&
      targetsB &&
      (chosenB?.normal ?? explainNormal(targetsB));
    const normalMins = Math.max(normalA?.total ?? Infinity, normalB?.total ?? 0);
    // Name the workplace if this is true of only one of the two.
    const otherRouteLabels = [
      chosenA.isTimeByOtherRoute ? primaryA.label : null,
      chosenB?.isTimeByOtherRoute ? primaryB!.label : null,
    ].filter((label) => label !== null);
    const otherRoutePrefix =
      primaryB && otherRouteLabels.length === 1
        ? `For ${otherRouteLabels[0]}, the`
        : "The";
    const useB = right && right.total > left.total;
    const rides = right
      ? [
          ...left.rides.map((ride) => ({ ...ride, workplace: "A" as const })),
          ...right.rides.map((ride) => ({ ...ride, workplace: "B" as const })),
        ]
      : left.rides;
    const primary = useB ? right : left;
    const crime = this.crimeSummary(h3Index);
    const neighbourhood = this.neighbourhoodSummary(h3Index);
    const tripArgs = [
      effectiveAccessMode,
      resolvedMaxAccessMins,
      quickTripPlaces,
    ] as const;
    return {
      h3Index,
      ...this.horizons(
        targetsA,
        targetsB,
        trip,
        resolvedTimes,
        effectiveAccessMode,
        resolvedMaxAccessMins,
        maxChanges,
        maskShift,
      )(id),
      ...(normalA && Number.isFinite(normalMins)
        ? {
            normalRoute: {
              mins: normalMins,
              legs: normalA.legs,
              walkMins: normalA.walkMins,
              pinAAccessMode: normalA.accessMode,
              pinBAccessMode: normalB?.accessMode,
              pinAWalkMins: normalA.walkMins,
              pinAOfficeWalkMins: normalA.officeWalkMins,
              pinBLegs: normalB?.legs,
              pinBWalkMins: normalB?.walkMins,
              pinBOfficeWalkMins: normalB?.officeWalkMins,
            },
          }
        : {}),
      ...this.housing(h3Index),
      ...this.priceSample(h3Index),
      ...(crime ? { crime } : {}),
      ...(neighbourhood ? { neighbourhood } : {}),
      // New searches take most of the wait, so leave them to a later request.
      ...(this.findUntimedTrips(...tripArgs).length === 0
        ? { quickTrips: this.quickCheckTrips(h3Index, ...tripArgs) }
        : { quickTripsStatus: "timing" as const }),
      ...(this.weekdayQuickTrips ? { weekdayQuickTrips: true } : {}),
      homeCoords: [homeLng, homeLat],
      officeCoords: [primaryA.lng, primaryA.lat],
      ...(primaryB ? { pinBOfficeCoords: [primaryB.lng, primaryB.lat] as const } : {}),
      bestStationName: primary.stationName,
      walkMins: primary.walkMins,
      ...(primary.accessMode ? { accessMode: primary.accessMode } : {}),
      ...(left.directWalkAlt !== undefined
        ? { directWalkMins: left.directWalkAlt }
        : {}),
      pinAStationName: left.stationName,
      pinAWalkMins: left.walkMins,
      ...(left.accessMode ? { pinAAccessMode: left.accessMode } : {}),
      pinAOfficeStationName: left.officeStationName,
      pinAOfficeWalkMins: left.officeWalkMins,
      // Leave these out where they would contradict the Scheduled time.
      ...(left.leaveArriveMins && !chosenA.isTimeByOtherRoute
        ? { leaveArriveMins: left.leaveArriveMins }
        : {}),
      legs: left.legs,
      pinBStationName: right?.stationName,
      pinBWalkMins: right?.walkMins,
      ...(right?.accessMode ? { pinBAccessMode: right.accessMode } : {}),
      ...(right
        ? {
            pinBOfficeStationName: right.officeStationName,
            pinBOfficeWalkMins: right.officeWalkMins,
          }
        : {}),
      ...(right?.directWalkAlt !== undefined
        ? { pinBDirectWalkMins: right.directWalkAlt }
        : {}),
      ...(right?.leaveArriveMins && !chosenB?.isTimeByOtherRoute
        ? { pinBLeaveArriveMins: right.leaveArriveMins }
        : {}),
      pinBLegs: right?.legs,
      degradationDriver: primaryB
        ? `The longer commute is for ${useB ? primaryB.label : primaryA.label}. ${primary.driver}`
        : left.driver,
      ...(rides.length > 0
        ? { ridesRequest: { numStops: this.numStops, rides } }
        : {}),
      reliabilityNotice:
        otherRouteLabels.length > 0
          ? `${RELIABILITY_DATA_NOTICE} ${otherRoutePrefix} Scheduled time is by ${
              [chosenA, chosenB].some(
                (pin) => pin?.avoidsHighSpeed && pin.isTimeByOtherRoute,
              )
                ? "high-speed train, but the station and legs avoid it, as it saves"
                : "another route, but the station and legs don't follow it, as it saves"
            } no time in this view.`
          : RELIABILITY_DATA_NOTICE,
    };
  }
}
