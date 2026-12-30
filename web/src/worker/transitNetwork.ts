import { haversineKm } from "./directWalk";
import {
  LCMT_HEADER_BYTES,
  parseTimetableHeader,
  type TimetableHeader,
} from "./snapshotClient";

export type TransitNetworkMode =
  | "tube"
  | "elizabeth"
  | "overground"
  | "dlr"
  | "tram"
  | "river_bus"
  | "national_rail";

export interface TransitLineFeatureProperties {
  readonly lineName: string;
  readonly mode: TransitNetworkMode;
  readonly color: string;
}

export interface TransitLineFeature {
  readonly type: "Feature";
  readonly properties: TransitLineFeatureProperties;
  readonly geometry: {
    readonly type: "LineString";
    readonly coordinates: readonly [
      readonly [number, number],
      readonly [number, number],
    ];
  };
}

export interface TransitLineFeatureCollection {
  readonly type: "FeatureCollection";
  readonly features: readonly TransitLineFeature[];
}

export interface TransitStationFeatureProperties {
  readonly name: string;
  readonly color: string;
}

export interface TransitStationFeature {
  readonly type: "Feature";
  readonly properties: TransitStationFeatureProperties;
  readonly geometry: {
    readonly type: "Point";
    readonly coordinates: readonly [number, number];
  };
}

export interface TransitStationFeatureCollection {
  readonly type: "FeatureCollection";
  readonly features: readonly TransitStationFeature[];
}

export interface TransitNetworkOverlay {
  readonly lines: TransitLineFeatureCollection;
  readonly stations: TransitStationFeatureCollection;
}

export interface TransitSegmentInput {
  readonly rawLineName: string;
  readonly mode: TransitNetworkMode;
  readonly fromName: string;
  readonly toName: string;
  readonly fromCoords: readonly [number, number];
  readonly toCoords: readonly [number, number];
  readonly tripCount?: number;
}

export const EMPTY_TRANSIT_NETWORK: TransitNetworkOverlay = {
  lines: { type: "FeatureCollection", features: [] },
  stations: { type: "FeatureCollection", features: [] },
};

export const TFL_LINE_COLORS = {
  bakerloo: "#B36305",
  central: "#E32017",
  circle: "#FFD300",
  district: "#00782A",
  hammersmithCity: "#F3A9BB",
  jubilee: "#A0A5A9",
  metropolitan: "#9B0056",
  northern: "#000000",
  piccadilly: "#003688",
  victoria: "#0098D4",
  waterlooCity: "#95CDBA",
  dlr: "#00A4A7",
  elizabeth: "#6950A1",
  tram: "#84B817",
  riverBus: "#00A0E2",
  liberty: "#61686B",
  lioness: "#FAA61A",
  mildmay: "#006FE6",
  suffragette: "#18A95D",
  weaver: "#823A62",
  windrush: "#DC241F",
  overgroundFallback: "#EE7C0E",
  tubeFallback: "#113880",
} as const;

export const NATIONAL_RAIL_COLOR = "#334155";

const MIN_SHARED_PAIR_TRIP_SHARE = 0.05;
const MIN_UNSHARED_PAIR_TRIP_SHARE = 0.01;
const MIN_RAIL_TRIP_SHARE = 0.02;

/**
 * Treat a National Rail link as a fast train skipping stations when a chain
 * of stops joins its ends within this many times its length. Real curves stay
 * below 1.3, while separate routes such as the Hounslow loop start near 1.4.
 */
const MAX_STOPPING_DETOUR = 1.3;

interface LineMatcher {
  readonly pattern: RegExp;
  readonly lineName: string;
  readonly color: string;
}

const TUBE_LINE_MATCHERS: readonly LineMatcher[] = [
  { pattern: /^bakerloo\b/i, lineName: "Bakerloo", color: TFL_LINE_COLORS.bakerloo },
  { pattern: /^central\b/i, lineName: "Central", color: TFL_LINE_COLORS.central },
  { pattern: /^circle\b/i, lineName: "Circle", color: TFL_LINE_COLORS.circle },
  { pattern: /^district\b/i, lineName: "District", color: TFL_LINE_COLORS.district },
  {
    pattern: /^hammersmith\s*(?:&|and)\s*city\b/i,
    lineName: "Hammersmith & City",
    color: TFL_LINE_COLORS.hammersmithCity,
  },
  { pattern: /^jubilee\b/i, lineName: "Jubilee", color: TFL_LINE_COLORS.jubilee },
  {
    pattern: /^metropolitan\b/i,
    lineName: "Metropolitan",
    color: TFL_LINE_COLORS.metropolitan,
  },
  { pattern: /^northern\b/i, lineName: "Northern", color: TFL_LINE_COLORS.northern },
  {
    pattern: /^piccadilly\b/i,
    lineName: "Piccadilly",
    color: TFL_LINE_COLORS.piccadilly,
  },
  { pattern: /^victoria\b/i, lineName: "Victoria", color: TFL_LINE_COLORS.victoria },
  {
    pattern: /^waterloo\s*(?:&|and)\s*city\b/i,
    lineName: "Waterloo & City",
    color: TFL_LINE_COLORS.waterlooCity,
  },
];

const OVERGROUND_LINE_MATCHERS: readonly LineMatcher[] = [
  { pattern: /^liberty\b/i, lineName: "Liberty", color: TFL_LINE_COLORS.liberty },
  { pattern: /^lioness\b/i, lineName: "Lioness", color: TFL_LINE_COLORS.lioness },
  { pattern: /^mildmay\b/i, lineName: "Mildmay", color: TFL_LINE_COLORS.mildmay },
  {
    pattern: /^suffragette\b/i,
    lineName: "Suffragette",
    color: TFL_LINE_COLORS.suffragette,
  },
  { pattern: /^weaver\b/i, lineName: "Weaver", color: TFL_LINE_COLORS.weaver },
  { pattern: /^windrush\b/i, lineName: "Windrush", color: TFL_LINE_COLORS.windrush },
];

export const KNOWN_TUBE_LINE_NAMES: ReadonlySet<string> = new Set(
  TUBE_LINE_MATCHERS.map((matcher) => matcher.lineName),
);

/**
 * Strip a trailing "(Line)" platform qualifier while preserving "(Bus)"
 * suffixes so bus stops are never collapsed onto rail stations.
 */
export function stripPlatformSuffix(name: string): string | null {
  const match = /^(.+?)\s+\(([^()]+)\)$/.exec(name);
  if (!match) return null;
  if (match[2] === "Bus") return null;
  return match[1]?.trim() ?? null;
}

/**
 * Resolve canonical line display name and hex colour for a route. Give every
 * National Rail operator the same name and colour.
 */
export function resolveTflLineStyle(
  rawRouteName: string,
  mode: TransitNetworkMode,
): { readonly lineName: string; readonly color: string } {
  const stripped = rawRouteName
    .trim()
    .replace(/\s+to\s+.+$/i, "")
    .replace(/\s+lines?$/i, "")
    .trim();

  if (mode === "dlr") {
    return { lineName: "DLR", color: TFL_LINE_COLORS.dlr };
  }
  if (mode === "elizabeth") {
    return { lineName: "Elizabeth line", color: TFL_LINE_COLORS.elizabeth };
  }
  if (mode === "tram") {
    return { lineName: "Tram", color: TFL_LINE_COLORS.tram };
  }
  if (mode === "river_bus") {
    return { lineName: "River Bus", color: TFL_LINE_COLORS.riverBus };
  }
  if (mode === "national_rail") {
    return { lineName: "National Rail", color: NATIONAL_RAIL_COLOR };
  }
  if (mode === "overground") {
    const cleaned = stripped.replace(/^(?:london\s+)?overground\s*[-:]?\s*/i, "");
    for (const matcher of OVERGROUND_LINE_MATCHERS) {
      if (matcher.pattern.test(cleaned) || matcher.pattern.test(stripped)) {
        return { lineName: matcher.lineName, color: matcher.color };
      }
    }
    return {
      lineName: stripped || "Overground",
      color: TFL_LINE_COLORS.overgroundFallback,
    };
  }
  for (const matcher of TUBE_LINE_MATCHERS) {
    if (matcher.pattern.test(stripped)) {
      return { lineName: matcher.lineName, color: matcher.color };
    }
  }
  return {
    lineName: stripped || "Tube",
    color: TFL_LINE_COLORS.tubeFallback,
  };
}

function mapTimetableMode(code: number): TransitNetworkMode | null {
  switch (code) {
    case 0:
      return "tube";
    case 1:
      return "elizabeth";
    case 2:
      return "overground";
    case 3:
      return "dlr";
    case 4:
      return "national_rail";
    case 6:
      return "tram";
    case 7:
      return "river_bus";
    default:
      // Skip Bus (5) and unknown modes to keep the map clean.
      return null;
  }
}

function isValidCoord(
  coord: readonly [number, number] | undefined,
): coord is readonly [number, number] {
  return (
    Array.isArray(coord) &&
    coord.length === 2 &&
    Number.isFinite(coord[0]) &&
    Number.isFinite(coord[1]) &&
    coord[0] >= -180 &&
    coord[0] <= 180 &&
    coord[1] >= -90 &&
    coord[1] <= 90
  );
}

function coordsEqual(
  a: readonly [number, number],
  b: readonly [number, number],
): boolean {
  return Math.abs(a[0] - b[0]) < 1e-7 && Math.abs(a[1] - b[1]) < 1e-7;
}

interface DeduplicatedSegment {
  readonly pairKey: string;
  readonly lineName: string;
  readonly mode: TransitNetworkMode;
  readonly color: string;
  readonly fromName: string;
  readonly toName: string;
  readonly fromCoords: readonly [number, number];
  readonly toCoords: readonly [number, number];
  tripCount: number;
}

/** Return whether links join two stations within a distance limit. */
function hasChain(
  links: ReadonlyMap<string, ReadonlyMap<string, number>>,
  from: string,
  to: string,
  maxKm: number,
): boolean {
  const shortest = new Map([[from, 0]]);
  const queue = [from];
  // Visit stations added during the loop, until no shorter way is found.
  for (const station of queue) {
    for (const [next, linkKm] of links.get(station) ?? []) {
      const km = shortest.get(station)! + linkKm;
      if (km > maxKm || km >= (shortest.get(next) ?? Infinity)) continue;
      if (next === to) return true;
      shortest.set(next, km);
      queue.push(next);
    }
  }
  return false;
}

/**
 * Keep the National Rail links that follow the tracks. Fast trains skip
 * stations, so their links cut straight across the map. Add links from the
 * shortest up and leave out each one that a chain of drawn links already
 * joins. Count Elizabeth line and Overground links as drawn, because National
 * Rail trains share those tracks, but not Tube links, which only run nearby.
 */
function selectNationalRailLinks(
  railLinks: readonly DeduplicatedSegment[],
  tflLinks: readonly DeduplicatedSegment[],
): DeduplicatedSegment[] {
  const drawn = new Map<string, Map<string, number>>();
  const lengthKm = ({ fromCoords, toCoords }: DeduplicatedSegment) =>
    haversineKm(fromCoords[1], fromCoords[0], toCoords[1], toCoords[0]);
  const draw = ({ fromName, toName }: DeduplicatedSegment, km: number) => {
    for (const [a, b] of [
      [fromName, toName],
      [toName, fromName],
    ] as const) {
      drawn.set(a, (drawn.get(a) ?? new Map<string, number>()).set(b, km));
    }
  };
  for (const link of tflLinks) {
    if (link.mode === "elizabeth" || link.mode === "overground") {
      draw(link, lengthKm(link));
    }
  }

  // Leave out odd trips. Compare each link with the busiest one at its quieter
  // end, not in all of London, so that every station keeps a link.
  const busiest = new Map<string, number>();
  for (const { fromName, toName, tripCount } of railLinks) {
    for (const name of [fromName, toName]) {
      busiest.set(name, Math.max(busiest.get(name) ?? 0, tripCount));
    }
  }
  return railLinks
    .filter(
      ({ fromName, toName, tripCount }) =>
        tripCount >=
        MIN_RAIL_TRIP_SHARE *
          Math.min(busiest.get(fromName)!, busiest.get(toName)!),
    )
    .map((link) => ({ link, km: lengthKm(link) }))
    .sort((a, b) => a.km - b.km)
    .filter(({ link, km }) => {
      const { fromName, toName } = link;
      if (hasChain(drawn, fromName, toName, km * MAX_STOPPING_DETOUR)) {
        return false;
      }
      draw(link, km);
      return true;
    })
    .map(({ link }) => link);
}

/**
 * Deduplicate consecutive station pairs per canonical line, filter out rare
 * positioning-trip segments (< 5% of that line's busiest segment when another
 * line runs strictly more trips on the same station pair, or < 1% otherwise,
 * when trip counts are present), and build a compact GeoJSON overlay of kept
 * line segments and unique station points. Put National Rail lines first so
 * that they are drawn underneath, and leave out their stations where a TfL
 * station is already drawn.
 */
export function buildTransitNetworkOverlay(
  segments: readonly TransitSegmentInput[],
): TransitNetworkOverlay {
  const segmentByKey = new Map<string, DeduplicatedSegment>();

  for (const segment of segments) {
    const fromName = segment.fromName.trim();
    const toName = segment.toName.trim();
    if (!fromName || !toName || fromName === toName) {
      continue;
    }
    if (
      !isValidCoord(segment.fromCoords) ||
      !isValidCoord(segment.toCoords) ||
      coordsEqual(segment.fromCoords, segment.toCoords)
    ) {
      continue;
    }

    const { lineName, color } = resolveTflLineStyle(
      segment.rawLineName,
      segment.mode,
    );
    const pairKey =
      fromName < toName ? `${fromName}\0${toName}` : `${toName}\0${fromName}`;
    const segmentKey = `${lineName}\0${pairKey}`;
    const tripCount =
      segment.tripCount !== undefined && segment.tripCount > 0
        ? segment.tripCount
        : 0;

    const existing = segmentByKey.get(segmentKey);
    if (existing) {
      existing.tripCount += tripCount;
      continue;
    }

    segmentByKey.set(segmentKey, {
      pairKey,
      lineName,
      mode: segment.mode,
      color,
      fromName,
      toName,
      fromCoords: segment.fromCoords,
      toCoords: segment.toCoords,
      tripCount,
    });
  }

  const maxTripsByLine = new Map<string, number>();
  const maxTripsByPair = new Map<string, number>();
  const segmentsOf = (nationalRail: boolean) =>
    [...segmentByKey.values()].filter(
      ({ mode }) => (mode === "national_rail") === nationalRail,
    );
  const tflSegments = segmentsOf(false);
  for (const segment of tflSegments) {
    const prevLineMax = maxTripsByLine.get(segment.lineName) ?? 0;
    if (segment.tripCount > prevLineMax) {
      maxTripsByLine.set(segment.lineName, segment.tripCount);
    }
    const prevPairMax = maxTripsByPair.get(segment.pairKey) ?? 0;
    if (segment.tripCount > prevPairMax) {
      maxTripsByPair.set(segment.pairKey, segment.tripCount);
    }
  }

  const tflLinks = tflSegments.filter((segment) => {
    const maxSegmentTrips = maxTripsByLine.get(segment.lineName) ?? 0;
    const isSecondaryOnSharedPair =
      (maxTripsByPair.get(segment.pairKey) ?? 0) > segment.tripCount;
    const minTripShare = isSecondaryOnSharedPair
      ? MIN_SHARED_PAIR_TRIP_SHARE
      : MIN_UNSHARED_PAIR_TRIP_SHARE;
    return segment.tripCount >= maxSegmentTrips * minTripShare;
  });
  const railLinks = selectNationalRailLinks(segmentsOf(true), tflLinks);

  const lineFeatures = [...railLinks, ...tflLinks].map(
    (segment): TransitLineFeature => ({
      type: "Feature",
      properties: {
        lineName: segment.lineName,
        mode: segment.mode,
        color: segment.color,
      },
      geometry: {
        type: "LineString",
        coordinates: [segment.fromCoords, segment.toCoords],
      },
    }),
  );

  const stationMap = new Map<
    string,
    {
      readonly name: string;
      readonly coords: readonly [number, number];
      readonly color: string;
    }
  >();
  const stationPlaces = new Set<string>();
  for (const segment of [...tflLinks, ...railLinks]) {
    for (const [name, coords] of [
      [segment.fromName, segment.fromCoords],
      [segment.toName, segment.toCoords],
    ] as const) {
      const place = coords.join();
      if (
        stationMap.has(name) ||
        (segment.mode === "national_rail" && stationPlaces.has(place))
      ) {
        continue;
      }
      stationMap.set(name, { name, coords, color: segment.color });
      stationPlaces.add(place);
    }
  }

  const stationFeatures: TransitStationFeature[] = [];
  for (const station of stationMap.values()) {
    stationFeatures.push({
      type: "Feature",
      properties: {
        name: station.name,
        color: station.color,
      },
      geometry: {
        type: "Point",
        coordinates: station.coords,
      },
    });
  }

  return {
    lines: {
      type: "FeatureCollection",
      features: lineFeatures,
    },
    stations: {
      type: "FeatureCollection",
      features: stationFeatures,
    },
  };
}

function readOffsetsValidated(
  view: DataView,
  byteOffset: number,
  count: number,
  expectedTotal?: number,
): Uint32Array | null {
  const out = new Uint32Array(count + 1);
  let prev = 0;
  for (let i = 0; i <= count; i += 1) {
    const val = view.getUint32(byteOffset + i * 4, true);
    if (i === 0 && val !== 0) {
      return null;
    }
    if (val < prev) {
      return null;
    }
    out[i] = val;
    prev = val;
  }
  if (expectedTotal !== undefined && prev !== expectedTotal) {
    return null;
  }
  return out;
}

/**
 * Parse TfL Tube, DLR, Elizabeth line, Overground, Tram, River Bus, and
 * National Rail geometry directly from an LCMT v1 timetable.bin buffer using
 * canonical entrance coordinates. Returns an empty overlay gracefully if the
 * buffer is truncated or malformed.
 */
export function extractTransitNetworkFromTimetable(
  timetableBytes: Uint8Array,
  stopCoordsByName: ReadonlyMap<string, readonly [number, number]>,
): TransitNetworkOverlay {
  let header: TimetableHeader;
  try {
    header = parseTimetableHeader(timetableBytes);
  } catch {
    return EMPTY_TRANSIT_NETWORK;
  }

  const {
    numStops,
    numRoutes,
    numTrips,
    numRouteStops,
    numStopTimes,
    numTransfers,
    numStopRoutes,
  } = header;

  const view = new DataView(
    timetableBytes.buffer,
    timetableBytes.byteOffset,
    timetableBytes.byteLength,
  );

  let offset = LCMT_HEADER_BYTES;
  const totalBytes = timetableBytes.byteLength;
  const claim = (byteCount: number): number | null => {
    if (
      !Number.isSafeInteger(byteCount) ||
      byteCount < 0 ||
      byteCount > totalBytes - offset
    ) {
      return null;
    }
    const start = offset;
    offset += byteCount;
    return start;
  };

  // Column 1-2: stop_route_offsets (u32[numStops + 1]), stop_routes (u16[numStopRoutes])
  if (claim(4 * (numStops + 1)) === null) return EMPTY_TRANSIT_NETWORK;
  if (claim(2 * numStopRoutes) === null) return EMPTY_TRANSIT_NETWORK;

  // Column 3: route_stop_offsets (u32[numRoutes + 1])
  const routeStopOffsetsStart = claim(4 * (numRoutes + 1));
  if (routeStopOffsetsStart === null) return EMPTY_TRANSIT_NETWORK;
  const routeStopOffsets = readOffsetsValidated(
    view,
    routeStopOffsetsStart,
    numRoutes,
    numRouteStops,
  );
  if (!routeStopOffsets) return EMPTY_TRANSIT_NETWORK;

  // Column 4: route_trip_offsets (u32[numRoutes + 1])
  const routeTripOffsetsStart = claim(4 * (numRoutes + 1));
  if (routeTripOffsetsStart === null) return EMPTY_TRANSIT_NETWORK;
  const routeTripOffsets = readOffsetsValidated(
    view,
    routeTripOffsetsStart,
    numRoutes,
    numTrips,
  );
  if (!routeTripOffsets) return EMPTY_TRANSIT_NETWORK;

  // Column 5: route_mode (u8[numRoutes])
  const routeModeStart = claim(numRoutes);
  if (routeModeStart === null) return EMPTY_TRANSIT_NETWORK;

  // Column 6: route_line_id (u16[numRoutes])
  if (claim(2 * numRoutes) === null) return EMPTY_TRANSIT_NETWORK;

  // Column 7: route_stops (u16[numRouteStops])
  const routeStopsStart = claim(2 * numRouteStops);
  if (routeStopsStart === null) return EMPTY_TRANSIT_NETWORK;

  // Column 8-12: trip_stop_time_offsets, trip_window_mask, trip_delay_profile_id, arrivals, departures
  if (claim(4 * (numTrips + 1)) === null) return EMPTY_TRANSIT_NETWORK;
  if (claim(numTrips) === null) return EMPTY_TRANSIT_NETWORK;
  if (claim(2 * numTrips) === null) return EMPTY_TRANSIT_NETWORK;
  if (claim(2 * numStopTimes) === null) return EMPTY_TRANSIT_NETWORK;
  if (claim(2 * numStopTimes) === null) return EMPTY_TRANSIT_NETWORK;

  // Column 13-15: transfer_offsets, transfer_to_stop, transfer_mins
  if (claim(4 * (numStops + 1)) === null) return EMPTY_TRANSIT_NETWORK;
  if (claim(2 * numTransfers) === null) return EMPTY_TRANSIT_NETWORK;
  if (claim(numTransfers) === null) return EMPTY_TRANSIT_NETWORK;

  // Column 16: stop_name_offsets (u32[numStops + 1]) + stop_name_bytes
  const stopNameOffsetsStart = claim(4 * (numStops + 1));
  if (stopNameOffsetsStart === null) return EMPTY_TRANSIT_NETWORK;
  const stopNameOffsets = readOffsetsValidated(
    view,
    stopNameOffsetsStart,
    numStops,
  );
  if (!stopNameOffsets) return EMPTY_TRANSIT_NETWORK;
  const stopNameBytesLen = stopNameOffsets[numStops] ?? 0;
  const stopNameBytesStart = claim(stopNameBytesLen);
  if (stopNameBytesStart === null) return EMPTY_TRANSIT_NETWORK;

  // Column 17: route_name_offsets (u32[numRoutes + 1]) + route_name_bytes
  const routeNameOffsetsStart = claim(4 * (numRoutes + 1));
  if (routeNameOffsetsStart === null) return EMPTY_TRANSIT_NETWORK;
  const routeNameOffsets = readOffsetsValidated(
    view,
    routeNameOffsetsStart,
    numRoutes,
  );
  if (!routeNameOffsets) return EMPTY_TRANSIT_NETWORK;
  const routeNameBytesLen = routeNameOffsets[numRoutes] ?? 0;
  const routeNameBytesStart = claim(routeNameBytesLen);
  if (routeNameBytesStart === null) return EMPTY_TRANSIT_NETWORK;

  if (offset !== totalBytes) {
    return EMPTY_TRANSIT_NETWORK;
  }

  const decoder = new TextDecoder("utf-8");
  const stopNames: string[] = new Array(numStops);
  for (let i = 0; i < numStops; i += 1) {
    const start = stopNameBytesStart + stopNameOffsets[i]!;
    const end = stopNameBytesStart + stopNameOffsets[i + 1]!;
    stopNames[i] = decoder.decode(timetableBytes.subarray(start, end));
  }

  const resolveStop = (
    stopId: number,
  ): {
    readonly name: string;
    readonly coords: readonly [number, number];
  } | null => {
    const rawName = stopNames[stopId];
    if (!rawName) return null;
    const stripped = stripPlatformSuffix(rawName);
    if (stripped) {
      const strippedCoords = stopCoordsByName.get(stripped);
      if (strippedCoords) {
        return { name: stripped, coords: strippedCoords };
      }
    }
    const trimmed = rawName.trim();
    if (!trimmed) return null;
    const coords = stopCoordsByName.get(trimmed) ?? stopCoordsByName.get(rawName);
    if (!coords) return null;
    return { name: trimmed, coords };
  };

  const segments: TransitSegmentInput[] = [];
  for (let routeId = 0; routeId < numRoutes; routeId += 1) {
    const modeCode = timetableBytes[routeModeStart + routeId]!;
    const mode = mapTimetableMode(modeCode);
    if (!mode) {
      continue;
    }

    const rStart = routeStopOffsets[routeId]!;
    const rEnd = routeStopOffsets[routeId + 1]!;
    if (rEnd - rStart < 2) {
      continue;
    }

    const routeTripCount =
      routeTripOffsets[routeId + 1]! - routeTripOffsets[routeId]!;
    const nameStart = routeNameBytesStart + routeNameOffsets[routeId]!;
    const nameEnd = routeNameBytesStart + routeNameOffsets[routeId + 1]!;
    const rawLineName = decoder.decode(
      timetableBytes.subarray(nameStart, nameEnd),
    );

    for (let idx = rStart; idx < rEnd - 1; idx += 1) {
      const stopA = view.getUint16(routeStopsStart + idx * 2, true);
      const stopB = view.getUint16(routeStopsStart + (idx + 1) * 2, true);
      if (stopA >= numStops || stopB >= numStops) {
        return EMPTY_TRANSIT_NETWORK;
      }
      const resolvedA = resolveStop(stopA);
      const resolvedB = resolveStop(stopB);
      if (!resolvedA || !resolvedB) {
        continue;
      }
      segments.push({
        rawLineName,
        mode,
        fromName: resolvedA.name,
        toName: resolvedB.name,
        fromCoords: resolvedA.coords,
        toCoords: resolvedB.coords,
        tripCount: routeTripCount,
      });
    }
  }

  return buildTransitNetworkOverlay(segments);
}
