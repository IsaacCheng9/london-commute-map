import { describe, expect, it } from "vitest";
import { findNearStations } from "../src/worker/nearStations";
import type { H3WalkSnapshot } from "../src/worker/snapshotClient";

/** Find stations near each other, given the walk from one to another. */
function find(
  stations: readonly (readonly [name: string, borough?: string])[],
  walks: readonly (readonly [from: number, to: number, mins: number])[],
) {
  const sorted = [...walks].sort(([a], [b]) => a - b);
  const snapshot = {
    hexH3Indices: stations.map(([name]) => `at ${name}`),
    stationEdgeOffsets: Uint32Array.from(
      [...stations, null],
      (_, stop) => sorted.filter(([from]) => from < stop).length,
    ),
    edgeHexIds: Uint16Array.from(sorted, ([, to]) => to),
    edgeWalkMins: Uint8Array.from(sorted, ([, , mins]) => mins),
  } as unknown as H3WalkSnapshot;
  const near = findNearStations(
    snapshot,
    new Map(stations.map(([name], i) => [`at ${name}`, [{ id: `${i}`, name }]])),
    (h3Index) => stations.find(([name]) => h3Index === `at ${name}`)![1],
  );
  return [...near.values()].map((ids) =>
    [...ids].map((id) => stations[Number(id)]![0]),
  );
}

describe("stations near each other", () => {
  it("goes by the walk, and counts one that is known in one direction", () => {
    expect(
      find(
        [["Shadwell"], ["Whitechapel"], ["Wapping"]],
        [
          [0, 0, 2],
          [1, 0, 15],
          [0, 2, 16],
        ],
      ),
    ).toEqual([["Whitechapel"], ["Shadwell"], []]);
  });

  it("keeps the two sides of the Thames apart, except for piers", () => {
    const near = find(
      [
        ["Cutty Sark", "Greenwich"],
        ["Island Gardens", "Tower Hamlets"],
        ["Tower Pier", "Southwark"],
        ["Somewhere"],
      ],
      [
        [0, 1, 11],
        [2, 1, 8],
        [0, 3, 5],
        [1, 3, 5],
      ],
    );
    expect(near[0]).toEqual(["Somewhere"]);
    expect(near[1]).toEqual(["Somewhere", "Tower Pier"]);
  });
});
