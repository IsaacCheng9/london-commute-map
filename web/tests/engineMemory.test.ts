import { describe, expect, it, vi } from "vitest";
import { sha256 } from "../src/worker/compactFiles";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { parsePlaces } from "../src/worker/nearestPlaces";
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
  "walksBytes",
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
    // Raw neighbourhoodBytes and full walksBytes are freed even before NEAREST_PLACES.
    await clearMemory();
    expect(files.get("rail neighbourhoodBytes")!.deref()).toBeUndefined();
    expect(files.get("rail walksBytes")!.deref()).toBeUndefined();
    expect(files.get("bus walksBytes")!.deref()).toBeUndefined();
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
    const start = (walkSpeed: "normal" | "faster", sharedFrom?: WasmEngine) =>
      new WasmEngine(
        {
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => makeRouter(bundle.walks.hexH3Indices) },
        },
        bundle,
        { walkSpeed, ...(sharedFrom ? { sharedFrom } : {}) },
      );
    const rail = start("normal");
    const bus = start("faster", rail);
    expect(bus["rentsH3"]).toBe(rail["rentsH3"]);
    expect(bus["nearestCycle"]).toBe(rail["nearestCycle"]);
    expect(bus["timetable"].routeStops).toBe(rail["timetable"].routeStops);
    expect(bus["walkTable"].hexLatLngs).toEqual(rail["walkTable"].hexLatLngs);
  });

  it("reuses walk tables and stops across atWalkSpeed('normal', loaded)", async () => {
    const bundle = await makeBundle();
    const router = makeRouter(bundle.walks.hexH3Indices);
    const stopNameSpy = vi.spyOn(router, "stop_name");
    const core = {
      ...bundle,
      cycles: undefined,
      cyclesBytes: undefined,
      manifest: {
        ...bundle.manifest!,
        stationAreas: [bundle.walks.hexH3Indices[0]!, bundle.walks.hexH3Indices[1]!],
      },
    } as unknown as RemoteSnapshotBundle;
    const initial = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      core,
    );
    const callsAfterInit = stopNameSpy.mock.calls.length;
    const loaded: RemoteSnapshotBundle = {
      ...core,
      cycles: bundle.cycles,
      cyclesBytes: bundle.cyclesBytes,
    };
    const upgraded = initial.atWalkSpeed("normal", loaded);
    expect(stopNameSpy.mock.calls.length).toBe(callsAfterInit);
    expect(upgraded["walkTable"]).toBe(initial["walkTable"]);
    expect(upgraded["nearestWalkStop"]).toBe(initial["nearestWalkStop"]);
    expect(upgraded["nearestWalkMins"]).toBe(initial["nearestWalkMins"]);
    expect(upgraded["stopCoords"]).toBe(initial["stopCoords"]);
    expect(upgraded["canonicalRailByWalkId"]).toBe(
      initial["canonicalRailByWalkId"],
    );
  });

  it("drops redundant p50/p90 arrays for zero-draw quickTripCache queries", async () => {
    const bundle = await makeBundle();
    const hexes = bundle.walks.hexH3Indices;
    const refs: { sched: WeakRef<Uint16Array>; p50: WeakRef<Uint16Array>; p90: WeakRef<Uint16Array> }[] = [];
    const router = {
      ...makeRouter(hexes),
      query_isochrone_with_access: () => {
        const scheduled_mins = new Uint16Array(hexes.length).fill(18);
        const p50_mins = new Uint16Array(hexes.length).fill(18);
        const p90_mins = new Uint16Array(hexes.length).fill(18);
        refs.push({
          sched: new WeakRef(scheduled_mins),
          p50: new WeakRef(p50_mins),
          p90: new WeakRef(p90_mins),
        });
        return { num_hexes: hexes.length, scheduled_mins, p50_mins, p90_mins };
      },
    };
    const engine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );
    // Force Saturday (num_draws === 0) quick trips so the router returns 3 copies.
    (engine as unknown as { weekdayQuickTrips: boolean }).weekdayQuickTrips = false;
    const trips = engine.quickCheckTrips(hexes[0]!, "walk", 30, [pinA]);
    expect(trips.places).toHaveLength(1);
    expect(refs.length).toBeGreaterThan(0);
    await clearMemory();
    expect(refs.every((r) => r.sched.deref() !== undefined)).toBe(true);
    expect(refs.every((r) => r.p50.deref() === undefined)).toBe(true);
    expect(refs.every((r) => r.p90.deref() === undefined)).toBe(true);
  });

  it("releases the raw places.bin buffer after parsePlaces", async () => {
    const areas = ["89194ad14d3ffff", "89194e699c3ffff"];
    const nbBytes = new TextEncoder().encode("neighbourhood");
    const digest = await sha256(nbBytes);
    const buildBuf = () => {
      const name = new TextEncoder().encode("Hyde Park");
      const table = 48 + 2 * 9;
      const bytes = new Uint8Array(table + 11 + 1 + name.length);
      const view = new DataView(bytes.buffer);
      bytes.set(new TextEncoder().encode("LCMP"));
      view.setUint16(4, 3, true);
      view.setUint32(8, 2, true);
      view.setUint32(12, 1, true);
      bytes.set(digest, 16);
      view.setUint16(48, 1, true);
      bytes[48 + 12] = 5;
      view.setInt32(table, 515_000_000, true);
      view.setInt32(table + 4, -1_600_000, true);
      view.setUint16(table + 9, 1, true);
      bytes[table + 11] = name.length;
      bytes.set(name, table + 12);
      return bytes;
    };
    let rawRef: WeakRef<ArrayBufferLike>;
    const lookup = (() => {
      const raw = buildBuf();
      rawRef = new WeakRef(raw.buffer);
      return parsePlaces(raw, areas, digest);
    })();
    expect(lookup(areas[0]!).park?.name).toBe("Hyde Park");
    await clearMemory();
    expect(rawRef!.deref()).toBeUndefined();
    expect(lookup(areas[0]!).park?.name).toBe("Hyde Park");
  });

  it("does not instantiate LondonDemoEngine when WASM initialises", async () => {
    const protoSpy = vi.spyOn(LondonDemoEngine.prototype, "getTransitNetwork");
    const bundle = await makeBundle();
    const messages: WorkerResponse[] = [];
    const handle = createRouterWorkerHandler({
      postMessage: (message) => messages.push(message),
      loadSnapshots: async () => bundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: {
          from_snapshots: () => makeRouter(bundle.walks.hexH3Indices),
        },
      }),
    });
    await handle({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1" },
    });
    expect(messages[0]).toMatchObject({ type: "INIT_READY", engineSource: "wasm" });
    expect(protoSpy).not.toHaveBeenCalled();
    protoSpy.mockRestore();
  });

  it("maps platform stop IDs when busEngine shares railEngine routeStops", async () => {
    const bundle = await makeBundle();
    const hexes = bundle.walks.hexH3Indices;
    const cutoff = bundle.walks.header.numStations;
    const railEntrances = Array.from({ length: cutoff }, (_, i) =>
      i === 0 ? "Victoria" : `Station ${i}`,
    );
    const platforms = ["Victoria (Vic)", "Stockwell (Vic)", "Pimlico (Vic)"];
    const railNames = [...railEntrances, ...platforms];
    const busNames = [
      ...railEntrances,
      "High Street (Bus)",
      "Market Square (Bus)",
      ...platforms,
    ];
    const makeStopRouter = (names: readonly string[]) => ({
      ...makeRouter(hexes),
      num_stops: () => names.length,
      stop_name: (s: number) => names[s],
      explain_hex_with_access: (hex: number) => ({
        hex_index: hex,
        h3_index: BigInt(`0x${hexes[hex]!}`),
        best_station_name: "Victoria",
        walk_mins: 3,
        access_mode: "walk",
        scheduled_mins: 1,
        p50_mins: 1,
        p90_mins: 1,
        departure_mins: 500,
        legs: [
          {
            kind: "Transit" as const,
            route_name: "Victoria line",
            mode: "Tube" as const,
            from_stop_id: names.indexOf("Victoria (Vic)"),
            from_stop_name: "Victoria (Vic)",
            to_stop_id: names.indexOf("Pimlico (Vic)"),
            to_stop_name: "Pimlico (Vic)",
            departure_mins: 503,
            duration_mins: 5,
            p_cancel_bps: 0,
            p90_delay_s: 0,
          },
        ],
      }),
    });
    const rail = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => makeStopRouter(railNames) },
      },
      bundle,
    );
    // Inject a synthetic rail route pattern on railEngine's routeStops using rail platform IDs.
    const routeStops = rail["timetable"].routeStops as Map<string, unknown[]>;
    routeStops.set("Victoria line", [
      {
        stops: new Uint16Array([cutoff, cutoff + 1, cutoff + 2]),
        numTrips: 1,
        readWindows: () => 1,
        readTimes: (_trip: number, pos: number) =>
          [
            [503, 503],
            [505, 506],
            [508, 508],
          ][pos] as [number, number],
      },
    ]);
    const bus = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => makeStopRouter(busNames) },
      },
      { ...bundle, timetableBytes: new Uint8Array(36) },
      { sharedFrom: rail },
    );
    expect(bus["timetable"].routeStops).toBe(rail["timetable"].routeStops);
    const railExp = rail.explainHex(hexes[1]!, "scheduled", "morning", pinA, null);
    const busExp = bus.explainHex(hexes[1]!, "scheduled", "morning", pinA, null);
    expect(busExp.legs[0]!.viaStops).toEqual(["Stockwell (Vic)"]);
    expect(busExp.legs[0]!.viaDepartureMins).toEqual([506]);
    expect(busExp.legs[0]!.viaStops).toEqual(railExp.legs[0]!.viaStops);
    expect(busExp.legs[0]!.viaDepartureMins).toEqual(
      railExp.legs[0]!.viaDepartureMins,
    );
  });
});
