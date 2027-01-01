/** Keep the last search in this browser, to carry on with on the next visit. */
import { createInitialAppState } from "./appState";
import { readPrivate, savePrivate } from "./currentHome";
import { nameSearch, parsePin, parseUrlState } from "./urlState";

export const LAST_SEARCH_STORAGE_KEY = "lcm.lastSearch.v1";

/** Return the last search's query, or null if there is none to trust. */
export function readLastSearch(): string | null {
  const query: unknown = readPrivate(LAST_SEARCH_STORAGE_KEY)?.query;
  if (typeof query !== "string") return null;
  // Ask again for a workplace that has gone, as it would turn into the default.
  const params = new URLSearchParams(query);
  const isKnown = (key: string) => parsePin(params.get(key), null) !== null;
  if (!isKnown("a") || (params.has("b") && !isKnown("b"))) return null;
  return nameSearch(parseUrlState(query, createInitialAppState()));
}

/** Keep a search's query in this browser only, or forget it given null. */
export function saveLastSearch(query: string | null): void {
  savePrivate(LAST_SEARCH_STORAGE_KEY, query === null ? null : { query });
}
