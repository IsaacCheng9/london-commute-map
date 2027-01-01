import type { HexCommuteCell } from "../worker/types";

/** Buildings other than a railway station, and one stop with no other name. */
const OTHER_STATION =
  /\b(?:Bus|Coach|Fire|Police|Power|Pumping) Station$|^Railway Station$/;

/** Return whether an area is named after a bus stop. */
export const isBusStop = (name = ""): boolean => name.endsWith(" (Bus)");

/** Return whether a station is for river buses. */
export const isPier = (name: string): boolean => name.endsWith(" Pier");

/** What tells apart stations with the same name, which share an area. */
const SAME_NAME =
  / (?:DLR|Rail|\((?:[^)]* Lines?|District and Piccadilly)\))$/i;

/** What two stations are near, such as Cutty Sark for Maritime Greenwich. */
const NEAR_TO = / for .+$/;

/** Name an area after its station or stop, without what only suits those. */
export function tidyAreaName(name: string): string {
  if (!isBusStop(name)) return name.replace(SAME_NAME, "").replace(NEAR_TO, "");
  const stop = name.replace(/ \(Bus\)$/, "");
  return OTHER_STATION.test(stop)
    ? stop
    : stop.replace(/ (?:(?:DLR|Rail|Railway|Underground) )?Station$/, "");
}

/**
 * Name an area on the map, or return nothing if it has no name. Use this
 * wherever an area is named, as its route can start from another station.
 */
export function nameArea(cell: HexCommuteCell | undefined): string | undefined {
  const name = cell?.bestStationName?.trim() || cell?.nearestStationName?.trim();
  return name ? tidyAreaName(name) : undefined;
}
