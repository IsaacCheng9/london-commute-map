import { crossingDistanceMetres, isSouthOfThames } from "./thames";

/** Default maximum direct door-to-door walk (minutes) that can cap or replace transit. */
export const DIRECT_WALK_CAP_MINS = 30;

/** Default maximum duration for a walk-only alternative, in minutes. */
export const DIRECT_WALK_ALTERNATIVE_MINS = 35;

/** Average pedestrian walking speed in km/h, matching etl/src/commute_etl/timetable.py. */
export const WALK_SPEED_KMH = 4.8;

/** Street network detour multiplier over straight-line distance, matching timetable.py. */
export const WALK_DETOUR_FACTOR = 1.3;

const EARTH_RADIUS_KM = 6371;

/** Let anyone happy to walk over 30 minutes to a station walk that far to work. */
export function directWalkCapMins(maxAccessMins: number): number {
  return Math.max(DIRECT_WALK_CAP_MINS, maxAccessMins);
}

/**
 * Compute straight-line haversine distance in kilometres between two coordinates.
 */
export function haversineKm(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(toLat - fromLat);
  const dLng = toRad(toLng - fromLng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(fromLat)) *
      Math.cos(toRad(toLat)) *
      Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Estimate direct door-to-door walking time in minutes between two points,
 * routing opposite-bank Thames journeys through pedestrian crossings.
 * Returns 0 when the coordinates coincide, otherwise rounds up to at least 1 minute.
 */
export function estimateDirectWalkMins(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
  speedKmh = WALK_SPEED_KMH,
): number {
  const distanceKm =
    isSouthOfThames(fromLat, fromLng) === isSouthOfThames(toLat, toLng)
      ? haversineKm(fromLat, fromLng, toLat, toLng)
      : crossingDistanceMetres(fromLat, fromLng, toLat, toLng) / 1_000;
  if (distanceKm <= 0) {
    return 0;
  }
  const rawMins = ((distanceKm * WALK_DETOUR_FACTOR) / speedKmh) * 60;
  return Math.max(1, Math.ceil(rawMins));
}

/**
 * Cap a transit travel time with a direct walk when within capMins.
 */
export function capWithDirectWalk(
  transitMins: number | null,
  directWalkMins: number | undefined,
  capMins = DIRECT_WALK_CAP_MINS,
): number | null {
  if (directWalkMins === undefined || directWalkMins > capMins) {
    return transitMins;
  }
  return transitMins === null
    ? directWalkMins
    : Math.min(transitMins, directWalkMins);
}

/**
 * Return the direct walk duration when within the inspector alternative threshold.
 */
export function getDirectWalkAlternative(
  directWalkMins: number,
  capMins = DIRECT_WALK_CAP_MINS,
): number | undefined {
  return directWalkMins <= Math.max(DIRECT_WALK_ALTERNATIVE_MINS, capMins)
    ? directWalkMins
    : undefined;
}

/**
 * Return whether direct walking beats, ties, or rescues an unreachable transit route.
 */
export function isDirectWalkBetterOrEqual(
  transitMins: number | null,
  directWalkMins: number,
  capMins = DIRECT_WALK_CAP_MINS,
): boolean {
  if (directWalkMins > capMins) {
    return false;
  }
  return transitMins === null || directWalkMins <= transitMins;
}

/**
 * Format the reliability driver summary for a direct walk-only route.
 */
export function formatDirectWalkDriver(
  officeLabel: string,
  directWalkMins: number,
  homebound: boolean,
): string {
  const direction = homebound ? "from" : "to";
  return `Walking distance directly ${direction} ${officeLabel} (about ${directWalkMins} min). No rail reliability penalty applies.`;
}
