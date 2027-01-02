import { cellToLatLng } from "h3-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "../src/worker/compactFiles";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import type { PlaceRow } from "../src/worker/areaPlaces";
import type { loadNearestPlaces } from "../src/worker/nearestPlaces";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import type { RemoteSnapshotBundle } from "../src/worker/snapshotClient";
import {
  getOfficeHub,
  hubToPinInput,
  type PinInput,
  type WorkerResponse,
} from "../src/worker/types";
import { WasmEngine } from "../src/worker/wasmEngine";
import {
  cleanupRouterWorkerHarness,
  first,
  kingsCrossPin,
  makeMockBundle,
  second,
  setupWasm,
} from "./routerWorkerHarness";

describe("routerWorker initialisation, fallbacks, and progressive loading", () => {
  afterEach(cleanupRouterWorkerHarness);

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
});
