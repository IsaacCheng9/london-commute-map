import { cellToLatLng, latLngToCell } from "h3-js";
import { describe, expect, it, vi } from "vitest";
import { buildLocalPlaces, matchLocalPlaces } from "../src/ui/search/places";
import { buildTopAreasShortlist } from "../src/ui/topAreas/ranking";
import { sha256 } from "../src/worker/compactFiles";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { estimateDirectWalkMins } from "../src/worker/directWalk";
import type { PlaceRow } from "../src/worker/areaPlaces";
import type { loadNearestPlaces } from "../src/worker/nearestPlaces";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  parseCrimeBinary,
  parseH3WalksBinary,
  type NeighbourhoodSnapshot,
  type RemoteBusSnapshotBundle,
  type RemoteSnapshotBundle,
} from "../src/worker/snapshotClient";
import {
  COMMUTE_TIME_OPTIONS,
  DEFAULT_COMMUTE_TIMES,
  SCHOOL_KEYS,
  getMonthlyCouncilTaxGbp,
  getOfficeHub,
  hubToPinInput,
  type PinInput,
  type WorkerResponse,
  type HexExplanation,
} from "../src/worker/types";
import {
  BUS_WASM_NUM_DRAWS,
  DEFAULT_WASM_NUM_DRAWS,
  WasmEngine,
} from "../src/worker/wasmEngine";
import { GATWICK_PIN } from "../src/worker/gatwick";
import {
  HEATHROW_PIN,
  SHOREDITCH_PIN,
} from "../src/worker/quickTripPresets";
import { readGoldenTimetable } from "./goldenTimetable";
import { NO_TIMES, tripTo } from "./quickTripTimes";

const first = "89194ad1683ffff";
const second = "89195da6807ffff";
const farringdonHex = "89194ad329bffff";
const walkAlternativeHex = "89194ad3283ffff";

const risk = (route_name: string) => ({
  route_name,
  from_stop_name: "Barbican (Circle)",
  to_stop_name: "King's Cross St. Pancras (Circle)",
  p_cancel_bps: 200,
  p90_delay_s: 480,
});
const describeRisk = (route: string) =>
  `Biggest risk – ${route}: Barbican → King's Cross St. Pancras, 2.0% cancelled, 8 min late on a bad day (P90)`;

async function setupWasm(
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

function makeMockBundle(): RemoteSnapshotBundle {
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

// Build a valid LCMW binary for walk or cycle snapshot fixtures.
function buildLcmw(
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

describe("routerWorker message handler", () => {
  const kingsCross = getOfficeHub("kings_cross");
  const kingsCrossPin = hubToPinInput(kingsCross);

  it("initialises in default demo mode and handles COMPUTE_ISOCHRONE and EXPLAIN_HEX", async () => {
    const messages: WorkerResponse[] = [];
    const demoEngine = new LondonDemoEngine();
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      demoEngine,
    });

    await handler({ type: "INIT", requestId: 1, config: {} });
    expect(messages[0]).toMatchObject({
      type: "INIT_READY",
      requestId: 1,
      engineSource: "demo",
    });
    // Nothing failed, as there is no real data to load here.
    expect(messages[0]).not.toHaveProperty("failure");

    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
      },
    });

    const isoMsg = messages[1];
    expect(isoMsg?.type).toBe("ISOCHRONE_RESULT");
    if (isoMsg?.type === "ISOCHRONE_RESULT") {
      expect(isoMsg.payload.requestId).toBe(2);
      expect(isoMsg.payload.engineSource).toBe("demo");
      expect(isoMsg.payload.cells.length).toBeGreaterThan(500);
      expect(isoMsg.payload.snapshotNotice).toContain("demo network");
    }

    const hatfieldHex = demoEngine.getStationHex("hatfield")!;
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 3,
      h3Index: hatfieldHex,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
    });

    const expMsg = messages[2];
    expect(expMsg?.type).toBe("EXPLAIN_RESULT");
    if (expMsg?.type === "EXPLAIN_RESULT") {
      expect(expMsg.requestId).toBe(3);
      expect(expMsg.explanation.bestStationName).toBe("Hatfield");
    }
  });

  it("routes with numeric stops, joins sparse rents by H3 and explains only the selected cell", async () => {
    const { handler, messages, router, bindings, bundle } = await setupWasm();
    expect(bindings.default).toHaveBeenCalledOnce();
    expect(bindings.WasmRouter.from_snapshots).toHaveBeenCalledWith(
      bundle.timetableBytes,
      bundle.delaysBytes,
      bundle.walksBytes,
    );
    const query = {
      pinA: kingsCrossPin,
      pinB: null,
      mode: "p90",
      trip: "morning",
    } as const;
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...query, requestId: 2, maxCutoffMins: 90 },
    });
    expect(router.query_isochrone_with_access.mock.calls).toEqual([
      [1, 0, 540, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    expect(router.explain_hex_with_access).not.toHaveBeenCalled();
    expect(messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        requestId: 2,
        engineSource: "wasm",
        cells: [
          {
            h3Index: first,
            medianRentGbp: 0,
            p90Mins: null,
            nearestStationId: "0",
            nearestStationName: "Canary Wharf",
            nearestStationMins: 4,
          },
          {
            h3Index: second,
            medianRentGbp: 2100,
            medianPriceKGbp: 512,
            scheduledMins: 15,
            p50Mins: 18,
            p90Mins: 25,
            nearestStationId: "0",
            nearestStationName: "Canary Wharf",
            nearestStationMins: 4,
          },
        ],
      },
    });
    if (messages[1]?.type === "ISOCHRONE_RESULT") {
      for (const cell of messages[1].payload.cells) {
        expect(cell.bestStationId).toBeUndefined();
        expect(cell.bestStationName).toBeUndefined();
        expect(cell.walkMins).toBeUndefined();
      }
    }
    await handler({
      type: "EXPLAIN_HEX",
      ...query,
      requestId: 3,
      h3Index: second,
    });
    expect(router.explain_hex_with_access.mock.calls).toEqual([
      [1, 1, 0, 540, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    expect(messages[2]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        h3Index: second,
        bestStationName: "Victoria",
        walkMins: 5,
        medianRentGbp: 2100,
        p90Mins: 25,
        degradationDriver: describeRisk("Risk"),
        reliabilityNotice:
          "Based on average delays, not today's service. See About.",
        legs: [
          {
            mode: "tube",
            fromStop: "Victoria",
            toStop: "King's Cross",
            durationMins: 10,
            cancelRatePct: 0.3,
            p90DelayMins: 2,
          },
        ],
      },
    });
  });

  it("queries each partner pin once per window and reuses the last pair across modes", async () => {
    const { handler, messages, router } = await setupWasm();
    const pins = {
      pinA: kingsCrossPin,
      pinB: hubToPinInput(getOfficeHub("canary_wharf")),
    } as const;
    for (const [mode, trip] of [
      ["scheduled", "morning"],
      ["p90", "evening"],
      ["p50", "evening"],
    ] as const) {
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: { ...pins, mode, trip, requestId: 2, maxCutoffMins: 60 },
      });
    }
    expect(router.query_isochrone_with_access.mock.calls).toEqual([
      [1, 0, 540, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [0, 0, 540, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [1, 1, 1050, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [0, 1, 1050, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    await handler({
      type: "EXPLAIN_HEX",
      ...pins,
      mode: "scheduled",
      trip: "evening",
      requestId: 4,
      h3Index: second,
    });
    expect(router.explain_hex_with_access.mock.calls).toEqual([
      [1, 1, 1, 1050, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [1, 0, 1, 1050, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    expect(messages[4]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "Bank",
        pinAStationName: "Victoria",
        pinBStationName: "Bank",
      },
    });
  });
  it("searches with or without high-speed trains and compares both", async () => {
    const { handler, messages, router } = await setupWasm({
      timetableBytes: await readGoldenTimetable([17, 16]),
    });
    expect(messages[0]).toMatchObject({ hasHighSpeed: true });
    const pin = { pinA: kingsCrossPin, pinB: null } as const;
    const query = { ...pin, mode: "scheduled", trip: "morning" } as const;
    for (const includeHighSpeed of [undefined, false, true]) {
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: { ...query, includeHighSpeed, requestId: 2, maxCutoffMins: 60 },
      });
    }
    const masks = (mock: { calls: readonly (readonly unknown[])[] }, at: number) =>
      mock.calls.map((args) => args[at]);
    // Search again for each setting, instead of keeping the other's times.
    expect(masks(router.query_isochrone_with_access.mock, 3)).toEqual([16, 1, 16]);

    // Make every route that may use a high-speed train use one, 5 min faster.
    const explain = router.explain_hex_with_access.getMockImplementation()!;
    router.explain_hex_with_access.mockImplementation((...args: unknown[]) => {
      const normal = explain(...(args as Parameters<typeof explain>));
      if (args[4] !== 16) return { ...normal, scheduled_mins: 20 };
      const route_name = "Southeastern High Speed to King's Cross";
      return { ...normal, legs: [{ ...normal.legs[0]!, route_name }] };
    });
    for (const includeHighSpeed of [undefined, false]) {
      await handler({
        type: "EXPLAIN_HEX",
        ...query,
        includeHighSpeed,
        requestId: 3,
        h3Index: second,
      });
    }
    expect(masks(router.explain_hex_with_access.mock, 4)).toEqual([16, 1, 1]);
    const [fast, normal] = messages
      .slice(-2)
      .map((message) => (message as { explanation: HexExplanation }).explanation);
    expect(fast).toMatchObject({
      scheduledMins: 15,
      legs: [{ routeName: "Southeastern High Speed to King's Cross" }],
      normalRoute: { mins: 20, legs: [{ routeName: "Victoria Line" }] },
    });
    expect(normal).not.toHaveProperty("normalRoute");
  });

  it("says when each scheduled journey leaves and arrives, counting the office walk", async () => {
    const { handler, messages, router } = await setupWasm();
    const explain = router.explain_hex_with_access.getMockImplementation()!;
    // Hubs have no walk, so drop the workplace a few minutes from a station.
    const [lat, lng] = cellToLatLng(first);
    const pinA = { label: "Custom", lat, lng };
    const ask = async (
      trip: "morning" | "evening",
      times: { departure_mins?: number; scheduled_mins: number },
      h3Index = second,
    ) => {
      router.explain_hex_with_access.mockImplementation((...args) => ({
        ...explain(...args),
        h3_index: BigInt("0x" + h3Index),
        ...times,
      }));
      await handler({
        type: "EXPLAIN_HEX",
        requestId: 4,
        h3Index,
        mode: "p90",
        trip,
        pinA,
        pinB: kingsCrossPin,
      });
      const last = messages.at(-1)!;
      if (last.type !== "EXPLAIN_RESULT") throw new Error("No explanation");
      const { leaveArriveMins, pinBLeaveArriveMins, legs } = last.explanation;
      return { a: leaveArriveMins, b: pinBLeaveArriveMins, legs: legs.length };
    };
    // Leave home at 08:09 and reach the station at 08:39, 4 minutes away.
    expect(
      await ask("morning", { departure_mins: 489, scheduled_mins: 30 }),
    ).toEqual({ a: [489, 523], b: [489, 519], legs: 1 });
    // A train leaving at 17:40 means leaving the office at 17:36.
    expect(
      await ask("evening", { departure_mins: 1060, scheduled_mins: 30 }),
    ).toEqual({ a: [1056, 1090], b: [1060, 1090], legs: 1 });
    // Give no times where walking all the way is quicker.
    expect(
      await ask("morning", { departure_mins: 489, scheduled_mins: 30 }, first),
    ).toMatchObject({ a: undefined, b: [489, 519] });
    // Give no times without a train to take.
    expect(await ask("morning", { scheduled_mins: 65535 })).toMatchObject({
      a: undefined,
      b: undefined,
    });
  });

  it("gives no leaving time where Scheduled is by another station near work", async () => {
    const { handler, messages, router } = await setupWasm();
    const explain = router.explain_hex_with_access.getMockImplementation()!;
    // The nearer station is quicker by the timetable, and slower on a bad day.
    router.explain_hex_with_access.mockImplementation((id, stop, direction) => ({
      ...explain(id, stop, direction),
      h3_index: BigInt("0x" + first),
      departure_mins: 480,
      ...(stop
        ? { scheduled_mins: 40, p50_mins: 42, p90_mins: 45 }
        : { scheduled_mins: 30, p50_mins: 35, p90_mins: 60 }),
    }));
    const [lat, lng] = cellToLatLng(second);
    const ask = async (mode: "scheduled" | "p90", pinB: typeof kingsCrossPin | null) => {
      await handler({
        type: "EXPLAIN_HEX",
        requestId: 4,
        h3Index: first,
        mode,
        trip: "morning",
        pinA: { label: "Custom", lat, lng },
        pinB,
      });
      const last = messages.at(-1)!;
      if (last.type !== "EXPLAIN_RESULT") throw new Error("No explanation");
      return last.explanation;
    };
    const timetabled = await ask("scheduled", null);
    expect(timetabled.leaveArriveMins).toEqual([480, 514]);
    expect(timetabled.reliabilityNotice).not.toContain("route");
    const badDay = await ask("p90", null);
    expect(badDay.pinAOfficeStationName).toBe("King's Cross St. Pancras");
    expect(badDay).not.toHaveProperty("leaveArriveMins");
    expect(badDay.reliabilityNotice).toContain(
      "The Scheduled time is by another route, but the station and legs don't follow it, as it saves no time in this view.",
    );
    // Name the workplace it is true of, and keep the other one's times.
    const both = await ask("p90", kingsCrossPin);
    expect(both).not.toHaveProperty("leaveArriveMins");
    expect(both.pinBLeaveArriveMins).toEqual([480, 520]);
    expect(both.reliabilityNotice).toContain(
      "For Custom, the Scheduled time is by another route",
    );
  });

  it("leaves the office at 17:30 for evening trips, after the walk to the station", async () => {
    const { handler, messages, router } = await setupWasm();
    const [lat, lng] = cellToLatLng(first);
    const query = {
      pinA: { label: "Custom", lat, lng },
      pinB: null,
      mode: "p90",
    } as const;
    for (const trip of ["morning", "evening", "morning"] as const) {
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: { ...query, trip, requestId: 2, maxCutoffMins: 60 },
      });
    }
    expect(router.query_isochrone_with_access.mock.calls).toEqual([
      [0, 0, 536, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [0, 1, 1054, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    expect(messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          // First cell coincides with the custom pin (0-min direct walk).
          { scheduledMins: 0 },
          { scheduledMins: 19 },
        ],
      },
    });
    expect(messages[2]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          { scheduledMins: 0 },
          { scheduledMins: 44 },
        ],
      },
    });
    expect(messages[3]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: (
          messages[1] as Extract<WorkerResponse, { type: "ISOCHRONE_RESULT" }>
        ).payload.cells,
      },
    });
    await handler({
      type: "EXPLAIN_HEX",
      ...query,
      trip: "evening",
      requestId: 3,
      h3Index: second,
    });
    expect(router.query_isochrone_with_access).toHaveBeenCalledTimes(2);
    expect(router.explain_hex_with_access.mock.calls).toEqual([
      [1, 0, 1, 1054, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    expect(messages[4]).toMatchObject({ type: "EXPLAIN_RESULT" });
  });

  it("times a preset with an office walk as it times an address that far away", async () => {
    const { handler, messages, router } = await setupWasm();
    const [lat, lng] = cellToLatLng(first);
    const wharf = hubToPinInput(getOfficeHub("canary_wharf"));
    const cellsFor = async (pinA: PinInput, trip: "morning" | "evening") => {
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: {
          pinA,
          pinB: null,
          mode: "p90",
          trip,
          requestId: 2,
          maxCutoffMins: 60,
        },
      });
      const reply = messages.at(-1) as Extract<
        WorkerResponse,
        { type: "ISOCHRONE_RESULT" }
      >;
      return reply.payload.cells;
    };
    for (const trip of ["morning", "evening"] as const) {
      const address = await cellsFor({ label: "Address", lat, lng }, trip);
      const preset = await cellsFor({ ...wharf, officeWalkMins: 4 }, trip);
      expect(preset[1]).toEqual(address[1]);
      expect((await cellsFor(wharf, trip))[1]).not.toEqual(address[1]);
    }
    const calls = router.query_isochrone_with_access.mock.calls;
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[4]).toEqual(calls[3]);
  });

  it("walks home from a preset by way of the office", async () => {
    const { handler, messages } = await setupWasm();
    const [lat, lng] = cellToLatLng(first);
    const walks: (number | null)[] = [];
    for (const officeWalkMins of [undefined, 4, 30]) {
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: {
          // Put the preset in the first area, which has no other route.
          pinA: { ...kingsCrossPin, lat, lng, officeWalkMins },
          pinB: null,
          mode: "p90",
          trip: "morning",
          requestId: 2,
          maxCutoffMins: 60,
        },
      });
      const reply = messages.at(-1) as Extract<
        WorkerResponse,
        { type: "ISOCHRONE_RESULT" }
      >;
      walks.push(reply.payload.cells[0]!.p90Mins);
    }
    expect(walks).toEqual([0, 4, 30]);
  });

  it("accounts for unequal office walks before combining and rejects unsupported pins", async () => {
    const { handler, messages, router } = await setupWasm();
    const [lat, lng] = cellToLatLng(first);
    const payload = {
      pinA: kingsCrossPin,
      pinB: { label: "Custom", lat, lng },
      mode: "p90",
      trip: "morning",
      requestId: 2,
      maxCutoffMins: 60,
    } as const;
    await handler({ type: "COMPUTE_ISOCHRONE", payload });
    expect(router.query_isochrone_with_access.mock.calls).toEqual([
      [1, 0, 540, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [0, 0, 536, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    expect(messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        pinB: { snappedStationName: "Canary Wharf", snapWalkMins: 4 },
        cells: [{ p90Mins: null }, { p90Mins: 29 }],
      },
    });
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...payload, trip: "evening", requestId: 3 },
    });
    expect(router.query_isochrone_with_access.mock.calls.slice(2)).toEqual([
      [1, 1, 1050, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [0, 1, 1054, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...payload, pinB: { label: "Unsupported", lat: 0, lng: 0 } },
    });
    expect(messages[3]).toMatchObject({
      type: "ERROR",
      message: expect.stringContaining("Unsupported"),
    });
    router.query_isochrone_with_access.mockImplementationOnce(() => {
      throw "bad stop";
    });
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...payload, pinB: null },
    });
    expect(messages[4]).toMatchObject({ type: "ERROR", message: "bad stop" });
  });

  it("loads place names on first use only, and tries again after a failure", async () => {
    const park = { name: "Hyde Park", lat: 51.5, lng: -0.16 };
    const loadPlaces = vi
      .fn<typeof loadNearestPlaces>()
      .mockRejectedValueOnce(new Error("HTTP 503"))
      .mockResolvedValue((id) => (id === first ? { park } : {}));
    const neighbourhoodBytes = new Uint8Array(12);
    const { handler, messages } = await setupWasm(
      {
        neighbourhoodBytes,
        manifest: {
          builtAtUtc: "2026-12-30T00:00:00Z",
          modes: ["Tube"],
          coverageNote: "Tube",
          stations: 2,
          hexes: 2,
          placesSha256: "0f".repeat(32),
        },
        neighbourhood: {
          hexH3Indices: [first, second],
          boroughNameIdx: new Uint16Array(2),
          outcodeIdx: new Uint16Array(2),
          parkWalkMins: new Uint8Array(2),
          no2Ugm3X10: new Uint16Array(2),
          councilTaxBandDGbp: new Uint16Array(2),
          stringTable: [""],
        },
      } as unknown as Partial<RemoteSnapshotBundle>,
      loadPlaces,
    );
    expect(messages[0]).toMatchObject({ hasPlaces: true });
    expect(loadPlaces).not.toHaveBeenCalled();

    const ask = (requestId: number) =>
      handler({ type: "NEAREST_PLACES", requestId, h3Indexes: [first, second] });
    await ask(2);
    expect(messages.at(-1)).toMatchObject({ type: "ERROR", requestId: 2 });
    const places = { [first]: { park }, [second]: {} };
    for (const requestId of [3, 4]) {
      await ask(requestId);
      expect(messages.at(-1)).toEqual({
        type: "NEAREST_PLACES_RESULT",
        requestId,
        places,
      });
    }
    expect(loadPlaces).toHaveBeenCalledTimes(2);
    // The raw file is dropped immediately, keeping only its 32-byte digest across retries.
    expect(loadPlaces.mock.calls[1]![1].neighbourhoodBytes).toBeUndefined();
    expect(loadPlaces.mock.calls[1]![1].neighbourhoodDigest).toEqual(
      await sha256(neighbourhoodBytes),
    );
  });

  it("falls back gracefully to LondonDemoEngine when R2 snapshot fetch fails", async () => {
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => {
        throw new Error("HTTP 503 from R2");
      },
    });

    await handler({
      type: "INIT",
      requestId: 20,
      config: { snapshotBaseUrl: "https://r2.example.test/v1" },
    });

    expect(messages[0]).toEqual({
      type: "INIT_READY",
      requestId: 20,
      engineSource: "demo",
      failure: "data",
      hasCycles: true,
      hasDrives: false,
      hasBuses: false,
      hasCrime: true,
      areaFigures: expect.objectContaining({ h3Indexes: expect.any(Array) }),
      transitNetwork: expect.objectContaining({
        lines: expect.objectContaining({ type: "FeatureCollection" }),
        stations: expect.objectContaining({ type: "FeatureCollection" }),
      }),
      notice:
        "Remote WASM snapshots unavailable (HTTP 503 from R2); running built-in London demo engine.",
    });

    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 21,
        mode: "scheduled",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
      },
    });
    expect(messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        requestId: 21,
        engineSource: "demo",
      },
    });
  });

  it.each([
    ["/wasm/router_wasm.js?v=abc", "/wasm/router_wasm_bg.wasm?v=abc"],
    ["https://a.test/x/router_wasm.js?v=a/b", "https://a.test/x/router_wasm_bg.wasm?v=a/b"],
    // Leave wasm-bindgen to find the engine beside its script.
    ["/wasm/router_wasm.js", undefined],
    [undefined, undefined],
  ])("loads both engine files for %s by the same version", async (wasmUrl, engine) => {
    const load = vi.fn(async () => undefined);
    const importWasm = vi.fn(async () => ({
      default: load,
      WasmRouter: { from_snapshots: vi.fn() },
    }));
    const handler = createRouterWorkerHandler({
      postMessage: () => {},
      loadSnapshots: async () => makeMockBundle(),
      importWasm,
    });
    const config = { snapshotBaseUrl: "https://r2.example.test/v1/", wasmUrl };
    await handler({ type: "INIT", requestId: 1, config });
    expect(importWasm).toHaveBeenCalledWith(
      wasmUrl ?? "https://r2.example.test/v1/router_wasm.js",
    );
    expect(load).toHaveBeenCalledWith(engine && { module_or_path: engine });
  });

  it("falls back gracefully to LondonDemoEngine when WASM import fails", async () => {
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => makeMockBundle(),
      importWasm: async () => {
        throw new Error("Missing glue");
      },
    });

    await handler({
      type: "INIT",
      requestId: 30,
      config: {
        snapshotBaseUrl: "https://r2.example.test/v1",
        wasmUrl: "https://cdn.example.test/router_wasm.js",
      },
    });

    expect(messages[0]).toEqual({
      type: "INIT_READY",
      requestId: 30,
      engineSource: "demo",
      failure: "data",
      hasCycles: true,
      hasDrives: false,
      hasBuses: false,
      hasCrime: true,
      areaFigures: expect.objectContaining({ h3Indexes: expect.any(Array) }),
      transitNetwork: expect.objectContaining({
        lines: expect.objectContaining({ type: "FeatureCollection" }),
        stations: expect.objectContaining({ type: "FeatureCollection" }),
      }),
      notice:
        "Remote WASM snapshots unavailable (Missing glue); running built-in London demo engine.",
    });
  });

  it("says so when the browser is too old for the engine", async () => {
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => makeMockBundle(),
      importWasm: async () => ({
        default: async () => {
          throw new WebAssembly.CompileError("Invalid opcode 0xfd");
        },
        WasmRouter: { from_snapshots: vi.fn() },
      }),
    });
    const config = { snapshotBaseUrl: "https://r2.example.test/v1" };
    await handler({ type: "INIT", requestId: 31, config });
    expect(messages[0]).toMatchObject({
      engineSource: "demo",
      failure: "browser",
    });
  });

  it("still shows the demo when the browser has WebAssembly turned off", async () => {
    vi.stubGlobal("WebAssembly", undefined);
    try {
      const messages: WorkerResponse[] = [];
      const handler = createRouterWorkerHandler({
        postMessage: (msg) => messages.push(msg),
        loadSnapshots: async () => makeMockBundle(),
        importWasm: async () => {
          throw new ReferenceError("WebAssembly is not defined");
        },
      });
      const config = { snapshotBaseUrl: "https://r2.example.test/v1" };
      await handler({ type: "INIT", requestId: 32, config });
      expect(messages[0]).toMatchObject({
        type: "INIT_READY",
        engineSource: "demo",
        failure: "data",
        notice: expect.stringContaining("WebAssembly is not defined"),
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("loads the engine beside the data, and falls back once either fails", async () => {
    const stuck = new Promise<never>(() => {});
    const load = async (data: Promise<never>, engine: Promise<never>) => {
      const started: string[] = [];
      const messages: WorkerResponse[] = [];
      const handler = createRouterWorkerHandler({
        postMessage: (msg) => messages.push(msg),
        loadSnapshots: () => {
          started.push("data");
          return data;
        },
        importWasm: () => {
          started.push("engine");
          return engine;
        },
      });
      await handler({
        type: "INIT",
        requestId: 31,
        config: { snapshotBaseUrl: "https://r2.example.test/v1" },
      });
      expect(started).toEqual(["data", "engine"]);
      return messages;
    };

    // The other one is still loading, so neither can be waiting for it.
    expect(await load(Promise.reject(new Error("No data")), stuck)).toEqual([
      expect.objectContaining({
        engineSource: "demo",
        notice: expect.stringContaining("(No data)"),
      }),
    ]);
    expect(await load(stuck, Promise.reject(new Error("No engine")))).toEqual([
      expect.objectContaining({
        engineSource: "demo",
        notice: expect.stringContaining("(No engine)"),
      }),
    ]);
  });

  it("emits ERROR responses when EXPLAIN_HEX throws", async () => {
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
    });

    await handler({
      type: "EXPLAIN_HEX",
      requestId: 40,
      h3Index: "nonexistent-hex",
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
    });

    expect(messages[0]).toEqual({
      type: "ERROR",
      requestId: 40,
      message: "Unknown H3 cell: nonexistent-hex",
    });
  });

  it("derives station and platform stop coordinates from h3_walks.bin in WasmEngine", async () => {
    const bundle = makeMockBundle();
    // Station 0 ("Canary Wharf"): edges to hex 0 (walk 9) and hex 1 (walk 2) -> picks hex 1.
    // Station 1 ("King's Cross St. Pancras"): edge to hex 0 (walk 3) -> picks hex 0.
    // Stop 2 ("King's Cross St. Pancras (Victoria)"): platform stop -> falls back to stop 1.
    // Stop 3 ("Custom Platform"): falls back via 0-min transfer from stop 0.
    const customBundle: RemoteSnapshotBundle = {
      ...bundle,
      timetable: { ...bundle.timetable, numStops: 4 },
      walks: {
        header: {
          ...bundle.walks.header,
          numStations: 2,
          numEdges: 3,
        },
        hexH3Indices: [first, second],
        stationEdgeOffsets: new Uint32Array([0, 2, 3]),
        edgeHexIds: new Uint16Array([0, 1, 0]),
        edgeWalkMins: new Uint8Array([9, 2, 3]),
      },
    };

    const stopNames = [
      "Canary Wharf",
      "King's Cross St. Pancras",
      "King's Cross St. Pancras (Victoria)",
      "Custom Platform",
    ];
    const times = {
      num_hexes: 2,
      scheduled_mins: [20, 15],
      p50_mins: [22, 18],
      p90_mins: [28, 25],
    };
    const router = {
      num_stops: () => 4,
      num_hexes: () => 2,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => times),
      explain_hex_with_access: vi.fn((id: number) => ({
        hex_index: BigInt(id),
        h3_index: BigInt("0x" + second),
        best_station_name: "Canary Wharf",
        walk_mins: 2,
        scheduled_mins: 15,
        p50_mins: 18,
        p90_mins: 25,
        dominant_risk: risk("Risk"),
        legs: [
          {
            kind: "Transfer" as const,
            from_stop_id: 0,
            from_stop_name: "Canary Wharf",
            to_stop_id: 3,
            to_stop_name: "Custom Platform",
            duration_mins: 0,
            p_cancel_bps: 0,
            p90_delay_s: 0,
          },
          {
            kind: "Transit" as const,
            route_name: "Victoria Line",
            mode: "Tube" as const,
            from_stop_id: 3,
            from_stop_name: "Custom Platform",
            to_stop_id: 2,
            to_stop_name: "King's Cross St. Pancras (Victoria)",
            duration_mins: 13,
            p_cancel_bps: 30,
            p90_delay_s: 120,
          },
        ],
      })),
    };
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => customBundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });

    const canaryWharfPin = hubToPinInput(getOfficeHub("canary_wharf"));
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 2,
      h3Index: second,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: canaryWharfPin,
    });

    const [firstLat, firstLng] = cellToLatLng(first);
    const [secondLat, secondLng] = cellToLatLng(second);
    expect(messages[1]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        homeCoords: [secondLng, secondLat],
        officeCoords: [kingsCrossPin.lng, kingsCrossPin.lat],
        pinBOfficeCoords: [canaryWharfPin.lng, canaryWharfPin.lat],
        legs: [
          {
            routeName: "Transfer",
            fromCoords: [secondLng, secondLat],
            toCoords: [secondLng, secondLat],
          },
          {
            routeName: "Victoria Line",
            mode: "tube",
            fromCoords: [secondLng, secondLat],
            toCoords: [firstLng, firstLat],
          },
        ],
      },
    });
  });

  it("names the stops each rail leg passes, and when, using the timetable's routes", async () => {
    const nodeFsModule = "node:fs";
    const { readFileSync } = (await import(nodeFsModule)) as {
      readFileSync(path: URL): Uint8Array;
    };
    // The golden timetable has one route, "R", calling at stops 0, 1 and 2.
    const timetableBytes = new Uint8Array(
      readFileSync(
        new URL(
          "../../engine/router-core/tests/golden/timetable.bin",
          import.meta.url,
        ),
      ),
    );
    let departureMins: number | undefined = 481;
    const stopNames = [
      "Canary Wharf",
      "King's Cross St. Pancras",
      "Angel",
      "King's Cross St. Pancras",
    ];
    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: {
          from_snapshots: () => ({
            num_stops: () => 4,
            num_hexes: () => 2,
            stop_name: (id: number) => stopNames[id],
            load_walks: vi.fn(),
            load_cycles: vi.fn(),
            has_cycles: () => false,
            hex_h3_indices_for_access: () =>
              BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
            query_isochrone_with_access: () => ({
              num_hexes: 2,
              scheduled_mins: [25, 22],
              p50_mins: [27, 24],
              p90_mins: [32, 29],
            }),
            explain_hex_with_access: (id: number) => ({
              hex_index: BigInt(id),
              h3_index: BigInt("0x" + second),
              best_station_name: "Canary Wharf",
              walk_mins: 2,
              scheduled_mins: 22,
              p50_mins: 24,
              p90_mins: 29,
              legs: [
                {
                  kind: "Transit" as const,
                  route_name: "R",
                  mode: "Dlr" as const,
                  from_stop_id: 0,
                  from_stop_name: "Canary Wharf",
                  to_stop_id: 2,
                  to_stop_name: "Angel",
                  departure_mins: departureMins,
                  duration_mins: 19,
                  p_cancel_bps: 0,
                  p90_delay_s: 0,
                },
              ],
            }),
          }),
        },
      },
      { ...makeMockBundle(), timetableBytes },
    );
    const explainStops = () => {
      const [leg] = wasmEngine.explainHex(
        second,
        "p90",
        "morning",
        hubToPinInput(getOfficeHub("kings_cross")),
        null,
      ).legs;
      return [leg?.viaStops, leg?.viaDepartureMins];
    };
    const viaStops = ["King's Cross St. Pancras"];
    expect(explainStops()).toEqual([viaStops, [490]]);
    // Fall back to the route's stops, without times, when no train matches.
    for (departureMins of [482, undefined]) {
      expect(explainStops()).toEqual([viaStops, undefined]);
    }
    // Name a station once if trains arrive and depart at separate stops.
    departureMins = 481;
    const times = [[481, 481], [488, 65535], [65535, 491], [500, 500]] as const;
    const pattern = {
      stops: Uint16Array.of(0, 1, 3, 2),
      numTrips: 1,
      readWindows: () => 1,
      readTimes: (_: number, position: number) => times[position]!,
    };
    wasmEngine["timetable"].routeStops = new Map([["R", [pattern]]]);
    expect(explainStops()).toEqual([viaStops, [491]]);
    // An evening train at the same times is not the one, so the time is unknown.
    const evening = { ...pattern, readWindows: () => 4 };
    wasmEngine["timetable"].routeStops = new Map([["R", [evening]]]);
    expect(explainStops()).toEqual([viaStops, undefined]);
  });

  it("labels non-zero entrance-to-platform legs as Station entry/exit and preserves coordinates", async () => {
    const bundle = makeMockBundle();
    const customBundle: RemoteSnapshotBundle = {
      ...bundle,
      timetable: { ...bundle.timetable, numStops: 5 },
      walks: {
        header: {
          ...bundle.walks.header,
          numStations: 2,
          numEdges: 2,
        },
        hexH3Indices: [first, second],
        stationEdgeOffsets: new Uint32Array([0, 1, 2]),
        edgeHexIds: new Uint16Array([1, 0]),
        edgeWalkMins: new Uint8Array([2, 3]),
      },
    };

    const stopNames = [
      "Canary Wharf",
      "King's Cross St. Pancras",
      "Canary Wharf (Jubilee)",
      "King's Cross St. Pancras (Victoria)",
      "King's Cross St. Pancras (Circle, Metropolitan)",
    ];
    const times = {
      num_hexes: 2,
      scheduled_mins: [25, 22],
      p50_mins: [27, 24],
      p90_mins: [32, 29],
    };
    const router = {
      num_stops: () => stopNames.length,
      num_hexes: () => 2,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => times),
      explain_hex_with_access: vi.fn((id: number) => ({
        hex_index: BigInt(id),
        h3_index: BigInt("0x" + second),
        best_station_name: "Canary Wharf",
        walk_mins: 2,
        scheduled_mins: 22,
        p50_mins: 24,
        p90_mins: 29,
        dominant_risk: risk("Risk"),
        legs: [
          {
            kind: "Transfer" as const,
            from_stop_id: 0,
            from_stop_name: "Canary Wharf",
            to_stop_id: 2,
            to_stop_name: "Canary Wharf (Jubilee)",
            duration_mins: 3,
            p_cancel_bps: 0,
            p90_delay_s: 0,
          },
          {
            kind: "Transit" as const,
            route_name: "Jubilee line",
            mode: "Tube" as const,
            from_stop_id: 2,
            from_stop_name: "Canary Wharf (Jubilee)",
            to_stop_id: 3,
            to_stop_name: "King's Cross St. Pancras (Victoria)",
            departure_mins: 490,
            duration_mins: 10,
            p_cancel_bps: 20,
            p90_delay_s: 60,
          },
          {
            kind: "Transfer" as const,
            from_stop_id: 3,
            from_stop_name: "King's Cross St. Pancras (Victoria)",
            to_stop_id: 4,
            to_stop_name: "King's Cross St. Pancras (Circle, Metropolitan)",
            duration_mins: 5,
            p_cancel_bps: 0,
            p90_delay_s: 0,
          },
          {
            kind: "Transfer" as const,
            from_stop_id: 4,
            from_stop_name: "King's Cross St. Pancras (Circle, Metropolitan)",
            to_stop_id: 1,
            to_stop_name: "King's Cross St. Pancras",
            duration_mins: 1,
            p_cancel_bps: 0,
            p90_delay_s: 0,
          },
          {
            kind: "Transfer" as const,
            from_stop_id: 0,
            from_stop_name: "Canary Wharf",
            to_stop_id: 3,
            to_stop_name: "King's Cross St. Pancras (Victoria)",
            duration_mins: 6,
            p_cancel_bps: 0,
            p90_delay_s: 0,
          },
        ],
      })),
    };
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => customBundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 2,
      h3Index: second,
      mode: "scheduled",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
    });

    const [firstLat, firstLng] = cellToLatLng(first);
    const [secondLat, secondLng] = cellToLatLng(second);
    expect(messages[1]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        legs: [
          {
            routeName: "Station entry",
            fromStop: "Canary Wharf",
            toStop: "Canary Wharf (Jubilee)",
            durationMins: 3,
            fromCoords: [secondLng, secondLat],
            toCoords: [secondLng, secondLat],
          },
          {
            routeName: "Jubilee line",
            mode: "tube",
            departureMins: 490,
            fromCoords: [secondLng, secondLat],
            toCoords: [firstLng, firstLat],
          },
          {
            routeName: "Transfer",
            fromStop: "King's Cross St. Pancras (Victoria)",
            toStop: "King's Cross St. Pancras (Circle, Metropolitan)",
            durationMins: 5,
            fromCoords: [firstLng, firstLat],
            toCoords: [firstLng, firstLat],
          },
          {
            routeName: "Station exit",
            fromStop: "King's Cross St. Pancras (Circle, Metropolitan)",
            toStop: "King's Cross St. Pancras",
            durationMins: 1,
            fromCoords: [firstLng, firstLat],
            toCoords: [firstLng, firstLat],
          },
          {
            routeName: "Transfer",
            fromStop: "Canary Wharf",
            toStop: "King's Cross St. Pancras (Victoria)",
            durationMins: 6,
            fromCoords: [secondLng, secondLat],
            toCoords: [firstLng, firstLat],
          },
        ],
      },
    });
  });

  it("applies direct-walk capping, rescues unreachable nearby cells, and returns walk alternatives in WasmEngine", async () => {
    const base = makeMockBundle();
    // Three hexes:
    // 0: farringdonHex (30 min walk to King's Cross, 101 min to Canary Wharf)
    // 1: walkAlternativeHex (35 min walk to King's Cross -> shown as alternative, not capped)
    // 2: first (68 min walk to King's Cross -> neither capped nor alternative)
    const walkBundle: RemoteSnapshotBundle = {
      ...base,
      walks: {
        header: {
          ...base.walks.header,
          numHexes: 3,
          numStations: 2,
          numEdges: 3,
        },
        hexH3Indices: [farringdonHex, walkAlternativeHex, first],
        stationEdgeOffsets: new Uint32Array([0, 1, 3]),
        edgeHexIds: new Uint16Array([0, 1, 2]),
        edgeWalkMins: new Uint8Array([4, 5, 6]),
      },
      rents: {
        header: { ...base.rents.header, numHexes: 0 },
        hexH3Indices: [],
        medianRentGbp: new Uint16Array([]),
        medianRent1BedGbp: new Uint16Array([]),
        medianRent2BedGbp: new Uint16Array([]),
        medianRent3BedGbp: new Uint16Array([]),
        medianPriceKGbp: new Uint16Array([]),
        priceSalesCount: new Uint16Array([]),
        lastSoldDays: new Uint16Array([]),
      },
    };

    const farWalk = estimateDirectWalkMins(
      ...cellToLatLng(farringdonHex),
      kingsCrossPin.lat,
      kingsCrossPin.lng,
    );
    const altWalk = estimateDirectWalkMins(
      ...cellToLatLng(walkAlternativeHex),
      kingsCrossPin.lat,
      kingsCrossPin.lng,
    );
    expect(farWalk).toBe(30);
    expect(altWalk).toBe(35);

    const router = {
      num_stops: () => 2,
      num_hexes: () => 3,
      stop_name: (id: number) => ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from(
          walkBundle.walks.hexH3Indices.map((h) => BigInt(`0x${h}`)),
        ),
      ),
      query_isochrone_with_access: vi.fn((stop: number, direction: number) => {
        if (stop === 1) {
          // King's Cross:
          // hex 0 (30-min walk): sched 14 (transit faster), p50 22, p90 42 (capped -> 30)
          // hex 1 (35-min walk): sched 18, p50 24, p90 45 (uncapped -> 45)
          // hex 2 (68-min walk): sched 25, p50 30, p90 50
          return direction
            ? {
                num_hexes: 3,
                scheduled_mins: [65535, 65535, 65535],
                p50_mins: [65535, 65535, 65535],
                p90_mins: [65535, 65535, 65535],
              }
            : {
                num_hexes: 3,
                scheduled_mins: [14, 18, 25],
                p50_mins: [22, 24, 30],
                p90_mins: [42, 45, 50],
              };
        }
        // Canary Wharf (far from all 3 hexes): p90 = 36 for hex 0.
        return {
          num_hexes: 3,
          scheduled_mins: [20, 22, 30],
          p50_mins: [26, 28, 35],
          p90_mins: [36, 38, 44],
        };
      }),
      explain_hex_with_access: vi.fn((id: number, stop: number, direction: number) => {
        const h3 = walkBundle.walks.hexH3Indices[id]!;
        if (stop === 1 && id === 0) {
          return {
            hex_index: BigInt(id),
            h3_index: BigInt("0x" + h3),
            best_station_name: direction ? undefined : "Farringdon",
            walk_mins: direction ? undefined : 4,
            scheduled_mins: direction ? 65535 : 14,
            p50_mins: direction ? 65535 : 22,
            p90_mins: direction ? 65535 : 42,
            dominant_risk: risk("Thameslink delays"),
            legs: direction
              ? []
              : [
                  {
                    kind: "Transit" as const,
                    route_name: "Thameslink",
                    mode: "NationalRail" as const,
                    from_stop_name: "Farringdon",
                    to_stop_name: "King's Cross St. Pancras",
                    duration_mins: 10,
                    p_cancel_bps: 500,
                    p90_delay_s: 900,
                  },
                ],
          };
        }
        if (stop === 1 && id === 1) {
          return {
            hex_index: BigInt(id),
            h3_index: BigInt("0x" + h3),
            best_station_name: "Barbican",
            walk_mins: 5,
            scheduled_mins: 18,
            p50_mins: 24,
            p90_mins: 45,
            dominant_risk: risk("Circle line to Edgware Road (Circle Line)"),
            legs: [
              {
                kind: "Transit" as const,
                route_name: "Circle line",
                mode: "Tube" as const,
                from_stop_name: "Barbican",
                to_stop_name: "King's Cross St. Pancras",
                duration_mins: 13,
                p_cancel_bps: 200,
                p90_delay_s: 480,
              },
            ],
          };
        }
        return {
          hex_index: BigInt(id),
          h3_index: BigInt("0x" + h3),
          best_station_name: "Farringdon",
          walk_mins: 4,
          scheduled_mins: 20,
          p50_mins: 26,
          p90_mins: 36,
          dominant_risk: risk("Elizabeth line delays"),
          legs: [
            {
              kind: "Transit" as const,
              route_name: "Elizabeth line",
              mode: "Elizabeth" as const,
              from_stop_name: "Farringdon",
              to_stop_name: "Canary Wharf",
              duration_mins: 16,
              p_cancel_bps: 290,
              p90_delay_s: 480,
            },
          ],
        };
      }),
    };

    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => walkBundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });

    // Single-pin isochrone caps hex 0 p90 (42 -> 30), while leaving hex 1
    // (35-min walk) uncapped (p90 = 45).
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
      },
    });
    expect(messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          {
            h3Index: farringdonHex,
            scheduledMins: 14,
            p50Mins: 22,
            p90Mins: 30,
          },
          {
            h3Index: walkAlternativeHex,
            scheduledMins: 18,
            p50Mins: 24,
            p90Mins: 45,
          },
          {
            h3Index: first,
            scheduledMins: 25,
            p50Mins: 30,
            p90Mins: 50,
          },
        ],
      },
    });

    // EXPLAIN_HEX on hex 0 in scheduled mode keeps transit legs and exposes directWalkMins = 30.
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 3,
      h3Index: farringdonHex,
      mode: "scheduled",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
    });
    expect(messages[2]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "Farringdon",
        walkMins: 4,
        directWalkMins: 30,
        degradationDriver: describeRisk("Thameslink delays"),
        legs: [{ routeName: "Thameslink" }],
      },
    });

    // EXPLAIN_HEX on hex 0 in p90 mode switches to a clean walk-only route (42 > 30).
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 4,
      h3Index: farringdonHex,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
    });
    expect(messages[3]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "King's Cross",
        walkMins: 30,
        directWalkMins: 30,
        legs: [],
        degradationDriver:
          "Walking distance directly to King's Cross (about 30 min). No rail reliability penalty applies.",
      },
    });

    // EXPLAIN_HEX on hex 0 on the way home rescues unreachable cell as a homebound direct walk.
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 5,
      h3Index: farringdonHex,
      mode: "p90",
      trip: "evening",
      pinA: kingsCrossPin,
      pinB: null,
    });
    expect(messages[4]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "King's Cross",
        walkMins: 30,
        directWalkMins: 30,
        legs: [],
        degradationDriver:
          "Walking distance directly from King's Cross (about 30 min). No rail reliability penalty applies.",
      },
    });

    // A walk on from the station ends at the office, not at the preset.
    await handler({
      ...{ type: "EXPLAIN_HEX", requestId: 6, h3Index: farringdonHex },
      ...{ mode: "p90", trip: "morning", maxAccessMins: 45 },
      ...{ pinA: { ...kingsCrossPin, officeWalkMins: 6 }, pinB: null },
    });
    expect(messages.pop()).toMatchObject({
      explanation: {
        degradationDriver:
          "Walking distance directly to your office (about 36 min). No rail reliability penalty applies.",
      },
    });

    // EXPLAIN_HEX on hex 1 (35-min walk) keeps transit even when p90 is 45, and still exposes directWalkMins = 35.
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 6,
      h3Index: walkAlternativeHex,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
    });
    expect(messages[5]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "Barbican",
        walkMins: 5,
        directWalkMins: 35,
        p90Mins: 45,
        legs: [{ routeName: "Circle line" }],
        degradationDriver:
          "Biggest risk – Circle line: Barbican → King's Cross St. Pancras, 2.0% cancelled, 8 min late on a bad day (P90)",
      },
    });

    // Couple mode caps Pin A (42 -> 30) BEFORE combining with Pin B (36), yielding max(30, 36) = 36 (not 42).
    const canaryWharfPin = hubToPinInput(getOfficeHub("canary_wharf"));
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 7,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: canaryWharfPin,
        maxCutoffMins: 60,
      },
    });
    expect(messages[6]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          { h3Index: farringdonHex, p90Mins: 36 },
          { h3Index: walkAlternativeHex, p90Mins: 45 },
          { h3Index: first, p90Mins: 50 },
        ],
      },
    });

    await handler({
      type: "EXPLAIN_HEX",
      requestId: 8,
      h3Index: farringdonHex,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: canaryWharfPin,
    });
    expect(messages[7]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "Farringdon",
        walkMins: 4,
        directWalkMins: 30,
        pinAStationName: "King's Cross",
        pinAWalkMins: 30,
        legs: [],
        pinBStationName: "Farringdon",
        pinBWalkMins: 4,
        pinBLegs: [{ routeName: "Elizabeth line" }],
        degradationDriver: `The longer commute is for Canary Wharf. ${describeRisk("Elizabeth line delays")}`,
      },
    });
    expect(
      (messages[7] as Extract<WorkerResponse, { type: "EXPLAIN_RESULT" }>)
        .explanation.pinBDirectWalkMins,
    ).toBeUndefined();

    // Couple mode with Pin B within 35 min direct walk populates pinBDirectWalkMins cleanly
    // (both as a walk-only alternative in scheduled mode and as a direct-walk route in p90 mode).
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 9,
      h3Index: walkAlternativeHex,
      mode: "scheduled",
      trip: "morning",
      pinA: canaryWharfPin,
      pinB: kingsCrossPin,
    });
    expect(messages[8]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "Farringdon",
        walkMins: 4,
        pinAStationName: "Farringdon",
        pinAWalkMins: 4,
        legs: [{ routeName: "Elizabeth line" }],
        pinBStationName: "Barbican",
        pinBWalkMins: 5,
        pinBDirectWalkMins: 35,
        pinBLegs: [{ routeName: "Circle line" }],
      },
    });
    expect(
      (messages[8] as Extract<WorkerResponse, { type: "EXPLAIN_RESULT" }>)
        .explanation.directWalkMins,
    ).toBeUndefined();

    await handler({
      type: "EXPLAIN_HEX",
      requestId: 10,
      h3Index: farringdonHex,
      mode: "p90",
      trip: "morning",
      pinA: canaryWharfPin,
      pinB: kingsCrossPin,
    });
    expect(messages[9]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "Farringdon",
        walkMins: 4,
        pinAStationName: "Farringdon",
        pinAWalkMins: 4,
        legs: [{ routeName: "Elizabeth line" }],
        pinBStationName: "King's Cross",
        pinBWalkMins: 30,
        pinBDirectWalkMins: 30,
        pinBLegs: [],
      },
    });
    expect(
      (messages[9] as Extract<WorkerResponse, { type: "EXPLAIN_RESULT" }>)
        .explanation.directWalkMins,
    ).toBeUndefined();
  });

  it("passes configured morning and evening times to WasmEngine and selectively invalidates only changed windows", async () => {
    const { handler, router } = await setupWasm();
    const [lat, lng] = cellToLatLng(first);
    // Custom pin snaps to Canary Wharf (stop 0) with a 4-minute office walk.
    const customPin = { label: "Custom", lat, lng };

    // 1. Initial morning at 08:30 (510 - 4 = 506).
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: customPin,
        pinB: null,
        maxCutoffMins: 60,
        morningArriveMins: 510,
        eveningDepartMins: 1050,
      },
    });
    expect(router.query_isochrone_with_access.mock.calls).toEqual([
      [0, 0, 506, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);

    // 2. Changing morning arrival to 08:00 (480 - 4 = 476) re-runs morning.
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 3,
        mode: "p90",
        trip: "morning",
        pinA: customPin,
        pinB: null,
        maxCutoffMins: 60,
        morningArriveMins: 480,
        eveningDepartMins: 1050,
      },
    });
    expect(router.query_isochrone_with_access.mock.calls).toEqual([
      [0, 0, 506, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [0, 0, 476, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);

    // 3. Switching to evening at 18:00 (1080 + 4 = 1084) runs ONLY evening.
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 4,
        mode: "p90",
        trip: "evening",
        pinA: customPin,
        pinB: null,
        maxCutoffMins: 60,
        morningArriveMins: 480,
        eveningDepartMins: 1080,
      },
    });
    expect(router.query_isochrone_with_access.mock.calls).toHaveLength(3);
    expect(router.query_isochrone_with_access.mock.calls[2]).toEqual([
      0,
      1,
      1084,
      4,
      DEFAULT_WASM_NUM_DRAWS,
      42n,
      0,
      30,
    ]);

    // 4. Switching back to morning@08:00 hits its cache with zero queries.
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 6,
        mode: "p90",
        trip: "morning",
        pinA: customPin,
        pinB: null,
        maxCutoffMins: 60,
        morningArriveMins: 480,
        eveningDepartMins: 1080,
      },
    });
    expect(router.query_isochrone_with_access.mock.calls).toHaveLength(3);

    // 5. EXPLAIN_HEX forwards configured times for morning and evening.
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 7,
      h3Index: second,
      mode: "p90",
      trip: "morning",
      pinA: customPin,
      pinB: null,
      morningArriveMins: 480,
      eveningDepartMins: 1080,
    });
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 8,
      h3Index: second,
      mode: "p90",
      trip: "evening",
      pinA: customPin,
      pinB: null,
      morningArriveMins: 480,
      eveningDepartMins: 1080,
    });
    expect(router.explain_hex_with_access.mock.calls).toEqual([
      [1, 0, 0, 476, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [1, 0, 1, 1084, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    // Both explains hit the existing horizon caches.
    expect(router.query_isochrone_with_access.mock.calls).toHaveLength(3);
  });

  it("keeps DemoEngine travel times the same for non-default times", async () => {
    const messages: WorkerResponse[] = [];
    const demoEngine = new LondonDemoEngine();
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      demoEngine,
    });

    await handler({ type: "INIT", requestId: 1, config: {} });
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
      },
    });
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 3,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
        morningArriveMins: 510,
        eveningDepartMins: 1080,
      },
    });

    const defaultIso = messages[1];
    const nonDefaultIso = messages[2];
    expect(defaultIso?.type).toBe("ISOCHRONE_RESULT");
    expect(nonDefaultIso?.type).toBe("ISOCHRONE_RESULT");
    if (
      defaultIso?.type === "ISOCHRONE_RESULT" &&
      nonDefaultIso?.type === "ISOCHRONE_RESULT"
    ) {
      const defaultCells = defaultIso.payload.cells;
      const nonDefaultCells = nonDefaultIso.payload.cells;
      expect(defaultCells.length).toBeGreaterThan(0);
      expect(nonDefaultCells).toEqual(defaultCells);
    }

  });

  it("populates all four rent bands from LCMR v2 snapshots and leaves bedroom bands 0 for LCMR v1", async () => {
    const runWithRents = async (rents: RemoteSnapshotBundle["rents"]) => {
      const bundle: RemoteSnapshotBundle = {
        ...makeMockBundle(),
        rents,
      };
      const router = {
        num_stops: () => 2,
        num_hexes: () => 2,
        stop_name: (id: number) =>
          ["Canary Wharf", "King's Cross St. Pancras"][id],
        load_walks: vi.fn(),
        load_cycles: vi.fn(),
        has_cycles: () => false,
        hex_h3_indices_for_access: vi.fn(() =>
          BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
        ),
        query_isochrone_with_access: vi.fn(() => ({
          num_hexes: 2,
          scheduled_mins: [30, 15],
          p50_mins: [32, 18],
          p90_mins: [38, 25],
        })),
        explain_hex_with_access: vi.fn((id: number) => ({
          hex_index: BigInt(id),
          h3_index: BigInt("0x" + second),
          best_station_name: "Victoria",
          walk_mins: 5,
          scheduled_mins: 15,
          p50_mins: 18,
          p90_mins: 25,
          dominant_risk: risk("Risk"),
          legs: [],
        })),
      };
      const messages: WorkerResponse[] = [];
      const handler = createRouterWorkerHandler({
        postMessage: (msg) => messages.push(msg),
        loadSnapshots: async () => bundle,
        importWasm: async () => ({
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router },
        }),
      });
      await handler({
        type: "INIT",
        requestId: 1,
        config: { snapshotBaseUrl: "https://r2.example.test/v2/" },
      });
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: {
          requestId: 2,
          mode: "p90",
          trip: "morning",
          pinA: kingsCrossPin,
          pinB: null,
          maxCutoffMins: 60,
        },
      });
      await handler({
        type: "EXPLAIN_HEX",
        requestId: 3,
        h3Index: second,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
      });
      return messages;
    };

    const v2Messages = await runWithRents({
      header: { magic: "LCMR", version: 2, flags: 0, numHexes: 1 },
      hexH3Indices: [second],
      medianRentGbp: new Uint16Array([2200]),
      medianRent1BedGbp: new Uint16Array([1720]),
      medianRent2BedGbp: new Uint16Array([2310]),
      medianRent3BedGbp: new Uint16Array([2970]),
      medianPriceKGbp: new Uint16Array([540]),
      priceSalesCount: new Uint16Array([0]),
      lastSoldDays: new Uint16Array([0]),
    });

    expect(v2Messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          {
            h3Index: first,
            medianRentGbp: 0,
            medianRent1BedGbp: 0,
            medianRent2BedGbp: 0,
            medianRent3BedGbp: 0,
            medianPriceKGbp: 0,
          },
          {
            h3Index: second,
            medianRentGbp: 2200,
            medianRent1BedGbp: 1720,
            medianRent2BedGbp: 2310,
            medianRent3BedGbp: 2970,
            medianPriceKGbp: 540,
          },
        ],
      },
    });
    expect(v2Messages[2]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        h3Index: second,
        medianRentGbp: 2200,
        medianRent1BedGbp: 1720,
        medianRent2BedGbp: 2310,
        medianRent3BedGbp: 2970,
        medianPriceKGbp: 540,
      },
    });
    if (v2Messages[2]?.type === "EXPLAIN_RESULT") {
      expect(v2Messages[2].explanation.priceSalesCount).toBeUndefined();
      expect(v2Messages[2].explanation.lastSoldDays).toBeUndefined();
    }

    const v1Messages = await runWithRents({
      header: { magic: "LCMR", version: 1, flags: 0, numHexes: 1 },
      hexH3Indices: [second],
      medianRentGbp: new Uint16Array([2100]),
      medianRent1BedGbp: new Uint16Array([0]),
      medianRent2BedGbp: new Uint16Array([0]),
      medianRent3BedGbp: new Uint16Array([0]),
      medianPriceKGbp: new Uint16Array([512]),
      priceSalesCount: new Uint16Array([0]),
      lastSoldDays: new Uint16Array([0]),
    });

    expect(v1Messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          {
            h3Index: first,
            medianRentGbp: 0,
            medianRent1BedGbp: 0,
            medianRent2BedGbp: 0,
            medianRent3BedGbp: 0,
          },
          {
            h3Index: second,
            medianRentGbp: 2100,
            medianRent1BedGbp: 0,
            medianRent2BedGbp: 0,
            medianRent3BedGbp: 0,
            medianPriceKGbp: 512,
          },
        ],
      },
    });
    expect(v1Messages[2]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        h3Index: second,
        medianRentGbp: 2100,
        medianRent1BedGbp: 0,
        medianRent2BedGbp: 0,
        medianRent3BedGbp: 0,
        medianPriceKGbp: 512,
      },
    });

    const v3Messages = await runWithRents({
      header: { magic: "LCMR", version: 3, flags: 0, numHexes: 1 },
      hexH3Indices: [second],
      medianRentGbp: new Uint16Array([2200]),
      medianRent1BedGbp: new Uint16Array([1720]),
      medianRent2BedGbp: new Uint16Array([2310]),
      medianRent3BedGbp: new Uint16Array([2970]),
      medianPriceKGbp: new Uint16Array([540]),
      priceSalesCount: new Uint16Array([18]),
      lastSoldDays: new Uint16Array([20740]),
    });

    expect(v3Messages[2]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        h3Index: second,
        medianPriceKGbp: 540,
        priceSalesCount: 18,
        lastSoldDays: 20740,
      },
    });
    expect(v3Messages[1]?.type).toBe("ISOCHRONE_RESULT");
    if (v3Messages[1]?.type === "ISOCHRONE_RESULT") {
      for (const cell of v3Messages[1].payload.cells) {
        expect("priceSalesCount" in cell).toBe(false);
        expect("lastSoldDays" in cell).toBe(false);
      }
    }

    // Omit sample metadata when medianPriceKGbp is 0 even if sample columns are non-zero.
    const zeroPriceMessages = await runWithRents({
      header: { magic: "LCMR", version: 3, flags: 0, numHexes: 1 },
      hexH3Indices: [second],
      medianRentGbp: new Uint16Array([2200]),
      medianRent1BedGbp: new Uint16Array([1720]),
      medianRent2BedGbp: new Uint16Array([2310]),
      medianRent3BedGbp: new Uint16Array([2970]),
      medianPriceKGbp: new Uint16Array([0]),
      priceSalesCount: new Uint16Array([18]),
      lastSoldDays: new Uint16Array([20740]),
    });
    expect(zeroPriceMessages[2]?.type).toBe("EXPLAIN_RESULT");
    if (zeroPriceMessages[2]?.type === "EXPLAIN_RESULT") {
      expect(zeroPriceMessages[2].explanation.priceSalesCount).toBeUndefined();
      expect(zeroPriceMessages[2].explanation.lastSoldDays).toBeUndefined();
    }

    // Leave zero sample fields undefined when only count or only date is populated.
    const countOnlyMessages = await runWithRents({
      header: { magic: "LCMR", version: 3, flags: 0, numHexes: 1 },
      hexH3Indices: [second],
      medianRentGbp: new Uint16Array([2200]),
      medianRent1BedGbp: new Uint16Array([1720]),
      medianRent2BedGbp: new Uint16Array([2310]),
      medianRent3BedGbp: new Uint16Array([2970]),
      medianPriceKGbp: new Uint16Array([540]),
      priceSalesCount: new Uint16Array([18]),
      lastSoldDays: new Uint16Array([0]),
    });
    expect(countOnlyMessages[2]?.type).toBe("EXPLAIN_RESULT");
    if (countOnlyMessages[2]?.type === "EXPLAIN_RESULT") {
      expect(countOnlyMessages[2].explanation.priceSalesCount).toBe(18);
      expect(countOnlyMessages[2].explanation.lastSoldDays).toBeUndefined();
    }

    const dateOnlyMessages = await runWithRents({
      header: { magic: "LCMR", version: 3, flags: 0, numHexes: 1 },
      hexH3Indices: [second],
      medianRentGbp: new Uint16Array([2200]),
      medianRent1BedGbp: new Uint16Array([1720]),
      medianRent2BedGbp: new Uint16Array([2310]),
      medianRent3BedGbp: new Uint16Array([2970]),
      medianPriceKGbp: new Uint16Array([540]),
      priceSalesCount: new Uint16Array([0]),
      lastSoldDays: new Uint16Array([20740]),
    });
    expect(dateOnlyMessages[2]?.type).toBe("EXPLAIN_RESULT");
    if (dateOnlyMessages[2]?.type === "EXPLAIN_RESULT") {
      expect(dateOnlyMessages[2].explanation.priceSalesCount).toBeUndefined();
      expect(dateOnlyMessages[2].explanation.lastSoldDays).toBe(20740);
    }
  });

  it("forwards manifest.modes in ISOCHRONE_RESULT when non-empty", async () => {
    const runWithModes = async (modes?: readonly string[]) => {
      const bundle: RemoteSnapshotBundle = {
        ...makeMockBundle(),
        ...(modes !== undefined
          ? {
              manifest: {
                schemaVersion: 1,
                snapshotId: "2026-12-29",
                builtAtUtc: "2026-12-29T00:23:31Z",
                modes,
                coverageNote: "Tube & DLR timetables",
                stations: 2,
                hexes: 2,
                delayProfiles: 0,
              },
            }
          : {}),
      };
      const router = {
        num_stops: () => 2,
        num_hexes: () => 2,
        stop_name: (id: number) =>
          ["Canary Wharf", "King's Cross St. Pancras"][id],
        load_walks: vi.fn(),
        load_cycles: vi.fn(),
        has_cycles: () => false,
        hex_h3_indices_for_access: vi.fn(() =>
          BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
        ),
        query_isochrone_with_access: vi.fn(() => ({
          num_hexes: 2,
          scheduled_mins: [30, 15],
          p50_mins: [32, 18],
          p90_mins: [35, 25],
        })),
        explain_hex_with_access: vi.fn(),
      };
      const messages: WorkerResponse[] = [];
      const handler = createRouterWorkerHandler({
        postMessage: (msg) => messages.push(msg),
        loadSnapshots: async () => bundle,
        importWasm: async () => ({
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router },
        }),
      });
      await handler({
        type: "INIT",
        requestId: 1,
        config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
      });
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: {
          requestId: 2,
          mode: "p90",
          trip: "morning",
          pinA: kingsCrossPin,
          pinB: null,
          maxCutoffMins: 60,
        },
      });
      return messages;
    };

    const withModes = await runWithModes(["Tube", "DLR"]);
    expect(withModes[0]).toMatchObject({
      type: "INIT_READY",
      engineSource: "wasm",
    });
    expect(withModes[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        engineSource: "wasm",
        snapshotModes: ["Tube", "DLR"],
      },
    });

    const emptyModes = await runWithModes([]);
    expect(
      emptyModes[1]?.type === "ISOCHRONE_RESULT" &&
        "snapshotModes" in emptyModes[1].payload,
    ).toBe(false);

    const noManifest = await runWithModes(undefined);
    expect(
      noManifest[1]?.type === "ISOCHRONE_RESULT" &&
        "snapshotModes" in noManifest[1].payload,
    ).toBe(false);
  });

  it("loads h3_cycles.bin, queries with access modes, clamps maxAccessMins, and exposes accessMode fields", async () => {
    const cycleOnlyHex = "89194ad1687ffff";
    const unionHexes = [first, cycleOnlyHex, second].sort((a, b) =>
      BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1,
    );
    const cycleHexes = [cycleOnlyHex, second].sort((a, b) =>
      BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1,
    );
    const cyclesBytes = new Uint8Array([76, 67, 77, 87]);
    const bundle: RemoteSnapshotBundle = {
      ...makeMockBundle(),
      cyclesBytes,
    };

    let cyclesLoaded = false;
    const hexIndicesByMode = (mode: number) => {
      const list =
        mode === 1 ? cycleHexes : mode === 2 ? unionHexes : [first, second];
      return BigUint64Array.from(list.map((h) => BigInt(`0x${h}`)));
    };
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn((bytes: Uint8Array) => {
        expect(bytes).toBe(cyclesBytes);
        cyclesLoaded = true;
      }),
      has_cycles: vi.fn(() => cyclesLoaded),
      hex_h3_indices_for_access: vi.fn((mode: number) =>
        hexIndicesByMode(mode),
      ),
      query_isochrone_with_access: vi.fn(
        (
          _stop: number,
          _dir: number,
          _time: number,
          _mask: number,
          _draws: number,
          _seed: bigint,
          accessMode: number,
          maxAccessMins: number,
        ) => {
          const n = hexIndicesByMode(accessMode).length;
          const base = maxAccessMins <= 10 ? 35 : 22;
          return {
            num_hexes: n,
            scheduled_mins: Array.from({ length: n }, () => base),
            p50_mins: Array.from({ length: n }, () => base + 3),
            p90_mins: Array.from({ length: n }, () => base + 7),
          };
        },
      ),
      explain_hex_with_access: vi.fn(
        (
          hexIndex: number,
          stop: number,
          _dir: number,
          _time: number,
          _mask: number,
          _draws: number,
          _seed: bigint,
          accessMode: number,
        ) => {
          const list =
            accessMode === 1
              ? cycleHexes
              : accessMode === 2
                ? unionHexes
                : [first, second];
          const resolvedMode =
            accessMode === 1
              ? "cycle"
              : accessMode === 2
                ? stop === 1
                  ? "cycle"
                  : "walk"
                : "walk";
          return {
            hex_index: BigInt(hexIndex),
            h3_index: BigInt(`0x${list[hexIndex]!}`),
            best_station_name: stop === 1 ? "Victoria" : "Bank",
            walk_mins: resolvedMode === "cycle" ? 6 : 11,
            access_mode: resolvedMode,
            scheduled_mins: stop === 1 ? 24 : 20,
            p50_mins: stop === 1 ? 27 : 22,
            p90_mins: stop === 1 ? 31 : 25,
            dominant_risk: risk("Low delay risk"),
            legs: [
              {
                kind: "Transit" as const,
                route_name: "Victoria Line",
                mode: "Tube" as const,
                from_stop_name: "Victoria",
                to_stop_name: "King's Cross St. Pancras",
                duration_mins: 12,
                p_cancel_bps: 20,
                p90_delay_s: 90,
              },
            ],
          };
        },
      ),
    };

    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => bundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });
    expect(router.load_cycles).toHaveBeenCalledWith(cyclesBytes);
    expect(messages[0]).toMatchObject({
      type: "INIT_READY",
      engineSource: "wasm",
      hasCycles: true,
    });

    // Query with cycle mode and out-of-range maxAccessMins=300 -> clamped to 30.
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
        accessMode: "cycle",
        maxAccessMins: 300,
      },
    });
    expect(router.query_isochrone_with_access).toHaveBeenCalledWith(
      1,
      0,
      540,
      1,
      DEFAULT_WASM_NUM_DRAWS,
      42n,
      1,
      30,
    );
    expect(messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        requestId: 2,
      },
    });
    if (messages[1]?.type === "ISOCHRONE_RESULT") {
      expect(messages[1].payload.cells.map((c) => c.h3Index)).toEqual(
        cycleHexes,
      );
    }

    // Query with combined "walk,cycle" mode and negative maxAccessMins -> clamped to 0.
    const canaryWharfPin = hubToPinInput(getOfficeHub("canary_wharf"));
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 3,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: canaryWharfPin,
        maxCutoffMins: 60,
        accessMode: "walk,cycle",
        maxAccessMins: -5,
      },
    });
    expect(router.hex_h3_indices_for_access).toHaveBeenCalledWith(2);
    expect(router.query_isochrone_with_access).toHaveBeenCalledWith(
      1,
      0,
      540,
      1,
      DEFAULT_WASM_NUM_DRAWS,
      42n,
      2,
      0,
    );

    // Explain union hex in couple mode: Pin A resolves "cycle", Pin B resolves "walk".
    const targetHex = second;
    const expectedUnionId = unionHexes.indexOf(targetHex);
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 4,
      h3Index: targetHex,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: canaryWharfPin,
      accessMode: "walk,cycle",
      maxAccessMins: 15,
    });
    expect(router.explain_hex_with_access).toHaveBeenCalledWith(
      expectedUnionId,
      1,
      0,
      540,
      1,
      DEFAULT_WASM_NUM_DRAWS,
      42n,
      2,
      15,
    );
    expect(messages[3]).toMatchObject({
      type: "EXPLAIN_RESULT",
      requestId: 4,
      explanation: {
        accessMode: "cycle",
        pinAAccessMode: "cycle",
        pinBAccessMode: "walk",
      },
    });

    // Switching between walking and cycling times quick trips again.
    const accessCodes = async (accessMode: "walk" | "cycle") => {
      router.query_isochrone_with_access.mockClear();
      await handler({
        type: "QUICK_TRIPS",
        requestId: 5,
        h3Indexes: [second],
        accessMode,
        maxAccessMins: 30,
        includeBuses: false,
        places: [kingsCrossPin],
      });
      // The real router keeps searches, so asking twice costs nothing.
      const { calls } = router.query_isochrone_with_access.mock;
      return [...new Set(calls.map((call) => call[6]))];
    };
    expect(await accessCodes("walk")).toEqual([0]);
    expect(await accessCodes("walk")).toEqual([]);
    expect(await accessCodes("cycle")).toEqual([1]);
  });

  it("falls back to walk mode when cycles are unavailable and marks direct-walk cells as walk", async () => {
    const bundle = makeMockBundle();
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 2,
        scheduled_mins: [65535, 50],
        p50_mins: [65535, 55],
        p90_mins: [65535, 60],
      })),
      explain_hex_with_access: vi.fn((hexIndex: number) => ({
        hex_index: BigInt(hexIndex),
        h3_index: BigInt(`0x${[first, second][hexIndex]!}`),
        best_station_name: "Victoria",
        walk_mins: 6,
        access_mode: "cycle",
        scheduled_mins: 50,
        p50_mins: 55,
        p90_mins: 60,
        legs: [],
      })),
    };

    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => bundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });
    expect(messages[0]).toMatchObject({
      type: "INIT_READY",
      hasCycles: false,
    });

    // Requesting "cycle" when hasCycles is false falls back cleanly to walk (code 0).
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
        accessMode: "cycle",
        maxAccessMins: 15,
      },
    });
    expect(router.query_isochrone_with_access).toHaveBeenCalledWith(
      1,
      0,
      540,
      1,
      DEFAULT_WASM_NUM_DRAWS,
      42n,
      0,
      15,
    );
    expect(messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        requestId: 2,
      },
    });

    // Direct walk-only route forces accessMode to "walk".
    const [secondLat, secondLng] = cellToLatLng(second);
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 3,
      h3Index: second,
      mode: "p90",
      trip: "morning",
      pinA: { lat: secondLat, lng: secondLng, label: "Nearby Office" },
      pinB: null,
      accessMode: "cycle",
      maxAccessMins: 15,
    });
    expect(messages[2]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        accessMode: "walk",
        pinAAccessMode: "walk",
        legs: [],
      },
    });
  });

  it("falls back to walk-only WASM mode when router.load_cycles rejects a valid h3_cycles.bin", async () => {
    // Build a valid 1-hex, 2-station LCMW buffer that parses cleanly in TypeScript.
    const cyclesBuf = new ArrayBuffer(20 + 8 + 12 + 2 + 1);
    const view = new DataView(cyclesBuf);
    const cyclesBytes = new Uint8Array(cyclesBuf);
    cyclesBytes.set([0x4c, 0x43, 0x4d, 0x57], 0); // "LCMW"
    view.setUint16(4, 1, true);
    view.setUint16(6, 0, true);
    view.setUint32(8, 1, true);
    view.setUint32(12, 2, true);
    view.setUint32(16, 1, true);
    view.setBigUint64(20, BigInt(`0x${second}`), true);
    view.setUint32(28, 0, true);
    view.setUint32(32, 1, true);
    view.setUint32(36, 1, true);
    view.setUint16(40, 0, true);
    view.setUint8(42, 6);

    const parsedCycles = parseH3WalksBinary(cyclesBytes);
    expect(parsedCycles.hexH3Indices).toEqual([second]);

    const bundle: RemoteSnapshotBundle = {
      ...makeMockBundle(),
      cyclesBytes,
      cycles: parsedCycles,
      manifest: {
        schemaVersion: 1,
        snapshotId: "2026-12-29",
        builtAtUtc: "2026-12-29T00:00:00Z",
        modes: ["Tube"],
        coverageNote: "Tube timetables",
        stations: 2,
        hexes: 2,
        delayProfiles: 14,
        hasCycles: true,
      },
    };

    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(() => {
        throw new Error("cycles/timetable mismatch");
      }),
      has_cycles: vi.fn(() => false),
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 2,
        scheduled_mins: [30, 15],
        p50_mins: [33, 18],
        p90_mins: [40, 24],
      })),
      explain_hex_with_access: vi.fn(),
    };

    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => bundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });
    expect(router.load_cycles).toHaveBeenCalledWith(cyclesBytes);
    expect(router.has_cycles).toHaveBeenCalled();
    expect(messages[0]).toMatchObject({
      type: "INIT_READY",
      requestId: 1,
      engineSource: "wasm",
      hasCycles: false,
    });

    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
        accessMode: "cycle",
        maxAccessMins: 20,
      },
    });
    expect(router.query_isochrone_with_access).toHaveBeenCalledWith(
      1,
      0,
      540,
      1,
      DEFAULT_WASM_NUM_DRAWS,
      42n,
      0,
      20,
    );
    expect(messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        requestId: 2,
        engineSource: "wasm",
      },
    });
  });

  it("invalidates WasmEngine horizon cache when maxAccessMins or accessMode changes for the same pins", async () => {
    const bundle: RemoteSnapshotBundle = {
      ...makeMockBundle(),
      cyclesBytes: new Uint8Array([76, 67, 77, 87]),
    };
    const hexes = BigUint64Array.from([
      BigInt(`0x${first}`),
      BigInt(`0x${second}`),
    ]);
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: vi.fn(() => true),
      hex_h3_indices_for_access: vi.fn(() => hexes),
      query_isochrone_with_access: vi.fn(
        (
          _stop: number,
          _dir: number,
          _time: number,
          _mask: number,
          _draws: number,
          _seed: bigint,
          accessMode: number,
          maxAccessMins: number,
        ) => {
          const sched =
            accessMode === 0
              ? maxAccessMins <= 15
                ? 34
                : 22
              : accessMode === 1
                ? 14
                : 12;
          return {
            num_hexes: 2,
            scheduled_mins: [sched + 5, sched],
            p50_mins: [sched + 8, sched + 3],
            p90_mins: [sched + 12, sched + 7],
          };
        },
      ),
      explain_hex_with_access: vi.fn(),
    };

    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => bundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });

    const basePayload = {
      mode: "scheduled" as const,
      trip: "morning" as const,
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
    };

    // 1. Initial walk @ 30 min populates the morning cache (1 call).
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        ...basePayload,
        requestId: 2,
        accessMode: "walk",
        maxAccessMins: 30,
      },
    });
    expect(router.query_isochrone_with_access).toHaveBeenCalledTimes(1);
    expect(messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          { h3Index: first, scheduledMins: 27 },
          { h3Index: second, scheduledMins: 22 },
        ],
      },
    });

    // 2. Identical pins + accessMode + maxAccessMins hits cache (0 new calls).
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        ...basePayload,
        requestId: 3,
        accessMode: "walk",
        maxAccessMins: 30,
      },
    });
    expect(router.query_isochrone_with_access).toHaveBeenCalledTimes(1);

    // 3. Changing maxAccessMins invalidates the cache and returns updated scheduledMins.
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        ...basePayload,
        requestId: 4,
        accessMode: "walk",
        maxAccessMins: 15,
      },
    });
    expect(router.query_isochrone_with_access).toHaveBeenCalledTimes(2);
    expect(router.query_isochrone_with_access).toHaveBeenCalledWith(
      1,
      0,
      540,
      1,
      DEFAULT_WASM_NUM_DRAWS,
      42n,
      0,
      15,
    );
    expect(messages[3]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          { h3Index: first, scheduledMins: 39 },
          { h3Index: second, scheduledMins: 34 },
        ],
      },
    });

    // 4. Changing accessMode to "cycle" for the same pins invalidates cache again.
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        ...basePayload,
        requestId: 5,
        accessMode: "cycle",
        maxAccessMins: 15,
      },
    });
    expect(router.query_isochrone_with_access).toHaveBeenCalledTimes(3);
    expect(router.query_isochrone_with_access).toHaveBeenCalledWith(
      1,
      0,
      540,
      1,
      DEFAULT_WASM_NUM_DRAWS,
      42n,
      1,
      15,
    );
    expect(messages[4]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          { h3Index: first, scheduledMins: 19 },
          { h3Index: second, scheduledMins: 14 },
        ],
      },
    });

    // 5. Changing accessMode to "walk,cycle" for the same pins invalidates cache again.
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        ...basePayload,
        requestId: 6,
        accessMode: "walk,cycle",
        maxAccessMins: 15,
      },
    });
    expect(router.query_isochrone_with_access).toHaveBeenCalledTimes(4);
    expect(router.query_isochrone_with_access).toHaveBeenCalledWith(
      1,
      0,
      540,
      1,
      DEFAULT_WASM_NUM_DRAWS,
      42n,
      2,
      15,
    );
    expect(messages[5]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          { h3Index: first, scheduledMins: 17 },
          { h3Index: second, scheduledMins: 12 },
        ],
      },
    });
  });

  it("answers other requests between the searches for quick trips", async () => {
    const canaryWharfPin = hubToPinInput(getOfficeHub("canary_wharf"));
    const mins = [20, 20];
    const query = vi.fn((..._args: unknown[]) => ({
      ...{ scheduled_mins: mins, p50_mins: mins, p90_mins: mins },
      num_hexes: 2,
    }));
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: () =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      query_isochrone_with_access: query,
      explain_hex_with_access: vi.fn(),
    };
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => makeMockBundle(),
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });
    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });
    expect(messages[0]).toMatchObject({ engineSource: "wasm" });
    const time = (requestId: number, ...added: PinInput[]) =>
      handler({
        ...{ type: "QUICK_TRIPS", requestId, h3Indexes: [first] },
        ...{ accessMode: "walk", maxAccessMins: 30, includeBuses: false },
        places: [
          { ...kingsCrossPin, label: "One" },
          { ...canaryWharfPin, label: "Two" },
          ...added,
        ],
      });
    const map = {
      type: "COMPUTE_ISOCHRONE",
      payload: {
        ...({ requestId: 3, mode: "p90", trip: "morning" } as const),
        ...{ pinA: kingsCrossPin, pinB: null, maxCutoffMins: 60 },
      },
    } as const;

    const replaced = time(2);
    expect(query).toHaveBeenCalledTimes(1);
    await handler(map);
    expect(messages.map(({ type }) => type)).toEqual([
      "INIT_READY",
      "ISOCHRONE_RESULT",
    ]);
    // Stop timing for a request that a newer one replaces.
    const latest = time(4);
    await Promise.all([replaced, latest]);
    expect(messages.slice(2)).toMatchObject([
      { type: "QUICK_TRIPS_RESULT", requestId: 4 },
    ]);

    // Search only for a new place. This router keeps no searches, so the
    // answer runs that one again.
    query.mockClear();
    const [lat, lng] = cellToLatLng(first);
    await time(5, { lat, lng, label: "Three" });
    expect(query).toHaveBeenCalledTimes(2);

    // Stop too when the speed changes and changes back, which replaces the
    // engine in use.
    messages.length = 0;
    const [farLat, farLng] = cellToLatLng(second);
    const stale = time(6, { lat: farLat, lng: farLng, label: "Four" });
    for (const walkSpeed of ["slower", "normal"] as const) {
      await handler({ type: "SET_WALK_SPEED", walkSpeed });
      await handler(map);
    }
    await stale;
    expect(messages.map(({ type }) => type)).toEqual([
      "ISOCHRONE_RESULT",
      "ISOCHRONE_RESULT",
    ]);
  });

  /** Start real data where each search takes as long as `getMins` says. */
  async function setupByTime(
    getMins: (stop: number, time: number) => number,
  ) {
    const query = vi.fn((...args: unknown[]) => {
      const mins = getMins(args[0] as number, args[2] as number);
      return {
        num_hexes: 2,
        scheduled_mins: [mins, 65535],
        p50_mins: [mins + 5, 65535],
        p90_mins: [mins + 20, 65535],
      };
    });
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: () =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      query_isochrone_with_access: query,
      explain_hex_with_access: () => ({
        ...{ hex_index: 0n, h3_index: BigInt(`0x${first}`), legs: [] },
        ...{ scheduled_mins: 30, p50_mins: 35, p90_mins: 50 },
      }),
    };
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => ({
        ...makeMockBundle(),
        // Run a morning and an evening trip for people who allow high-speed
        // trains (16 and 64) and for those who don't (1 and 4).
        timetableBytes: await readGoldenTimetable([1 | 16, 4 | 64]),
      }),
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });
    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });
    expect(messages.splice(0)).toMatchObject([{ engineSource: "wasm" }]);
    return { handler, messages, query };
  }

  it("keeps timing an open area while the page tries another limit", async () => {
    const { handler, messages } = await setupByTime(() => 45);
    const request = {
      ...({ mode: "p90", trip: "morning", accessMode: "walk" } as const),
      ...{ pinA: kingsCrossPin, pinB: null, maxAccessMins: 20 },
      ...{ includeBuses: false },
    };
    const mapAfterTiming = async (isTrial: boolean) => {
      const timing = handler({
        ...{ type: "COMMUTE_BY_TIME", requestId: 2, h3Index: first, request },
      });
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: { ...request, requestId: 3, maxCutoffMins: 90, isTrial },
      });
      await timing;
      return messages.splice(0).map(({ type }) => type);
    };
    expect(await mapAfterTiming(false)).toEqual(["ISOCHRONE_RESULT"]);
    expect(await mapAfterTiming(true)).toEqual([
      "ISOCHRONE_RESULT",
      "COMMUTE_BY_TIME_RESULT",
    ]);
  });

  it("charts the Scheduled time that the map shows for each time on offer", async () => {
    // Make each workplace the longer commute at some of the times.
    const { handler, messages, query } = await setupByTime((stop, time) =>
      time === 480 && stop === 0 ? 65535 : stop ? (time % 60) + 20 : 45,
    );
    const pinA = { ...kingsCrossPin, officeWalkMins: 7 };
    const canaryWharf = hubToPinInput(getOfficeHub("canary_wharf"));
    for (const [trip, pinB, includeHighSpeed, mask] of [
      ["morning", null, false, 1],
      ["morning", canaryWharf, true, 16],
      ["evening", canaryWharf, false, 4],
    ] as const) {
      const request = {
        ...({ mode: "p90", accessMode: "walk", maxChanges: 1 } as const),
        ...{ trip, pinA, pinB, includeBuses: false },
        ...{ includeHighSpeed, maxAccessMins: 20 },
      };
      await handler({
        ...{ type: "COMMUTE_BY_TIME", requestId: 2, h3Index: first, request },
      });
      const charted = messages.pop();
      const searches = query.mock.calls.splice(0);
      const shown: unknown[] = [];
      for (const time of COMMUTE_TIME_OPTIONS[trip]) {
        await handler({
          type: "COMPUTE_ISOCHRONE",
          payload: {
            ...{ ...request, requestId: 3, maxCutoffMins: 90 },
            ...{ morningArriveMins: time, eveningDepartMins: time },
          },
        });
        const answer = messages.pop();
        if (answer?.type !== "ISOCHRONE_RESULT") throw new Error("No map.");
        const cell = answer.payload.cells.find((c) => c.h3Index === first);
        shown.push(cell?.scheduledMins ?? null);
      }
      expect(charted).toEqual({
        ...{ type: "COMMUTE_BY_TIME_RESULT", requestId: 2, times: shown },
        // The golden timetable's last evening train starts at 16:41.
        edgeMins: trip === "morning" ? 360 : 1001,
      });
      expect(new Set(shown).size).toBeGreaterThan(2);
      expect(shown.includes(null)).toBe(trip === "morning" && pinB !== null);
      // Ask the same as the map does, except for the simulated days.
      const withoutDays = (args: unknown[]) => args.filter((_, i) => i !== 4);
      expect(searches.map(withoutDays)).toEqual(
        query.mock.calls.splice(0).map(withoutDays),
      );
      expect(new Set(searches.map((args) => args[3]))).toEqual(new Set([mask]));
      expect(new Set(searches.map((args) => args[4]))).toEqual(new Set([0]));
    }
  });

  it("stops an unfinished chart for another area, a new map or a new speed", async () => {
    const { handler, messages, query } = await setupByTime(() => 30);
    const request = {
      ...({ mode: "p90", trip: "morning", accessMode: "walk" } as const),
      ...{ pinA: kingsCrossPin, pinB: null, includeBuses: false },
      ...{ maxAccessMins: 30 },
    };
    const chart = (requestId: number) =>
      handler({
        ...{ type: "COMMUTE_BY_TIME", requestId, h3Index: first, request },
      });
    const replaced = chart(2);
    expect(query).toHaveBeenCalledTimes(1);
    await Promise.all([replaced, chart(3)]);
    expect(messages).toMatchObject([{ requestId: 3 }]);
    expect(query).toHaveBeenCalledTimes(1 + 11);

    messages.length = 0;
    query.mockClear();
    const old = chart(4);
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...request, requestId: 5, maxCutoffMins: 60 },
    });
    await old;
    expect(messages.map(({ type }) => type)).toEqual(["ISOCHRONE_RESULT"]);
    expect(query).toHaveBeenCalledTimes(2);

    // Only a map or another chart makes a chart out of date, so an area's
    // details must stop it by replacing the engine for the new speed.
    messages.length = 0;
    const slow = chart(8);
    await handler({ type: "SET_WALK_SPEED", walkSpeed: "slower" });
    await handler({ type: "EXPLAIN_HEX", requestId: 9, h3Index: first, ...request });
    await slow;
    expect(messages.map(({ type }) => type)).toEqual(["EXPLAIN_RESULT"]);

    // Let other work in between two workplaces too, not only between times.
    query.mockClear();
    const pinB = hubToPinInput(getOfficeHub("canary_wharf"));
    const both = handler({
      ...{ type: "COMMUTE_BY_TIME", requestId: 6, h3Index: first },
      request: { ...request, pinB },
    });
    expect(query).toHaveBeenCalledTimes(1);
    await Promise.all([both, chart(7)]);
    expect(query).toHaveBeenCalledTimes(1 + 11);
  });

  it("has no chart for the demo network", async () => {
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
    });
    await handler({ type: "INIT", requestId: 1, config: {} });
    await handler({
      ...{ type: "COMMUTE_BY_TIME", requestId: 2, h3Index: first },
      request: { mode: "p90", trip: "morning", pinA: kingsCrossPin, pinB: null },
    });
    expect(messages.at(-1)).toMatchObject({ type: "ERROR", requestId: 2 });
  });

  it("passes a limit on changes to every commute query, but not to quick trips", async () => {
    const canaryWharfPin = hubToPinInput(getOfficeHub("canary_wharf"));
    const times = (mins: number) => ({
      num_hexes: 2,
      scheduled_mins: [mins, mins],
      p50_mins: [mins, mins],
      p90_mins: [mins, mins],
    });
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: () =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      // Take the limit from the last argument, which is absent for Any.
      query_isochrone_with_access: vi.fn((...args: unknown[]) =>
        times(args.length === 8 ? 30 : 60 - 10 * (args[8] as number)),
      ),
      explain_hex_with_access: vi.fn((...args: unknown[]) => ({
        hex_index: BigInt(args[0] as number),
        h3_index: BigInt("0x" + first),
        scheduled_mins: 65535,
        p50_mins: 65535,
        p90_mins: 65535,
        legs: [],
      })),
    };
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => makeMockBundle(),
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });
    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });
    const query = router.query_isochrone_with_access;
    const limits = () =>
      query.mock.calls.splice(0).map((args) => args[8] ?? "none");

    // Route again for each limit, and take the times from that route.
    for (const [maxChanges, mins] of [
      [null, 30],
      [0, 60],
      [1, 50],
    ] as const) {
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: {
          ...{ requestId: 2, mode: "p90", trip: "morning", maxChanges },
          ...{ pinA: kingsCrossPin, pinB: null, maxCutoffMins: 60 },
        },
      });
      const limit = maxChanges ?? "none";
      expect(limits()).toEqual([limit]);
      expect(messages.at(-1)).toMatchObject({
        payload: { cells: [{ p90Mins: mins }, {}] },
      });
    }

    for (const [maxChanges, driver] of [
      [1, "a route with up to 1 change"],
      [0, "a direct route"],
    ] as const) {
      await handler({
        ...{ type: "EXPLAIN_HEX", requestId: 3, h3Index: first },
        ...{ mode: "p90", trip: "morning", maxChanges },
        ...{ pinA: kingsCrossPin, pinB: null },
        quickTripPlaces: [kingsCrossPin],
      });
      expect(router.explain_hex_with_access.mock.lastCall!.at(-1)).toBe(
        maxChanges,
      );
      expect(messages.at(-1)).toMatchObject({
        explanation: {
          degradationDriver: `No station within your 30-minute walk limit has ${driver}.`,
        },
      });
      await handler({
        ...{ type: "QUICK_TRIPS", requestId: 4, h3Indexes: [first] },
        ...{ accessMode: "walk", maxAccessMins: 30, includeBuses: true },
        places: [kingsCrossPin],
      });
    }
    // The first area times the quick trips, which have no limit, and reuses
    // the map's times. Only the new limit then needs new times. The router
    // keeps the first search, so asking for it twice costs nothing.
    expect(limits()).toEqual(["none", "none", 0]);

    // Limit the commute to each of two workplaces.
    const both = {
      mode: "p90",
      trip: "morning",
      maxChanges: 1,
      pinA: kingsCrossPin,
      pinB: canaryWharfPin,
    } as const;
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...both, requestId: 4, maxCutoffMins: 60 },
    });
    expect(
      query.mock.calls.map((args) => [args[0], args[8]]).sort(),
    ).toEqual([
      [0, 1],
      [1, 1],
    ]);
    router.explain_hex_with_access.mockClear();
    await handler({
      ...both,
      type: "EXPLAIN_HEX",
      requestId: 5,
      h3Index: first,
    });
    expect(
      router.explain_hex_with_access.mock.calls
        .map((args) => [args[1], args[9]])
        .sort(),
    ).toEqual([
      [0, 1],
      [1, 1],
    ]);
  });

  it("reports an access-limit message when WASM explainHex returns no best station or dominant risk", async () => {
    const bundle: RemoteSnapshotBundle = {
      ...makeMockBundle(),
      cyclesBytes: new Uint8Array([76, 67, 77, 87]),
    };
    const hexes = BigUint64Array.from([
      BigInt(`0x${first}`),
      BigInt(`0x${second}`),
    ]);
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: vi.fn(() => true),
      hex_h3_indices_for_access: vi.fn(() => hexes),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 2,
        scheduled_mins: [65535, 65535],
        p50_mins: [65535, 65535],
        p90_mins: [65535, 65535],
      })),
      explain_hex_with_access: vi.fn(
        (
          id: number,
        ): {
          hex_index: bigint;
          h3_index: bigint;
          best_station_name?: string;
          walk_mins?: number;
          access_mode?: string;
          scheduled_mins: number;
          p50_mins: number;
          p90_mins: number;
          dominant_risk?: ReturnType<typeof risk>;
          legs: never[];
        } => ({
          hex_index: BigInt(id),
          h3_index: BigInt("0x" + second),
          best_station_name: undefined,
          walk_mins: undefined,
          access_mode: undefined,
          scheduled_mins: 65535,
          p50_mins: 65535,
          p90_mins: 65535,
          dominant_risk: undefined,
          legs: [],
        }),
      ),
    };

    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => bundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });

    const cases = [
      {
        accessMode: "walk" as const,
        maxAccessMins: 10,
        expected: "No reachable station within your 10-minute walk limit.",
      },
      {
        accessMode: "cycle" as const,
        maxAccessMins: 15,
        expected: "No reachable station within your 15-minute cycle limit.",
      },
      {
        accessMode: "walk,cycle" as const,
        maxAccessMins: 12,
        expected:
          "No reachable station within your 12-minute walk or cycle limit.",
      },
    ];

    for (const [idx, testCase] of cases.entries()) {
      await handler({
        type: "EXPLAIN_HEX",
        requestId: idx + 2,
        h3Index: second,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        accessMode: testCase.accessMode,
        maxAccessMins: testCase.maxAccessMins,
      });

      expect(messages[idx + 1]).toMatchObject({
        type: "EXPLAIN_RESULT",
        requestId: idx + 2,
        explanation: {
          h3Index: second,
          degradationDriver: testCase.expected,
        },
      });
    }

    // When best_station_name is present and dominant_risk is absent, keep the default fallback.
    router.explain_hex_with_access.mockImplementationOnce((id: number) => ({
      hex_index: BigInt(id),
      h3_index: BigInt("0x" + second),
      best_station_name: "Victoria",
      walk_mins: 6,
      access_mode: "walk",
      scheduled_mins: 20,
      p50_mins: 22,
      p90_mins: 28,
      dominant_risk: undefined,
      legs: [],
    }));
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 10,
      h3Index: second,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      accessMode: "walk",
      maxAccessMins: 10,
    });
    expect(messages[4]).toMatchObject({
      type: "EXPLAIN_RESULT",
      requestId: 10,
      explanation: {
        h3Index: second,
        bestStationName: "Victoria",
        degradationDriver: "No dominant risk reported.",
      },
    });
  });

  it("populates nearest station metadata in WasmEngine.computeIsochrone for buildTopAreasShortlist", () => {
    const base = makeMockBundle();
    const unmappedHex = "89194ad328bffff";
    // 5 hexes, 3 stations:
    // - Stop 0 ("Barking"): hex 0 (walk 6), hex 1 (walk 3) -> deduped to 1 entry.
    // - Stop 1 ("King's Cross St. Pancras"): hex 2 (walk 5).
    // - Stop 2 ("   ", blank name): hex 3 (walk 2) -> metadata omitted.
    // - hex 4 (unmappedHex): no station edges -> metadata omitted.
    const bundle: RemoteSnapshotBundle = {
      ...base,
      timetable: { ...base.timetable, numStops: 3 },
      walks: {
        header: {
          ...base.walks.header,
          numHexes: 5,
          numStations: 3,
          numEdges: 4,
        },
        hexH3Indices: [
          first,
          second,
          farringdonHex,
          walkAlternativeHex,
          unmappedHex,
        ],
        stationEdgeOffsets: new Uint32Array([0, 2, 3, 4]),
        edgeHexIds: new Uint16Array([0, 1, 2, 3]),
        edgeWalkMins: new Uint8Array([6, 3, 5, 2]),
      },
      rents: {
        header: { magic: "LCMR", version: 2, flags: 0, numHexes: 4 },
        hexH3Indices: [first, second, farringdonHex, walkAlternativeHex],
        medianRentGbp: new Uint16Array([1800, 1750, 2400, 1300]),
        medianRent1BedGbp: new Uint16Array([1500, 1400, 1950, 1100]),
        medianRent2BedGbp: new Uint16Array([2000, 1900, 2600, 1500]),
        medianRent3BedGbp: new Uint16Array([2500, 2400, 3200, 1900]),
        medianPriceKGbp: new Uint16Array([380, 360, 620, 300]),
        priceSalesCount: new Uint16Array([0, 0, 0, 0]),
        lastSoldDays: new Uint16Array([0, 0, 0, 0]),
      },
    };

    const stopNames = ["Barking", "King's Cross St. Pancras", "   "];
    const times = {
      num_hexes: 5,
      scheduled_mins: [32, 28, 12, 18, 22],
      p50_mins: [36, 31, 15, 20, 24],
      p90_mins: [42, 38, 20, 25, 29],
    };
    const router = {
      num_stops: () => 3,
      num_hexes: () => 5,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from(
          bundle.walks.hexH3Indices.map((h) => BigInt(`0x${h}`)),
        ),
      ),
      query_isochrone_with_access: vi.fn(() => times),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const response = wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
    });

    expect(response.engineSource).toBe("wasm");
    expect(response.cells[0]).toMatchObject({
      h3Index: first,
      nearestStationId: "0",
      nearestStationName: "Barking",
    });
    expect(response.cells[1]).toMatchObject({
      h3Index: second,
      nearestStationId: "0",
      nearestStationName: "Barking",
    });
    expect(response.cells[2]).toMatchObject({
      h3Index: farringdonHex,
      nearestStationId: "1",
      nearestStationName: "King's Cross St. Pancras",
    });
    for (const cell of response.cells) {
      expect(cell.bestStationId).toBeUndefined();
      expect(cell.bestStationName).toBeUndefined();
      expect(cell.walkMins).toBeUndefined();
    }
    // Blank stop name and unmapped hex omit nearest station metadata cleanly.
    expect(response.cells[3]!.nearestStationId).toBeUndefined();
    expect(response.cells[3]!.nearestStationName).toBeUndefined();
    expect(response.cells[4]!.nearestStationId).toBeUndefined();
    expect(response.cells[4]!.nearestStationName).toBeUndefined();

    // Feed real WasmEngine cells directly into buildTopAreasShortlist.
    const shortlist = buildTopAreasShortlist(response.cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "rent",
    });

    expect(shortlist).toHaveLength(2);
    expect(shortlist[0]).toMatchObject({
      hexId: second,
      stationId: "0",
      stationName: "Barking",
      activeMins: 38,
      rentGbp: 1400,
    });
    expect(shortlist[1]).toMatchObject({
      hexId: farringdonHex,
      stationId: "1",
      stationName: "King's Cross St. Pancras",
      activeMins: 20,
      rentGbp: 1950,
    });
  });

  it("sets only nearestStation metadata when a WASM hex has a slower nearer station than its routed station", () => {
    const base = makeMockBundle();
    // Single hex served by two stations:
    // - Stop 0 ("Slow Local"): 2 min walk (nearest on foot, slower commute)
    // - Stop 1 ("Fast Express"): 7 min walk (farther on foot, faster routed commute)
    // - Stop 2 ("King's Cross St. Pancras"): destination hub
    const bundle: RemoteSnapshotBundle = {
      ...base,
      timetable: { ...base.timetable, numStops: 3 },
      walks: {
        header: {
          ...base.walks.header,
          numHexes: 1,
          numStations: 3,
          numEdges: 2,
        },
        hexH3Indices: [second],
        stationEdgeOffsets: new Uint32Array([0, 1, 2, 2]),
        edgeHexIds: new Uint16Array([0, 0]),
        edgeWalkMins: new Uint8Array([2, 7]),
      },
      rents: {
        header: { magic: "LCMR", version: 2, flags: 0, numHexes: 1 },
        hexH3Indices: [second],
        medianRentGbp: new Uint16Array([1900]),
        medianRent1BedGbp: new Uint16Array([1550]),
        medianRent2BedGbp: new Uint16Array([2100]),
        medianRent3BedGbp: new Uint16Array([2700]),
        medianPriceKGbp: new Uint16Array([450]),
        priceSalesCount: new Uint16Array([0]),
        lastSoldDays: new Uint16Array([0]),
      },
    };

    const stopNames = ["Slow Local", "Fast Express", "King's Cross St. Pancras"];
    const router = {
      num_stops: () => 3,
      num_hexes: () => 1,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 1,
        scheduled_mins: [22],
        p50_mins: [25],
        p90_mins: [30],
      })),
      explain_hex_with_access: vi.fn((hexId: number) => ({
        hex_index: BigInt(hexId),
        h3_index: BigInt("0x" + second),
        best_station_name: "Fast Express",
        walk_mins: 7,
        access_mode: "walk",
        scheduled_mins: 22,
        p50_mins: 25,
        p90_mins: 30,
        dominant_risk: risk("Fast Express is faster despite longer walk"),
        legs: [],
      })),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const response = wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
    });

    const [cell] = response.cells;
    expect(cell).toMatchObject({
      h3Index: second,
      nearestStationId: "0",
      nearestStationName: "Slow Local",
    });
    expect(cell!.bestStationId).toBeUndefined();
    expect(cell!.bestStationName).toBeUndefined();
    expect(cell!.walkMins).toBeUndefined();

    // Inspector still resolves the actual faster routed station.
    const explanation = wasmEngine.explainHex(
      second,
      "p90",
      "morning",
      kingsCrossPin,
      null,
    );
    expect(explanation.bestStationName).toBe("Fast Express");
    expect(explanation.walkMins).toBe(7);

    // Top areas names the cell after the station nearest to it.
    const shortlist = buildTopAreasShortlist(response.cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
    });
    expect(shortlist).toHaveLength(1);
    expect(shortlist[0]).toMatchObject({
      hexId: second,
      stationId: "0",
      stationName: "Slow Local",
      activeMins: 30,
      rentGbp: 1550,
    });
  });

  it("populates nearestStation metadata across walk, cycle, and both modes while respecting maxAccessMins", () => {
    const base = makeMockBundle();
    const cycleOnlyHex = "89194ad1687ffff";

    const walkHexes = [first, second];
    const cycleHexes = [first, cycleOnlyHex, second].sort((a, b) =>
      BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1,
    );
    const firstCycleIdx = cycleHexes.indexOf(first);
    const cycleOnlyIdx = cycleHexes.indexOf(cycleOnlyHex);
    const secondCycleIdx = cycleHexes.indexOf(second);

    // Stations:
    // - 0 ("Barking"):
    //     walk: first (12m), second (6m)
    //     cycle: cycleOnlyHex (8m)
    // - 1 ("Stratford"):
    //     walk: (none)
    //     cycle: first (5m), second (6m)
    // - 2 ("King's Cross St. Pancras"): destination hub
    const cyclesBytes = buildLcmw(
      cycleHexes,
      [0, 1, 3, 3],
      [cycleOnlyIdx, firstCycleIdx, secondCycleIdx],
      [8, 5, 6],
    );

    const bundle: RemoteSnapshotBundle = {
      ...base,
      cyclesBytes,
      cycles: parseH3WalksBinary(cyclesBytes),
      timetable: { ...base.timetable, numStops: 3 },
      walks: {
        header: {
          ...base.walks.header,
          numHexes: 2,
          numStations: 3,
          numEdges: 2,
        },
        hexH3Indices: walkHexes,
        stationEdgeOffsets: new Uint32Array([0, 2, 2, 2]),
        edgeHexIds: new Uint16Array([0, 1]),
        edgeWalkMins: new Uint8Array([12, 6]),
      },
      rents: {
        header: { magic: "LCMR", version: 2, flags: 0, numHexes: 3 },
        hexH3Indices: cycleHexes,
        medianRentGbp: new Uint16Array([1800, 1700, 2100]),
        medianRent1BedGbp: new Uint16Array([1500, 1400, 1800]),
        medianRent2BedGbp: new Uint16Array([2000, 1900, 2300]),
        medianRent3BedGbp: new Uint16Array([2500, 2400, 2800]),
        medianPriceKGbp: new Uint16Array([400, 380, 500]),
        priceSalesCount: new Uint16Array([0, 0, 0]),
        lastSoldDays: new Uint16Array([0, 0, 0]),
      },
    };

    const stopNames = ["Barking", "Stratford", "King's Cross St. Pancras"];
    let loadedCycles = false;
    const router = {
      num_stops: () => 3,
      num_hexes: () => 2,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(() => {
        loadedCycles = true;
      }),
      has_cycles: () => loadedCycles,
      hex_h3_indices_for_access: vi.fn((mode: number) =>
        BigUint64Array.from(
          (mode === 0 ? walkHexes : cycleHexes).map((h) => BigInt(`0x${h}`)),
        ),
      ),
      query_isochrone_with_access: vi.fn(
        (
          _stop: number,
          _dir: number,
          _time: number,
          _mask: number,
          _draws: number,
          _seed: bigint,
          mode: number,
        ) => {
          const n = mode === 0 ? walkHexes.length : cycleHexes.length;
          return {
            num_hexes: n,
            scheduled_mins: Array(n).fill(20),
            p50_mins: Array(n).fill(22),
            p90_mins: Array(n).fill(26),
          };
        },
      ),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    // 1. Walk mode with maxAccessMins=10 excludes first (walk 12m) and keeps second (walk 6m).
    const walkResp = wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "walk",
      maxAccessMins: 10,
    });
    const walkByH3 = new Map(walkResp.cells.map((c) => [c.h3Index, c]));
    expect(walkByH3.get(first)?.nearestStationName).toBeUndefined();
    expect(walkByH3.get(second)?.nearestStationName).toBe("Barking");

    // 2. Cycle mode with maxAccessMins=7 keeps first (5m Stratford) and second (6m Stratford),
    //    and excludes cycleOnlyHex (8m Barking).
    const cycleResp = wasmEngine.computeIsochrone({
      requestId: 2,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "cycle",
      maxAccessMins: 7,
    });
    const cycleByH3 = new Map(cycleResp.cells.map((c) => [c.h3Index, c]));
    expect(cycleByH3.get(first)?.nearestStationName).toBe("Stratford");
    expect(cycleByH3.get(second)?.nearestStationName).toBe("Stratford");
    expect(cycleByH3.get(cycleOnlyHex)?.nearestStationName).toBeUndefined();

    // 3. Both mode with maxAccessMins=10:
    //    - first: walk 12m (>10 excluded), cycle 5m -> Stratford
    //    - cycleOnlyHex: cycle 8m -> Barking
    //    - second: walk 6m vs cycle 6m -> walk wins tie -> Barking
    const bothResp = wasmEngine.computeIsochrone({
      requestId: 3,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "walk,cycle",
      maxAccessMins: 10,
    });
    const bothByH3 = new Map(bothResp.cells.map((c) => [c.h3Index, c]));
    expect(bothByH3.get(first)?.nearestStationName).toBe("Stratford");
    expect(bothByH3.get(cycleOnlyHex)?.nearestStationName).toBe("Barking");
    expect(bothByH3.get(second)?.nearestStationName).toBe("Barking");

    const shortlist = buildTopAreasShortlist(bothResp.cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
    });
    expect(shortlist.map((item) => item.stationName).sort()).toEqual([
      "Barking",
      "Stratford",
    ]);
  });

  describe("with walking data that reaches 45 minutes", () => {
    const pinNear = (h3Index: string, label: string) => {
      const [lat, lng] = cellToLatLng(h3Index);
      return { lat, lng, label };
    };
    function makeEngine(dataLimit: number, cycleHexes: readonly string[] = []) {
      // Each row contains the walks from Farringdon or King's Cross, in H3 order.
      const walksBytes =
        dataLimit === 30
          ? buildLcmw([first, walkAlternativeHex], [0, 1, 2], [0, 1], [12, 22])
          : buildLcmw(
              [first, walkAlternativeHex, farringdonHex, second],
              [0, 4, 8],
              [0, 1, 2, 3, 0, 1, 2, 3],
              [12, 33, 40, 38, 41, 22, 44, 31],
            );
      const walks = parseH3WalksBinary(walksBytes);
      const cyclesBytes = cycleHexes.length
        ? buildLcmw([...cycleHexes].sort(), [0, 2, 4], [0, 1, 0, 1], [15, 15, 15, 15])
        : buildLcmw([], [0, 0, 0], [], []);
      const cycles = parseH3WalksBinary(cyclesBytes);
      const union = [...new Set([...walks.hexH3Indices, ...cycles.hexH3Indices])].sort();
      const hexesFor = (mode: number) =>
        [walks.hexH3Indices, cycles.hexH3Indices, union][mode]!;
      const totals = (stop: number, mode: number, max: number) => {
        const out = new Map<string, { mins: number; stop: number; access: number }>();
        for (const t of mode === 0 ? [walks] : mode === 1 ? [cycles] : [walks, cycles]) {
          for (const from of [0, 1]) {
            for (
              let i = t.stationEdgeOffsets[from]!;
              i < t.stationEdgeOffsets[from + 1]!;
              i++
            ) {
              const access = t.edgeWalkMins[i]!;
              const h = t.hexH3Indices[t.edgeHexIds[i]!]!;
              const mins = access + (from === stop ? 0 : 9);
              if (access <= max && mins < (out.get(h)?.mins ?? Infinity)) {
                out.set(h, { mins, stop: from, access });
              }
            }
          }
        }
        return out;
      };
      const names = ["Farringdon", "King's Cross St. Pancras"];
      const router = {
        num_stops: () => 2,
        num_hexes: () => walks.hexH3Indices.length,
        stop_name: (id: number) => names[id],
        load_walks: vi.fn(),
        load_cycles: () => undefined,
        has_cycles: () => cycleHexes.length > 0,
        hex_h3_indices_for_access: (mode: number) =>
          hexesFor(mode).map((h) => BigInt(`0x${h}`)),
        query_isochrone_with_access: (...args: unknown[]) => {
          const [stop, mode, max] = [args[0], args[6], args[7]] as number[];
          const best = totals(stop!, mode!, max!);
          const mins = hexesFor(mode!).map((h) => best.get(h)?.mins ?? 65535);
          return {
            num_hexes: mins.length,
            scheduled_mins: mins,
            p50_mins: mins,
            p90_mins: mins,
          };
        },
        explain_hex_with_access: (...args: unknown[]) => {
          const [hex, stop, mode, max] = [args[0], args[1], args[7], args[8]] as number[];
          const h = hexesFor(mode!)[hex!]!;
          const best = totals(stop!, mode!, max!).get(h);
          const mins = best?.mins ?? 65535;
          return {
            hex_index: hex!,
            h3_index: `0x${h}`,
            best_station_name: best && names[best.stop],
            walk_mins: best?.access,
            scheduled_mins: mins,
            p50_mins: mins,
            p90_mins: mins,
            legs: [],
          };
        },
      };
      return new WasmEngine(
        {
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router },
        },
        {
          ...makeMockBundle(),
          walksBytes,
          walks,
          ...(cycleHexes.length ? { cyclesBytes, cycles } : {}),
        },
      );
    }

    const query = (
      engine: WasmEngine,
      pinA: typeof kingsCrossPin | ReturnType<typeof pinNear>,
      maxAccessMins?: number,
      accessMode: "walk" | "cycle" | "walk,cycle" = "walk",
    ) => {
      const { computeMs: _, ...response } = engine.computeIsochrone({
        requestId: 1,
        mode: "p90",
        trip: "morning",
        pinA,
        pinB: null,
        maxCutoffMins: 60,
        accessMode,
        maxAccessMins,
      });
      const explanations = response.cells.map((cell) =>
        engine.explainHex(
          cell.h3Index,
          "p90",
          "morning",
          pinA,
          null,
          undefined,
          accessMode,
          maxAccessMins,
        ),
      );
      return { response, explanations };
    };

    it("returns the same map and inspector at up to 30 minutes as 30-minute data", () => {
      const pins = [
        kingsCrossPin,
        pinNear(first, "Office"),
        pinNear(walkAlternativeHex, "Studio"),
      ];
      for (const cycleHexes of [[], [second, farringdonHex]]) {
        const today = makeEngine(30, cycleHexes);
        const longer = makeEngine(45, cycleHexes);
        for (const pin of pins) {
          for (const mode of cycleHexes.length
            ? (["walk", "cycle", "walk,cycle"] as const)
            : (["walk"] as const)) {
            for (const mins of [undefined, 30, 10]) {
              expect(query(longer, pin, mins, mode)).toEqual(query(today, pin, mins, mode));
            }
          }
        }
      }
    });

    it("keeps a dropped workplace within 30 minutes of a station at any walking limit", () => {
      const engine = makeEngine(45);
      const office = pinNear(second, "Remote office");
      expect(() => query(engine, office, 30)).toThrow(/within a 30-minute walk of/);
      expect(() => query(engine, office, 45)).toThrow(/within a 30-minute walk of/);
      const estate = { lat: 51.4, lng: -1.2, label: "Business park" };
      expect(() => query(engine, estate, 30)).toThrow(/doesn't cover Business park/);
    });

    it("adds areas and direct walks only up to the chosen limit", () => {
      const engine = makeEngine(45);
      const cells = (mins: number) =>
        new Map(query(engine, kingsCrossPin, mins).response.cells.map((c) => [c.h3Index, c]));
      expect([...cells(30).keys()].sort()).toEqual([first, walkAlternativeHex].sort());
      expect(cells(35).has(second)).toBe(true);
      expect(cells(35).has(farringdonHex)).toBe(false);
      expect(cells(45).size).toBe(4);
      expect(cells(45).get(second)?.p90Mins).toBe(31);
      expect(cells(45).get(second)?.nearestStationMins).toBe(31);

      // A 45-minute limit also covers walking the whole way to work.
      const [lat, lng] = cellToLatLng(first);
      const office = { ...kingsCrossPin, lat: lat + 0.023, lng };
      const direct = estimateDirectWalkMins(lat, lng, office.lat, office.lng);
      expect(direct).toBeGreaterThan(35);
      expect(direct).toBeLessThan(45);
      const at = (mins: number) => {
        const { response, explanations } = query(engine, office, mins);
        const i = response.cells.findIndex((c) => c.h3Index === first);
        return { total: response.cells[i]!.p90Mins, exp: explanations[i]! };
      };
      expect(at(30).exp.directWalkMins).toBeUndefined();
      expect(at(45).exp.directWalkMins).toBe(direct);
    });
  });

  it("falls back to the unconstrained nearest walk station for direct-walk WASM cells beyond maxAccessMins", () => {
    const base = makeMockBundle();
    // farringdonHex is ~30 min walk from King's Cross (within DIRECT_WALK_CAP_MINS);
    // first is ~68 min walk from King's Cross (beyond DIRECT_WALK_CAP_MINS).
    const sortedHexes = [first, farringdonHex].sort((a, b) =>
      BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1,
    );
    const firstIdx = sortedHexes.indexOf(first);
    const farringdonIdx = sortedHexes.indexOf(farringdonHex);

    const bundle: RemoteSnapshotBundle = {
      ...base,
      timetable: { ...base.timetable, numStops: 2 },
      walks: {
        header: {
          ...base.walks.header,
          numHexes: 2,
          numStations: 2,
          numEdges: 2,
        },
        hexH3Indices: sortedHexes,
        stationEdgeOffsets: new Uint32Array([0, 2, 2]),
        edgeHexIds: new Uint16Array([firstIdx, farringdonIdx]),
        // Both walk edges exceed maxAccessMins=5.
        edgeWalkMins: new Uint8Array([12, 10]),
      },
      rents: {
        header: { magic: "LCMR", version: 2, flags: 0, numHexes: 2 },
        hexH3Indices: sortedHexes,
        medianRentGbp: new Uint16Array([1800, 2400]),
        medianRent1BedGbp: new Uint16Array([1500, 1950]),
        medianRent2BedGbp: new Uint16Array([2000, 2600]),
        medianRent3BedGbp: new Uint16Array([2500, 3200]),
        medianPriceKGbp: new Uint16Array([400, 620]),
        priceSalesCount: new Uint16Array([0, 0]),
        lastSoldDays: new Uint16Array([0, 0]),
      },
    };

    const stopNames = ["Farringdon", "King's Cross St. Pancras"];
    // Router returns unreachable (65535) for all cells because both walk edges exceed maxAccessMins=5.
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from(sortedHexes.map((h) => BigInt(`0x${h}`))),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 2,
        scheduled_mins: [65535, 65535],
        p50_mins: [65535, 65535],
        p90_mins: [65535, 65535],
      })),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const response = wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "walk",
      maxAccessMins: 5,
    });

    const byH3 = new Map(response.cells.map((c) => [c.h3Index, c]));
    const farringdonCell = byH3.get(farringdonHex)!;
    const distantCell = byH3.get(first)!;

    // Direct walk rescues farringdonHex even though its 10m station walk exceeds maxAccessMins=5,
    // so it falls back to its unconstrained nearest walk station ("Farringdon").
    expect(farringdonCell.p90Mins).toBeLessThanOrEqual(30);
    expect(farringdonCell.nearestStationId).toBe("0");
    expect(farringdonCell.nearestStationName).toBe("Farringdon");

    // Distant unreachable cell stays unreachable and omits nearest station metadata.
    expect(distantCell.p90Mins).toBeNull();
    expect(distantCell.nearestStationId).toBeUndefined();
    expect(distantCell.nearestStationName).toBeUndefined();

    const shortlist = buildTopAreasShortlist(response.cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "commute",
    });
    expect(shortlist).toHaveLength(1);
    expect(shortlist[0]).toMatchObject({
      hexId: farringdonHex,
      stationId: "0",
      stationName: "Farringdon",
      rentGbp: 1950,
    });
  });

  it("only applies the direct-walk nearest-station fallback in couple mode when both pins are within DIRECT_WALK_CAP_MINS", () => {
    const base = makeMockBundle();
    const canaryWharfPin = hubToPinInput(getOfficeHub("canary_wharf"));
    const bankPin = hubToPinInput(getOfficeHub("bank_monument"));
    const [farringdonLat, farringdonLng] = cellToLatLng(farringdonHex);

    // Sanity-check geometry: farringdonHex is within 30m walk of King's Cross
    // and Bank, but well beyond 30m walk of Canary Wharf.
    expect(
      estimateDirectWalkMins(
        farringdonLat,
        farringdonLng,
        kingsCrossPin.lat,
        kingsCrossPin.lng,
      ),
    ).toBeLessThanOrEqual(30);
    expect(
      estimateDirectWalkMins(
        farringdonLat,
        farringdonLng,
        bankPin.lat,
        bankPin.lng,
      ),
    ).toBeLessThanOrEqual(30);
    expect(
      estimateDirectWalkMins(
        farringdonLat,
        farringdonLng,
        canaryWharfPin.lat,
        canaryWharfPin.lng,
      ),
    ).toBeGreaterThan(30);

    const bundle: RemoteSnapshotBundle = {
      ...base,
      timetable: { ...base.timetable, numStops: 4 },
      walks: {
        header: {
          ...base.walks.header,
          numHexes: 1,
          numStations: 4,
          numEdges: 1,
        },
        hexH3Indices: [farringdonHex],
        stationEdgeOffsets: new Uint32Array([0, 1, 1, 1, 1]),
        edgeHexIds: new Uint16Array([0]),
        // 10m walk exceeds maxAccessMins=5 so normal nearestStation returns empty.
        edgeWalkMins: new Uint8Array([10]),
      },
      rents: {
        header: { magic: "LCMR", version: 2, flags: 0, numHexes: 1 },
        hexH3Indices: [farringdonHex],
        medianRentGbp: new Uint16Array([2400]),
        medianRent1BedGbp: new Uint16Array([1950]),
        medianRent2BedGbp: new Uint16Array([2600]),
        medianRent3BedGbp: new Uint16Array([3200]),
        medianPriceKGbp: new Uint16Array([620]),
        priceSalesCount: new Uint16Array([0]),
        lastSoldDays: new Uint16Array([0]),
      },
    };

    const stopNames = [
      "Farringdon",
      "King's Cross St. Pancras",
      "Canary Wharf",
      "Bank",
    ];
    // Router returns unreachable (65535) because the station walk exceeds maxAccessMins=5.
    const router = {
      num_stops: () => 4,
      num_hexes: () => 1,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${farringdonHex}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 1,
        scheduled_mins: [65535],
        p50_mins: [65535],
        p90_mins: [65535],
      })),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    // Pin A (King's Cross) within cap, Pin B (Canary Wharf) outside cap ->
    // fallback must NOT fire.
    const oneWithinResp = wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: canaryWharfPin,
      maxCutoffMins: 60,
      accessMode: "walk",
      maxAccessMins: 5,
    });
    expect(oneWithinResp.cells).toHaveLength(1);
    expect(oneWithinResp.cells[0]!.p90Mins).toBeNull();
    expect(oneWithinResp.cells[0]!.nearestStationId).toBeUndefined();
    expect(oneWithinResp.cells[0]!.nearestStationName).toBeUndefined();

    // Both Pin A (King's Cross) and Pin B (Bank) within cap ->
    // fallback DOES fire.
    const bothWithinResp = wasmEngine.computeIsochrone({
      requestId: 2,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: bankPin,
      maxCutoffMins: 60,
      accessMode: "walk",
      maxAccessMins: 5,
    });
    expect(bothWithinResp.cells).toHaveLength(1);
    expect(bothWithinResp.cells[0]!.p90Mins).toBeLessThanOrEqual(30);
    expect(bothWithinResp.cells[0]!.nearestStationId).toBe("0");
    expect(bothWithinResp.cells[0]!.nearestStationName).toBe("Farringdon");
  });

  it("falls back to nearestCycle for direct-walk cycle-only WASM cells absent from walks beyond maxAccessMins", () => {
    const base = makeMockBundle();

    // Keep farringdonHex (within DIRECT_WALK_CAP_MINS of King's Cross) and
    // first (beyond DIRECT_WALK_CAP_MINS) absent from walks, and present only
    // in cycles with 10-minute cycle edges exceeding maxAccessMins=5.
    const walkHexes = [second];
    const cycleHexes = [first, farringdonHex].sort((a, b) =>
      BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1,
    );
    const bothHexes = [first, farringdonHex, second].sort((a, b) =>
      BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1,
    );
    const firstCycleIdx = cycleHexes.indexOf(first);
    const farringdonCycleIdx = cycleHexes.indexOf(farringdonHex);

    const cyclesBytes = buildLcmw(
      cycleHexes,
      [0, 2, 2],
      [firstCycleIdx, farringdonCycleIdx],
      [10, 10],
    );

    const bundle: RemoteSnapshotBundle = {
      ...base,
      cyclesBytes,
      cycles: parseH3WalksBinary(cyclesBytes),
      timetable: { ...base.timetable, numStops: 2 },
      walks: {
        header: {
          ...base.walks.header,
          numHexes: 1,
          numStations: 2,
          numEdges: 1,
        },
        hexH3Indices: walkHexes,
        stationEdgeOffsets: new Uint32Array([0, 0, 1]),
        edgeHexIds: new Uint16Array([0]),
        edgeWalkMins: new Uint8Array([4]),
      },
      rents: {
        header: { magic: "LCMR", version: 2, flags: 0, numHexes: 2 },
        hexH3Indices: cycleHexes,
        medianRentGbp: new Uint16Array([1800, 2400]),
        medianRent1BedGbp: new Uint16Array([1500, 1950]),
        medianRent2BedGbp: new Uint16Array([2000, 2600]),
        medianRent3BedGbp: new Uint16Array([2500, 3200]),
        medianPriceKGbp: new Uint16Array([400, 620]),
        priceSalesCount: new Uint16Array([0, 0]),
        lastSoldDays: new Uint16Array([0, 0]),
      },
    };

    const stopNames = ["Farringdon", "King's Cross St. Pancras"];
    let loadedCycles = false;
    const hexesForMode = (mode: number) =>
      mode === 0 ? walkHexes : mode === 1 ? cycleHexes : bothHexes;
    const router = {
      num_stops: () => 2,
      num_hexes: () => walkHexes.length,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(() => {
        loadedCycles = true;
      }),
      has_cycles: () => loadedCycles,
      hex_h3_indices_for_access: vi.fn((mode: number) =>
        BigUint64Array.from(hexesForMode(mode).map((h) => BigInt(`0x${h}`))),
      ),
      // Router returns unreachable (65535) for all cells because both cycle
      // edges exceed maxAccessMins=5.
      query_isochrone_with_access: vi.fn(
        (
          _stop: number,
          _dir: number,
          _time: number,
          _mask: number,
          _draws: number,
          _seed: bigint,
          mode: number,
        ) => {
          const n = hexesForMode(mode).length;
          return {
            num_hexes: n,
            scheduled_mins: Array(n).fill(65535),
            p50_mins: Array(n).fill(65535),
            p90_mins: Array(n).fill(65535),
          };
        },
      ),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    for (const accessMode of ["cycle", "walk,cycle"] as const) {
      const response = wasmEngine.computeIsochrone({
        requestId: accessMode === "cycle" ? 1 : 2,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
        accessMode,
        maxAccessMins: 5,
      });

      const byH3 = new Map(response.cells.map((c) => [c.h3Index, c]));
      const farringdonCell = byH3.get(farringdonHex)!;
      const distantCell = byH3.get(first)!;

      // farringdonHex has no walk entry, so direct-walk rescue populates
      // nearest station metadata via the nearestCycle fallback branch.
      expect(farringdonCell.p90Mins).toBeLessThanOrEqual(30);
      expect(farringdonCell.nearestStationId).toBe("0");
      expect(farringdonCell.nearestStationName).toBe("Farringdon");

      // Distant cycle-only hex stays unreachable with no nearest station.
      expect(distantCell.p90Mins).toBeNull();
      expect(distantCell.nearestStationId).toBeUndefined();
      expect(distantCell.nearestStationName).toBeUndefined();
    }
  });

  it("boots railEngine immediately, loads busEngine asynchronously with fewer draws, and routes by includeBuses", async () => {
    const busOnlyHex = "89194e699d7ffff";
    const railBundle: RemoteSnapshotBundle = {
      ...makeMockBundle(),
      manifest: {
        schemaVersion: 1,
        snapshotId: "2026-12-29",
        builtAtUtc: "2026-12-29T00:00:00Z",
        modes: [
          "Tube",
          "DLR",
          "Overground",
          "Elizabeth line",
          "National Rail",
          "Bus",
        ],
        coverageNote: "Greater London rail and buses",
        stations: 2,
        hexes: 2,
        delayProfiles: 14,
        hasBuses: true,
      },
    };
    const busBundle: RemoteBusSnapshotBundle = {
      timetableBytes: new Uint8Array(40),
      walksBytes: new Uint8Array(48),
      timetable: {
        ...railBundle.timetable,
        numStops: 4,
      },
      walks: {
        header: {
          magic: "LCMW",
          version: 1,
          flags: 0,
          numHexes: 3,
          numStations: 3,
          numEdges: 4,
        },
        hexH3Indices: [first, second, busOnlyHex],
        stationEdgeOffsets: new Uint32Array([0, 2, 3, 4]),
        edgeHexIds: new Uint16Array([0, 1, 1, 2]),
        edgeWalkMins: new Uint8Array([4, 4, 7, 3]),
      },
    };

    const railRouter = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn((..._args: unknown[]) => ({
        num_hexes: 2,
        scheduled_mins: [30, 15],
        p50_mins: [32, 18],
        p90_mins: [40, 25],
      })),
      explain_hex_with_access: vi.fn((id: number, ..._rest: unknown[]) => ({
        hex_index: BigInt(id),
        h3_index: BigInt(`0x${second}`),
        best_station_name: "Canary Wharf",
        walk_mins: 4,
        scheduled_mins: 15,
        p50_mins: 18,
        p90_mins: 25,
        dominant_risk: risk("Rail risk"),
        legs: [
          {
            kind: "Transit" as const,
            route_name: "Jubilee Line",
            mode: "Tube" as const,
            from_stop_id: 0,
            from_stop_name: "Canary Wharf",
            to_stop_id: 1,
            to_stop_name: "King's Cross St. Pancras",
            duration_mins: 11,
            p_cancel_bps: 50,
            p90_delay_s: 120,
          },
        ],
      })),
    };

    const busRouter = {
      num_stops: () => 4,
      num_hexes: () => 3,
      stop_name: (id: number) =>
        [
          "Canary Wharf",
          "King's Cross St. Pancras",
          "Dalston Junction (Bus)",
          "Dalston Junction",
        ][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([
          BigInt(`0x${first}`),
          BigInt(`0x${second}`),
          BigInt(`0x${busOnlyHex}`),
        ]),
      ),
      query_isochrone_with_access: vi.fn((..._args: unknown[]) => ({
        num_hexes: 3,
        scheduled_mins: [28, 14, 22],
        p50_mins: [30, 16, 25],
        p90_mins: [36, 21, 31],
      })),
      explain_hex_with_access: vi.fn((id: number, ..._rest: unknown[]) => ({
        hex_index: BigInt(id),
        h3_index: BigInt(`0x${busOnlyHex}`),
        best_station_name: "Dalston Junction (Bus)",
        walk_mins: 3,
        scheduled_mins: 22,
        p50_mins: 25,
        p90_mins: 31,
        dominant_risk: risk("Bus congestion risk"),
        legs: [
          {
            kind: "Transit" as const,
            route_name: "Bus 38",
            mode: "Bus" as const,
            from_stop_id: 2,
            from_stop_name: "Dalston Junction (Bus)",
            to_stop_id: 1,
            to_stop_name: "King's Cross St. Pancras",
            duration_mins: 15,
            p_cancel_bps: 200,
            p90_delay_s: 360,
          },
          {
            kind: "Transfer" as const,
            from_stop_id: 3,
            from_stop_name: "Dalston Junction",
            to_stop_id: 2,
            to_stop_name: "Dalston Junction (Bus)",
            duration_mins: 2,
            p_cancel_bps: 0,
            p90_delay_s: 0,
          },
        ],
      })),
    };

    let resolveBusLoad!: (bundle: RemoteBusSnapshotBundle) => void;
    const busLoadPromise = new Promise<RemoteBusSnapshotBundle>((resolve) => {
      resolveBusLoad = resolve;
    });

    const fromSnapshots = vi
      .fn()
      .mockReturnValueOnce(railRouter)
      .mockReturnValueOnce(busRouter);

    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => railBundle,
      loadBusSnapshots: () => busLoadPromise,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: fromSnapshots },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });

    // INIT_READY fires immediately with hasBuses: true before buses finish loading.
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: "INIT_READY",
      requestId: 1,
      engineSource: "wasm",
      hasBuses: true,
    });

    // Queries before BUSES_READY use railEngine with its own number of draws.
    const kingsCross = hubToPinInput(getOfficeHub("kings_cross"));
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: kingsCross,
        pinB: null,
        maxCutoffMins: 60,
        includeBuses: true,
      },
    });
    expect(railRouter.query_isochrone_with_access).toHaveBeenCalled();
    expect(railRouter.query_isochrone_with_access.mock.calls[0]?.[4]).toBe(DEFAULT_WASM_NUM_DRAWS);
    expect(busRouter.query_isochrone_with_access).not.toHaveBeenCalled();

    // Complete background bus load and wait for microtasks.
    resolveBusLoad(busBundle);
    await Promise.resolve();
    await Promise.resolve();

    expect(messages.at(-1)).toEqual({
      type: "BUSES_READY",
      available: true,
    });

    // With includeBuses: true (or omitted), queries route to busEngine with fewer draws.
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 3,
        mode: "p90",
        trip: "morning",
        pinA: kingsCross,
        pinB: null,
        maxCutoffMins: 60,
      },
    });
    expect(busRouter.query_isochrone_with_access).toHaveBeenCalled();
    expect(busRouter.query_isochrone_with_access.mock.calls[0]?.[4]).toBe(BUS_WASM_NUM_DRAWS);
    const busIso = messages.at(-1);
    expect(busIso?.type).toBe("ISOCHRONE_RESULT");
    if (busIso?.type === "ISOCHRONE_RESULT") {
      expect(busIso.payload.cells.map((c) => c.h3Index)).toContain(busOnlyHex);
    }

    // EXPLAIN_HEX uses busEngine with fewer draws, maps Bus -> "bus", and keeps "(Bus)" stop coords/labels.
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 4,
      h3Index: busOnlyHex,
      mode: "p90",
      trip: "morning",
      pinA: kingsCross,
      pinB: null,
      includeBuses: true,
    });
    expect(busRouter.explain_hex_with_access.mock.calls[0]?.[5]).toBe(BUS_WASM_NUM_DRAWS);
    const busExplain = messages.at(-1);
    expect(busExplain?.type).toBe("EXPLAIN_RESULT");
    if (busExplain?.type === "EXPLAIN_RESULT") {
      expect(busExplain.explanation.bestStationName).toBe(
        "Dalston Junction (Bus)",
      );
      expect(busExplain.explanation.legs[0]?.mode).toBe("bus");
      expect(busExplain.explanation.legs[0]?.fromCoords).toBeDefined();
      expect(busExplain.explanation.legs[1]?.routeName).toBe("Transfer");
    }

    // With includeBuses: false, queries continue to use railEngine.
    const railCallsBefore = railRouter.query_isochrone_with_access.mock.calls.length;
    const busCallsBefore = busRouter.query_isochrone_with_access.mock.calls.length;
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 5,
        mode: "p90",
        trip: "morning",
        pinA: kingsCross,
        pinB: null,
        maxCutoffMins: 60,
        includeBuses: false,
      },
    });
    expect(railRouter.query_isochrone_with_access.mock.calls.length).toBe(
      railCallsBefore,
    );
    expect(busRouter.query_isochrone_with_access.mock.calls.length).toBe(
      busCallsBefore,
    );
    const railAgain = messages.at(-1);
    expect(railAgain?.type).toBe("ISOCHRONE_RESULT");
    if (railAgain?.type === "ISOCHRONE_RESULT") {
      expect(railAgain.payload.cells.map((c) => c.h3Index)).not.toContain(
        busOnlyHex,
      );
    }

    const railExplainCallsBefore =
      railRouter.explain_hex_with_access.mock.calls.length;
    const busExplainCallsBefore =
      busRouter.explain_hex_with_access.mock.calls.length;
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 6,
      h3Index: second,
      mode: "p90",
      trip: "morning",
      pinA: kingsCross,
      pinB: null,
      includeBuses: false,
    });
    expect(railRouter.explain_hex_with_access.mock.calls.length).toBe(
      railExplainCallsBefore + 1,
    );
    expect(railRouter.explain_hex_with_access.mock.calls[0]?.[5]).toBe(DEFAULT_WASM_NUM_DRAWS);
    expect(busRouter.explain_hex_with_access.mock.calls.length).toBe(
      busExplainCallsBefore,
    );
    const railExplain = messages.at(-1);
    expect(railExplain?.type).toBe("EXPLAIN_RESULT");
    if (railExplain?.type === "EXPLAIN_RESULT") {
      expect(railExplain.explanation.bestStationName).toBe("Canary Wharf");
      expect(railExplain.explanation.legs[0]?.mode).toBe("tube");
    }

    // Quick trips finish on whichever engine they started with.
    const [lat, lng] = cellToLatLng(second);
    for (const includeBuses of [true, false]) {
      await handler({
        ...{ type: "QUICK_TRIPS", requestId: 7, h3Indexes: [second] },
        ...{ accessMode: "walk", maxAccessMins: 30, includeBuses },
        places: [{ lat, lng, label: "Gym" }],
      });
      expect(messages.pop()?.type).toBe("QUICK_TRIPS_RESULT");
    }
  });

  it("emits BUSES_READY(false) without disturbing railEngine when background bus load fails", async () => {
    const railBundle: RemoteSnapshotBundle = {
      ...makeMockBundle(),
      manifest: {
        schemaVersion: 1,
        snapshotId: "2026-12-29",
        builtAtUtc: "2026-12-29T00:00:00Z",
        modes: ["Tube"],
        coverageNote: "Tube",
        stations: 2,
        hexes: 2,
        delayProfiles: 14,
        hasBuses: true,
      },
    };
    const railRouter = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn((..._args: unknown[]) => ({
        num_hexes: 2,
        scheduled_mins: [30, 15],
        p50_mins: [32, 18],
        p90_mins: [40, 25],
      })),
      explain_hex_with_access: vi.fn(),
    };

    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => railBundle,
      loadBusSnapshots: async () => {
        throw new Error("HTTP 500 bus snapshot failed");
      },
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => railRouter },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(messages[0]).toMatchObject({
      type: "INIT_READY",
      engineSource: "wasm",
      hasBuses: true,
    });
    expect(messages[1]).toEqual({
      type: "BUSES_READY",
      available: false,
    });

    // railEngine remains completely healthy after bus failure.
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: hubToPinInput(getOfficeHub("kings_cross")),
        pinB: null,
        maxCutoffMins: 60,
        includeBuses: true,
      },
    });
    expect(messages[2]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        requestId: 2,
        engineSource: "wasm",
      },
    });
  });

  it("ignores stale in-flight bus snapshot loads when a newer INIT runs", async () => {
    const railBundle: RemoteSnapshotBundle = {
      ...makeMockBundle(),
      manifest: {
        schemaVersion: 1,
        snapshotId: "2026-12-29",
        builtAtUtc: "2026-12-29T00:00:00Z",
        modes: ["Tube"],
        coverageNote: "Tube",
        stations: 2,
        hexes: 2,
        delayProfiles: 14,
        hasBuses: true,
      },
    };
    const busBundle: RemoteBusSnapshotBundle = {
      timetableBytes: new Uint8Array(40),
      walksBytes: new Uint8Array(48),
      timetable: { ...railBundle.timetable, numStops: 2 },
      walks: railBundle.walks,
    };

    const railRouter = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn((..._args: unknown[]) => ({
        num_hexes: 2,
        scheduled_mins: [30, 15],
        p50_mins: [32, 18],
        p90_mins: [40, 25],
      })),
      explain_hex_with_access: vi.fn(),
    };

    let resolveStaleBus!: (bundle: RemoteBusSnapshotBundle) => void;
    const staleBusPromise = new Promise<RemoteBusSnapshotBundle>((resolve) => {
      resolveStaleBus = resolve;
    });

    const fromSnapshots = vi.fn(() => railRouter);
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => railBundle,
      loadBusSnapshots: () => staleBusPromise,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: fromSnapshots },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });

    // Run a second INIT (demo mode) while the first INIT's bus load is still pending.
    await handler({
      type: "INIT",
      requestId: 2,
      config: {},
    });

    // Resolve the stale bus load; it must be ignored completely.
    resolveStaleBus(busBundle);
    await Promise.resolve();
    await Promise.resolve();

    expect(messages.filter((m) => m.type === "BUSES_READY")).toHaveLength(0);
    expect(fromSnapshots).toHaveBeenCalledTimes(1);
  });

  it("queries both nearest rail and closer bus stops for non-hub pins without regressing rail commutes", () => {
    const busOnlyHex = "89194e699d7ffff";
    const busFasterHex = "89194ada0cfffff";
    const walkTieBreakHex = "89194ad2387ffff";
    const scheduledTieBreakHex = "89194ad11c7ffff";
    const hexes = [
      first,
      second,
      busOnlyHex,
      busFasterHex,
      walkTieBreakHex,
      scheduledTieBreakHex,
    ];
    const baseBundle = makeMockBundle();
    // On `first`, rail stop 0 ("Canary Wharf") is an 8m walk while bus stop 2
    // ("Westferry Road (Bus)") is a 2m walk.
    const bundle: RemoteSnapshotBundle = {
      ...baseBundle,
      timetable: { ...baseBundle.timetable, numStops: 3 },
      walks: {
        header: {
          magic: "LCMW",
          version: 1,
          flags: 0,
          numHexes: hexes.length,
          numStations: 3,
          numEdges: 5,
        },
        hexH3Indices: hexes,
        stationEdgeOffsets: new Uint32Array([0, 2, 3, 5]),
        edgeHexIds: new Uint16Array([0, 1, 1, 0, 2]),
        edgeWalkMins: new Uint8Array([8, 4, 7, 2, 3]),
      },
    };

    const stopNames = [
      "Canary Wharf",
      "King's Cross St. Pancras",
      "Westferry Road (Bus)",
    ];
    const router = {
      num_stops: () => 3,
      num_hexes: () => hexes.length,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from(hexes.map((h3) => BigInt(`0x${h3}`))),
      ),
      query_isochrone_with_access: vi.fn((stop: number) => {
        if (stop === 0) {
          // Rail target (snapWalkMins = 8):
          // - `second`: faster than bus (12+8=20, 14+8=22, 18+8=26)
          // - `busOnlyHex`: unreachable
          // - `busFasterHex`: reachable but slower than bus (24+8=32, 28+8=36, 32+8=40)
          // - `walkTieBreakHex`: ties bus on both p90 (26+8=34) and scheduled (22+8=30)
          // - `scheduledTieBreakHex`: ties bus on p90 (26+8=34), faster scheduled (20+8=28)
          return {
            num_hexes: hexes.length,
            scheduled_mins: [10, 12, 65535, 24, 22, 20],
            p50_mins: [10, 14, 65535, 28, 24, 24],
            p90_mins: [10, 18, 65535, 32, 26, 26],
          };
        }
        if (stop === 2) {
          // Bus target (snapWalkMins = 2):
          // - `second`: slower than rail (30+2=32, 33+2=35, 40+2=42)
          // - `busOnlyHex`: reachable (20+2=22, 22+2=24, 28+2=30)
          // - `busFasterHex`: faster than rail (17+2=19, 20+2=22, 23+2=25)
          // - `walkTieBreakHex`: ties rail on p90 (32+2=34) and scheduled (28+2=30), shorter office walk
          // - `scheduledTieBreakHex`: ties rail on p90 (32+2=34), slower scheduled (28+2=30)
          return {
            num_hexes: hexes.length,
            scheduled_mins: [5, 30, 20, 17, 28, 28],
            p50_mins: [5, 33, 22, 20, 30, 30],
            p90_mins: [5, 40, 28, 23, 32, 32],
          };
        }
        // Preset hub stop 1 ("King's Cross St. Pancras", snapWalkMins = 0).
        return {
          num_hexes: hexes.length,
          scheduled_mins: [18, 16, 25, 26, 27, 29],
          p50_mins: [20, 18, 28, 29, 30, 31],
          p90_mins: [24, 21, 34, 35, 36, 37],
        };
      }),
      explain_hex_with_access: vi.fn((hexId: number, stop: number) => {
        const h3 = hexes[hexId]!;
        if (stop === 0) {
          if (hexId === 1) {
            return {
              hex_index: BigInt(hexId),
              h3_index: BigInt(`0x${h3}`),
              best_station_name: "Stratford",
              walk_mins: 4,
              scheduled_mins: 12,
              p50_mins: 14,
              p90_mins: 18,
              dominant_risk: risk("Rail risk"),
              legs: [
                {
                  kind: "Transit" as const,
                  route_name: "Jubilee Line",
                  mode: "Tube" as const,
                  from_stop_id: 1,
                  from_stop_name: "Stratford",
                  to_stop_id: 0,
                  to_stop_name: "Canary Wharf",
                  duration_mins: 8,
                  p_cancel_bps: 30,
                  p90_delay_s: 120,
                },
              ],
            };
          }
          if (hexId === 3) {
            return {
              hex_index: BigInt(hexId),
              h3_index: BigInt(`0x${h3}`),
              best_station_name: "Hammersmith",
              walk_mins: 5,
              scheduled_mins: 24,
              p50_mins: 28,
              p90_mins: 32,
              dominant_risk: risk("Slower rail risk"),
              legs: [
                {
                  kind: "Transit" as const,
                  route_name: "District Line",
                  mode: "Tube" as const,
                  from_stop_id: 1,
                  from_stop_name: "Hammersmith",
                  to_stop_id: 0,
                  to_stop_name: "Canary Wharf",
                  duration_mins: 19,
                  p_cancel_bps: 40,
                  p90_delay_s: 180,
                },
              ],
            };
          }
          if (hexId === 4 || hexId === 5) {
            return {
              hex_index: BigInt(hexId),
              h3_index: BigInt(`0x${h3}`),
              best_station_name: "Greenwich",
              walk_mins: 5,
              scheduled_mins: hexId === 4 ? 22 : 20,
              p50_mins: 24,
              p90_mins: 26,
              dominant_risk: risk("Tie-break rail risk"),
              legs: [
                {
                  kind: "Transit" as const,
                  route_name: "DLR",
                  mode: "Dlr" as const,
                  from_stop_id: 1,
                  from_stop_name: "Greenwich",
                  to_stop_id: 0,
                  to_stop_name: "Canary Wharf",
                  duration_mins: 19,
                  p_cancel_bps: 35,
                  p90_delay_s: 120,
                },
              ],
            };
          }
          return {
            hex_index: BigInt(hexId),
            h3_index: BigInt(`0x${h3}`),
            scheduled_mins: 65535,
            p50_mins: 65535,
            p90_mins: 65535,
            legs: [],
          };
        }
        if (stop === 2) {
          if (hexId === 1) {
            return {
              hex_index: BigInt(hexId),
              h3_index: BigInt(`0x${h3}`),
              best_station_name: "Mile End (Bus)",
              walk_mins: 3,
              scheduled_mins: 30,
              p50_mins: 33,
              p90_mins: 40,
              dominant_risk: risk("Bus risk"),
              legs: [
                {
                  kind: "Transit" as const,
                  route_name: "Bus D7",
                  mode: "Bus" as const,
                  from_stop_id: 2,
                  from_stop_name: "Mile End (Bus)",
                  to_stop_id: 2,
                  to_stop_name: "Westferry Road (Bus)",
                  duration_mins: 25,
                  p_cancel_bps: 200,
                  p90_delay_s: 360,
                },
              ],
            };
          }
          if (hexId === 3) {
            return {
              hex_index: BigInt(hexId),
              h3_index: BigInt(`0x${h3}`),
              best_station_name: "Limehouse (Bus)",
              walk_mins: 3,
              scheduled_mins: 17,
              p50_mins: 20,
              p90_mins: 23,
              dominant_risk: risk("Faster bus risk"),
              legs: [
                {
                  kind: "Transit" as const,
                  route_name: "Bus D3",
                  mode: "Bus" as const,
                  from_stop_id: 2,
                  from_stop_name: "Limehouse (Bus)",
                  to_stop_id: 2,
                  to_stop_name: "Westferry Road (Bus)",
                  duration_mins: 14,
                  p_cancel_bps: 120,
                  p90_delay_s: 180,
                },
              ],
            };
          }
          if (hexId === 4 || hexId === 5) {
            return {
              hex_index: BigInt(hexId),
              h3_index: BigInt(`0x${h3}`),
              best_station_name: "Isle of Dogs (Bus)",
              walk_mins: 3,
              scheduled_mins: 28,
              p50_mins: 30,
              p90_mins: 32,
              dominant_risk: risk("Tie-break bus risk"),
              legs: [
                {
                  kind: "Transit" as const,
                  route_name: "Bus D6",
                  mode: "Bus" as const,
                  from_stop_id: 2,
                  from_stop_name: "Isle of Dogs (Bus)",
                  to_stop_id: 2,
                  to_stop_name: "Westferry Road (Bus)",
                  duration_mins: 25,
                  p_cancel_bps: 140,
                  p90_delay_s: 240,
                },
              ],
            };
          }
          return {
            hex_index: BigInt(hexId),
            h3_index: BigInt(`0x${h3}`),
            best_station_name: "Poplar (Bus)",
            walk_mins: 3,
            scheduled_mins: 20,
            p50_mins: 22,
            p90_mins: 28,
            dominant_risk: risk("Bus congestion risk"),
            legs: [
              {
                kind: "Transit" as const,
                route_name: "Bus 135",
                mode: "Bus" as const,
                from_stop_id: 2,
                from_stop_name: "Poplar (Bus)",
                to_stop_id: 2,
                to_stop_name: "Westferry Road (Bus)",
                duration_mins: 15,
                p_cancel_bps: 150,
                p90_delay_s: 240,
              },
            ],
          };
        }
        return {
          hex_index: BigInt(hexId),
          h3_index: BigInt(`0x${h3}`),
          best_station_name: "Victoria",
          walk_mins: 5,
          scheduled_mins: 16,
          p50_mins: 18,
          p90_mins: 21,
          dominant_risk: risk("Hub rail risk"),
          legs: [
            {
              kind: "Transit" as const,
              route_name: "Victoria Line",
              mode: "Tube" as const,
              from_stop_id: 1,
              from_stop_name: "Victoria",
              to_stop_id: 1,
              to_stop_name: "King's Cross St. Pancras",
              duration_mins: 11,
              p_cancel_bps: 25,
              p90_delay_s: 90,
            },
          ],
        };
      }),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
      { numDraws: 25 },
    );

    const [pinLat, pinLng] = cellToLatLng(first);
    const customPin = { label: "Custom Office", lat: pinLat, lng: pinLng };

    const iso = wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: customPin,
      pinB: null,
      maxCutoffMins: 60,
    });

    // Primary resolved pin prefers the rail station when present.
    expect(iso.pinA).toMatchObject({
      snappedStationName: "Canary Wharf",
      snapWalkMins: 8,
    });
    // Both rail (stop 0, 8m walk -> 532) and bus (stop 2, 2m walk -> 538) were queried.
    expect(router.query_isochrone_with_access.mock.calls).toEqual([
      [0, 0, 532, 1, 25, 42n, 0, 30],
      [2, 0, 538, 1, 25, 42n, 0, 30],
    ]);

    const byH3 = new Map(iso.cells.map((c) => [c.h3Index, c]));
    // `second` keeps the faster rail commute instead of regressing to the slower bus stop.
    expect(byH3.get(second)).toMatchObject({
      scheduledMins: 20,
      p50Mins: 22,
      p90Mins: 26,
    });
    // `busOnlyHex` benefits from the closer bus stop where rail was unreachable.
    expect(byH3.get(busOnlyHex)).toMatchObject({
      scheduledMins: 22,
      p50Mins: 24,
      p90Mins: 30,
    });
    // `busFasterHex` is reachable via both targets and picks the faster bus time (25m vs 40m p90).
    expect(byH3.get(busFasterHex)).toMatchObject({
      scheduledMins: 19,
      p50Mins: 22,
      p90Mins: 25,
    });
    // Equal-time hexes keep the minimum across targets.
    expect(byH3.get(walkTieBreakHex)).toMatchObject({
      scheduledMins: 30,
      p50Mins: 32,
      p90Mins: 34,
    });
    expect(byH3.get(scheduledTieBreakHex)).toMatchObject({
      scheduledMins: 28,
      p50Mins: 32,
      p90Mins: 34,
    });

    // explainHex selects the matching faster route per hex.
    const railExp = wasmEngine.explainHex(
      second,
      "p90",
      "morning",
      customPin,
      null,
    );
    expect(railExp).toMatchObject({
      bestStationName: "Stratford",
      pinAOfficeStationName: "Canary Wharf",
      pinAOfficeWalkMins: 8,
      p90Mins: 26,
      degradationDriver: describeRisk("Rail risk"),
    });
    expect(railExp.legs[0]?.mode).toBe("tube");

    const busExp = wasmEngine.explainHex(
      busOnlyHex,
      "p90",
      "morning",
      customPin,
      null,
    );
    expect(busExp).toMatchObject({
      bestStationName: "Poplar (Bus)",
      pinAOfficeStationName: "Westferry Road (Bus)",
      pinAOfficeWalkMins: 2,
      p90Mins: 30,
      degradationDriver: describeRisk("Bus congestion risk"),
    });
    expect(busExp.legs[0]?.mode).toBe("bus");

    // When both rail and bus are reachable and bus is faster, explainHex picks the bus office target.
    const busFasterExp = wasmEngine.explainHex(
      busFasterHex,
      "p90",
      "morning",
      customPin,
      null,
    );
    expect(busFasterExp).toMatchObject({
      bestStationName: "Limehouse (Bus)",
      pinAOfficeStationName: "Westferry Road (Bus)",
      pinAOfficeWalkMins: 2,
      p90Mins: 25,
      degradationDriver: describeRisk("Faster bus risk"),
    });
    expect(busFasterExp.legs[0]?.mode).toBe("bus");

    // On an equal p90, scheduled and travelling time tie, explainHex prefers the shorter office walk (bus 2m vs rail 8m).
    const walkTieExp = wasmEngine.explainHex(
      walkTieBreakHex,
      "p90",
      "morning",
      customPin,
      null,
    );
    expect(walkTieExp).toMatchObject({
      bestStationName: "Isle of Dogs (Bus)",
      pinAOfficeStationName: "Westferry Road (Bus)",
      pinAOfficeWalkMins: 2,
      p90Mins: 34,
      degradationDriver: describeRisk("Tie-break bus risk"),
    });
    expect(walkTieExp.legs[0]?.mode).toBe("bus");

    // On an equal p90 tie with a faster scheduled rail commute, explainHex keeps rail despite the longer office walk.
    const scheduledTieExp = wasmEngine.explainHex(
      scheduledTieBreakHex,
      "p90",
      "morning",
      customPin,
      null,
    );
    expect(scheduledTieExp).toMatchObject({
      bestStationName: "Greenwich",
      pinAOfficeStationName: "Canary Wharf",
      pinAOfficeWalkMins: 8,
      p90Mins: 34,
      degradationDriver: describeRisk("Tie-break rail risk"),
    });
    expect(scheduledTieExp.legs[0]?.mode).toBe("dlr");

    // Couple mode with non-hub pinA (2 targets) + preset hub pinB (1 target).
    router.query_isochrone_with_access.mockClear();
    router.explain_hex_with_access.mockClear();
    const coupleIso = wasmEngine.computeIsochrone({
      requestId: 2,
      mode: "p90",
      trip: "morning",
      pinA: customPin,
      pinB: kingsCrossPin,
      maxCutoffMins: 60,
    });
    expect(coupleIso.pinA.snappedStationName).toBe("Canary Wharf");
    expect(coupleIso.pinB?.snappedStationName).toBe("King's Cross St. Pancras");
    // 2 stops for pinA + 1 stop for preset hub pinB = 3 queries.
    expect(router.query_isochrone_with_access.mock.calls).toEqual([
      [0, 0, 532, 1, 25, 42n, 0, 30],
      [2, 0, 538, 1, 25, 42n, 0, 30],
      [1, 0, 540, 1, 25, 42n, 0, 30],
    ]);

    const coupleExp = wasmEngine.explainHex(
      second,
      "p90",
      "morning",
      customPin,
      kingsCrossPin,
    );
    expect(coupleExp).toMatchObject({
      bestStationName: "Stratford",
      pinAStationName: "Stratford",
      pinAOfficeStationName: "Canary Wharf",
      pinAOfficeWalkMins: 8,
      pinBStationName: "Victoria",
      pinBOfficeStationName: "King's Cross St. Pancras",
      pinBOfficeWalkMins: 0,
      p90Mins: 26,
    });

    const coupleBusExp = wasmEngine.explainHex(
      busOnlyHex,
      "p90",
      "morning",
      kingsCrossPin,
      customPin,
    );
    expect(coupleBusExp).toMatchObject({
      bestStationName: "Poplar (Bus)",
      pinAStationName: "Victoria",
      pinAOfficeStationName: "King's Cross St. Pancras",
      pinAOfficeWalkMins: 0,
      pinBStationName: "Poplar (Bus)",
      pinBOfficeStationName: "Westferry Road (Bus)",
      pinBOfficeWalkMins: 2,
      p90Mins: 34,
    });
  });

  it("verifies rail-entrance stop-name alignment before loading cycles onto busEngine", async () => {
    const busOnlyHex = "89194e699d7ffff";
    const cyclesBytes = buildLcmw(
      [first, second],
      [0, 1, 2],
      [0, 1],
      [5, 6],
    );
    const cycles = parseH3WalksBinary(cyclesBytes.buffer as ArrayBuffer);

    const runScenario = async (busStopNames: readonly string[], isLate = false) => {
      const railBundle: RemoteSnapshotBundle = {
        ...makeMockBundle(),
        cyclesBytes,
        cycles,
        manifest: {
          schemaVersion: 1,
          snapshotId: "2026-12-29",
          builtAtUtc: "2026-12-29T00:00:00Z",
          modes: ["Tube", "Bus"],
          coverageNote: "Rail + cycles + buses",
          stations: 2,
          hexes: 2,
          delayProfiles: 14,
          hasBuses: true,
        },
      };
      const busBundle: RemoteBusSnapshotBundle = {
        timetableBytes: new Uint8Array(40),
        walksBytes: new Uint8Array(48),
        timetable: { ...railBundle.timetable, numStops: 3 },
        walks: {
          header: {
            magic: "LCMW",
            version: 1,
            flags: 0,
            numHexes: 3,
            numStations: 3,
            numEdges: 4,
          },
          hexH3Indices: [first, second, busOnlyHex],
          stationEdgeOffsets: new Uint32Array([0, 2, 3, 4]),
          edgeHexIds: new Uint16Array([0, 1, 1, 2]),
          edgeWalkMins: new Uint8Array([4, 4, 7, 3]),
        },
      };

      let railCyclesLoaded = false;
      const railRouter = {
        num_stops: () => 2,
        num_hexes: () => 2,
        stop_name: (id: number) =>
          ["Canary Wharf", "King's Cross St. Pancras"][id],
        load_walks: vi.fn(),
        load_cycles: vi.fn(() => {
          railCyclesLoaded = true;
        }),
        has_cycles: () => railCyclesLoaded,
        hex_h3_indices_for_access: vi.fn(() =>
          BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
        ),
        query_isochrone_with_access: vi.fn((..._args: unknown[]) => ({
          num_hexes: 2,
          scheduled_mins: [25, 14],
          p50_mins: [27, 16],
          p90_mins: [32, 20],
        })),
        explain_hex_with_access: vi.fn(),
      };

      let busCyclesLoaded = false;
      const busRouter = {
        num_stops: () => busStopNames.length,
        num_hexes: () => 3,
        stop_name: (id: number) => busStopNames[id],
        load_walks: vi.fn(),
        load_cycles: vi.fn(() => {
          busCyclesLoaded = true;
        }),
        has_cycles: () => busCyclesLoaded,
        hex_h3_indices_for_access: vi.fn((mode: number) =>
          mode === 0
            ? BigUint64Array.from([
                BigInt(`0x${first}`),
                BigInt(`0x${second}`),
                BigInt(`0x${busOnlyHex}`),
              ])
            : BigUint64Array.from([
                BigInt(`0x${first}`),
                BigInt(`0x${second}`),
              ]),
        ),
        query_isochrone_with_access: vi.fn(
          (
            _stop: number,
            _dir: number,
            _time: number,
            _mask: number,
            _draws: number,
            _seed: bigint,
            mode: number,
          ) => {
            const n = mode === 0 ? 3 : 2;
            return {
              num_hexes: n,
              scheduled_mins: Array(n).fill(18),
              p50_mins: Array(n).fill(20),
              p90_mins: Array(n).fill(24),
            };
          },
        ),
        explain_hex_with_access: vi.fn(),
      };

      const fromSnapshots = vi
        .fn()
        .mockReturnValueOnce(railRouter)
        .mockReturnValueOnce(busRouter);
      const messages: WorkerResponse[] = [];
      const handler = createRouterWorkerHandler({
        postMessage: (msg) => messages.push(msg),
        loadSnapshots: async () =>
          isLate
            ? {
                ...{ ...railBundle, cyclesBytes: undefined, cycles: undefined },
                complete: Promise.resolve(railBundle),
              }
            : railBundle,
        loadBusSnapshots: async () => busBundle,
        importWasm: async () => ({
          default: async () => undefined,
          WasmRouter: { from_snapshots: fromSnapshots },
        }),
      });

      await handler({
        type: "INIT",
        requestId: 1,
        config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
      });
      await Promise.resolve();
      await Promise.resolve();

      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: {
          requestId: 2,
          mode: "p90",
          trip: "morning",
          pinA: kingsCrossPin,
          pinB: null,
          maxCutoffMins: 60,
          accessMode: "cycle",
          includeBuses: true,
        },
      });
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: {
          requestId: 3,
          mode: "p90",
          trip: "morning",
          pinA: kingsCrossPin,
          pinB: null,
          maxCutoffMins: 60,
          accessMode: "cycle",
          includeBuses: false,
        },
      });

      return { messages, railRouter, busRouter };
    };

    // Aligned rail entrance stop IDs 0..1 load cycles onto busEngine.
    const alignedNames = [
      "Canary Wharf",
      "King's Cross St. Pancras",
      "Dalston Junction (Bus)",
    ];
    const aligned = await runScenario(alignedNames);
    expect(aligned.messages[0]).toMatchObject({
      type: "INIT_READY",
      hasCycles: true,
      hasBuses: true,
    });
    expect(aligned.messages[1]).toEqual({
      type: "BUSES_READY",
      available: true,
    });
    expect(aligned.busRouter.load_cycles).toHaveBeenCalledWith(cyclesBytes);
    // busEngine ran cycle mode (accessModeCode = 1) with fewer draws.
    expect(aligned.busRouter.query_isochrone_with_access.mock.calls[0]?.[4]).toBe(
      BUS_WASM_NUM_DRAWS,
    );
    expect(aligned.busRouter.query_isochrone_with_access.mock.calls[0]?.[6]).toBe(
      1,
    );

    // Cycling times that arrive after the first map must reach the buses too.
    const late = await runScenario(alignedNames, true);
    expect(late.messages[0]).toMatchObject({ extrasLoading: true });
    expect(late.busRouter.load_cycles).toHaveBeenCalledWith(cyclesBytes);

    // Misaligned rail entrance stop IDs 0..1 skip load_cycles on busEngine
    // and safely fall back to walk mode (accessModeCode = 0) on busEngine.
    const misaligned = await runScenario([
      "King's Cross St. Pancras",
      "Canary Wharf",
      "Dalston Junction (Bus)",
    ]);
    expect(misaligned.messages[0]).toMatchObject({
      type: "INIT_READY",
      hasCycles: true,
      hasBuses: true,
    });
    expect(misaligned.messages[1]).toEqual({
      type: "BUSES_READY",
      available: true,
    });
    expect(misaligned.busRouter.load_cycles).not.toHaveBeenCalled();
    expect(
      misaligned.busRouter.query_isochrone_with_access.mock.calls[0]?.[4],
    ).toBe(BUS_WASM_NUM_DRAWS);
    expect(
      misaligned.busRouter.query_isochrone_with_access.mock.calls[0]?.[6],
    ).toBe(0);
    // Rail-only queries with includeBuses: false continue using cycle mode on railEngine.
    expect(
      misaligned.railRouter.query_isochrone_with_access.mock.calls[0]?.[6],
    ).toBe(1);
  });

  it("prefers rail stations over bus stops for nearestStation across walk, cycle, and both modes while keeping bus-only fallbacks", () => {
    const base = makeMockBundle();
    const hexRailAndBus = latLngToCell(51.47, -0.069, 9);
    const hexTieBreak = latLngToCell(51.473, -0.072, 9);
    const hexCycleOnlyRail = latLngToCell(51.476, -0.075, 9);
    const hexBusOnlyAbsentRail = latLngToCell(51.479, -0.078, 9);
    const hexBusOnlyFarRail = latLngToCell(51.482, -0.081, 9);
    const hexes = [
      hexRailAndBus,
      hexTieBreak,
      hexCycleOnlyRail,
      hexBusOnlyAbsentRail,
      hexBusOnlyFarRail,
    ].sort((a, b) => (BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1));
    expect(new Set(hexes).size).toBe(5);

    const idx = (h3: string) => hexes.indexOf(h3);

    // Stops:
    // - 0 ("Peckham Rye"): walk to hexRailAndBus (8m), hexTieBreak (8m),
    //   hexCycleOnlyRail (20m), hexBusOnlyFarRail (20m)
    // - 1 ("Denmark Hill"): cycle to hexRailAndBus (6m), hexTieBreak (8m),
    //   hexCycleOnlyRail (8m)
    // - 2 ("King's Cross St. Pancras"): destination hub
    // - 3 ("Foo Road (Bus)"): walk to hexRailAndBus (2m), hexTieBreak (2m),
    //   hexCycleOnlyRail (2m), hexBusOnlyAbsentRail (2m)
    // - 4 ("Bar Lane (Bus)"): walk to hexBusOnlyFarRail (3m)
    const cyclesBytes = buildLcmw(
      hexes,
      [0, 0, 3, 3],
      [idx(hexRailAndBus), idx(hexTieBreak), idx(hexCycleOnlyRail)],
      [6, 8, 8],
    );

    const bundle: RemoteSnapshotBundle = {
      ...base,
      cyclesBytes,
      cycles: parseH3WalksBinary(cyclesBytes),
      timetable: { ...base.timetable, numStops: 5 },
      walks: {
        header: {
          ...base.walks.header,
          numHexes: hexes.length,
          numStations: 5,
          numEdges: 9,
        },
        hexH3Indices: hexes,
        stationEdgeOffsets: new Uint32Array([0, 4, 4, 4, 8, 9]),
        edgeHexIds: new Uint16Array([
          idx(hexRailAndBus),
          idx(hexTieBreak),
          idx(hexCycleOnlyRail),
          idx(hexBusOnlyFarRail),
          idx(hexRailAndBus),
          idx(hexTieBreak),
          idx(hexCycleOnlyRail),
          idx(hexBusOnlyAbsentRail),
          idx(hexBusOnlyFarRail),
        ]),
        edgeWalkMins: new Uint8Array([8, 8, 20, 20, 2, 2, 2, 2, 3]),
      },
      rents: {
        header: { magic: "LCMR", version: 2, flags: 0, numHexes: hexes.length },
        hexH3Indices: hexes,
        medianRentGbp: new Uint16Array(hexes.length).fill(1800),
        medianRent1BedGbp: new Uint16Array(hexes.length).fill(1500),
        medianRent2BedGbp: new Uint16Array(hexes.length).fill(2000),
        medianRent3BedGbp: new Uint16Array(hexes.length).fill(2500),
        medianPriceKGbp: new Uint16Array(hexes.length).fill(450),
        priceSalesCount: new Uint16Array(hexes.length).fill(0),
        lastSoldDays: new Uint16Array(hexes.length).fill(0),
      },
    };

    const stopNames = [
      "Peckham Rye",
      "Denmark Hill",
      "King's Cross St. Pancras",
      "Foo Road (Bus)",
      "Bar Lane (Bus)",
    ];
    let loadedCycles = false;
    const router = {
      num_stops: () => stopNames.length,
      num_hexes: () => hexes.length,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(() => {
        loadedCycles = true;
      }),
      has_cycles: () => loadedCycles,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from(hexes.map((h) => BigInt(`0x${h}`))),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: hexes.length,
        scheduled_mins: Array(hexes.length).fill(24),
        p50_mins: Array(hexes.length).fill(26),
        p90_mins: Array(hexes.length).fill(30),
      })),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    // 1. Walk mode (maxAccessMins=15):
    //    - hexRailAndBus and hexTieBreak pick Peckham Rye (8m rail) over Foo Road (Bus) (2m).
    //    - hexCycleOnlyRail, hexBusOnlyAbsentRail, hexBusOnlyFarRail have no rail walk <= 15m,
    //      so they fall back to their nearest bus stop.
    const walkResp = wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "walk",
      maxAccessMins: 15,
    });
    const walkByH3 = new Map(walkResp.cells.map((c) => [c.h3Index, c]));
    expect(walkByH3.get(hexRailAndBus)).toMatchObject({
      nearestStationId: "0",
      nearestStationName: "Peckham Rye",
    });
    expect(walkByH3.get(hexTieBreak)).toMatchObject({
      nearestStationId: "0",
      nearestStationName: "Peckham Rye",
    });
    expect(walkByH3.get(hexCycleOnlyRail)).toMatchObject({
      nearestStationId: "3",
      nearestStationName: "Foo Road (Bus)",
    });
    expect(walkByH3.get(hexBusOnlyAbsentRail)).toMatchObject({
      nearestStationId: "3",
      nearestStationName: "Foo Road (Bus)",
    });
    expect(walkByH3.get(hexBusOnlyFarRail)).toMatchObject({
      nearestStationId: "4",
      nearestStationName: "Bar Lane (Bus)",
    });

    // 2. Both mode (maxAccessMins=15):
    //    - hexRailAndBus compares 8m rail walk vs 6m cycle (ignoring 2m bus) -> Denmark Hill.
    //    - hexTieBreak compares 8m rail walk vs 8m cycle -> equal tie favours rail walk (Peckham Rye).
    //    - hexCycleOnlyRail has rail walk > 15m but 8m rail cycle -> Denmark Hill over 2m bus.
    //    - bus-only hexes still fall back to their nearest bus stop.
    const bothResp = wasmEngine.computeIsochrone({
      requestId: 2,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "walk,cycle",
      maxAccessMins: 15,
    });
    const bothByH3 = new Map(bothResp.cells.map((c) => [c.h3Index, c]));
    expect(bothByH3.get(hexRailAndBus)).toMatchObject({
      nearestStationId: "1",
      nearestStationName: "Denmark Hill",
    });
    expect(bothByH3.get(hexTieBreak)).toMatchObject({
      nearestStationId: "0",
      nearestStationName: "Peckham Rye",
    });
    expect(bothByH3.get(hexCycleOnlyRail)).toMatchObject({
      nearestStationId: "1",
      nearestStationName: "Denmark Hill",
    });
    expect(bothByH3.get(hexBusOnlyAbsentRail)).toMatchObject({
      nearestStationId: "3",
      nearestStationName: "Foo Road (Bus)",
    });
    expect(bothByH3.get(hexBusOnlyFarRail)).toMatchObject({
      nearestStationId: "4",
      nearestStationName: "Bar Lane (Bus)",
    });

    // 3. Cycle mode (maxAccessMins=15):
    //    - Rail cycle hexes keep Denmark Hill; bus-only hexes stay empty.
    const cycleResp = wasmEngine.computeIsochrone({
      requestId: 3,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "cycle",
      maxAccessMins: 15,
    });
    const cycleByH3 = new Map(cycleResp.cells.map((c) => [c.h3Index, c]));
    expect(cycleByH3.get(hexRailAndBus)?.nearestStationName).toBe(
      "Denmark Hill",
    );
    expect(cycleByH3.get(hexTieBreak)?.nearestStationName).toBe("Denmark Hill");
    expect(cycleByH3.get(hexCycleOnlyRail)?.nearestStationName).toBe(
      "Denmark Hill",
    );
    expect(cycleByH3.get(hexBusOnlyAbsentRail)?.nearestStationId).toBeUndefined();
    expect(
      cycleByH3.get(hexBusOnlyAbsentRail)?.nearestStationName,
    ).toBeUndefined();
    expect(cycleByH3.get(hexBusOnlyFarRail)?.nearestStationId).toBeUndefined();
    expect(cycleByH3.get(hexBusOnlyFarRail)?.nearestStationName).toBeUndefined();
  });

  it("prefers rail walk or cycle over bus stops in direct-walk fallback and falls back to bus-only stops", () => {
    const base = makeMockBundle();
    const hexRailAndBus = latLngToCell(51.529, -0.123, 9);
    const hexCycleAndBus = latLngToCell(51.527, -0.12, 9);
    const hexBusOnly = latLngToCell(51.525, -0.118, 9);
    const hexes = [hexRailAndBus, hexCycleAndBus, hexBusOnly].sort((a, b) =>
      BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1,
    );
    expect(new Set(hexes).size).toBe(3);

    // Confirm all three hexes lie within DIRECT_WALK_CAP_MINS (30m) of King's Cross.
    for (const h3 of hexes) {
      const [lat, lng] = cellToLatLng(h3);
      expect(
        estimateDirectWalkMins(lat, lng, kingsCrossPin.lat, kingsCrossPin.lng),
      ).toBeLessThanOrEqual(30);
    }

    const idx = (h3: string) => hexes.indexOf(h3);

    // All access edges exceed maxAccessMins=5 so normal nearestStation returns empty
    // and direct-walk rescue runs.
    // - 0 ("Euston"): rail walk 12m to hexRailAndBus
    // - 1 ("Farringdon"): cycle 10m to hexRailAndBus and hexCycleAndBus
    // - 2 ("King's Cross St. Pancras"): destination hub
    // - 3 ("Euston Road (Bus)"): bus walk 7m to hexRailAndBus
    // - 4 ("Gray's Inn Road (Bus)"): bus walk 7m to hexCycleAndBus and hexBusOnly
    const cyclesBytes = buildLcmw(
      hexes,
      [0, 0, 2, 2],
      [idx(hexRailAndBus), idx(hexCycleAndBus)],
      [10, 10],
    );

    const bundle: RemoteSnapshotBundle = {
      ...base,
      cyclesBytes,
      cycles: parseH3WalksBinary(cyclesBytes),
      timetable: { ...base.timetable, numStops: 5 },
      walks: {
        header: {
          ...base.walks.header,
          numHexes: hexes.length,
          numStations: 5,
          numEdges: 4,
        },
        hexH3Indices: hexes,
        stationEdgeOffsets: new Uint32Array([0, 1, 1, 1, 2, 4]),
        edgeHexIds: new Uint16Array([
          idx(hexRailAndBus),
          idx(hexRailAndBus),
          idx(hexCycleAndBus),
          idx(hexBusOnly),
        ]),
        edgeWalkMins: new Uint8Array([12, 7, 7, 7]),
      },
      rents: {
        header: { magic: "LCMR", version: 2, flags: 0, numHexes: hexes.length },
        hexH3Indices: hexes,
        medianRentGbp: new Uint16Array(hexes.length).fill(2300),
        medianRent1BedGbp: new Uint16Array(hexes.length).fill(1900),
        medianRent2BedGbp: new Uint16Array(hexes.length).fill(2500),
        medianRent3BedGbp: new Uint16Array(hexes.length).fill(3100),
        medianPriceKGbp: new Uint16Array(hexes.length).fill(600),
        priceSalesCount: new Uint16Array(hexes.length).fill(0),
        lastSoldDays: new Uint16Array(hexes.length).fill(0),
      },
    };

    const stopNames = [
      "Euston",
      "Farringdon",
      "King's Cross St. Pancras",
      "Euston Road (Bus)",
      "Gray's Inn Road (Bus)",
    ];
    let loadedCycles = false;
    const router = {
      num_stops: () => stopNames.length,
      num_hexes: () => hexes.length,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(() => {
        loadedCycles = true;
      }),
      has_cycles: () => loadedCycles,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from(hexes.map((h) => BigInt(`0x${h}`))),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: hexes.length,
        scheduled_mins: Array(hexes.length).fill(65535),
        p50_mins: Array(hexes.length).fill(65535),
        p90_mins: Array(hexes.length).fill(65535),
      })),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const response = wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "walk",
      maxAccessMins: 5,
    });
    const byH3 = new Map(response.cells.map((c) => [c.h3Index, c]));

    // Prefers nearestRailWalk (Euston 12m) over closer bus walk (7m) and cycle (10m).
    expect(byH3.get(hexRailAndBus)).toMatchObject({
      nearestStationId: "0",
      nearestStationName: "Euston",
    });
    // Prefers nearestCycle (Farringdon 10m) over closer bus walk (7m) when no rail walk exists.
    expect(byH3.get(hexCycleAndBus)).toMatchObject({
      nearestStationId: "1",
      nearestStationName: "Farringdon",
    });
    // Falls back to nearestWalk bus stop when neither rail walk nor cycle exists.
    expect(byH3.get(hexBusOnly)).toMatchObject({
      nearestStationId: "4",
      nearestStationName: "Gray's Inn Road (Bus)",
    });
  });

  it("groups bus-enabled WasmEngine isochrone cells by rail stations in buildTopAreasShortlist while keeping bus-only areas", () => {
    const base = makeMockBundle();
    const peckhamHexA = latLngToCell(51.47, -0.069, 9);
    const peckhamHexB = latLngToCell(51.468, -0.066, 9);
    const brixtonHexA = latLngToCell(51.462, -0.114, 9);
    const brixtonHexB = latLngToCell(51.46, -0.111, 9);
    const camberwellHex = latLngToCell(51.474, -0.093, 9);
    const hexes = [
      peckhamHexA,
      peckhamHexB,
      brixtonHexA,
      brixtonHexB,
      camberwellHex,
    ].sort((a, b) => (BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1));
    expect(new Set(hexes).size).toBe(5);

    const idx = (h3: string) => hexes.indexOf(h3);
    const p90ByHex = new Map<string, number>([
      [peckhamHexA, 32],
      [peckhamHexB, 35],
      [brixtonHexA, 28],
      [brixtonHexB, 31],
      [camberwellHex, 38],
    ]);
    const rent1BedByHex = new Map<string, number>([
      [peckhamHexA, 1550],
      [peckhamHexB, 1450],
      [brixtonHexA, 1650],
      [brixtonHexB, 1500],
      [camberwellHex, 1400],
    ]);

    // Stops:
    // - 0 ("Peckham Rye"): peckhamHexA (7m), peckhamHexB (9m)
    // - 1 ("Brixton"): brixtonHexA (6m), brixtonHexB (10m)
    // - 2 ("King's Cross St. Pancras"): destination hub
    // - 3..7: distinct 2m bus clusters on every hex, including bus-only camberwellHex
    const stopNames = [
      "Peckham Rye",
      "Brixton",
      "King's Cross St. Pancras",
      "Rye Lane (Bus)",
      "Bellenden Road (Bus)",
      "Brixton Hill (Bus)",
      "Coldharbour Lane (Bus)",
      "Camberwell Green (Bus)",
    ];

    const bundle: RemoteSnapshotBundle = {
      ...base,
      timetable: { ...base.timetable, numStops: stopNames.length },
      walks: {
        header: {
          ...base.walks.header,
          numHexes: hexes.length,
          numStations: stopNames.length,
          numEdges: 9,
        },
        hexH3Indices: hexes,
        stationEdgeOffsets: new Uint32Array([0, 2, 4, 4, 5, 6, 7, 8, 9]),
        edgeHexIds: new Uint16Array([
          idx(peckhamHexA),
          idx(peckhamHexB),
          idx(brixtonHexA),
          idx(brixtonHexB),
          idx(peckhamHexA),
          idx(peckhamHexB),
          idx(brixtonHexA),
          idx(brixtonHexB),
          idx(camberwellHex),
        ]),
        edgeWalkMins: new Uint8Array([7, 9, 6, 10, 2, 2, 2, 2, 2]),
      },
      rents: {
        header: { magic: "LCMR", version: 2, flags: 0, numHexes: hexes.length },
        hexH3Indices: hexes,
        medianRentGbp: new Uint16Array(
          hexes.map((h) => rent1BedByHex.get(h)! + 300),
        ),
        medianRent1BedGbp: new Uint16Array(
          hexes.map((h) => rent1BedByHex.get(h)!),
        ),
        medianRent2BedGbp: new Uint16Array(
          hexes.map((h) => rent1BedByHex.get(h)! + 500),
        ),
        medianRent3BedGbp: new Uint16Array(
          hexes.map((h) => rent1BedByHex.get(h)! + 900),
        ),
        medianPriceKGbp: new Uint16Array(hexes.length).fill(480),
        priceSalesCount: new Uint16Array(hexes.length).fill(0),
        lastSoldDays: new Uint16Array(hexes.length).fill(0),
      },
    };

    const p90Array = hexes.map((h) => p90ByHex.get(h)!);
    const router = {
      num_stops: () => stopNames.length,
      num_hexes: () => hexes.length,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from(hexes.map((h) => BigInt(`0x${h}`))),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: hexes.length,
        scheduled_mins: p90Array.map((m) => m - 6),
        p50_mins: p90Array.map((m) => m - 3),
        p90_mins: p90Array,
      })),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const response = wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "walk",
      maxAccessMins: 15,
    });

    const byRent = buildTopAreasShortlist(response.cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "rent",
    });
    expect(
      byRent.map((area) => ({
        hexId: area.hexId,
        stationName: area.stationName,
        rentGbp: area.rentGbp,
      })),
    ).toEqual([
      {
        hexId: camberwellHex,
        stationName: "Camberwell Green (Bus)",
        rentGbp: 1400,
      },
      {
        hexId: peckhamHexB,
        stationName: "Peckham Rye",
        rentGbp: 1450,
      },
      {
        hexId: brixtonHexB,
        stationName: "Brixton",
        rentGbp: 1500,
      },
    ]);

    const byCommute = buildTopAreasShortlist(response.cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "commute",
    });
    expect(
      byCommute.map((area) => ({
        hexId: area.hexId,
        stationName: area.stationName,
        activeMins: area.activeMins,
      })),
    ).toEqual([
      {
        hexId: brixtonHexA,
        stationName: "Brixton",
        activeMins: 28,
      },
      {
        hexId: peckhamHexA,
        stationName: "Peckham Rye",
        activeMins: 32,
      },
      {
        hexId: camberwellHex,
        stationName: "Camberwell Green (Bus)",
        activeMins: 38,
      },
    ]);
  });

  /** Start with the late files held back, and return a way to send them. */
  async function startEarly(listed: readonly PlaceRow[] = []) {
    const core = makeMockBundle();
    const crime = {
      header: {
        magic: "LCMC" as const,
        version: 1,
        flags: 0,
        numHexes: 2,
        monthsCovered: 12,
        latestYearMonth: 2026 * 12 + 9,
      },
      hexH3Indices: [first, second],
      residentialRateX10: new Uint16Array([0, 1485]),
      totalRateX10: new Uint16Array(2),
      violenceRateX10: new Uint16Array(2),
      asbOrderRateX10: new Uint16Array(2),
      burglaryRobberyRateX10: new Uint16Array(2),
      vehicleRateX10: new Uint16Array(2),
      percentileRank: new Uint8Array(2),
      hexFlags: new Uint8Array(2),
    };
    let arrive!: (bundle: RemoteSnapshotBundle) => void;
    const complete = new Promise<RemoteSnapshotBundle>((resolve) => {
      arrive = resolve;
    });
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: () =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      query_isochrone_with_access: () => ({
        num_hexes: 2,
        scheduled_mins: [25, 15],
        p50_mins: [28, 18],
        p90_mins: [32, 24],
      }),
      explain_hex_with_access: () => ({
        hex_index: 1n,
        h3_index: BigInt(`0x${second}`),
        scheduled_mins: 15,
        p50_mins: 18,
        p90_mins: 24,
        legs: [],
      }),
    };
    const fromSnapshots = vi.fn(() => router);
    const loadBusSnapshots = vi.fn(async () => {
      throw new Error("No buses");
    });
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => ({
        ...core,
        complete,
        manifest: {
          schemaVersion: 1,
          snapshotId: "2026-12-30",
          builtAtUtc: "2026-12-30T00:00:00Z",
          modes: ["tube", "bus"],
          coverageNote: "Tube and buses",
          stations: 2,
          hexes: 2,
          delayProfiles: 0,
          hasBuses: true,
          hasCrime: true,
        },
      }),
      loadBusSnapshots,
      loadAreaPlaces: async () => listed,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: fromSnapshots },
      }),
    });
    const compute = (requestId: number, accessMode: "walk" | "cycle") =>
      handler({
        type: "COMPUTE_ISOCHRONE",
        payload: {
          requestId,
          mode: "p90",
          trip: "morning",
          pinA: kingsCrossPin,
          pinB: null,
          maxCutoffMins: 60,
          accessMode,
        },
      });
    const init = handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1" },
    });
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    return {
      core,
      crime,
      arrive,
      fromSnapshots,
      router,
      loadBusSnapshots,
      messages,
      handler,
      compute,
      init,
    };
  }

  it("answers a walking map at once, and all else when the late files arrive", async () => {
    const {
      core,
      crime,
      arrive,
      fromSnapshots,
      router,
      loadBusSnapshots,
      messages,
      handler,
      compute,
      init,
    } = await startEarly();
    expect(messages[0]).toMatchObject({ extrasLoading: true, hasBuses: true });
    expect("hasCrime" in messages[0]!).toBe(false);

    await compute(2, "walk");
    const waiting = [
      compute(3, "cycle"),
      handler({
        type: "EXPLAIN_HEX",
        requestId: 4,
        h3Index: second,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
      }),
    ];
    // Use a speed chosen meanwhile when the late files arrive.
    await handler({ type: "SET_WALK_SPEED", walkSpeed: "slower" });
    await new Promise((resolve) => setTimeout(resolve));
    expect(messages.slice(1)).toEqual([
      { type: "ISOCHRONE_RESULT", payload: expect.objectContaining({ requestId: 2 }) },
    ]);
    expect(loadBusSnapshots).not.toHaveBeenCalled();

    arrive({ ...core, crime });
    await Promise.all([init, ...waiting]);
    await vi.waitFor(() => expect(messages).toHaveLength(6));
    expect(messages[2]).toEqual({
      type: "EXTRAS_READY",
      extras: {
        hasCycles: false,
        hasCrime: true,
        nearStations: {
          byStation: new Map([
            ["0", new Set(["1"])],
            ["1", new Set(["0"])],
          ]),
          southBank: new Set(),
        },
      },
      crimeRates: new Map([[second, 148.5]]),
    });
    expect(messages.find((msg) => msg.type === "EXPLAIN_RESULT")).toMatchObject({
      requestId: 4,
      explanation: { crime: { residentialRatePer1k: 148.5 } },
    });
    expect(messages.filter((msg) => msg.type === "ISOCHRONE_RESULT")).toHaveLength(2);
    expect(messages.at(-1)).toEqual({ type: "BUSES_READY", available: false });
    // The router stays, and only its walks change.
    expect(fromSnapshots).toHaveBeenCalledTimes(1);
    expect(router.load_walks).toHaveBeenCalledTimes(1);
  });

  it.each(["normal", "slower"] as const)(
    "names areas after their places at a %s walking speed",
    async (walkSpeed) => {
      // The station at the second area is a 12-minute walk away.
      const [lat, lng] = cellToLatLng(second);
      const listed: readonly PlaceRow[] = [
        ["King's Cross", lat + 0.007, lng, 0],
        ["Elsewhere", lat + 0.005, lng, 0],
      ];
      const { core, arrive, handler, init, messages, router } =
        await startEarly(listed);
      router.stop_name = (id: number) => ["Neasden", "King's Cross"][id];
      await handler({ type: "SET_WALK_SPEED", walkSpeed });
      const neighbourhood = {
        header: {},
        hexH3Indices: [first, second],
        boroughNameIdx: Uint16Array.of(1, 1),
        outcodeIdx: Uint16Array.of(0, 0),
        stringTable: ["", "Camden"],
      } as unknown as RemoteSnapshotBundle["neighbourhood"];
      const walks = {
        ...core.walks,
        stationEdgeOffsets: Uint32Array.of(0, 1, 2),
        edgeHexIds: Uint16Array.of(0, 1),
        edgeWalkMins: Uint8Array.of(4, 12),
      };
      arrive({ ...core, walks, neighbourhood });
      await init;
      const ready = messages.find((msg) => msg.type === "EXTRAS_READY")!;
      const { names, places } = ready.extras!.areaPlaces!;
      // The list leaves out Neasden, so it comes from its station.
      expect([...places].map((place) => names[place])).toEqual([
        "Neasden",
        "King's Cross",
      ]);
    },
  );

  it("skips a waiting map that a newer one replaced", async () => {
    const { core, arrive, messages, compute, init } = await startEarly();
    const waiting = [compute(2, "cycle"), compute(3, "cycle")];
    arrive({ ...core });
    await Promise.all([init, ...waiting]);
    const maps = messages.filter((msg) => msg.type === "ISOCHRONE_RESULT");
    expect(maps.map(({ payload }) => payload.requestId)).toEqual([3]);
  });

  it("switches to the demo if the engine fails with the late files", async () => {
    const {
      core,
      arrive,
      fromSnapshots,
      router,
      loadBusSnapshots,
      messages,
      handler,
      compute,
      init,
    } = await startEarly();
    const waiting = compute(2, "cycle");
    vi.spyOn(router, "num_hexes").mockImplementation(() => {
      throw new Error("Out of memory");
    });
    arrive({ ...core });
    await Promise.all([init, waiting]);
    // The page asks again, so the waiting map gets no answer from the demo.
    expect(messages.slice(1)).toEqual([
      { type: "EXTRAS_READY", crimeRates: new Map() },
    ]);

    // The page then starts again, and hears why it has the demo. Never try the
    // engine again, or it could fail and start again for ever.
    fromSnapshots.mockClear();
    await handler({
      type: "INIT",
      requestId: 3,
      config: { snapshotBaseUrl: "https://r2.example.test/v1" },
    });
    expect(messages[2]).toMatchObject({
      type: "INIT_READY",
      requestId: 3,
      engineSource: "demo",
      hasBuses: false,
      notice: expect.stringContaining("Out of memory"),
    });
    expect(fromSnapshots).not.toHaveBeenCalled();
    await compute(4, "walk");
    expect(messages[3]).toMatchObject({ payload: { engineSource: "demo" } });
    expect(loadBusSnapshots).not.toHaveBeenCalled();
  });

  it("attaches LCMC crime data to both rail and bus WasmEngines and omits zero-rate cells", async () => {
    const baseBundle = makeMockBundle();
    const crimeSnapshot = {
      header: {
        magic: "LCMC" as const,
        version: 1,
        flags: 0,
        numHexes: 2,
        monthsCovered: 12,
        latestYearMonth: 2026 * 12 + 9,
      },
      hexH3Indices: [first, second],
      residentialRateX10: new Uint16Array([0, 1485]),
      totalRateX10: new Uint16Array([0, 2240]),
      violenceRateX10: new Uint16Array([0, 560]),
      asbOrderRateX10: new Uint16Array([0, 485]),
      burglaryRobberyRateX10: new Uint16Array([0, 240]),
      vehicleRateX10: new Uint16Array([0, 200]),
      percentileRank: new Uint8Array([0, 92]),
      hexFlags: new Uint8Array([0, 1]),
    };
    const bundle: RemoteSnapshotBundle = {
      ...baseBundle,
      crime: crimeSnapshot,
      manifest: {
        schemaVersion: 1,
        snapshotId: "2026-10-01-crime",
        builtAtUtc: "2026-10-01T00:00:00Z",
        modes: ["tube", "bus"],
        coverageNote: "Tube and buses",
        stations: 2,
        hexes: 2,
        delayProfiles: 14,
        hasBuses: true,
        hasCrime: true,
      },
    };
    const busBundle: RemoteBusSnapshotBundle = {
      timetableBytes: new Uint8Array(36),
      walksBytes: baseBundle.walksBytes,
      timetable: baseBundle.timetable,
      walks: baseBundle.walks,
    };

    const makeRouter = () => ({
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 2,
        scheduled_mins: [25, 15],
        p50_mins: [28, 18],
        p90_mins: [32, 24],
      })),
      explain_hex_with_access: vi.fn((id: number) => ({
        hex_index: BigInt(id),
        h3_index: BigInt(`0x${id === 0 ? first : second}`),
        best_station_name: "Canary Wharf",
        walk_mins: 4,
        scheduled_mins: 15,
        p50_mins: 18,
        p90_mins: 24,
        dominant_risk: risk("Low risk"),
        legs: [],
      })),
    });

    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => bundle,
      loadBusSnapshots: async () => busBundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: vi.fn(() => makeRouter()) },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1" },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(messages[0]).toMatchObject({
      type: "INIT_READY",
      engineSource: "wasm",
      hasCrime: true,
      hasBuses: true,
    });
    expect(messages[1]).toEqual({ type: "BUSES_READY", available: true });

    // Check both rail-only (includeBuses: false) and rail+bus (includeBuses: true).
    for (const includeBuses of [false, true]) {
      const baseIndex = messages.length;
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: {
          requestId: includeBuses ? 20 : 10,
          mode: "p90",
          trip: "morning",
          pinA: kingsCrossPin,
          pinB: null,
          maxCutoffMins: 60,
          includeBuses,
        },
      });
      const isoMsg = messages[baseIndex];
      expect(isoMsg?.type).toBe("ISOCHRONE_RESULT");
      if (isoMsg?.type === "ISOCHRONE_RESULT") {
        const cell0 = isoMsg.payload.cells[0]!;
        const cell1 = isoMsg.payload.cells[1]!;
        expect(cell0.crimeRatePer1k).toBeUndefined();
        expect("crimePercentile" in cell0).toBe(false);
        expect("crimeHighFootfall" in cell0).toBe(false);
        expect(cell1.crimeRatePer1k).toBe(148.5);
        expect("crimePercentile" in cell1).toBe(false);
        expect("crimeHighFootfall" in cell1).toBe(false);
      }

      await handler({
        type: "EXPLAIN_HEX",
        requestId: includeBuses ? 21 : 11,
        h3Index: second,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        includeBuses,
      });
      expect(messages[baseIndex + 1]).toMatchObject({
        type: "EXPLAIN_RESULT",
        explanation: {
          crime: {
            residentialRatePer1k: 148.5,
            totalRatePer1k: 224,
            violenceRatePer1k: 56,
            asbOrderRatePer1k: 48.5,
            burglaryRobberyRatePer1k: 24,
            vehicleRatePer1k: 20,
            percentileRank: 92,
            highFootfall: true,
            monthsCovered: 12,
            latestYearMonth: 24321,
          },
        },
      });

      await handler({
        type: "EXPLAIN_HEX",
        requestId: includeBuses ? 22 : 12,
        h3Index: first,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        includeBuses,
      });
      const zeroExp = messages[baseIndex + 2];
      expect(zeroExp?.type).toBe("EXPLAIN_RESULT");
      if (zeroExp?.type === "EXPLAIN_RESULT") {
        expect(zeroExp.explanation.crime).toBeUndefined();
      }
    }
  });

  it("reports hasCrime: false in INIT_READY when crime.bin is valid but empty", async () => {
    const emptyLcmc = new ArrayBuffer(16);
    const bytes = new Uint8Array(emptyLcmc);
    const view = new DataView(emptyLcmc);
    bytes.set([76, 67, 77, 67], 0); // "LCMC"
    view.setUint16(4, 1, true);
    view.setUint16(6, 0, true);
    view.setUint32(8, 0, true);
    view.setUint16(12, 0, true);
    view.setUint16(14, 0, true);
    const emptyCrime = parseCrimeBinary(bytes);

    const baseBundle = makeMockBundle();
    const bundle: RemoteSnapshotBundle = {
      ...baseBundle,
      crime: emptyCrime,
      manifest: {
        schemaVersion: 1,
        snapshotId: "2026-10-01-empty-crime",
        builtAtUtc: "2026-10-01T00:00:00Z",
        modes: ["tube"],
        coverageNote: "Tube",
        stations: 2,
        hexes: 2,
        delayProfiles: 14,
        hasCrime: true,
      },
    };

    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 2,
        scheduled_mins: [25, 15],
        p50_mins: [28, 18],
        p90_mins: [32, 24],
      })),
      explain_hex_with_access: vi.fn(),
    };

    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => bundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: vi.fn(() => router) },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1" },
    });

    expect(messages[0]).toMatchObject({
      type: "INIT_READY",
      requestId: 1,
      engineSource: "wasm",
      hasCrime: false,
    });
  });

  it("emits nearestStationMins on WASM cells so buildLocalPlaces picks the closer station hex invariantly across workplaces", () => {
    const base = makeMockBundle();
    // Station 0 ("Angel") reaches hex 0 in 2 mins and hex 1 in 9 mins.
    const bundle: RemoteSnapshotBundle = {
      ...base,
      walks: {
        ...base.walks,
        header: {
          ...base.walks.header,
          numHexes: 2,
          numStations: 2,
          numEdges: 3,
        },
        hexH3Indices: [first, second],
        stationEdgeOffsets: new Uint32Array([0, 2, 3]),
        edgeHexIds: new Uint16Array([0, 1, 1]),
        edgeWalkMins: new Uint8Array([2, 9, 12]),
      },
    };

    // Workplace A gives the closer station hex (first) a LONGER commute than
    // the farther hex (second); Workplace B reverses the commute durations.
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) => ["Angel", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn((stop: number) =>
        stop === 1
          ? {
              num_hexes: 2,
              scheduled_mins: [35, 18],
              p50_mins: [38, 20],
              p90_mins: [42, 24],
            }
          : {
              num_hexes: 2,
              scheduled_mins: [12, 30],
              p50_mins: [14, 32],
              p90_mins: [18, 36],
            },
      ),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const responseA = wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
    });
    expect(responseA.cells[0]).toMatchObject({
      h3Index: first,
      nearestStationId: "0",
      nearestStationName: "Angel",
      nearestStationMins: 2,
    });
    expect(responseA.cells[1]).toMatchObject({
      h3Index: second,
      nearestStationId: "0",
      nearestStationName: "Angel",
      nearestStationMins: 9,
    });

    const [angelLat, angelLng] = cellToLatLng(first);
    const responseB = wasmEngine.computeIsochrone({
      requestId: 2,
      mode: "p90",
      trip: "morning",
      pinA: { label: "Angel Office", lat: angelLat, lng: angelLng },
      pinB: null,
      maxCutoffMins: 60,
    });

    const fromA = matchLocalPlaces(
      "Angel",
      buildLocalPlaces(responseA.cells),
    ).places;
    const fromB = matchLocalPlaces(
      "Angel",
      buildLocalPlaces(responseB.cells),
    ).places;
    expect(fromA[0]).toMatchObject({
      id: "station:0",
      label: "Angel",
      lat: angelLat,
      lng: angelLng,
    });
    expect(fromB[0]).toEqual(fromA[0]);
  });

  it("preserves co-located rail stations that share a 0-min entrance hex across walk, cycle, and both", () => {
    const base = makeMockBundle();
    // Station 0 ("Euston") has walk times [0, 2] and cycle times [0, 1] on [first, second].
    // Station 1 ("Euston Square") has walk times [0, 3] and cycle times [0, 2] on [first, second].
    // Station 0 wins nearestRailWalk and nearestCycle on both hexes, so Station 1 must be
    // preserved via coLocatedStations on hex 0 across all access modes.
    const cyclesBytes = buildLcmw([first, second], [0, 2, 4], [0, 1, 0, 1], [0, 1, 0, 2]);
    const cycles = parseH3WalksBinary(cyclesBytes);
    const bundle: RemoteSnapshotBundle = {
      ...base,
      timetable: { ...base.timetable, numStops: 3 },
      walks: {
        ...base.walks,
        header: {
          ...base.walks.header,
          numHexes: 2,
          numStations: 2,
          numEdges: 4,
        },
        hexH3Indices: [first, second],
        stationEdgeOffsets: new Uint32Array([0, 2, 4]),
        edgeHexIds: new Uint16Array([0, 1, 0, 1]),
        edgeWalkMins: new Uint8Array([0, 2, 0, 3]),
      },
      cyclesBytes,
      cycles,
    };

    const stopNames = ["Euston", "Euston Square", "King's Cross St. Pancras"];
    const router = {
      num_stops: () => 3,
      num_hexes: () => 2,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => true,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 2,
        scheduled_mins: [15, 20],
        p50_mins: [17, 22],
        p90_mins: [21, 26],
      })),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const [firstLat, firstLng] = cellToLatLng(first);
    for (const accessMode of ["walk", "cycle", "walk,cycle"] as const) {
      const response = wasmEngine.computeIsochrone({
        requestId: 1,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
        accessMode,
      });

      expect(response.cells[0]).toMatchObject({
        h3Index: first,
        nearestStationId: "0",
        nearestStationName: "Euston",
        nearestStationMins: 0,
        coLocatedStations: [
          { id: "0", name: "Euston", mins: 0 },
          { id: "1", name: "Euston Square", mins: 0 },
        ],
      });
      expect(response.cells[1]?.coLocatedStations).toBeUndefined();

      const localPlaces = buildLocalPlaces(response.cells);
      const euston = matchLocalPlaces("Euston", localPlaces).places;
      const eustonSquare = matchLocalPlaces("Euston Square", localPlaces).places;

      expect(euston.find((place) => place.id === "station:0")).toEqual({
        id: "station:0",
        label: "Euston",
        subtitle: "Station",
        lat: firstLat,
        lng: firstLng,
        source: "station",
      });
      expect(eustonSquare[0]).toEqual({
        id: "station:1",
        label: "Euston Square",
        subtitle: "Station",
        lat: firstLat,
        lng: firstLng,
        source: "station",
      });
    }
  });

  it("places a rail station in the area the snapshot gives, even when a neighbour is closer", () => {
    const base = makeMockBundle();
    const [lat, lng] = cellToLatLng(first);
    const place = (stationAreas?: string[], walkMins = [3, 15]) => {
      const router = {
        num_stops: () => 1,
        num_hexes: () => 2,
        stop_name: () => "Whyteleafe",
        load_walks: vi.fn(),
        load_cycles: vi.fn(),
        has_cycles: () => false,
        hex_h3_indices_for_access: () =>
          BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
        query_isochrone_with_access: () => ({
          num_hexes: 2,
          scheduled_mins: [20, 24],
          p50_mins: [22, 26],
          p90_mins: [26, 30],
        }),
        explain_hex_with_access: vi.fn(),
      };
      const engine = new WasmEngine(
        {
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router },
        },
        {
          ...base,
          manifest: {
            schemaVersion: 1,
            snapshotId: "2026-12-30",
            builtAtUtc: "2026-12-30T00:00:00Z",
            modes: ["National Rail"],
            coverageNote: "Test",
            stations: 1,
            hexes: 2,
            delayProfiles: 0,
            ...(stationAreas ? { stationAreas } : {}),
          },
          walks: {
            header: { ...base.walks.header, numHexes: 2, numStations: 1, numEdges: 2 },
            hexH3Indices: [first, second],
            stationEdgeOffsets: new Uint32Array([0, 2]),
            edgeHexIds: new Uint16Array([0, 1]),
            edgeWalkMins: new Uint8Array(walkMins),
          },
        },
      );
      const { cells } = engine.computeIsochrone({
        requestId: 1,
        mode: "p90",
        trip: "morning",
        pinA: { lat, lng, label: "Workplace" },
        pinB: null,
        maxCutoffMins: 60,
      });
      expect(cells.map((cell) => cell.nearestStationMins)).toEqual(walkMins);
      return cells.map((cell) => cell.coLocatedStations);
    };
    const station = (mins: number) => [{ id: "0", name: "Whyteleafe", mins }];

    expect(place([second])).toEqual([undefined, station(15)]);
    expect(place([first], [15, 3])).toEqual([station(15), undefined]);
    // Use the shortest walk for an older snapshot, or an area out of reach.
    expect(place()).toEqual([station(3), undefined]);
    expect(place(["89194e699d7ffff"])).toEqual([station(3), undefined]);
    expect(place([])).toEqual([station(3), undefined]);
  });

  it("times a pin through every station in its area, not only the closest", () => {
    const base = makeMockBundle();
    const [lat, lng] = cellToLatLng(second);
    const trainMins = [30, 10];
    const leg = (to: string, mins: number, kind = "Transit") => ({
      kind,
      from_stop_name: "Home",
      to_stop_name: to,
      duration_mins: mins,
      p_cancel_bps: 0,
      p90_delay_s: 0,
    });
    const legs = [
      [leg("Embankment", 5), leg("Embankment Pier", 4, "Transfer")],
      [leg("Embankment", 5)],
    ];
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (stop: number) => ["Embankment Pier", "Embankment"][stop],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: () =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      query_isochrone_with_access: (stop: number) => ({
        num_hexes: 2,
        scheduled_mins: [trainMins[stop]!, 0],
        p50_mins: [trainMins[stop]!, 0],
        p90_mins: [trainMins[stop]!, 0],
      }),
      explain_hex_with_access: (hex: number, stop: number) => ({
        hex_index: BigInt(hex),
        h3_index: BigInt(`0x${first}`),
        best_station_name: "Home",
        walk_mins: 5,
        scheduled_mins: trainMins[stop]!,
        p50_mins: trainMins[stop]!,
        p90_mins: trainMins[stop]!,
        legs: legs[stop],
      }),
      hex_routes_with_access: (stop: number) => ({
        hex_routes: Uint32Array.of(0, 0),
        routes: [legs[stop]],
      }),
    };
    const engine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      } as unknown as ConstructorParameters<typeof WasmEngine>[0],
      {
        ...base,
        walks: {
          header: { ...base.walks.header, numHexes: 2, numStations: 2, numEdges: 2 },
          hexH3Indices: [first, second],
          stationEdgeOffsets: new Uint32Array([0, 1, 2]),
          edgeHexIds: new Uint16Array([1, 1]),
          edgeWalkMins: new Uint8Array([3, 4]),
        },
      },
    );
    const request = {
      requestId: 1,
      mode: "scheduled",
      trip: "morning",
      pinA: { lat, lng, label: "Workplace" },
      pinB: null,
      maxCutoffMins: 60,
    } as const;
    const { cells, pinA } = engine.computeIsochrone(request);

    expect(pinA.snappedStationName).toBe("Embankment Pier");
    expect(cells[0]?.scheduledMins).toBe(14);

    // On equal times, don't walk on from Embankment to the closer pier.
    trainMins[0] = 11;
    const { pinAOfficeStationName, legs: shown } = engine.explainHex(
      first,
      "scheduled",
      "morning",
      request.pinA,
      null,
    );
    expect(pinAOfficeStationName).toBe("Embankment");
    expect(shown).toHaveLength(1);
    // Arrive at another time, so that the new train times are looked up.
    const { routes, pinA: routeIds } = engine.areaRoutes({
      ...request,
      morningArriveMins: 525,
    });
    expect(routes[routeIds[0]!]?.legs).toHaveLength(1);
  });

  it("resolves a rail station with tied 0-min walk hexes to its canonical 0-min cycle hex across walk, cycle, and both", () => {
    const base = makeMockBundle();
    // Station 0 ("Brixton") has walk [0, 0] and cycle [2, 0] across [first, second].
    // Even though first < second lexicographically, minimising (walkMins, cycleMins, h3Index)
    // chooses hex 1 (second) as the single canonical entrance hex across walk, cycle, and both.
    const cyclesBytes = buildLcmw([first, second], [0, 2], [0, 1], [2, 0]);
    const cycles = parseH3WalksBinary(cyclesBytes);
    const bundle: RemoteSnapshotBundle = {
      ...base,
      timetable: { ...base.timetable, numStops: 2 },
      walks: {
        ...base.walks,
        header: {
          ...base.walks.header,
          numHexes: 2,
          numStations: 1,
          numEdges: 2,
        },
        hexH3Indices: [first, second],
        stationEdgeOffsets: new Uint32Array([0, 2]),
        edgeHexIds: new Uint16Array([0, 1]),
        edgeWalkMins: new Uint8Array([0, 0]),
      },
      cyclesBytes,
      cycles,
    };

    const stopNames = ["Brixton", "King's Cross St. Pancras"];
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => true,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 2,
        scheduled_mins: [20, 24],
        p50_mins: [22, 26],
        p90_mins: [26, 30],
      })),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const [secondLat, secondLng] = cellToLatLng(second);
    for (const accessMode of ["walk", "cycle", "walk,cycle"] as const) {
      const response = wasmEngine.computeIsochrone({
        requestId: 1,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
        accessMode,
      });

      expect(response.cells[0]?.coLocatedStations).toBeUndefined();
      expect(response.cells[1]?.coLocatedStations).toEqual([
        { id: "0", name: "Brixton", mins: 0 },
      ]);

      const matches = matchLocalPlaces(
        "Brixton",
        buildLocalPlaces(response.cells),
      ).places;
      expect(matches[0]).toEqual({
        id: "station:0",
        label: "Brixton",
        subtitle: "Station",
        lat: secondLat,
        lng: secondLng,
        source: "station",
      });
    }
  });

  it("emits nearestStation metadata on all LondonDemoEngine cells across walk, cycle, both, and dual-workplace modes", () => {
    const demoEngine = new LondonDemoEngine();
    const bondStreetHex = demoEngine.getStationHex("bond_street");
    const londonBridgeHex = demoEngine.getStationHex("london_bridge");
    expect(bondStreetHex).not.toBeNull();
    expect(londonBridgeHex).not.toBeNull();

    // Bond Street must remain searchable with King's Cross office (walk, P90)
    // even when routed commutes prefer nearby Oxford Circus.
    const kingsCrossWalk = demoEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "walk",
    });
    const bondStreetCell = kingsCrossWalk.cells.find(
      (cell) => cell.h3Index === bondStreetHex,
    );
    expect(bondStreetCell).toMatchObject({
      h3Index: bondStreetHex,
      nearestStationId: "bond_street",
      nearestStationName: "Bond Street",
    });
    expect(bondStreetCell?.nearestStationMins).toBeLessThanOrEqual(2);

    const [bondLat, bondLng] = cellToLatLng(bondStreetHex!);
    const bondMatches = matchLocalPlaces(
      "Bond Street",
      buildLocalPlaces(kingsCrossWalk.cells),
    ).places;
    expect(bondMatches[0]).toEqual({
      id: "station:bond_street",
      label: "Bond Street",
      subtitle: "Station",
      lat: bondLat,
      lng: bondLng,
      source: "station",
    });

    // London Bridge resolves to the exact same station hex whether the
    // workplace is London Bridge (direct walk) or Whitechapel (routed), across
    // both "walk,cycle" and "cycle" access modes.
    const [lbLat, lbLng] = cellToLatLng(londonBridgeHex!);
    const expectedLondonBridge = {
      id: "station:london_bridge",
      label: "London Bridge",
      subtitle: "Station",
      lat: lbLat,
      lng: lbLng,
      source: "station",
    };
    const londonBridgeOffice = {
      label: "London Bridge Office",
      lat: 51.5052,
      lng: -0.0864,
    };
    const whitechapelOffice = {
      label: "Whitechapel Office",
      lat: 51.5194,
      lng: -0.0612,
    };

    for (const accessMode of ["walk,cycle", "cycle"] as const) {
      const fromLondonBridge = demoEngine.computeIsochrone({
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: londonBridgeOffice,
        pinB: null,
        maxCutoffMins: 60,
        accessMode,
      });
      const fromWhitechapel = demoEngine.computeIsochrone({
        requestId: 3,
        mode: "p90",
        trip: "morning",
        pinA: whitechapelOffice,
        pinB: null,
        maxCutoffMins: 60,
        accessMode,
      });

      const lbFromLb = matchLocalPlaces(
        "London Bridge",
        buildLocalPlaces(fromLondonBridge.cells),
      ).places;
      const lbFromWc = matchLocalPlaces(
        "London Bridge",
        buildLocalPlaces(fromWhitechapel.cells),
      ).places;
      expect(lbFromLb[0]).toEqual(expectedLondonBridge);
      expect(lbFromWc[0]).toEqual(expectedLondonBridge);
    }

    // Two-workplace (couple) demo cells also emit nearestStationMins on every
    // cell and resolve stations accurately.
    const coupleResponse = demoEngine.computeIsochrone({
      requestId: 4,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: hubToPinInput(getOfficeHub("canary_wharf")),
      maxCutoffMins: 60,
      accessMode: "walk,cycle",
    });
    expect(coupleResponse.cells.length).toBeGreaterThan(500);
    for (const cell of coupleResponse.cells) {
      expect(cell.nearestStationId).toBeTruthy();
      expect(cell.nearestStationName).toBeTruthy();
      expect(cell.nearestStationMins).toEqual(expect.any(Number));
    }
    const couplePlaces = buildLocalPlaces(coupleResponse.cells);
    expect(matchLocalPlaces("Bond Street", couplePlaces).places[0]).toEqual({
      id: "station:bond_street",
      label: "Bond Street",
      subtitle: "Station",
      lat: bondLat,
      lng: bondLng,
      source: "station",
    });
    expect(matchLocalPlaces("London Bridge", couplePlaces).places[0]).toEqual(
      expectedLondonBridge,
    );
  });

  it("resolves Woolwich and every demo station to its exact canonical entrance hex across workplaces and access modes", () => {
    const demoEngine = new LondonDemoEngine();
    const woolwichHex = demoEngine.getStationHex("woolwich");
    expect(woolwichHex).toBe("89194e6d62bffff");
    const [woolwichLat, woolwichLng] = cellToLatLng(woolwichHex!);
    const [wrongNeighborLat, wrongNeighborLng] =
      cellToLatLng("89194e6d293ffff");

    const workplaces = [
      kingsCrossPin,
      hubToPinInput(getOfficeHub("canary_wharf")),
      { label: "Woolwich Office", lat: 51.4916, lng: 0.0718 },
    ];

    for (const pinA of workplaces) {
      for (const accessMode of ["walk", "cycle", "walk,cycle"] as const) {
        const response = demoEngine.computeIsochrone({
          requestId: 1,
          mode: "p90",
          trip: "morning",
          pinA,
          pinB: null,
          maxCutoffMins: 60,
          accessMode,
        });
        const localPlaces = buildLocalPlaces(response.cells);

        const woolwich = matchLocalPlaces("Woolwich", localPlaces).places[0];
        expect(woolwich).toEqual({
          id: "station:woolwich",
          label: "Woolwich",
          subtitle: "Station",
          lat: woolwichLat,
          lng: woolwichLng,
          source: "station",
        });
        expect([woolwich?.lat, woolwich?.lng]).not.toEqual([
          wrongNeighborLat,
          wrongNeighborLng,
        ]);

        // Every demo station indexed by buildLocalPlaces must resolve to its
        // exact getStationHex(id) coordinates, and every canonical station hex
        // must carry nearestStationMins === 0.
        const stationPlaces = localPlaces.filter(
          (place) => place.source === "station",
        );
        expect(stationPlaces.length).toBeGreaterThan(50);
        const byH3 = new Map(
          response.cells.map((cell) => [cell.h3Index, cell]),
        );
        for (const place of stationPlaces) {
          const stationId = place.id.slice("station:".length);
          const expectedHex = demoEngine.getStationHex(stationId);
          expect(expectedHex).not.toBeNull();
          const [expectedLat, expectedLng] = cellToLatLng(expectedHex!);
          expect([place.lat, place.lng]).toEqual([expectedLat, expectedLng]);

          const cell = byH3.get(expectedHex!);
          expect(cell?.nearestStationId).toBe(stationId);
          expect(cell?.nearestStationMins).toBe(0);
        }
      }
    }
  });

  it("returns transitNetwork once in INIT_READY and omits it from ISOCHRONE_RESULT", async () => {
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
    });

    await handler({ type: "INIT", requestId: 1, config: {} });
    const initMsg = messages[0];
    expect(initMsg?.type).toBe("INIT_READY");
    if (initMsg?.type === "INIT_READY") {
      expect(initMsg.transitNetwork?.lines.features.length).toBeGreaterThan(40);
      expect(initMsg.transitNetwork?.stations.features.length).toBeGreaterThan(
        25,
      );
    }

    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: hubToPinInput(getOfficeHub("kings_cross")),
        pinB: null,
        maxCutoffMins: 60,
      },
    });
    const isoMsg = messages[1];
    expect(isoMsg?.type).toBe("ISOCHRONE_RESULT");
    if (isoMsg?.type === "ISOCHRONE_RESULT") {
      expect("transitNetwork" in isoMsg.payload).toBe(false);
    }
  });

  it("extracts transitNetwork from LCMT v1 timetableBytes in WASM INIT_READY using canonical entrance coordinates", async () => {
    const stopNames = [
      "King's Cross St. Pancras",
      "Oxford Circus",
      "King's Cross St. Pancras (Victoria)",
      "Oxford Circus (Victoria)",
    ];
    const routeName = "Victoria line to Brixton";
    const encoder = new TextEncoder();
    const stopNameChunks = stopNames.map((name) => encoder.encode(name));
    const routeNameChunk = encoder.encode(routeName);

    const stopNameOffsets = [0];
    for (const chunk of stopNameChunks) {
      stopNameOffsets.push(stopNameOffsets.at(-1)! + chunk.length);
    }
    const stopNameBytesLen = stopNameOffsets.at(-1)!;
    const routeNameBytesLen = routeNameChunk.length;

    // Minimal valid LCMT v1: 4 stops, 1 route (stops [2, 3]), 1 trip, 0 transfers.
    const totalBytes =
      36 +
      4 * 5 + // stop_route_offsets
      2 * 2 + // stop_routes
      4 * 2 + // route_stop_offsets
      4 * 2 + // route_trip_offsets
      1 + // route_mode
      2 + // route_line_id
      2 * 2 + // route_stops
      4 * 2 + // trip_stop_time_offsets
      1 + // trip_window_mask
      2 + // trip_delay_profile_id
      2 * 2 + // arrivals
      2 * 2 + // departures
      4 * 5 + // transfer_offsets
      4 * 5 + // stop_name_offsets
      stopNameBytesLen +
      4 * 2 + // route_name_offsets
      routeNameBytesLen;
    const buf = new ArrayBuffer(totalBytes);
    const view = new DataView(buf);
    const timetableBytes = new Uint8Array(buf);
    timetableBytes.set([76, 67, 77, 84], 0); // "LCMT"
    view.setUint16(4, 1, true);
    view.setUint16(6, 0, true);
    view.setUint32(8, 4, true); // numStops
    view.setUint32(12, 1, true); // numRoutes
    view.setUint32(16, 1, true); // numTrips
    view.setUint32(20, 2, true); // numRouteStops
    view.setUint32(24, 2, true); // numStopTimes
    view.setUint32(28, 0, true); // numTransfers
    view.setUint32(32, 2, true); // numStopRoutes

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
        timetableBytes[offset] = v;
        offset += 1;
      }
    };

    writeU32s([0, 0, 0, 1, 2]); // stop_route_offsets (stops 2 & 3 on route 0)
    writeU16s([0, 0]); // stop_routes
    writeU32s([0, 2]); // route_stop_offsets
    writeU32s([0, 1]); // route_trip_offsets (1 trip)
    writeU8s([0]); // route_mode (0 = Tube)
    writeU16s([0]); // route_line_id
    writeU16s([2, 3]); // route_stops (King's Cross Victoria -> Oxford Circus Victoria)
    writeU32s([0, 2]); // trip_stop_time_offsets
    writeU8s([1]); // trip_window_mask
    writeU16s([0xffff]); // trip_delay_profile_id
    writeU16s([480, 485]); // arrivals
    writeU16s([480, 485]); // departures
    writeU32s([0, 0, 0, 0, 0]); // transfer_offsets
    writeU32s(stopNameOffsets);
    for (const chunk of stopNameChunks) {
      timetableBytes.set(chunk, offset);
      offset += chunk.length;
    }
    writeU32s([0, routeNameBytesLen]);
    timetableBytes.set(routeNameChunk, offset);
    offset += routeNameBytesLen;
    expect(offset).toBe(totalBytes);

    const baseBundle = makeMockBundle();
    const bundle: RemoteSnapshotBundle = {
      ...baseBundle,
      timetableBytes,
      timetable: {
        magic: "LCMT",
        version: 1,
        flags: 0,
        numStops: 4,
        numRoutes: 1,
        numTrips: 1,
        numRouteStops: 2,
        numStopTimes: 2,
        numTransfers: 0,
        numStopRoutes: 2,
      },
      // Entrance 0 ("King's Cross St. Pancras") closest to first (walk 2 vs 9);
      // Entrance 1 ("Oxford Circus") mapped to second (walk 3).
      walks: {
        header: {
          ...baseBundle.walks.header,
          numHexes: 2,
          numStations: 2,
          numEdges: 3,
        },
        hexH3Indices: [first, second],
        stationEdgeOffsets: new Uint32Array([0, 2, 3]),
        edgeHexIds: new Uint16Array([0, 1, 1]),
        edgeWalkMins: new Uint8Array([2, 9, 3]),
      },
    };

    const router = {
      num_stops: () => 4,
      num_hexes: () => 2,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 2,
        scheduled_mins: [15, 20],
        p50_mins: [18, 23],
        p90_mins: [25, 30],
      })),
      explain_hex_with_access: vi.fn(),
    };

    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => bundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });

    const [firstLat, firstLng] = cellToLatLng(first);
    const [secondLat, secondLng] = cellToLatLng(second);
    const initMsg = messages[0];
    expect(initMsg?.type).toBe("INIT_READY");
    if (initMsg?.type === "INIT_READY") {
      expect(initMsg.engineSource).toBe("wasm");
      expect(initMsg.transitNetwork?.lines.features).toEqual([
        {
          type: "Feature",
          properties: {
            lineName: "Victoria",
            mode: "tube",
            color: "#0098D4",
          },
          geometry: {
            type: "LineString",
            coordinates: [
              [firstLng, firstLat],
              [secondLng, secondLat],
            ],
          },
        },
      ]);
      expect(initMsg.transitNetwork?.stations.features).toEqual([
        {
          type: "Feature",
          properties: {
            name: "King's Cross St. Pancras",
            color: "#0098D4",
          },
          geometry: {
            type: "Point",
            coordinates: [firstLng, firstLat],
          },
        },
        {
          type: "Feature",
          properties: {
            name: "Oxford Circus",
            color: "#0098D4",
          },
          geometry: {
            type: "Point",
            coordinates: [secondLng, secondLat],
          },
        },
      ]);
    }
  });

  it("attaches decoded LCMN neighbourhood metadata and lazily caches quickTrips in WasmEngine", () => {
    const soho = getOfficeHub("soho");
    const sohoHex = latLngToCell(soho.lat, soho.lng, 9);
    const homeHex = latLngToCell(51.4641, -0.1703, 9);
    const heathrowHex = latLngToCell(51.4713, -0.4524, 9);
    const ordered = [sohoHex, homeHex, heathrowHex].sort((a, b) =>
      BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1,
    );
    const sohoIdx = ordered.indexOf(sohoHex);
    const homeIdx = ordered.indexOf(homeHex);
    const heathrowIdx = ordered.indexOf(heathrowHex);

    const bundle: RemoteSnapshotBundle = {
      ...makeMockBundle(),
      walks: {
        header: {
          magic: "LCMW",
          version: 1,
          flags: 0,
          numHexes: 3,
          numStations: 3,
          numEdges: 3,
        },
        hexH3Indices: ordered,
        stationEdgeOffsets: new Uint32Array([0, 1, 2, 3]),
        edgeHexIds: new Uint16Array([sohoIdx, homeIdx, heathrowIdx]),
        edgeWalkMins: new Uint8Array([3, 4, 5]),
      },
      rents: {
        header: { magic: "LCMR", version: 1, flags: 0, numHexes: 3 },
        hexH3Indices: ordered,
        medianRentGbp: new Uint16Array([2600, 2100, 1900]),
        medianRent1BedGbp: new Uint16Array([2100, 1750, 1550]),
        medianRent2BedGbp: new Uint16Array([2700, 2250, 2000]),
        medianRent3BedGbp: new Uint16Array([3500, 2900, 2600]),
        medianPriceKGbp: new Uint16Array([900, 620, 500]),
        priceSalesCount: new Uint16Array([0, 0, 0]),
        lastSoldDays: new Uint16Array([0, 0, 0]),
      },
      neighbourhood: {
        header: {
          magic: "LCMN",
          version: 1,
          flags: 0,
          numHexes: 3,
          stringTableBytes: 34,
        },
        hexH3Indices: ordered,
        boroughNameIdx: new Uint16Array(
          ordered.map((h) => (h === homeHex ? 3 : h === sohoHex ? 4 : 0)),
        ),
        outcodeIdx: new Uint16Array(
          ordered.map((h) => (h === homeHex ? 1 : h === sohoHex ? 2 : 0)),
        ),
        councilTaxBandDGbp: new Uint16Array(
          ordered.map((h) => (h === homeHex ? 1015 : 0)),
        ),
        parkWalkMins: new Uint8Array(
          ordered.map((h) => (h === homeHex ? 4 : 255)),
        ),
        supermarketWalkMins: new Uint8Array(
          ordered.map((h) => (h === homeHex ? 2 : 255)),
        ),
        gymWalkMins: new Uint8Array(
          ordered.map((h) => (h === homeHex ? 6 : 255)),
        ),
        gigabitPct: new Uint8Array(
          ordered.map((h) => (h === homeHex ? 92 : 255)),
        ),
        medianDownloadMbps: new Uint16Array(
          ordered.map((h) => (h === sohoHex ? 180 : 0)),
        ),
        no2Ugm3X10: new Uint16Array(
          ordered.map((h) => (h === homeHex ? 224 : 0)),
        ),
        pm25Ugm3X10: new Uint16Array(
          ordered.map((h) => (h === homeHex ? 98 : 0)),
        ),
        stringTable: ["", "SW11", "W1F", "Wandsworth", "Westminster"],
      },
    };

    const queryIso = vi.fn((stop: number) => ({
      num_hexes: 3,
      scheduled_mins: ordered.map((_, idx) =>
        stop === 0
          ? idx === sohoIdx
            ? 4
            : 18
          : stop === 2
            ? idx === heathrowIdx
              ? 6
              : 41
            : 14,
      ),
      p50_mins: ordered.map((_, idx) =>
        stop === 0
          ? idx === sohoIdx
            ? 5
            : 21
          : stop === 2
            ? idx === heathrowIdx
              ? 7
              : 46
            : 16,
      ),
      p90_mins: ordered.map((_, idx) =>
        stop === 0
          ? idx === sohoIdx
            ? 7
            : 26
          : stop === 2
            ? idx === heathrowIdx
              ? 9
              : 52
            : 20,
      ),
    }));
    const explainHex = vi.fn((id: number) => ({
      hex_index: BigInt(id),
      h3_index: BigInt(`0x${ordered[id]!}`),
      best_station_name: "Clapham Junction",
      walk_mins: 4,
      scheduled_mins: 18,
      p50_mins: 21,
      p90_mins: 26,
      legs: [],
    }));
    const router = {
      num_stops: () => 3,
      num_hexes: () => 3,
      stop_name: (id: number) =>
        [
          "Tottenham Court Road",
          "King's Cross St. Pancras",
          "Heathrow Terminals 2 & 3",
        ][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from(ordered.map((h) => BigInt(`0x${h}`))),
      ),
      query_isochrone_with_access: queryIso,
      explain_hex_with_access: explainHex,
    };
    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    // SW11 is south of the Thames, unlike W1F.
    expect(wasmEngine.getNearStations().southBank).toEqual(new Set([homeHex]));

    // Show borough rents only when the snapshot has them and knows boroughs.
    const wandsworth = { month: "2026-11", oneYearPct: 2.9, fiveYearPct: 36.5 };
    const trendIn = (hex: string, overrides: Partial<RemoteSnapshotBundle>) =>
      new WasmEngine(
        {
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router },
        },
        {
          ...bundle,
          manifest: {
            schemaVersion: 1,
            snapshotId: "test",
            builtAtUtc: "2026-12-30T00:00:00Z",
            modes: ["Tube"],
            coverageNote: "Test",
            stations: 3,
            hexes: 3,
            delayProfiles: 0,
            rentTrends: new Map([["Wandsworth", wandsworth]]),
          },
          ...overrides,
        },
      ).explainHex(hex, "p90", "morning", hubToPinInput(soho), null)
        .neighbourhood?.boroughRentTrend;
    expect(trendIn(homeHex, {})).toEqual(wandsworth);
    expect(trendIn(sohoHex, {})).toBeNull();
    expect(trendIn(homeHex, { manifest: undefined })).toBeUndefined();
    expect(
      trendIn(homeHex, {
        neighbourhood: {
          ...bundle.neighbourhood!,
          boroughNameIdx: new Uint16Array(3),
        },
      }),
    ).toBeUndefined();
    queryIso.mockClear();

    // Zero startup queries for quickTrips.
    expect(queryIso).not.toHaveBeenCalled();

    const pinA = hubToPinInput(getOfficeHub("kings_cross"));
    wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA,
      pinB: null,
      maxCutoffMins: 60,
    });
    // computeIsochrone only runs morning for pinA (1 call), never quickTrips.
    expect(queryIso).toHaveBeenCalledTimes(1);

    /** Explain an area, then time its quick trips if they need a search. */
    const openArea = (hex: string, maxAccessMins = 30, ...places: PinInput[]) => {
      const exp = wasmEngine.explainHex(
        hex,
        "p90",
        "morning",
        pinA,
        null,
        undefined,
        "walk",
        maxAccessMins,
        places,
      );
      expect(exp.quickTripsStatus).toBe(exp.quickTrips ? undefined : "timing");
      return exp.quickTrips
        ? exp
        : {
            ...exp,
            quickTrips: wasmEngine.quickCheckTrips(
              hex,
              "walk",
              maxAccessMins,
              places,
            ),
          };
    };
    // The first area's details come back without waiting for its quick trips.
    const details = wasmEngine.explainHex(homeHex, "p90", "morning", pinA, null);
    expect(details).not.toHaveProperty("quickTrips");
    expect(details.quickTripsStatus).toBe("timing");
    expect(queryIso).toHaveBeenCalledTimes(1);

    // Timing them computes Soho (stop 0, named preset station) and Heathrow (stop 2, 5m snap walk) once.
    const exp1 = openArea(homeHex);
    expect(queryIso).toHaveBeenCalledTimes(3);
    const sohoCall = queryIso.mock.calls[1] as unknown[];
    expect(sohoCall.slice(0, 4)).toEqual([
      0,
      0,
      DEFAULT_COMMUTE_TIMES.morningArriveMins,
      1,
    ]);
    const heathrowCall = queryIso.mock.calls[2] as unknown[];
    expect(heathrowCall.slice(0, 4)).toEqual([
      2,
      0,
      DEFAULT_COMMUTE_TIMES.morningArriveMins - 5,
      1,
    ]);
    expect(exp1.neighbourhood).toEqual({
      boroughName: "Wandsworth",
      outcode: "SW11",
      councilTaxBandDGbp: 1015,
      parkWalkMins: 4,
      supermarketWalkMins: 2,
      gymWalkMins: 6,
      gigabitPct: 92,
      no2Ugm3: 22.4,
      pm25Ugm3: 9.8,
      compared: expect.objectContaining({
        park: expect.objectContaining({ level: 1 }),
        gigabit: expect.objectContaining({ level: 2 }),
        // The best of a bad lot isn't good.
        no2: expect.objectContaining({ level: 5 }),
      }),
    });
    expect("medianDownloadMbps" in exp1.neighbourhood!).toBe(false);
    expect(exp1.quickTrips).toEqual({
      presets: [
        {
          ...hubToPinInput(soho),
          times: { scheduledMins: 18, p50Mins: 21, p90Mins: 26 },
        },
        // This network has none of the Shoreditch stations.
        { ...SHOREDITCH_PIN, times: NO_TIMES },
        {
          ...HEATHROW_PIN,
          times: { scheduledMins: 41 + 5, p50Mins: 46 + 5, p90Mins: 52 + 5 },
        },
        { ...GATWICK_PIN, times: NO_TIMES },
      ],
    });

    // Second explainHex with the same access settings reuses the cached quickTrips lookup.
    const exp2 = wasmEngine.explainHex(sohoHex, "p90", "morning", pinA, null);
    expect(queryIso).toHaveBeenCalledTimes(3);
    expect(exp2.neighbourhood).toEqual({
      boroughName: "Westminster",
      outcode: "W1F",
      medianDownloadMbps: 180,
      compared: expect.anything(),
    });
    expect(tripTo(exp2, "Soho").p90Mins).toBeLessThanOrEqual(10);
    expect(tripTo(exp2, "Heathrow").p90Mins).toBe(52 + 5);

    // Changing maxAccessMins replaces the single active quickTrips cache slot.
    openArea(homeHex, 15);
    expect(queryIso).toHaveBeenCalledTimes(6);
    openArea(sohoHex, 15);
    expect(queryIso).toHaveBeenCalledTimes(6);
    // Returning to 30m recomputes rather than keeping an unbounded map of past limits.
    openArea(homeHex);
    expect(queryIso).toHaveBeenCalledTimes(9);

    // Each added place costs one query, which other areas and renames reuse.
    const explainPlaces = (hex: string, ...places: PinInput[]) =>
      openArea(hex, 30, ...places).quickTrips?.places;
    const mum = { lat: 51.4641, lng: -0.1703, label: "Mum" };
    const unmapped = { lat: 51.9, lng: 0.6, label: "Farm" };
    const mumTimes = {
      scheduledMins: 14 + 4,
      p50Mins: 16 + 4,
      p90Mins: 20 + 4,
    };
    expect(explainPlaces(sohoHex, mum, unmapped)).toEqual([
      { ...mum, times: mumTimes },
      { ...unmapped, times: NO_TIMES },
    ]);
    expect(queryIso).toHaveBeenCalledTimes(10);
    explainPlaces(heathrowHex, { ...mum, label: "Mother" }, unmapped);
    expect(queryIso).toHaveBeenCalledTimes(10);
    // Timing an added place alone never repeats the workplace routing.
    const workplaceCalls = explainHex.mock.calls.length;
    const quickTrips = wasmEngine.quickCheckTrips(sohoHex, "walk", 30, [mum]);
    expect(quickTrips.places).toEqual([{ ...mum, times: mumTimes }]);
    expect(explainHex).toHaveBeenCalledTimes(workplaceCalls);
    expect(queryIso).toHaveBeenCalledTimes(10);
    // Dropping a place frees its result, so adding it back queries again.
    expect(explainPlaces(sohoHex)).toBeUndefined();
    explainPlaces(sohoHex, mum);
    expect(queryIso).toHaveBeenCalledTimes(11);
    // A nearby place with no station of its own is still a walk away.
    const walkTo = (metresNorth: number, maxAccessMins: number) => {
      const place = { lat: soho.lat + metresNorth / 111_195, lng: soho.lng, label: "Gym" };
      const trips = wasmEngine.quickCheckTrips(sohoHex, "walk", maxAccessMins, [place]);
      return trips.places?.[0]?.times.p90Mins;
    };
    expect(walkTo(1250, 15)).toBe(19);
    expect(walkTo(2500, 30)).toBeNull();
    expect(walkTo(2500, 45)).toBe(40);
  });

  it("provides deterministic neighbourhood metadata and quickTrips in LondonDemoEngine", () => {
    const demo = new LondonDemoEngine();
    const claphamHex = demo.getStationHex("clapham_junction")!;
    const pinA = hubToPinInput(getOfficeHub("kings_cross"));
    const exp1 = demo.explainHex(claphamHex, "p90", "morning", pinA, null);
    const exp2 = demo.explainHex(claphamHex, "p90", "morning", pinA, null);

    expect(exp1.neighbourhood).toEqual(exp2.neighbourhood);
    expect(exp1.neighbourhood?.boroughName).toBe("Wandsworth");
    expect(exp1.neighbourhood?.outcode).toBe("SW11");
    expect(exp1.neighbourhood?.councilTaxBandDGbp).toBe(1015);
    expect(getMonthlyCouncilTaxGbp(exp1.neighbourhood?.councilTaxBandDGbp)).toBe(85);
    expect(getMonthlyCouncilTaxGbp(undefined)).toBeNull();
    expect(getMonthlyCouncilTaxGbp(0)).toBeNull();
    expect(exp1.neighbourhood?.parkWalkMins).toBeGreaterThan(0);
    expect(exp1.neighbourhood?.supermarketWalkMins).toBeGreaterThan(0);
    expect(exp1.neighbourhood?.gymWalkMins).toBeGreaterThan(0);
    expect(Object.keys(exp1.neighbourhood!.schoolWalks!)).toEqual([
      ...SCHOOL_KEYS,
    ]);
    expect(exp1.neighbourhood?.gpWalkMins).toBeGreaterThan(0);
    expect(exp1.neighbourhood?.hospitalWalkMins).toBeGreaterThan(0);
    expect(exp1.neighbourhood?.gigabitPct).toBeGreaterThanOrEqual(50);
    expect(exp1.neighbourhood?.no2Ugm3).toBeGreaterThan(0);
    expect(exp1.neighbourhood?.pm25Ugm3).toBeGreaterThan(0);
    expect(exp1.quickTrips).toEqual(exp2.quickTrips);
    const p90To = (hubId: string) =>
      demo.explainHex(
        claphamHex,
        "p90",
        "morning",
        hubToPinInput(getOfficeHub(hubId)),
        null,
      ).p90Mins;
    expect(tripTo(exp1, "Soho").p90Mins).toBe(p90To("soho"));
    expect(p90To("soho")).not.toBe(p90To("mayfair"));
    expect(tripTo(exp1, "Heathrow").p90Mins).toBeGreaterThan(0);
  });

  it("propagates LCMN v2 school/GP/hospital fields and maps Tram and RiverBus modes in WasmEngine", () => {
    const homeHex = latLngToCell(51.4641, -0.1703, 9);
    const otherHex = latLngToCell(51.5035, -0.0195, 9);
    const ordered = [homeHex, otherHex].sort((a, b) =>
      BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1,
    );
    const homeIdx = ordered.indexOf(homeHex);
    const otherIdx = ordered.indexOf(otherHex);

    const bundle: RemoteSnapshotBundle = {
      ...makeMockBundle(),
      walks: {
        header: {
          magic: "LCMW",
          version: 1,
          flags: 0,
          numHexes: 2,
          numStations: 2,
          numEdges: 2,
        },
        hexH3Indices: ordered,
        stationEdgeOffsets: new Uint32Array([0, 1, 2]),
        edgeHexIds: new Uint16Array([homeIdx, otherIdx]),
        edgeWalkMins: new Uint8Array([4, 5]),
      },
      rents: {
        header: { magic: "LCMR", version: 1, flags: 0, numHexes: 2 },
        hexH3Indices: ordered,
        medianRentGbp: new Uint16Array([2000, 2200]),
        medianRent1BedGbp: new Uint16Array([1650, 1850]),
        medianRent2BedGbp: new Uint16Array([2150, 2400]),
        medianRent3BedGbp: new Uint16Array([2800, 3100]),
        medianPriceKGbp: new Uint16Array([550, 610]),
        priceSalesCount: new Uint16Array([0, 0]),
        lastSoldDays: new Uint16Array([0, 0]),
      },
      neighbourhood: {
        header: {
          magic: "LCMN",
          version: 2,
          flags: 0,
          numHexes: 2,
          stringTableBytes: 22,
        },
        hexH3Indices: ordered,
        boroughNameIdx: new Uint16Array(ordered.map(() => 2)),
        outcodeIdx: new Uint16Array(ordered.map(() => 1)),
        councilTaxBandDGbp: new Uint16Array(ordered.map(() => 1015)),
        parkWalkMins: new Uint8Array(ordered.map(() => 4)),
        supermarketWalkMins: new Uint8Array(ordered.map(() => 2)),
        gymWalkMins: new Uint8Array(ordered.map(() => 6)),
        gigabitPct: new Uint8Array(ordered.map(() => 92)),
        medianDownloadMbps: new Uint16Array(ordered.map(() => 0)),
        no2Ugm3X10: new Uint16Array(ordered.map(() => 224)),
        pm25Ugm3X10: new Uint16Array(ordered.map(() => 98)),
        schoolWalkMins: new Uint8Array(
          ordered.map((h) => (h === homeHex ? 5 : 255)),
        ),
        gpWalkMins: new Uint8Array(
          ordered.map((h) => (h === homeHex ? 3 : 255)),
        ),
        hospitalWalkMins: new Uint8Array(
          ordered.map((h) => (h === homeHex ? 17 : 255)),
        ),
        stringTable: ["", "SW11", "Wandsworth"],
      },
    };

    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["King's Cross St. Pancras", "Canary Wharf"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from(ordered.map((h) => BigInt(`0x${h}`))),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 2,
        scheduled_mins: [20, 22],
        p50_mins: [22, 24],
        p90_mins: [28, 30],
      })),
      explain_hex_with_access: vi.fn((id: number) => ({
        hex_index: BigInt(id),
        h3_index: BigInt(`0x${ordered[id]!}`),
        best_station_name: "Wimbledon Tram",
        walk_mins: 4,
        scheduled_mins: 20,
        p50_mins: 22,
        p90_mins: 28,
        legs: [
          {
            kind: "Transit" as const,
            route_name: "Tram",
            mode: "Tram" as const,
            from_stop_name: "Wimbledon Tram",
            to_stop_name: "East Croydon",
            duration_mins: 12,
            p_cancel_bps: 150,
            p90_delay_s: 240,
          },
          {
            kind: "Transit" as const,
            route_name: "RB1",
            mode: "RiverBus" as const,
            from_stop_name: "Greenwich Pier",
            to_stop_name: "Canary Wharf Pier",
            duration_mins: 8,
            p_cancel_bps: 200,
            p90_delay_s: 300,
          },
        ],
      })),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );
    const pinA = hubToPinInput(getOfficeHub("kings_cross"));
    const expHome = wasmEngine.explainHex(homeHex, "p90", "morning", pinA, null);
    expect(expHome.neighbourhood?.schoolWalks).toEqual({ good_any: 5 });
    expect(expHome.neighbourhood?.gpWalkMins).toBe(3);
    expect(expHome.neighbourhood?.hospitalWalkMins).toBe(17);
    expect(expHome.legs.map((leg) => leg.mode)).toEqual(["tram", "river_bus"]);

    // 255 means no match in range for a school, and no data for the others.
    const expOther = wasmEngine.explainHex(
      otherHex,
      "p90",
      "morning",
      pinA,
      null,
    );
    expect(expOther.neighbourhood?.schoolWalks).toEqual({ good_any: null });
    expect(expOther.neighbourhood?.gpWalkMins).toBeUndefined();
    expect(expOther.neighbourhood?.hospitalWalkMins).toBeUndefined();

    // Say there is no hospital nearby only when the NHS list was searched.
    const hospitalWith = (sources?: Record<string, string>, blank = false) =>
      new WasmEngine(
        {
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router },
        },
        {
          ...bundle,
          manifest: {
            schemaVersion: 1,
            snapshotId: "test",
            builtAtUtc: "2026-12-30T00:00:00Z",
            modes: ["Tube"],
            coverageNote: "Test",
            stations: 2,
            hexes: 2,
            delayProfiles: 1,
            ...(sources ? { sources } : {}),
          },
          neighbourhood: {
            ...bundle.neighbourhood!,
            ...(blank ? { hospitalWalkMins: new Uint8Array([255, 255]) } : {}),
          },
        },
      ).explainHex(otherHex, "p90", "morning", pinA, null).neighbourhood!;
    const nhs = { neighbourhood: "ONSPD + OSM + NHS + Ofsted" };
    expect(hospitalWith(nhs).hospitalWalkMins).toBeNull();
    // The build leaves out some GPs, so a blank one is never a sure none.
    expect(hospitalWith(nhs)).not.toHaveProperty("gpWalkMins");
    for (const unsure of [
      hospitalWith(),
      hospitalWith({ neighbourhood: "ONSPD + OSM + Ofsted" }),
      hospitalWith({ neighbourhood: "r2:snapshots/latest/neighbourhood.bin" }),
      hospitalWith(nhs, true),
    ]) {
      expect(unsure).not.toHaveProperty("hospitalWalkMins");
    }

    // Offer only the choices each kind of file can answer.
    const engineWith = (patch: Partial<NeighbourhoodSnapshot>) =>
      new WasmEngine(
        {
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router },
        },
        { ...bundle, neighbourhood: { ...bundle.neighbourhood!, ...patch } },
      );
    const schoolWalks = (patch: Partial<NeighbourhoodSnapshot>) =>
      engineWith(patch).explainHex(homeHex, "p90", "morning", pinA, null)
        .neighbourhood?.schoolWalks;
    const minutes = (home: number, other = 255) =>
      new Uint8Array(ordered.map((h) => (h === homeHex ? home : other)));
    const blank = minutes(255);
    const v3 = {
      good_primary: minutes(5),
      good_secondary: minutes(9),
      outstanding_any: minutes(14),
      outstanding_primary: minutes(14),
      outstanding_secondary: minutes(255, 30),
      expected_any: minutes(4),
      expected_primary: minutes(4),
      expected_secondary: minutes(9),
    };
    expect(schoolWalks({ schoolOptionWalkMins: v3 })).toEqual({
      expected_any: 4,
      expected_primary: 4,
      expected_secondary: 9,
      good_any: 5,
      good_primary: 5,
      good_secondary: 9,
      outstanding_any: 14,
      outstanding_primary: 14,
      outstanding_secondary: null,
    });
    // Built from a file without school types.
    expect(
      schoolWalks({
        schoolOptionWalkMins: {
          good_primary: blank,
          good_secondary: blank,
          outstanding_any: minutes(14),
          outstanding_primary: blank,
          outstanding_secondary: blank,
          expected_any: minutes(4),
          expected_primary: blank,
          expected_secondary: blank,
        },
      }),
    ).toEqual({ expected_any: 4, good_any: 5, outstanding_any: 14 });
    // Built from an Ofsted file from before report cards.
    expect(
      schoolWalks({
        schoolOptionWalkMins: {
          ...v3,
          expected_any: blank,
          expected_primary: blank,
          expected_secondary: blank,
        },
      }),
    ).toEqual({
      good_any: 5,
      good_primary: 5,
      good_secondary: 9,
      outstanding_any: 14,
      outstanding_primary: 14,
      outstanding_secondary: null,
    });
    // Built without Ofsted data, and version 1.
    expect(schoolWalks({ schoolWalkMins: blank })).toBeUndefined();
    expect(schoolWalks({ schoolWalkMins: undefined })).toBeUndefined();

    // Give the area limits only the columns with something in them.
    const nb = bundle.neighbourhood!;
    expect(engineWith({ schoolOptionWalkMins: v3 }).getAreaFigures()).toEqual({
      h3Indexes: nb.hexH3Indices,
      parkWalkMins: nb.parkWalkMins,
      supermarketWalkMins: nb.supermarketWalkMins,
      gymWalkMins: nb.gymWalkMins,
      schoolWalkMins: { good_any: nb.schoolWalkMins, ...v3 },
      no2Ugm3X10: nb.no2Ugm3X10,
      councilTaxBandDGbp: nb.councilTaxBandDGbp,
    });
    const noiseDb = minutes(0);
    expect(engineWith({ noiseDb }).getAreaFigures()).toMatchObject({ noiseDb });
    expect(engineWith({ noiseDb: blank }).getAreaFigures()).not.toHaveProperty(
      "noiseDb",
    );
    const greenSpacePct = minutes(0);
    expect(engineWith({ greenSpacePct }).getAreaFigures()).toMatchObject({
      greenSpacePct,
    });
    expect(
      engineWith({ greenSpacePct: blank }).getAreaFigures(),
    ).not.toHaveProperty("greenSpacePct");
    const noAir = { no2Ugm3X10: new Uint16Array(ordered.length) };
    expect(engineWith(noAir).getAreaFigures()).not.toHaveProperty("no2Ugm3X10");
    expect(
      engineWith({
        ...noAir,
        councilTaxBandDGbp: new Uint16Array(ordered.length),
        parkWalkMins: blank,
        supermarketWalkMins: blank,
        gymWalkMins: blank,
        schoolWalkMins: blank,
      }).getAreaFigures(),
    ).toBeUndefined();

    // Tell an unknown area apart from a file without noise and flood risk.
    const explain = (h3: string, patch: Partial<NeighbourhoodSnapshot>) =>
      new WasmEngine(
        {
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router },
        },
        { ...bundle, neighbourhood: { ...bundle.neighbourhood!, ...patch } },
      ).explainHex(h3, "p90", "morning", pinA, null).neighbourhood;
    const v4 = { noiseDb: minutes(57), floodPct: minutes(0) };
    expect(explain(homeHex, v4)).toMatchObject({ noiseDb: 57, floodPct: 0 });
    expect(explain(otherHex, v4)).toMatchObject({
      noiseDb: null,
      floodPct: null,
    });
    expect(explain(homeHex, {})).not.toHaveProperty("noiseDb");
    expect(explain(homeHex, {})).not.toHaveProperty("floodPct");
    // Likewise for convenience stores, which older files don't have.
    const v5 = { convenienceWalkMins: minutes(3) };
    expect(explain(homeHex, v5)).toMatchObject({ convenienceWalkMins: 3 });
    expect(explain(otherHex, v5)).toMatchObject({ convenienceWalkMins: null });
    expect(explain(homeHex, {})).not.toHaveProperty("convenienceWalkMins");
    // And for 100 and 30 Mbps, where nobody getting them isn't unknown.
    const v6 = { broadband100Pct: minutes(0), broadband30Pct: minutes(98) };
    expect(explain(homeHex, v6)).toMatchObject({
      broadband100Pct: 0,
      broadband30Pct: 98,
    });
    expect(explain(otherHex, v6)).toMatchObject({
      broadband100Pct: null,
      broadband30Pct: null,
    });
    expect(explain(homeHex, {})).not.toHaveProperty("broadband100Pct");
    expect(explain(homeHex, {})).not.toHaveProperty("broadband30Pct");
    // And for places to go out, where 255 is a count.
    const count = (home: number) =>
      Uint16Array.from(ordered, (h) => (h === homeHex ? home : 65535));
    const v7 = {
      goingOut: { pubs: count(0), restaurants: count(255), cafes: count(12) },
    };
    expect(explain(homeHex, v7)!.goingOut).toEqual({
      pubs: 0,
      restaurants: 255,
      cafes: 12,
    });
    expect(explain(otherHex, v7)!.goingOut).toBeNull();
    expect(explain(homeHex, {})).not.toHaveProperty("goingOut");
    // And for green space, where 0 is a figure.
    const v8 = { greenSpacePct: minutes(0) };
    expect(explain(homeHex, v8)!.greenSpacePct).toBe(0);
    expect(explain(otherHex, v8)!.greenSpacePct).toBeNull();
    expect(explain(homeHex, {})).not.toHaveProperty("greenSpacePct");
  });

  it("gives demo areas consistent school choices, some without a match", () => {
    const demo = new LondonDemoEngine();
    const pinA = hubToPinInput(getOfficeHub("kings_cross"));
    const { cells } = demo.computeIsochrone({
      requestId: 1,
      maxCutoffMins: 60,
      mode: "p90",
      trip: "morning",
      pinA,
      pinB: null,
    });
    const all = cells.flatMap(
      ({ h3Index }) =>
        demo.explainHex(h3Index, "p90", "morning", pinA, null).neighbourhood
          ?.schoolWalks ?? [],
    );
    expect(all.length).toBeGreaterThan(100);
    for (const walks of all) {
      const nearest = (rating: "expected" | "good" | "outstanding") =>
        Math.min(
          walks[`${rating}_primary`] ?? Infinity,
          walks[`${rating}_secondary`] ?? Infinity,
        );
      expect(walks.expected_any).toBe(nearest("expected"));
      expect(walks.expected_any).toBeGreaterThanOrEqual(0);
      expect(walks.expected_primary).toBeLessThanOrEqual(walks.good_primary!);
      expect(walks.expected_secondary).toBeLessThanOrEqual(
        walks.good_secondary!,
      );
      expect(walks.good_any).toBe(nearest("good"));
      expect(walks.outstanding_any).toBe(nearest("outstanding"));
      expect(walks.outstanding_primary).toBeGreaterThanOrEqual(
        walks.good_primary!,
      );
      expect(walks.outstanding_secondary ?? Infinity).toBeGreaterThanOrEqual(
        walks.good_secondary!,
      );
    }
    const unmatched = all.filter((w) => w.outstanding_secondary === null);
    expect(unmatched.length).toBeGreaterThan(0);
    expect(unmatched.length).toBeLessThan(all.length / 2);
  });

  it("handles both Uint16Array and plain number[] router isochrone results identically", () => {
    const bundle = makeMockBundle();
    const makeEngine = (useTypedArrays: boolean) => {
      const wrap = (values: number[]) =>
        useTypedArrays ? Uint16Array.from(values) : values;
      const router = {
        num_stops: () => 2,
        num_hexes: () => 2,
        stop_name: (id: number) =>
          ["Canary Wharf", "King's Cross St. Pancras"][id],
        load_walks: vi.fn(),
        load_cycles: vi.fn(),
        has_cycles: () => false,
        hex_h3_indices_for_access: vi.fn(() =>
          BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
        ),
        query_isochrone_with_access: vi.fn((stop: number, direction: number) => ({
          num_hexes: 2,
          scheduled_mins: wrap(
            stop === 0
              ? [direction ? 65535 : 30, direction ? 40 : 15]
              : [22, 65535],
          ),
          p50_mins: wrap(
            stop === 0
              ? [direction ? 65535 : 32, direction ? 43 : 18]
              : [25, 65535],
          ),
          p90_mins: wrap(
            stop === 0
              ? [65535, direction ? 49 : 25]
              : [31, 65535],
          ),
        })),
        explain_hex_with_access: vi.fn(),
      };
      return new WasmEngine(
        {
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router },
        },
        bundle,
      );
    };

    const typedEngine = makeEngine(true);
    const plainEngine = makeEngine(false);
    const pinA = hubToPinInput(getOfficeHub("canary_wharf"));
    const pinB = hubToPinInput(getOfficeHub("kings_cross"));
    const [secondLat, secondLng] = cellToLatLng(second);
    const customPin: PinInput = {
      label: "Custom near both stops",
      lat: secondLat,
      lng: secondLng,
    };

    for (const [trip, firstPin, secondPin] of [
      ["morning", pinA, null],
      ["evening", pinA, null],
      ["morning", pinA, pinB],
      ["morning", customPin, null],
    ] as const) {
      const request = {
        requestId: 1,
        maxCutoffMins: 60,
        mode: "p90" as const,
        trip,
        pinA: firstPin,
        pinB: secondPin,
      };
      const typedRes = typedEngine.computeIsochrone(request);
      const plainRes = plainEngine.computeIsochrone(request);
      expect(typedRes.cells).toEqual(plainRes.cells);
    }

    const morning = typedEngine.computeIsochrone({
      requestId: 2,
      maxCutoffMins: 60,
      mode: "p90",
      trip: "morning",
      pinA,
      pinB: null,
    });
    expect(
      morning.cells.map(({ scheduledMins, p50Mins, p90Mins }) => ({
        scheduledMins,
        p50Mins,
        p90Mins,
      })),
    ).toEqual([
      { scheduledMins: 30, p50Mins: 32, p90Mins: null },
      { scheduledMins: 15, p50Mins: 18, p90Mins: 25 },
    ]);

    const badRouter = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 2,
        scheduled_mins: Uint16Array.from([30]),
        p50_mins: Uint16Array.from([32, 18]),
        p90_mins: Uint16Array.from([40, 25]),
      })),
      explain_hex_with_access: vi.fn(),
    };
    const badEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => badRouter },
      },
      bundle,
    );
    expect(() =>
      badEngine.computeIsochrone({
        requestId: 3,
        maxCutoffMins: 60,
        mode: "p90",
        trip: "morning",
        pinA,
        pinB: null,
      }),
    ).toThrow("Router result does not match the walk table.");
  });

  it("omits rents for 3-arg WasmRouter.from_snapshots and keeps 4-arg compatibility", () => {
    const bundle = makeMockBundle();
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(),
      explain_hex_with_access: vi.fn(),
    };

    const calls3: unknown[][] = [];
    const from3 = function (
      _t: Uint8Array,
      _d: Uint8Array,
      _w: Uint8Array,
    ) {
      calls3.push([...arguments]);
      return router;
    };
    expect(from3.length).toBe(3);
    new WasmEngine(
      { default: async () => undefined, WasmRouter: { from_snapshots: from3 } },
      bundle,
    );
    expect(calls3).toEqual([
      [bundle.timetableBytes, bundle.delaysBytes, bundle.walksBytes],
    ]);

    const calls4: unknown[][] = [];
    const from4 = function (
      _t: Uint8Array,
      _d: Uint8Array,
      _w: Uint8Array,
      _r?: Uint8Array,
    ) {
      calls4.push([...arguments]);
      return router;
    };
    expect(from4.length).toBe(4);
    new WasmEngine(
      { default: async () => undefined, WasmRouter: { from_snapshots: from4 } },
      bundle,
    );
    expect(calls4).toEqual([
      [
        bundle.timetableBytes,
        bundle.delaysBytes,
        bundle.walksBytes,
        bundle.rentsBytes,
      ],
    ]);
  });

  it("uses h3_walks.bin OSM edges for hub direct walks and blocks bogus cross-Thames walks to Canary Wharf", () => {
    const cw = getOfficeHub("canary_wharf");
    const cwPin = hubToPinInput(cw);
    const cwHex = latLngToCell(cw.lat, cw.lng, 9);
    // North-bank hex on the Isle of Dogs (real OSM walk edge = 15 min).
    const mudchuteHex = latLngToCell(51.4902, -0.0149, 9);
    // South-bank hexes across the Thames with no OSM walk edge to Canary Wharf.
    const rotherhitheHex = "89194ad22cfffff";
    const greenwichPeninsulaHex = "89194ad2053ffff";
    const northGreenwichHex = "89194ad201bffff";

    const hexes = [
      cwHex,
      mudchuteHex,
      rotherhitheHex,
      greenwichPeninsulaHex,
      northGreenwichHex,
    ].sort((a, b) => (BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1));
    const idOf = (h3: string) => hexes.indexOf(h3);

    // Stop 0: Canary Wharf (walk edges only to north-bank cwHex=0m, mudchuteHex=15m).
    // Stop 1: North Greenwich (south-bank station serving the 3 south-bank hexes).
    const cwEdges = [
      [idOf(cwHex), 0],
      [idOf(mudchuteHex), 15],
    ].sort(([a], [b]) => a! - b!);
    const ngEdges = [
      [idOf(rotherhitheHex), 8],
      [idOf(greenwichPeninsulaHex), 6],
      [idOf(northGreenwichHex), 2],
    ].sort(([a], [b]) => a! - b!);

    const walksBytes = buildLcmw(
      hexes,
      [0, cwEdges.length, cwEdges.length + ngEdges.length],
      [...cwEdges.map(([id]) => id!), ...ngEdges.map(([id]) => id!)],
      [...cwEdges.map(([, m]) => m!), ...ngEdges.map(([, m]) => m!)],
    );
    const walks = parseH3WalksBinary(walksBytes);
    const base = makeMockBundle();
    const bundle: RemoteSnapshotBundle = {
      ...base,
      timetable: { ...base.timetable, numStops: 2 },
      walksBytes,
      walks,
      rents: {
        header: { magic: "LCMR", version: 2, flags: 0, numHexes: hexes.length },
        hexH3Indices: hexes,
        medianRentGbp: new Uint16Array(hexes.length).fill(2200),
        medianRent1BedGbp: new Uint16Array(hexes.length).fill(1800),
        medianRent2BedGbp: new Uint16Array(hexes.length).fill(2400),
        medianRent3BedGbp: new Uint16Array(hexes.length).fill(3000),
        medianPriceKGbp: new Uint16Array(hexes.length).fill(500),
        priceSalesCount: new Uint16Array(hexes.length).fill(0),
        lastSoldDays: new Uint16Array(hexes.length).fill(0),
      },
    };

    const stopNames = ["Canary Wharf", "North Greenwich"];
    // Transit takes 34 min from the south-bank hexes and 25 min from Mudchute.
    const transitMins = hexes.map((h) =>
      h === cwHex ? 0 : h === mudchuteHex ? 25 : 34,
    );
    const router = {
      num_stops: () => 2,
      num_hexes: () => hexes.length,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: () =>
        BigUint64Array.from(hexes.map((h) => BigInt(`0x${h}`))),
      query_isochrone_with_access: () => ({
        num_hexes: hexes.length,
        scheduled_mins: transitMins,
        p50_mins: transitMins,
        p90_mins: transitMins,
      }),
      explain_hex_with_access: (hex: number) => ({
        hex_index: hex,
        h3_index: BigInt(`0x${hexes[hex]!}`),
        best_station_name:
          hexes[hex] === mudchuteHex ? "Mudchute" : "North Greenwich",
        walk_mins: 5,
        access_mode: "walk",
        scheduled_mins: transitMins[hex]!,
        p50_mins: transitMins[hex]!,
        p90_mins: transitMins[hex]!,
        legs: [
          {
            kind: "Transit" as const,
            route_name: "Jubilee line",
            mode: "Tube" as const,
            from_stop_name: "North Greenwich",
            to_stop_name: "Canary Wharf",
            duration_mins: 29,
            p_cancel_bps: 0,
            p90_delay_s: 0,
          },
        ],
      }),
    };

    const engine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const iso = engine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: cwPin,
      pinB: null,
      maxCutoffMins: 60,
    });
    const byHex = new Map(iso.cells.map((c) => [c.h3Index, c]));

    // Mudchute uses its 15-min OSM walk edge from h3_walks.bin (beating 25-min transit).
    expect(byHex.get(mudchuteHex)?.p90Mins).toBe(15);
    const mudchuteExp = engine.explainHex(
      mudchuteHex,
      "p90",
      "morning",
      cwPin,
      null,
    );
    expect(mudchuteExp.walkMins).toBe(15);
    expect(mudchuteExp.legs).toEqual([]);

    // Walk speed scales the OSM edge (15 * 4.8 / 5.5 = 13 min faster).
    const faster = engine.atWalkSpeed("faster");
    expect(
      faster.explainHex(mudchuteHex, "p90", "morning", cwPin, null).walkMins,
    ).toBe(13);

    // None of the 3 south-bank hexes get bogus 15-30 min direct walks across the Thames.
    for (const southHex of [
      rotherhitheHex,
      greenwichPeninsulaHex,
      northGreenwichHex,
    ]) {
      expect(byHex.get(southHex)?.p90Mins).toBe(34);
      const exp = engine.explainHex(southHex, "p90", "morning", cwPin, null);
      expect(exp.p90Mins).toBe(34);
      expect(exp.directWalkMins).toBeUndefined();
      expect(exp.legs).toHaveLength(1);
    }

    // Custom workplace pin at Canary Wharf (no hubId) also avoids cross-Thames direct walks.
    const customCwPin = { label: "Canary Wharf Office", lat: cw.lat, lng: cw.lng };
    const customIso = engine.computeIsochrone({
      requestId: 2,
      mode: "p90",
      trip: "morning",
      pinA: customCwPin,
      pinB: null,
      maxCutoffMins: 60,
    });
    const customByHex = new Map(customIso.cells.map((c) => [c.h3Index, c]));
    for (const southHex of [
      rotherhitheHex,
      greenwichPeninsulaHex,
      northGreenwichHex,
    ]) {
      expect(customByHex.get(southHex)?.p90Mins).toBe(34);
      const exp = engine.explainHex(
        southHex,
        "p90",
        "morning",
        customCwPin,
        null,
      );
      expect(exp.directWalkMins).toBeUndefined();
      expect(exp.legs).toHaveLength(1);
    }
  });
});
