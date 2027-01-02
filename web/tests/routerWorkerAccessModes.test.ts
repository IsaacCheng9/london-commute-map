import { cellToLatLng } from "h3-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTopAreasShortlist } from "../src/ui/topAreas/ranking";
import { estimateDirectWalkMins } from "../src/worker/directWalk";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  parseH3WalksBinary,
  type RemoteSnapshotBundle,
} from "../src/worker/snapshotClient";
import {
  getOfficeHub,
  hubToPinInput,
  type WorkerResponse,
} from "../src/worker/types";
import { DEFAULT_WASM_NUM_DRAWS, WasmEngine } from "../src/worker/wasmEngine";
import {
  buildLcmw,
  cleanupRouterWorkerHarness,
  farringdonHex,
  first,
  kingsCrossPin,
  makeMockBundle,
  risk,
  second,
  walkAlternativeHex,
} from "./routerWorkerHarness";

describe("routerWorker access modes, cycles, and walking limits", () => {
  afterEach(cleanupRouterWorkerHarness);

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
});
