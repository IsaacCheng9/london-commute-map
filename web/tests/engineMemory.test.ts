import { describe, expect, it, vi } from "vitest";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  parseH3WalksBinary,
  type AccessTable,
  type RemoteSnapshotBundle,
} from "../src/worker/snapshotClient";
import {
  getOfficeHub,
  hubToPinInput,
  type AccessMode,
  type PinInput,
  type WorkerResponse,
} from "../src/worker/types";
import { WasmEngine } from "../src/worker/wasmEngine";
import { readGoldenFile, readGoldenTimetable } from "./goldenTimetable";

const pinA: PinInput = hubToPinInput(getOfficeHub("victoria"));
const none = new Uint16Array(3);

/** Clear out everything that nothing refers to any more. */
async function clearMemory(): Promise<void> {
  const [v8Module, vmModule] = ["node:v8", "node:vm"];
  const v8 = (await import(v8Module!)) as { setFlagsFromString(flag: string): void };
  const vm = (await import(vmModule!)) as { runInNewContext(code: string): () => void };
  v8.setFlagsFromString("--expose-gc");
  // Objects stay until the end of the task that last looked at them.
  await new Promise((resolve) => setTimeout(resolve));
  vm.runInNewContext("gc")();
}

/** Track results without keeping them, as the real router copies its files. */
function makeRouter(hexes: readonly string[], results: WeakRef<object>[] = []) {
  return {
    num_stops: () => 2,
    num_hexes: () => hexes.length,
    stop_name: (stop: number) => ["Victoria", "Pimlico"][stop],
    load_walks: () => {},
    load_cycles: () => {},
    load_drives: () => {},
    has_cycles: () => true,
    hex_h3_indices_for_access: (_mode: number) =>
      hexes.map((h3) => BigInt(`0x${h3}`)),
    query_isochrone_with_access: () => {
      const mins = hexes.map(() => 20);
      results.push(new WeakRef(mins));
      return {
        ...{ num_hexes: hexes.length, scheduled_mins: mins },
        ...{ p50_mins: mins, p90_mins: mins },
      };
    },
    hex_routes_with_access: () => ({ hex_routes: hexes.map(() => 0), routes: [[]] }),
    explain_hex_with_access: () => {
      throw new Error("Unused.");
    },
  };
}

/** Load new copies of the files, as each download does. */
async function makeBundle(): Promise<RemoteSnapshotBundle> {
  const walksBytes = await readGoldenFile("walks_v1.bin");
  const walks = parseH3WalksBinary(walksBytes);
  return {
    timetableBytes: await readGoldenTimetable(),
    delaysBytes: new Uint8Array(12),
    walksBytes,
    rentsBytes: new Uint8Array(12),
    cyclesBytes: new Uint8Array(12),
    neighbourhoodBytes: new Uint8Array(12),
    walks,
    cycles: { ...walks },
    rents: {
      ...{ header: { numHexes: 0 }, hexH3Indices: [], medianRentGbp: none },
      ...{ medianRent1BedGbp: none, medianRent2BedGbp: none },
      ...{ medianRent3BedGbp: none, medianPriceKGbp: none },
      ...{ priceSalesCount: none, lastSoldDays: none },
    },
    manifest: {
      ...{ modes: [], coverageNote: "", stations: 2, hexes: 2, hasBuses: true },
      builtAtUtc: "2026-12-31T00:00:00Z",
    },
  } as unknown as RemoteSnapshotBundle;
}

const RAW_FILES = [
  "timetableBytes",
  "delaysBytes",
  "rentsBytes",
  "cyclesBytes",
  "neighbourhoodBytes",
] as const;

describe("the engine's memory", () => {
  it("lets go of the files and old results that nothing needs", async () => {
    const files = new Map<string, WeakRef<ArrayBufferLike>>();
    const results: WeakRef<object>[] = [];
    const track = (from: string, bundle: RemoteSnapshotBundle) => {
      for (const name of RAW_FILES) {
        files.set(`${from} ${name}`, new WeakRef(bundle[name]!.buffer));
      }
      return bundle;
    };
    const { hexH3Indices } = (await makeBundle()).walks;
    const messages: WorkerResponse[] = [];
    const handle = createRouterWorkerHandler({
      postMessage: (message) => messages.push(message),
      loadSnapshots: async () => {
        const bundle = track("rail", await makeBundle());
        return { ...bundle, complete: Promise.resolve({ ...bundle }) };
      },
      loadBusSnapshots: async () => track("bus", await makeBundle()),
      loadPlaces: async () => () => ({}),
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => makeRouter(hexH3Indices, results) },
      }),
    });
    const config = { snapshotBaseUrl: "https://r2.example.test/v1" };
    await handle({ type: "INIT", requestId: 1, config });
    const ready = { type: "BUSES_READY", available: true };
    await vi.waitFor(() => expect(messages).toContainEqual(ready));
    await handle({ type: "NEAREST_PLACES", requestId: 2, h3Indexes: [] });
    const request = { mode: "p90", trip: "morning", pinA, pinB: null } as const;
    const drawMap = (requestId: number) =>
      handle({
        type: "COMPUTE_ISOCHRONE",
        payload: { ...request, requestId, maxCutoffMins: 60 },
      });
    await drawMap(3);
    const options = { officeDays: 5, railcard: "none", parkingGbp: 0 } as const;
    await handle({ type: "AREA_TRAVEL", requestId: 4, request, options });
    expect(messages.at(-1)!.type).toBe("AREA_TRAVEL_RESULT");
    const numOld = results.length;

    await handle({ type: "SET_WALK_SPEED", walkSpeed: "slower" });
    await drawMap(5);
    expect(messages.at(-1)!.type).toBe("ISOCHRONE_RESULT");
    await clearMemory();
    const held = [...files].filter(([, file]) => file.deref()).map(([name]) => name);
    expect(held).toEqual([]);
    expect(results.slice(0, numOld).filter((result) => result.deref())).toEqual([]);
    // The new map is still in use, so this can tell the two apart.
    expect(results.at(-1)!.deref()).toBeDefined();
  });

  it("keeps the areas of the last few mixes of ways, and no more", async () => {
    const bundle = await makeBundle();
    const router = makeRouter(bundle.walks.hexH3Indices);
    const list = vi.spyOn(router, "hex_h3_indices_for_access");
    const bindings = {
      default: async () => undefined,
      WasmRouter: { from_snapshots: () => router },
    };
    const engine = new WasmEngine(bindings, bundle);
    const drives: AccessTable = { bytes: none as never, snapshot: bundle.walks };
    engine.addDrives(drives, engine);
    /** Count the lists that drawing maps by each of these ways makes. */
    const countLists = (...ways: AccessMode[]) => {
      list.mockClear();
      for (const accessMode of ways) {
        engine.computeIsochrone({
          ...{ requestId: 1, mode: "p90", trip: "morning", pinA, pinB: null },
          ...{ maxCutoffMins: 60, accessMode },
        });
      }
      return list.mock.calls.length;
    };
    expect(countLists("cycle", "drive", "walk,cycle")).toBe(3);
    expect(countLists("walk", "drive", "walk,cycle", "walk", "cycle")).toBe(0);
    // A fourth takes the place of the one used longest ago, not the oldest.
    expect(countLists("walk,drive", "cycle")).toBe(1);
    expect(countLists("drive")).toBe(1);
  });

  it("shares what one file gives between the two engines", async () => {
    const bundle = await makeBundle();
    const start = (walkSpeed: "normal" | "faster") =>
      new WasmEngine(
        {
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => makeRouter(bundle.walks.hexH3Indices) },
        },
        bundle,
        { walkSpeed },
      );
    const [rail, bus] = [start("normal"), start("faster")];
    expect(bus["rentIds"]).toBe(rail["rentIds"]);
    expect(bus["nearestCycle"]).toBe(rail["nearestCycle"]);
  });
});
