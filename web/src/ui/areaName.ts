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

/** Stands for a name until it is final, so that none changes once shown. */
export const NAME_LOADING = "\u2026";

type PlaceFinder = (h3Index: string) => string | undefined;
let findPlace: PlaceFinder | "loading" | null = null;

/** Set how to find an area's place, or null to name areas after stations. */
export function setPlaceFinder(finder: typeof findPlace): void {
  findPlace = finder;
}

/**
 * Name the place an area is in, or else its station, or return nothing if
 * neither is known. Use this or `nameArea` wherever an area is named.
 */
export function namePlace(h3Index: string, station = ""): string | undefined {
  if (findPlace === "loading") return NAME_LOADING;
  return findPlace?.(h3Index) ?? (tidyAreaName(station.trim()) || undefined);
}

/** Name an area on the map, as its route can start from another station. */
export const nameArea = (cell: HexCommuteCell | undefined) =>
  cell &&
  namePlace(
    cell.h3Index,
    cell.bestStationName?.trim() || cell.nearestStationName,
  );

/** Name a route's station or stop, unless that is the area's name already. */
export function nameStop(station = "", areaName = ""): string | undefined {
  const name = tidyAreaName(station.trim());
  if (!name || [name, NAME_LOADING].includes(areaName)) return undefined;
  return isBusStop(station) && !OTHER_STATION.test(name) ? `${name} stop` : name;
}

/** An area's name, and what tells it apart from others in the same place. */
export interface AreaLabel {
  readonly name: string;
  readonly near?: string;
}

/** Write that in one line, such as "Croydon near East Croydon". */
export const formatLabel = ({ name, near }: AreaLabel): string =>
  near ? `${name} near ${near}` : name;

export function labelArea(h3Index: string, station?: string): AreaLabel {
  const name = namePlace(h3Index, station) ?? "";
  return { name, near: nameStop(station, name) };
}
