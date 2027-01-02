import { cellToLatLng, latLngToCell } from "h3-js";
import { describe, expect, it, vi } from "vitest";
import { getAreaTravel } from "../src/ui/monthlyCost";
import {
  findTripStopIds,
  findTripStops,
  readRouteStops,
  type RoutePattern,
  type RouteStops,
} from "../src/worker/routeStops";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  parseH3WalksBinary,
  type RemoteBusSnapshotBundle,
  type RemoteSnapshotBundle,
} from "../src/worker/snapshotClient";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import {
  getOfficeHub,
  hubToPinInput,
  type AreaRoutesRequest,
  type WorkerResponse,
} from "../src/worker/types";
import { WasmEngine } from "../src/worker/wasmEngine";
import { buildLcmtV1 } from "./buildTimetable";
import { readGoldenFile, readGoldenTimetable } from "./goldenTimetable";

const NONE = 65535;
const [MORNING, SATURDAY, EVENING] = [1, 2, 4];
const kingsCross = hubToPinInput(getOfficeHub("kings_cross"));
const canaryWharf = hubToPinInput(getOfficeHub("canary_wharf"));

function makeSyntheticPattern(
  stops: readonly number[],
  ...trips: (readonly (number | readonly [number, number])[])[]
): RoutePattern {
  return {
    stops: Uint16Array.from(stops),
    numTrips: trips.length,
    readWindows: () => MORNING,
    readTimes: (trip, position) => {
      const time = trips[trip]![position]!;
      return typeof time === "number" ? [time, time] : time;
    },
  };
}

describe("findTripStopIds parity with findTripStops", () => {
  it("matches findTripStops on LCMT patterns with fast readers", () => {
    const bytes = buildLcmtV1(
      ["A", "B", "C", "D", "E"],
      [
        {
          name: "Express",
          mode: 0,
          lineId: 0,
          stops: [0, 1, 2, 3, 4],
          trips: [
            {
              windowMask: MORNING,
              arrivals: [480, 485, NONE, 492, 500],
              departures: [480, 486, NONE, 493, 500],
            },
            {
              windowMask: EVENING,
              arrivals: [1000, 1005, 1010, 1015, 1020],
              departures: [1000, 1006, 1011, 1016, 1020],
            },
          ],
        },
        {
          name: "Loop",
          mode: 0,
          lineId: 1,
          stops: [0, 1, 0, 2, 0],
          trips: [
            {
              windowMask: MORNING,
              arrivals: [500, 505, 510, 515, 520],
              departures: [500, 505, 510, 515, 520],
            },
          ],
        },
      ],
    );
    const routes = readRouteStops(bytes);
    const queries = [
      ["Express", 0, 4, 480, 500, MORNING],
      ["Express", 0, 4, 1000, 1020, EVENING],
      ["Express", 0, 4, 480, 500, EVENING],
      ["Express", 4, 0, 500, 480, MORNING],
      ["Loop", 0, 2, 510, 515, MORNING],
      ["Loop", 0, 0, 510, 520, MORNING],
      ["Missing", 0, 1, 480, 485, MORNING],
    ] as const;

    for (const [route, from, to, dep, arr, mask] of queries) {
      const full = findTripStops(routes, route, from, to, dep, arr, mask);
      const ids = findTripStopIds(routes, route, from, to, dep, arr, mask);
      expect(ids).toEqual(full?.map((s) => s.stop));
    }
  });

  it("matches findTripStops on synthetic patterns without readArrival/readDeparture", () => {
    const routes: RouteStops = new Map([
      [
        "R",
        [
          makeSyntheticPattern(
            [1, 2, 3, 4, 5],
            [500, [NONE, NONE], [505, 507], [510, NONE], 520],
          ),
        ],
      ],
      ["Loop", [makeSyntheticPattern([5, 1, 5, 2, 5], [500, 505, 510, 515, 520])]],
    ]);
    expect(findTripStopIds(routes, "R", 1, 5, 500, 520, MORNING)).toEqual([3, 4]);
    expect(findTripStopIds(routes, "R", 5, 1, 520, 500, MORNING)).toBeUndefined();
    expect(findTripStopIds(routes, "Loop", 5, 5, 510, 520, MORNING)).toEqual([2]);
  });
});

describe("areaRoutes caching, interning, and parity", () => {
  async function makeAreaEngine(
    timetableBytes?: Uint8Array,
    customStopNames?: readonly string[],
  ) {
    const hexes = [
      latLngToCell(51.4641, -0.1703, 9),
      latLngToCell(51.5035, -0.0195, 9),
      latLngToCell(51.45, -0.1, 9),
    ].sort();
    const stopNames = customStopNames ?? [
      "Brixton",
      "Stockwell",
      "Victoria",
      "King's Cross St. Pancras",
      "Canary Wharf",
    ];
    const sharedRailLeg = {
      kind: "Transit" as const,
      route_name: "Victoria line",
      mode: "Tube" as const,
      from_stop_id: 0,
      from_stop_name: "Brixton",
      to_stop_id: 3,
      to_stop_name: "King's Cross St. Pancras",
      departure_mins: 480,
      duration_mins: 15,
      p_cancel_bps: 20,
      p90_delay_s: 120,
    };
    const busLeg = (fromStop: string) => ({
      kind: "Transit" as const,
      route_name: "Bus 73",
      mode: "Bus" as const,
      from_stop_id: 99,
      from_stop_name: fromStop,
      to_stop_id: 0,
      to_stop_name: "Brixton",
      departure_mins: 470,
      duration_mins: 8,
      p_cancel_bps: 50,
      p90_delay_s: 180,
    });
    const timetable =
      timetableBytes ??
      buildLcmtV1(stopNames, [
        {
          name: "Victoria line",
          mode: 2,
          lineId: 0,
          stops: [0, 1, 2, 3],
          trips: [
            {
              windowMask: MORNING,
              arrivals: [480, 484, 489, 495],
              departures: [480, 485, 490, 495],
            },
          ],
        },
      ]);
    const router = {
      num_stops: () => stopNames.length,
      num_hexes: () => hexes.length,
      stop_name: (s: number) => stopNames[s],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: () =>
        BigUint64Array.from(hexes, (h3) => BigInt(`0x${h3}`)),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: hexes.length,
        scheduled_mins: new Uint16Array([25, 28, 30]),
        p50_mins: new Uint16Array([27, 30, 32]),
        p90_mins: new Uint16Array([31, 34, 36]),
      })),
      hex_routes_with_access: vi.fn(() => ({
        hex_routes: [0, 1, 2],
        routes: [
          [busLeg("Stop A"), { ...sharedRailLeg }],
          [busLeg("Stop B"), { ...sharedRailLeg }],
          [{ ...sharedRailLeg }],
        ],
      })),
      explain_hex_with_access: vi.fn((hex: number) => ({
        hex_index: hex,
        h3_index: BigInt(`0x${hexes[hex]!}`),
        best_station_name: "Brixton",
        walk_mins: 4,
        access_mode: "walk",
        scheduled_mins: 25 + hex * 2,
        p50_mins: 27 + hex * 2,
        p90_mins: 31 + hex * 2,
        departure_mins: 480,
        legs: [{ ...sharedRailLeg }],
      })),
    };
    const none = new Uint16Array(hexes.length);
    const bundle = {
      timetableBytes: timetable,
      walks: {
        header: { numHexes: hexes.length, numStations: 5, numEdges: 3 },
        hexH3Indices: hexes,
        stationEdgeOffsets: new Uint32Array([0, 3, 3, 3, 3, 3]),
        edgeHexIds: new Uint16Array([0, 1, 2]),
        edgeWalkMins: new Uint8Array([4, 4, 4]),
      },
      rents: {
        header: { numHexes: hexes.length },
        hexH3Indices: hexes,
        medianRentGbp: none,
        medianRent1BedGbp: none,
        medianRent2BedGbp: none,
        medianRent3BedGbp: none,
        medianPriceKGbp: none,
        priceSalesCount: none,
        lastSoldDays: none,
      },
    } as unknown as RemoteSnapshotBundle;
    const engine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );
    return { engine, hexes, router };
  }

  it("caches describePassedStops lookups, shares leg objects, and omits viaDepartureMins in areaRoutes", async () => {
    const { engine, hexes } = await makeAreaEngine();
    const routeStops = engine["timetable"].routeStops;
    const getSpy = vi.spyOn(routeStops, "get");

    const request: AreaRoutesRequest = {
      mode: "p90",
      trip: "morning",
      pinA: kingsCross,
      pinB: null,
    };
    const result = engine.areaRoutes(request);
    // All 3 routes share the exact same Victoria line leg, so routeStops is
    // queried only once despite appearing in 3 distinct AreaRoute entries.
    expect(getSpy).toHaveBeenCalledTimes(1);

    const railLegs = [
      result.routes[result.pinA[0]!]!.legs![1]!,
      result.routes[result.pinA[1]!]!.legs![1]!,
      result.routes[result.pinA[2]!]!.legs![0]!,
    ];
    expect(railLegs[0]!.viaStops).toEqual(["Stockwell", "Victoria"]);
    expect(railLegs[0]!.viaDepartureMins).toBeUndefined();
    // Shared interned RouteLeg and viaStops references across all 3 routes.
    expect(railLegs[1]).toBe(railLegs[0]);
    expect(railLegs[2]).toBe(railLegs[0]);

    // explainHex still computes viaDepartureMins for crowding display.
    const exp = engine.explainHex(
      hexes[2]!,
      "p90",
      "morning",
      kingsCross,
      null,
    );
    expect(exp.legs[0]!.viaStops).toEqual(["Stockwell", "Victoria"]);
    expect(exp.legs[0]!.viaDepartureMins).toEqual([485, 490]);

    // Area travel pricing still succeeds identically without viaDepartureMins.
    const travel = getAreaTravel(result, {
      officeDays: 5,
      railcard: "none",
      parkingGbp: 0,
    });
    expect(Number.isFinite(travel.travelGbp[0])).toBe(true);
    expect(Number.isFinite(travel.travelGbp[2])).toBe(true);
  });

  it("reuses viaStopsCache across distinct legs with different departure times", async () => {
    const timetable = buildLcmtV1(
      [
        "Brixton",
        "Stockwell",
        "Victoria",
        "King's Cross St. Pancras",
        "Canary Wharf",
      ],
      [
        {
          name: "Victoria line",
          mode: 2,
          lineId: 0,
          stops: [0, 1, 2, 3],
          trips: [
            {
              windowMask: MORNING,
              arrivals: [480, 484, 489, 495],
              departures: [480, 485, 490, 495],
            },
            {
              windowMask: MORNING,
              arrivals: [485, 489, 494, 500],
              departures: [485, 490, 495, 500],
            },
          ],
        },
      ],
    );
    const { engine, router } = await makeAreaEngine(timetable);
    const baseLeg = {
      kind: "Transit" as const,
      route_name: "Victoria line",
      mode: "Tube" as const,
      from_stop_id: 0,
      from_stop_name: "Brixton",
      to_stop_id: 3,
      to_stop_name: "King's Cross St. Pancras",
      duration_mins: 15,
      p_cancel_bps: 20,
      p90_delay_s: 120,
    };
    router.hex_routes_with_access.mockReturnValue({
      hex_routes: [0, 1, 2],
      routes: [
        [{ ...baseLeg, departure_mins: 480 }],
        [{ ...baseLeg, departure_mins: 485 }],
        [{ ...baseLeg, departure_mins: 480 }],
      ],
    });
    const getSpy = vi.spyOn(engine["timetable"].routeStops, "get");

    const result = engine.areaRoutes({
      mode: "p90",
      trip: "morning",
      pinA: kingsCross,
      pinB: null,
    });

    // Two distinct departures miss passedStopsCache once each (third hits it).
    expect(getSpy).toHaveBeenCalledTimes(2);
    const leg0 = result.routes[result.pinA[0]!]!.legs![0]!;
    const leg1 = result.routes[result.pinA[1]!]!.legs![0]!;
    const leg2 = result.routes[result.pinA[2]!]!.legs![0]!;
    expect(leg0).not.toBe(leg1);
    expect(leg2).toBe(leg0);
    expect(leg0.viaStops).toEqual(["Stockwell", "Victoria"]);
    // Distinct departure leg shares the interned viaStops array via viaStopsCache.
    expect(leg1.viaStops).toBe(leg0.viaStops);
  });

  it("keys describePassedStops by includeDepartures and separates [] from empty stop names", async () => {
    const stopNames = [
      "Brixton",
      "",
      "King's Cross St. Pancras",
      "Stockwell",
      "Victoria",
    ];
    const timetable = buildLcmtV1(stopNames, [
      {
        name: "Direct line",
        mode: 2,
        lineId: 0,
        stops: [0, 2],
        trips: [
          {
            windowMask: MORNING,
            arrivals: [480, 495],
            departures: [480, 495],
          },
        ],
      },
      {
        name: "Blank stop line",
        mode: 2,
        lineId: 1,
        stops: [0, 1, 2],
        trips: [
          {
            windowMask: MORNING,
            arrivals: [480, 487, 495],
            departures: [480, 488, 495],
          },
        ],
      },
    ]);
    const { engine, router } = await makeAreaEngine(timetable, stopNames);
    const directLeg = {
      kind: "Transit" as const,
      route_name: "Direct line",
      mode: "Tube" as const,
      from_stop_id: 0,
      from_stop_name: "Brixton",
      to_stop_id: 2,
      to_stop_name: "King's Cross St. Pancras",
      departure_mins: 480,
      duration_mins: 15,
      p_cancel_bps: 0,
      p90_delay_s: 0,
    };
    const blankLeg = { ...directLeg, route_name: "Blank stop line" };

    // Shared passedStopsCache must not return departure-less results when
    // includeDepartures is true.
    const passedCache = new Map();
    const viaCache = new Map<string, readonly string[]>();
    const withoutDeps = engine["describePassedStops"](
      blankLeg,
      MORNING,
      passedCache,
      viaCache,
      false,
    );
    const withDeps = engine["describePassedStops"](
      blankLeg,
      MORNING,
      passedCache,
      viaCache,
      true,
    );
    expect(withoutDeps).toEqual({ viaStops: [""] });
    expect(withDeps).toEqual({ viaStops: [""], viaDepartureMins: [488] });

    // Empty viaStops [] must not collide with [""] in viaStopsCache.
    router.hex_routes_with_access.mockReturnValue({
      hex_routes: [0, 1, 1],
      routes: [[directLeg], [blankLeg]],
    });
    const result = engine.areaRoutes({
      mode: "p90",
      trip: "morning",
      pinA: kingsCross,
      pinB: null,
    });
    const direct = result.routes[result.pinA[0]!]!.legs![0]!;
    const blank = result.routes[result.pinA[1]!]!.legs![0]!;
    expect(direct.viaStops).toEqual([]);
    expect(blank.viaStops).toEqual([""]);
    expect(direct.viaStops).not.toBe(blank.viaStops);
  });
});

describe("searchQuickTrips Saturday home caching", () => {
  it("yields and caches saturdayHome so quickCheckTrips does not re-query it", async () => {
    const hexes = [
      latLngToCell(51.4641, -0.1703, 9),
      latLngToCell(51.5035, -0.0195, 9),
    ].sort();
    const query = vi.fn((...args: unknown[]) => {
      const isSat = args[3] === SATURDAY;
      const mins = isSat ? new Uint16Array([37, 42]) : new Uint16Array([20, 22]);
      return {
        num_hexes: hexes.length,
        scheduled_mins: mins,
        p50_mins: mins,
        p90_mins: mins,
      };
    });
    const router = {
      num_stops: () => 1,
      num_hexes: () => hexes.length,
      stop_name: () => "Tottenham Court Road",
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: () =>
        BigUint64Array.from(hexes, (h3) => BigInt(`0x${h3}`)),
      query_isochrone_with_access: query,
      explain_hex_with_access: vi.fn(),
    };
    const none = new Uint16Array(hexes.length);
    const bundle = {
      timetableBytes: await readGoldenTimetable([MORNING, SATURDAY]),
      walks: {
        header: { numHexes: hexes.length, numStations: 1, numEdges: 1 },
        hexH3Indices: hexes,
        stationEdgeOffsets: new Uint32Array([0, 1]),
        edgeHexIds: new Uint16Array([0]),
        edgeWalkMins: new Uint8Array([4]),
      },
      rents: {
        header: { numHexes: hexes.length },
        hexH3Indices: hexes,
        medianRentGbp: none,
        medianRent1BedGbp: none,
        medianRent2BedGbp: none,
        medianRent3BedGbp: none,
        medianPriceKGbp: none,
        priceSalesCount: none,
        lastSoldDays: none,
      },
    } as unknown as RemoteSnapshotBundle;
    const engine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const steps = [...engine.searchQuickTrips("walk", 30, [])];
    expect(steps.length).toBeGreaterThanOrEqual(1);
    const satCallsAfterSearch = query.mock.calls.filter(
      (args) => args[3] === SATURDAY,
    );
    expect(satCallsAfterSearch).toHaveLength(1);

    const trips = engine.quickCheckTrips(hexes[0]!, "walk", 30, []);
    expect(trips.saturdayHomeMins).toBe(37);
    const satCallsAfterCheck = query.mock.calls.filter(
      (args) => args[3] === SATURDAY,
    );
    // Reused from quickTripCache without a duplicate Saturday query.
    expect(satCallsAfterCheck).toHaveLength(1);
  });
});

describe("worker scheduling priority and areaRoutes release", () => {
  async function makeWorker(options?: { readonly withBuses?: boolean }) {
    const walksBytes = await readGoldenFile("walks_v1.bin");
    const walks = parseH3WalksBinary(walksBytes);
    const hexes = walks.hexH3Indices;
    const none = new Uint16Array(hexes.length);
    const order: string[] = [];
    const makeRouter = (prefix: string) => {
      const query = vi.fn((...args: unknown[]) => {
        order.push(`${prefix}query:${args[0]}:${args[2]}`);
        const mins = new Uint16Array(hexes.length).fill(20);
        return {
          num_hexes: hexes.length,
          scheduled_mins: mins,
          p50_mins: mins,
          p90_mins: mins,
        };
      });
      const hexRoutes = vi.fn(() => {
        order.push(`${prefix}hex_routes`);
        return {
          hex_routes: hexes.map(() => 0),
          routes: [[]],
        };
      });
      const explain = vi.fn((hex: number) => {
        order.push(`${prefix}explain:${hex}`);
        return {
          hex_index: hex,
          h3_index: BigInt(`0x${hexes[hex]!}`),
          best_station_name: "King's Cross St. Pancras",
          walk_mins: 4,
          access_mode: "walk",
          scheduled_mins: 20,
          p50_mins: 22,
          p90_mins: 26,
          departure_mins: 480,
          legs: [
            {
              kind: "Transit" as const,
              route_name: "Victoria line to Brixton",
              mode: "Tube" as const,
              from_stop_id: 0,
              from_stop_name: "Canary Wharf",
              to_stop_id: 1,
              to_stop_name: "King's Cross St. Pancras",
              departure_mins: 484,
              duration_mins: 16,
              p_cancel_bps: 0,
              p90_delay_s: 0,
            },
          ],
        };
      });
      const explainWithout = vi.fn((hex: number) => {
        order.push(`${prefix}explain_without:${hex}`);
        return {
          hex_index: hex,
          h3_index: BigInt(`0x${hexes[hex]!}`),
          best_station_name: "King's Cross St. Pancras",
          walk_mins: 4,
          access_mode: "walk",
          scheduled_mins: 24,
          p50_mins: 26,
          p90_mins: 30,
          departure_mins: 480,
          legs: [],
        };
      });
      const loadWalks = vi.fn();
      const stopNames = ["Canary Wharf", "King's Cross St. Pancras"];
      const router = {
        num_stops: () => stopNames.length,
        num_hexes: () => hexes.length,
        stop_name: (s: number) => stopNames[s],
        load_walks: loadWalks,
        load_cycles: vi.fn(),
        has_cycles: () => false,
        hex_h3_indices_for_access: () =>
          BigUint64Array.from(hexes, (h3) => BigInt(`0x${h3}`)),
        query_isochrone_with_access: query,
        hex_routes_with_access: hexRoutes,
        explain_hex_with_access: explain,
        route_names: () => ["Victoria line to Brixton"],
        explain_hex_without_routes: explainWithout,
        ride_timing: vi.fn(() => [5, 12, 5]),
      };
      return { router, query, hexRoutes, explain, explainWithout, loadWalks };
    };
    const rail = makeRouter("");
    const bus = makeRouter("bus:");
    const timetableBytes = await readGoldenTimetable();
    const bundle = {
      timetableBytes,
      delaysBytes: new Uint8Array(12),
      walksBytes,
      rentsBytes: new Uint8Array(12),
      walks,
      ...(options?.withBuses
        ? {
            manifest: {
              schemaVersion: 1,
              snapshotId: "2027-01-01",
              builtAtUtc: "2027-01-01T00:00:00Z",
              modes: ["Tube", "Bus"],
              coverageNote: "Test",
              stations: 2,
              hexes: hexes.length,
              delayProfiles: 1,
              hasBuses: true,
            },
          }
        : {}),
      rents: {
        header: { numHexes: 0 },
        hexH3Indices: [],
        medianRentGbp: none,
        medianRent1BedGbp: none,
        medianRent2BedGbp: none,
        medianRent3BedGbp: none,
        medianPriceKGbp: none,
        priceSalesCount: none,
        lastSoldDays: none,
      },
    } as unknown as RemoteSnapshotBundle;
    let resolveBuses!: (loaded: RemoteBusSnapshotBundle) => void;
    const busLoadPromise = new Promise<RemoteBusSnapshotBundle>((resolve) => {
      resolveBuses = resolve;
    });
    const finishBuses = async () => {
      resolveBuses({
        timetableBytes,
        walksBytes,
        walks,
      } as unknown as RemoteBusSnapshotBundle);
      await Promise.resolve();
      await Promise.resolve();
    };
    let routerIndex = 0;
    const messages: WorkerResponse[] = [];
    const handle = createRouterWorkerHandler({
      postMessage: (m) => {
        messages.push(m);
        order.push(
          `msg:${m.type}:${"requestId" in m ? m.requestId : ""}`,
        );
      },
      loadSnapshots: async () => bundle,
      ...(options?.withBuses
        ? { loadBusSnapshots: () => busLoadPromise }
        : {}),
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: {
          from_snapshots: () =>
            routerIndex++ === 0 ? rail.router : bus.router,
        },
      }),
    });
    await handle({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });
    messages.length = 0;
    order.length = 0;
    rail.query.mockClear();
    rail.hexRoutes.mockClear();
    rail.explain.mockClear();
    rail.explainWithout.mockClear();
    rail.loadWalks.mockClear();
    return {
      handle,
      messages,
      order,
      query: rail.query,
      hexRoutes: rail.hexRoutes,
      explain: rail.explain,
      explainWithout: rail.explainWithout,
      loadWalks: rail.loadWalks,
      bus,
      finishBuses,
      hexes,
    };
  }

  it("prioritises QUICK_TRIPS ahead of COMMUTE_BY_TIME and AREA_TRAVEL while answering EXPLAIN_HEX immediately", async () => {
    const { handle, messages, hexes } = await makeWorker();
    const request: AreaRoutesRequest = {
      mode: "p90",
      trip: "morning",
      pinA: kingsCross,
      pinB: null,
      includeBuses: false,
    };
    const [lat, lng] = cellToLatLng(hexes[0]!);
    const qt = handle({
      type: "QUICK_TRIPS",
      requestId: 2,
      h3Indexes: [hexes[0]!],
      accessMode: "walk",
      maxAccessMins: 30,
      includeBuses: false,
      places: [kingsCross, canaryWharf, { lat, lng, label: "Extra" }],
    });
    const byTime = handle({
      type: "COMMUTE_BY_TIME",
      requestId: 3,
      h3Index: hexes[0]!,
      request,
    });
    const travel = handle({
      type: "AREA_TRAVEL",
      requestId: 4,
      request,
      options: { officeDays: 5, railcard: "none", parkingGbp: 0 },
    });
    // Interactive click arrives while QUICK_TRIPS is active.
    await handle({
      type: "EXPLAIN_HEX",
      requestId: 5,
      h3Index: hexes[0]!,
      ...request,
    });
    await Promise.all([qt, byTime, travel]);

    const types = messages.map((m) => m.type);
    expect(types.indexOf("EXPLAIN_RESULT")).toBe(0);
    expect(types.indexOf("QUICK_TRIPS_RESULT")).toBeLessThan(
      types.indexOf("COMMUTE_BY_TIME_RESULT"),
    );
    expect(types.indexOf("QUICK_TRIPS_RESULT")).toBeLessThan(
      types.indexOf("AREA_TRAVEL_RESULT"),
    );
  });

  it("cancels superseded COMMUTE_BY_TIME without running wasted queries while QUICK_TRIPS is active", async () => {
    const { handle, messages, query, hexes } = await makeWorker();
    const request: AreaRoutesRequest = {
      mode: "p90",
      trip: "morning",
      pinA: kingsCross,
      pinB: null,
      includeBuses: false,
    };
    const qt = handle({
      type: "QUICK_TRIPS",
      requestId: 2,
      h3Indexes: [hexes[0]!],
      accessMode: "walk",
      maxAccessMins: 30,
      includeBuses: false,
      places: [kingsCross, canaryWharf],
    });
    const staleByTime = handle({
      type: "COMMUTE_BY_TIME",
      requestId: 3,
      h3Index: hexes[0]!,
      request,
    });
    const freshByTime = handle({
      type: "COMMUTE_BY_TIME",
      requestId: 4,
      h3Index: hexes[1]!,
      request,
    });
    await Promise.all([qt, staleByTime, freshByTime]);

    const byTimeReplies = messages.filter(
      (m) => m.type === "COMMUTE_BY_TIME_RESULT",
    );
    expect(byTimeReplies).toHaveLength(1);
    expect(byTimeReplies[0]!.requestId).toBe(4);
    // 4 calls for QUICK_TRIPS (2 places x 2) + 11 calls for freshByTime only (0 for staleByTime).
    expect(query).toHaveBeenCalledTimes(4 + 11);
  });

  it("cancels in-flight AREA_TRAVEL and drops cached areaRoutes on non-trial COMPUTE_ISOCHRONE", async () => {
    const { handle, messages, hexRoutes, hexes } = await makeWorker();
    const request: AreaRoutesRequest = {
      mode: "p90",
      trip: "morning",
      pinA: kingsCross,
      pinB: null,
      includeBuses: false,
    };
    const options = { officeDays: 5, railcard: "none", parkingGbp: 0 } as const;

    // In-flight AREA_TRAVEL stops when a non-trial COMPUTE_ISOCHRONE replaces the map.
    const inFlight = handle({
      type: "AREA_TRAVEL",
      requestId: 2,
      request,
      options,
    });
    await handle({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...request, requestId: 3, maxCutoffMins: 60 },
    });
    await inFlight;
    expect(messages.map((m) => m.type)).toEqual(["ISOCHRONE_RESULT"]);
    expect(hexRoutes).not.toHaveBeenCalled();

    // Completed AREA_TRAVEL is cached for option tweaks, then released on a new non-trial map.
    messages.length = 0;
    await handle({ type: "AREA_TRAVEL", requestId: 4, request, options });
    await handle({
      type: "AREA_TRAVEL",
      requestId: 5,
      request,
      options: { ...options, officeDays: 3 },
    });
    expect(hexRoutes).toHaveBeenCalledTimes(1);

    // A trial isochrone must not evict cached areaRoutes.
    await handle({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...request, requestId: 6, maxCutoffMins: 60, isTrial: true },
    });
    await handle({
      type: "AREA_TRAVEL",
      requestId: 7,
      request,
      options: { ...options, officeDays: 2 },
    });
    expect(hexRoutes).toHaveBeenCalledTimes(1);

    // A non-trial isochrone releases the cached areaRoutes.
    await handle({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...request, requestId: 8, maxCutoffMins: 60 },
    });
    await handle({ type: "AREA_TRAVEL", requestId: 9, request, options });
    expect(hexRoutes).toHaveBeenCalledTimes(2);
    expect(hexes.length).toBeGreaterThan(0);
  });

  it("continues an in-flight QUICK_TRIPS search for the same places without restarting", async () => {
    const { handle, messages, query, hexes } = await makeWorker();
    const firstReq = handle({
      type: "QUICK_TRIPS",
      requestId: 2,
      h3Indexes: [hexes[0]!],
      accessMode: "walk",
      maxAccessMins: 30,
      includeBuses: false,
      places: [kingsCross, canaryWharf],
    });
    // First preset has run; now a second area click arrives with the same places.
    expect(query).toHaveBeenCalledTimes(1);
    const secondReq = handle({
      type: "QUICK_TRIPS",
      requestId: 3,
      h3Indexes: [hexes[1]!],
      accessMode: "walk",
      maxAccessMins: 30,
      includeBuses: false,
      places: [kingsCross, canaryWharf],
    });
    await Promise.all([firstReq, secondReq]);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: "QUICK_TRIPS_RESULT",
      requestId: 3,
    });
    if (messages[0]?.type === "QUICK_TRIPS_RESULT") {
      expect(Object.keys(messages[0].quickTrips)).toEqual([hexes[1]!]);
    }
    // Only 2 searchQuickTrips calls (not 3 from restarting) + 2 quickCheckTrips calls = 4.
    expect(query).toHaveBeenCalledTimes(4);
  });

  it("restarts the BACKUPS quiet window after a synchronous EXPLAIN_HEX so a 0 ms follow-up EXPLAIN_HEX runs first", async () => {
    vi.useFakeTimers();
    try {
      const { handle, order, explain, explainWithout, hexes } =
        await makeWorker();
      const request: AreaRoutesRequest = {
        mode: "p90",
        trip: "morning",
        pinA: kingsCross,
        pinB: null,
        includeBuses: false,
      };
      const backups = handle({
        type: "BACKUPS",
        requestId: 2,
        h3Index: hexes[0]!,
        request,
      });
      // Synchronous EXPLAIN_HEX interrupts BACKUPS while awaiting waitForBackupsQuiet().
      const exp1 = handle({
        type: "EXPLAIN_HEX",
        requestId: 3,
        h3Index: hexes[0]!,
        ...request,
      });
      // Follow-up EXPLAIN_HEX scheduled in a 0 ms macrotask must run before findBackups.
      const exp2 = new Promise<void>((resolve, reject) => {
        setTimeout(() => {
          void handle({
            type: "EXPLAIN_HEX",
            requestId: 4,
            h3Index: hexes[1]!,
            ...request,
          }).then(resolve, reject);
        }, 0);
      });
      await vi.advanceTimersByTimeAsync(0);
      // Both EXPLAIN_HEX requests finished before findBackups started its first
      // planTo(targets) explain call or its fallback search.
      expect(explain).toHaveBeenCalledTimes(2);
      expect(explainWithout).not.toHaveBeenCalled();

      await vi.runAllTimersAsync();
      await Promise.all([backups, exp1, exp2]);

      expect(explain).toHaveBeenCalledTimes(3);
      expect(explainWithout).toHaveBeenCalledTimes(1);
      const exp1Done = order.indexOf("msg:EXPLAIN_RESULT:3");
      const exp2Done = order.indexOf("msg:EXPLAIN_RESULT:4");
      const backupPlan = order.indexOf("explain:0", exp1Done + 1);
      const backupSearch = order.indexOf("explain_without:0");
      const backupDone = order.indexOf("msg:BACKUPS_RESULT:2");
      expect(exp1Done).toBeGreaterThanOrEqual(0);
      expect(exp2Done).toBeGreaterThan(exp1Done);
      expect(backupPlan).toBeGreaterThan(exp2Done);
      expect(backupSearch).toBeGreaterThan(backupPlan);
      expect(backupDone).toBeGreaterThan(backupSearch);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels QUICK_TRIPS paused at waitForRidesQuiet on SET_WALK_SPEED without stale-speed queries or results", async () => {
    vi.useFakeTimers();
    try {
      const { handle, messages, query, loadWalks, hexes } = await makeWorker();
      const request: AreaRoutesRequest = {
        mode: "p90",
        trip: "morning",
        pinA: kingsCross,
        pinB: null,
        includeBuses: false,
      };
      const qt = handle({
        type: "QUICK_TRIPS",
        requestId: 2,
        h3Indexes: [hexes[0]!],
        accessMode: "walk",
        maxAccessMins: 30,
        includeBuses: false,
        places: [kingsCross, canaryWharf],
      });
      expect(query).toHaveBeenCalledTimes(1);
      const byTime = handle({
        type: "COMMUTE_BY_TIME",
        requestId: 5,
        h3Index: hexes[0]!,
        request,
      });
      const travel = handle({
        type: "AREA_TRAVEL",
        requestId: 6,
        request,
        options: { officeDays: 5, railcard: "none", parkingGbp: 0 },
      });
      // AREA_TRAVEL runs one synchronous query step before pausing for QUICK_TRIPS.
      expect(query).toHaveBeenCalledTimes(2);
      // Trigger a ride timing during nextTurn so QUICK_TRIPS enters waitForRidesQuiet().
      await handle({
        type: "RIDE_TIMING",
        requestId: 3,
        numStops: 2,
        args: [
          0,
          1,
          480,
          500,
          MORNING,
          2,
          new Uint16Array([1]),
          new Uint8Array([4]),
          0,
          0,
          30,
        ],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(query).toHaveBeenCalledTimes(2);
      query.mockClear();

      // Changing walk speed cancels QUICK_TRIPS and waiting jobs before
      // COMPUTE_ISOCHRONE replaces the engine.
      await handle({ type: "SET_WALK_SPEED", walkSpeed: "slower" });
      await Promise.all([qt, byTime, travel]);
      expect(query).not.toHaveBeenCalled();

      await handle({
        type: "COMPUTE_ISOCHRONE",
        payload: { ...request, requestId: 4, maxCutoffMins: 60 },
      });

      expect(messages.map((m) => m.type)).toEqual([
        "RIDE_TIMING_RESULT",
        "ISOCHRONE_RESULT",
      ]);
      // Only COMPUTE_ISOCHRONE ran after SET_WALK_SPEED (at the new walk speed).
      expect(loadWalks).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps cached areaRoutes and in-flight QUICK_TRIPS alive on a same-speed SET_WALK_SPEED", async () => {
    const { handle, messages, hexRoutes, hexes } = await makeWorker();
    const request: AreaRoutesRequest = {
      mode: "p90",
      trip: "morning",
      pinA: kingsCross,
      pinB: null,
      includeBuses: false,
    };
    await handle({
      type: "AREA_TRAVEL",
      requestId: 2,
      request,
      options: { officeDays: 5, railcard: "none", parkingGbp: 0 },
    });
    expect(hexRoutes).toHaveBeenCalledTimes(1);
    messages.length = 0;

    vi.useFakeTimers();
    try {
      const qt = handle({
        type: "QUICK_TRIPS",
        requestId: 3,
        h3Indexes: [hexes[0]!],
        accessMode: "walk",
        maxAccessMins: 30,
        includeBuses: false,
        places: [kingsCross, canaryWharf],
      });
      await handle({
        type: "RIDE_TIMING",
        requestId: 4,
        numStops: 2,
        args: [
          0,
          1,
          480,
          500,
          MORNING,
          2,
          new Uint16Array([1]),
          new Uint8Array([4]),
          0,
          0,
          30,
        ],
      });
      await vi.advanceTimersByTimeAsync(0);

      // Re-sending the active walk speed must leave cached routes and in-flight work intact.
      await handle({ type: "SET_WALK_SPEED", walkSpeed: "normal" });
      await vi.runAllTimersAsync();
      await qt;

      expect(messages.map((m) => m.type)).toEqual([
        "RIDE_TIMING_RESULT",
        "QUICK_TRIPS_RESULT",
      ]);
    } finally {
      vi.useRealTimers();
    }

    await handle({
      type: "AREA_TRAVEL",
      requestId: 5,
      request,
      options: { officeDays: 5, railcard: "none", parkingGbp: 0 },
    });
    // Cached areaRoutes survived the no-op SET_WALK_SPEED.
    expect(hexRoutes).toHaveBeenCalledTimes(1);
  });

  it("posts ERROR with updated job.requestId on a continued QUICK_TRIPS failure and unblocks waiters", async () => {
    const { handle, messages, query, hexes } = await makeWorker();
    const request: AreaRoutesRequest = {
      mode: "p90",
      trip: "morning",
      pinA: kingsCross,
      pinB: null,
      includeBuses: false,
    };
    const qt1 = handle({
      type: "QUICK_TRIPS",
      requestId: 2,
      h3Indexes: [hexes[0]!],
      accessMode: "walk",
      maxAccessMins: 30,
      includeBuses: false,
      places: [kingsCross, canaryWharf],
    });
    expect(query).toHaveBeenCalledTimes(1);

    // Second area click continues the same in-flight QUICK_TRIPS job.
    const qt2 = handle({
      type: "QUICK_TRIPS",
      requestId: 3,
      h3Indexes: [hexes[1]!],
      accessMode: "walk",
      maxAccessMins: 30,
      includeBuses: false,
      places: [kingsCross, canaryWharf],
    });
    const byTime = handle({
      type: "COMMUTE_BY_TIME",
      requestId: 4,
      h3Index: hexes[1]!,
      request,
    });
    const travel = handle({
      type: "AREA_TRAVEL",
      requestId: 5,
      request,
      options: { officeDays: 5, railcard: "none", parkingGbp: 0 },
    });

    // Fail on the next preset search inside the continued job.
    query.mockImplementationOnce(() => {
      throw new Error("WASM quick-trip boom");
    });

    await Promise.all([qt1, qt2, byTime, travel]);

    expect(messages).toContainEqual({
      type: "ERROR",
      requestId: 3,
      message: "WASM quick-trip boom",
    });
    expect(messages.some((m) => m.type === "ERROR" && m.requestId === 2)).toBe(
      false,
    );
    expect(messages.some((m) => m.type === "COMMUTE_BY_TIME_RESULT")).toBe(true);
    expect(messages.some((m) => m.type === "AREA_TRAVEL_RESULT")).toBe(true);

    // activeQuickTrips and quickTripsActive were cleaned up for follow-up calls.
    messages.length = 0;
    await handle({
      type: "QUICK_TRIPS",
      requestId: 6,
      h3Indexes: [hexes[0]!],
      accessMode: "walk",
      maxAccessMins: 30,
      includeBuses: false,
      places: [kingsCross],
    });
    expect(messages).toContainEqual(
      expect.objectContaining({ type: "QUICK_TRIPS_RESULT", requestId: 6 }),
    );
  });

  it("clears cached areaRoutes on BUSES_READY and INIT", async () => {
    const { handle, messages, hexRoutes, finishBuses } = await makeWorker({
      withBuses: true,
    });
    const request: AreaRoutesRequest = {
      mode: "p90",
      trip: "morning",
      pinA: kingsCross,
      pinB: null,
      includeBuses: false,
    };
    const options = { officeDays: 5, railcard: "none", parkingGbp: 0 } as const;

    // Cache areaRoutes on railEngine before BUSES_READY arrives.
    await handle({ type: "AREA_TRAVEL", requestId: 2, request, options });
    await handle({
      type: "AREA_TRAVEL",
      requestId: 3,
      request,
      options: { ...options, officeDays: 3 },
    });
    expect(hexRoutes).toHaveBeenCalledTimes(1);

    // BUSES_READY clears the cached rail areaRoutes even for includeBuses: false.
    await finishBuses();
    expect(messages).toContainEqual({ type: "BUSES_READY", available: true });
    await handle({ type: "AREA_TRAVEL", requestId: 4, request, options });
    expect(hexRoutes).toHaveBeenCalledTimes(2);

    // INIT clears cached areaRoutes even when the same engine instance is reused.
    const demo = new LondonDemoEngine();
    const demoAreaRoutes = vi.spyOn(demo, "areaRoutes");
    const demoMessages: WorkerResponse[] = [];
    const demoHandle = createRouterWorkerHandler({
      postMessage: (m) => demoMessages.push(m),
      demoEngine: demo,
    });
    await demoHandle({ type: "INIT", requestId: 1, config: {} });
    await demoHandle({ type: "AREA_TRAVEL", requestId: 2, request, options });
    await demoHandle({
      type: "AREA_TRAVEL",
      requestId: 3,
      request,
      options: { ...options, officeDays: 2 },
    });
    expect(demoAreaRoutes).toHaveBeenCalledTimes(1);

    await demoHandle({ type: "INIT", requestId: 4, config: {} });
    await demoHandle({ type: "AREA_TRAVEL", requestId: 5, request, options });
    expect(demoAreaRoutes).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      "places order changes",
      {
        accessMode: "walk" as const,
        maxAccessMins: 30,
        places: [canaryWharf, kingsCross],
      },
    ],
    [
      "places coordinates change",
      {
        accessMode: "walk" as const,
        maxAccessMins: 30,
        places: [kingsCross, { ...canaryWharf, lat: canaryWharf.lat + 0.01 }],
      },
    ],
    [
      "accessMode changes",
      {
        accessMode: "walk,cycle" as const,
        maxAccessMins: 30,
        places: [kingsCross, canaryWharf],
      },
    ],
    [
      "maxAccessMins changes",
      {
        accessMode: "walk" as const,
        maxAccessMins: 20,
        places: [kingsCross, canaryWharf],
      },
    ],
  ])("restarts QUICK_TRIPS rather than continuing when %s", async (_label, next) => {
    const { handle, messages, query, hexes } = await makeWorker();
    const searchSpy = vi.spyOn(WasmEngine.prototype, "searchQuickTrips");
    try {
      const firstReq = handle({
        type: "QUICK_TRIPS",
        requestId: 2,
        h3Indexes: [hexes[0]!],
        accessMode: "walk",
        maxAccessMins: 30,
        includeBuses: false,
        places: [kingsCross, canaryWharf],
      });
      expect(query).toHaveBeenCalledTimes(1);
      const secondReq = handle({
        type: "QUICK_TRIPS",
        requestId: 3,
        h3Indexes: [hexes[1]!],
        includeBuses: false,
        ...next,
      });
      await Promise.all([firstReq, secondReq]);

      expect(searchSpy).toHaveBeenCalledTimes(2);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        type: "QUICK_TRIPS_RESULT",
        requestId: 3,
      });
      // 1 query from aborted firstReq + 2 searchQuickTrips + 2 quickCheckTrips = 5.
      expect(query).toHaveBeenCalledTimes(5);
    } finally {
      searchSpy.mockRestore();
    }
  });

  it("restarts QUICK_TRIPS on busEngine once BUSES_READY loads", async () => {
    const { handle, messages, query, bus, finishBuses, hexes } =
      await makeWorker({ withBuses: true });
    const searchSpy = vi.spyOn(WasmEngine.prototype, "searchQuickTrips");
    try {
      const firstReq = handle({
        type: "QUICK_TRIPS",
        requestId: 2,
        h3Indexes: [hexes[0]!],
        accessMode: "walk",
        maxAccessMins: 30,
        includeBuses: true,
        places: [kingsCross, canaryWharf],
      });
      expect(query).toHaveBeenCalledTimes(1);

      await finishBuses();

      const secondReq = handle({
        type: "QUICK_TRIPS",
        requestId: 3,
        h3Indexes: [hexes[1]!],
        accessMode: "walk",
        maxAccessMins: 30,
        includeBuses: true,
        places: [kingsCross, canaryWharf],
      });
      await Promise.all([firstReq, secondReq]);

      expect(searchSpy).toHaveBeenCalledTimes(2);
      // Rail job was aborted after preset 0 and restarted on busEngine.
      expect(query).toHaveBeenCalledTimes(1);
      expect(bus.query).toHaveBeenCalledTimes(4);
      const quickTripReplies = messages.filter(
        (m) => m.type === "QUICK_TRIPS_RESULT",
      );
      expect(quickTripReplies).toHaveLength(1);
      expect(quickTripReplies[0]!.requestId).toBe(3);
    } finally {
      searchSpy.mockRestore();
    }
  });
});
