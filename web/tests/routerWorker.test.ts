import { describe, expect, it, vi } from "vitest";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import {
  createRouterWorkerHandler,
  type WasmRouterBindings,
} from "../src/worker/routerWorker";
import type { RemoteSnapshotBundle } from "../src/worker/snapshotClient";
import {
  OFFICE_HUBS,
  hubToPinInput,
  type HexExplanation,
  type IsochroneResponse,
  type WorkerResponse,
} from "../src/worker/types";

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
      numStops: 120,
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
        numHexes: 1840,
        numStations: 95,
        numEdges: 4120,
      },
      hexH3Indices: [],
      stationEdgeOffsets: new Uint32Array([0]),
      edgeHexIds: new Uint16Array(0),
      edgeWalkMins: new Uint8Array(0),
    },
    rents: {
      header: {
        magic: "LCMR",
        version: 1,
        flags: 0,
        numHexes: 1840,
      },
      hexH3Indices: [],
      medianRentGbp: new Uint16Array(0),
      medianPriceKGbp: new Uint16Array(0),
    },
  };
}

describe("routerWorker message handler", () => {
  const kingsCross = OFFICE_HUBS[0]!;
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

    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 2,
        mode: "p90",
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

  it("initialises router-wasm with snapshots and dispatches COMPUTE_ISOCHRONE and EXPLAIN_HEX", async () => {
    const messages: WorkerResponse[] = [];
    const mockBundle = makeMockBundle();
    const initDefault = vi.fn(async () => undefined);
    const computeMock = vi.fn((requestJson: string) => {
      const parsed = JSON.parse(requestJson) as { requestId: number };
      const response: IsochroneResponse = {
        requestId: parsed.requestId,
        mode: "p50",
        cells: [],
        computeMs: 1.4,
        engineSource: "wasm",
        pinA: {
          lng: kingsCross.lng,
          lat: kingsCross.lat,
          label: kingsCross.name,
          hubId: kingsCross.id,
          snappedStationId: kingsCross.primaryStationId,
          snappedStationName: "King's Cross St Pancras",
          snapWalkMins: 2,
        },
        pinB: null,
      };
      return JSON.stringify(response);
    });
    const explainMock = vi.fn((requestJson: string) => {
      const parsed = JSON.parse(requestJson) as { h3Index: string };
      const explanation: HexExplanation = {
        h3Index: parsed.h3Index,
        bestStationName: "King's Cross St Pancras",
        walkMins: 3,
        scheduledMins: 10,
        p50Mins: 12,
        p90Mins: 16,
        satLateMins: 18,
        medianRentGbp: 2780,
        medianPriceKGbp: 760,
        legs: [],
        degradationDriver: "WASM test driver.",
        reliabilityNotice: "WASM test notice.",
        reliabilitySource: "tfl_ejt",
      };
      return JSON.stringify(explanation);
    });

    const loadSnapshots = vi.fn(async () => mockBundle);
    const importWasm = vi.fn(async (): Promise<WasmRouterBindings> => ({
      default: initDefault,
      RouterEngine: class {
        public compute_isochrone_json = computeMock;
        public explain_hex_json = explainMock;
      },
    }));

    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots,
      importWasm,
    });

    await handler({
      type: "INIT",
      requestId: 10,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });

    expect(loadSnapshots).toHaveBeenCalledWith("https://r2.example.test/v1/");
    expect(importWasm).toHaveBeenCalledWith(
      "https://r2.example.test/v1/router_wasm.js",
    );
    expect(initDefault).toHaveBeenCalledTimes(1);
    expect(messages[0]).toEqual({
      type: "INIT_READY",
      requestId: 10,
      engineSource: "wasm",
      notice:
        "Connected to router-wasm (1840 H3 hexes, 95 stations, 4120 walk edges, 1840 rent cells).",
    });

    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 11,
        mode: "p50",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 45,
      },
    });
    expect(computeMock).toHaveBeenCalledTimes(1);
    expect(messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        requestId: 11,
        engineSource: "wasm",
        computeMs: 1.4,
      },
    });

    await handler({
      type: "EXPLAIN_HEX",
      requestId: 12,
      h3Index: "89194ad2903ffff",
      mode: "p50",
      pinA: kingsCrossPin,
      pinB: null,
    });
    expect(explainMock).toHaveBeenCalledTimes(1);
    expect(messages[2]).toMatchObject({
      type: "EXPLAIN_RESULT",
      requestId: 12,
      explanation: {
        h3Index: "89194ad2903ffff",
        degradationDriver: "WASM test driver.",
      },
    });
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
      notice:
        "Remote WASM snapshots unavailable (HTTP 503 from R2); running built-in London demo engine.",
    });

    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 21,
        mode: "scheduled",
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

  it("falls back gracefully to LondonDemoEngine when WASM import fails or lacks RouterEngine", async () => {
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => makeMockBundle(),
      importWasm: async () => ({}),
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
      notice:
        "Remote WASM snapshots unavailable (Loaded router-wasm module does not export RouterEngine.); running built-in London demo engine.",
    });
  });

  it("emits ERROR responses when EXPLAIN_HEX or COMPUTE_ISOCHRONE throws", async () => {
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
    });

    await handler({
      type: "EXPLAIN_HEX",
      requestId: 40,
      h3Index: "nonexistent-hex",
      mode: "p90",
      pinA: kingsCrossPin,
      pinB: null,
    });

    expect(messages[0]).toEqual({
      type: "ERROR",
      requestId: 40,
      message: "Unknown H3 cell: nonexistent-hex",
    });

    const failingWasmHandler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => makeMockBundle(),
      importWasm: async () => ({
        RouterEngine: class {
          public compute_isochrone_json(): string {
            throw new Error("WASM panic during routing");
          }
          public explain_hex_json(): string {
            return "{}";
          }
        },
      }),
    });

    await failingWasmHandler({
      type: "INIT",
      requestId: 41,
      config: { snapshotBaseUrl: "https://r2.example.test/v1" },
    });
    await failingWasmHandler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 42,
        mode: "p90",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
      },
    });

    expect(messages[2]).toEqual({
      type: "ERROR",
      requestId: 42,
      message: "WASM panic during routing",
    });
  });
});
