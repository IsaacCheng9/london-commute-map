/** Tell which stations are close enough to be one place to live. */
import { isPier } from "../ui/areaName";
import type { H3WalkSnapshot } from "./snapshotClient";

export interface NearStations {
  /** The stations within a short walk of each rail station, by stop ID. */
  readonly byStation: ReadonlyMap<string, ReadonlySet<string>>;
  /** Every area south of the Thames, as places keep to one side of it. */
  readonly southBank: ReadonlySet<string>;
}

/** About 1 km, which keeps East Croydon with West Croydon. */
const PLACE_WALK_MINS = 15;

/**
 * Tell whether an area is south of the Thames by its postcode, as Richmond
 * upon Thames is on both sides. Hampton Court and Hampton Wick are north of it,
 * and share their postcodes with places across the river in other boroughs.
 */
export const isSouthOfThames = (outcode: string, borough: string): boolean =>
  /^(BR|CR|DA|GU|KT|ME|RH|SE|SM|TN|SW(2|4|8|9|1[1-9]|20)|TW(9|10|20))/.test(
    outcode,
  ) && !(/^KT[18]$/.test(outcode) && borough === "Richmond upon Thames");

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
  southBank: ReadonlySet<string>,
): NearStations {
  const isSouth = new Map<string, boolean>();
  const near = new Map<string, Set<string>>();
  for (const [h3Index, stations] of stationsByArea) {
    for (const { id, name } of stations) {
      near.set(id, new Set());
      if (!isPier(name)) isSouth.set(id, southBank.has(h3Index));
    }
  }
  for (const [id, others] of near) {
    const end = walks.stationEdgeOffsets[Number(id) + 1]!;
    for (let i = walks.stationEdgeOffsets[Number(id)]!; i < end; i++) {
      if (walks.edgeWalkMins[i]! > PLACE_WALK_MINS) continue;
      const h3Index = walks.hexH3Indices[walks.edgeHexIds[i]!]!;
      for (const { id: other } of stationsByArea.get(h3Index) ?? []) {
        const sides = new Set([isSouth.get(id), isSouth.get(other)]);
        const isAcross = sides.has(true) && sides.has(false);
        if (other === id || isAcross) continue;
        // The walk can be in range one way only, as each ends mid-area.
        others.add(other);
        near.get(other)!.add(id);
      }
    }
  }
  return { byStation: near, southBank };
}
