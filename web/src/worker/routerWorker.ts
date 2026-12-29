import { LondonDemoEngine } from "./demoEngine";
import {
  formatSnapshotManifestNotice,
  loadRemoteSnapshots,
  type RemoteSnapshotBundle,
} from "./snapshotClient";
import type {
  EngineSource,
  WorkerInitConfig,
  WorkerRequest,
  WorkerResponse,
} from "./types";

import { WasmEngine, type WasmRouterBindings } from "./wasmEngine";

export interface RouterWorkerDeps {
  readonly postMessage: (message: WorkerResponse) => void;
  readonly demoEngine?: Pick<
    LondonDemoEngine,
    "computeIsochrone" | "explainHex"
  >;
  readonly loadSnapshots?: (baseUrl: string) => Promise<RemoteSnapshotBundle>;
  readonly importWasm?: (url: string) => Promise<WasmRouterBindings>;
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

  let wasmEngine: WasmEngine | null = null;
  let activeSource: EngineSource = "demo";
  let snapshotNotice: string | undefined;
  let snapshotModes: readonly string[] | undefined;

  async function tryInitWasmEngine(config: WorkerInitConfig): Promise<{
    source: EngineSource;
    notice?: string;
    modes?: readonly string[];
  }> {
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

      if (!bindings.WasmRouter?.from_snapshots) {
        throw new Error("Loaded module lacks WasmRouter.from_snapshots.");
      }
      await bindings.default();
      wasmEngine = new WasmEngine(bindings, snapshots);

      const modes =
        snapshots.manifest && snapshots.manifest.modes.length > 0
          ? [...snapshots.manifest.modes]
          : undefined;

      return {
        source: "wasm",
        notice: snapshots.manifest
          ? formatSnapshotManifestNotice(snapshots.manifest)
          : `Connected to router-wasm (${snapshots.walks.header.numHexes} H3 hexes, ${snapshots.walks.header.numStations} stations, ${snapshots.walks.header.numEdges} walk edges, ${snapshots.rents.header.numHexes} rent cells).`,
        ...(modes ? { modes } : {}),
      };
    } catch (error) {
      wasmEngine = null;
      const detail = error instanceof Error ? error.message : String(error);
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
          snapshotModes = initResult.modes;
          deps.postMessage({
            type: "INIT_READY",
            requestId: message.requestId,
            engineSource: activeSource,
            hasCycles: wasmEngine ? wasmEngine.hasCycles : true,
            notice: snapshotNotice,
          });
          return;
        }

        case "COMPUTE_ISOCHRONE": {
          const result = (wasmEngine ?? demoEngine).computeIsochrone(
            message.payload,
          );
          deps.postMessage({
            type: "ISOCHRONE_RESULT",
            payload: {
              ...result,
              requestId: message.payload.requestId,
              hasCycles:
                result.hasCycles ?? (wasmEngine ? wasmEngine.hasCycles : true),
              snapshotNotice,
              ...(snapshotModes ? { snapshotModes } : {}),
            },
          });
          return;
        }

        case "EXPLAIN_HEX": {
          const explanation = (wasmEngine ?? demoEngine).explainHex(
            message.h3Index,
            message.mode,
            message.trip,
            message.pinA,
            message.pinB,
            {
              morningArriveMins: message.morningArriveMins,
              eveningDepartMins: message.eveningDepartMins,
              satLateDepartMins: message.satLateDepartMins,
            },
            message.accessMode,
            message.maxAccessMins,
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
        message: error instanceof Error ? error.message : String(error),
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
