import { latLngToCell } from "h3-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  parseCrimeBinary,
  type NeighbourhoodSnapshot,
  type RemoteBusSnapshotBundle,
  type RemoteSnapshotBundle,
} from "../src/worker/snapshotClient";
import {
  DEFAULT_COMMUTE_TIMES,
  SCHOOL_KEYS,
  getMonthlyCouncilTaxGbp,
  getOfficeHub,
  hubToPinInput,
  type PinInput,
  type WorkerResponse,
} from "../src/worker/types";
import { WasmEngine } from "../src/worker/wasmEngine";
import { GATWICK_PIN } from "../src/worker/gatwick";
import { HEATHROW_PIN, SHOREDITCH_PIN } from "../src/worker/quickTripPresets";
import { NO_TIMES, tripTo } from "./quickTripTimes";
import {
  cleanupRouterWorkerHarness,
  first,
  kingsCrossPin,
  makeMockBundle,
  risk,
  second,
} from "./routerWorkerHarness";

describe("routerWorker rents, crime, neighbourhood metadata, and quick trips", () => {
  afterEach(cleanupRouterWorkerHarness);

  it("populates all four rent bands from LCMR v2 snapshots and leaves bedroom bands 0 for LCMR v1", async () => {
    const runWithRents = async (rents: RemoteSnapshotBundle["rents"]) => {
      const bundle: RemoteSnapshotBundle = {
        ...makeMockBundle(),
        rents,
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
          p90_mins: [38, 25],
        })),
        explain_hex_with_access: vi.fn((id: number) => ({
          hex_index: BigInt(id),
          h3_index: BigInt("0x" + second),
          best_station_name: "Victoria",
          walk_mins: 5,
          scheduled_mins: 15,
          p50_mins: 18,
          p90_mins: 25,
          dominant_risk: risk("Risk"),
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
        config: { snapshotBaseUrl: "https://r2.example.test/v2/" },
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
      await handler({
        type: "EXPLAIN_HEX",
        requestId: 3,
        h3Index: second,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
      });
      return messages;
    };

    const v2Messages = await runWithRents({
      header: { magic: "LCMR", version: 2, flags: 0, numHexes: 1 },
      hexH3Indices: [second],
      medianRentGbp: new Uint16Array([2200]),
      medianRent1BedGbp: new Uint16Array([1720]),
      medianRent2BedGbp: new Uint16Array([2310]),
      medianRent3BedGbp: new Uint16Array([2970]),
      medianPriceKGbp: new Uint16Array([540]),
      priceSalesCount: new Uint16Array([0]),
      lastSoldDays: new Uint16Array([0]),
    });

    expect(v2Messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          {
            h3Index: first,
            medianRentGbp: 0,
            medianRent1BedGbp: 0,
            medianRent2BedGbp: 0,
            medianRent3BedGbp: 0,
            medianPriceKGbp: 0,
          },
          {
            h3Index: second,
            medianRentGbp: 2200,
            medianRent1BedGbp: 1720,
            medianRent2BedGbp: 2310,
            medianRent3BedGbp: 2970,
            medianPriceKGbp: 540,
          },
        ],
      },
    });
    expect(v2Messages[2]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        h3Index: second,
        medianRentGbp: 2200,
        medianRent1BedGbp: 1720,
        medianRent2BedGbp: 2310,
        medianRent3BedGbp: 2970,
        medianPriceKGbp: 540,
      },
    });
    if (v2Messages[2]?.type === "EXPLAIN_RESULT") {
      expect(v2Messages[2].explanation.priceSalesCount).toBeUndefined();
      expect(v2Messages[2].explanation.lastSoldDays).toBeUndefined();
    }

    const v1Messages = await runWithRents({
      header: { magic: "LCMR", version: 1, flags: 0, numHexes: 1 },
      hexH3Indices: [second],
      medianRentGbp: new Uint16Array([2100]),
      medianRent1BedGbp: new Uint16Array([0]),
      medianRent2BedGbp: new Uint16Array([0]),
      medianRent3BedGbp: new Uint16Array([0]),
      medianPriceKGbp: new Uint16Array([512]),
      priceSalesCount: new Uint16Array([0]),
      lastSoldDays: new Uint16Array([0]),
    });

    expect(v1Messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          {
            h3Index: first,
            medianRentGbp: 0,
            medianRent1BedGbp: 0,
            medianRent2BedGbp: 0,
            medianRent3BedGbp: 0,
          },
          {
            h3Index: second,
            medianRentGbp: 2100,
            medianRent1BedGbp: 0,
            medianRent2BedGbp: 0,
            medianRent3BedGbp: 0,
            medianPriceKGbp: 512,
          },
        ],
      },
    });
    expect(v1Messages[2]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        h3Index: second,
        medianRentGbp: 2100,
        medianRent1BedGbp: 0,
        medianRent2BedGbp: 0,
        medianRent3BedGbp: 0,
        medianPriceKGbp: 512,
      },
    });

    const v3Messages = await runWithRents({
      header: { magic: "LCMR", version: 3, flags: 0, numHexes: 1 },
      hexH3Indices: [second],
      medianRentGbp: new Uint16Array([2200]),
      medianRent1BedGbp: new Uint16Array([1720]),
      medianRent2BedGbp: new Uint16Array([2310]),
      medianRent3BedGbp: new Uint16Array([2970]),
      medianPriceKGbp: new Uint16Array([540]),
      priceSalesCount: new Uint16Array([18]),
      lastSoldDays: new Uint16Array([20740]),
    });

    expect(v3Messages[2]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        h3Index: second,
        medianPriceKGbp: 540,
        priceSalesCount: 18,
        lastSoldDays: 20740,
      },
    });
    expect(v3Messages[1]?.type).toBe("ISOCHRONE_RESULT");
    if (v3Messages[1]?.type === "ISOCHRONE_RESULT") {
      for (const cell of v3Messages[1].payload.cells) {
        expect("priceSalesCount" in cell).toBe(false);
        expect("lastSoldDays" in cell).toBe(false);
      }
    }

    // Omit sample metadata when medianPriceKGbp is 0 even if sample columns are non-zero.
    const zeroPriceMessages = await runWithRents({
      header: { magic: "LCMR", version: 3, flags: 0, numHexes: 1 },
      hexH3Indices: [second],
      medianRentGbp: new Uint16Array([2200]),
      medianRent1BedGbp: new Uint16Array([1720]),
      medianRent2BedGbp: new Uint16Array([2310]),
      medianRent3BedGbp: new Uint16Array([2970]),
      medianPriceKGbp: new Uint16Array([0]),
      priceSalesCount: new Uint16Array([18]),
      lastSoldDays: new Uint16Array([20740]),
    });
    expect(zeroPriceMessages[2]?.type).toBe("EXPLAIN_RESULT");
    if (zeroPriceMessages[2]?.type === "EXPLAIN_RESULT") {
      expect(zeroPriceMessages[2].explanation.priceSalesCount).toBeUndefined();
      expect(zeroPriceMessages[2].explanation.lastSoldDays).toBeUndefined();
    }

    // Leave zero sample fields undefined when only count or only date is populated.
    const countOnlyMessages = await runWithRents({
      header: { magic: "LCMR", version: 3, flags: 0, numHexes: 1 },
      hexH3Indices: [second],
      medianRentGbp: new Uint16Array([2200]),
      medianRent1BedGbp: new Uint16Array([1720]),
      medianRent2BedGbp: new Uint16Array([2310]),
      medianRent3BedGbp: new Uint16Array([2970]),
      medianPriceKGbp: new Uint16Array([540]),
      priceSalesCount: new Uint16Array([18]),
      lastSoldDays: new Uint16Array([0]),
    });
    expect(countOnlyMessages[2]?.type).toBe("EXPLAIN_RESULT");
    if (countOnlyMessages[2]?.type === "EXPLAIN_RESULT") {
      expect(countOnlyMessages[2].explanation.priceSalesCount).toBe(18);
      expect(countOnlyMessages[2].explanation.lastSoldDays).toBeUndefined();
    }

    const dateOnlyMessages = await runWithRents({
      header: { magic: "LCMR", version: 3, flags: 0, numHexes: 1 },
      hexH3Indices: [second],
      medianRentGbp: new Uint16Array([2200]),
      medianRent1BedGbp: new Uint16Array([1720]),
      medianRent2BedGbp: new Uint16Array([2310]),
      medianRent3BedGbp: new Uint16Array([2970]),
      medianPriceKGbp: new Uint16Array([540]),
      priceSalesCount: new Uint16Array([0]),
      lastSoldDays: new Uint16Array([20740]),
    });
    expect(dateOnlyMessages[2]?.type).toBe("EXPLAIN_RESULT");
    if (dateOnlyMessages[2]?.type === "EXPLAIN_RESULT") {
      expect(dateOnlyMessages[2].explanation.priceSalesCount).toBeUndefined();
      expect(dateOnlyMessages[2].explanation.lastSoldDays).toBe(20740);
    }
  });

  it("attaches LCMC crime data to both rail and bus WasmEngines and omits zero-rate cells", async () => {
    const baseBundle = makeMockBundle();
    const crimeSnapshot = {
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
      totalRateX10: new Uint16Array([0, 2240]),
      violenceRateX10: new Uint16Array([0, 560]),
      asbOrderRateX10: new Uint16Array([0, 485]),
      burglaryRobberyRateX10: new Uint16Array([0, 240]),
      vehicleRateX10: new Uint16Array([0, 200]),
      percentileRank: new Uint8Array([0, 92]),
      hexFlags: new Uint8Array([0, 1]),
    };
    const bundle: RemoteSnapshotBundle = {
      ...baseBundle,
      crime: crimeSnapshot,
      manifest: {
        schemaVersion: 1,
        snapshotId: "2026-10-01-crime",
        builtAtUtc: "2026-10-01T00:00:00Z",
        modes: ["tube", "bus"],
        coverageNote: "Tube and buses",
        stations: 2,
        hexes: 2,
        delayProfiles: 14,
        hasBuses: true,
        hasCrime: true,
      },
    };
    const busBundle: RemoteBusSnapshotBundle = {
      timetableBytes: new Uint8Array(36),
      walksBytes: baseBundle.walksBytes,
      timetable: baseBundle.timetable,
      walks: baseBundle.walks,
    };

    const makeRouter = () => ({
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
        scheduled_mins: [25, 15],
        p50_mins: [28, 18],
        p90_mins: [32, 24],
      })),
      explain_hex_with_access: vi.fn((id: number) => ({
        hex_index: BigInt(id),
        h3_index: BigInt(`0x${id === 0 ? first : second}`),
        best_station_name: "Canary Wharf",
        walk_mins: 4,
        scheduled_mins: 15,
        p50_mins: 18,
        p90_mins: 24,
        dominant_risk: risk("Low risk"),
        legs: [],
      })),
    });

    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => bundle,
      loadBusSnapshots: async () => busBundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: vi.fn(() => makeRouter()) },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1" },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(messages[0]).toMatchObject({
      type: "INIT_READY",
      engineSource: "wasm",
      hasCrime: true,
      hasBuses: true,
    });
    expect(messages[1]).toEqual({ type: "BUSES_READY", available: true });

    // Check both rail-only (includeBuses: false) and rail+bus (includeBuses: true).
    for (const includeBuses of [false, true]) {
      const baseIndex = messages.length;
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: {
          requestId: includeBuses ? 20 : 10,
          mode: "p90",
          trip: "morning",
          pinA: kingsCrossPin,
          pinB: null,
          maxCutoffMins: 60,
          includeBuses,
        },
      });
      const isoMsg = messages[baseIndex];
      expect(isoMsg?.type).toBe("ISOCHRONE_RESULT");
      if (isoMsg?.type === "ISOCHRONE_RESULT") {
        const cell0 = isoMsg.payload.cells[0]!;
        const cell1 = isoMsg.payload.cells[1]!;
        expect(cell0.crimeRatePer1k).toBeUndefined();
        expect("crimePercentile" in cell0).toBe(false);
        expect("crimeHighFootfall" in cell0).toBe(false);
        expect(cell1.crimeRatePer1k).toBe(148.5);
        expect("crimePercentile" in cell1).toBe(false);
        expect("crimeHighFootfall" in cell1).toBe(false);
      }

      await handler({
        type: "EXPLAIN_HEX",
        requestId: includeBuses ? 21 : 11,
        h3Index: second,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        includeBuses,
      });
      expect(messages[baseIndex + 1]).toMatchObject({
        type: "EXPLAIN_RESULT",
        explanation: {
          crime: {
            residentialRatePer1k: 148.5,
            totalRatePer1k: 224,
            violenceRatePer1k: 56,
            asbOrderRatePer1k: 48.5,
            burglaryRobberyRatePer1k: 24,
            vehicleRatePer1k: 20,
            percentileRank: 92,
            highFootfall: true,
            monthsCovered: 12,
            latestYearMonth: 24321,
          },
        },
      });

      await handler({
        type: "EXPLAIN_HEX",
        requestId: includeBuses ? 22 : 12,
        h3Index: first,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        includeBuses,
      });
      const zeroExp = messages[baseIndex + 2];
      expect(zeroExp?.type).toBe("EXPLAIN_RESULT");
      if (zeroExp?.type === "EXPLAIN_RESULT") {
        expect(zeroExp.explanation.crime).toBeUndefined();
      }
    }
  });

  it("reports hasCrime: false in INIT_READY when crime.bin is valid but empty", async () => {
    const emptyLcmc = new ArrayBuffer(16);
    const bytes = new Uint8Array(emptyLcmc);
    const view = new DataView(emptyLcmc);
    bytes.set([76, 67, 77, 67], 0); // "LCMC"
    view.setUint16(4, 1, true);
    view.setUint16(6, 0, true);
    view.setUint32(8, 0, true);
    view.setUint16(12, 0, true);
    view.setUint16(14, 0, true);
    const emptyCrime = parseCrimeBinary(bytes);

    const baseBundle = makeMockBundle();
    const bundle: RemoteSnapshotBundle = {
      ...baseBundle,
      crime: emptyCrime,
      manifest: {
        schemaVersion: 1,
        snapshotId: "2026-10-01-empty-crime",
        builtAtUtc: "2026-10-01T00:00:00Z",
        modes: ["tube"],
        coverageNote: "Tube",
        stations: 2,
        hexes: 2,
        delayProfiles: 14,
        hasCrime: true,
      },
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
        scheduled_mins: [25, 15],
        p50_mins: [28, 18],
        p90_mins: [32, 24],
      })),
      explain_hex_with_access: vi.fn(),
    };

    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => bundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: vi.fn(() => router) },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1" },
    });

    expect(messages[0]).toMatchObject({
      type: "INIT_READY",
      requestId: 1,
      engineSource: "wasm",
      hasCrime: false,
    });
  });

  it("attaches decoded LCMN neighbourhood metadata and lazily caches quickTrips in WasmEngine", () => {
    const soho = getOfficeHub("soho");
    const sohoHex = latLngToCell(soho.lat, soho.lng, 9);
    const homeHex = latLngToCell(51.4641, -0.1703, 9);
    const heathrowHex = latLngToCell(51.4713, -0.4524, 9);
    const ordered = [sohoHex, homeHex, heathrowHex].sort((a, b) =>
      BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1,
    );
    const sohoIdx = ordered.indexOf(sohoHex);
    const homeIdx = ordered.indexOf(homeHex);
    const heathrowIdx = ordered.indexOf(heathrowHex);

    const bundle: RemoteSnapshotBundle = {
      ...makeMockBundle(),
      walks: {
        header: {
          magic: "LCMW",
          version: 1,
          flags: 0,
          numHexes: 3,
          numStations: 3,
          numEdges: 3,
        },
        hexH3Indices: ordered,
        stationEdgeOffsets: new Uint32Array([0, 1, 2, 3]),
        edgeHexIds: new Uint16Array([sohoIdx, homeIdx, heathrowIdx]),
        edgeWalkMins: new Uint8Array([3, 4, 5]),
      },
      rents: {
        header: { magic: "LCMR", version: 1, flags: 0, numHexes: 3 },
        hexH3Indices: ordered,
        medianRentGbp: new Uint16Array([2600, 2100, 1900]),
        medianRent1BedGbp: new Uint16Array([2100, 1750, 1550]),
        medianRent2BedGbp: new Uint16Array([2700, 2250, 2000]),
        medianRent3BedGbp: new Uint16Array([3500, 2900, 2600]),
        medianPriceKGbp: new Uint16Array([900, 620, 500]),
        priceSalesCount: new Uint16Array([0, 0, 0]),
        lastSoldDays: new Uint16Array([0, 0, 0]),
      },
      neighbourhood: {
        header: {
          magic: "LCMN",
          version: 1,
          flags: 0,
          numHexes: 3,
          stringTableBytes: 34,
        },
        hexH3Indices: ordered,
        boroughNameIdx: new Uint16Array(
          ordered.map((h) => (h === homeHex ? 3 : h === sohoHex ? 4 : 0)),
        ),
        outcodeIdx: new Uint16Array(
          ordered.map((h) => (h === homeHex ? 1 : h === sohoHex ? 2 : 0)),
        ),
        councilTaxBandDGbp: new Uint16Array(
          ordered.map((h) => (h === homeHex ? 1015 : 0)),
        ),
        parkWalkMins: new Uint8Array(
          ordered.map((h) => (h === homeHex ? 4 : 255)),
        ),
        supermarketWalkMins: new Uint8Array(
          ordered.map((h) => (h === homeHex ? 2 : 255)),
        ),
        gymWalkMins: new Uint8Array(
          ordered.map((h) => (h === homeHex ? 6 : 255)),
        ),
        gigabitPct: new Uint8Array(
          ordered.map((h) => (h === homeHex ? 92 : 255)),
        ),
        medianDownloadMbps: new Uint16Array(
          ordered.map((h) => (h === sohoHex ? 180 : 0)),
        ),
        no2Ugm3X10: new Uint16Array(
          ordered.map((h) => (h === homeHex ? 224 : 0)),
        ),
        pm25Ugm3X10: new Uint16Array(
          ordered.map((h) => (h === homeHex ? 98 : 0)),
        ),
        stringTable: ["", "SW11", "W1F", "Wandsworth", "Westminster"],
      },
    };

    const queryIso = vi.fn((stop: number) => ({
      num_hexes: 3,
      scheduled_mins: ordered.map((_, idx) =>
        stop === 0
          ? idx === sohoIdx
            ? 4
            : 18
          : stop === 2
            ? idx === heathrowIdx
              ? 6
              : 41
            : 14,
      ),
      p50_mins: ordered.map((_, idx) =>
        stop === 0
          ? idx === sohoIdx
            ? 5
            : 21
          : stop === 2
            ? idx === heathrowIdx
              ? 7
              : 46
            : 16,
      ),
      p90_mins: ordered.map((_, idx) =>
        stop === 0
          ? idx === sohoIdx
            ? 7
            : 26
          : stop === 2
            ? idx === heathrowIdx
              ? 9
              : 52
            : 20,
      ),
    }));
    const explainHex = vi.fn((id: number) => ({
      hex_index: BigInt(id),
      h3_index: BigInt(`0x${ordered[id]!}`),
      best_station_name: "Clapham Junction",
      walk_mins: 4,
      scheduled_mins: 18,
      p50_mins: 21,
      p90_mins: 26,
      legs: [],
    }));
    const router = {
      num_stops: () => 3,
      num_hexes: () => 3,
      stop_name: (id: number) =>
        [
          "Tottenham Court Road",
          "King's Cross St. Pancras",
          "Heathrow Terminals 2 & 3",
        ][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from(ordered.map((h) => BigInt(`0x${h}`))),
      ),
      query_isochrone_with_access: queryIso,
      explain_hex_with_access: explainHex,
    };
    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    // SW11 is south of the Thames, unlike W1F.
    expect(wasmEngine.getNearStations().southBank).toEqual(new Set([homeHex]));

    // Show borough rents only when the snapshot has them and knows boroughs.
    const wandsworth = { month: "2026-11", oneYearPct: 2.9, fiveYearPct: 36.5 };
    const trendIn = (hex: string, overrides: Partial<RemoteSnapshotBundle>) =>
      new WasmEngine(
        {
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router },
        },
        {
          ...bundle,
          manifest: {
            schemaVersion: 1,
            snapshotId: "test",
            builtAtUtc: "2026-12-30T00:00:00Z",
            modes: ["Tube"],
            coverageNote: "Test",
            stations: 3,
            hexes: 3,
            delayProfiles: 0,
            rentTrends: new Map([["Wandsworth", wandsworth]]),
          },
          ...overrides,
        },
      ).explainHex(hex, "p90", "morning", hubToPinInput(soho), null)
        .neighbourhood?.boroughRentTrend;
    expect(trendIn(homeHex, {})).toEqual(wandsworth);
    expect(trendIn(sohoHex, {})).toBeNull();
    expect(trendIn(homeHex, { manifest: undefined })).toBeUndefined();
    expect(
      trendIn(homeHex, {
        neighbourhood: {
          ...bundle.neighbourhood!,
          boroughNameIdx: new Uint16Array(3),
        },
      }),
    ).toBeUndefined();
    queryIso.mockClear();

    // Zero startup queries for quickTrips.
    expect(queryIso).not.toHaveBeenCalled();

    const pinA = hubToPinInput(getOfficeHub("kings_cross"));
    wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA,
      pinB: null,
      maxCutoffMins: 60,
    });
    // computeIsochrone only runs morning for pinA (1 call), never quickTrips.
    expect(queryIso).toHaveBeenCalledTimes(1);

    /** Explain an area, then time its quick trips if they need a search. */
    const openArea = (hex: string, maxAccessMins = 30, ...places: PinInput[]) => {
      const exp = wasmEngine.explainHex(
        hex,
        "p90",
        "morning",
        pinA,
        null,
        undefined,
        "walk",
        maxAccessMins,
        places,
      );
      expect(exp.quickTripsStatus).toBe(exp.quickTrips ? undefined : "timing");
      return exp.quickTrips
        ? exp
        : {
            ...exp,
            quickTrips: wasmEngine.quickCheckTrips(
              hex,
              "walk",
              maxAccessMins,
              places,
            ),
          };
    };
    // The first area's details come back without waiting for its quick trips.
    const details = wasmEngine.explainHex(homeHex, "p90", "morning", pinA, null);
    expect(details).not.toHaveProperty("quickTrips");
    expect(details.quickTripsStatus).toBe("timing");
    expect(queryIso).toHaveBeenCalledTimes(1);

    // Timing them computes Soho (stop 0, named preset station) and Heathrow (stop 2, 5m snap walk) once.
    const exp1 = openArea(homeHex);
    expect(queryIso).toHaveBeenCalledTimes(3);
    const sohoCall = queryIso.mock.calls[1] as unknown[];
    expect(sohoCall.slice(0, 4)).toEqual([
      0,
      0,
      DEFAULT_COMMUTE_TIMES.morningArriveMins,
      1,
    ]);
    const heathrowCall = queryIso.mock.calls[2] as unknown[];
    expect(heathrowCall.slice(0, 4)).toEqual([
      2,
      0,
      DEFAULT_COMMUTE_TIMES.morningArriveMins - 5,
      1,
    ]);
    expect(exp1.neighbourhood).toEqual({
      boroughName: "Wandsworth",
      outcode: "SW11",
      councilTaxBandDGbp: 1015,
      parkWalkMins: 4,
      supermarketWalkMins: 2,
      gymWalkMins: 6,
      gigabitPct: 92,
      no2Ugm3: 22.4,
      pm25Ugm3: 9.8,
      compared: expect.objectContaining({
        park: expect.objectContaining({ level: 1 }),
        gigabit: expect.objectContaining({ level: 2 }),
        // The best of a bad lot isn't good.
        no2: expect.objectContaining({ level: 5 }),
      }),
    });
    expect("medianDownloadMbps" in exp1.neighbourhood!).toBe(false);
    expect(exp1.quickTrips).toEqual({
      presets: [
        {
          ...hubToPinInput(soho),
          times: { scheduledMins: 18, p50Mins: 21, p90Mins: 26 },
        },
        // This network has none of the Shoreditch stations.
        { ...SHOREDITCH_PIN, times: NO_TIMES },
        {
          ...HEATHROW_PIN,
          times: { scheduledMins: 41 + 5, p50Mins: 46 + 5, p90Mins: 52 + 5 },
        },
        { ...GATWICK_PIN, times: NO_TIMES },
      ],
    });

    // Second explainHex with the same access settings reuses the cached quickTrips lookup.
    const exp2 = wasmEngine.explainHex(sohoHex, "p90", "morning", pinA, null);
    expect(queryIso).toHaveBeenCalledTimes(3);
    expect(exp2.neighbourhood).toEqual({
      boroughName: "Westminster",
      outcode: "W1F",
      medianDownloadMbps: 180,
      compared: expect.anything(),
    });
    expect(tripTo(exp2, "Soho").p90Mins).toBeLessThanOrEqual(10);
    expect(tripTo(exp2, "Heathrow").p90Mins).toBe(52 + 5);

    // Changing maxAccessMins replaces the single active quickTrips cache slot.
    openArea(homeHex, 15);
    expect(queryIso).toHaveBeenCalledTimes(6);
    openArea(sohoHex, 15);
    expect(queryIso).toHaveBeenCalledTimes(6);
    // Returning to 30m recomputes rather than keeping an unbounded map of past limits.
    openArea(homeHex);
    expect(queryIso).toHaveBeenCalledTimes(9);

    // Each added place costs one query, which other areas and renames reuse.
    const explainPlaces = (hex: string, ...places: PinInput[]) =>
      openArea(hex, 30, ...places).quickTrips?.places;
    const mum = { lat: 51.4641, lng: -0.1703, label: "Mum" };
    const unmapped = { lat: 51.9, lng: 0.6, label: "Farm" };
    const mumTimes = {
      scheduledMins: 14 + 4,
      p50Mins: 16 + 4,
      p90Mins: 20 + 4,
    };
    expect(explainPlaces(sohoHex, mum, unmapped)).toEqual([
      { ...mum, times: mumTimes },
      { ...unmapped, times: NO_TIMES },
    ]);
    expect(queryIso).toHaveBeenCalledTimes(10);
    explainPlaces(heathrowHex, { ...mum, label: "Mother" }, unmapped);
    expect(queryIso).toHaveBeenCalledTimes(10);
    // Timing an added place alone never repeats the workplace routing.
    const workplaceCalls = explainHex.mock.calls.length;
    const quickTrips = wasmEngine.quickCheckTrips(sohoHex, "walk", 30, [mum]);
    expect(quickTrips.places).toEqual([{ ...mum, times: mumTimes }]);
    expect(explainHex).toHaveBeenCalledTimes(workplaceCalls);
    expect(queryIso).toHaveBeenCalledTimes(10);
    // Dropping a place frees its result, so adding it back queries again.
    expect(explainPlaces(sohoHex)).toBeUndefined();
    explainPlaces(sohoHex, mum);
    expect(queryIso).toHaveBeenCalledTimes(11);
    // A nearby place with no station of its own is still a walk away.
    const walkTo = (metresNorth: number, maxAccessMins: number) => {
      const place = { lat: soho.lat + metresNorth / 111_195, lng: soho.lng, label: "Gym" };
      const trips = wasmEngine.quickCheckTrips(sohoHex, "walk", maxAccessMins, [place]);
      return trips.places?.[0]?.times.p90Mins;
    };
    expect(walkTo(1250, 15)).toBe(19);
    expect(walkTo(2500, 30)).toBeNull();
    expect(walkTo(2500, 45)).toBe(40);
  });

  it("provides deterministic neighbourhood metadata and quickTrips in LondonDemoEngine", () => {
    const demo = new LondonDemoEngine();
    const claphamHex = demo.getStationHex("clapham_junction")!;
    const pinA = hubToPinInput(getOfficeHub("kings_cross"));
    const exp1 = demo.explainHex(claphamHex, "p90", "morning", pinA, null);
    const exp2 = demo.explainHex(claphamHex, "p90", "morning", pinA, null);

    expect(exp1.neighbourhood).toEqual(exp2.neighbourhood);
    expect(exp1.neighbourhood?.boroughName).toBe("Wandsworth");
    expect(exp1.neighbourhood?.outcode).toBe("SW11");
    expect(exp1.neighbourhood?.councilTaxBandDGbp).toBe(1015);
    expect(getMonthlyCouncilTaxGbp(exp1.neighbourhood?.councilTaxBandDGbp)).toBe(85);
    expect(getMonthlyCouncilTaxGbp(undefined)).toBeNull();
    expect(getMonthlyCouncilTaxGbp(0)).toBeNull();
    expect(exp1.neighbourhood?.parkWalkMins).toBeGreaterThan(0);
    expect(exp1.neighbourhood?.supermarketWalkMins).toBeGreaterThan(0);
    expect(exp1.neighbourhood?.gymWalkMins).toBeGreaterThan(0);
    expect(Object.keys(exp1.neighbourhood!.schoolWalks!)).toEqual([
      ...SCHOOL_KEYS,
    ]);
    expect(exp1.neighbourhood?.gpWalkMins).toBeGreaterThan(0);
    expect(exp1.neighbourhood?.hospitalWalkMins).toBeGreaterThan(0);
    expect(exp1.neighbourhood?.gigabitPct).toBeGreaterThanOrEqual(50);
    expect(exp1.neighbourhood?.no2Ugm3).toBeGreaterThan(0);
    expect(exp1.neighbourhood?.pm25Ugm3).toBeGreaterThan(0);
    expect(exp1.quickTrips).toEqual(exp2.quickTrips);
    const p90To = (hubId: string) =>
      demo.explainHex(
        claphamHex,
        "p90",
        "morning",
        hubToPinInput(getOfficeHub(hubId)),
        null,
      ).p90Mins;
    expect(tripTo(exp1, "Soho").p90Mins).toBe(p90To("soho"));
    expect(p90To("soho")).not.toBe(p90To("mayfair"));
    expect(tripTo(exp1, "Heathrow").p90Mins).toBeGreaterThan(0);
  });

  it("propagates LCMN v2 school/GP/hospital fields and maps Tram and RiverBus modes in WasmEngine", () => {
    const homeHex = latLngToCell(51.4641, -0.1703, 9);
    const otherHex = latLngToCell(51.5035, -0.0195, 9);
    const ordered = [homeHex, otherHex].sort((a, b) =>
      BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1,
    );
    const homeIdx = ordered.indexOf(homeHex);
    const otherIdx = ordered.indexOf(otherHex);

    const bundle: RemoteSnapshotBundle = {
      ...makeMockBundle(),
      walks: {
        header: {
          magic: "LCMW",
          version: 1,
          flags: 0,
          numHexes: 2,
          numStations: 2,
          numEdges: 2,
        },
        hexH3Indices: ordered,
        stationEdgeOffsets: new Uint32Array([0, 1, 2]),
        edgeHexIds: new Uint16Array([homeIdx, otherIdx]),
        edgeWalkMins: new Uint8Array([4, 5]),
      },
      rents: {
        header: { magic: "LCMR", version: 1, flags: 0, numHexes: 2 },
        hexH3Indices: ordered,
        medianRentGbp: new Uint16Array([2000, 2200]),
        medianRent1BedGbp: new Uint16Array([1650, 1850]),
        medianRent2BedGbp: new Uint16Array([2150, 2400]),
        medianRent3BedGbp: new Uint16Array([2800, 3100]),
        medianPriceKGbp: new Uint16Array([550, 610]),
        priceSalesCount: new Uint16Array([0, 0]),
        lastSoldDays: new Uint16Array([0, 0]),
      },
      neighbourhood: {
        header: {
          magic: "LCMN",
          version: 2,
          flags: 0,
          numHexes: 2,
          stringTableBytes: 22,
        },
        hexH3Indices: ordered,
        boroughNameIdx: new Uint16Array(ordered.map(() => 2)),
        outcodeIdx: new Uint16Array(ordered.map(() => 1)),
        councilTaxBandDGbp: new Uint16Array(ordered.map(() => 1015)),
        parkWalkMins: new Uint8Array(ordered.map(() => 4)),
        supermarketWalkMins: new Uint8Array(ordered.map(() => 2)),
        gymWalkMins: new Uint8Array(ordered.map(() => 6)),
        gigabitPct: new Uint8Array(ordered.map(() => 92)),
        medianDownloadMbps: new Uint16Array(ordered.map(() => 0)),
        no2Ugm3X10: new Uint16Array(ordered.map(() => 224)),
        pm25Ugm3X10: new Uint16Array(ordered.map(() => 98)),
        schoolWalkMins: new Uint8Array(
          ordered.map((h) => (h === homeHex ? 5 : 255)),
        ),
        gpWalkMins: new Uint8Array(
          ordered.map((h) => (h === homeHex ? 3 : 255)),
        ),
        hospitalWalkMins: new Uint8Array(
          ordered.map((h) => (h === homeHex ? 17 : 255)),
        ),
        stringTable: ["", "SW11", "Wandsworth"],
      },
    };

    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["King's Cross St. Pancras", "Canary Wharf"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from(ordered.map((h) => BigInt(`0x${h}`))),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 2,
        scheduled_mins: [20, 22],
        p50_mins: [22, 24],
        p90_mins: [28, 30],
      })),
      explain_hex_with_access: vi.fn((id: number) => ({
        hex_index: BigInt(id),
        h3_index: BigInt(`0x${ordered[id]!}`),
        best_station_name: "Wimbledon Tram",
        walk_mins: 4,
        scheduled_mins: 20,
        p50_mins: 22,
        p90_mins: 28,
        legs: [
          {
            kind: "Transit" as const,
            route_name: "Tram",
            mode: "Tram" as const,
            from_stop_name: "Wimbledon Tram",
            to_stop_name: "East Croydon",
            duration_mins: 12,
            p_cancel_bps: 150,
            p90_delay_s: 240,
          },
          {
            kind: "Transit" as const,
            route_name: "RB1",
            mode: "RiverBus" as const,
            from_stop_name: "Greenwich Pier",
            to_stop_name: "Canary Wharf Pier",
            duration_mins: 8,
            p_cancel_bps: 200,
            p90_delay_s: 300,
          },
        ],
      })),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );
    const pinA = hubToPinInput(getOfficeHub("kings_cross"));
    const expHome = wasmEngine.explainHex(homeHex, "p90", "morning", pinA, null);
    expect(expHome.neighbourhood?.schoolWalks).toEqual({ good_any: 5 });
    expect(expHome.neighbourhood?.gpWalkMins).toBe(3);
    expect(expHome.neighbourhood?.hospitalWalkMins).toBe(17);
    expect(expHome.legs.map((leg) => leg.mode)).toEqual(["tram", "river_bus"]);

    // 255 means no match in range for a school, and no data for the others.
    const expOther = wasmEngine.explainHex(
      otherHex,
      "p90",
      "morning",
      pinA,
      null,
    );
    expect(expOther.neighbourhood?.schoolWalks).toEqual({ good_any: null });
    expect(expOther.neighbourhood?.gpWalkMins).toBeUndefined();
    expect(expOther.neighbourhood?.hospitalWalkMins).toBeUndefined();

    // Say there is no hospital nearby only when the NHS list was searched.
    const hospitalWith = (sources?: Record<string, string>, blank = false) =>
      new WasmEngine(
        {
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router },
        },
        {
          ...bundle,
          manifest: {
            schemaVersion: 1,
            snapshotId: "test",
            builtAtUtc: "2026-12-30T00:00:00Z",
            modes: ["Tube"],
            coverageNote: "Test",
            stations: 2,
            hexes: 2,
            delayProfiles: 1,
            ...(sources ? { sources } : {}),
          },
          neighbourhood: {
            ...bundle.neighbourhood!,
            ...(blank ? { hospitalWalkMins: new Uint8Array([255, 255]) } : {}),
          },
        },
      ).explainHex(otherHex, "p90", "morning", pinA, null).neighbourhood!;
    const nhs = { neighbourhood: "ONSPD + OSM + NHS + Ofsted" };
    expect(hospitalWith(nhs).hospitalWalkMins).toBeNull();
    // The build leaves out some GPs, so a blank one is never a sure none.
    expect(hospitalWith(nhs)).not.toHaveProperty("gpWalkMins");
    for (const unsure of [
      hospitalWith(),
      hospitalWith({ neighbourhood: "ONSPD + OSM + Ofsted" }),
      hospitalWith({ neighbourhood: "r2:snapshots/latest/neighbourhood.bin" }),
      hospitalWith(nhs, true),
    ]) {
      expect(unsure).not.toHaveProperty("hospitalWalkMins");
    }

    // Offer only the choices each kind of file can answer.
    const engineWith = (patch: Partial<NeighbourhoodSnapshot>) =>
      new WasmEngine(
        {
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router },
        },
        { ...bundle, neighbourhood: { ...bundle.neighbourhood!, ...patch } },
      );
    const schoolWalks = (patch: Partial<NeighbourhoodSnapshot>) =>
      engineWith(patch).explainHex(homeHex, "p90", "morning", pinA, null)
        .neighbourhood?.schoolWalks;
    const minutes = (home: number, other = 255) =>
      new Uint8Array(ordered.map((h) => (h === homeHex ? home : other)));
    const blank = minutes(255);
    const v3 = {
      good_primary: minutes(5),
      good_secondary: minutes(9),
      outstanding_any: minutes(14),
      outstanding_primary: minutes(14),
      outstanding_secondary: minutes(255, 30),
      expected_any: minutes(4),
      expected_primary: minutes(4),
      expected_secondary: minutes(9),
    };
    expect(schoolWalks({ schoolOptionWalkMins: v3 })).toEqual({
      expected_any: 4,
      expected_primary: 4,
      expected_secondary: 9,
      good_any: 5,
      good_primary: 5,
      good_secondary: 9,
      outstanding_any: 14,
      outstanding_primary: 14,
      outstanding_secondary: null,
    });
    // Built from a file without school types.
    expect(
      schoolWalks({
        schoolOptionWalkMins: {
          good_primary: blank,
          good_secondary: blank,
          outstanding_any: minutes(14),
          outstanding_primary: blank,
          outstanding_secondary: blank,
          expected_any: minutes(4),
          expected_primary: blank,
          expected_secondary: blank,
        },
      }),
    ).toEqual({ expected_any: 4, good_any: 5, outstanding_any: 14 });
    // Built from an Ofsted file from before report cards.
    expect(
      schoolWalks({
        schoolOptionWalkMins: {
          ...v3,
          expected_any: blank,
          expected_primary: blank,
          expected_secondary: blank,
        },
      }),
    ).toEqual({
      good_any: 5,
      good_primary: 5,
      good_secondary: 9,
      outstanding_any: 14,
      outstanding_primary: 14,
      outstanding_secondary: null,
    });
    // Built without Ofsted data, and version 1.
    expect(schoolWalks({ schoolWalkMins: blank })).toBeUndefined();
    expect(schoolWalks({ schoolWalkMins: undefined })).toBeUndefined();

    // Give the area limits only the columns with something in them.
    const nb = bundle.neighbourhood!;
    expect(engineWith({ schoolOptionWalkMins: v3 }).getAreaFigures()).toEqual({
      h3Indexes: nb.hexH3Indices,
      parkWalkMins: nb.parkWalkMins,
      supermarketWalkMins: nb.supermarketWalkMins,
      gymWalkMins: nb.gymWalkMins,
      schoolWalkMins: { good_any: nb.schoolWalkMins, ...v3 },
      no2Ugm3X10: nb.no2Ugm3X10,
      councilTaxBandDGbp: nb.councilTaxBandDGbp,
    });
    const noiseDb = minutes(0);
    expect(engineWith({ noiseDb }).getAreaFigures()).toMatchObject({ noiseDb });
    expect(engineWith({ noiseDb: blank }).getAreaFigures()).not.toHaveProperty(
      "noiseDb",
    );
    const greenSpacePct = minutes(0);
    expect(engineWith({ greenSpacePct }).getAreaFigures()).toMatchObject({
      greenSpacePct,
    });
    expect(
      engineWith({ greenSpacePct: blank }).getAreaFigures(),
    ).not.toHaveProperty("greenSpacePct");
    const noAir = { no2Ugm3X10: new Uint16Array(ordered.length) };
    expect(engineWith(noAir).getAreaFigures()).not.toHaveProperty("no2Ugm3X10");
    expect(
      engineWith({
        ...noAir,
        councilTaxBandDGbp: new Uint16Array(ordered.length),
        parkWalkMins: blank,
        supermarketWalkMins: blank,
        gymWalkMins: blank,
        schoolWalkMins: blank,
      }).getAreaFigures(),
    ).toBeUndefined();

    // Tell an unknown area apart from a file without noise and flood risk.
    const explain = (h3: string, patch: Partial<NeighbourhoodSnapshot>) =>
      new WasmEngine(
        {
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router },
        },
        { ...bundle, neighbourhood: { ...bundle.neighbourhood!, ...patch } },
      ).explainHex(h3, "p90", "morning", pinA, null).neighbourhood;
    const v4 = { noiseDb: minutes(57), floodPct: minutes(0) };
    expect(explain(homeHex, v4)).toMatchObject({ noiseDb: 57, floodPct: 0 });
    expect(explain(otherHex, v4)).toMatchObject({
      noiseDb: null,
      floodPct: null,
    });
    expect(explain(homeHex, {})).not.toHaveProperty("noiseDb");
    expect(explain(homeHex, {})).not.toHaveProperty("floodPct");
    // Likewise for convenience stores, which older files don't have.
    const v5 = { convenienceWalkMins: minutes(3) };
    expect(explain(homeHex, v5)).toMatchObject({ convenienceWalkMins: 3 });
    expect(explain(otherHex, v5)).toMatchObject({ convenienceWalkMins: null });
    expect(explain(homeHex, {})).not.toHaveProperty("convenienceWalkMins");
    // And for 100 and 30 Mbps, where nobody getting them isn't unknown.
    const v6 = { broadband100Pct: minutes(0), broadband30Pct: minutes(98) };
    expect(explain(homeHex, v6)).toMatchObject({
      broadband100Pct: 0,
      broadband30Pct: 98,
    });
    expect(explain(otherHex, v6)).toMatchObject({
      broadband100Pct: null,
      broadband30Pct: null,
    });
    expect(explain(homeHex, {})).not.toHaveProperty("broadband100Pct");
    expect(explain(homeHex, {})).not.toHaveProperty("broadband30Pct");
    // And for places to go out, where 255 is a count.
    const count = (home: number) =>
      Uint16Array.from(ordered, (h) => (h === homeHex ? home : 65535));
    const v7 = {
      goingOut: { pubs: count(0), restaurants: count(255), cafes: count(12) },
    };
    expect(explain(homeHex, v7)!.goingOut).toEqual({
      pubs: 0,
      restaurants: 255,
      cafes: 12,
    });
    expect(explain(otherHex, v7)!.goingOut).toBeNull();
    expect(explain(homeHex, {})).not.toHaveProperty("goingOut");
    // And for green space, where 0 is a figure.
    const v8 = { greenSpacePct: minutes(0) };
    expect(explain(homeHex, v8)!.greenSpacePct).toBe(0);
    expect(explain(otherHex, v8)!.greenSpacePct).toBeNull();
    expect(explain(homeHex, {})).not.toHaveProperty("greenSpacePct");
  });

  it("gives demo areas consistent school choices, some without a match", () => {
    const demo = new LondonDemoEngine();
    const pinA = hubToPinInput(getOfficeHub("kings_cross"));
    const { cells } = demo.computeIsochrone({
      requestId: 1,
      maxCutoffMins: 60,
      mode: "p90",
      trip: "morning",
      pinA,
      pinB: null,
    });
    const all = cells.flatMap(
      ({ h3Index }) =>
        demo.explainHex(h3Index, "p90", "morning", pinA, null).neighbourhood
          ?.schoolWalks ?? [],
    );
    expect(all.length).toBeGreaterThan(100);
    for (const walks of all) {
      const nearest = (rating: "expected" | "good" | "outstanding") =>
        Math.min(
          walks[`${rating}_primary`] ?? Infinity,
          walks[`${rating}_secondary`] ?? Infinity,
        );
      expect(walks.expected_any).toBe(nearest("expected"));
      expect(walks.expected_any).toBeGreaterThanOrEqual(0);
      expect(walks.expected_primary).toBeLessThanOrEqual(walks.good_primary!);
      expect(walks.expected_secondary).toBeLessThanOrEqual(
        walks.good_secondary!,
      );
      expect(walks.good_any).toBe(nearest("good"));
      expect(walks.outstanding_any).toBe(nearest("outstanding"));
      expect(walks.outstanding_primary).toBeGreaterThanOrEqual(
        walks.good_primary!,
      );
      expect(walks.outstanding_secondary ?? Infinity).toBeGreaterThanOrEqual(
        walks.good_secondary!,
      );
    }
    const unmatched = all.filter((w) => w.outstanding_secondary === null);
    expect(unmatched.length).toBeGreaterThan(0);
    expect(unmatched.length).toBeLessThan(all.length / 2);
  });
});
