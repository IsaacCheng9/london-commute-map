// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_RENT_UNCAPPED_GBP } from "../src/map/hexLayer";
import {
  createComparisonPanel,
  type ComparisonPanelViewState,
} from "../src/ui/comparison/panel";
import { notes } from "../src/ui/figureInfo";
import { TestCard as HexInspectorCard, readFact, readNote } from "./areaCard";
import { formatFrequency, getTiming, setRideSource } from "../src/ui/trainFrequency";
import {
  pickRide,
  type RidesRequest,
  type RideTimingArgs,
} from "../src/worker/rideTiming";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import type { RemoteSnapshotBundle } from "../src/worker/snapshotClient";
import {
  DEFAULT_COMMUTE_TIMES,
  getOfficeHub,
  hubToPinInput,
  type MaxChanges,
  type PinInput,
  type WeekdayTrip,
  type HexExplanation,
  type WorkerRequest,
  type WorkerResponse,
} from "../src/worker/types";
import { WasmEngine } from "../src/worker/wasmEngine";
import {
  RouterWorkerClient,
  type WorkerPortLike,
} from "../src/worker/workerClient";

const UNKNOWN = 65535;
const far = "89195da6807ffff";
/** Half an hour's walk from King's Cross. */
const near = "89194ad329bffff";

/** Ask about made-up rides, numbered by where they board. */
function makeRequest(...from: (string | undefined)[]): RidesRequest {
  return {
    numStops: 3,
    rides: from.map((name, i) => ({
      ...(name ? { from: name } : {}),
      args: [
        i,
        9,
        500,
        540,
        1,
        3,
        new Uint16Array(),
        new Uint8Array(),
        undefined,
        0,
        30,
      ],
    })),
  };
}

describe("formatFrequency", () => {
  it.each([
    [2, [30, 30, 30], "Every 30 min"],
    [60, [1, 1, 1], "Every 1 min"],
    [20, [2, 4, 3], "Every 2\u20134 min"],
    [7, [10, 8, 9], "Every 8\u201310 min"],
    // Within a quarter of the average, then just outside it.
    [4, [15, 14, 16], "About every 15 min"],
    [2, [25, 35], "About every 30 min"],
    [4, [10, 16, 16], "4 an hour, up to 16 min apart"],
    [4, [12, 12, 20], "4 an hour, up to 20 min apart"],
    // A pair of trains together, then a long wait, is not every 15 minutes.
    [4, [3, 27, 3, 27], "4 an hour, up to 27 min apart"],
    [6, [20, 7, 3, 20, 7, 3], "6 an hour, up to 20 min apart"],
    [0, [75], "Every 75 min"],
    [0, [50, 100], "Up to 100 min apart"],
  ])("writes %i an hour with gaps of %j as %s", (perHour, gapsMins, text) => {
    expect(formatFrequency({ perHour, gapsMins })).toBe(text);
  });
});

describe("pickRide", () => {
  const pick = (...figures: number[][]) =>
    pickRide(makeRequest(...figures.map((_, i) => `Stop ${i}`)), figures);

  it("picks the ride that costs the most time to miss", () => {
    expect(pick([12, 20, 3, 3], [27, 2, 20, 20], [15, 1, 60])).toEqual({
      from: "Stop 1",
      perHour: 2,
      gapsMins: [20, 20],
      minsLost: 27,
    });
    // Missing the Tube means missing the half-hourly train after it.
    expect(pick([30, 20, 3], [30, 2, 30])?.from).toBe("Stop 1");
    expect(pick([30, 2, 30], [30, 20, 3])?.from).toBe("Stop 0");
  });

  it("picks the longest gap if no ride costs over 10 minutes", () => {
    // Hatfield to Bank, with a bus that costs more to miss than the train.
    expect(pick([4, 2, 30, 30], [7, 12, 1, 8])?.from).toBe("Stop 0");
    expect(pick([4, 2, 30, 30], [10, 12, 1, 8])?.from).toBe("Stop 0");
    expect(pick([4, 2, 30, 30], [11, 12, 1, 8])?.from).toBe("Stop 1");
    expect(pick([5, 6, 10], [5, 6, 10])?.from).toBe("Stop 0");
  });

  it("never passes an unknown figure off as a small one", () => {
    expect(pick([20, 20, 3], [UNKNOWN, 2, 30])).toEqual({
      from: "Stop 1",
      perHour: 2,
      gapsMins: [30],
      minsLost: null,
    });
    // Say nothing if the ride that matters most has no known gaps.
    expect(pick([4, 20, 3], [27])).toBeNull();
    expect(pick([27, 2, 30], [27])).toBeNull();
    expect(pick([4, 20, 3], [UNKNOWN])).toBeNull();
    expect(pick([4, 20, 3], [])).toBeNull();
    expect(pick([4])).toBeNull();
    expect(pick()).toBeNull();
    // Missing the last Tube before 10:00 is known to cost little.
    expect(pick([8, 2, 30], [2])?.from).toBe("Stop 0");
  });
});

/** Build an engine with a train, then a Tube, from each area. */
function makeEngine(numStops = 3) {
  const hexes = [far, near];
  const leg = (
    kind: "Transit" | "Walk",
    from: [number, string],
    to: [number, string],
    departure: number,
  ) => ({
    kind,
    route_name: "Ride",
    mode: "Tube" as const,
    from_stop_id: from[0],
    from_stop_name: from[1],
    to_stop_id: to[0],
    to_stop_name: to[1],
    duration_mins: 10,
    departure_mins: departure,
    p_cancel_bps: 0,
    p90_delay_s: 0,
  });
  const all = (mins: number) => hexes.map(() => mins);
  const router = {
    num_stops: () => numStops,
    num_hexes: () => hexes.length,
    stop_name: (id: number) =>
      ["Canary Wharf", "King's Cross St. Pancras", "Home"][id],
    load_cycles: () => {},
    has_cycles: () => false,
    hex_h3_indices_for_access: () =>
      BigUint64Array.from(hexes, (hex) => BigInt(`0x${hex}`)),
    query_isochrone_with_access: vi.fn(() => ({
      num_hexes: hexes.length,
      scheduled_mins: all(40),
      p50_mins: all(42),
      p90_mins: all(50),
    })),
    explain_hex_with_access: (hex: number, stop: number) => ({
      hex_index: BigInt(hex),
      h3_index: BigInt(`0x${hexes[hex]!}`),
      best_station_name: "Home",
      walk_mins: 5,
      departure_mins: 476 + stop,
      scheduled_mins: 40,
      p50_mins: 42,
      p90_mins: 50,
      legs: [
        leg("Transit", [2, "Home"], [5, "Hub (Rail)"], 480 + stop),
        leg("Walk", [5, "Hub (Rail)"], [6, "Hub (Victoria)"], 0),
        leg("Transit", [6, "Hub (Victoria)"], [stop, "Work"], 500 + stop),
      ],
    }),
    ride_timing: vi.fn((..._args: RideTimingArgs) =>
      Uint16Array.of(numStops, 2, 30),
    ) as unknown as (...args: RideTimingArgs) => ArrayLike<number>,
  };
  const none = new Uint16Array(0);
  const bundle = {
    manifest: {
      schemaVersion: 1,
      snapshotId: "test",
      builtAtUtc: "2026-12-29T00:00:00Z",
      modes: ["Tube"],
      coverageNote: "Test",
      stations: 3,
      hexes: 2,
      delayProfiles: 1,
      hasBuses: true,
    },
    timetable: { numStops },
    delays: { numProfiles: 1 },
    walks: {
      header: { numHexes: hexes.length, numStations: 3, numEdges: 2 },
      hexH3Indices: hexes,
      stationEdgeOffsets: Uint32Array.of(0, 0, 0, 2),
      edgeHexIds: Uint16Array.of(0, 1),
      edgeWalkMins: Uint8Array.of(5, 5),
    },
    rents: {
      header: { numHexes: 0 },
      hexH3Indices: [],
      medianRentGbp: none,
      medianRent1BedGbp: none,
      medianRent2BedGbp: none,
      medianRent3BedGbp: none,
      medianPriceKGbp: none,
      priceSalesCount: none,
      lastSoldDays: none,
    },
  } as unknown as RemoteSnapshotBundle;
  return { router, bundle };
}

describe("rides that area details ask about", () => {
  const kingsCross = hubToPinInput(getOfficeHub("kings_cross"));
  const canaryWharf = hubToPinInput(getOfficeHub("canary_wharf"));

  function explain(
    {
      h3Index = far,
      trip = "morning" as WeekdayTrip,
      pinB = null as PinInput | null,
      maxChanges = null as MaxChanges,
      officeWalkMins = 2,
    } = {},
    { router, bundle } = makeEngine(),
  ) {
    const engine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      } as unknown as ConstructorParameters<typeof WasmEngine>[0],
      bundle,
    );
    vi.spyOn(
      engine as unknown as { describePassedStops: () => object },
      "describePassedStops",
    ).mockReturnValue({ viaStops: [] });
    return engine.explainHex(
      h3Index,
      "scheduled",
      trip,
      { ...kingsCross, officeWalkMins },
      pinB,
      undefined,
      "walk",
      30,
      [],
      maxChanges,
    ).ridesRequest;
  }

  it("lists each ride to work, with the changes left after it", () => {
    const { numStops, rides } = explain()!;
    expect(numStops).toBe(3);
    expect(rides).toHaveLength(2);
    // Name only where to change, as the first and last stations are known.
    expect(rides.map(({ from, to }) => [from, to])).toEqual([
      [undefined, "Hub"],
      ["Hub", undefined],
    ]);
    const [stops, walks] = [rides[0]!.args[6], rides[0]!.args[7]];
    expect([...stops]).toEqual([1]);
    expect([...walks]).toEqual([2]);
    // Leave at 07:57 and take 40 minutes, then walk to the workplace.
    const arrival = 477 + 40 + 2;
    expect(rides.map(({ args }) => args)).toEqual([
      [2, 5, 481, arrival, 1, 3, stops, walks, undefined, 0, 30],
      [6, 1, 501, arrival, 1, 2, stops, walks, undefined, 0, 30],
    ]);
    expect(
      explain({ maxChanges: 1 })!.rides.map(({ args }) => args[5]),
    ).toEqual([1, 0]);
  });

  it("ends an evening journey at the area instead", () => {
    const { rides } = explain({ trip: "evening" })!;
    // Leave the station at 07:57 after the walk, which counts only once.
    expect(rides.map(({ args }) => [args[3], args[4], args[8]])).toEqual([
      [517, 4, 0],
      [517, 4, 0],
    ]);
  });

  it("ends a journey in the car only if it started with one", () => {
    const limits = (["walk", "drive"] as const).map((way) => {
      const { router, bundle } = makeEngine();
      const explained = router.explain_hex_with_access;
      const withDrives = {
        ...router,
        load_drives: () => undefined,
        // Number areas the other way round with drives, as each mix has its own
        // numbers.
        hex_h3_indices_for_access: (code: number) => {
          const ids = router.hex_h3_indices_for_access();
          return code === 3 ? ids.reverse() : ids;
        },
        explain_hex_with_access: (hex: number, stop: number) => ({
          ...explained(1 - hex, stop),
          hex_index: BigInt(hex),
          access_mode: way,
        }),
      };
      const engine = new WasmEngine(
        {
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => withDrives },
        } as unknown as ConstructorParameters<typeof WasmEngine>[0],
        bundle,
      );
      vi.spyOn(
        engine as unknown as { describePassedStops: () => object },
        "describePassedStops",
      ).mockReturnValue({ viaStops: [] });
      engine.addDrives({ bytes: new Uint8Array(), snapshot: bundle.walks }, engine);
      const { ridesRequest } = engine.explainHex(
        ...([far, "scheduled", "evening", kingsCross, null] as const),
        ...([undefined, "walk,drive", 20] as const),
      );
      return ridesRequest!.rides[0]!.args.slice(-3);
    });
    // Go home on foot (0), or by either way (3), to that mix's own area number.
    expect(limits).toEqual([[0, 0, 20], [1, 3, 20]]);
  });

  it("marks whose commute a ride belongs to", () => {
    const { rides } = explain({ pinB: canaryWharf })!;
    expect(rides.map(({ workplace, args }) => [workplace, args[2]])).toEqual([
      ["A", 481],
      ["A", 501],
      ["B", 480],
      ["B", 500],
    ]);
  });

  it("asks nothing about a walk, or of an older engine", () => {
    expect(explain({ h3Index: near, officeWalkMins: 0 })).toBeUndefined();
    const older = makeEngine();
    delete (older.router as { ride_timing?: unknown }).ride_timing;
    expect(explain({}, older)).toBeUndefined();
  });

  it("finishes an area's rides before more quick trips", async () => {
    const { router, bundle } = makeEngine();
    const order: string[] = [];
    const search = router.query_isochrone_with_access;
    const original = search.getMockImplementation()!;
    search.mockImplementation(() => {
      order.push("search");
      return original();
    });
    const { args } = makeRequest(undefined).rides[0]!;
    let asked = 0;
    const ask = () => {
      asked += 1;
      void handle({ type: "RIDE_TIMING", requestId: asked, numStops: 3, args });
    };
    const handle = createRouterWorkerHandler({
      postMessage: ({ type }) => {
        if (type !== "RIDE_TIMING_RESULT") return;
        order.push("ride");
        // The page takes a moment to ask about the next ride.
        if (asked < 3) setTimeout(ask, 5);
      },
      loadSnapshots: async () => bundle,
      loadBusSnapshots: () => Promise.reject(new Error("No buses")),
      importWasm: async () =>
        ({
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router },
        }) as never,
    });
    await handle({
      type: "INIT",
      requestId: 0,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });
    order.length = 0;
    const trips = handle({
      type: "QUICK_TRIPS",
      requestId: 9,
      h3Indexes: [far],
      places: [kingsCross, canaryWharf],
      accessMode: "walk",
      maxAccessMins: 30,
      includeBuses: false,
    });
    ask();
    await trips;
    expect(order.join(" ")).toMatch(/^search ride ride ride search/);
  });

  it("answers from the timetable that the journey came from", async () => {
    const rail = makeEngine(3);
    const bus = makeEngine(4);
    const messages: WorkerResponse[] = [];
    const handle = createRouterWorkerHandler({
      postMessage: (message) => messages.push(message),
      loadSnapshots: async () => rail.bundle,
      loadBusSnapshots: async () => bus.bundle,
      importWasm: async () =>
        ({
          default: async () => undefined,
          WasmRouter: {
            from_snapshots: vi
              .fn()
              .mockReturnValueOnce(rail.router)
              .mockReturnValueOnce(bus.router),
          },
        }) as never,
    });
    await handle({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });
    await vi.waitFor(() =>
      expect(messages.some(({ type }) => type === "BUSES_READY")).toBe(true),
    );
    const { args } = makeRequest(undefined).rides[0]!;
    for (const numStops of [3, 4, 5]) {
      await handle({
        type: "RIDE_TIMING",
        requestId: numStops,
        numStops,
        args,
      });
    }
    // Let the mock lose as many minutes as its timetable has stops.
    expect(messages.slice(-3)).toEqual([
      {
        type: "RIDE_TIMING_RESULT",
        requestId: 3,
        figures: Uint16Array.of(3, 2, 30),
      },
      {
        type: "RIDE_TIMING_RESULT",
        requestId: 4,
        figures: Uint16Array.of(4, 2, 30),
      },
      { type: "RIDE_TIMING_RESULT", requestId: 5, figures: [] },
    ]);
    expect(rail.router.ride_timing).toHaveBeenCalledExactlyOnceWith(...args);
  });
});

describe("RouterWorkerClient.timeRide", () => {
  it("answers each question, even with several at once or a failure", async () => {
    const sent: WorkerRequest[] = [];
    let reply = (_message: WorkerResponse) => {};
    const port = {
      postMessage: (message: WorkerRequest) => sent.push(message),
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        if (type === "message") reply = (data) => listener({ data });
      },
      terminate: () => {},
    } as unknown as WorkerPortLike;
    const client = new RouterWorkerClient(port);
    const asked = [0, 1, 2].map(() =>
      client.timeRide(3, makeRequest(undefined).rides[0]!.args),
    );
    const ids = sent.map((message) =>
      message.type === "RIDE_TIMING" ? message.requestId : -1,
    );
    const figures = [5, 2, 30];
    reply({ type: "RIDE_TIMING_RESULT", requestId: ids[1]!, figures });
    reply({ type: "ERROR", requestId: ids[0]!, message: "Broken" });
    expect(await Promise.all(asked.slice(0, 2))).toEqual([[], figures]);
    client.dispose();
    expect(await asked[2]).toEqual([]);
  });
});

describe("figures in the panels", () => {
  afterEach(() => {
    document.body.replaceChildren();
    setRideSource(async () => []);
  });

  const exp = {
    h3Index: far,
    bestStationName: "Hatfield",
    walkMins: 7,
    accessMode: "walk",
    scheduledMins: 32,
    p50Mins: 35,
    p90Mins: 44,
    medianRentGbp: null,
    medianRent1BedGbp: null,
    medianRent2BedGbp: null,
    medianRent3BedGbp: null,
    medianPriceKGbp: null,
    legs: [
      {
        routeName: "Great Northern",
        mode: "national_rail",
        fromStop: "Hatfield",
        toStop: "King's Cross St. Pancras",
        durationMins: 23,
        cancelRatePct: 0,
        p90DelayMins: 0,
      },
    ],
    degradationDriver: "",
    reliabilityNotice: "",
  } as unknown as HexExplanation;
  /** Make an area whose rides board at stop 0, then 1, and so on. */
  const asking = (
    ...places: Omit<RidesRequest["rides"][number], "args">[]
  ) => ({
    ...exp,
    ridesRequest: {
      numStops: 3,
      rides: (places.length > 0 ? places : [{}]).map((place, i) => ({
        ...place,
        args: makeRequest("", "", "").rides[i]!.args,
      })),
    },
  });
  const halfHourly = [27, 2, 30, 30];
  const uneven = [11, 6, 20, 7, 3];
  const tube = [2, 24, 2, 3];
  /** Let anything that is ready be drawn. */
  const settle = () => new Promise((resolve) => setTimeout(resolve));

  function openDetails(explanation: HexExplanation) {
    const container = document.createElement("aside");
    document.body.append(container);
    const card = new HexInspectorCard(container, () => {});
    const pin = {
      ...hubToPinInput(getOfficeHub("kings_cross")),
      snappedStationId: "1",
      snappedStationName: "King's Cross St. Pancras",
      snapWalkMins: 2,
    };
    let shown = explanation;
    const open = (area: HexExplanation) => {
      shown = area;
      const draw = () =>
        card.render(area, "scheduled", "morning", pin, null, "wasm");
      draw();
      const request = area.ridesRequest;
      if (!request) return;
      void getTiming(request, () => shown === area).then(() => {
        if (shown === area) draw();
      });
    };
    open(explanation);
    const find = (selector: string) => container.querySelector(selector)?.textContent;
    return {
      open,
      line: () => find('[data-section="journey"] .fold__frequency'),
      fact: () => readFact(container, "frequency"),
      note: () => readNote(container, "How often"),
      commute: () => find('[data-section="commute"] > summary > .fold__value'),
    };
  }

  it("fills a line that is kept for it in area details", async () => {
    const source = vi.fn(async () => halfHourly);
    setRideSource(source);
    const area = asking();
    const { open, line, fact, note, commute } = openDetails(area);
    expect([line(), fact(), commute()]).toEqual(["\u2026", ["\u2026"], ""]);
    await settle();
    expect(line()).toBe("Every 30 min \u00b7 27 min later if missed");
    expect(fact()).toEqual(["Every 30 min", "27 min later if missed"]);
    expect(commute()).toBe("Every 30 min");
    expect(note()).toBe(notes.frequency);
    // Drawing the same details again must neither ask nor add twice.
    open(area);
    await settle();
    expect(line()).toBe("Every 30 min \u00b7 27 min later if missed");
    expect(source).toHaveBeenCalledOnce();
  });

  it.each([
    [
      uneven,
      { to: "Hub" },
      "6 an hour, up to 20 min apart \u00b7 11 min later if missed \u00b7 to Hub",
    ],
    [
      [4, 2, 30],
      { from: "Hub", to: "Town" },
      "Every 30 min \u00b7 4 min later if missed \u00b7 from Hub to Town",
    ],
    [[UNKNOWN, 2, 30], {}, "Every 30 min"],
    [[0, 2, 30], {}, "Every 30 min"],
    [
      halfHourly,
      { workplace: "B" as const },
      "B: Every 30 min \u00b7 27 min later if missed",
    ],
    [tube, {}, "Every 2\u20133 min"],
    [tube, { from: "Hub" }, "Every 2\u20133 min \u00b7 from Hub"],
    // A frequent ride can still be the only way to catch the last fast train.
    [[11, 24, 2, 3], {}, "Every 2\u20133 min \u00b7 11 min later if missed"],
  ])("writes %j of %j in area details", async (figures, place, text) => {
    setRideSource(async () => figures);
    const { line } = openDetails(asking(place));
    await settle();
    expect(line()).toBe(text);
  });

  it("keeps a second line only for a ride that will have one", async () => {
    setRideSource(async () => tube);
    const [alone, named] = [openDetails(asking()), openDetails(asking({ to: "Hub" }))];
    expect([alone.fact(), named.fact()]).toEqual([["\u2026"], ["\u2026", "\u00a0"]]);
    await settle();
    expect([alone.fact(), named.fact()]).toEqual([
      ["Every 2\u20133 min"],
      ["Every 2\u20133 min", "To Hub"],
    ]);
  });

  it("leaves neither a line nor a note without figures", async () => {
    const source = vi.fn(async () => []);
    setRideSource(source);
    const { open, line, fact, commute } = openDetails(asking());
    await settle();
    expect([line(), fact(), commute()]).toEqual([undefined, undefined, ""]);
    open(exp);
    expect([line(), fact(), commute()]).toEqual([undefined, undefined, ""]);
    expect(source).toHaveBeenCalledOnce();
  });

  it("asks about one ride at a time, and stops for a newer area", async () => {
    const replies: (() => void)[] = [];
    setRideSource(
      (_, [board]) =>
        new Promise((resolve) =>
          replies.push(() => resolve(board === 1 ? halfHourly : tube)),
        ),
    );
    const places = [{ to: "Hub" }, { from: "Hub" }];
    const areas = [asking(...places, {}), asking(...places)] as const;
    const { open, line } = openDetails(areas[0]);
    await settle();
    expect(replies).toHaveLength(1);
    open(areas[1]);
    // Finish the ride being timed, then drop the other two.
    for (let i = 0; i < 3; i++) {
      await settle();
      expect(replies).toHaveLength(i + 1);
      replies[i]!();
    }
    await settle();
    expect(replies).toHaveLength(3);
    expect(line()).toBe(
      "Every 30 min \u00b7 27 min later if missed \u00b7 from Hub",
    );
    // Time the first area in full after going back to it.
    open(areas[0]);
    for (let i = 3; i < 6; i++) {
      await settle();
      replies[i]!();
    }
    await settle();
    expect(line()).toContain("Every 30 min");
  });

  it("shares an answer, and shows a known one without waiting", async () => {
    const source = vi.fn(async () => halfHourly);
    setRideSource(source);
    const area = asking();
    const cards = [openDetails(area), openDetails(area)] as const;
    await settle();
    expect(cards.map(({ line }) => line())).not.toContain("\u2026");
    expect(source).toHaveBeenCalledOnce();
    let finish = () => {};
    setRideSource(() => new Promise((resolve) => (finish = () => resolve([]))));
    cards[0].open(asking());
    cards[1].open(asking());
    cards[0].open(area);
    await settle();
    expect(cards[0].line()).toContain("Every 30 min");
    finish();
    await settle();
    finish();
    await settle();
  });

  function openComparison() {
    const root = document.createElement("aside");
    document.body.append(root);
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });
    const show = (
      explanations: HexExplanation[],
      engineSource = "wasm",
      open = true,
    ) => {
      const ids = explanations.map((_, i) => `8919${i}`);
      panel.update({
        comparedHexIds: ids,
        comparedExplanations: Object.fromEntries(
          explanations.map((value, i) => [
            ids[i]!,
            { ...value, h3Index: ids[i]! },
          ]),
        ),
        cells: [],
        open,
        activeMode: "scheduled",
        trip: "morning",
        times: DEFAULT_COMMUTE_TIMES,
        rentBedrooms: "1bed",
        maxRentGbp: MAX_RENT_UNCAPPED_GBP,
        coupleMode: false,
        pinALabel: "King's Cross",
        pinBLabel: null,
        selectedHexId: null,
        inspectorOpen: false,
        mapPickActive: false,
        loading: false,
        engineSource,
      } as unknown as ComparisonPanelViewState);
      return () =>
        [
          ...(root.querySelector<HTMLTableRowElement>(
            '[data-metric="frequency"]',
          )?.cells ?? []),
        ].map((cell) =>
          [
            ...cell.querySelectorAll(
              ".comparison-cell__value, .comparison-cell__sub",
            ),
          ].map((part) => part.textContent),
        );
    };
    return { panel, show };
  }

  it("compares how often trains run", async () => {
    const answers = [halfHourly, uneven, tube, []];
    setRideSource(async () => answers.shift()!);
    const { panel, show } = openComparison();
    const cells = show([
      asking(),
      asking({ workplace: "A", from: "Hub" }),
      asking(),
      asking(),
      exp,
    ]);
    await vi.waitFor(() =>
      expect(cells().slice(1)).toEqual([
        ["Every 30 min", "27 min later if missed"],
        [
          "A: 6 an hour",
          "up to 20 min apart \u00b7 11 min later if missed \u00b7 from Hub",
        ],
        ["Every 2\u20133 min"],
        ["Not known"],
        ["No trains"],
      ]),
    );
    // Leave the row out if no area has anything to say, and in the demo.
    expect(show([exp, exp])()).toEqual([]);
    expect(show([asking(), exp], "demo")()).toEqual([]);
    panel.dispose();
  });

  it("drops a column's old figure when its route changes", async () => {
    setRideSource(async () => halfHourly);
    const { panel, show } = openComparison();
    const cells = show([asking()]);
    await vi.waitFor(() => expect(cells()[1]![0]).toBe("Every 30 min"));

    // Change the route again while the first of its two rides is timed.
    const replies: (() => void)[] = [];
    setRideSource(
      () => new Promise((resolve) => replies.push(() => resolve(tube))),
    );
    const old = asking({ to: "Hub" }, { from: "Hub" });
    show([old]);
    await settle();
    expect(cells()[1]).toEqual(["\u2026"]);
    show([asking()]);
    replies[0]!();
    await settle();
    expect(cells()[1]).toEqual(["\u2026"]);
    // The second reply is for the new route, as the old one's was dropped.
    expect(replies).toHaveLength(2);
    // The old route has no answer, so going back to it must not show one.
    show([old]);
    expect(cells()[1]).toEqual(["\u2026"]);
    const latest = asking();
    show([latest]);
    replies[1]!();
    await settle();
    expect(cells()[1]).toEqual(["\u2026"]);
    expect(replies).toHaveLength(3);
    replies[2]!();
    await vi.waitFor(() => expect(cells()[1]).toEqual(["Every 2\u20133 min"]));
    panel.dispose();
  });

  it("times no more rides once the comparison closes", async () => {
    let answer = () => {};
    const source = vi.fn(
      () =>
        new Promise<typeof tube>((resolve) => (answer = () => resolve(tube))),
    );
    setRideSource(source);
    const { panel, show } = openComparison();
    const area = asking({ to: "Hub" }, { from: "Hub" });
    show([area]);
    await settle();
    expect(source).toHaveBeenCalledOnce();
    show([area], "wasm", false);
    answer();
    await settle();
    expect(source).toHaveBeenCalledOnce();
    panel.dispose();
  });
});
