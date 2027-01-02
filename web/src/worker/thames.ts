import thamesData from "./thames.json" with { type: "json" };

/** Mean Earth radius in metres, matching etl/src/commute_etl/walks.py. */
export const EARTH_RADIUS_M = 6_371_008.8;

const SOUTH_BOUND_LAT = 49.0;
const WEST_BOUND_LNG = -2.0;
const EAST_BOUND_LNG = 2.0;
const DEG_TO_RAD = Math.PI / 180;

export interface ThamesCrossing {
  readonly name: string;
  readonly lat: number;
  readonly lng: number;
  readonly overheadM: number;
}

/** Pedestrian-walkable River Thames bridges and foot tunnels. */
export const THAMES_CROSSINGS: readonly ThamesCrossing[] =
  thamesData.crossings.map((c) => ({
    name: c.name,
    lat: c.lat,
    lng: c.lng,
    overheadM: ("overheadM" in c ? c.overheadM : undefined) ?? 0,
  }));

/** River Thames centreline polyline from west (Goring) to east (Estuary). */
export const THAMES_CENTRELINE: readonly (readonly [number, number])[] =
  thamesData.centreline.map(([lat, lng]) => [lat!, lng!] as const);

const FIRST_PT = THAMES_CENTRELINE[0]!;
const LAST_PT = THAMES_CENTRELINE[THAMES_CENTRELINE.length - 1]!;

/** Closed 2D polygon covering the south bank of the River Thames. */
const SOUTH_BANK_POLYGON: readonly (readonly [number, number])[] = [
  [FIRST_PT[0], WEST_BOUND_LNG],
  ...THAMES_CENTRELINE,
  [LAST_PT[0], EAST_BOUND_LNG],
  [SOUTH_BOUND_LAT, EAST_BOUND_LNG],
  [SOUTH_BOUND_LAT, WEST_BOUND_LNG],
];

// Pre-extract flat coordinates for fast ray-casting in hot loops.
const POLY_LEN = SOUTH_BANK_POLYGON.length;
const POLY_LATS = Float64Array.from(SOUTH_BANK_POLYGON, ([lat]) => lat);
const POLY_LNGS = Float64Array.from(SOUTH_BANK_POLYGON, ([, lng]) => lng);

let minThamesLat = Infinity;
let maxThamesLat = -Infinity;
for (const [lat] of THAMES_CENTRELINE) {
  if (lat < minThamesLat) minThamesLat = lat;
  if (lat > maxThamesLat) maxThamesLat = lat;
}

const CROSS_LEN = THAMES_CROSSINGS.length;
const CROSS_LATS = Float64Array.from(THAMES_CROSSINGS, (c) => c.lat);
const CROSS_LNGS = Float64Array.from(THAMES_CROSSINGS, (c) => c.lng);
const CROSS_OVERHEAD = Float64Array.from(THAMES_CROSSINGS, (c) => c.overheadM);

/**
 * Compute straight-line haversine distance in metres between two coordinates.
 */
export function haversineMetres(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const rLat1 = lat1 * DEG_TO_RAD;
  const rLat2 = lat2 * DEG_TO_RAD;
  const dLat = rLat2 - rLat1;
  const dLng = (lng2 - lng1) * DEG_TO_RAD;
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const a =
    sinLat * sinLat + Math.cos(rLat1) * Math.cos(rLat2) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Return whether a coordinate lies on the south bank of the River Thames.
 * Uses a 2D half-plane polygon closed south of the river so bends such as the
 * Isle of Dogs, Greenwich Peninsula, Rotherhithe, and Barnes classify cleanly.
 */
export function isSouthOfThames(lat: number, lng: number): boolean {
  if (
    lat < SOUTH_BOUND_LAT ||
    lat > maxThamesLat ||
    lng < WEST_BOUND_LNG ||
    lng > EAST_BOUND_LNG
  ) {
    return false;
  }
  if (lat < minThamesLat) {
    return true;
  }
  let inside = false;
  let prevLat = POLY_LATS[POLY_LEN - 1]!;
  let prevLng = POLY_LNGS[POLY_LEN - 1]!;
  for (let i = 0; i < POLY_LEN; i++) {
    const currLat = POLY_LATS[i]!;
    const currLng = POLY_LNGS[i]!;
    if (
      currLat > lat !== prevLat > lat &&
      lng <
        ((prevLng - currLng) * (lat - currLat)) / (prevLat - currLat) + currLng
    ) {
      inside = !inside;
    }
    prevLat = currLat;
    prevLng = currLng;
  }
  return inside;
}

/**
 * Compute shortest pedestrian crossing distance in metres between two points on
 * opposite banks of the River Thames.
 */
export function crossingDistanceMetres(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  let best = Infinity;
  for (let i = 0; i < CROSS_LEN; i++) {
    const cLat = CROSS_LATS[i]!;
    const cLng = CROSS_LNGS[i]!;
    const dist =
      haversineMetres(lat1, lng1, cLat, cLng) +
      haversineMetres(cLat, cLng, lat2, lng2) +
      CROSS_OVERHEAD[i]!;
    if (dist < best) {
      best = dist;
    }
  }
  return best;
}

/**
 * Compute pedestrian walking distance in metres between two coordinates.
 * Same-bank pairs use straight-line haversine distance; opposite-bank pairs
 * route through the nearest pedestrian bridge or foot tunnel.
 */
export function walkingDistanceMetres(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
  fromSouth?: boolean,
  toSouth?: boolean,
): number {
  const s1 = fromSouth ?? isSouthOfThames(lat1, lng1);
  const s2 = toSouth ?? isSouthOfThames(lat2, lng2);
  if (s1 === s2) {
    return haversineMetres(lat1, lng1, lat2, lng2);
  }
  return crossingDistanceMetres(lat1, lng1, lat2, lng2);
}
