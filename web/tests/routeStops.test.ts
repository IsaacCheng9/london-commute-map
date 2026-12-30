import { describe, expect, it } from "vitest";
import {
  findViaStops,
  hasSaturdayTrips,
  readRouteStops,
  type RouteStops,
} from "../src/worker/routeStops";
import { readGoldenTimetable } from "./goldenTimetable";

describe("route stops", () => {
  it("reads the golden timetable shared with the engine", async () => {
    const routes = readRouteStops(await readGoldenTimetable());
    expect([...routes]).toEqual([["R", [Uint16Array.of(0, 1, 2)]]]);
    expect(findViaStops(routes, "R", 0, 2)).toEqual([1]);
  });

  it("finds late Saturday trips by their window alone", async () => {
    // The two trips run on a weekday morning (1) and a weekday evening (4).
    expect(hasSaturdayTrips(await readGoldenTimetable())).toBe(false);
    expect(hasSaturdayTrips(await readGoldenTimetable([1, 2]))).toBe(true);
    expect(hasSaturdayTrips(await readGoldenTimetable([3, 4]))).toBe(true);
  });

  it("picks the pattern with the fewest stops in the travel direction", () => {
    const routes: RouteStops = new Map([
      ["Loop", [Uint16Array.of(5, 1, 2, 3, 4, 5, 6), Uint16Array.of(5, 2, 6)]],
    ]);
    expect(findViaStops(routes, "Loop", 1, 4)).toEqual([2, 3]);
    expect(findViaStops(routes, "Loop", 5, 6)).toEqual([]);
    expect(findViaStops(routes, "Loop", 4, 1)).toBeUndefined();
    expect(findViaStops(routes, "Other", 1, 4)).toBeUndefined();
  });
});
