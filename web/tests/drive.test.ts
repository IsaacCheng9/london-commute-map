import { describe, expect, it, vi } from "vitest";
import { createInitialAppState } from "../src/state/appState";
import { parseUrlState, serializeUrlState } from "../src/state/urlState";
import { getTravelCost } from "../src/ui/monthlyCost";
import { describeNormalRoute } from "../src/ui/normalRoute";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  loadRemoteDrives,
  type AccessTable,
  type RemoteSnapshotBundle,
} from "../src/worker/snapshotClient";
import {
  chooseAccess,
  getOfficeHub,
  hubToPinInput,
  type AccessMode,
  type HexExplanation,
  type WorkerResponse,
} from "../src/worker/types";

const kingsCross = hubToPinInput(getOfficeHub("kings_cross"));
const near = "89194ad1683ffff";
const far = "89195da6807ffff";

const makeTable = (hexes: string[], mins: number[]) => ({
  header: {
    ...{ magic: "LCMW" as const, version: 1 as const, flags: 0 },
    ...{ numHexes: hexes.length, numStations: 1, numEdges: hexes.length },
  },
  hexH3Indices: hexes,
  stationEdgeOffsets: Uint32Array.of(0, hexes.length),
  edgeHexIds: Uint16Array.from(hexes.keys()),
  edgeWalkMins: Uint8Array.from(mins),
});
const drives: AccessTable = {
  bytes: Uint8Array.of(1),
  snapshot: makeTable([near, far], [25, 12]),
};

/** Start a worker whose station is a 25-minute walk from the nearer area. */
async function startWorker(
  loadDrives: typeof loadRemoteDrives,
  { hasDrives = true, isEarly = false } = {},
) {
  const messages: WorkerResponse[] = [];
  const loadIntoEngine = vi.fn();
  const none = new Uint16Array();
  let isBroken = false;
  let arrive = () => {};
  const snapshots = {
    timetable: { numStops: 1 },
    delays: { numProfiles: 1 },
    walks: makeTable([near], [25]),
    walksBytes: new Uint8Array(64),
    manifest: {
      ...{ modes: ["Tube"], coverageNote: "", hasDrives, hasBuses: true },
      ...{ builtAtUtc: "2026-12-29T00:00:00Z", stations: 1, hexes: 1 },
    },
    rents: {
      ...{ header: { numHexes: 0 }, hexH3Indices: [], medianRentGbp: none },
      ...{ medianRent1BedGbp: none, medianRent2BedGbp: none },
      ...{ medianRent3BedGbp: none, medianPriceKGbp: none },
      ...{ priceSalesCount: none, lastSoldDays: none },
    },
  } as unknown as RemoteSnapshotBundle;
  const complete = new Promise<RemoteSnapshotBundle>((resolve) => {
    arrive = () => resolve({ ...snapshots });
  });
  const handle = createRouterWorkerHandler({
    postMessage: (message) => messages.push(message),
    loadDrives,
    loadSnapshots: async () => ({
      ...snapshots,
      ...(isEarly ? { complete } : {}),
    }),
    loadBusSnapshots: async () => snapshots,
    importWasm: async () => ({
      default: async () => undefined,
      WasmRouter: {
        from_snapshots: () => {
          if (isBroken) throw new Error("Out of memory");
          // Each engine needs its own copy of the drives.
          let hasLoaded = false;
          return {
            num_stops: () => 1,
            num_hexes: () => 1,
            stop_name: () => "King's Cross St. Pancras",
            load_cycles: () => {},
            has_cycles: () => false,
            load_drives: (bytes: Uint8Array) => {
              loadIntoEngine(bytes);
              hasLoaded = true;
            },
            hex_h3_indices_for_access: (mode: number) =>
              BigUint64Array.from(
                mode === 3 && hasLoaded ? [near, far] : [near],
                (hex) => BigInt(`0x${hex}`),
              ),
            query_isochrone_with_access: (...args: unknown[]) => {
              if (args[6] === 3 && !hasLoaded) throw new Error("No drives");
              const mins = args[6] === 3 ? [25, 12] : [25];
              return {
                ...{ num_hexes: mins.length, scheduled_mins: mins },
                ...{ p50_mins: mins, p90_mins: mins },
              };
            },
            explain_hex_with_access: vi.fn(),
          };
        },
      },
    }),
  });
  const config = { snapshotBaseUrl: "https://r2.example.test/v1" };
  const init = handle({ type: "INIT", requestId: 1, config });
  if (isEarly) await vi.waitFor(() => expect(messages).toHaveLength(1));
  else await init;
  const ask = async (requestId: number, accessMode: AccessMode, limit = 20) => {
    await handle({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        ...{ requestId, mode: "p90", trip: "morning", maxCutoffMins: 60 },
        ...{ pinA: kingsCross, pinB: null, accessMode, maxAccessMins: limit },
      },
    });
    return messages.at(-1)!;
  };
  const cells = (message: WorkerResponse) =>
    message.type === "ISOCHRONE_RESULT"
      ? message.payload.cells.map((cell) => cell.nearestStationMins)
      : message;
  const restart = () => handle({ type: "INIT", requestId: 9, config });
  const breakEngine = () => (isBroken = true);
  return {
    ...{ messages, handle, ask, cells, loadIntoEngine },
    ...{ init, arrive, restart, breakEngine },
  };
}

describe("downloading the drive times", () => {
  it("waits until someone drives, then shares one copy", async () => {
    const load = vi.fn(async () => drives);
    const { messages, ask, cells, loadIntoEngine } = await startWorker(load, {
      isEarly: true,
    });
    expect(messages[0]).toMatchObject({ hasDrives: true, engineSource: "wasm" });
    expect(cells(await ask(2, "walk", 30))).toEqual([25]);
    expect(load).not.toHaveBeenCalled();
    expect(loadIntoEngine).not.toHaveBeenCalled();

    await Promise.all([ask(3, "drive"), ask(4, "drive")]);
    // Skip the first, as the page has already replaced it. The other files
    // still haven't arrived, but driving doesn't need them.
    expect(messages.slice(2).map(cells)).toEqual([[25, 12]]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(loadIntoEngine).toHaveBeenCalledTimes(1);
    // The limit is for the drive, so a shorter one leaves the longer walk.
    expect(cells(await ask(5, "drive", 5))).toEqual([25, undefined]);
  });

  it("waits for the drives to chart other times too", async () => {
    const { messages, handle } = await startWorker(async () => drives);
    await handle({
      ...{ type: "COMMUTE_BY_TIME", requestId: 2, h3Index: far },
      request: {
        ...{ mode: "p90", trip: "morning", pinA: kingsCross, pinB: null },
        ...{ accessMode: "drive", maxAccessMins: 20 },
      },
    });
    // Only a drive reaches this area.
    expect(messages.at(-1)).toMatchObject({
      ...{ type: "COMMUTE_BY_TIME_RESULT", requestId: 2 },
      times: Array<number>(11).fill(12),
    });
  });

  it("tries again after a download fails or does not fit", async () => {
    const load = vi
      .fn(async () => drives)
      .mockRejectedValueOnce(new Error("HTTP 503"));
    const { ask, loadIntoEngine } = await startWorker(load);
    loadIntoEngine.mockImplementationOnce(() => {
      throw new Error("drives/timetable mismatch");
    });
    expect(await ask(2, "drive")).toMatchObject({ message: "HTTP 503" });
    expect(await ask(3, "drive")).toMatchObject({ type: "ERROR" });
    expect((await ask(4, "drive")).type).toBe("ISOCHRONE_RESULT");
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("says when the data has no driving", async () => {
    const { messages } = await startWorker(async () => drives, {
      hasDrives: false,
    });
    expect(messages[0]).toMatchObject({ hasDrives: false });
  });

  it("keeps the drives when an engine is replaced", async () => {
    const load = vi.fn(async () => drives);
    const worker = await startWorker(load, { isEarly: true });
    const { messages, handle, ask, cells, loadIntoEngine } = worker;
    expect(cells(await ask(2, "drive"))).toEqual([25, 12]);

    // The late files replace the first engine, and buses bring a second.
    worker.arrive();
    await worker.init;
    const bus = { type: "BUSES_READY", available: true };
    await vi.waitFor(() => expect(messages).toContainEqual(bus));
    expect(cells(await ask(3, "drive"))).toEqual([25, 12]);
    await handle({ type: "SET_WALK_SPEED", walkSpeed: "slower" });
    expect(cells(await ask(4, "drive"))).toEqual([29, 12]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(loadIntoEngine).toHaveBeenCalledTimes(3);
  });

  it("uses the new engine if the late files arrive before the drives", async () => {
    let finish = (_: AccessTable) => {};
    const load = () => new Promise<AccessTable>((done) => (finish = done));
    const worker = await startWorker(load, { isEarly: true });
    const drive = worker.ask(2, "drive");
    worker.arrive();
    await worker.init;
    expect(worker.messages.map(({ type }) => type)).not.toContain(
      "ISOCHRONE_RESULT",
    );
    finish(drives);
    await drive;
    const maps = worker.messages.filter((m) => m.type === "ISOCHRONE_RESULT");
    expect(maps.map(worker.cells)).toEqual([[25, 12]]);
  });

  it("never answers a drive with the demo after the engine fails", async () => {
    let finish = (_: AccessTable) => {};
    const load = () => new Promise<AccessTable>((done) => (finish = done));
    const worker = await startWorker(load, { isEarly: true });
    const drive = worker.ask(2, "drive");
    worker.breakEngine();
    worker.arrive();
    await worker.init;
    finish(drives);
    await drive;
    expect(worker.messages.map(({ type }) => type)).toEqual([
      "INIT_READY",
      "EXTRAS_READY",
    ]);
    await worker.restart();
    expect(worker.messages.at(-1)).toMatchObject({
      ...{ type: "INIT_READY", engineSource: "demo", hasDrives: false },
    });
  });

  it("gives up on a server that fails or never answers", async () => {
    const stuck = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener("abort", () =>
            reject(init!.signal!.reason as Error),
          );
        }),
    );
    const base = "https://r2.example.test/v1/";
    await expect(
      loadRemoteDrives(base, undefined, stuck as typeof fetch, 20),
    ).rejects.toThrow(/timed out/i);
    expect(String(stuck.mock.calls[0]![0])).toMatch(
      /^https:\/\/r2\.example\.test\/v1\/h3_drives\./,
    );
    const down = async () => new Response(null, { status: 503 });
    await expect(loadRemoteDrives(base, undefined, down)).rejects.toThrow("503");
  });
});

describe("driving in links", () => {
  const base = createInitialAppState();
  const parse = (search: string) => {
    const state = parseUrlState(search, base);
    return [state.accessMode, state.maxAccessMins, state.parkingGbp];
  };

  it.each([
    ["?access=drive", ["drive", 20, 8]],
    ["?access=drive&walk=10&parking=7.5", ["drive", 10, 7.5]],
    ["?access=drive&parking=0", ["drive", 20, 0]],
  ])("round-trips %s", (search, expected) => {
    expect(parse(search)).toEqual(expected);
    expect(serializeUrlState(parseUrlState(search, base))).toBe(search);
  });

  it("ignores odd prices, limits drives and leaves out unused prices", () => {
    for (const bad of ["", "-1", "101", "1e1", "abc", "%C2%A35", "1,0"]) {
      expect(parse(`?access=drive&parking=${bad}`), bad).toEqual(["drive", 20, 8]);
    }
    expect(parse("?access=drive&walk=45")).toEqual(["drive", 20, 8]);
    expect(serializeUrlState(parseUrlState("?parking=5", base))).toBe("");
  });

  it("keeps a limit that someone chose, but not the usual one", () => {
    const data = { hasCycles: true, hasDrives: true };
    const change = (from: AccessMode, maxAccessMins: number, to: AccessMode) =>
      chooseAccess({ accessMode: from, maxAccessMins }, data, to).maxAccessMins;
    expect(change("walk", 30, "drive")).toBe(20);
    expect(change("drive", 20, "walk")).toBe(30);
    expect(change("walk", 15, "drive")).toBe(15);
    expect(change("walk", 45, "drive")).toBe(20);
  });
});

describe("the cost of parking", () => {
  const legs = [
    {
      ...{ mode: "tube" as const, routeName: "Victoria line to Brixton" },
      ...{ fromStop: "Brixton", toStop: "Victoria", viaStops: [] },
      ...{ durationMins: 10, cancelRatePct: 1, p90DelayMins: 2 },
    },
  ];
  const walked = { legs, walkMins: 9, pinAWalkMins: 9, pinBWalkMins: 9, pinBLegs: legs };
  const options = { officeDays: 3, railcard: "none", parkingGbp: 7.5 } as const;
  const price = (exp: Partial<HexExplanation>, two = false, parkingGbp = 7.5) =>
    getTravelCost({ ...walked, ...exp }, two, { ...options, parkingGbp });

  it("joins travel only when the best journey uses the car", () => {
    const [onFoot, byCar] = [price({}), price({ accessMode: "drive" })];
    expect(byCar.gbp).toBeCloseTo(onFoot.gbp! + 97.5);
    expect(byCar.note).toBe(`Includes \u00a397.50 parking. ${onFoot.note}`);
    expect(price({ accessMode: "cycle" })).toEqual(onFoot);
    expect(price({ accessMode: "drive" }, false, 0)).toEqual(onFoot);
  });

  it("counts once a day when two people drive, or only one does", () => {
    const onFoot = price({}, true).gbp!;
    for (const pinBAccessMode of ["drive", "walk"] as const) {
      expect(
        price({ pinAAccessMode: "drive", pinBAccessMode }, true).gbp,
      ).toBeCloseTo(onFoot + 97.5);
    }
    expect(price({ pinBAccessMode: "drive" }, true).gbp).toBeCloseTo(
      onFoot + 97.5,
    );
  });

  it("leaves an unknown fare unknown", () => {
    const unknown = price({ walkMins: undefined });
    expect(price({ walkMins: undefined, accessMode: "drive" })).toEqual(unknown);
    expect(unknown.gbp).toBeNull();
  });

  it("is in the price of the route without high-speed trains", () => {
    const describe = (pinAAccessMode: "walk" | "drive") =>
      describeNormalRoute(
        { normalRoute: { ...walked, pinAAccessMode, mins: 50 } } as unknown as HexExplanation,
        false,
        options,
      );
    const [onFoot, byCar] = (["walk", "drive"] as const).map((mode) =>
      Number(/\u00a3([\d.]+)\/mo/.exec(describe(mode)!)![1]),
    );
    expect(byCar! - onFoot!).toBeCloseTo(97.5);
  });
});

it("drives in the demo only to save 10 minutes or where nobody can walk", () => {
  const demo = new LondonDemoEngine();
  const minutes = (accessMode: AccessMode, maxAccessMins: number) =>
    demo.computeIsochrone({
      ...{ requestId: 1, mode: "p90", trip: "morning", maxCutoffMins: 60 },
      ...{ pinA: kingsCross, pinB: null, accessMode, maxAccessMins },
    }).cells;
  const walks = minutes("walk", 30);
  const savings = new Set<number>();
  for (const limit of [5, 20]) {
    const both = minutes("drive", limit);
    for (const [i, walk] of walks.entries()) {
      const shown = both[i]!;
      // The rule is about walks to a station, not all the way to work.
      if (walk.scheduledMins !== null && !walk.bestStationId) continue;
      const saved = (walk.scheduledMins ?? Infinity) - (shown.scheduledMins ?? Infinity);
      if (shown.accessMode === "drive") {
        expect(saved).toBeGreaterThanOrEqual(10);
        savings.add(saved);
        continue;
      }
      // Walk on a bad day too if the timetable says to.
      const { scheduledMins, p50Mins, p90Mins } = walk;
      expect(shown).toMatchObject({ scheduledMins, p50Mins, p90Mins });
    }
    expect(both.some(({ accessMode }) => accessMode === "drive")).toBe(limit === 20);
  }
  expect(savings).toContain(10);
});
