/** Keep the reader's own quick-trip places in this browser, never in links. */
import type { PinInput } from "../worker/types";
import { MAX_QUICK_TRIP_PLACES, createInitialAppState } from "./appState";
import { readPrivate, savePrivate } from "./currentHome";
import { parseUrlState } from "./urlState";

export const QUICK_TRIPS_STORAGE_KEY = "lcm.quickTrips.v1";

/** Write a position as links do, so that two can be compared. */
export const describeSpot = ({
  lat,
  lng,
}: Pick<PinInput, "lat" | "lng">): string =>
  `${lat.toFixed(5)},${lng.toFixed(5)}`;

/** Read the places, ignoring anything malformed. */
export function readQuickTripPlaces(): readonly PinInput[] {
  const query = String(readPrivate(QUICK_TRIPS_STORAGE_KEY)?.query);
  return parseUrlState(query, createInitialAppState()).quickTripPlaces;
}

/**
 * Keep the places as older links did, so that the same code checks them. Return
 * whether that worked.
 */
export function saveQuickTripPlaces(places: readonly PinInput[]): boolean {
  const entries = places.map((p) => ["qt", `${describeSpot(p)},${p.label}`]);
  const query = new URLSearchParams(entries).toString();
  return savePrivate(QUICK_TRIPS_STORAGE_KEY, { query });
}

/** Add the places in an older saved search, while there is room. */
export function addQuickTripPlaces(
  own: readonly PinInput[],
  older: readonly PinInput[],
): readonly PinInput[] {
  const spots = own.map(describeSpot);
  const added = older.filter((place) => !spots.includes(describeSpot(place)));
  return [...own, ...added].slice(0, MAX_QUICK_TRIP_PLACES);
}
