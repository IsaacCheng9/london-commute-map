import { expect, vi } from "vitest";
import type { loadNearestPlaces } from "../src/worker/nearestPlaces";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import type { RemoteSnapshotBundle } from "../src/worker/snapshotClient";
import {
  getOfficeHub,
  hubToPinInput,
  type WorkerResponse,
} from "../src/worker/types";

export const first = "89194ad1683ffff";
export const second = "89195da6807ffff";
export const farringdonHex = "89194ad329bffff";
export const walkAlternativeHex = "89194ad3283ffff";

export const kingsCrossPin = hubToPinInput(getOfficeHub("kings_cross"));

export const risk = (route_name: string) => ({
  route_name,
  from_stop_name: "Barbican (Circle)",
  to_stop_name: "King's Cross St. Pancras (Circle)",
  p_cancel_bps: 200,
  p90_delay_s: 480,
});

export const describeRisk = (route: string) =>
  `Biggest risk – ${route}: Barbican → King's Cross St. Pancras, 2.0% cancelled, 8 min late on a bad day (P90)`;

/** Restore spies and global stubs after each router worker test. */
export function cleanupRouterWorkerHarness(): void {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}

/** Initialise a router worker handler backed by a mock WASM router. */
export async function setupWasm(
  extra: Partial<RemoteSnapshotBundle> = {},
  loadPlaces?: typeof loadNearestPlaces,
) {
  const bundle = { ...makeMockBundle(), ...extra };
  const messages: WorkerResponse[] = [];
  const times = (direction: number) => ({
    num_hexes: 2,
    scheduled_mins: [direction ? 65535 : 30, direction ? 40 : 15],
    p50_mins: [direction ? 65535 : 32, direction ? 43 : 18],
    p90_mins: [65535, direction ? 49 : 25],
  });
  const router = {
    num_stops: () => 2,
    num_hexes: () => 2,
    stop_name: (id: number) => ["Canary Wharf", "King's Cross St. Pancras"][id],
    load_walks: vi.fn(),
    load_cycles: vi.fn(),
    has_cycles: () => false,
    hex_h3_indices_for_access: vi.fn(() =>
      BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
    ),
    query_isochrone_with_access: vi.fn((_stop: number, direction: number) =>
      times(direction),
    ),
    explain_hex_with_access: vi.fn(
      (id: number, stop: number, direction: number) => ({
        hex_index: BigInt(id),
        h3_index: BigInt("0x" + second),
        best_station_name: stop ? "Victoria" : "Bank",
        walk_mins: 5,
        scheduled_mins: direction ? (stop ? 32 : 40) : 15,
        p50_mins: 18,
        p90_mins: 25,
        dominant_risk: risk("Risk"),
        legs: [
          {
            kind: "Transit" as const,
            route_name: "Victoria Line",
            mode: "Tube" as const,
            from_stop_name: "Victoria",
            to_stop_name: "King's Cross",
            duration_mins: 10,
            p_cancel_bps: 30,
            p90_delay_s: 120,
          },
        ],
      }),
    ),
  };
  const bindings = {
    default: vi.fn(async () => undefined),
    WasmRouter: { from_snapshots: vi.fn(() => router) },
  };
  const handler = createRouterWorkerHandler({
    postMessage: (msg) => messages.push(msg),
    loadSnapshots: async () => bundle,
    importWasm: async () => bindings,
    loadPlaces,
  });
  await handler({
    type: "INIT",
    requestId: 1,
    config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
  });
  expect(messages[0]).toMatchObject({
    type: "INIT_READY",
    engineSource: "wasm",
  });
  return { handler, messages, bindings, router, bundle };
}

/** Build a fresh minimal RemoteSnapshotBundle fixture for worker tests. */
export function makeMockBundle(): RemoteSnapshotBundle {
  return {
    timetableBytes: new Uint8Array(36),
    delaysBytes: new Uint8Array(12),
    walksBytes: new Uint8Array(24),
    rentsBytes: new Uint8Array(12),
    timetable: {
      magic: "LCMT",
      version: 1,
      flags: 0,
      numStops: 2,
      numRoutes: 25,
      numTrips: 800,
      numRouteStops: 400,
      numStopTimes: 18000,
      numTransfers: 50,
      numStopRoutes: 310,
    },
    delays: {
      magic: "LCMD",
      version: 1,
      flags: 0,
      numProfiles: 14,
    },
    walks: {
      header: {
        magic: "LCMW",
        version: 1,
        flags: 0,
        numHexes: 2,
        numStations: 2,
        numEdges: 3,
      },
      hexH3Indices: [first, second],
      stationEdgeOffsets: new Uint32Array([0, 2, 3]),
      edgeHexIds: new Uint16Array([0, 1, 1]),
      edgeWalkMins: new Uint8Array([4, 4, 7]),
    },
    rents: {
      header: {
        magic: "LCMR",
        version: 1,
        flags: 0,
        numHexes: 1,
      },
      hexH3Indices: [second],
      medianRentGbp: new Uint16Array([2100]),
      medianRent1BedGbp: new Uint16Array([0]),
      medianRent2BedGbp: new Uint16Array([0]),
      medianRent3BedGbp: new Uint16Array([0]),
      medianPriceKGbp: new Uint16Array([512]),
      priceSalesCount: new Uint16Array([0]),
      lastSoldDays: new Uint16Array([0]),
    },
  };
}

/** Build a valid LCMW binary for walk or cycle snapshot fixtures. */
export function buildLcmw(
  hexes: readonly string[],
  offsets: readonly number[],
  edgeHexIds: readonly number[],
  edgeMins: readonly number[],
): Uint8Array {
  const numHexes = hexes.length;
  const numStations = offsets.length - 1;
  const numEdges = edgeHexIds.length;
  const buf = new ArrayBuffer(
    20 + 8 * numHexes + 4 * (numStations + 1) + 3 * numEdges,
  );
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  bytes.set([76, 67, 77, 87], 0); // "LCMW"
  view.setUint16(4, 1, true);
  view.setUint16(6, 0, true);
  view.setUint32(8, numHexes, true);
  view.setUint32(12, numStations, true);
  view.setUint32(16, numEdges, true);
  hexes.forEach((h, i) =>
    view.setBigUint64(20 + i * 8, BigInt(`0x${h}`), true),
  );
  const offsetsStart = 20 + 8 * numHexes;
  offsets.forEach((off, i) => view.setUint32(offsetsStart + i * 4, off, true));
  const hexIdsStart = offsetsStart + 4 * (numStations + 1);
  edgeHexIds.forEach((id, i) => view.setUint16(hexIdsStart + i * 2, id, true));
  const minsStart = hexIdsStart + 2 * numEdges;
  edgeMins.forEach((m, i) => view.setUint8(minsStart + i, m));
  return bytes;
}
