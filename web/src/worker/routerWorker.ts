import { LondonDemoEngine } from "./demoEngine";
import {
  loadRemoteSnapshots,
  type RemoteSnapshotBundle,
} from "./snapshotClient";
import type {
  EngineSource,
  HexExplanation,
  IsochroneResponse,
  WorkerInitConfig,
  WorkerRequest,
  WorkerResponse,
} from "./types";

export interface WasmRouterBindings {
  default?: (moduleOrPath?: string) => Promise<unknown>;
  RouterEngine?: new (
    timetableBytes: Uint8Array,
    delaysBytes: Uint8Array,
    walksBytes: Uint8Array,
    rentsBytes: Uint8Array,
  ) => {
    compute_isochrone_json(requestJson: string): string;
    explain_hex_json(requestJson: string): string;
  };
}

export interface RouterWorkerDeps {
  readonly postMessage: (message: WorkerResponse) => void;
  readonly demoEngine?: Pick<
    LondonDemoEngine,
    "computeIsochrone" | "explainHex"
  >;
  readonly loadSnapshots?: (baseUrl: string) => Promise<RemoteSnapshotBundle>;
  readonly importWasm?: (url: string) => Promise<WasmRouterBindings>;
}

interface ActiveWasmEngine {
  readonly computeIsochrone: (requestJson: string) => IsochroneResponse;
  readonly explainHex: (requestJson: string) => HexExplanation;
}

/**
 * Create an isolated, unit-testable worker message handler with injectable
 * snapshot loader and WASM importer dependencies.
 */
export function createRouterWorkerHandler(
  deps: RouterWorkerDeps,
): (message: WorkerRequest) => Promise<void> {
  const demoEngine = deps.demoEngine ?? new LondonDemoEngine();
  const loadSnapshots =
    deps.loadSnapshots ?? ((baseUrl: string) => loadRemoteSnapshots(baseUrl));
  const importWasm =
    deps.importWasm ??
    ((url: string) =>
      import(/* @vite-ignore */ url) as Promise<WasmRouterBindings>);

  let wasmEngine: ActiveWasmEngine | null = null;
  let activeSource: EngineSource = "demo";
  let snapshotNotice: string | undefined;

  async function tryInitWasmEngine(
    config: WorkerInitConfig,
  ): Promise<{ source: EngineSource; notice?: string }> {
    const baseUrl = config.snapshotBaseUrl?.trim();
    if (!baseUrl) {
      wasmEngine = null;
      return {
        source: "demo",
        notice:
          "Built-in Greater London demo network active. Set VITE_SNAPSHOT_BASE_URL to connect R2 binary snapshots and router-wasm.",
      };
    }

    try {
      const snapshots: RemoteSnapshotBundle = await loadSnapshots(baseUrl);
      const wasmJsUrl =
        config.wasmUrl?.trim() ||
        `${baseUrl.replace(/\/+$/, "")}/router_wasm.js`;
      const bindings = await importWasm(wasmJsUrl);

      if (typeof bindings.default === "function") {
        await bindings.default();
      }
      if (typeof bindings.RouterEngine !== "function") {
        throw new Error(
          "Loaded router-wasm module does not export RouterEngine.",
        );
      }

      const instance = new bindings.RouterEngine(
        snapshots.timetableBytes,
        snapshots.delaysBytes,
        snapshots.walksBytes,
        snapshots.rentsBytes,
      );

      wasmEngine = {
        computeIsochrone: (requestJson: string) => {
          const parsed = JSON.parse(
            instance.compute_isochrone_json(requestJson),
          ) as IsochroneResponse;
          return { ...parsed, engineSource: "wasm" };
        },
        explainHex: (requestJson: string) =>
          JSON.parse(instance.explain_hex_json(requestJson)) as HexExplanation,
      };

      return {
        source: "wasm",
        notice: `Connected to router-wasm (${snapshots.walks.header.numHexes} H3 hexes, ${snapshots.walks.header.numStations} stations, ${snapshots.walks.header.numEdges} walk edges, ${snapshots.rents.header.numHexes} rent cells).`,
      };
    } catch (error) {
      wasmEngine = null;
      const detail =
        error instanceof Error ? error.message : "Unknown snapshot load error.";
      return {
        source: "demo",
        notice: `Remote WASM snapshots unavailable (${detail}); running built-in London demo engine.`,
      };
    }
  }

  return async (message: WorkerRequest): Promise<void> => {
    try {
      switch (message.type) {
        case "INIT": {
          const initResult = await tryInitWasmEngine(message.config);
          activeSource = initResult.source;
          snapshotNotice = initResult.notice;
          deps.postMessage({
            type: "INIT_READY",
            requestId: message.requestId,
            engineSource: activeSource,
            notice: snapshotNotice,
          });
          return;
        }

        case "COMPUTE_ISOCHRONE": {
          const result = wasmEngine
            ? wasmEngine.computeIsochrone(JSON.stringify(message.payload))
            : demoEngine.computeIsochrone(message.payload);
          deps.postMessage({
            type: "ISOCHRONE_RESULT",
            payload: {
              ...result,
              requestId: message.payload.requestId,
              snapshotNotice,
            },
          });
          return;
        }

        case "EXPLAIN_HEX": {
          const explanation = wasmEngine
            ? wasmEngine.explainHex(
                JSON.stringify({
                  h3Index: message.h3Index,
                  mode: message.mode,
                  pinA: message.pinA,
                  pinB: message.pinB,
                }),
              )
            : demoEngine.explainHex(
                message.h3Index,
                message.mode,
                message.pinA,
                message.pinB,
              );
          deps.postMessage({
            type: "EXPLAIN_RESULT",
            requestId: message.requestId,
            explanation,
          });
          return;
        }
      }
    } catch (error) {
      const requestId =
        message.type === "COMPUTE_ISOCHRONE"
          ? message.payload.requestId
          : message.requestId;
      deps.postMessage({
        type: "ERROR",
        requestId,
        message: error instanceof Error ? error.message : "Worker error.",
      });
    }
  };
}

if (
  typeof self !== "undefined" &&
  typeof self.addEventListener === "function" &&
  typeof self.postMessage === "function"
) {
  const handleMessage = createRouterWorkerHandler({
    postMessage: (message) => self.postMessage(message),
  });
  self.addEventListener("message", (event: MessageEvent<WorkerRequest>) => {
    void handleMessage(event.data);
  });
}
