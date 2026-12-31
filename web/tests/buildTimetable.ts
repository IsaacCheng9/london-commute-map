import { expect } from "vitest";

interface TestRoute {
  readonly name: string;
  readonly mode: number;
  readonly lineId: number;
  readonly stops: readonly number[];
  readonly trips?: readonly {
    readonly windowMask: number;
    readonly delayProfileId?: number;
    readonly arrivals: readonly number[];
    readonly departures: readonly number[];
  }[];
}

/**
 * Serialize a minimal valid LCMT v1 buffer matching
 * etl/src/commute_etl/timetable.py:serialize_timetable.
 */
export function buildLcmtV1(
  stopNames: readonly string[],
  routes: readonly TestRoute[],
  transfers: readonly (readonly [number, number, number])[] = [],
): Uint8Array {
  const routesAtStop: number[][] = stopNames.map(() => []);
  routes.forEach((route, routeId) => {
    for (const stop of new Set(route.stops)) {
      routesAtStop[stop]!.push(routeId);
    }
  });
  const sortedTransfers = [...transfers].sort(
    (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2],
  );
  const edgesFromStop = new Array<number>(stopNames.length).fill(0);
  for (const [from] of sortedTransfers) {
    edgesFromStop[from] = (edgesFromStop[from] ?? 0) + 1;
  }

  const trips = routes.flatMap((route) => route.trips ?? []);
  const routeStops = routes.flatMap((route) => [...route.stops]);
  const arrivals = trips.flatMap((trip) => [...trip.arrivals]);
  const departures = trips.flatMap((trip) => [...trip.departures]);
  const stopRoutes = routesAtStop.flat();

  const encoder = new TextEncoder();
  const stopNameChunks = stopNames.map((name) => encoder.encode(name));
  const routeNameChunks = routes.map((route) => encoder.encode(route.name));

  const offsets = (lengths: readonly number[]): number[] => {
    const out = [0];
    let acc = 0;
    for (const len of lengths) {
      acc += len;
      out.push(acc);
    }
    return out;
  };

  const stopRouteOffsets = offsets(routesAtStop.map((r) => r.length));
  const routeStopOffsets = offsets(routes.map((r) => r.stops.length));
  const routeTripOffsets = offsets(routes.map((r) => (r.trips ?? []).length));
  const tripStopTimeOffsets = offsets(trips.map((t) => t.arrivals.length));
  const transferOffsets = offsets(edgesFromStop);
  const stopNameOffsets = offsets(stopNameChunks.map((c) => c.length));
  const routeNameOffsets = offsets(routeNameChunks.map((c) => c.length));

  const stopNameBytesLen = stopNameOffsets.at(-1)!;
  const routeNameBytesLen = routeNameOffsets.at(-1)!;

  const totalBytes =
    36 +
    4 * stopRouteOffsets.length +
    2 * stopRoutes.length +
    4 * routeStopOffsets.length +
    4 * routeTripOffsets.length +
    routes.length +
    2 * routes.length +
    2 * routeStops.length +
    4 * tripStopTimeOffsets.length +
    trips.length +
    2 * trips.length +
    2 * arrivals.length +
    2 * departures.length +
    4 * transferOffsets.length +
    2 * sortedTransfers.length +
    sortedTransfers.length +
    4 * stopNameOffsets.length +
    stopNameBytesLen +
    4 * routeNameOffsets.length +
    routeNameBytesLen;

  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  // Header (36 bytes)
  bytes.set([76, 67, 77, 84], 0); // "LCMT"
  view.setUint16(4, 1, true);
  view.setUint16(6, 0, true);
  view.setUint32(8, stopNames.length, true);
  view.setUint32(12, routes.length, true);
  view.setUint32(16, trips.length, true);
  view.setUint32(20, routeStops.length, true);
  view.setUint32(24, arrivals.length, true);
  view.setUint32(28, sortedTransfers.length, true);
  view.setUint32(32, stopRoutes.length, true);

  let offset = 36;
  const writeU32s = (values: readonly number[]) => {
    for (const v of values) {
      view.setUint32(offset, v, true);
      offset += 4;
    }
  };
  const writeU16s = (values: readonly number[]) => {
    for (const v of values) {
      view.setUint16(offset, v, true);
      offset += 2;
    }
  };
  const writeU8s = (values: readonly number[]) => {
    for (const v of values) {
      bytes[offset] = v;
      offset += 1;
    }
  };
  const writeChunks = (chunks: readonly Uint8Array[]) => {
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
  };

  writeU32s(stopRouteOffsets);
  writeU16s(stopRoutes);
  writeU32s(routeStopOffsets);
  writeU32s(routeTripOffsets);
  writeU8s(routes.map((r) => r.mode));
  writeU16s(routes.map((r) => r.lineId));
  writeU16s(routeStops);
  writeU32s(tripStopTimeOffsets);
  writeU8s(trips.map((t) => t.windowMask));
  writeU16s(trips.map((t) => t.delayProfileId ?? 0xffff));
  writeU16s(arrivals);
  writeU16s(departures);
  writeU32s(transferOffsets);
  writeU16s(sortedTransfers.map((t) => t[1]));
  writeU8s(sortedTransfers.map((t) => t[2]));
  writeU32s(stopNameOffsets);
  writeChunks(stopNameChunks);
  writeU32s(routeNameOffsets);
  writeChunks(routeNameChunks);

  expect(offset).toBe(totalBytes);
  return bytes;
}
