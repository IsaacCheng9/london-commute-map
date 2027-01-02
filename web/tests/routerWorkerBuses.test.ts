import { cellToLatLng } from "h3-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import type {
  RemoteBusSnapshotBundle,
  RemoteSnapshotBundle,
} from "../src/worker/snapshotClient";
import {
  getOfficeHub,
  hubToPinInput,
  type WorkerResponse,
} from "../src/worker/types";
import {
  BUS_WASM_NUM_DRAWS,
  DEFAULT_WASM_NUM_DRAWS,
  WasmEngine,
} from "../src/worker/wasmEngine";
import {
  cleanupRouterWorkerHarness,
  describeRisk,
  first,
  kingsCrossPin,
  makeMockBundle,
  risk,
  second,
} from "./routerWorkerHarness";

describe("routerWorker bus loading and non-hub routing", () => {
  afterEach(cleanupRouterWorkerHarness);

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
});
