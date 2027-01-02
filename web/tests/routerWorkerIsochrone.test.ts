import { cellToLatLng } from "h3-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  COMMUTE_TIME_OPTIONS,
  getOfficeHub,
  hubToPinInput,
  type PinInput,
  type WorkerResponse,
  type HexExplanation,
} from "../src/worker/types";
import { DEFAULT_WASM_NUM_DRAWS } from "../src/worker/wasmEngine";
import { readGoldenTimetable } from "./goldenTimetable";
import {
  cleanupRouterWorkerHarness,
  describeRisk,
  first,
  kingsCrossPin,
  makeMockBundle,
  second,
  setupWasm,
} from "./routerWorkerHarness";

describe("routerWorker commute routing, timing windows, and charts", () => {
  afterEach(cleanupRouterWorkerHarness);

  it("routes with numeric stops, joins sparse rents by H3 and explains only the selected cell", async () => {
    const { handler, messages, router, bindings, bundle } = await setupWasm();
    expect(bindings.default).toHaveBeenCalledOnce();
    expect(bindings.WasmRouter.from_snapshots).toHaveBeenCalledWith(
      bundle.timetableBytes,
      bundle.delaysBytes,
      bundle.walksBytes,
    );
    const query = {
      pinA: kingsCrossPin,
      pinB: null,
      mode: "p90",
      trip: "morning",
    } as const;
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...query, requestId: 2, maxCutoffMins: 90 },
    });
    expect(router.query_isochrone_with_access.mock.calls).toEqual([
      [1, 0, 540, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    expect(router.explain_hex_with_access).not.toHaveBeenCalled();
    expect(messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        requestId: 2,
        engineSource: "wasm",
        cells: [
          {
            h3Index: first,
            medianRentGbp: 0,
            p90Mins: null,
            nearestStationId: "0",
            nearestStationName: "Canary Wharf",
            nearestStationMins: 4,
          },
          {
            h3Index: second,
            medianRentGbp: 2100,
            medianPriceKGbp: 512,
            scheduledMins: 15,
            p50Mins: 18,
            p90Mins: 25,
            nearestStationId: "0",
            nearestStationName: "Canary Wharf",
            nearestStationMins: 4,
          },
        ],
      },
    });
    if (messages[1]?.type === "ISOCHRONE_RESULT") {
      for (const cell of messages[1].payload.cells) {
        expect(cell.bestStationId).toBeUndefined();
        expect(cell.bestStationName).toBeUndefined();
        expect(cell.walkMins).toBeUndefined();
      }
    }
    await handler({
      type: "EXPLAIN_HEX",
      ...query,
      requestId: 3,
      h3Index: second,
    });
    expect(router.explain_hex_with_access.mock.calls).toEqual([
      [1, 1, 0, 540, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    expect(messages[2]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        h3Index: second,
        bestStationName: "Victoria",
        walkMins: 5,
        medianRentGbp: 2100,
        p90Mins: 25,
        degradationDriver: describeRisk("Risk"),
        reliabilityNotice:
          "Based on average delays, not today's service. See About.",
        legs: [
          {
            mode: "tube",
            fromStop: "Victoria",
            toStop: "King's Cross",
            durationMins: 10,
            cancelRatePct: 0.3,
            p90DelayMins: 2,
          },
        ],
      },
    });
  });

  it("queries each partner pin once per window and reuses the last pair across modes", async () => {
    const { handler, messages, router } = await setupWasm();
    const pins = {
      pinA: kingsCrossPin,
      pinB: hubToPinInput(getOfficeHub("canary_wharf")),
    } as const;
    for (const [mode, trip] of [
      ["scheduled", "morning"],
      ["p90", "evening"],
      ["p50", "evening"],
    ] as const) {
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: { ...pins, mode, trip, requestId: 2, maxCutoffMins: 60 },
      });
    }
    expect(router.query_isochrone_with_access.mock.calls).toEqual([
      [1, 0, 540, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [0, 0, 540, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [1, 1, 1050, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [0, 1, 1050, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    await handler({
      type: "EXPLAIN_HEX",
      ...pins,
      mode: "scheduled",
      trip: "evening",
      requestId: 4,
      h3Index: second,
    });
    expect(router.explain_hex_with_access.mock.calls).toEqual([
      [1, 1, 1, 1050, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [1, 0, 1, 1050, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    expect(messages[4]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "Bank",
        pinAStationName: "Victoria",
        pinBStationName: "Bank",
      },
    });
  });

  it("searches with or without high-speed trains and compares both", async () => {
    const { handler, messages, router } = await setupWasm({
      timetableBytes: await readGoldenTimetable([17, 16]),
    });
    expect(messages[0]).toMatchObject({ hasHighSpeed: true });
    const pin = { pinA: kingsCrossPin, pinB: null } as const;
    const query = { ...pin, mode: "scheduled", trip: "morning" } as const;
    for (const includeHighSpeed of [undefined, false, true]) {
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: { ...query, includeHighSpeed, requestId: 2, maxCutoffMins: 60 },
      });
    }
    const masks = (mock: { calls: readonly (readonly unknown[])[] }, at: number) =>
      mock.calls.map((args) => args[at]);
    // Search again for each setting, instead of keeping the other's times.
    expect(masks(router.query_isochrone_with_access.mock, 3)).toEqual([16, 1, 16]);

    // Make every route that may use a high-speed train use one, 5 min faster.
    const explain = router.explain_hex_with_access.getMockImplementation()!;
    router.explain_hex_with_access.mockImplementation((...args: unknown[]) => {
      const normal = explain(...(args as Parameters<typeof explain>));
      if (args[4] !== 16) return { ...normal, scheduled_mins: 20 };
      const route_name = "Southeastern High Speed to King's Cross";
      return { ...normal, legs: [{ ...normal.legs[0]!, route_name }] };
    });
    for (const includeHighSpeed of [undefined, false]) {
      await handler({
        type: "EXPLAIN_HEX",
        ...query,
        includeHighSpeed,
        requestId: 3,
        h3Index: second,
      });
    }
    expect(masks(router.explain_hex_with_access.mock, 4)).toEqual([16, 1, 1]);
    const [fast, normal] = messages
      .slice(-2)
      .map((message) => (message as { explanation: HexExplanation }).explanation);
    expect(fast).toMatchObject({
      scheduledMins: 15,
      legs: [{ routeName: "Southeastern High Speed to King's Cross" }],
      normalRoute: { mins: 20, legs: [{ routeName: "Victoria Line" }] },
    });
    expect(normal).not.toHaveProperty("normalRoute");
  });

  it("says when each scheduled journey leaves and arrives, counting the office walk", async () => {
    const { handler, messages, router } = await setupWasm();
    const explain = router.explain_hex_with_access.getMockImplementation()!;
    // Hubs have no walk, so drop the workplace a few minutes from a station.
    const [lat, lng] = cellToLatLng(first);
    const pinA = { label: "Custom", lat, lng };
    const ask = async (
      trip: "morning" | "evening",
      times: { departure_mins?: number; scheduled_mins: number },
      h3Index = second,
    ) => {
      router.explain_hex_with_access.mockImplementation((...args) => ({
        ...explain(...args),
        h3_index: BigInt("0x" + h3Index),
        ...times,
      }));
      await handler({
        type: "EXPLAIN_HEX",
        requestId: 4,
        h3Index,
        mode: "p90",
        trip,
        pinA,
        pinB: kingsCrossPin,
      });
      const last = messages.at(-1)!;
      if (last.type !== "EXPLAIN_RESULT") throw new Error("No explanation");
      const { leaveArriveMins, pinBLeaveArriveMins, legs } = last.explanation;
      return { a: leaveArriveMins, b: pinBLeaveArriveMins, legs: legs.length };
    };
    // Leave home at 08:09 and reach the station at 08:39, 4 minutes away.
    expect(
      await ask("morning", { departure_mins: 489, scheduled_mins: 30 }),
    ).toEqual({ a: [489, 523], b: [489, 519], legs: 1 });
    // A train leaving at 17:40 means leaving the office at 17:36.
    expect(
      await ask("evening", { departure_mins: 1060, scheduled_mins: 30 }),
    ).toEqual({ a: [1056, 1090], b: [1060, 1090], legs: 1 });
    // Give no times where walking all the way is quicker.
    expect(
      await ask("morning", { departure_mins: 489, scheduled_mins: 30 }, first),
    ).toMatchObject({ a: undefined, b: [489, 519] });
    // Give no times without a train to take.
    expect(await ask("morning", { scheduled_mins: 65535 })).toMatchObject({
      a: undefined,
      b: undefined,
    });
  });

  it("gives no leaving time where Scheduled is by another station near work", async () => {
    const { handler, messages, router } = await setupWasm();
    const explain = router.explain_hex_with_access.getMockImplementation()!;
    // The nearer station is quicker by the timetable, and slower on a bad day.
    router.explain_hex_with_access.mockImplementation((id, stop, direction) => ({
      ...explain(id, stop, direction),
      h3_index: BigInt("0x" + first),
      departure_mins: 480,
      ...(stop
        ? { scheduled_mins: 40, p50_mins: 42, p90_mins: 45 }
        : { scheduled_mins: 30, p50_mins: 35, p90_mins: 60 }),
    }));
    const [lat, lng] = cellToLatLng(second);
    const ask = async (mode: "scheduled" | "p90", pinB: typeof kingsCrossPin | null) => {
      await handler({
        type: "EXPLAIN_HEX",
        requestId: 4,
        h3Index: first,
        mode,
        trip: "morning",
        pinA: { label: "Custom", lat, lng },
        pinB,
      });
      const last = messages.at(-1)!;
      if (last.type !== "EXPLAIN_RESULT") throw new Error("No explanation");
      return last.explanation;
    };
    const timetabled = await ask("scheduled", null);
    expect(timetabled.leaveArriveMins).toEqual([480, 514]);
    expect(timetabled.reliabilityNotice).not.toContain("route");
    const badDay = await ask("p90", null);
    expect(badDay.pinAOfficeStationName).toBe("King's Cross St. Pancras");
    expect(badDay).not.toHaveProperty("leaveArriveMins");
    expect(badDay.reliabilityNotice).toContain(
      "The Scheduled time is by another route, but the station and legs don't follow it, as it saves no time in this view.",
    );
    // Name the workplace it is true of, and keep the other one's times.
    const both = await ask("p90", kingsCrossPin);
    expect(both).not.toHaveProperty("leaveArriveMins");
    expect(both.pinBLeaveArriveMins).toEqual([480, 520]);
    expect(both.reliabilityNotice).toContain(
      "For Custom, the Scheduled time is by another route",
    );
  });

  it("leaves the office at 17:30 for evening trips, after the walk to the station", async () => {
    const { handler, messages, router } = await setupWasm();
    const [lat, lng] = cellToLatLng(first);
    const query = {
      pinA: { label: "Custom", lat, lng },
      pinB: null,
      mode: "p90",
    } as const;
    for (const trip of ["morning", "evening", "morning"] as const) {
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: { ...query, trip, requestId: 2, maxCutoffMins: 60 },
      });
    }
    expect(router.query_isochrone_with_access.mock.calls).toEqual([
      [0, 0, 536, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [0, 1, 1054, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    expect(messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          // First cell coincides with the custom pin (0-min direct walk).
          { scheduledMins: 0 },
          { scheduledMins: 19 },
        ],
      },
    });
    expect(messages[2]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          { scheduledMins: 0 },
          { scheduledMins: 44 },
        ],
      },
    });
    expect(messages[3]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: (
          messages[1] as Extract<WorkerResponse, { type: "ISOCHRONE_RESULT" }>
        ).payload.cells,
      },
    });
    await handler({
      type: "EXPLAIN_HEX",
      ...query,
      trip: "evening",
      requestId: 3,
      h3Index: second,
    });
    expect(router.query_isochrone_with_access).toHaveBeenCalledTimes(2);
    expect(router.explain_hex_with_access.mock.calls).toEqual([
      [1, 0, 1, 1054, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    expect(messages[4]).toMatchObject({ type: "EXPLAIN_RESULT" });
  });

  it("times a preset with an office walk as it times an address that far away", async () => {
    const { handler, messages, router } = await setupWasm();
    const [lat, lng] = cellToLatLng(first);
    const wharf = hubToPinInput(getOfficeHub("canary_wharf"));
    const cellsFor = async (pinA: PinInput, trip: "morning" | "evening") => {
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: {
          pinA,
          pinB: null,
          mode: "p90",
          trip,
          requestId: 2,
          maxCutoffMins: 60,
        },
      });
      const reply = messages.at(-1) as Extract<
        WorkerResponse,
        { type: "ISOCHRONE_RESULT" }
      >;
      return reply.payload.cells;
    };
    for (const trip of ["morning", "evening"] as const) {
      const address = await cellsFor({ label: "Address", lat, lng }, trip);
      const preset = await cellsFor({ ...wharf, officeWalkMins: 4 }, trip);
      expect(preset[1]).toEqual(address[1]);
      expect((await cellsFor(wharf, trip))[1]).not.toEqual(address[1]);
    }
    const calls = router.query_isochrone_with_access.mock.calls;
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[4]).toEqual(calls[3]);
  });

  it("walks home from a preset by way of the office", async () => {
    const { handler, messages } = await setupWasm();
    const [lat, lng] = cellToLatLng(first);
    const walks: (number | null)[] = [];
    for (const officeWalkMins of [undefined, 4, 30]) {
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: {
          // Put the preset in the first area, which has no other route.
          pinA: { ...kingsCrossPin, lat, lng, officeWalkMins },
          pinB: null,
          mode: "p90",
          trip: "morning",
          requestId: 2,
          maxCutoffMins: 60,
        },
      });
      const reply = messages.at(-1) as Extract<
        WorkerResponse,
        { type: "ISOCHRONE_RESULT" }
      >;
      walks.push(reply.payload.cells[0]!.p90Mins);
    }
    expect(walks).toEqual([0, 4, 30]);
  });

  it("accounts for unequal office walks before combining and rejects unsupported pins", async () => {
    const { handler, messages, router } = await setupWasm();
    const [lat, lng] = cellToLatLng(first);
    const payload = {
      pinA: kingsCrossPin,
      pinB: { label: "Custom", lat, lng },
      mode: "p90",
      trip: "morning",
      requestId: 2,
      maxCutoffMins: 60,
    } as const;
    await handler({ type: "COMPUTE_ISOCHRONE", payload });
    expect(router.query_isochrone_with_access.mock.calls).toEqual([
      [1, 0, 540, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [0, 0, 536, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    expect(messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        pinB: { snappedStationName: "Canary Wharf", snapWalkMins: 4 },
        cells: [{ p90Mins: null }, { p90Mins: 29 }],
      },
    });
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...payload, trip: "evening", requestId: 3 },
    });
    expect(router.query_isochrone_with_access.mock.calls.slice(2)).toEqual([
      [1, 1, 1050, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [0, 1, 1054, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...payload, pinB: { label: "Unsupported", lat: 0, lng: 0 } },
    });
    expect(messages[3]).toMatchObject({
      type: "ERROR",
      message: expect.stringContaining("Unsupported"),
    });
    router.query_isochrone_with_access.mockImplementationOnce(() => {
      throw "bad stop";
    });
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...payload, pinB: null },
    });
    expect(messages[4]).toMatchObject({ type: "ERROR", message: "bad stop" });
  });

  it("passes configured morning and evening times to WasmEngine and selectively invalidates only changed windows", async () => {
    const { handler, router } = await setupWasm();
    const [lat, lng] = cellToLatLng(first);
    // Custom pin snaps to Canary Wharf (stop 0) with a 4-minute office walk.
    const customPin = { label: "Custom", lat, lng };

    // 1. Initial morning at 08:30 (510 - 4 = 506).
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: customPin,
        pinB: null,
        maxCutoffMins: 60,
        morningArriveMins: 510,
        eveningDepartMins: 1050,
      },
    });
    expect(router.query_isochrone_with_access.mock.calls).toEqual([
      [0, 0, 506, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);

    // 2. Changing morning arrival to 08:00 (480 - 4 = 476) re-runs morning.
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 3,
        mode: "p90",
        trip: "morning",
        pinA: customPin,
        pinB: null,
        maxCutoffMins: 60,
        morningArriveMins: 480,
        eveningDepartMins: 1050,
      },
    });
    expect(router.query_isochrone_with_access.mock.calls).toEqual([
      [0, 0, 506, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [0, 0, 476, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);

    // 3. Switching to evening at 18:00 (1080 + 4 = 1084) runs ONLY evening.
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 4,
        mode: "p90",
        trip: "evening",
        pinA: customPin,
        pinB: null,
        maxCutoffMins: 60,
        morningArriveMins: 480,
        eveningDepartMins: 1080,
      },
    });
    expect(router.query_isochrone_with_access.mock.calls).toHaveLength(3);
    expect(router.query_isochrone_with_access.mock.calls[2]).toEqual([
      0,
      1,
      1084,
      4,
      DEFAULT_WASM_NUM_DRAWS,
      42n,
      0,
      30,
    ]);

    // 4. Switching back to morning@08:00 hits its cache with zero queries.
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 6,
        mode: "p90",
        trip: "morning",
        pinA: customPin,
        pinB: null,
        maxCutoffMins: 60,
        morningArriveMins: 480,
        eveningDepartMins: 1080,
      },
    });
    expect(router.query_isochrone_with_access.mock.calls).toHaveLength(3);

    // 5. EXPLAIN_HEX forwards configured times for morning and evening.
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 7,
      h3Index: second,
      mode: "p90",
      trip: "morning",
      pinA: customPin,
      pinB: null,
      morningArriveMins: 480,
      eveningDepartMins: 1080,
    });
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 8,
      h3Index: second,
      mode: "p90",
      trip: "evening",
      pinA: customPin,
      pinB: null,
      morningArriveMins: 480,
      eveningDepartMins: 1080,
    });
    expect(router.explain_hex_with_access.mock.calls).toEqual([
      [1, 0, 0, 476, 1, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
      [1, 0, 1, 1084, 4, DEFAULT_WASM_NUM_DRAWS, 42n, 0, 30],
    ]);
    // Both explains hit the existing horizon caches.
    expect(router.query_isochrone_with_access.mock.calls).toHaveLength(3);
  });

  it("keeps DemoEngine travel times the same for non-default times", async () => {
    const messages: WorkerResponse[] = [];
    const demoEngine = new LondonDemoEngine();
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      demoEngine,
    });

    await handler({ type: "INIT", requestId: 1, config: {} });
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
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 3,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
        morningArriveMins: 510,
        eveningDepartMins: 1080,
      },
    });

    const defaultIso = messages[1];
    const nonDefaultIso = messages[2];
    expect(defaultIso?.type).toBe("ISOCHRONE_RESULT");
    expect(nonDefaultIso?.type).toBe("ISOCHRONE_RESULT");
    if (
      defaultIso?.type === "ISOCHRONE_RESULT" &&
      nonDefaultIso?.type === "ISOCHRONE_RESULT"
    ) {
      const defaultCells = defaultIso.payload.cells;
      const nonDefaultCells = nonDefaultIso.payload.cells;
      expect(defaultCells.length).toBeGreaterThan(0);
      expect(nonDefaultCells).toEqual(defaultCells);
    }

  });

  it("answers other requests between the searches for quick trips", async () => {
    const canaryWharfPin = hubToPinInput(getOfficeHub("canary_wharf"));
    const mins = [20, 20];
    const query = vi.fn((..._args: unknown[]) => ({
      ...{ scheduled_mins: mins, p50_mins: mins, p90_mins: mins },
      num_hexes: 2,
    }));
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
      query_isochrone_with_access: query,
      explain_hex_with_access: vi.fn(),
    };
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => makeMockBundle(),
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
    expect(messages[0]).toMatchObject({ engineSource: "wasm" });
    const time = (requestId: number, ...added: PinInput[]) =>
      handler({
        ...{ type: "QUICK_TRIPS", requestId, h3Indexes: [first] },
        ...{ accessMode: "walk", maxAccessMins: 30, includeBuses: false },
        places: [
          { ...kingsCrossPin, label: "One" },
          { ...canaryWharfPin, label: "Two" },
          ...added,
        ],
      });
    const map = {
      type: "COMPUTE_ISOCHRONE",
      payload: {
        ...({ requestId: 3, mode: "p90", trip: "morning" } as const),
        ...{ pinA: kingsCrossPin, pinB: null, maxCutoffMins: 60 },
      },
    } as const;

    const replaced = time(2);
    expect(query).toHaveBeenCalledTimes(1);
    await handler(map);
    expect(messages.map(({ type }) => type)).toEqual([
      "INIT_READY",
      "ISOCHRONE_RESULT",
    ]);
    // Stop timing for a request that a newer one replaces.
    const latest = time(4);
    await Promise.all([replaced, latest]);
    expect(messages.slice(2)).toMatchObject([
      { type: "QUICK_TRIPS_RESULT", requestId: 4 },
    ]);

    // Search only for a new place. This router keeps no searches, so the
    // answer runs that one again.
    query.mockClear();
    const [lat, lng] = cellToLatLng(first);
    await time(5, { lat, lng, label: "Three" });
    expect(query).toHaveBeenCalledTimes(2);

    // Stop too when the speed changes and changes back, which replaces the
    // engine in use.
    messages.length = 0;
    const [farLat, farLng] = cellToLatLng(second);
    const stale = time(6, { lat: farLat, lng: farLng, label: "Four" });
    for (const walkSpeed of ["slower", "normal"] as const) {
      await handler({ type: "SET_WALK_SPEED", walkSpeed });
      await handler(map);
    }
    await stale;
    expect(messages.map(({ type }) => type)).toEqual([
      "ISOCHRONE_RESULT",
      "ISOCHRONE_RESULT",
    ]);
  });

  /** Start real data where each search takes as long as `getMins` says. */
  async function setupByTime(
    getMins: (stop: number, time: number) => number,
  ) {
    const query = vi.fn((...args: unknown[]) => {
      const mins = getMins(args[0] as number, args[2] as number);
      return {
        num_hexes: 2,
        scheduled_mins: [mins, 65535],
        p50_mins: [mins + 5, 65535],
        p90_mins: [mins + 20, 65535],
      };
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
      query_isochrone_with_access: query,
      explain_hex_with_access: () => ({
        ...{ hex_index: 0n, h3_index: BigInt(`0x${first}`), legs: [] },
        ...{ scheduled_mins: 30, p50_mins: 35, p90_mins: 50 },
      }),
    };
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => ({
        ...makeMockBundle(),
        // Run a morning and an evening trip for people who allow high-speed
        // trains (16 and 64) and for those who don't (1 and 4).
        timetableBytes: await readGoldenTimetable([1 | 16, 4 | 64]),
      }),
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
    expect(messages.splice(0)).toMatchObject([{ engineSource: "wasm" }]);
    return { handler, messages, query };
  }

  it("keeps timing an open area while the page tries another limit", async () => {
    const { handler, messages } = await setupByTime(() => 45);
    const request = {
      ...({ mode: "p90", trip: "morning", accessMode: "walk" } as const),
      ...{ pinA: kingsCrossPin, pinB: null, maxAccessMins: 20 },
      ...{ includeBuses: false },
    };
    const mapAfterTiming = async (isTrial: boolean) => {
      const timing = handler({
        ...{ type: "COMMUTE_BY_TIME", requestId: 2, h3Index: first, request },
      });
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: { ...request, requestId: 3, maxCutoffMins: 90, isTrial },
      });
      await timing;
      return messages.splice(0).map(({ type }) => type);
    };
    expect(await mapAfterTiming(false)).toEqual(["ISOCHRONE_RESULT"]);
    expect(await mapAfterTiming(true)).toEqual([
      "ISOCHRONE_RESULT",
      "COMMUTE_BY_TIME_RESULT",
    ]);
  });

  it("charts the Scheduled time that the map shows for each time on offer", async () => {
    // Make each workplace the longer commute at some of the times.
    const { handler, messages, query } = await setupByTime((stop, time) =>
      time === 480 && stop === 0 ? 65535 : stop ? (time % 60) + 20 : 45,
    );
    const pinA = { ...kingsCrossPin, officeWalkMins: 7 };
    const canaryWharf = hubToPinInput(getOfficeHub("canary_wharf"));
    for (const [trip, pinB, includeHighSpeed, mask] of [
      ["morning", null, false, 1],
      ["morning", canaryWharf, true, 16],
      ["evening", canaryWharf, false, 4],
    ] as const) {
      const request = {
        ...({ mode: "p90", accessMode: "walk", maxChanges: 1 } as const),
        ...{ trip, pinA, pinB, includeBuses: false },
        ...{ includeHighSpeed, maxAccessMins: 20 },
      };
      await handler({
        ...{ type: "COMMUTE_BY_TIME", requestId: 2, h3Index: first, request },
      });
      const charted = messages.pop();
      const searches = query.mock.calls.splice(0);
      const shown: unknown[] = [];
      for (const time of COMMUTE_TIME_OPTIONS[trip]) {
        await handler({
          type: "COMPUTE_ISOCHRONE",
          payload: {
            ...{ ...request, requestId: 3, maxCutoffMins: 90 },
            ...{ morningArriveMins: time, eveningDepartMins: time },
          },
        });
        const answer = messages.pop();
        if (answer?.type !== "ISOCHRONE_RESULT") throw new Error("No map.");
        const cell = answer.payload.cells.find((c) => c.h3Index === first);
        shown.push(cell?.scheduledMins ?? null);
      }
      expect(charted).toEqual({
        ...{ type: "COMMUTE_BY_TIME_RESULT", requestId: 2, times: shown },
        // The golden timetable's last evening train starts at 16:41.
        edgeMins: trip === "morning" ? 360 : 1001,
      });
      expect(new Set(shown).size).toBeGreaterThan(2);
      expect(shown.includes(null)).toBe(trip === "morning" && pinB !== null);
      // Ask the same as the map does, except for the simulated days.
      const withoutDays = (args: unknown[]) => args.filter((_, i) => i !== 4);
      expect(searches.map(withoutDays)).toEqual(
        query.mock.calls.splice(0).map(withoutDays),
      );
      expect(new Set(searches.map((args) => args[3]))).toEqual(new Set([mask]));
      expect(new Set(searches.map((args) => args[4]))).toEqual(new Set([0]));
    }
  });

  it("stops an unfinished chart for another area, a new map or a new speed", async () => {
    const { handler, messages, query } = await setupByTime(() => 30);
    const request = {
      ...({ mode: "p90", trip: "morning", accessMode: "walk" } as const),
      ...{ pinA: kingsCrossPin, pinB: null, includeBuses: false },
      ...{ maxAccessMins: 30 },
    };
    const chart = (requestId: number) =>
      handler({
        ...{ type: "COMMUTE_BY_TIME", requestId, h3Index: first, request },
      });
    const replaced = chart(2);
    expect(query).toHaveBeenCalledTimes(1);
    await Promise.all([replaced, chart(3)]);
    expect(messages).toMatchObject([{ requestId: 3 }]);
    expect(query).toHaveBeenCalledTimes(1 + 11);

    messages.length = 0;
    query.mockClear();
    const old = chart(4);
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...request, requestId: 5, maxCutoffMins: 60 },
    });
    await old;
    expect(messages.map(({ type }) => type)).toEqual(["ISOCHRONE_RESULT"]);
    expect(query).toHaveBeenCalledTimes(2);

    // Only a map or another chart makes a chart out of date, so an area's
    // details must stop it by replacing the engine for the new speed.
    messages.length = 0;
    const slow = chart(8);
    await handler({ type: "SET_WALK_SPEED", walkSpeed: "slower" });
    await handler({ type: "EXPLAIN_HEX", requestId: 9, h3Index: first, ...request });
    await slow;
    expect(messages.map(({ type }) => type)).toEqual(["EXPLAIN_RESULT"]);

    // Let other work in between two workplaces too, not only between times.
    query.mockClear();
    const pinB = hubToPinInput(getOfficeHub("canary_wharf"));
    const both = handler({
      ...{ type: "COMMUTE_BY_TIME", requestId: 6, h3Index: first },
      request: { ...request, pinB },
    });
    expect(query).toHaveBeenCalledTimes(1);
    await Promise.all([both, chart(7)]);
    expect(query).toHaveBeenCalledTimes(1 + 11);
  });

  it("has no chart for the demo network", async () => {
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
    });
    await handler({ type: "INIT", requestId: 1, config: {} });
    await handler({
      ...{ type: "COMMUTE_BY_TIME", requestId: 2, h3Index: first },
      request: { mode: "p90", trip: "morning", pinA: kingsCrossPin, pinB: null },
    });
    expect(messages.at(-1)).toMatchObject({ type: "ERROR", requestId: 2 });
  });

  it("passes a limit on changes to every commute query, but not to quick trips", async () => {
    const canaryWharfPin = hubToPinInput(getOfficeHub("canary_wharf"));
    const times = (mins: number) => ({
      num_hexes: 2,
      scheduled_mins: [mins, mins],
      p50_mins: [mins, mins],
      p90_mins: [mins, mins],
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
      // Take the limit from the last argument, which is absent for Any.
      query_isochrone_with_access: vi.fn((...args: unknown[]) =>
        times(args.length === 8 ? 30 : 60 - 10 * (args[8] as number)),
      ),
      explain_hex_with_access: vi.fn((...args: unknown[]) => ({
        hex_index: BigInt(args[0] as number),
        h3_index: BigInt("0x" + first),
        scheduled_mins: 65535,
        p50_mins: 65535,
        p90_mins: 65535,
        legs: [],
      })),
    };
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => makeMockBundle(),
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
    const query = router.query_isochrone_with_access;
    const limits = () =>
      query.mock.calls.splice(0).map((args) => args[8] ?? "none");

    // Route again for each limit, and take the times from that route.
    for (const [maxChanges, mins] of [
      [null, 30],
      [0, 60],
      [1, 50],
    ] as const) {
      await handler({
        type: "COMPUTE_ISOCHRONE",
        payload: {
          ...{ requestId: 2, mode: "p90", trip: "morning", maxChanges },
          ...{ pinA: kingsCrossPin, pinB: null, maxCutoffMins: 60 },
        },
      });
      const limit = maxChanges ?? "none";
      expect(limits()).toEqual([limit]);
      expect(messages.at(-1)).toMatchObject({
        payload: { cells: [{ p90Mins: mins }, {}] },
      });
    }

    for (const [maxChanges, driver] of [
      [1, "a route with up to 1 change"],
      [0, "a direct route"],
    ] as const) {
      await handler({
        ...{ type: "EXPLAIN_HEX", requestId: 3, h3Index: first },
        ...{ mode: "p90", trip: "morning", maxChanges },
        ...{ pinA: kingsCrossPin, pinB: null },
        quickTripPlaces: [kingsCrossPin],
      });
      expect(router.explain_hex_with_access.mock.lastCall!.at(-1)).toBe(
        maxChanges,
      );
      expect(messages.at(-1)).toMatchObject({
        explanation: {
          degradationDriver: `No station within your 30-minute walk limit has ${driver}.`,
        },
      });
      await handler({
        ...{ type: "QUICK_TRIPS", requestId: 4, h3Indexes: [first] },
        ...{ accessMode: "walk", maxAccessMins: 30, includeBuses: true },
        places: [kingsCrossPin],
      });
    }
    // The first area times the quick trips, which have no limit, and reuses
    // the map's times. Only the new limit then needs new times. The router
    // keeps the first search, so asking for it twice costs nothing.
    expect(limits()).toEqual(["none", "none", 0]);

    // Limit the commute to each of two workplaces.
    const both = {
      mode: "p90",
      trip: "morning",
      maxChanges: 1,
      pinA: kingsCrossPin,
      pinB: canaryWharfPin,
    } as const;
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...both, requestId: 4, maxCutoffMins: 60 },
    });
    expect(
      query.mock.calls.map((args) => [args[0], args[8]]).sort(),
    ).toEqual([
      [0, 1],
      [1, 1],
    ]);
    router.explain_hex_with_access.mockClear();
    await handler({
      ...both,
      type: "EXPLAIN_HEX",
      requestId: 5,
      h3Index: first,
    });
    expect(
      router.explain_hex_with_access.mock.calls
        .map((args) => [args[1], args[9]])
        .sort(),
    ).toEqual([
      [0, 1],
      [1, 1],
    ]);
  });
});
