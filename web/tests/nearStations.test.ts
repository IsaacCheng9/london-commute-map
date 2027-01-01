import { describe, expect, it } from "vitest";
import { findNearStations, isSouthOfThames } from "../src/worker/nearStations";
import type { H3WalkSnapshot } from "../src/worker/snapshotClient";

/** Find stations near each other, given the walk from one to another. */
function find(
  stations: readonly (readonly [name: string, bank?: "south"])[],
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
  const { byStation } = findNearStations(
    snapshot,
    new Map(stations.map(([name], i) => [`at ${name}`, [{ id: `${i}`, name }]])),
    new Set(stations.flatMap(([name, bank]) => (bank ? `at ${name}` : []))),
  );
  return [...byStation.values()].map((ids) =>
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
        ["Cutty Sark", "south"],
        ["Island Gardens"],
        ["Tower Pier", "south"],
        ["Greenwich", "south"],
      ],
      [
        [0, 1, 11],
        [2, 1, 8],
        [0, 3, 5],
        [1, 3, 5],
      ],
    );
    expect(near[0]).toEqual(["Greenwich"]);
    expect(near[1]).toEqual(["Tower Pier"]);
  });

  it.each([
    ["SE10", "Greenwich", true],
    ["E14", "Tower Hamlets", false],
    ["SW11", "Wandsworth", true],
    ["SW10", "Kensington and Chelsea", false],
    ["SW1A", "Westminster", false],
    // Richmond upon Thames is on both sides.
    ["TW9", "Richmond upon Thames", true],
    ["SW13", "Richmond upon Thames", true],
    ["TW1", "Richmond upon Thames", false],
    ["KT1", "Kingston upon Thames", true],
    ["KT1", "Richmond upon Thames", false],
    ["DA1", "Dartford", true],
  ])("knows which side of the Thames %s in %s is on", (outcode, borough, south) => {
    expect(isSouthOfThames(outcode, borough)).toBe(south);
  });
});
