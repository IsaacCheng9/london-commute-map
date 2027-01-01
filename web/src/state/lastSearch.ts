/** Keep the last search in this browser, to carry on with on the next visit. */
import { createInitialAppState } from "./appState";
import { readPrivate, savePrivate } from "./currentHome";
import { nameSearch, parseUrlState } from "./urlState";

export const LAST_SEARCH_STORAGE_KEY = "lcm.lastSearch.v1";

/** Return the last search's query, or null if there is none to trust. */
export function readLastSearch(): string | null {
  const query: unknown = readPrivate(LAST_SEARCH_STORAGE_KEY)?.query;
  if (typeof query !== "string") return null;
  const search = nameSearch(parseUrlState(query, createInitialAppState()));
  // Ask again for a workplace that has gone, as it would turn into the default.
  const [kept, read] = [query, search].map((text) => new URLSearchParams(text));
  const isKnown = ["a", "b"].every((key) => kept!.get(key) === read!.get(key));
  return isKnown ? search : null;
}

/** Keep a search's query in this browser only, or forget it given null. */
export function saveLastSearch(query: string | null): void {
  savePrivate(LAST_SEARCH_STORAGE_KEY, query === null ? null : { query });
}
