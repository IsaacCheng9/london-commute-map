// @vitest-environment jsdom
import {
  cellToBoundary,
  cellToLatLng,
  getResolution as h3GetResolution,
  greatCircleDistance as h3GreatCircleDistance,
  gridDisk,
  isValidCell as h3IsValidCell,
  latLngToCell,
} from "h3-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSavedFlats } from "../src/app/savedFlats";
import { createStartUp } from "../src/app/startUp";
import {
  findRegisteredHexAt,
  getHexBoundary,
  getHexCenter,
  getResolution,
  greatCircleDistance,
  hasHexGeometry,
  isValidCell,
  isValidRes9Cell,
  isValidRes9H3,
  registerHexCenters,
  registerHexGeometry,
  resetHexRegistryForTests,
  setH3TestFallbackForTests,
  tryGetHexCenter,
  writeHexRing,
  writeHexRings,
} from "../src/shared/h3";
import {
  CURRENT_HOME_STORAGE_KEY,
  getHomeHex,
  readCurrentHome,
  saveCurrentHome,
} from "../src/state/currentHome";
import {
  FLATS_STORAGE_KEY,
  FlatStore,
  OLD_RENTS_STORAGE_KEY,
} from "../src/state/flats";
import { buildHexGeometryBatch } from "../src/worker/hexGeometry";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  getOfficeHub,
  hubToPinInput,
  type WorkerRequest,
  type WorkerResponse,
} from "../src/worker/types";
import {
  RouterWorkerClient,
  SupersededRequestError,
  type WorkerPortLike,
} from "../src/worker/workerClient";
import {
  cleanupRouterWorkerHarness,
  first as wasmFirst,
  kingsCrossPin,
  makeMockBundle,
  second as wasmSecond,
  setupWasm,
} from "./routerWorkerHarness";
import { restoreH3TestFallbackForTests } from "./setup";

function makeBigIntHex(
  mode: number,
  res: number,
  baseCell: number,
  digits: readonly number[],
): string {
  let value =
    (BigInt(mode) << 59n) | (BigInt(res) << 52n) | (BigInt(baseCell) << 45n);
  for (let d = 1; d <= 15; d++) {
    const digit = digits[d - 1] ?? 7;
    value |= BigInt(digit) << BigInt(45 - 3 * d);
  }
  return value.toString(16);
}

describe("pure-TS H3 bitfield validation parity with h3-js", () => {
  it("matches h3-js isValidCell and getResolution across valid resolutions 0..15", () => {
    const coords: readonly [number, number][] = [
      [51.5074, -0.1278],
      [0, 0],
      [-33.8688, 151.2093],
      [40.7128, -74.006],
      [89.9, 179.9],
    ];
    for (const [lat, lng] of coords) {
      for (let res = 0; res <= 15; res++) {
        const cell = latLngToCell(lat, lng, res);
        expect(isValidCell(cell), cell).toBe(h3IsValidCell(cell));
        expect(isValidCell(cell.toUpperCase()), cell).toBe(
          h3IsValidCell(cell.toUpperCase()),
        );
        expect(getResolution(cell), cell).toBe(h3GetResolution(cell));
        expect(isValidRes9Cell(cell), cell).toBe(res === 9);
      }
    }
  });

  it("matches h3-js for pentagon, mode, reserved, base cell, and malformed inputs", () => {
    const pentagonValid0 = makeBigIntHex(1, 9, 4, [0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const pentagonInvalid1 = makeBigIntHex(1, 9, 4, [1, 0, 0, 0, 0, 0, 0, 0, 0]);
    const pentagonInvalid01 = makeBigIntHex(
      1,
      9,
      4,
      [0, 1, 0, 0, 0, 0, 0, 0, 0],
    );
    const pentagonValid21 = makeBigIntHex(1, 9, 4, [2, 1, 0, 0, 0, 0, 0, 0, 0]);
    const hexDigit1Valid = makeBigIntHex(1, 9, 5, [1, 0, 0, 0, 0, 0, 0, 0, 0]);
    const wrongMode = makeBigIntHex(2, 9, 5, [0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const badBaseCell = makeBigIntHex(1, 9, 122, [0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const activeDigit7 = makeBigIntHex(1, 9, 5, [7, 0, 0, 0, 0, 0, 0, 0, 0]);
    const unusedDigitNot7 = makeBigIntHex(
      1,
      9,
      5,
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 6],
    );
    const reservedBit63 = (
      (1n << 63n) |
      BigInt(`0x${hexDigit1Valid}`)
    ).toString(16);
    const reservedBit56 = (
      (1n << 56n) |
      BigInt(`0x${hexDigit1Valid}`)
    ).toString(16);
    const paddedValid = `0${hexDigit1Valid}`;

    const cases = [
      pentagonValid0,
      pentagonInvalid1,
      pentagonInvalid01,
      pentagonValid21,
      hexDigit1Valid,
      wrongMode,
      badBaseCell,
      activeDigit7,
      unusedDigitNot7,
      reservedBit63,
      reservedBit56,
      paddedValid,
      "0089194ad14d3ffff",
      "0000089194ad14d3ffff",
      "0x89194ad14d3ffff",
      "",
      "0",
      "not-a-cell",
      "fffffffffffffff",
      "189194ad14d3fffff",
    ];
    for (const candidate of cases) {
      expect(isValidCell(candidate), candidate).toBe(h3IsValidCell(candidate));
      expect(getResolution(candidate), candidate).toBe(
        h3GetResolution(candidate),
      );
    }
    // Check isValidRes9H3 parity against isValidRes9Cell on 64-bit hex strings.
    for (const candidate of [
      pentagonValid0,
      pentagonInvalid1,
      pentagonInvalid01,
      pentagonValid21,
      hexDigit1Valid,
      wrongMode,
      badBaseCell,
      activeDigit7,
      unusedDigitNot7,
      reservedBit63,
      reservedBit56,
    ]) {
      const value = BigInt(`0x${candidate}`);
      const lo = Number(value & 0xffffffffn) >>> 0;
      const hi = Number((value >> 32n) & 0xffffffffn) >>> 0;
      expect(isValidRes9H3(lo, hi), candidate).toBe(isValidRes9Cell(candidate));
    }
  });
});

describe("greatCircleDistance parity with h3-js", () => {
  it("matches h3-js in km, m, and rads across local and global pairs", () => {
    const pairs: readonly [readonly [number, number], readonly [number, number]][] =
      [
        [
          [51.5074, -0.1278],
          [51.5074, -0.1278],
        ],
        [
          cellToLatLng("89194ad14d3ffff"),
          cellToLatLng("89194e699c3ffff"),
        ],
        [
          [51.462, -0.078],
          [51.3755, -0.0925],
        ],
        [
          [51.5074, -0.1278],
          [-33.8688, 151.2093],
        ],
        [
          [35.6762, 139.6503],
          [40.7128, -74.006],
        ],
      ];
    for (const [a, b] of pairs) {
      for (const unit of ["km", "m", "rads"] as const) {
        const expected = h3GreatCircleDistance([a[0], a[1]], [b[0], b[1]], unit);
        const got = greatCircleDistance(a, b, unit);
        expect(Math.abs(got - expected)).toBeLessThanOrEqual(
          Math.max(1e-12, Math.abs(expected) * 1e-12),
        );
      }
    }
  });
});

describe("hex geometry registry and spatial lookup", () => {
  beforeEach(() => {
    setH3TestFallbackForTests(null);
    resetHexRegistryForTests();
  });
  afterEach(() => {
    resetHexRegistryForTests();
    restoreH3TestFallbackForTests();
  });

  it("stores worker-computed centres and boundaries with exact cellToBoundary parity", () => {
    const centerHex = latLngToCell(51.515, -0.118, 9);
    const cells = gridDisk(centerHex, 3);
    const batch = buildHexGeometryBatch(cells);
    registerHexGeometry(batch);

    for (const id of cells) {
      expect(hasHexGeometry(id)).toBe(true);
      expect(getHexCenter(id)).toEqual(cellToLatLng(id));
      expect(getHexBoundary(id)).toEqual(cellToBoundary(id, true));

      const ring = new Float64Array(14);
      writeHexRing(id, ring, 0);
      expect([...ring]).toEqual(cellToBoundary(id, true).flat());
    }

    // Re-registering already-known hexes is a no-op.
    registerHexGeometry(batch);
    expect(tryGetHexCenter("89194ad14d3ffff")).toBeUndefined();
  });

  it("finds containing registered hexes identically to latLngToCell", () => {
    const centerHex = latLngToCell(51.515, -0.118, 9);
    const cells = gridDisk(centerHex, 5);
    const cellSet = new Set(cells);
    registerHexGeometry(buildHexGeometryBatch(cells));

    // Check every registered cell centre.
    for (const id of cells) {
      const [lat, lng] = cellToLatLng(id);
      expect(findRegisteredHexAt(lat, lng)).toBe(id);
    }

    // Check deterministic pseudo-random sample across the disk and outside it.
    let seed = 0x12345678;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let i = 0; i < 500; i++) {
      const lat = 51.495 + rand() * 0.04;
      const lng = -0.145 + rand() * 0.055;
      const exact = latLngToCell(lat, lng, 9);
      const found = findRegisteredHexAt(lat, lng);
      expect(found).toBe(cellSet.has(exact) ? exact : null);
    }
  });

  it("supports centre-only registration from cellsToLatLng", () => {
    const hex = latLngToCell(51.7639, -0.2153, 9);
    const [lat, lng] = cellToLatLng(hex);
    registerHexCenters([hex], new Float64Array([lat, lng]));
    expect(getHexCenter(hex)).toEqual([lat, lng]);
    expect(getHexBoundary(hex)).toBeUndefined();
  });

  it("handles sorted batches, omitIndexes fallback, dedup, and same-endpoint collisions", () => {
    const centerHex = latLngToCell(51.515, -0.118, 9);
    const sortedAll = [...gridDisk(centerHex, 3)].sort();
    const railIds = sortedAll.filter((_, idx) => idx % 2 === 0);
    const busDeltaIds = sortedAll.filter((_, idx) => idx % 2 === 1);

    // Register rail batch with omitIndexes + fallbackH3Indexes.
    const railBatch = buildHexGeometryBatch(railIds, {
      omitIndexes: true,
      sorted: true,
    });
    expect(railBatch.h3Indexes).toBeUndefined();
    registerHexGeometry(railBatch, railIds);

    for (const id of railIds) {
      expect(hasHexGeometry(id)).toBe(true);
      expect(getHexCenter(id)).toEqual(cellToLatLng(id));
      expect(getHexBoundary(id)).toEqual(cellToBoundary(id, true));
    }
    expect(hasHexGeometry(busDeltaIds[0]!)).toBe(false);

    // Re-registering same reference and cloned copy is a safe no-op.
    registerHexGeometry(railBatch, railIds);
    registerHexGeometry(buildHexGeometryBatch(railIds, { sorted: true }));

    // Register disjoint sorted bus delta batch alongside rail batch.
    registerHexGeometry(buildHexGeometryBatch(busDeltaIds, { sorted: true }));
    for (const id of sortedAll) {
      expect(hasHexGeometry(id)).toBe(true);
      expect(getHexCenter(id)).toEqual(cellToLatLng(id));
    }

    // Regression: two distinct sorted batches sharing length and endpoints must both register.
    resetHexRegistryForTests();
    const [id0, id1, id2, id3] = sortedAll;
    const batchOne = [id0!, id1!, id3!];
    const batchTwo = [id0!, id2!, id3!];
    registerHexGeometry(buildHexGeometryBatch(batchOne, { sorted: true }));
    registerHexGeometry(buildHexGeometryBatch(batchTwo, { sorted: true }));

    expect(hasHexGeometry(id1!)).toBe(true);
    expect(hasHexGeometry(id2!)).toBe(true);
    expect(getHexCenter(id2!)).toEqual(cellToLatLng(id2!));
    expect(getHexBoundary(id2!)).toEqual(cellToBoundary(id2!, true));
  });

  it("checks binarySearchH3 boundary hits and misses across sorted batches", () => {
    const centerHex = latLngToCell(51.515, -0.118, 9);
    const pool = [...gridDisk(centerHex, 3)].sort();
    // Pick 9 interior cells leaving cells before first, in middle gaps, and after last.
    const registered = [
      pool[2]!,
      pool[4]!,
      pool[6]!,
      pool[8]!,
      pool[10]!,
      pool[12]!,
      pool[14]!,
      pool[16]!,
      pool[18]!,
    ];
    registerHexGeometry(buildHexGeometryBatch(registered, { sorted: true }));

    // Boundary hits: first, middle, last, and all registered cells.
    const first = registered[0]!;
    const middle = registered[Math.floor(registered.length / 2)]!;
    const last = registered[registered.length - 1]!;
    for (const hit of [first, middle, last, ...registered]) {
      expect(hasHexGeometry(hit), hit).toBe(true);
      expect(getHexCenter(hit), hit).toEqual(cellToLatLng(hit));
    }

    // Boundary misses: before first, middle gap, after last.
    const misses = [pool[0]!, pool[5]!, pool[11]!, pool[pool.length - 1]!];
    for (const miss of misses) {
      expect(hasHexGeometry(miss), miss).toBe(false);
      expect(tryGetHexCenter(miss), miss).toBeUndefined();
      expect(getHexBoundary(miss), miss).toBeUndefined();
      expect(() => getHexCenter(miss)).toThrow(/Missing hex centre/);
      expect(() => writeHexRing(miss, new Float64Array(14), 0)).toThrow(
        /Missing hex boundary/,
      );
    }
  });

  it("copies rings via writeHexRings sorted fast cursor and mid-array divergence fallback", () => {
    const centerHex = latLngToCell(51.515, -0.118, 9);
    const pool = [...gridDisk(centerHex, 2)].sort();
    const batchA = [pool[0]!, pool[2]!, pool[4]!, pool[6]!, pool[8]!];
    const batchB = [pool[1]!, pool[3]!, pool[5]!, pool[7]!, pool[9]!];

    registerHexGeometry(buildHexGeometryBatch(batchA, { sorted: true }));
    registerHexGeometry(buildHexGeometryBatch(batchB, { sorted: true }));

    // Full fast-cursor match against latest sorted batch (batchB).
    const fastOut = new Float64Array(batchB.length * 14);
    writeHexRings(batchB, fastOut);
    for (let i = 0; i < batchB.length; i++) {
      expect([...fastOut.subarray(i * 14, (i + 1) * 14)]).toEqual(
        cellToBoundary(batchB[i]!, true).flat(),
      );
    }

    // Mid-array divergence: same length as latest batch, matching indices 0..1 then diverging.
    const diverged = [batchB[0]!, batchB[1]!, batchA[2]!, batchB[3]!, batchA[4]!];
    const divergedOut = new Float64Array(diverged.length * 14);
    writeHexRings(diverged, divergedOut);
    for (let i = 0; i < diverged.length; i++) {
      expect([...divergedOut.subarray(i * 14, (i + 1) * 14)]).toEqual(
        cellToBoundary(diverged[i]!, true).flat(),
      );
    }

    // Different-length fallback across both batches.
    const mixedShort = [batchA[0]!, batchB[2]!, batchA[4]!];
    const shortOut = new Float64Array(mixedShort.length * 14);
    writeHexRings(mixedShort, shortOut);
    for (let i = 0; i < mixedShort.length; i++) {
      expect([...shortOut.subarray(i * 14, (i + 1) * 14)]).toEqual(
        cellToBoundary(mixedShort[i]!, true).flat(),
      );
    }

    // Mid-array divergence onto an unregistered cell throws cleanly.
    const missingId = pool[10]!;
    expect(() =>
      writeHexRings(
        [batchB[0]!, batchB[1]!, missingId, batchB[3]!, batchB[4]!],
        new Float64Array(5 * 14),
      ),
    ).toThrow(/Missing hex boundary/);
  });
});

describe("worker hex geometry transfer and H3 RPCs", () => {
  beforeEach(() => {
    setH3TestFallbackForTests(null);
    resetHexRegistryForTests();
    localStorage.clear();
  });
  afterEach(() => {
    localStorage.clear();
    resetHexRegistryForTests();
    cleanupRouterWorkerHarness();
    restoreH3TestFallbackForTests();
  });

  function createInProcessClient(): {
    client: RouterWorkerClient;
    replies: WorkerResponse[];
  } {
    const listeners = new Set<(event: MessageEvent<WorkerResponse>) => void>();
    const replies: WorkerResponse[] = [];
    const handle = createRouterWorkerHandler({
      postMessage: (message) => {
        replies.push(message);
        queueMicrotask(() => {
          const event = new MessageEvent("message", { data: message });
          for (const listener of listeners) listener(event);
        });
      },
    });
    const port: WorkerPortLike = {
      postMessage: (message: WorkerRequest) => {
        void handle(message);
      },
      addEventListener: (type, listener) => {
        if (type === "message") {
          listeners.add(listener as (event: MessageEvent<WorkerResponse>) => void);
        }
      },
      terminate: () => listeners.clear(),
    };
    return { client: new RouterWorkerClient(port), replies };
  }

  it("transfers hex geometry once per unseen hex and registers even on superseded replies", async () => {
    const { client, replies } = createInProcessClient();
    await client.init({});
    const pinA = hubToPinInput(getOfficeHub("kings_cross"));
    const pinB = hubToPinInput(getOfficeHub("canary_wharf"));

    const superseded = client.computeIsochrone({
      mode: "p90",
      trip: "morning",
      pinA,
      pinB: null,
      maxCutoffMins: 60,
    });
    const latest = client.computeIsochrone({
      mode: "p90",
      trip: "morning",
      pinA,
      pinB,
      maxCutoffMins: 60,
    });

    await expect(superseded).rejects.toBeInstanceOf(SupersededRequestError);
    const result = await latest;
    const isoReplies = replies.filter((r) => r.type === "ISOCHRONE_RESULT");
    expect(isoReplies).toHaveLength(2);
    // First reply carried all hex geometry (omitting duplicate h3Indexes); second carried none.
    expect(isoReplies[0]!.payload.hexGeometry?.centers.length).toBeGreaterThan(0);
    expect(isoReplies[0]!.payload.hexGeometry?.h3Indexes).toBeUndefined();
    expect(isoReplies[1]!.payload.hexGeometry).toBeUndefined();
    // Registry was still populated from the superseded first reply.
    const sample = result.cells[0]!.h3Index;
    expect(hasHexGeometry(sample)).toBe(true);
    expect(getHexCenter(sample)).toEqual(cellToLatLng(sample));
    expect(getHexBoundary(sample)).toEqual(cellToBoundary(sample, true));
    client.dispose();
  });

  it("resolves cellsToLatLng via worker RPC and rejects cleanly on invalid inputs", async () => {
    const { client, replies } = createInProcessClient();
    const first = latLngToCell(51.5074, -0.1278, 9);
    const second = latLngToCell(51.7639, -0.2153, 9);
    const centers = await client.cellsToLatLng([first, second]);
    expect(centers.length).toBe(4);
    expect([centers[0], centers[1]]).toEqual(cellToLatLng(first));
    expect([centers[2], centers[3]]).toEqual(cellToLatLng(second));
    expect(getHexCenter(first)).toEqual(cellToLatLng(first));
    expect(getHexCenter(second)).toEqual(cellToLatLng(second));

    // Invalid H3 cells must reject cleanly via the worker ERROR path.
    await expect(client.cellsToLatLng(["not-a-cell"])).rejects.toThrow(
      /Invalid H3 cell/,
    );
    await expect(client.cellsToLatLng(["fffffffffffffff"])).rejects.toThrow(
      /Invalid H3 cell|not valid/i,
    );
    expect(tryGetHexCenter("not-a-cell")).toBeUndefined();
    expect(replies.filter((r) => r.type === "ERROR")).toHaveLength(2);
    client.dispose();
  });

  it("wires migratePendingOldRents through createSavedFlats and createStartUp on success and failure", async () => {
    const createStartUpDeps = (
      migratePendingOldRents: () => Promise<void>,
    ) => ({
      bannerHost: {} as HTMLElement,
      setState: vi.fn(),
      workerClient: {
        init: vi.fn(async () => ({ engineSource: "demo" as const })),
        onBusesReady: vi.fn(() => () => {}),
        onExtrasReady: vi.fn(),
      },
      mapController: {
        setOverlayMode: vi.fn(),
        setTransitLinesVisible: vi.fn(),
        setTransitNetwork: vi.fn(),
      },
      areaFacts: { useExtras: vi.fn() },
      statusPills: {
        startLiveStatus: vi.fn(),
        stopLiveStatus: vi.fn(),
      },
      leaveOpeningScreen: vi.fn(),
      hideSelected: vi.fn(),
      clearUnmatchedSelectedHex: vi.fn(),
      pruneUnmatchedComparedHexes: vi.fn(),
      refreshHome: vi.fn(async () => {}),
      migratePendingOldRents,
      refreshControlPanel: vi.fn(),
      refreshVisualLayers: vi.fn(),
      refreshTotals: vi.fn(async () => {}),
      recomputeIsochrone: vi.fn(async () => {}),
    });

    const hex = latLngToCell(51.7639, -0.2153, 9);
    const [lat, lng] = cellToLatLng(hex);

    // 1. Success path: worker resolves hex, showFlats runs, old key is removed.
    localStorage.setItem(OLD_RENTS_STORAGE_KEY, JSON.stringify({ [hex]: 1950 }));
    const { client } = createInProcessClient();
    const showFlatsInDetails = vi.fn();
    const refreshControlPanel = vi.fn();
    const refreshComparedExplanations = vi.fn(async () => {});
    const savedFlats = createSavedFlats({
      setState: vi.fn(),
      workerClient: client,
      searchForPlace: vi.fn(),
      getSearchedPlace: () => null,
      countCompared: () => 0,
      setComparisonOpen: vi.fn(),
      refreshComparedExplanations,
      showFlatsInDetails,
      focusShownPanel: vi.fn(),
      refreshControlPanel,
    });
    expect(savedFlats.store.flats).toEqual([]);
    expect(savedFlats.store.pendingOldRentHexes).toEqual([hex]);

    const startUp = createStartUp(
      createStartUpDeps(savedFlats.migratePendingOldRents),
    );
    await startUp.start();

    expect(savedFlats.store.flats).toHaveLength(1);
    expect(savedFlats.store.flats[0]!.rentGbp).toBe(1950);
    expect(savedFlats.store.flats[0]!.lat).toBeCloseTo(lat, 6);
    expect(savedFlats.store.flats[0]!.lng).toBeCloseTo(lng, 6);
    expect(savedFlats.store.flats[0]!.h3Index).toBe(hex);
    expect(localStorage.getItem(OLD_RENTS_STORAGE_KEY)).toBeNull();
    expect(showFlatsInDetails).toHaveBeenCalledTimes(1);
    expect(refreshControlPanel).toHaveBeenCalledTimes(1);
    expect(refreshComparedExplanations).toHaveBeenCalledTimes(1);
    client.dispose();

    // 2. Rejection path: start() finishes cleanly and lcm.listingRents.v1 is preserved.
    resetHexRegistryForTests();
    localStorage.clear();
    const rawOldRents = JSON.stringify({ [hex]: 1950 });
    localStorage.setItem(OLD_RENTS_STORAGE_KEY, rawOldRents);
    const failingShowFlatsInDetails = vi.fn();
    const failingRefreshControlPanel = vi.fn();
    const failingRefreshCompared = vi.fn(async () => {});
    const failingSavedFlats = createSavedFlats({
      setState: vi.fn(),
      workerClient: {
        cellsToLatLng: vi.fn(async () => {
          throw new Error("Worker unavailable");
        }),
      },
      searchForPlace: vi.fn(),
      getSearchedPlace: () => null,
      countCompared: () => 0,
      setComparisonOpen: vi.fn(),
      refreshComparedExplanations: failingRefreshCompared,
      showFlatsInDetails: failingShowFlatsInDetails,
      focusShownPanel: vi.fn(),
      refreshControlPanel: failingRefreshControlPanel,
    });

    const failingStartUp = createStartUp(
      createStartUpDeps(failingSavedFlats.migratePendingOldRents),
    );
    await failingStartUp.start();

    expect(failingSavedFlats.store.flats).toEqual([]);
    expect(failingSavedFlats.store.pendingOldRentHexes).toEqual([hex]);
    expect(localStorage.getItem(OLD_RENTS_STORAGE_KEY)).toBe(rawOldRents);
    expect(failingShowFlatsInDetails).not.toHaveBeenCalled();
    expect(failingRefreshControlPanel).not.toHaveBeenCalled();
    expect(failingRefreshCompared).not.toHaveBeenCalled();
  });

  it("does not mark unsorted walk tables or non-walk queries as walk sorted batches", async () => {
    // 1. Unsorted walk table: [wasmSecond, wasmFirst] (descending).
    const baseBundle = makeMockBundle();
    const unsortedSetup = await setupWasm({
      walks: {
        ...baseBundle.walks,
        hexH3Indices: [wasmSecond, wasmFirst],
      },
    });
    await unsortedSetup.handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
        accessMode: "walk",
      },
    });
    const unsortedIso = unsortedSetup.messages.find(
      (msg) => msg.type === "ISOCHRONE_RESULT",
    );
    expect(unsortedIso?.type).toBe("ISOCHRONE_RESULT");
    if (unsortedIso?.type === "ISOCHRONE_RESULT") {
      expect(unsortedIso.payload.hexGeometry?.sorted).toBeUndefined();
      registerHexGeometry(
        unsortedIso.payload.hexGeometry!,
        unsortedIso.payload.cells.map((cell) => cell.h3Index),
      );
      expect(hasHexGeometry(wasmFirst)).toBe(true);
      expect(hasHexGeometry(wasmSecond)).toBe(true);
    }

    // 2. Non-walk access mode sharing length and endpoints with walk table must not skip middle hex.
    resetHexRegistryForTests();
    const pool = [...gridDisk(latLngToCell(51.515, -0.118, 9), 2)].sort();
    const [h0, h1, h2, h3] = [pool[0]!, pool[1]!, pool[2]!, pool[3]!];
    const walkBundle = makeMockBundle();
    const cycleBundle = {
      ...walkBundle,
      walks: {
        ...walkBundle.walks,
        header: { ...walkBundle.walks.header, numHexes: 3, numEdges: 3 },
        hexH3Indices: [h0, h1, h3],
        stationEdgeOffsets: new Uint32Array([0, 2, 3]),
        edgeHexIds: new Uint16Array([0, 1, 2]),
        edgeWalkMins: new Uint8Array([5, 6, 7]),
      },
      cycles: {
        ...walkBundle.walks,
        header: { ...walkBundle.walks.header, numHexes: 3, numEdges: 3 },
        hexH3Indices: [h0, h2, h3],
        stationEdgeOffsets: new Uint32Array([0, 2, 3]),
        edgeHexIds: new Uint16Array([0, 1, 2]),
        edgeWalkMins: new Uint8Array([5, 6, 7]),
      },
      cyclesBytes: new Uint8Array(24),
    };
    const cycleMessages: WorkerResponse[] = [];
    let cyclesLoaded = false;
    const cycleRouter = {
      num_stops: () => 2,
      num_hexes: () => 3,
      stop_name: (id: number) => ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(() => {
        cyclesLoaded = true;
      }),
      has_cycles: () => cyclesLoaded,
      hex_h3_indices_for_access: vi.fn((code: number) =>
        code === 0
          ? BigUint64Array.from([
              BigInt(`0x${h0}`),
              BigInt(`0x${h1}`),
              BigInt(`0x${h3}`),
            ])
          : BigUint64Array.from([
              BigInt(`0x${h0}`),
              BigInt(`0x${h2}`),
              BigInt(`0x${h3}`),
            ]),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 3,
        scheduled_mins: [20, 25, 30],
        p50_mins: [22, 27, 32],
        p90_mins: [25, 30, 35],
      })),
      explain_hex_with_access: vi.fn(),
    };
    const cycleHandler = createRouterWorkerHandler({
      postMessage: (msg) => cycleMessages.push(msg),
      loadSnapshots: async () => cycleBundle,
      importWasm: async () => ({
        default: vi.fn(async () => undefined),
        WasmRouter: { from_snapshots: vi.fn(() => cycleRouter) },
      }),
    });
    await cycleHandler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });

    // First query: walk sends [h0, h1, h3].
    await cycleHandler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
        accessMode: "walk",
      },
    });
    // Second query: cycle returns [h0, h2, h3] (same length + endpoints as walk!).
    await cycleHandler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 3,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
        accessMode: "cycle",
      },
    });

    const isos = cycleMessages.filter(
      (msg) => msg.type === "ISOCHRONE_RESULT",
    );
    expect(isos).toHaveLength(2);
    const cycleGeom = isos[1]!.payload.hexGeometry;
    expect(cycleGeom).toBeDefined();
    expect(cycleGeom!.h3Indexes).toEqual([h2]);
  });

  it("supports legacy localStorage CurrentHome, Flat, and old rents without h3-js on main thread", async () => {
    const hexA = latLngToCell(51.464, -0.17, 9);
    const hexB = latLngToCell(51.5427, -0.0013, 9);
    const [latA, lngA] = cellToLatLng(hexA);
    const [latB, lngB] = cellToLatLng(hexB);

    // 1. Legacy CurrentHome without h3Index resolves once hex geometry registers.
    localStorage.setItem(
      CURRENT_HOME_STORAGE_KEY,
      JSON.stringify({ lat: latA, lng: lngA, label: "Legacy home", housingGbp: 1200 }),
    );
    const legacyHome = readCurrentHome()!;
    expect(legacyHome.h3Index).toBeUndefined();
    expect(getHomeHex(legacyHome)).toBe("");
    registerHexGeometry(buildHexGeometryBatch([hexA]));
    expect(getHomeHex(legacyHome)).toBe(hexA);

    // 2. Persisted CurrentHome with h3Index resolves before hex geometry loads.
    resetHexRegistryForTests();
    saveCurrentHome({
      lat: latB,
      lng: lngB,
      label: "Cached home",
      housingGbp: null,
      h3Index: hexB,
    });
    const cachedHome = readCurrentHome()!;
    expect(cachedHome.h3Index).toBe(hexB);
    expect(getHomeHex(cachedHome)).toBe(hexB);

    // 3. Legacy Flat without h3Index resolves from registered hex boundaries.
    localStorage.setItem(
      FLATS_STORAGE_KEY,
      JSON.stringify({
        flats: [
          {
            id: "legacy-flat",
            name: "Old saved flat",
            lat: latA,
            lng: lngA,
            rentGbp: 1650,
            bedrooms: 1,
            link: null,
            size: null,
            sizeUnit: "sqm",
            councilTaxBand: null,
            notes: "",
            compared: true,
            savedAt: 1,
          },
        ],
      }),
    );
    const flatStoreWithLegacy = new FlatStore();
    expect(flatStoreWithLegacy.flats[0]!.h3Index).toBeUndefined();
    registerHexGeometry(buildHexGeometryBatch([hexA]));
    expect(getHomeHex(flatStoreWithLegacy.flats[0]!)).toBe(hexA);

    // 4. Legacy lcm.listingRents.v1 defers when registry is empty, then
    // migrates via workerClient.cellsToLatLng without main-thread h3-js.
    resetHexRegistryForTests();
    localStorage.clear();
    localStorage.setItem(OLD_RENTS_STORAGE_KEY, JSON.stringify({ [hexB]: 1850 }));
    const migratingStore = new FlatStore();
    expect(migratingStore.flats).toEqual([]);
    expect(migratingStore.pendingOldRentHexes).toEqual([hexB]);
    expect(localStorage.getItem(OLD_RENTS_STORAGE_KEY)).not.toBeNull();

    const { client } = createInProcessClient();
    await client.cellsToLatLng(migratingStore.pendingOldRentHexes);
    expect(migratingStore.finishOldRentsMigration()).toBe(true);
    expect(migratingStore.flats).toHaveLength(1);
    expect(migratingStore.flats[0]!.rentGbp).toBe(1850);
    expect(migratingStore.flats[0]!.lat).toBeCloseTo(latB, 6);
    expect(migratingStore.flats[0]!.lng).toBeCloseTo(lngB, 6);
    expect(migratingStore.flats[0]!.h3Index).toBe(hexB);
    expect(localStorage.getItem(OLD_RENTS_STORAGE_KEY)).toBeNull();
    client.dispose();
  });
});

describe("main-thread h3-js bundle guard", () => {
  it("forbids any non-worker file under web/src from importing h3-js", async () => {
    const nodeFsModule = "node:fs";
    const nodePathModule = "node:path";
    const nodeUrlModule = "node:url";
    const { readdirSync, readFileSync } = (await import(nodeFsModule)) as {
      readdirSync(
        path: string,
        opts: { withFileTypes: true },
      ): { name: string; isDirectory(): boolean; isFile(): boolean }[];
      readFileSync(path: string, encoding: "utf8"): string;
    };
    const { dirname, join, relative, resolve } = (await import(
      nodePathModule,
    )) as {
      dirname(path: string): string;
      join(...parts: string[]): string;
      relative(from: string, to: string): string;
      resolve(...parts: string[]): string;
    };
    const { fileURLToPath } = (await import(nodeUrlModule)) as {
      fileURLToPath(url: string): string;
    };

    const walkSourceFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          out.push(...walkSourceFiles(full));
        } else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name)) {
          out.push(full);
        }
      }
      return out;
    };

    const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
    const workerRoot = join(srcRoot, "worker");
    const importRe =
      /(?:from\s+["']h3-js["']|import\s*\(\s*["']h3-js["']\s*\)|require\s*\(\s*["']h3-js["']\s*\))/;
    const offenders: string[] = [];
    for (const file of walkSourceFiles(srcRoot)) {
      if (
        file.startsWith(`${workerRoot}/`) ||
        file.startsWith(`${workerRoot}\\`)
      ) {
        continue;
      }
      const source = readFileSync(file, "utf8");
      if (importRe.test(source)) {
        offenders.push(relative(srcRoot, file));
      }
    }
    expect(offenders).toEqual([]);
  });
});
