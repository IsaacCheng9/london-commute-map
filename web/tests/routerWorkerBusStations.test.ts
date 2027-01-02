import { cellToLatLng, latLngToCell } from "h3-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTopAreasShortlist } from "../src/ui/topAreas/ranking";
import { estimateDirectWalkMins } from "../src/worker/directWalk";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  parseH3WalksBinary,
  type RemoteBusSnapshotBundle,
  type RemoteSnapshotBundle,
} from "../src/worker/snapshotClient";
import type { WorkerResponse } from "../src/worker/types";
import { BUS_WASM_NUM_DRAWS, WasmEngine } from "../src/worker/wasmEngine";
import {
  buildLcmw,
  cleanupRouterWorkerHarness,
  first,
  kingsCrossPin,
  makeMockBundle,
  second,
} from "./routerWorkerHarness";

describe("routerWorker bus-enabled station alignment and shortlist grouping", () => {
  afterEach(cleanupRouterWorkerHarness);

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
});
