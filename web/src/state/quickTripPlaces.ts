/** Keep the reader's own quick-trip places in this browser, never in links. */
import type { PinInput } from "../worker/types";
import { MAX_QUICK_TRIP_PLACES, createInitialAppState } from "./appState";
import { readPrivate, savePrivate } from "./currentHome";
import { LAST_SEARCH_STORAGE_KEY } from "./lastSearch";
import { parseUrlState } from "./urlState";

export const QUICK_TRIPS_STORAGE_KEY = "lcm.quickTrips.v1";

const describeSpot = ({ lat, lng }: PinInput): string =>
  `${lat.toFixed(5)},${lng.toFixed(5)}`;

/** Read the places, which the last search held before they had their own key. */
export function readQuickTripPlaces(): readonly PinInput[] {
  const kept =
    readPrivate(QUICK_TRIPS_STORAGE_KEY) ?? readPrivate(LAST_SEARCH_STORAGE_KEY);
  const query = String(kept?.query);
  return parseUrlState(query, createInitialAppState()).quickTripPlaces;
}

/** Keep the places as older links did, so that the same code checks them. */
export function saveQuickTripPlaces(places: readonly PinInput[]): void {
  const entries = places.map((p) => ["qt", `${describeSpot(p)},${p.label}`]);
  const query = new URLSearchParams(entries).toString();
  savePrivate(QUICK_TRIPS_STORAGE_KEY, { query });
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
