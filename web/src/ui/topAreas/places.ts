/** Give each place one row, as stations close together are much the same. */
import { getHexCenter, greatCircleDistance } from "../../shared/h3";
import type { NearStations } from "../../worker/nearStations";
import { isPier, tidyAreaName } from "../areaName";

interface Station {
  readonly stationId: string;
  readonly stationName: string;
  readonly hexId: string;
}

/** About as far as the walk that puts two rail stations in one place. */
const PLACE_METRES = 1000;
// Round down from 111.2 km per degree of latitude to keep every close pair.
const MAX_LATITUDE_GAP = PLACE_METRES / 110_000;

/**
 * Keep the best station in each place, and name the others there. Going down
 * the ranking means that a row's figures are always the best of its place, so
 * the order makes sense beside them. Compare each station with only the first
 * in a place, or a line of them could join up across London.
 */
export function groupPlaces<T extends Station>(
  ranked: readonly T[],
  nearStations: NearStations | undefined,
  limit: number,
): (T & { readonly nearby: readonly string[] })[] {
  if (!nearStations) {
    return ranked.slice(0, limit).map((area) => ({ ...area, nearby: [] }));
  }
  const { byStation, southBank } = nearStations;
  // Work out each position once, as every stop is compared with many places.
  const positions = new Map<string, [number, number]>();
  const locate = ({ hexId }: Station): [number, number] => {
    const known = positions.get(hexId);
    if (known) return known;
    const position = getHexCenter(hexId);
    positions.set(hexId, position);
    return position;
  };
  const areNear = (a: Station, b: Station): boolean => {
    const near = byStation.get(a.stationId);
    if (near && byStation.has(b.stationId)) return near.has(b.stationId);
    // Nothing gives the walk between bus stops, which list only areas that are
    // too far from a station.
    if (southBank.has(a.hexId) !== southBank.has(b.hexId)) return false;
    const first = locate(a);
    const other = locate(b);
    if (Math.abs(first[0] - other[0]) > MAX_LATITUDE_GAP) return false;
    return greatCircleDistance(first, other, "m") < PLACE_METRES;
  };
  const stationIds = new Set(
    ranked.flatMap((area) => (isPier(area.stationName) ? [] : area.stationId)),
  );
  const places: (T & { readonly nearby: string[] })[] = [];
  for (const area of ranked) {
    const { stationId, stationName } = area;
    const near = byStation.get(stationId) ?? [];
    // Few people would name where they live after a pier.
    if (isPier(stationName) && [...near].some((id) => stationIds.has(id))) {
      continue;
    }
    const place = places.find((first) => areNear(first, area));
    if (!place) {
      if (places.length < limit) places.push({ ...area, nearby: [] });
      continue;
    }
    const name = tidyAreaName(stationName);
    const names = [tidyAreaName(place.stationName), ...place.nearby];
    if (!names.includes(name)) place.nearby.push(name);
  }
  return places;
}
