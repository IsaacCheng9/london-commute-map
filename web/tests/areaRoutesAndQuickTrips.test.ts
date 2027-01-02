import { latLngToCell } from "h3-js";
import { describe, expect, it, vi } from "vitest";
import { getAreaTravel } from "../src/ui/monthlyCost";
import {
  findTripStopIds,
  findTripStops,
  readRouteStops,
  type RoutePattern,
  type RouteStops,
} from "../src/worker/routeStops";
import type { RemoteSnapshotBundle } from "../src/worker/snapshotClient";
import {
  getOfficeHub,
  hubToPinInput,
  type AreaRoutesRequest,
} from "../src/worker/types";
import { WasmEngine } from "../src/worker/wasmEngine";
import { buildLcmtV1 } from "./buildTimetable";
import { readGoldenTimetable } from "./goldenTimetable";

const NONE = 65535;
const [MORNING, SATURDAY, EVENING] = [1, 2, 4];
const kingsCross = hubToPinInput(getOfficeHub("kings_cross"));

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

