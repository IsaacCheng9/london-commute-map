import { describe, expect, it } from "vitest";
import {
  findTripStops,
  findViaStops,
  findWindowEnd,
  hasTripsInWindow,
  readRouteStops,
  type RoutePattern,
  type RouteStops,
} from "../src/worker/routeStops";
import { buildLcmtV1 } from "./buildTimetable";
import { readGoldenTimetable } from "./goldenTimetable";

const NONE = 65535;
const [MORNING, SATURDAY, EVENING, AFTERNOON] = [1, 2, 4, 8];

/** Build a pattern from its stops and each trip's arrivals and departures. */
function pattern(
  stops: readonly number[],
  ...trips: (readonly (number | readonly [number, number])[])[]
): RoutePattern {
  return {
    stops: Uint16Array.from(stops),
    numTrips: trips.length,
    readWindows: () => MORNING,
    readTimes: (trip, position) => {
      const time = trips[trip]![position]!;
      return typeof time === "number" ? [time, time] : time;
    },
  };
}

describe("route stops", () => {
  it("reads the golden timetable shared with the engine", async () => {
    const routes = readRouteStops(await readGoldenTimetable());
    const [{ stops, numTrips, readWindows, readTimes }] = routes.get("R")! as [RoutePattern];
    expect([...routes.keys()]).toEqual(["R"]);
    expect(stops).toEqual(Uint16Array.of(0, 1, 2));
    const times = Array.from({ length: numTrips }, (_, trip) =>
      [0, 1, 2].map((position) => readTimes(trip, position)),
    );
    expect(times).toEqual([
      [[480, 481], [488, 490], [500, 500]],
      [[1000, 1001], [1008, 1010], [1020, 1020]],
    ]);
    expect([readWindows(0), readWindows(1)]).toEqual([MORNING, EVENING]);
    expect(findTripStops(routes, "R", 0, 2, 1001, 1020, EVENING)).toEqual([
      { stop: 1, departureMins: 1010 },
    ]);

    expect(findViaStops(routes, "R", 0, 2)).toEqual([1]);
  });

  it("reads a later route's own times and windows", () => {
    const route = (name: string, windowMask: number, times: readonly number[]) => ({
      ...{ name, mode: 0, lineId: 0, stops: [0, 1] },
      trips: [{ windowMask, arrivals: times, departures: times.map((time) => time + 1) }],
    });
    const routes = readRouteStops(
      buildLcmtV1(
        ["A", "B"],
        [route("First", MORNING, [480, 490]), route("Second", EVENING, [1000, 1015])],
      ),
    );
    const [{ readWindows, readTimes }] = routes.get("Second")! as [RoutePattern];
    expect([readTimes(0, 0), readTimes(0, 1)]).toEqual([[1000, 1001], [1015, 1016]]);
    expect(readWindows(0)).toBe(EVENING);
  });

  it("copies what it needs, so that the file can go", async () => {
    const bytes = await readGoldenTimetable();
    const routes = readRouteStops(bytes);
    bytes.fill(0);
    expect(findTripStops(routes, "R", 0, 2, 1001, 1020, EVENING)).toEqual([
      { stop: 1, departureMins: 1010 },
    ]);
  });

  it("finds when a window ends from the last train to start in it", async () => {
    const routes = readRouteStops(await readGoldenTimetable());
    expect(findWindowEnd(routes, MORNING)).toBe(481);
    expect(findWindowEnd(routes, EVENING)).toBe(1001);
    expect(findWindowEnd(routes, SATURDAY)).toBe(0);
    // The last train here doesn't call at its first stop, and none starts later.
    const trains = pattern([0, 1], [1190, 1300], [1260, 1300], [NONE, 1290]);
    const mixed = new Map([["R", [trains, pattern([0, 1], [1255, 1299])]]]);
    expect(findWindowEnd(mixed, MORNING)).toBe(1260);
  });

  it("finds trips by their window alone", async () => {
    // The two trips run on a weekday morning (1) and a weekday evening (4).
    for (const [windows, late, afternoon] of [
      [undefined, false, false],
      [[1, 2], true, false],
      [[3, 4], true, false],
      [[1, 8], false, true],
    ] as const) {
      const bytes = await readGoldenTimetable(windows);
      expect(hasTripsInWindow(bytes, SATURDAY)).toBe(late);
      expect(hasTripsInWindow(bytes, AFTERNOON)).toBe(afternoon);
    }
  });

  it("picks the pattern with the fewest stops in the travel direction", () => {
    const routes: RouteStops = new Map([
      ["Loop", [pattern([5, 1, 2, 3, 4, 5, 6]), pattern([5, 2, 6])]],
    ]);
    expect(findViaStops(routes, "Loop", 1, 4)).toEqual([2, 3]);
    expect(findViaStops(routes, "Loop", 5, 6)).toEqual([]);
    expect(findViaStops(routes, "Loop", 4, 1)).toBeUndefined();
    expect(findViaStops(routes, "Other", 1, 4)).toBeUndefined();
  });

  it("finds the train that runs at the journey's times", () => {
    const routes: RouteStops = new Map([
      [
        "R",
        [
          pattern([1, 4], [500, 520]),
          pattern([0, 1, 2, 3, 4], [490, 500, 505, 510, 521], [500, 510, 515, 520, 531]),
          pattern([1, 3, 4], [500, 512, 522]),
        ],
      ],
    ]);
    const find = (from: number, to: number, departure: number, arrival: number) =>
      findTripStops(routes, "R", from, to, departure, arrival, MORNING);
    // All three trains leave at 500, and only their arrivals differ.
    expect(find(1, 4, 500, 520)).toEqual([]);
    expect(find(1, 4, 500, 521)).toEqual([
      { stop: 2, departureMins: 505 },
      { stop: 3, departureMins: 510 },
    ]);
    expect(find(1, 4, 500, 522)).toEqual([{ stop: 3, departureMins: 512 }]);
    // The second trip of a pattern has its own times.
    expect(find(1, 4, 510, 531)?.at(-1)).toEqual({ stop: 3, departureMins: 520 });
    expect(find(1, 4, 501, 521)).toBeUndefined();
    expect(find(1, 4, 500, 523)).toBeUndefined();
    expect(find(4, 1, 521, 500)).toBeUndefined();
    expect(findTripStops(routes, "Other", 1, 4, 500, 520, MORNING)).toBeUndefined();
  });

  it("ignores a train at the same times on another kind of day", () => {
    const saturday = {
      ...pattern([1, 2, 4], [1110, 1115, 1130]),
      readWindows: () => SATURDAY,
    };
    const evening = {
      ...pattern([1, 3, 4], [1110, 1120, 1130]),
      readWindows: () => EVENING,
    };
    const routes: RouteStops = new Map([["R", [saturday, evening]]]);
    const find = (window: number) =>
      findTripStops(routes, "R", 1, 4, 1110, 1130, window)?.map(({ stop }) => stop);
    expect([SATURDAY, EVENING, MORNING].map(find)).toEqual([[2], [3], undefined]);
  });

  it("leaves out stops that the train skips, and separates their two times", () => {
    const trip = [500, [NONE, NONE], [505, 507], [510, NONE], 520] as const;
    const routes: RouteStops = new Map([["R", [pattern([1, 2, 3, 4, 5], trip)]]]);
    expect(findTripStops(routes, "R", 1, 5, 500, 520, MORNING)).toEqual([
      { stop: 3, departureMins: 507 },
      { stop: 4, departureMins: 510 },
    ]);
  });

  it("follows a loop from the call that the journey boards at", () => {
    const loop = pattern([5, 1, 5, 2, 5], [500, 505, 510, 515, 520]);
    const routes: RouteStops = new Map([["Loop", [loop]]]);
    expect(findTripStops(routes, "Loop", 5, 2, 510, 515, MORNING)).toEqual([]);
    expect(findTripStops(routes, "Loop", 5, 5, 510, 520, MORNING)).toEqual([
      { stop: 2, departureMins: 515 },
    ]);
  });
});
