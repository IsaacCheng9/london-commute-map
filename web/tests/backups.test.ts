import { cellToLatLng } from "h3-js";
import { describe, expect, it, vi } from "vitest";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import { nameService } from "../src/worker/services";
import type { RemoteSnapshotBundle } from "../src/worker/snapshotClient";
import { readGoldenTimetable } from "./goldenTimetable";
import {
  getOfficeHub,
  hubToPinInput,
  type AreaRoutesRequest,
  type WorkerRequest,
  type WorkerResponse,
} from "../src/worker/types";
import {
  RouterWorkerClient,
  SupersededRequestError,
} from "../src/worker/workerClient";

it.each([
  ["Victoria line to Brixton", "Victoria line"],
  ["District line to Edgware Road (Circle line)", "District line"],
  ["Hammersmith & City line to Barking", "Hammersmith & City line"],
  ["Elizabeth line to Heathrow Terminal 4", "Elizabeth line"],
  ["DLR to Bank DLR", "DLR"],
  ["Mildmay to Stratford", "Mildmay line"],
  ["Thameslink to West Hampstead Thameslink", "Thameslink"],
  ["Southeastern to Dartford", "Southeastern"],
  ["Southeastern High Speed to Ebbsfleet International", "Southeastern"],
  ["Great Northern to Moorgate", "Great Northern"],
  ["Tram to Wimbledon Tram", "Tram"],
  ["RB1 to Barking Riverside Pier", "RB1"],
  ["Bus 73", "Bus 73"],
])("knows that %s stops with %s", (route, service) => {
  expect(nameService(route)).toBe(service);
});

const ROUTES = [
  "Victoria line to Brixton",
  "Bus 73",
  "Victoria line to Walthamstow Central",
  "Thameslink to Luton",
];
const VICTORIA = [0, 2];
const BUS = [1];
const THAMESLINK = [3];
const home = "89194ad1683ffff";
const STOPS = [
  ...["King's Cross St. Pancras", "Canary Wharf", "Home", "Home DLR", "Home (H&C)"],
  ...["Euston", "Angel", "Bank", "Monument", "High Street (Bus)", "Home Lane"],
];
const [pinA, pinB] = ["kings_cross", "canary_wharf"].map((id) =>
  hubToPinInput(getOfficeHub(id)),
);
const request: AreaRoutesRequest = {
  ...{ mode: "p90", trip: "morning", pinA: pinA!, pinB: null },
  ...{ accessMode: "walk,cycle", maxAccessMins: 20, maxChanges: 1 },
  ...{ includeBuses: false, includeHighSpeed: true },
};

/** Minutes, then when to leave (or arrive back at the station) and the way. */
type Backup = readonly [
  ...[mins: number, departure?: number, way?: string],
  /** Extra minutes on a bad day. */
  lateMins?: number,
];

/** The same by another station, where its first train is, and its rides. */
type OtherWay = readonly [
  ...[name: string, backup: Backup, boards?: string],
  rides?: readonly string[],
];

/**
 * Start a worker with an engine that gives these routes, each taking 30 minutes
 * and leaving at 500, and these backups. A backup to work arrives at the same
 * time unless it says when it leaves. The masks say when the timetable's two
 * trips run, and so whether it has high-speed trains.
 */
async function startWorker(
  usual: Record<number, readonly string[]>,
  backups: Record<string, Backup>,
  {
    windowMasks = [1, 4],
    usualWay = "walk",
    others,
  }: {
    windowMasks?: readonly [number, number];
    usualWay?: string;
    others?: Record<number, readonly OtherWay[]>;
  } = {},
) {
  const timetableBytes = await readGoldenTimetable(windowMasks);
  const none = new Uint16Array();
  const explain = (
    [, stop, direction]: readonly [unknown, number, number],
    rides: readonly string[],
    [mins, departure_mins = 530 - mins, access_mode = "walk", late = 20]: Backup,
    station = "Home",
    boards = station,
  ) => ({
    ...{ hex_index: 0n, h3_index: BigInt(`0x${home}`), walk_mins: 5 },
    ...{ best_station_name: station, access_mode, departure_mins },
    ...{ scheduled_mins: mins, p50_mins: mins + 5, p90_mins: mins + late },
    legs: rides.map((route_name, i) => ({
      ...{ kind: "Transit", route_name, departure_mins: 505 },
      mode: route_name.startsWith("Bus") ? "Bus" : "Tube",
      ...{ from_stop_id: 2, to_stop_id: stop },
      // Change at Euston to any second ride.
      from_stop_name: direction === 1 ? STOPS[stop] : i > 0 ? "Euston" : boards,
      to_stop_name: direction === 1 ? boards : STOPS[stop],
      ...{ duration_mins: mins, p_cancel_bps: 0, p90_delay_s: 0 },
    })),
  });
  type Trip = readonly [unknown, number, number];
  const explainUsual = (...args: Trip) =>
    explain(args, usual[args[1]]!, [30, 500, usualWay]);
  const explainWithout = vi.fn((...args: [...Trip, ...unknown[]]) => {
    const backup = backups[(args[8] as Uint16Array).join()]!;
    const rides = backup[0] === 65535 ? [] : ["Northern line to Bank"];
    return explain([args[0], args[1], args[2]], rides, backup);
  });
  // Give the first station outside the list, as the engine gives the best.
  const explainOther = vi.fn((...args: [...Trip, ...unknown[]]) => {
    const trip = [args[0], args[1], args[2]] as const;
    const leftOut = [...(args[10] as Uint16Array)].map((id) => STOPS[id]);
    const other = others![args[1]]!.find(([name]) => !leftOut.includes(name));
    if (!other) return explain(trip, [], [65535]);
    const [name, backup, boards, rides = ["Northern line to Bank"]] = other;
    return explain(trip, rides, backup, name, boards);
  });
  const messages: WorkerResponse[] = [];
  let finishPlaces = () => {};
  const handle = createRouterWorkerHandler({
    postMessage: (message) => messages.push(message),
    loadPlaces: () =>
      new Promise((resolve) => {
        finishPlaces = () => resolve(() => ({}));
      }),
    loadSnapshots: async () =>
      ({
        timetableBytes,
        walksBytes: new Uint8Array(64),
        walks: {
          header: { numHexes: 1, numStations: 1, numEdges: 1 },
          hexH3Indices: [home],
          stationEdgeOffsets: Uint32Array.of(0, 1),
          edgeHexIds: Uint16Array.of(0),
          edgeWalkMins: Uint8Array.of(5),
        },
        rents: {
          ...{ header: { numHexes: 0 }, hexH3Indices: [], medianRentGbp: none },
          ...{ medianRent1BedGbp: none, medianRent2BedGbp: none },
          ...{ medianRent3BedGbp: none, medianPriceKGbp: none },
          ...{ priceSalesCount: none, lastSoldDays: none },
        },
      }) as unknown as RemoteSnapshotBundle,
    importWasm: async () => ({
      default: async () => undefined,
      WasmRouter: {
        from_snapshots: () => ({
          num_stops: () => STOPS.length,
          num_hexes: () => 1,
          stop_name: (stop: number) => STOPS[stop],
          load_walks: () => {},
          load_cycles: () => {},
          has_cycles: () => true,
          hex_h3_indices_for_access: () => [BigInt(`0x${home}`)],
          query_isochrone_with_access: () => ({
            ...{ num_hexes: 1, scheduled_mins: [30] },
            ...{ p50_mins: [35], p90_mins: [50] },
          }),
          explain_hex_with_access: explainUsual as never,
          route_names: () => ROUTES,
          explain_hex_without_routes: explainWithout as never,
          ...(others && { explain_hex_by_other_station: explainOther as never }),
        }),
      },
    }),
  });
  await handle({
    ...{ type: "INIT", requestId: 1 },
    config: { snapshotBaseUrl: "https://r2.example.test/v1" },
  });
  messages.length = 0;
  const ask = (requestId: number, changes: Partial<AreaRoutesRequest> = {}) =>
    handle({
      ...{ type: "BACKUPS", requestId, h3Index: home },
      request: { ...request, ...changes },
    });
  return { handle, ask, messages, explainWithout, explainOther, finishPlaces: () => finishPlaces() };
}

describe("the best journey by another station", () => {
  const TUBE = ["Victoria line to Brixton"];
  async function find(
    others: readonly OtherWay[] | undefined,
    changes: Partial<AreaRoutesRequest> = {},
    usual: readonly string[] = TUBE,
  ) {
    const worker = await startWorker(
      { 0: usual },
      { [VICTORIA.join()]: [30], [BUS.join()]: [30] },
      others && { others: { 0: others } },
    );
    await worker.ask(2, changes);
    const [message] = worker.messages;
    if (message?.type !== "BACKUPS_RESULT") throw new Error("No answer.");
    const { otherStation } = message.workplaces[0]!;
    return { ...worker, otherStation };
  }

  it("asks for the chosen kind of day, away from the main station and buses", async () => {
    const { otherStation, explainOther } = await find([["Euston", [34, 496, "cycle"]]]);
    // The usual journey takes 50 minutes on a bad day, and this one 54.
    expect(otherStation).toMatchObject({
      ...{ stationName: "Euston", accessMode: "cycle", mins: 34, dayMins: 54 },
      ...{ lossMins: 4, leaveArriveMins: [496, 530] },
    });
    const leftOut = ["Home", "Home DLR", "Home (H&C)", "High Street (Bus)"];
    expect(explainOther.mock.calls).toEqual([
      [
        ...[0, 0, 0, 540, 1, 100, 42n, 2, 20, 1],
        ...[Uint16Array.from(leftOut, (name) => STOPS.indexOf(name)), 2],
      ],
    ]);
  });

  it("keeps the arguments in order without a limit on changes", async () => {
    const { explainOther } = await find([], { maxChanges: null, mode: "p50" });
    expect(explainOther.mock.lastCall!.slice(7)).toEqual([
      ...[2, 20, undefined, expect.any(Uint16Array), 1],
    ]);
  });

  it.each<[string, "morning" | "evening", Backup, number | undefined]>([
    ["takes 10 minutes longer", "morning", [40, 490], 10],
    ["takes 11 minutes longer", "morning", [41, 489], undefined],
    ["leaves 10 minutes sooner", "morning", [32, 490], 10],
    ["leaves 11 minutes sooner", "morning", [32, 489], undefined],
    ["costs nothing", "morning", [30, 500], 0],
    // The usual journey takes 20 minutes more on a bad day, which is on show.
    ["takes 11 longer on a bad day", "morning", [32, 498, "walk", 29], undefined],
    ["takes 5 longer on a bad day", "morning", [45, 495, "walk", 10], 5],
    ["gets home 10 minutes later", "evening", [32, 508], 10],
    ["gets home 11 minutes later", "evening", [32, 509], undefined],
  ])("judges one that %s in the %s", async (_, trip, backup, lossMins) => {
    const { otherStation } = await find([["Euston", backup]], { trip });
    expect(otherStation?.lossMins).toBe(lossMins);
  });

  it("looks past one that leaves too soon, or walks on to the same trains", async () => {
    for (const first of [
      ["Euston", [31, 480]],
      ["Euston", [31], "Home (H&C)"],
    ] as const) {
      const { otherStation } = await find([first, ["Angel", [35]]]);
      expect(otherStation).toMatchObject({ stationName: "Angel", lossMins: 5 });
    }
  });

  it("goes by the station that a bus takes people to", async () => {
    const some: readonly OtherWay[] = [["Euston", [31]], ["Home Lane", [32]]];
    const { otherStation } = await find(some, {}, ["Bus 73", ...TUBE]);
    expect(otherStation).toMatchObject({ stationName: "Home Lane" });
  });

  it("looks past both places that a usual journey by bus and train uses", async () => {
    // Its train is at Euston, as is the one that the bus from Bank goes to.
    const rides = ["Bus 73", ...TUBE];
    const some: readonly OtherWay[] = [
      ["Home DLR", [30]],
      ["Bank", [31], "Bank", rides],
      ["Angel", [33]],
    ];
    const { otherStation } = await find(some, {}, rides);
    expect(otherStation).toMatchObject({ stationName: "Angel" });
  });

  it("takes Bank and Monument as one place, but not Home and Home Lane", async () => {
    const some: readonly OtherWay[] = [["Home Lane", [31], "Home"], ["Bank", [32], "Monument"]];
    expect((await find(some)).otherStation).toMatchObject({ stationName: "Bank" });
  });

  const TRAIN = "Northern line to Bank";
  it.each<["morning" | "evening", string, OtherWay]>([
    ["morning", "another's train", ["Euston", [31], "Angel"]],
    ["evening", "another's train", ["Euston", [31], "Angel"]],
    ["morning", "another's train and then a bus", ["Euston", [31], "Angel", [TRAIN, "Bus 73"]]],
    ["morning", "a bus alone", ["Euston", [31], "Euston", ["Bus 73"]]],
    // The stand-in engine changes from this bus to a train at Euston.
    ["morning", "a bus to another's train", ["Bank", [31], "Bank", ["Bus 73", TRAIN]]],
    ["evening", "a bus from another's train", ["Euston", [31], "Bank", [TRAIN, "Bus 73"]]],
  ])("looks past a station only used, in the %s, for %s", async (trip, _, first) => {
    const { otherStation } = await find([first, ["Angel", [33]]], { trip });
    expect(otherStation).toMatchObject({ stationName: "Angel" });
  });

  it("still tries another platform in the same place as one that fails", async () => {
    const some: readonly OtherWay[] = [["Monument", [31, 480]], ["Bank", [36]], ["Angel", [37]]];
    const { otherStation } = await find(some);
    expect(otherStation).toMatchObject({ stationName: "Bank", lossMins: 6 });
  });

  it("looks past a walk to the workplace's own station, but not a walk all the way", async () => {
    const some: readonly OtherWay[] = [["Euston", [31], "Euston", []], ["Angel", [36]]];
    const { otherStation } = await find(some);
    expect(otherStation).toMatchObject({ stationName: "Angel", lossMins: 6 });

    // Put work just over 2 km away, for a walk between the two journeys' times.
    const [lat, lng] = cellToLatLng(home);
    const near = { ...pinA!, lat: lat + 0.021, lng };
    const changes = { pinA: near, mode: "scheduled", accessMode: "walk", maxAccessMins: 45 } as const;
    const onFoot = await find([["Angel", [40]]], changes);
    expect(onFoot.otherStation).toBeUndefined();
    expect(onFoot.explainOther).toHaveBeenCalledOnce();
    // Asking again can't help, even if work shares its name with a station.
    const named = await find([["Angel", [40]]], { ...changes, pinA: { ...near, label: "Euston" } });
    expect(named.otherStation).toBeUndefined();
  });

  it("finds nothing for a walk, with nothing in reach or with an older engine", async () => {
    expect((await find([["Euston", [31]]], {}, [])).otherStation).toBeUndefined();
    expect((await find([])).otherStation).toBeUndefined();
    expect((await find(undefined)).otherStation).toBeUndefined();
  });

  it("answers for each workplace", async () => {
    const { ask, messages } = await startWorker(
      { 0: TUBE, 1: TUBE },
      { [VICTORIA.join()]: [30] },
      { others: { 0: [["Euston", [31]]], 1: [["Angel", [32]]] } },
    );
    await ask(2, { pinB: pinB! });
    expect(messages).toMatchObject([
      {
        workplaces: [
          { otherStation: { stationName: "Euston", lossMins: 1 } },
          { otherStation: { stationName: "Angel", lossMins: 2 } },
        ],
      },
    ]);
  });
});

describe("journeys without a service", () => {
  it("closes each service in turn, for each workplace's own journey", async () => {
    const { ask, messages, explainWithout } = await startWorker(
      { 0: ["Victoria line to Brixton", "Bus 73"], 1: ["Thameslink to Luton"] },
      { [VICTORIA.join()]: [41], [BUS.join()]: [35], [THAMESLINK.join()]: [65535] },
    );
    await ask(2, { pinB: pinB! });
    const leg = { mode: "tube", routeName: "Northern line to Bank" };
    const way = { stationName: "Home", walkMins: 5, accessMode: "walk" };
    expect(messages).toMatchObject([
      {
        ...{ type: "BACKUPS_RESULT", requestId: 2, edgeMins: 360 },
        workplaces: [
          {
            main: { mins: 30, leaveArriveMins: [500, 530], ...way },
            backups: [
              {
                ...{ service: "Victoria line", mins: 41, lossMins: 11, legs: [leg], ...way },
                leaveArriveMins: [489, 530],
              },
              { service: "Bus 73", mins: 35, legs: [leg], ...way },
            ],
          },
          {
            main: { mins: 30, legs: [{ routeName: "Thameslink to Luton" }] },
            // Nothing else gets there, so give no route.
            backups: [
              { service: "Thameslink", mins: null, lossMins: Infinity, legs: [] },
            ],
          },
        ],
      },
    ]);
    // Search as the map does: to work by 09:00 on a weekday morning, on foot
    // or by bike for up to 20 minutes, with one change.
    expect(explainWithout.mock.calls).toEqual(
      [
        [0, VICTORIA],
        [0, BUS],
        [1, THAMESLINK],
      ].map(([stop, closed]) => [
        ...[0, stop, 0, 540, 1, 2, 20, 1],
        Uint16Array.from(closed as number[]),
      ]),
    );
  });

  it.each([
    ["morning", true, [0, 540, 16], 360],
    ["morning", false, [0, 540, 1], 360],
    // The last evening train in this timetable leaves its first stop at 1001.
    ["evening", true, [1, 1050, 64], 1001],
    ["evening", false, [1, 1050, 4], 1001],
  ] as const)(
    "searches the %s, with high-speed trains: %s",
    async (trip, includeHighSpeed, search, edgeMins) => {
      const { ask, messages, explainWithout } = await startWorker(
        { 0: ["Victoria line to Brixton"] },
        { [VICTORIA.join()]: [65535] },
        { windowMasks: [1 | 16, 4 | 64] },
      );
      await ask(2, { trip, includeHighSpeed });
      expect(explainWithout.mock.lastCall!.slice(2, 5)).toEqual(search);
      // Say where the timetable stops, as a missing backup may be beyond it.
      expect(messages).toMatchObject([
        { edgeMins, workplaces: [{ backups: [{ mins: null }] }] },
      ]);
    },
  );

  it("shows a backup by car that costs nothing only to people who didn't drive", async () => {
    for (const usualWay of ["walk", "drive"]) {
      const { ask, messages } = await startWorker(
        { 0: ["Victoria line to Brixton"] },
        { [VICTORIA.join()]: [30, 500, "drive"] },
        { usualWay },
      );
      await ask(2);
      const backups = usualWay === "walk" ? [{ accessMode: "drive" }] : [];
      expect(messages).toMatchObject([
        { workplaces: [{ main: { accessMode: usualWay }, backups }] },
      ]);
    }
  });

  // The usual journey takes 30 minutes, from 500 to 530.
  it.each<[string, "morning" | "evening", number[], Backup, boolean]>([
    ["costs a minute", "morning", VICTORIA, [31], true],
    ["costs no time", "morning", VICTORIA, [30], false],
    ["leaves later and takes as long", "morning", VICTORIA, [30, 505], false],
    ["is quicker but leaves 18 minutes sooner", "morning", VICTORIA, [25, 482], true],
    ["is quicker and leaves as much sooner", "morning", VICTORIA, [25, 495], false],
    ["is quicker, but by car", "morning", VICTORIA, [21, 509, "drive"], true],
    // Count leaving sooner once, not on top of the longer journey.
    ["costs 4 minutes", "morning", BUS, [34], false],
    ["costs 5 minutes", "morning", BUS, [35], true],
    ["takes a minute more but leaves 5 sooner", "morning", BUS, [31, 495], true],
    ["is 5 quicker but leaves 9 sooner", "morning", BUS, [25, 491], false],
    ["is 5 quicker but leaves 10 sooner", "morning", BUS, [25, 490], true],
    // Going home, go by when it arrives instead.
    ["is quicker and gets home as soon", "evening", VICTORIA, [25, 505], false],
    ["is quicker but gets home later", "evening", VICTORIA, [25, 518], true],
    ["gets home 4 minutes later", "evening", BUS, [30, 504], false],
    ["gets home 5 minutes later", "evening", BUS, [30, 505], true],
  ])("judges a backup that %s in the %s", async (_, trip, closed, backup, isShown) => {
    const { ask, messages } = await startWorker(
      { 0: [ROUTES[closed[0]!]!] },
      { [closed.join()]: backup },
    );
    await ask(2, { trip });
    const [mins, leave = 530 - mins, accessMode = "walk"] = backup;
    const shown = { mins, leaveArriveMins: [leave, leave + mins], accessMode };
    expect(messages).toMatchObject([
      { workplaces: [{ backups: isShown ? [shown] : [] }] },
    ]);
  });

  it.each([
    ["morning", [540 - 15, 540]],
    ["evening", [1050, 1050 + 15]],
  ] as const)("times a walk all the way in the %s", async (trip, leaveArriveMins) => {
    const { ask, messages } = await startWorker(
      { 0: ["Victoria line to Brixton"] },
      { [VICTORIA.join()]: [65535] },
    );
    const [lat, lng] = cellToLatLng(home);
    // An allowance at the workplace counts towards the walk there.
    const near = { ...pinA!, lat, lng, officeWalkMins: 15 };
    // The usual journey then takes 45 minutes, so walking is always better.
    await ask(2, { trip, pinA: near });
    const walk = { mins: 15, legs: [], accessMode: "walk", leaveArriveMins };
    expect(messages).toMatchObject([{ workplaces: [{ main: walk, backups: [] }] }]);
  });

  it("waits for everything else, and stops when nobody needs the answer", async () => {
    const { handle, ask, messages, explainWithout, finishPlaces } =
      await startWorker(
        { 0: ["Victoria line to Brixton", "Bus 73"] },
        { [VICTORIA.join()]: [41], [BUS.join()]: [41] },
      );
    const pause = () => new Promise((resolve) => setTimeout(resolve, 40));
    const places = handle({
      ...{ type: "NEAREST_PLACES", requestId: 2, h3Indexes: [home] },
    });
    const waiting = ask(3);
    await pause();
    expect(explainWithout).not.toHaveBeenCalled();
    finishPlaces();
    await Promise.all([places, waiting]);
    expect(messages.map(({ type }) => type)).toEqual([
      "NEAREST_PLACES_RESULT",
      "BACKUPS_RESULT",
    ]);

    messages.length = 0;
    explainWithout.mockClear();
    const map: WorkerRequest = {
      type: "COMPUTE_ISOCHRONE",
      payload: { ...request, requestId: 5, maxCutoffMins: 60 },
    };
    for (const next of [map, { type: "DROP_BACKUPS" } as const]) {
      const old = ask(4);
      // Stop part of the way through too.
      await vi.waitFor(() => expect(explainWithout).toHaveBeenCalledTimes(1), {
        interval: 1,
      });
      await handle(next);
      await old;
      expect(explainWithout).toHaveBeenCalledTimes(1);
      explainWithout.mockClear();
    }
    await Promise.all([ask(6), ask(7)]);
    expect(messages.map(({ type }) => type)).toEqual([
      "ISOCHRONE_RESULT",
      "BACKUPS_RESULT",
    ]);
    expect(messages.at(-1)).toMatchObject({ requestId: 7 });
  });

  it("stops once a new walking speed replaces the engine", async () => {
    const { handle, ask, messages, explainWithout } = await startWorker(
      { 0: ["Victoria line to Brixton", "Bus 73"] },
      { [VICTORIA.join()]: [41], [BUS.join()]: [41] },
    );
    const old = ask(2);
    await vi.waitFor(() => expect(explainWithout).toHaveBeenCalledTimes(1), {
      interval: 1,
    });
    // Going back to the first speed makes another engine, not the old one.
    for (const walkSpeed of ["slower", "normal"] as const) {
      await handle({ type: "SET_WALK_SPEED", walkSpeed });
      await handle({
        ...{ type: "LAST_TRAINS", requestId: 3, h3Indexes: [] },
        search: {
          ...{ pin: pinA!, accessMode: "walk", maxAccessMins: 20 },
          ...{ maxChanges: null, includeHighSpeed: true },
        },
      });
    }
    await old;
    expect(explainWithout).toHaveBeenCalledTimes(1);
    expect(messages.map(({ type }) => type)).not.toContain("BACKUPS_RESULT");
  });

  it("says that it can't look without a timetable", async () => {
    const messages: WorkerResponse[] = [];
    const handle = createRouterWorkerHandler({
      postMessage: (message) => messages.push(message),
    });
    await handle({ type: "BACKUPS", requestId: 2, h3Index: home, request });
    expect(messages).toEqual([
      { type: "ERROR", requestId: 2, message: "No timetable." },
    ]);
  });
});

describe("the page's side", () => {
  function startClient() {
    const sent: WorkerRequest[] = [];
    let answer = (_: WorkerResponse) => {};
    const client = new RouterWorkerClient({
      postMessage: (message) => sent.push(message),
      addEventListener: (type: string, listener: (event: MessageEvent) => void) => {
        if (type !== "message") return;
        answer = (data) => listener({ data } as MessageEvent);
      },
      terminate: () => {},
    });
    return { client, sent, answer: (data: WorkerResponse) => answer(data) };
  }
  const result = (requestId: number) =>
    ({
      ...{ type: "BACKUPS_RESULT", requestId, edgeMins: 360 },
      workplaces: [{ main: { mins: 30 }, backups: [{ service: "Bus 73" }] }],
    }) as unknown as WorkerResponse;

  it("passes on the answer", async () => {
    const { client, sent, answer } = startClient();
    const found = client.findBackups(home, request);
    expect(sent).toEqual([{ type: "BACKUPS", requestId: 1, h3Index: home, request }]);
    answer(result(1));
    await expect(found).resolves.toMatchObject({
      workplaces: [{ main: { mins: 30 }, backups: [{ service: "Bus 73" }] }],
      edgeMins: 360,
    });
  });

  it("passes on an error", async () => {
    const { client, answer } = startClient();
    const found = client.findBackups(home, request);
    answer({ type: "ERROR", requestId: 1, message: "No timetable." });
    await expect(found).rejects.toThrow("No timetable.");
  });

  it("tells the worker to stop, and ignores an answer that comes too late", async () => {
    const { client, sent, answer } = startClient();
    const old = client.findBackups(home, request);
    client.dropBackups();
    answer(result(1));
    await expect(old).rejects.toBeInstanceOf(SupersededRequestError);
    expect(sent.slice(1)).toEqual([{ type: "DROP_BACKUPS" }]);

    const next = client.findBackups(home, request);
    answer(result(1));
    answer({ ...result(2), edgeMins: 1410 } as WorkerResponse);
    await expect(next).resolves.toMatchObject({ edgeMins: 1410 });
  });

  it("gives up when the page closes the worker", async () => {
    const { client } = startClient();
    const found = client.findBackups(home, request);
    client.dispose();
    await expect(found).rejects.toThrow("disposed");
  });
});
