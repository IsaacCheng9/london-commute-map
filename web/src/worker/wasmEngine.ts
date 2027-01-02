import { cellToLatLng, latLngToCell } from "h3-js";
import { haversineMetres } from "./thames";
import {
  WALK_DETOUR_FACTOR,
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
  findTripStopIds,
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
  getSnapshotH3U64,
  setSnapshotH3U64,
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
import {
  WALK_SPEEDS_KMH,
  scaleWalkMins,
  scaleWalksBytes,
  trimWalksBytes,
} from "./walkSpeed";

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
  /** Existing rail engine whose route stops and walk coordinates can be shared. */
  readonly sharedFrom?: WasmEngine;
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

const NO_STOP = 65535;
const NO_MINS = 255;

interface H3IndexList {
  readonly u64: BigUint64Array;
  readonly sorted: boolean;
}

const EMPTY_H3_LIST: H3IndexList = {
  u64: new BigUint64Array(0),
  sorted: true,
};

function parseH3U64(h3: string): bigint | undefined {
  if (h3.length === 0 || h3.length > 16) return undefined;
  try {
    return BigInt("0x" + h3);
  } catch {
    return undefined;
  }
}

function isStrictlyAscending(arr: BigUint64Array): boolean {
  for (let i = 1; i < arr.length; i++) {
    if (arr[i]! <= arr[i - 1]!) return false;
  }
  return true;
}

const cachedH3Lists = new WeakMap<object, H3IndexList>();
const strippedSnapshots = new WeakMap<object, object>();

/**
 * Return the u64 H3 cells for a snapshot, reusing the parser's sorted array
 * when available or parsing hand-crafted test fixtures once.
 */
function getH3List(
  snapshot: { readonly hexH3Indices: readonly string[] } | undefined,
): H3IndexList {
  if (!snapshot) return EMPTY_H3_LIST;
  const existing = cachedH3Lists.get(snapshot);
  if (existing) return existing;
  const parsed = getSnapshotH3U64(snapshot);
  if (parsed) {
    const list: H3IndexList = { u64: parsed, sorted: true };
    cachedH3Lists.set(snapshot, list);
    return list;
  }
  const indices = snapshot.hexH3Indices;
  const u64 = new BigUint64Array(indices.length);
  let sorted = true;
  for (let i = 0; i < indices.length; i++) {
    const value = parseH3U64(indices[i]!) ?? 0n;
    u64[i] = value;
    if (i > 0 && value <= u64[i - 1]!) sorted = false;
  }
  const list: H3IndexList = { u64, sorted };
  cachedH3Lists.set(snapshot, list);
  return list;
}

/** Drop a snapshot's H3 string array while preserving its compact u64 list. */
function withoutHexStrings<
  T extends { readonly hexH3Indices: readonly string[] },
>(snapshot: T): T {
  if (snapshot.hexH3Indices.length === 0) return snapshot;
  const cached = strippedSnapshots.get(snapshot) as T | undefined;
  if (cached) return cached;
  const list = getH3List(snapshot);
  const stripped = { ...snapshot, hexH3Indices: [] as readonly string[] };
  cachedH3Lists.set(stripped, list);
  if (list.sorted) setSnapshotH3U64(stripped, list.u64);
  strippedSnapshots.set(snapshot, stripped);
  return stripped;
}

function isStrictlySortedStrings(indices: readonly string[]): boolean {
  for (let i = 1; i < indices.length; i++) {
    if (indices[i]! <= indices[i - 1]!) return false;
  }
  return true;
}

/** Find a u64 H3 cell's dense row index, or -1 if absent. */
function findH3Index(list: H3IndexList, target: bigint): number {
  const { u64, sorted } = list;
  if (!sorted) {
    for (let i = 0; i < u64.length; i++) {
      if (u64[i] === target) return i;
    }
    return -1;
  }
  let lo = 0;
  let hi = u64.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const value = u64[mid]!;
    if (value === target) return mid;
    if (value < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

/** Find a hex string's dense row index in an H3IndexList, or -1 if absent. */
function findH3String(list: H3IndexList, h3Index: string): number {
  const parsed = parseH3U64(h3Index);
  return parsed === undefined ? -1 : findH3Index(list, parsed);
}

/**
 * Map each entry in `target` to its row index in `source` (-1 if absent).
 * Uses an O(N + M) sorted merge-join on real snapshots, falling back to a
 * temporary map only for unsorted test fixtures.
 */
function buildIndexMap(target: H3IndexList, source: H3IndexList): Int32Array {
  const n = target.u64.length;
  const out = new Int32Array(n);
  out.fill(-1);
  const m = source.u64.length;
  if (n === 0 || m === 0) return out;
  if (target.sorted && source.sorted) {
    const t = target.u64;
    const s = source.u64;
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      const tv = t[i]!;
      const sv = s[j]!;
      if (tv === sv) {
        out[i] = j;
        i++;
        j++;
      } else if (tv < sv) {
        i++;
      } else {
        j++;
      }
    }
    return out;
  }
  const sourceMap = new Map<bigint, number>();
  for (let j = 0; j < m; j++) sourceMap.set(source.u64[j]!, j);
  for (let i = 0; i < n; i++) {
    const found = sourceMap.get(target.u64[i]!);
    if (found !== undefined) out[i] = found;
  }
  return out;
}

interface NearestStationTable {
  readonly h3: H3IndexList;
  readonly stop: Uint16Array;
  readonly mins: Uint8Array;
}

/**
 * Find the nearest station to each area by cycling or driving using flat typed
 * arrays. Those tables hold rail stations only, so this never gives a " (Bus)"
 * stop.
 */
function findNearestStations(table: H3WalkSnapshot): NearestStationTable {
  const h3 = getH3List(table);
  const numHexes = h3.u64.length;
  const stop = new Uint16Array(numHexes);
  stop.fill(NO_STOP);
  const mins = new Uint8Array(numHexes);
  mins.fill(NO_MINS);
  for (let s = 0; s < table.header.numStations; s++) {
    const start = table.stationEdgeOffsets[s]!;
    const end = table.stationEdgeOffsets[s + 1]!;
    for (let i = start; i < end; i++) {
      const hexId = table.edgeHexIds[i]!;
      const walkMins = table.edgeWalkMins[i]!;
      if (walkMins < mins[hexId]!) {
        mins[hexId] = walkMins;
        stop[hexId] = s;
      }
    }
  }
  return { h3, stop, mins };
}

/** Share per-file nearest-station tables across engines via their edge buffer. */
const shareNearestStations = (() => {
  const known = new WeakMap<Uint8Array, NearestStationTable>();
  return (file: H3WalkSnapshot): NearestStationTable => {
    const existing = known.get(file.edgeWalkMins);
    if (existing) return existing;
    const value = findNearestStations(file);
    known.set(file.edgeWalkMins, value);
    return value;
  };
})();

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
  return {
    ...kept,
    walksBytes: trimWalksBytes(kept.walks, kept.walksBytes),
    rents: withoutHexStrings(kept.rents),
    ...(kept.crime ? { crime: withoutHexStrings(kept.crime) } : {}),
    ...(kept.cycles ? { cycles: withoutHexStrings(kept.cycles) } : {}),
  };
}

/** Read what the page needs from a timetable, without keeping the file. */
function readTimetable(bytes: Uint8Array, sharedRouteStops?: RouteStops) {
  /** Check for trips in a time window, with none if the file is unreadable. */
  const runsIn = (window: number): boolean => {
    try {
      return hasTripsInWindow(bytes, window);
    } catch {
      return false;
    }
  };
  let routeStops: RouteStops = sharedRouteStops ?? new Map();
  if (!sharedRouteStops) {
    try {
      routeStops = readRouteStops(bytes);
    } catch {
      // Only the travel price and crowding need these stops, so keep the route
      // working.
    }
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
  readonly h3: H3IndexList;
  /** Interleaved [lat0, lng0, lat1, lng1, ...]. */
  readonly hexLatLngs: Float64Array;
}

interface IsochroneTableIndex {
  /** Maps table row -> walkTable row, or null when table === walkTable. */
  readonly walkIdx: Int32Array | null;
  readonly rentIdx: Int32Array;
  readonly crimeIdx: Int32Array | null;
  readonly cycleIdx: Int32Array | null;
  readonly driveIdx: Int32Array | null;
}

interface CanonicalRailStation {
  readonly id: string;
  readonly name: string;
  readonly mins: number;
}

interface CanonicalRailEntry {
  readonly walkHexId: number;
  readonly stop: number;
  readonly name: string;
  readonly normalMins: number;
}

/** Build per-hex canonical rail lists at a walking speed from raw entries. */
function buildCanonicalRailByWalkId(
  entries: readonly CanonicalRailEntry[],
  walkCount: number,
  stopIdStrings: readonly string[],
  walkSpeed: WalkSpeed,
): (CanonicalRailStation[] | undefined)[] {
  const byWalkId: (CanonicalRailStation[] | undefined)[] = new Array(walkCount);
  for (let i = 0; i < entries.length; i++) {
    const { walkHexId, stop, name, normalMins } = entries[i]!;
    const station: CanonicalRailStation = {
      id: stopIdStrings[stop]!,
      name,
      mins: scaleWalkMins(normalMins, walkSpeed),
    };
    const list = byWalkId[walkHexId];
    if (list) list.push(station);
    else byWalkId[walkHexId] = [station];
  }
  return byWalkId;
}

/** Scale nearest-station walk minutes from normal-speed minutes. */
function scaleNearestWalkMins(
  stops: Uint16Array,
  normalMins: Uint8Array,
  walkSpeed: WalkSpeed,
): Uint8Array {
  if (walkSpeed === "normal") return normalMins;
  const scaled = new Uint8Array(normalMins.length);
  scaled.fill(NO_MINS);
  for (let id = 0; id < normalMins.length; id++) {
    if (stops[id] !== NO_STOP) {
      scaled[id] = scaleWalkMins(normalMins[id]!, walkSpeed);
    }
  }
  return scaled;
}

/**
 * Verify that `stopNames` matches a rail engine's stops with bus entrance stops
 * inserted between rail entrances (`0..cutoff-1`) and rail platforms.
 */
function matchSharedRouteStopShift(
  stopNames: readonly (string | undefined)[],
  railStopNames: readonly (string | undefined)[],
  railStationCutoff: number,
): { readonly cutoff: number; readonly shift: number } | undefined {
  const shift = stopNames.length - railStopNames.length;
  if (shift < 0) return undefined;
  for (let s = 0; s < railStopNames.length; s++) {
    const mapped = s < railStationCutoff ? s : s + shift;
    if (stopNames[mapped] !== railStopNames[s]) return undefined;
  }
  return { cutoff: railStationCutoff, shift };
}

/** List the areas of a mix of ways, sharing coordinates and strings from `known`. */
function buildAccessCellTable(
  h3: H3IndexList,
  rawIndices?: readonly string[],
  known?: AccessCellTable,
): AccessCellTable {
  const n = h3.u64.length;
  const hexLatLngs = new Float64Array(2 * n);
  if (!known && rawIndices) {
    for (let id = 0; id < n; id++) {
      const [lat, lng] = cellToLatLng(rawIndices[id]!);
      hexLatLngs[2 * id] = lat;
      hexLatLngs[2 * id + 1] = lng;
    }
    return { indices: rawIndices, h3, hexLatLngs };
  }
  const knownMap = known ? buildIndexMap(h3, known.h3) : null;
  const indices: string[] = new Array(n);
  for (let id = 0; id < n; id++) {
    const knownId = knownMap ? knownMap[id]! : -1;
    if (knownId >= 0) {
      indices[id] = known!.indices[knownId]!;
      hexLatLngs[2 * id] = known!.hexLatLngs[2 * knownId]!;
      hexLatLngs[2 * id + 1] = known!.hexLatLngs[2 * knownId + 1]!;
    } else {
      const str = rawIndices ? rawIndices[id]! : formatH3Index(h3.u64[id]!);
      indices[id] = str;
      const [lat, lng] = cellToLatLng(str);
      hexLatLngs[2 * id] = lat;
      hexLatLngs[2 * id + 1] = lng;
    }
  }
  return { indices, h3, hexLatLngs };
}

/**
 * Compute conservative latitude/longitude degrees beyond which a direct walk
 * cannot fit inside `walkCap`, so distant cells skip haversine trig calls.
 */
function directWalkMaxLatDiff(
  pin: PinInput,
  walkCap: number,
  speedKmh: number,
): number {
  const budget = walkCap - (pin.officeWalkMins ?? 0);
  if (budget < 0) return -1;
  // 1 degree of latitude is ~111.195 km; 111 km/deg is a strict lower bound.
  return ((budget * speedKmh) / (60 * WALK_DETOUR_FACTOR)) / 111;
}

function boundedDirectWalkMins(
  lat: number,
  lng: number,
  pin: PinInput,
  speedKmh: number,
  maxLatDiff: number,
  maxLngDiff: number,
  checkLng: boolean,
): number {
  if (Math.abs(lat - pin.lat) > maxLatDiff) return Infinity;
  if (checkLng && Math.abs(lat) < 60) {
    const dLng = Math.abs(lng - pin.lng);
    if (dLng > maxLngDiff && dLng < 360 - maxLngDiff) return Infinity;
  }
  return (
    estimateDirectWalkMins(lat, lng, pin.lat, pin.lng, speedKmh) +
    (pin.officeWalkMins ?? 0)
  );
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
  const sharedZeroDraw = results.every(
    ({ result }) =>
      result.p50_mins === result.scheduled_mins &&
      result.p90_mins === result.scheduled_mins,
  );
  if (sharedZeroDraw) {
    const entries = results.map(({ target, result }) => ({
      snapWalkMins: target.snapWalkMins,
      scheduled: result.scheduled_mins,
    }));
    return (id) => {
      const directWalk = directWalkFor(id);
      let scheduled: number | null = null;
      for (const { snapWalkMins, scheduled: s } of entries) {
        scheduled = minNullable(scheduled, minutes(s[id]!, snapWalkMins));
      }
      const capped = capWithDirectWalk(scheduled, directWalk, walkCap);
      return { scheduledMins: capped, p50Mins: capped, p90Mins: capped };
    };
  }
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
  if (!walk) {
    return {
      legs,
      officeStationName: target.snappedStationName,
      officeWalkMins: target.snapWalkMins,
    };
  }
  return {
    legs: legs.filter((leg) => leg !== walk),
    officeStationName: walk.from_stop_name || walk.to_stop_name,
    officeWalkMins: walk.duration_mins,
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

export class WasmEngine {
  public readonly hasCycles: boolean;
  public readonly hasCrime: boolean;
  public readonly hasHighSpeed: boolean;

  private readonly router: Router;
  private readonly stops: Map<string, number>;
  private readonly stopNames: (string | undefined)[];
  private readonly stopTrimmedNames: (string | undefined)[];
  private readonly stopIdStrings: string[];
  private readonly stopCoords: (readonly [number, number] | undefined)[];
  private readonly stopCoordsByName: Map<string, readonly [number, number]>;
  private readonly rentsH3: H3IndexList;
  private readonly crimeH3: H3IndexList;
  private readonly neighbourhoodH3: H3IndexList;
  private quickTripCache?: {
    readonly key: string;
    readonly lookups: ReadonlyMap<string, TripLookup | null>;
  };
  private readonly nearestWalkStop: Uint16Array;
  private readonly nearestWalkMins: Uint8Array;
  private readonly nearestWalkNormalMins: Uint8Array;
  private readonly nearestRailWalkStop: Uint16Array;
  private readonly nearestRailWalkMins: Uint8Array;
  private readonly nearestRailWalkNormalMins: Uint8Array;
  private nearestCycle?: NearestStationTable;
  private nearestDrive?: NearestStationTable;
  private readonly canonicalRailEntries: readonly CanonicalRailEntry[];
  private readonly hasTiedCanonicalRailStations: boolean;
  private readonly canonicalRailByWalkId: (
    | CanonicalRailStation[]
    | undefined
  )[];
  /** Tables besides the walking one, with the latest used last. */
  private readonly cellTables: Map<AccessMode, AccessCellTable>;
  private readonly isochroneIndices = new Map<
    AccessMode,
    IsochroneTableIndex
  >();
  /** Dense normal-speed walk minutes per walk hex for queried hub stops. */
  private readonly stopWalkTables = new Map<number, Uint8Array>();
  private readonly walkTable: AccessCellTable;
  private readonly walkTableSorted: boolean;
  private readonly walkRentIdx?: Int32Array;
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
  private readonly routeStopsStationCutoff: number;
  private readonly routeStopsPlatformShift: number;
  private readonly snapshots: KeptSnapshots;
  /** Time quick trips on a weekday if the data has no Saturday afternoon. */
  private readonly weekdayQuickTrips: boolean;

  private readonly bindings: WasmRouterBindings;
  private readonly options?: Omit<WasmEngineOptions, "sharedFrom">;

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
    bindings: WasmRouterBindings,
    snapshots: KeptSnapshots & Partial<RemoteSnapshotBundle>,
    options?: WasmEngineOptions,
    previous?: WasmEngine,
  ) {
    this.bindings = bindings;
    const { sharedFrom, ...keptOptions } = options ?? {};
    this.options = options ? keptOptions : undefined;
    // Only the check on the place names needs the raw neighbourhood file.
    const dropped = dropRouterFiles(snapshots as RemoteSnapshotBundle);
    this.walkSpeed = options?.walkSpeed ?? "normal";
    this.numDraws = options?.numDraws ?? DEFAULT_WASM_NUM_DRAWS;
    this.rents = dropped.rents;
    this.crime = dropped.crime;
    this.neighbourhood = dropped.neighbourhood;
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
    const { walks } = snapshots;
    const sameWalksAsPrevious =
      previous !== undefined && walks === previous.snapshots.walks;
    this.rentsH3 = getH3List(this.rents);
    this.crimeH3 = getH3List(this.crime);
    this.neighbourhoodH3 = getH3List(areas);
    if (sameWalksAsPrevious) {
      this.walkTable = previous.walkTable;
      this.walkTableSorted = previous.walkTableSorted;
    } else {
      this.walkTable = buildAccessCellTable(
        getH3List(walks),
        walks.hexH3Indices,
        sharedFrom?.walkTable,
      );
      this.walkTableSorted =
        this.walkTable.h3.sorted &&
        (getSnapshotH3U64(walks) !== undefined ||
          isStrictlySortedStrings(this.walkTable.indices));
    }
    // Share deduplicated H3 strings in snapshots.walks when built against a
    // known walkTable (e.g. busEngine reusing railEngine strings).
    const keptWalks =
      this.walkTable.indices === walks.hexH3Indices
        ? walks
        : (() => {
            const shared = { ...walks, hexH3Indices: this.walkTable.indices };
            cachedH3Lists.set(shared, this.walkTable.h3);
            if (this.walkTable.h3.sorted) {
              setSnapshotH3U64(shared, this.walkTable.h3.u64);
            }
            return shared;
          })();
    this.snapshots = {
      ...dropped,
      walks: keptWalks,
      neighbourhoodBytes: undefined,
    };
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
    const walkCount = this.walkTable.indices.length;
    if (this.router.num_hexes() !== walkCount)
      throw new Error("Walk table size mismatch.");

    const count = this.router.num_stops();
    if (sameWalksAsPrevious) {
      this.stops = previous.stops;
      this.stopNames = previous.stopNames;
      this.stopTrimmedNames = previous.stopTrimmedNames;
      this.stopIdStrings = previous.stopIdStrings;
    } else {
      this.stops = new Map();
      this.stopNames = new Array(count);
      this.stopTrimmedNames = new Array(count);
      this.stopIdStrings = new Array(count);
      for (let stop = 0; stop < count; stop++) {
        const name = this.router.stop_name(stop);
        if (name) {
          this.stops.set(name, stop);
          this.stopNames[stop] = name;
          this.stopTrimmedNames[stop] = name.trim();
          this.stopIdStrings[stop] = String(stop);
        }
      }
    }

    if (previous) {
      this.timetable = previous.timetable;
      this.routeStopsStationCutoff = previous.routeStopsStationCutoff;
      this.routeStopsPlatformShift = previous.routeStopsPlatformShift;
    } else {
      const sharedShift = sharedFrom
        ? matchSharedRouteStopShift(
            this.stopNames,
            sharedFrom.stopNames,
            sharedFrom.snapshots.walks.header.numStations,
          )
        : undefined;
      if (sharedFrom && sharedShift) {
        this.routeStopsStationCutoff = sharedShift.cutoff;
        this.routeStopsPlatformShift = sharedShift.shift;
        this.timetable = readTimetable(
          snapshots.timetableBytes!,
          sharedFrom.timetable.routeStops,
        );
      } else {
        this.routeStopsStationCutoff = 0;
        this.routeStopsPlatformShift = 0;
        this.timetable = readTimetable(snapshots.timetableBytes!);
      }
    }
    this.hasHighSpeed = this.timetable.hasHighSpeed;
    this.weekdayQuickTrips = !this.timetable.hasSaturdayAfternoon;

    if (sameWalksAsPrevious && this.rents === previous.rents) {
      this.walkRentIdx =
        previous.walkRentIdx ?? previous.isochroneIndices.get("walk")?.rentIdx;
    }

    const expectedCycleStopNames = options?.expectedCycleStopNames;
    const cyclesAligned =
      expectedCycleStopNames === undefined ||
      expectedCycleStopNames.every(
        (expectedName, stop) =>
          expectedName !== undefined &&
          this.stopNames[stop] === expectedName,
      );
    if (snapshots.cyclesBytes && cyclesAligned) {
      try {
        this.router.load_cycles(snapshots.cyclesBytes);
      } catch {
        // Fall back to walk-only mode if router rejects the cycling table.
      }
    }
    this.hasCycles = cyclesAligned && this.router.has_cycles();

    const cyclesSnapshot =
      this.hasCycles && this.snapshots.cycles
        ? this.snapshots.cycles
        : undefined;
    this.nearestCycle = cyclesSnapshot && shareNearestStations(cyclesSnapshot);

    const needsCanonicalRecompute =
      !sameWalksAsPrevious ||
      (previous.hasTiedCanonicalRailStations &&
        cyclesSnapshot !== undefined &&
        !previous.hasCycles);

    const walkLatLngs = this.walkTable.hexLatLngs;
    const walkU64 = this.walkTable.h3.u64;

    if (!needsCanonicalRecompute && sameWalksAsPrevious) {
      this.stopCoords = previous.stopCoords;
      this.stopCoordsByName = previous.stopCoordsByName;
    } else if (sameWalksAsPrevious) {
      // Clone bus coords from previous before overwriting rail and platform coords.
      this.stopCoords = previous.stopCoords.slice();
      this.stopCoordsByName = new Map(previous.stopCoordsByName);
    } else {
      this.stopCoords = new Array(count);
      this.stopCoordsByName = new Map();
    }

    if (sameWalksAsPrevious) {
      this.nearestWalkStop = previous.nearestWalkStop;
      this.nearestWalkNormalMins = previous.nearestWalkNormalMins;
      this.nearestRailWalkStop = previous.nearestRailWalkStop;
      this.nearestRailWalkNormalMins = previous.nearestRailWalkNormalMins;
      if (this.walkSpeed === previous.walkSpeed) {
        this.nearestWalkMins = previous.nearestWalkMins;
        this.nearestRailWalkMins = previous.nearestRailWalkMins;
      } else {
        this.nearestWalkMins = scaleNearestWalkMins(
          this.nearestWalkStop,
          this.nearestWalkNormalMins,
          this.walkSpeed,
        );
        this.nearestRailWalkMins = scaleNearestWalkMins(
          this.nearestRailWalkStop,
          this.nearestRailWalkNormalMins,
          this.walkSpeed,
        );
      }
    } else {
      this.nearestWalkStop = new Uint16Array(walkCount);
      this.nearestWalkStop.fill(NO_STOP);
      this.nearestWalkNormalMins = new Uint8Array(walkCount);
      this.nearestWalkNormalMins.fill(NO_MINS);
      this.nearestRailWalkStop = new Uint16Array(walkCount);
      this.nearestRailWalkStop.fill(NO_STOP);
      this.nearestRailWalkNormalMins = new Uint8Array(walkCount);
      this.nearestRailWalkNormalMins.fill(NO_MINS);

      // Invert the station CSR once into flat typed arrays.
      // Derive each bus entrance stop's approximate coordinate from its closest
      // mapped hex; rail stops use their canonical entrance hex below.
      for (let stop = 0; stop < walks.header.numStations; stop++) {
        const stopName = this.stopTrimmedNames[stop];
        const isBusStop = isBusStopName(stopName);
        let bestHexId = -1;
        let bestWalk = Infinity;
        const startEdge = walks.stationEdgeOffsets[stop]!;
        const endEdge = walks.stationEdgeOffsets[stop + 1]!;
        for (let i = startEdge; i < endEdge; i++) {
          const id = walks.edgeHexIds[i]!;
          if (id >= walkCount) continue;
          const walk = walks.edgeWalkMins[i]!;
          if (walk < this.nearestWalkNormalMins[id]!) {
            this.nearestWalkNormalMins[id] = walk;
            this.nearestWalkStop[id] = stop;
          }
          if (!isBusStop && walk < this.nearestRailWalkNormalMins[id]!) {
            this.nearestRailWalkNormalMins[id] = walk;
            this.nearestRailWalkStop[id] = stop;
          }
          if (
            isBusStop &&
            (walk < bestWalk ||
              (walk === bestWalk &&
                (bestHexId < 0 || walkU64[id]! < walkU64[bestHexId]!)))
          ) {
            bestWalk = walk;
            bestHexId = id;
          }
        }
        if (isBusStop && bestHexId >= 0) {
          const coords: readonly [number, number] = [
            walkLatLngs[2 * bestHexId + 1]!,
            walkLatLngs[2 * bestHexId]!,
          ];
          this.stopCoords[stop] = coords;
          const name = this.stopNames[stop];
          if (name) this.stopCoordsByName.set(name, coords);
        }
      }
      // Change the speed only after choosing stations. Rounding makes some walks
      // equal, so choosing afterwards could move a workplace to a farther one.
      this.nearestWalkMins = scaleNearestWalkMins(
        this.nearestWalkStop,
        this.nearestWalkNormalMins,
        this.walkSpeed,
      );
      this.nearestRailWalkMins = scaleNearestWalkMins(
        this.nearestRailWalkStop,
        this.nearestRailWalkNormalMins,
        this.walkSpeed,
      );
    }

    if (!needsCanonicalRecompute && sameWalksAsPrevious) {
      this.canonicalRailEntries = previous.canonicalRailEntries;
      this.hasTiedCanonicalRailStations = previous.hasTiedCanonicalRailStations;
      this.canonicalRailByWalkId =
        this.walkSpeed === previous.walkSpeed
          ? previous.canonicalRailByWalkId
          : buildCanonicalRailByWalkId(
              this.canonicalRailEntries,
              walkCount,
              this.stopIdStrings,
              this.walkSpeed,
            );
    } else {
      const cyclesU64 = cyclesSnapshot ? getH3List(cyclesSnapshot).u64 : null;
      const stationAreas = snapshots.manifest?.stationAreas;
      const entries: CanonicalRailEntry[] = [];
      let hadTies = false;
      // Place each rail station in the hex that the snapshot gives, if there is a
      // walk to it. Older snapshots give none, but made that hex the closest, so
      // choose one by minimising (walkMins, cycleMins, h3Index), using cycle times
      // solely to break ties between walk hexes.
      const tiedHexIds: number[] = [];
      for (let stop = 0; stop < walks.header.numStations; stop++) {
        const rawName = this.stopNames[stop];
        const stopName = this.stopTrimmedNames[stop];
        if (!stopName || isBusStopName(stopName)) continue;
        let minWalk = Infinity;
        tiedHexIds.length = 0;
        const ownArea = stationAreas?.[stop];
        const ownU64 = ownArea ? parseH3U64(ownArea) : undefined;
        for (
          let i = walks.stationEdgeOffsets[stop]!;
          i < walks.stationEdgeOffsets[stop + 1]!;
          i++
        ) {
          const hexId = walks.edgeHexIds[i]!;
          if (hexId >= walkCount) continue;
          const walk = walks.edgeWalkMins[i]!;
          const isOwn = ownU64 !== undefined && walkU64[hexId] === ownU64;
          if (isOwn || walk < minWalk) {
            minWalk = walk;
            tiedHexIds.length = 0;
            tiedHexIds.push(hexId);
            if (isOwn) break;
          } else if (walk === minWalk) {
            tiedHexIds.push(hexId);
          }
        }
        if (tiedHexIds.length === 0) continue;
        if (tiedHexIds.length > 1) hadTies = true;

        // Edges arrive in ascending H3 order, so < keeps the lowest H3 index.
        let bestHexId = tiedHexIds[0]!;
        if (
          tiedHexIds.length > 1 &&
          cyclesSnapshot &&
          cyclesU64 &&
          stop < cyclesSnapshot.header.numStations
        ) {
          const tiedU64ToWalkId = new Map<bigint, number>();
          for (const id of tiedHexIds) tiedU64ToWalkId.set(walkU64[id]!, id);
          let bestCycle = Infinity;
          for (
            let i = cyclesSnapshot.stationEdgeOffsets[stop]!;
            i < cyclesSnapshot.stationEdgeOffsets[stop + 1]!;
            i++
          ) {
            const cycleHexId = cyclesSnapshot.edgeHexIds[i]!;
            if (cycleHexId >= cyclesU64.length) continue;
            const matchedWalkId = tiedU64ToWalkId.get(cyclesU64[cycleHexId]!);
            if (matchedWalkId === undefined) continue;
            const cycle = cyclesSnapshot.edgeWalkMins[i]!;
            if (cycle < bestCycle) {
              bestCycle = cycle;
              bestHexId = matchedWalkId;
            }
          }
        }
        const coords: readonly [number, number] = [
          walkLatLngs[2 * bestHexId + 1]!,
          walkLatLngs[2 * bestHexId]!,
        ];
        this.stopCoords[stop] = coords;
        if (rawName) this.stopCoordsByName.set(rawName, coords);
        entries.push({
          walkHexId: bestHexId,
          stop,
          name: stopName,
          normalMins: minWalk,
        });
      }
      this.canonicalRailEntries = entries;
      this.hasTiedCanonicalRailStations = hadTies;
      this.canonicalRailByWalkId = buildCanonicalRailByWalkId(
        entries,
        walkCount,
        this.stopIdStrings,
        this.walkSpeed,
      );
      // Map platform stops (e.g. "Bank (Northern)") back to their entrance coords.
      for (let stop = walks.header.numStations; stop < count; stop++) {
        const name = this.stopNames[stop];
        if (!name) continue;
        const coords = this.lookupBaseStopCoords(name);
        if (coords) {
          this.stopCoords[stop] = coords;
          this.stopCoordsByName.set(name, coords);
        }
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
    this.isochroneIndices.clear();
  }

  public stopName(stop: number): string | undefined {
    return this.stopNames[stop];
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
      const coords = this.stopCoords[baseStop];
      if (coords) return coords;
    }
    return this.stopCoordsByName.get(baseName);
  }

  private resolveStopCoords(
    stopId: number | undefined,
    stopName: string,
  ): readonly [number, number] | undefined {
    if (stopId !== undefined) {
      const byId = this.stopCoords[stopId];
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
    cache?: Map<string, PassedStopFields>,
    viaStopsCache?: Map<string, readonly string[]>,
    includeDepartures = true,
  ): PassedStopFields {
    const { route_name: route, from_stop_id: from, to_stop_id: to } = leg;
    if (
      leg.kind !== "Transit" ||
      leg.mode === "Bus" ||
      route === undefined ||
      from === undefined ||
      to === undefined
    ) {
      return {};
    }
    const { routeStops } = this.timetable;
    const cutoff = this.routeStopsStationCutoff;
    const shift = this.routeStopsPlatformShift;
    let queryFrom = from;
    let queryTo = to;
    if (shift > 0) {
      if (
        (from >= cutoff && from < cutoff + shift) ||
        (to >= cutoff && to < cutoff + shift)
      ) {
        return {};
      }
      if (from >= cutoff + shift) queryFrom = from - shift;
      if (to >= cutoff + shift) queryTo = to - shift;
    }
    const departure = leg.departure_mins;
    const cacheKey = cache
      ? `${route}\0${queryFrom}\0${queryTo}\0${departure ?? -1}\0${leg.duration_mins}\0${windowMask}\0${includeDepartures ? 1 : 0}`
      : undefined;
    if (cache && cacheKey !== undefined) {
      const hit = cache.get(cacheKey);
      if (hit !== undefined) return hit;
    }
    if (!includeDepartures) {
      const stopIds =
        (departure === undefined
          ? undefined
          : findTripStopIds(
              routeStops,
              route,
              queryFrom,
              queryTo,
              departure,
              departure + leg.duration_mins,
              windowMask,
            )) ?? findViaStops(routeStops, route, queryFrom, queryTo);
      if (!stopIds) {
        const empty: PassedStopFields = {};
        if (cache && cacheKey !== undefined) cache.set(cacheKey, empty);
        return empty;
      }
      const names: string[] = [];
      for (let i = 0; i < stopIds.length; i++) {
        const stop = stopIds[i]!;
        const mappedStop = shift > 0 && stop >= cutoff ? stop + shift : stop;
        const name = this.stopNames[mappedStop] ?? "";
        if (names.length === 0 || names[names.length - 1] !== name) {
          names.push(name);
        }
      }
      let viaStops: readonly string[] = names;
      if (viaStopsCache) {
        const viaKey = names.length === 0 ? "" : `\x01${names.join("\0")}`;
        const shared = viaStopsCache.get(viaKey);
        if (shared) viaStops = shared;
        else viaStopsCache.set(viaKey, viaStops);
      }
      const result: PassedStopFields = { viaStops };
      if (cache && cacheKey !== undefined) cache.set(cacheKey, result);
      return result;
    }
    const trip =
      departure === undefined
        ? undefined
        : findTripStops(
            routeStops,
            route,
            queryFrom,
            queryTo,
            departure,
            departure + leg.duration_mins,
            windowMask,
          );
    const passed: readonly PassedStop[] | undefined =
      trip ??
      findViaStops(routeStops, route, queryFrom, queryTo)?.map((stop) => ({
        stop,
      }));
    if (!passed) {
      const empty: PassedStopFields = {};
      if (cache && cacheKey !== undefined) cache.set(cacheKey, empty);
      return empty;
    }
    const named = passed
      .map(({ stop, departureMins }) => {
        const mappedStop =
          shift > 0 && stop >= cutoff ? stop + shift : stop;
        return {
          name: this.stopNames[mappedStop] ?? "",
          departureMins,
        };
      })
      // National Rail trains call at an arrival and a departure stop in turn,
      // so keep the second for its departure time.
      .filter(({ name }, index, stops) => name !== stops[index + 1]?.name);
    const result: PassedStopFields = {
      viaStops: named.map(({ name }) => name),
      ...(trip
        ? { viaDepartureMins: named.map((stop) => stop.departureMins!) }
        : {}),
    };
    if (cache && cacheKey !== undefined) cache.set(cacheKey, result);
    return result;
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
    const u64 =
      raw instanceof BigUint64Array
        ? raw
        : BigUint64Array.from(raw, (value) => BigInt(value));
    const table = buildAccessCellTable(
      { u64, sorted: isStrictlyAscending(u64) },
      undefined,
      this.walkTable,
    );
    this.cellTables.set(accessMode, table);
    if (this.cellTables.size > MAX_KEPT_CELL_TABLES) {
      const evicted = this.cellTables.keys().next().value!;
      this.cellTables.delete(evicted);
      this.isochroneIndices.delete(evicted);
    }
    return table;
  }

  private getIsochroneIndex(
    accessMode: AccessMode,
    table: AccessCellTable,
  ): IsochroneTableIndex {
    const cached = this.isochroneIndices.get(accessMode);
    if (cached) return cached;
    const isWalk = table === this.walkTable;
    const index: IsochroneTableIndex = {
      walkIdx: isWalk ? null : buildIndexMap(table.h3, this.walkTable.h3),
      rentIdx:
        isWalk && this.walkRentIdx
          ? this.walkRentIdx
          : buildIndexMap(table.h3, this.rentsH3),
      crimeIdx: this.crime ? buildIndexMap(table.h3, this.crimeH3) : null,
      cycleIdx: this.nearestCycle
        ? buildIndexMap(table.h3, this.nearestCycle.h3)
        : null,
      driveIdx: this.nearestDrive
        ? buildIndexMap(table.h3, this.nearestDrive.h3)
        : null,
    };
    this.isochroneIndices.set(accessMode, index);
    return index;
  }

  private resolveTargets(pin: PinInput): readonly Target[] {
    const hub = OFFICE_HUBS.find((h) => h.id === pin.hubId);
    if (hub) {
      const stop = this.stops.get(hub.timetableStation);
      const name = stop === undefined ? undefined : this.stopNames[stop];
      if (stop === undefined || !name) {
        throw new Error(
          `No station in the snapshot for ${pin.label}. Choose a supported hub or drop a pin inside a mapped cell.`,
        );
      }
      return [
        {
          ...pin,
          stop,
          snappedStationId: this.stopIdStrings[stop]!,
          snappedStationName: name,
          snapWalkMins: pin.officeWalkMins ?? 0,
        },
      ];
    }

    const cell = latLngToCell(pin.lat, pin.lng, 9);
    const cellU64 = BigInt("0x" + cell);
    const walkHexId = findH3Index(this.walkTable.h3, cellU64);
    const walkEdge =
      walkHexId >= 0 && this.nearestWalkStop[walkHexId] !== NO_STOP
        ? {
            stop: this.nearestWalkStop[walkHexId]!,
            mins: this.nearestWalkMins[walkHexId]!,
          }
        : undefined;
    const railEdge =
      walkHexId >= 0 && this.nearestRailWalkStop[walkHexId] !== NO_STOP
        ? {
            stop: this.nearestRailWalkStop[walkHexId]!,
            mins: this.nearestRailWalkMins[walkHexId]!,
          }
        : undefined;
    const targets: Target[] = [];
    const pushTarget = (edge: { stop: number; mins: number } | undefined) => {
      // Max Time to Station is for home. Keep dropped workplaces within 30 minutes.
      if (!edge || edge.mins > DEFAULT_MAX_ACCESS_MINS) return;
      const name = this.stopNames[edge.stop];
      if (!name) return;
      targets.push({
        ...pin,
        stop: edge.stop,
        snappedStationId: this.stopIdStrings[edge.stop]!,
        snappedStationName: name,
        snapWalkMins: edge.mins,
      });
    };

    // Keep the nearest rail stop alongside a closer bus stop so bus-inclusive
    // snapshots never degrade rail commutes for non-hub workplace pins.
    pushTarget(railEdge);
    // Try every station in the pin's own area too, because a quiet neighbour,
    // such as a river pier, can have the shortest walk.
    const canonical =
      walkHexId >= 0 ? this.canonicalRailByWalkId[walkHexId] : undefined;
    for (const { id, mins } of canonical ?? []) {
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
    const stop = this.router.workplace_stop?.(cellU64);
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
    const id = findH3String(this.rentsH3, h3);
    const { rents } = this;
    return {
      medianRentGbp: id < 0 ? 0 : rents.medianRentGbp[id]!,
      medianRent1BedGbp: id < 0 ? 0 : rents.medianRent1BedGbp[id]!,
      medianRent2BedGbp: id < 0 ? 0 : rents.medianRent2BedGbp[id]!,
      medianRent3BedGbp: id < 0 ? 0 : rents.medianRent3BedGbp[id]!,
      medianPriceKGbp: id < 0 ? 0 : rents.medianPriceKGbp[id]!,
    };
  }

  private priceSample(
    h3: string,
  ): Pick<HexExplanation, "priceSalesCount" | "lastSoldDays"> {
    const id = findH3String(this.rentsH3, h3);
    if (id < 0) return {};
    const { rents } = this;
    if (rents.medianPriceKGbp[id]! === 0) return {};
    const priceSalesCount = rents.priceSalesCount[id]!;
    const lastSoldDays = rents.lastSoldDays[id]!;
    return {
      ...(priceSalesCount > 0 ? { priceSalesCount } : {}),
      ...(lastSoldDays > 0 ? { lastSoldDays } : {}),
    };
  }

  /** Collect the crime rates that cells show, for a map drawn without them. */
  public getCrimeRates(): ReadonlyMap<string, number> {
    const rates = new Map<string, number>();
    if (!this.crime) return rates;
    const { residentialRateX10 } = this.crime;
    const crimeToWalk = buildIndexMap(this.crimeH3, this.walkTable.h3);
    const walkIndices = this.walkTable.indices;
    const crimeU64 = this.crimeH3.u64;
    for (let i = 0; i < crimeU64.length; i++) {
      const rateX10 = residentialRateX10[i]!;
      if (rateX10 === 0) continue;
      const walkId = crimeToWalk[i]!;
      const h3 =
        walkId >= 0 ? walkIndices[walkId]! : formatH3Index(crimeU64[i]!);
      rates.set(h3, rateX10 / 10);
    }
    return rates;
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
    const stationsByArea = new Map<string, readonly CanonicalRailStation[]>();
    for (let walkId = 0; walkId < this.canonicalRailByWalkId.length; walkId++) {
      const list = this.canonicalRailByWalkId[walkId];
      if (list) stationsByArea.set(this.walkTable.indices[walkId]!, list);
    }
    return findNearStations(
      this.snapshots.walks,
      stationsByArea,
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
    const nbToWalk = buildIndexMap(this.neighbourhoodH3, this.walkTable.h3);
    const walkLatLngs = this.walkTable.hexLatLngs;
    const places = findAreaPlaces(
      rows,
      nb.hexH3Indices.map((h3Index, id) => {
        const borough = nb.stringTable[nb.boroughNameIdx[id]!];
        const walkId = nbToWalk[id]!;
        const railStop =
          walkId >= 0 ? this.nearestRailWalkStop[walkId]! : NO_STOP;
        const station =
          railStop !== NO_STOP
            ? {
                name: this.stopNames[railStop]!,
                // Choosing another walking speed must not rename an area.
                mins: this.nearestRailWalkNormalMins[walkId]!,
              }
            : undefined;
        return walkId >= 0
          ? {
              h3Index,
              borough,
              station,
              lat: walkLatLngs[2 * walkId]!,
              lng: walkLatLngs[2 * walkId + 1]!,
            }
          : { h3Index, borough, station };
      }),
    );
    return { names: rows.map(([name]) => name), places };
  }

  private crimeSummary(h3: string): CrimeSummary | undefined {
    if (!this.crime) return undefined;
    const id = findH3String(this.crimeH3, h3);
    if (id < 0) return undefined;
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
    const id = findH3String(this.neighbourhoodH3, h3);
    if (id < 0) return undefined;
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
    const key = `${accessMode}/${maxAccessMins}`;
    const existing =
      this.quickTripCache?.key === key ? this.quickTripCache.lookups : undefined;
    if (this.timetable.hasSaturdayLate && !existing?.has("saturday")) {
      const saturdayHome = this.searchSaturdayHome(accessMode, maxAccessMins);
      if (saturdayHome) {
        const lookups = new Map(existing);
        lookups.set("saturday", saturdayHome);
        this.quickTripCache = { key, lookups };
      }
      yield;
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
    const { h3 } = this.getCellTable(accessMode);
    const [timeOthers, timeDrive] = [withoutDriving(accessMode), "drive" as const].map((mode) => {
      const lookup = timeBy(mode);
      const modeTable = this.getCellTable(mode);
      return (id: number) => {
        const own = findH3Index(modeTable.h3, h3.u64[id]!);
        return own < 0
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
    const hexId = findH3String(table.h3, h3Index);
    if (hexId < 0) throw new Error(`Unknown H3 cell: ${h3Index}`);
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
    const h3U64 = parseH3U64(h3Index);
    const hexId = h3U64 === undefined ? -1 : findH3Index(table.h3, h3U64);
    const homeStops = new Set<number>();
    const addNear = (way: "walk" | "cycle", speed: WalkSpeed) => {
      const access = this.snapshots[`${way}s`];
      if (!access || !hasWay(mode, way) || h3U64 === undefined) return;
      const maxMins = capAccessMins(way, maxAccessMins);
      const id = findH3Index(getH3List(access), h3U64);
      if (id < 0) return;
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
      hexId < 0 ||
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

  /**
   * Return the hub's station ID when `pin` sits at a preset hub whose stop has
   * OSM walk edges in `h3_walks.bin`.
   */
  private hubWalkStop(pin: PinInput): number | undefined {
    if (!pin.hubId) return undefined;
    const hub = OFFICE_HUBS.find((h) => h.id === pin.hubId);
    if (!hub || pin.lat !== hub.lat || pin.lng !== hub.lng) return undefined;
    const stop = this.stops.get(hub.timetableStation);
    const { walks } = this.snapshots;
    if (stop === undefined || stop >= walks.header.numStations) {
      return undefined;
    }
    if (walks.stationEdgeOffsets[stop]! >= walks.stationEdgeOffsets[stop + 1]!) {
      return undefined;
    }
    const coords = this.stopCoords[stop];
    if (
      !coords ||
      haversineMetres(coords[1], coords[0], hub.lat, hub.lng) > 600
    ) {
      return undefined;
    }
    return stop;
  }

  /**
   * Return a dense table of normal-speed OSM walk minutes to `stop` indexed by
   * walk hex ID (`NO_MINS` when unreachable within 45 min).
   */
  private getStopWalkTable(stop: number): Uint8Array {
    const cached = this.stopWalkTables.get(stop);
    if (cached) return cached;
    const { walks } = this.snapshots;
    const walkCount = this.walkTable.indices.length;
    const mins = new Uint8Array(walkCount);
    mins.fill(NO_MINS);
    const start = walks.stationEdgeOffsets[stop]!;
    const end = walks.stationEdgeOffsets[stop + 1]!;
    for (let i = start; i < end; i++) {
      const hexId = walks.edgeHexIds[i]!;
      if (hexId < walkCount) {
        mins[hexId] = walks.edgeWalkMins[i]!;
      }
    }
    if (this.stopWalkTables.size >= 4) {
      const oldest = this.stopWalkTables.keys().next().value!;
      this.stopWalkTables.delete(oldest);
    }
    this.stopWalkTables.set(stop, mins);
    return mins;
  }

  private directWalkMinsFor(
    hexId: number,
    pin: PinInput,
    table: AccessCellTable,
  ): number {
    const hubStop = this.hubWalkStop(pin);
    if (hubStop !== undefined) {
      const walkId =
        table === this.walkTable
          ? hexId
          : findH3Index(this.walkTable.h3, table.h3.u64[hexId]!);
      if (walkId >= 0) {
        const raw = this.getStopWalkTable(hubStop)[walkId]!;
        return raw === NO_MINS
          ? Infinity
          : scaleWalkMins(raw, this.walkSpeed) + (pin.officeWalkMins ?? 0);
      }
    }
    const lat = table.hexLatLngs[2 * hexId]!;
    const lng = table.hexLatLngs[2 * hexId + 1]!;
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
      // Zero-draw queries have no simulated delays, so p50 and p90 equal
      // scheduled; share the single scheduled array to avoid keeping 3 copies.
      const compact: Times =
        args[3] === 0
          ? {
              num_hexes: result.num_hexes,
              scheduled_mins: result.scheduled_mins,
              p50_mins: result.scheduled_mins,
              p90_mins: result.scheduled_mins,
            }
          : result;
      return { target, result: compact };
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
    this.horizons(
      targetsA,
      targetsB,
      request.trip,
      times,
      accessMode,
      maxAccessMins,
      request.maxChanges ?? null,
      this.maskShift(request.includeHighSpeed),
    );
    const [resultsA, resultsB] = this.cached!.trips[request.trip]!.pins;
    const idx = this.getIsochroneIndex(accessMode, table);
    const { walkIdx, rentIdx, crimeIdx, cycleIdx, driveIdx } = idx;
    const walkCap = directWalkCapMins(maxAccessMins);
    const speedKmh = WALK_SPEEDS_KMH[this.walkSpeed];
    const hubStopA = this.hubWalkStop(pinA);
    const stopWalksA =
      hubStopA !== undefined ? this.getStopWalkTable(hubStopA) : null;
    const officeWalkA = pinA.officeWalkMins ?? 0;
    const maxLatDiffA = directWalkMaxLatDiff(pinA, walkCap, speedKmh);
    const maxLngDiffA = maxLatDiffA * 2.22;
    const checkLngA = Math.abs(pinA.lat) < 60;
    const hubStopB = pinB ? this.hubWalkStop(pinB) : undefined;
    const stopWalksB =
      hubStopB !== undefined ? this.getStopWalkTable(hubStopB) : null;
    const officeWalkB = pinB?.officeWalkMins ?? 0;
    const maxLatDiffB = pinB ? directWalkMaxLatDiff(pinB, walkCap, speedKmh) : -1;
    const maxLngDiffB = maxLatDiffB * 2.22;
    const checkLngB = pinB !== null && Math.abs(pinB.lat) < 60;

    const useWalk = hasWay(accessMode, "walk");
    const useCycle =
      hasWay(accessMode, "cycle") && this.nearestCycle !== undefined;
    const useDrive =
      hasWay(accessMode, "drive") && this.nearestDrive !== undefined;
    const maxWalkMins = useWalk ? capAccessMins("walk", maxAccessMins) : -1;
    const maxCycleMins = useCycle ? capAccessMins("cycle", maxAccessMins) : -1;
    const maxDriveMins = useDrive ? capAccessMins("drive", maxAccessMins) : -1;

    const { indices, hexLatLngs } = table;
    const n = indices.length;
    const {
      nearestWalkStop,
      nearestWalkMins,
      nearestRailWalkStop,
      nearestRailWalkMins,
      stopTrimmedNames,
      stopIdStrings,
      canonicalRailByWalkId,
    } = this;
    const cycleStop = this.nearestCycle?.stop;
    const cycleMinsArr = this.nearestCycle?.mins;
    const driveStop = this.nearestDrive?.stop;
    const driveMinsArr = this.nearestDrive?.mins;
    const {
      medianRentGbp: rentMedian,
      medianRent1BedGbp: rent1Bed,
      medianRent2BedGbp: rent2Bed,
      medianRent3BedGbp: rent3Bed,
      medianPriceKGbp: rentPrice,
    } = this.rents;
    const crimeResRate = this.crime?.residentialRateX10;

    const singleA = resultsA!.length === 1;
    const a0Snap = resultsA![0]!.target.snapWalkMins;
    const a0S = resultsA![0]!.result.scheduled_mins;
    const a0M = resultsA![0]!.result.p50_mins;
    const a0B = resultsA![0]!.result.p90_mins;

    const singleB = resultsB !== undefined && resultsB.length === 1;
    const b0Snap = resultsB ? resultsB[0]!.target.snapWalkMins : 0;
    const b0S = resultsB ? resultsB[0]!.result.scheduled_mins : null;
    const b0M = resultsB ? resultsB[0]!.result.p50_mins : null;
    const b0B = resultsB ? resultsB[0]!.result.p90_mins : null;

    const minMulti = (
      results: readonly TargetTimes[],
      id: number,
      field: "scheduled_mins" | "p50_mins" | "p90_mins",
    ): number | null => {
      let best: number | null = null;
      for (let k = 0; k < results.length; k++) {
        const { target, result } = results[k]!;
        const v = result[field][id]!;
        if (v !== 65535) {
          const total = v + target.snapWalkMins;
          if (best === null || total < best) best = total;
        }
      }
      return best;
    };

    const cells: HexCommuteCell[] = [];
    for (let id = 0; id < n; id++) {
      const walkId = walkIdx ? walkIdx[id]! : id;
      const walkStop = walkId >= 0 ? nearestWalkStop[walkId]! : NO_STOP;
      const walkMinsVal = walkStop !== NO_STOP ? nearestWalkMins[walkId]! : 0;
      const cId = cycleIdx ? cycleIdx[id]! : -1;
      const hasCycleEdge = cId >= 0 && cycleStop![cId] !== NO_STOP;
      const dId = driveIdx ? driveIdx[id]! : -1;
      const hasDriveEdge = dId >= 0 && driveStop![dId] !== NO_STOP;

      // Leave out cells whose only station is a walk beyond both 30 minutes
      // and the chosen limit, so longer walk data never alters the default map.
      if (
        walkMinsVal > walkCap &&
        !(useCycle && hasCycleEdge) &&
        !(useDrive && hasDriveEdge)
      ) {
        continue;
      }

      const lat = hexLatLngs[2 * id]!;
      const lng = hexLatLngs[2 * id + 1]!;
      let directWalkA: number;
      if (stopWalksA && walkId >= 0) {
        const raw = stopWalksA[walkId]!;
        directWalkA =
          raw === NO_MINS
            ? Infinity
            : scaleWalkMins(raw, this.walkSpeed) + officeWalkA;
      } else {
        directWalkA = boundedDirectWalkMins(
          lat,
          lng,
          pinA,
          speedKmh,
          maxLatDiffA,
          maxLngDiffA,
          checkLngA,
        );
      }

      let schedA: number | null;
      let p50A: number | null;
      let p90A: number | null;
      if (singleA) {
        const s = a0S[id]!;
        const m = a0M[id]!;
        const b = a0B[id]!;
        schedA = s === 65535 ? null : s + a0Snap;
        p50A = m === 65535 ? null : m + a0Snap;
        p90A = b === 65535 ? null : b + a0Snap;
      } else {
        schedA = minMulti(resultsA!, id, "scheduled_mins");
        p50A = minMulti(resultsA!, id, "p50_mins");
        p90A = minMulti(resultsA!, id, "p90_mins");
      }
      if (directWalkA <= walkCap) {
        schedA = schedA === null ? directWalkA : Math.min(schedA, directWalkA);
        p50A = p50A === null ? directWalkA : Math.min(p50A, directWalkA);
        p90A = p90A === null ? directWalkA : Math.min(p90A, directWalkA);
      }

      let scheduledMins = schedA;
      let p50Mins = p50A;
      let p90Mins = p90A;
      let directWalkB = 0;
      if (pinB !== null && resultsB) {
        if (stopWalksB && walkId >= 0) {
          const raw = stopWalksB[walkId]!;
          directWalkB =
            raw === NO_MINS
              ? Infinity
              : scaleWalkMins(raw, this.walkSpeed) + officeWalkB;
        } else {
          directWalkB = boundedDirectWalkMins(
            lat,
            lng,
            pinB,
            speedKmh,
            maxLatDiffB,
            maxLngDiffB,
            checkLngB,
          );
        }
        let schedB: number | null;
        let p50B: number | null;
        let p90B: number | null;
        if (singleB) {
          const s = b0S![id]!;
          const m = b0M![id]!;
          const b = b0B![id]!;
          schedB = s === 65535 ? null : s + b0Snap;
          p50B = m === 65535 ? null : m + b0Snap;
          p90B = b === 65535 ? null : b + b0Snap;
        } else {
          schedB = minMulti(resultsB, id, "scheduled_mins");
          p50B = minMulti(resultsB, id, "p50_mins");
          p90B = minMulti(resultsB, id, "p90_mins");
        }
        if (directWalkB <= walkCap) {
          schedB =
            schedB === null ? directWalkB : Math.min(schedB, directWalkB);
          p50B = p50B === null ? directWalkB : Math.min(p50B, directWalkB);
          p90B = p90B === null ? directWalkB : Math.min(p90B, directWalkB);
        }
        scheduledMins =
          schedA === null || schedB === null ? null : Math.max(schedA, schedB);
        p50Mins =
          p50A === null || p50B === null ? null : Math.max(p50A, p50B);
        p90Mins =
          p90A === null || p90B === null ? null : Math.max(p90A, p90B);
      }

      // Select nearest station using the exact priority order of nearestStation:
      // 1) fastest of (railWalk <= maxWalkMins, cycle <= maxCycleMins), tie -> railWalk
      // 2) drive <= maxDriveMins
      // 3) walk (bus-inclusive) <= maxWalkMins
      const railStop = walkId >= 0 ? nearestRailWalkStop[walkId]! : NO_STOP;
      const railMins = railStop !== NO_STOP ? nearestRailWalkMins[walkId]! : NO_MINS;
      const railOk = railStop !== NO_STOP && railMins <= maxWalkMins;
      const cMins = hasCycleEdge ? cycleMinsArr![cId]! : NO_MINS;
      const cycleOk = useCycle && hasCycleEdge && cMins <= maxCycleMins;

      let stationStop = NO_STOP;
      let stationMins = 0;
      let stationMode: ResolvedAccessMode = "walk";
      if (railOk || cycleOk) {
        if (railOk && (!cycleOk || railMins <= cMins)) {
          stationStop = railStop;
          stationMins = railMins;
          stationMode = "walk";
        } else {
          stationStop = cycleStop![cId]!;
          stationMins = cMins;
          stationMode = "cycle";
        }
      } else if (useDrive && hasDriveEdge && driveMinsArr![dId]! <= maxDriveMins) {
        stationStop = driveStop![dId]!;
        stationMins = driveMinsArr![dId]!;
        stationMode = "drive";
      } else if (walkStop !== NO_STOP && walkMinsVal <= maxWalkMins) {
        stationStop = walkStop;
        stationMins = walkMinsVal;
        stationMode = "walk";
      }

      let stationName =
        stationStop !== NO_STOP ? stopTrimmedNames[stationStop] : undefined;
      if (
        !stationName &&
        directWalkA <= walkCap &&
        (pinB === null || directWalkB <= walkCap)
      ) {
        // Prefer a rail station (walk or cycle) over a closer bus stop when
        // rescuing direct-walk hexes beyond maxAccessMins.
        if (railStop !== NO_STOP && railMins <= walkCap) {
          stationStop = railStop;
          stationMins = railMins;
          stationMode = "walk";
        } else if (useDrive && hasDriveEdge) {
          stationStop = driveStop![dId]!;
          stationMins = driveMinsArr![dId]!;
          stationMode = "drive";
        } else if (hasCycleEdge) {
          stationStop = cycleStop![cId]!;
          stationMins = cMins;
          stationMode = "cycle";
        } else if (walkStop !== NO_STOP) {
          stationStop = walkStop;
          stationMins = walkMinsVal;
          stationMode = "walk";
        } else {
          stationStop = NO_STOP;
        }
        stationName =
          stationStop !== NO_STOP ? stopTrimmedNames[stationStop] : undefined;
      }

      const rId = rentIdx[id]!;
      const crId = crimeIdx ? crimeIdx[id]! : -1;
      const crimeRateX10 = crId >= 0 ? crimeResRate![crId]! : 0;
      const canonicalStations =
        walkId >= 0 ? canonicalRailByWalkId[walkId] : undefined;

      const cell: {
        -readonly [K in keyof HexCommuteCell]: HexCommuteCell[K];
      } = {
        h3Index: indices[id]!,
        scheduledMins,
        p50Mins,
        p90Mins,
        medianRentGbp: rId >= 0 ? rentMedian[rId]! : 0,
        medianRent1BedGbp: rId >= 0 ? rent1Bed[rId]! : 0,
        medianRent2BedGbp: rId >= 0 ? rent2Bed[rId]! : 0,
        medianRent3BedGbp: rId >= 0 ? rent3Bed[rId]! : 0,
        medianPriceKGbp: rId >= 0 ? rentPrice[rId]! : 0,
      };
      if (crimeRateX10 !== 0) {
        cell.crimeRatePer1k = crimeRateX10 / 10;
      }
      if (stationName) {
        cell.nearestStationId = stopIdStrings[stationStop]!;
        cell.nearestStationName = stationName;
        cell.nearestStationMins = stationMins;
        if (stationMode !== "walk") {
          cell.accessMode = stationMode;
        }
      }
      if (canonicalStations) {
        cell.coLocatedStations = canonicalStations;
      }
      cells.push(cell);
    }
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
    const speedKmh = WALK_SPEEDS_KMH[this.walkSpeed];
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

    const activeField =
      mode === "p90"
        ? "p90_mins"
        : mode === "p50"
          ? "p50_mins"
          : "scheduled_mins";

    const makeDirectWalkReader = (
      target: Target,
      own: AccessCellTable,
    ): ((id: number) => number) => {
      const hubStop = this.hubWalkStop(target);
      const officeWalk = target.officeWalkMins ?? 0;
      if (hubStop !== undefined) {
        const stopWalks = this.getStopWalkTable(hubStop);
        const walkIdx =
          own === this.walkTable
            ? null
            : buildIndexMap(own.h3, this.walkTable.h3);
        const { hexLatLngs } = own;
        return (id: number) => {
          const walkId = walkIdx ? walkIdx[id]! : id;
          if (walkId >= 0) {
            const raw = stopWalks[walkId]!;
            return raw === NO_MINS
              ? Infinity
              : scaleWalkMins(raw, this.walkSpeed) + officeWalk;
          }
          return (
            estimateDirectWalkMins(
              hexLatLngs[2 * id]!,
              hexLatLngs[2 * id + 1]!,
              target.lat,
              target.lng,
              speedKmh,
            ) + officeWalk
          );
        };
      }
      const maxLatDiff = directWalkMaxLatDiff(target, walkCap, speedKmh);
      const maxLngDiff = maxLatDiff * 2.22;
      const checkLng = Math.abs(target.lat) < 60;
      const { hexLatLngs } = own;
      return (id: number) =>
        boundedDirectWalkMins(
          hexLatLngs[2 * id]!,
          hexLatLngs[2 * id + 1]!,
          target,
          speedKmh,
          maxLatDiff,
          maxLngDiff,
          checkLng,
        );
    };

    interface RouteOption {
      readonly target: Target;
      readonly activeMins: HexMinutes;
      readonly scheduledMins: HexMinutes;
      readonly hexRoutes: readonly number[];
      readonly legLists: readonly (readonly JourneyLeg[])[];
      readonly legMins: readonly number[] | null;
      readonly walkLegs: readonly JourneyLeg[];
      readonly mask: number;
      readonly hexWays: readonly number[] | undefined;
      readonly readDirectWalk: (id: number) => number;
    }

    const loadRouteOptions = (
      results: readonly TargetTimes[],
      shift: number,
      allowed: AccessMode,
      own: AccessCellTable,
      readers?: readonly ((id: number) => number)[],
    ): RouteOption[] => {
      const needLegMins = results.length > 1;
      const targetTime = timeForTrip(trip, times);
      const access = accessArgs(allowed, maxAccessMins, maxChanges);
      return results.map(({ target, result }, k) => {
        const [direction, time, mask] = queryArgs(
          trip,
          target.snapWalkMins,
          targetTime,
          this.numDraws,
          shift,
        );
        const { hex_routes: hexRoutes, routes: legLists, hex_ways: hexWays } =
          this.router.hex_routes_with_access!(
            target.stop,
            direction,
            time,
            mask,
            ...access,
          );
        if (hexRoutes.length !== own.indices.length) {
          throw new Error("Router routes do not match the walk table.");
        }
        return {
          target,
          activeMins: result[activeField],
          scheduledMins: result.scheduled_mins,
          hexRoutes,
          legLists,
          legMins: needLegMins ? legLists.map(sumLegMins) : null,
          walkLegs: [],
          mask,
          hexWays,
          readDirectWalk: readers?.[k] ?? makeDirectWalkReader(target, own),
        };
      });
    };

    /** Pick the winning option at one hex without allocating intermediate arrays. */
    const pickOptionAt = (options: readonly RouteOption[], id: number) => {
      let bestOpt = options[0]!;
      let bestTotal = Infinity;
      let bestSched = Infinity;
      let bestTravel = Infinity;
      let bestSnap = Infinity;
      let bestWalkOnly = false;
      for (let k = 0; k < options.length; k++) {
        const opt = options[k]!;
        const snap = opt.target.snapWalkMins;
        const directWalk = opt.readDirectWalk(id);
        const rawActive = opt.activeMins[id]!;
        const transit = rawActive === 65535 ? null : rawActive + snap;
        const walkOnly = isDirectWalkBetterOrEqual(transit, directWalk, walkCap);
        const total = walkOnly ? directWalk : (transit ?? Infinity);
        const rawSched = opt.scheduledMins[id]!;
        const schedTransit = rawSched === 65535 ? null : rawSched + snap;
        const sched =
          directWalk <= walkCap
            ? schedTransit === null
              ? directWalk
              : Math.min(schedTransit, directWalk)
            : (schedTransit ?? Infinity);
        const legM = opt.legMins![opt.hexRoutes[id]!] ?? 0;
        const travel = legM + snap;
        if (
          k === 0 ||
          total < bestTotal ||
          (total === bestTotal &&
            (sched < bestSched ||
              (sched === bestSched &&
                (travel < bestTravel ||
                  (travel === bestTravel && snap < bestSnap)))))
        ) {
          bestOpt = opt;
          bestTotal = total;
          bestSched = sched;
          bestTravel = travel;
          bestSnap = snap;
          bestWalkOnly = walkOnly;
        }
      }
      return { opt: bestOpt, walkOnly: bestWalkOnly, total: bestTotal };
    };

    interface ResolvedRoute {
      readonly legs: readonly JourneyLeg[] | null;
      readonly total: number;
      readonly mask: number;
      readonly target: Target;
      readonly isDriven: boolean;
    }

    // Start with the route for areas that have none, then describe only the
    // routes that areas use, as each one takes time to describe and price.
    const routes: AreaRoute[] = [{ legs: null, officeWalkMins: 0 }];
    const indexes = new Map<readonly JourneyLeg[], number>();
    const passedStopsCache = new Map<string, PassedStopFields>();
    const viaStopsCache = new Map<string, readonly string[]>();
    const viaIds = new Map<readonly string[], number>();
    const legCache = new Map<string, RouteLeg>();
    const routeNameCache = new Map<string, string>();
    const drives = new Set<string>();
    const reuseStopName = (stopId: number | undefined, name: string): string => {
      const canonical = stopId !== undefined ? this.stopNames[stopId] : undefined;
      return canonical === name ? canonical : name;
    };
    const internLeg = (leg: JourneyLeg, mask: number): RouteLeg => {
      const passed = this.describePassedStops(
        leg,
        mask,
        passedStopsCache,
        viaStopsCache,
        false,
      );
      let viaId = -1;
      if (passed.viaStops) {
        const existing = viaIds.get(passed.viaStops);
        if (existing !== undefined) viaId = existing;
        else {
          viaId = viaIds.size;
          viaIds.set(passed.viaStops, viaId);
        }
      }
      const key = `${leg.kind}|${leg.route_name ?? ""}|${leg.mode ?? ""}|${leg.from_stop_name}|${leg.to_stop_name}|${leg.departure_mins ?? ""}|${leg.duration_mins}|${leg.p_cancel_bps}|${leg.p90_delay_s}|${viaId}`;
      let cached = legCache.get(key);
      if (!cached) {
        const rawRoute =
          leg.route_name ||
          (leg.kind === "Transfer" ? transferLabel(leg) : "Transit");
        let routeName = routeNameCache.get(rawRoute);
        if (routeName === undefined) {
          routeName = rawRoute;
          routeNameCache.set(rawRoute, routeName);
        }
        cached = {
          routeName,
          mode: leg.mode && modes[leg.mode],
          fromStop: reuseStopName(leg.from_stop_id, leg.from_stop_name),
          toStop: reuseStopName(leg.to_stop_id, leg.to_stop_name),
          ...passed,
          departureMins: leg.departure_mins,
          durationMins: leg.duration_mins,
          cancelRatePct: leg.p_cancel_bps / 100,
          p90DelayMins: leg.p90_delay_s / 60,
        };
        legCache.set(key, cached);
      }
      return cached;
    };
    const addRoute = (
      legs: readonly JourneyLeg[] | null,
      mask: number,
      target: Target,
      isDriven: boolean,
      id: number,
    ): number => {
      if (!legs) return 0;
      if (isDriven) drives.add(table.indices[id]!);
      const known = indexes.get(legs);
      if (known !== undefined) return known;
      const { officeWalkMins, legs: rides } = splitOfficeWalk(target, legs);
      const described = rides.map((leg) => internLeg(leg, mask));
      const index = routes.push({ legs: described, officeWalkMins }) - 1;
      indexes.set(legs, index);
      return index;
    };

    const n = table.indices.length;
    const driveWayInAccess = waysIn(accessMode).indexOf("drive");
    const pinRoutes: Uint32Array[] = [];
    for (const results of pins) {
      yield;
      const bestOptions = loadRouteOptions(results, maskShift, accessMode, table);
      const singleOption = bestOptions.length === 1;
      const optionRouteIsFast = bestOptions.map(({ legLists }) => {
        const flags = new Uint8Array(legLists.length);
        if (maskShift > 0) {
          for (let r = 0; r < legLists.length; r++) {
            const legs = legLists[r]!;
            for (let j = 0; j < legs.length; j++) {
              if (isHighSpeed(legs[j]!.route_name)) {
                flags[r] = 1;
                break;
              }
            }
          }
        }
        return flags;
      });
      // Encode route choice per hex in flat typed arrays (-2 = walkOnly, -1 = none).
      const bestOptIdx = singleOption ? null : new Uint8Array(n);
      const bestRouteId = new Int32Array(n);
      const bestTotals = new Float64Array(n);
      const bestDriven = new Uint8Array(n);
      const fastDrivenIds: number[] = [];
      const fastUndrivenIds: number[] = [];

      if (singleOption) {
        const opt = bestOptions[0]!;
        const snap = opt.target.snapWalkMins;
        const { activeMins, hexRoutes, hexWays, readDirectWalk } = opt;
        const fastFlags = optionRouteIsFast[0]!;
        for (let id = 0; id < n; id++) {
          const rawActive = activeMins[id]!;
          const transit = rawActive === 65535 ? null : rawActive + snap;
          const directWalk = readDirectWalk(id);
          const walkOnly = isDirectWalkBetterOrEqual(transit, directWalk, walkCap);
          bestTotals[id] = walkOnly ? directWalk : (transit ?? Infinity);
          if (walkOnly) {
            bestRouteId[id] = -2;
          } else {
            const r = hexRoutes[id]!;
            bestRouteId[id] = r === NO_ROUTE ? -1 : r;
            const isDriven =
              driveWayInAccess >= 0 && hexWays?.[id] === driveWayInAccess;
            if (isDriven) bestDriven[id] = 1;
            if (r !== NO_ROUTE && fastFlags[r]) {
              (isDriven ? fastDrivenIds : fastUndrivenIds).push(id);
            }
          }
        }
      } else {
        for (let id = 0; id < n; id++) {
          const { opt, walkOnly, total } = pickOptionAt(bestOptions, id);
          const k = bestOptions.indexOf(opt);
          bestOptIdx![id] = k;
          bestTotals[id] = total;
          if (walkOnly) {
            bestRouteId[id] = -2;
          } else {
            const r = opt.hexRoutes[id]!;
            bestRouteId[id] = r === NO_ROUTE ? -1 : r;
            const isDriven =
              driveWayInAccess >= 0 && opt.hexWays?.[id] === driveWayInAccess;
            if (isDriven) bestDriven[id] = 1;
            if (r !== NO_ROUTE && optionRouteIsFast[k]![r]) {
              (isDriven ? fastDrivenIds : fastUndrivenIds).push(id);
            }
          }
        }
      }

      // Evaluate non-high-speed alternatives only for the small subset of hexes
      // that chose a high-speed train.
      const normalByHex = new Map<number, ResolvedRoute>();
      for (const isDriven of [true, false]) {
        const fastIds = isDriven ? fastDrivenIds : fastUndrivenIds;
        if (fastIds.length === 0) continue;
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
        const allowedTable = this.getCellTable(allowed);
        const sameTable = allowed === accessMode;
        const readers = normalResults.map(({ target }) =>
          makeDirectWalkReader(target, allowedTable),
        );
        // Check if any high-speed hex can actually be matched or beaten without
        // high-speed trains before fetching full non-HS1 routes from WASM.
        const candidates: { readonly id: number; readonly ownId: number }[] = [];
        for (let i = 0; i < fastIds.length; i++) {
          const id = fastIds[i]!;
          const ownId = sameTable
            ? id
            : findH3Index(allowedTable.h3, table.h3.u64[id]!);
          if (ownId < 0) continue;
          let minTotal = Infinity;
          for (let k = 0; k < normalResults.length; k++) {
            const { target, result } = normalResults[k]!;
            const raw = result[activeField][ownId]!;
            const transit = raw === 65535 ? null : raw + target.snapWalkMins;
            const dw = readers[k]!(ownId);
            const t = capWithDirectWalk(transit, dw, walkCap) ?? Infinity;
            if (t < minTotal) minTotal = t;
          }
          if (minTotal <= bestTotals[id]!) {
            candidates.push({ id, ownId });
          }
        }
        if (candidates.length === 0) continue;
        yield;
        const normalOptions = loadRouteOptions(
          normalResults,
          0,
          allowed,
          allowedTable,
          readers,
        );
        const driveWayAllowed = waysIn(allowed).indexOf("drive");
        for (let i = 0; i < candidates.length; i++) {
          const { id, ownId } = candidates[i]!;
          let opt: RouteOption;
          let walkOnly: boolean;
          let total: number;
          if (normalOptions.length === 1) {
            opt = normalOptions[0]!;
            const raw = opt.activeMins[ownId]!;
            const transit =
              raw === 65535 ? null : raw + opt.target.snapWalkMins;
            const dw = opt.readDirectWalk(ownId);
            walkOnly = isDirectWalkBetterOrEqual(transit, dw, walkCap);
            total = walkOnly ? dw : (transit ?? Infinity);
          } else {
            ({ opt, walkOnly, total } = pickOptionAt(normalOptions, ownId));
          }
          const otherDriven =
            !walkOnly &&
            driveWayAllowed >= 0 &&
            opt.hexWays?.[ownId] === driveWayAllowed;
          if (total <= bestTotals[id]! && otherDriven === isDriven) {
            const r = opt.hexRoutes[ownId]!;
            const legs = walkOnly
              ? opt.walkLegs
              : r === NO_ROUTE
                ? null
                : opt.legLists[r]!;
            normalByHex.set(id, {
              legs,
              total,
              mask: opt.mask,
              target: opt.target,
              isDriven: otherDriven,
            });
          }
        }
      }

      yield;
      const out = new Uint32Array(n);
      for (let id = 0; id < n; id++) {
        const other = normalByHex.get(id);
        if (other) {
          out[id] = addRoute(
            other.legs,
            other.mask,
            other.target,
            other.isDriven,
            id,
          );
          continue;
        }
        const opt = singleOption
          ? bestOptions[0]!
          : bestOptions[bestOptIdx![id]!]!;
        const r = bestRouteId[id]!;
        const legs = r === -2 ? opt.walkLegs : r === -1 ? null : opt.legLists[r]!;
        out[id] = addRoute(
          legs,
          opt.mask,
          opt.target,
          bestDriven[id] === 1,
          id,
        );
      }
      pinRoutes.push(out);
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
    const id = findH3String(this.getCellTable(accessMode).h3, h3Index);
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
        for (let stop = 0; stop < this.stopNames.length; stop++) {
          const name = this.stopNames[stop];
          if (name && isUnwanted(name)) leftOut.add(stop);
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
    const id = findH3String(table.h3, h3Index);
    if (id < 0) throw new Error(`Unknown H3 cell: ${h3Index}`);
    const resolvedTimes = resolveCommuteTimes(times);
    const homebound = isHomebound(trip);
    const maskShift = this.maskShift(includeHighSpeed);
    const explainTarget = (
      target: Target,
      targets: readonly Target[],
      shift: number,
      allowed: AccessMode,
    ) => {
      const ownId = findH3String(this.getCellTable(allowed).h3, h3Index);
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
                  ? (() => {
                      const rideId = findH3String(
                        this.getCellTable(rideAccessMode).h3,
                        h3Index,
                      );
                      return rideId >= 0 ? rideId : undefined;
                    })()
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
      home: [table.hexLatLngs[2 * id]!, table.hexLatLngs[2 * id + 1]!] as const,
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

  /** Return the walk-table H3 indices. */
  public getWalkIndices(): readonly string[] {
    return this.walkTable.indices;
  }

  /** Return whether the walk-table H3 indices are strictly ascending lexicographically. */
  public isWalkTableSorted(): boolean {
    return this.walkTableSorted;
  }

  /** Return the precomputed [lat, lng] buffer aligned with getWalkIndices(). */
  public getWalkLatLngs(): Float64Array {
    return this.walkTable.hexLatLngs;
  }

  /**
   * Build a linear-scan centre lookup over the sorted walk table so the worker
   * can reuse precomputed cellToLatLng coordinates when packing hex geometry.
   */
  public buildCenterLookup(): (
    h3Index: string,
  ) => readonly [number, number] | undefined {
    if (!this.walkTableSorted) {
      return () => undefined;
    }
    const { indices, hexLatLngs } = this.walkTable;
    let cursor = 0;
    return (h3Index: string) => {
      while (cursor < indices.length && indices[cursor]! < h3Index) {
        cursor += 1;
      }
      if (cursor < indices.length && indices[cursor] === h3Index) {
        const off = cursor * 2;
        cursor += 1;
        return [hexLatLngs[off]!, hexLatLngs[off + 1]!];
      }
      return undefined;
    };
  }
}
