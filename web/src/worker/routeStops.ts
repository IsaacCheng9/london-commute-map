import { LCMT_HEADER_BYTES, parseTimetableHeader } from "./snapshotClient";

/** The stops that some of a route's trains call at, in order. */
export interface RoutePattern {
  readonly stops: Uint16Array;
  readonly numTrips: number;
  /** Read when a trip runs, as a mask of the router-core WINDOW_* constants. */
  readonly readWindows: (trip: number) => number;
  /** Read when a trip arrives at and leaves the stop at a position. */
  readonly readTimes: (
    trip: number,
    position: number,
  ) => readonly [number, number];
  /** Read when a trip arrives at the stop at a position without allocating. */
  readonly readArrival?: (trip: number, position: number) => number;
  /** Read when a trip leaves the stop at a position without allocating. */
  readonly readDeparture?: (trip: number, position: number) => number;
}

/** Every rail route pattern in a timetable, by route name. */
export type RouteStops = ReadonlyMap<string, readonly RoutePattern[]>;

export interface PassedStop {
  readonly stop: number;
  /** When the train leaves, or undefined when the trip is not known. */
  readonly departureMins?: number;
}

const BUS_MODE_CODE = 5;
/** Masks of the two Saturday windows, matching router-core. */
export const SATURDAY_LATE_MASK = 2;
export const SATURDAY_AFTERNOON_MASK = 8;
export const WEEKDAY_EVENING_MASK = 4;
/** Mark a time at which a trip doesn't pick up or set down. */
const NOT_SERVED = 65535;

/**
 * Describe a pattern from its arrivals, departures and windows, in that order.
 * Functions made while reading the file would keep all of it in memory, so
 * make them here.
 */
function makePattern(
  stops: Uint16Array,
  numTrips: number,
  trips: DataView,
): RoutePattern {
  const numStops = stops.length;
  const timesSize = 2 * numTrips * numStops;
  return {
    stops,
    numTrips,
    readWindows: (trip) => trips.getUint8(2 * timesSize + trip),
    readTimes: (trip, position) => {
      const at = 2 * (trip * numStops + position);
      return [trips.getUint16(at, true), trips.getUint16(timesSize + at, true)];
    },
    readArrival: (trip, position) =>
      trips.getUint16(2 * (trip * numStops + position), true),
    readDeparture: (trip, position) =>
      trips.getUint16(timesSize + 2 * (trip * numStops + position), true),
  };
}

/**
 * Read the ordered stops of each rail route from an LCMT timetable that the
 * engine has already validated. Copy the times without unpacking them, as there
 * are hundreds of thousands, and hold on to none of the file, which is mostly
 * buses.
 */
export function readRouteStops(bytes: Uint8Array): RouteStops {
  const header = parseTimetableHeader(bytes);
  const { numStops, numRoutes, numTrips, numRouteStops } = header;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const u16 = (start: number, index: number) =>
    view.getUint16(start + 2 * index, true);
  const u32 = (start: number, index: number) =>
    view.getUint32(start + 4 * index, true);

  // Walk the column layout documented in engine/README.md.
  const stopOffsets =
    LCMT_HEADER_BYTES + 4 * (numStops + 1) + 2 * header.numStopRoutes;
  const tripOffsets = stopOffsets + 4 * (numRoutes + 1);
  const modes = tripOffsets + 4 * (numRoutes + 1);
  const routeStops = modes + 3 * numRoutes;
  const timeOffsets = routeStops + 2 * numRouteStops;
  const windowMasks = timeOffsets + 4 * (numTrips + 1);
  const arrivals = windowMasks + 3 * numTrips;
  const departures = arrivals + 2 * header.numStopTimes;
  const stopNameOffsets =
    departures +
    2 * header.numStopTimes +
    4 * (numStops + 1) +
    3 * header.numTransfers;
  const nameOffsets =
    stopNameOffsets + 4 * (numStops + 1) + u32(stopNameOffsets, numStops);
  const names = nameOffsets + 4 * (numRoutes + 1);

  const routes = new Map<string, RoutePattern[]>();
  for (let route = 0; route < numRoutes; route += 1) {
    if (view.getUint8(modes + route) === BUS_MODE_CODE) continue;
    const name = decoder.decode(
      bytes.subarray(
        names + u32(nameOffsets, route),
        names + u32(nameOffsets, route + 1),
      ),
    );
    const first = u32(stopOffsets, route);
    const stops = Uint16Array.from(
      { length: u32(stopOffsets, route + 1) - first },
      (_, index) => u16(routeStops, first + index),
    );
    const firstTrip = u32(tripOffsets, route);
    const numTrips = u32(tripOffsets, route + 1) - firstTrip;
    // Every trip has a time for each of the route's stops.
    const firstTime = 2 * u32(timeOffsets, firstTrip);
    const timesSize = 2 * numTrips * stops.length;
    const trips = new Uint8Array(2 * timesSize + numTrips);
    const columns = [
      [arrivals + firstTime, timesSize],
      [departures + firstTime, timesSize],
      [windowMasks + firstTrip, numTrips],
    ] as const;
    let at = 0;
    for (const [start, size] of columns) {
      trips.set(bytes.subarray(start, start + size), at);
      at += size;
    }
    const pattern = makePattern(stops, numTrips, new DataView(trips.buffer));
    routes.set(name, [...(routes.get(name) ?? []), pattern]);
  }
  return routes;
}

/** Return whether a valid LCMT timetable has any trips in a time window. */
export function hasTripsInWindow(bytes: Uint8Array, window: number): boolean {
  const header = parseTimetableHeader(bytes);
  // Skip the columns before trip_window_mask, listed in engine/README.md.
  const start =
    LCMT_HEADER_BYTES +
    4 * (header.numStops + 1) +
    2 * header.numStopRoutes +
    8 * (header.numRoutes + 1) +
    3 * header.numRoutes +
    2 * header.numRouteStops +
    4 * (header.numTrips + 1);
  return bytes
    .subarray(start, start + header.numTrips)
    .some((mask) => (mask & window) !== 0);
}

/** Return when a window ends, as it holds every train that starts by then. */
export function findWindowEnd(routes: RouteStops, window: number): number {
  let end = 0;
  for (const pattern of [...routes.values()].flat()) {
    for (let trip = 0; trip < pattern.numTrips; trip += 1) {
      const [, start] = pattern.readTimes(trip, 0);
      const isIn = (pattern.readWindows(trip) & window) !== 0;
      if (isIn && start !== NOT_SERVED) end = Math.max(end, start);
    }
  }
  return end;
}

interface MatchedTrip {
  readonly pattern: RoutePattern;
  readonly trip: number;
  readonly fromPos: number;
  readonly toPos: number;
}

function readStopArrival(
  pattern: RoutePattern,
  trip: number,
  position: number,
): number {
  return pattern.readArrival
    ? pattern.readArrival(trip, position)
    : pattern.readTimes(trip, position)[0];
}

function readStopDeparture(
  pattern: RoutePattern,
  trip: number,
  position: number,
): number {
  return pattern.readDeparture
    ? pattern.readDeparture(trip, position)
    : pattern.readTimes(trip, position)[1];
}

/**
 * Find the pattern, trip index, and boarding/alighting positions for one
 * timetabled train matching exact departure and arrival times in a window.
 */
function findMatchingTrip(
  routes: RouteStops,
  routeName: string,
  fromStop: number,
  toStop: number,
  departureMins: number,
  arrivalMins: number,
  windowMask: number,
): MatchedTrip | undefined {
  for (const pattern of routes.get(routeName) ?? []) {
    const { stops, numTrips, readWindows } = pattern;
    const fromPos = stops.indexOf(fromStop);
    if (fromPos < 0) continue;
    const toPos = stops.indexOf(toStop);
    if (toPos < 0) continue;
    const isLoop =
      stops.indexOf(fromStop, fromPos + 1) >= 0 ||
      stops.indexOf(toStop, toPos + 1) >= 0;
    if (!isLoop) {
      if (toPos <= fromPos) continue;
      for (let trip = 0; trip < numTrips; trip += 1) {
        if ((readWindows(trip) & windowMask) === 0) continue;
        if (readStopDeparture(pattern, trip, fromPos) !== departureMins) {
          continue;
        }
        if (readStopArrival(pattern, trip, toPos) !== arrivalMins) continue;
        return { pattern, trip, fromPos, toPos };
      }
      continue;
    }
    for (let trip = 0; trip < numTrips; trip += 1) {
      if ((readWindows(trip) & windowMask) === 0) continue;
      let startPos = -1;
      for (let position = 0; position < stops.length; position += 1) {
        const stop = stops[position]!;
        if (
          startPos >= 0 &&
          stop === toStop &&
          readStopArrival(pattern, trip, position) === arrivalMins
        ) {
          return { pattern, trip, fromPos: startPos, toPos: position };
        }
        if (
          stop === fromStop &&
          readStopDeparture(pattern, trip, position) === departureMins
        ) {
          startPos = position;
        }
      }
    }
  }
  return undefined;
}

/**
 * Return the stops that one timetabled train calls at between two stops, or
 * undefined when no train on the route runs at exactly those times on that
 * kind of day. Patterns share route names, so only the times tell which one a
 * journey uses.
 */
export function findTripStops(
  routes: RouteStops,
  routeName: string,
  fromStop: number,
  toStop: number,
  departureMins: number,
  arrivalMins: number,
  windowMask: number,
): readonly PassedStop[] | undefined {
  const match = findMatchingTrip(
    routes,
    routeName,
    fromStop,
    toStop,
    departureMins,
    arrivalMins,
    windowMask,
  );
  if (!match) return undefined;
  const { pattern, trip, fromPos, toPos } = match;
  const { stops } = pattern;
  const passed: PassedStop[] = [];
  for (let position = fromPos + 1; position < toPos; position += 1) {
    const arrival = readStopArrival(pattern, trip, position);
    const departure = readStopDeparture(pattern, trip, position);
    if (arrival !== NOT_SERVED || departure !== NOT_SERVED) {
      passed.push({
        stop: stops[position]!,
        departureMins: departure === NOT_SERVED ? arrival : departure,
      });
    }
  }
  return passed;
}

/**
 * Return only the stop IDs that one timetabled train calls at between two
 * stops, avoiding per-stop object allocation when departure times are unused.
 */
export function findTripStopIds(
  routes: RouteStops,
  routeName: string,
  fromStop: number,
  toStop: number,
  departureMins: number,
  arrivalMins: number,
  windowMask: number,
): readonly number[] | undefined {
  const match = findMatchingTrip(
    routes,
    routeName,
    fromStop,
    toStop,
    departureMins,
    arrivalMins,
    windowMask,
  );
  if (!match) return undefined;
  const { pattern, trip, fromPos, toPos } = match;
  const { stops } = pattern;
  const passed: number[] = [];
  for (let position = fromPos + 1; position < toPos; position += 1) {
    if (
      readStopArrival(pattern, trip, position) !== NOT_SERVED ||
      readStopDeparture(pattern, trip, position) !== NOT_SERVED
    ) {
      passed.push(stops[position]!);
    }
  }
  return passed;
}

/**
 * Return the stops between two stops on a named route, using the pattern with
 * the fewest, or undefined when no pattern runs from one to the other.
 */
export function findViaStops(
  routes: RouteStops,
  routeName: string,
  fromStop: number,
  toStop: number,
): readonly number[] | undefined {
  let best: readonly number[] | undefined;
  for (const { stops } of routes.get(routeName) ?? []) {
    let from = -1;
    for (let index = 0; index < stops.length; index += 1) {
      // Restart at the latest boarding stop because a loop can call twice.
      if (stops[index] === fromStop) from = index;
      else if (stops[index] === toStop && from >= 0) {
        if (!best || index - from - 1 < best.length) {
          best = [...stops.subarray(from + 1, index)];
        }
        from = -1;
      }
    }
  }
  return best;
}
