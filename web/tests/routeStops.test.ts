import { describe, expect, it } from "vitest";
import {
  findViaStops,
  readRouteStops,
  type RouteStops,
} from "../src/worker/routeStops";

async function readGoldenTimetable(): Promise<Uint8Array> {
  const nodeFsModule = "node:fs";
  const { readFileSync } = (await import(nodeFsModule)) as {
    readFileSync(path: URL): Uint8Array;
  };
  return new Uint8Array(
    readFileSync(
      new URL(
        "../../engine/router-core/tests/golden/timetable.bin",
        import.meta.url,
      ),
    ),
  );
}

describe("route stops", () => {
  it("reads the golden timetable shared with the engine", async () => {
    const routes = readRouteStops(await readGoldenTimetable());
    expect([...routes]).toEqual([["R", [Uint16Array.of(0, 1, 2)]]]);
    expect(findViaStops(routes, "R", 0, 2)).toEqual([1]);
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
