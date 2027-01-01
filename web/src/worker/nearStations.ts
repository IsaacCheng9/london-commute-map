/** Tell which stations are close enough to be one place to live. */
import { isPier } from "../ui/areaName";
import type { H3WalkSnapshot } from "./snapshotClient";

/** The stations within a short walk of each rail station, by stop ID. */
export type NearStations = ReadonlyMap<string, ReadonlySet<string>>;

/** About 1 km, which keeps East Croydon with West Croydon. */
const PLACE_WALK_MINS = 15;

/**
 * The boroughs south of the Thames. Richmond is on both sides, but only its
 * stations on the north side are near another borough's.
 */
const SOUTH_BOROUGHS = new Set([
  ...["Bexley", "Bromley", "Croydon", "Greenwich", "Kingston upon Thames"],
  ...["Lambeth", "Lewisham", "Merton", "Southwark", "Sutton", "Wandsworth"],
]);

/**
 * Find the stations near each other, from the walks that the engine has. A
 * straight line would join places with no bridge between them. Keep the two
 * sides of the Thames apart even where there is one, as they feel like
 * different places. A pier can be on either side, as its area is half water.
 */
export function findNearStations(
  walks: H3WalkSnapshot,
  stationsByArea: ReadonlyMap<
    string,
    readonly { readonly id: string; readonly name: string }[]
  >,
  nameBorough: (h3Index: string) => string | undefined,
): NearStations {
  const sides = new Map<string, "north" | "south" | undefined>();
  const near = new Map<string, Set<string>>();
  for (const [h3Index, stations] of stationsByArea) {
    const borough = nameBorough(h3Index);
    for (const { id, name } of stations) {
      near.set(id, new Set());
      if (!borough || isPier(name)) continue;
      sides.set(id, SOUTH_BOROUGHS.has(borough) ? "south" : "north");
    }
  }
  for (const [id, others] of near) {
    const side = sides.get(id);
    const end = walks.stationEdgeOffsets[Number(id) + 1]!;
    for (let i = walks.stationEdgeOffsets[Number(id)]!; i < end; i++) {
      if (walks.edgeWalkMins[i]! > PLACE_WALK_MINS) continue;
      const h3Index = walks.hexH3Indices[walks.edgeHexIds[i]!]!;
      for (const { id: other } of stationsByArea.get(h3Index) ?? []) {
        const otherSide = sides.get(other);
        const isAcross = side && otherSide && side !== otherSide;
        if (other === id || isAcross) continue;
        // The walk can be in range one way only, as each ends mid-area.
        others.add(other);
        near.get(other)!.add(id);
      }
    }
  }
  return near;
}
