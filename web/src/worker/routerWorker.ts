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

interface WasmRouterBindings {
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

interface ActiveWasmEngine {
  readonly computeIsochrone: (requestJson: string) => IsochroneResponse;
  readonly explainHex: (requestJson: string) => HexExplanation;
}

const demoEngine = new LondonDemoEngine();
let wasmEngine: ActiveWasmEngine | null = null;
let activeSource: EngineSource = "demo";
let snapshotNotice: string | undefined;

async function tryInitWasmEngine(
  config: WorkerInitConfig,
): Promise<{ source: EngineSource; notice?: string }> {
  const baseUrl = config.snapshotBaseUrl?.trim();
  if (!baseUrl) {
    return {
      source: "demo",
      notice:
        "Built-in Greater London demo network active. Set VITE_SNAPSHOT_BASE_URL to connect R2 binary snapshots and router-wasm.",
    };
  }

  try {
    const snapshots: RemoteSnapshotBundle = await loadRemoteSnapshots(baseUrl);
    const wasmJsUrl =
      config.wasmUrl?.trim() || `${baseUrl.replace(/\/+$/, "")}/router_wasm.js`;
    const bindings = (await import(
      /* @vite-ignore */ wasmJsUrl
    )) as WasmRouterBindings;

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
      notice: `Connected to router-wasm (${snapshots.walks.records.length} H3 walks, ${snapshots.rents.records.length} rent cells).`,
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

function post(message: WorkerResponse): void {
  self.postMessage(message);
}

self.addEventListener("message", async (event: MessageEvent<WorkerRequest>) => {
  const message = event.data;

  try {
    switch (message.type) {
      case "INIT": {
        const initResult = await tryInitWasmEngine(message.config);
        activeSource = initResult.source;
        snapshotNotice = initResult.notice;
        post({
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
        post({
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
        post({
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
    post({
      type: "ERROR",
      requestId,
      message: error instanceof Error ? error.message : "Worker error.",
    });
  }
});
