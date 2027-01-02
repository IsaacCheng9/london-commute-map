import { MAX_RENT_UNCAPPED_GBP } from "../map/hexLayer";
import { createInitialAppState, type AppState } from "../state/appState";
import { describeSpot } from "../state/quickTripPlaces";
import { parseUrlState, serializeUrlState } from "../state/urlState";
import {
  formatRentBedroomShortLabel,
  hasWay,
  type AccessMode,
  type PinInput,
} from "../worker/types";

export const SAVED_SEARCHES_STORAGE_KEY = "lcm.savedSearches.v1";
export const MAX_SAVED_SEARCHES = 10;
export const MAX_SAVED_SEARCH_NAME_LENGTH = 60;
const MAX_PREVIEW_TAGS = 5;
const DEFAULT_APP_STATE = createInitialAppState();
// Fit the longest valid search, about 3,400 characters. Most of that is two
// 80-character workplace names and, in older searches, three 30-character
// quick trip names, where each character can take 12 once encoded.
const MAX_SAVED_SEARCH_QUERY_LENGTH = 4096;

export interface SavedSearch {
  readonly id: string;
  readonly name: string;
  readonly query: string;
  readonly savedAt: number;
}

export interface SaveSearchInput {
  readonly name: string;
  readonly query: string;
  readonly fallbackName?: string;
  readonly now?: number;
  readonly id?: string;
}

export interface SaveSearchResult {
  readonly searches: SavedSearch[];
  readonly saved: SavedSearch;
  readonly persisted: boolean;
}

export interface DeleteSearchResult {
  readonly searches: SavedSearch[];
  readonly persisted: boolean;
}

/** Track the changes made in this tab that storage has not accepted yet. */
export interface UnsyncedSearches {
  saved: readonly SavedSearch[];
  readonly deletedIds: Set<string>;
}

/** Create the per-tab record passed to every save and delete. */
export function createUnsyncedSearches(): UnsyncedSearches {
  return { saved: [], deletedIds: new Set() };
}

function getDefaultStorage(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return null;
    }
    return window.localStorage;
  } catch {
    return null;
  }
}

function truncateCodePoints(value: string, maxLength: number): string {
  return Array.from(value).slice(0, maxLength).join("");
}

/** Normalize a user-provided search name, falling back when empty. */
export function sanitizeSavedSearchName(
  raw: string,
  fallback = "Saved search",
): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length > 0) {
    return truncateCodePoints(collapsed, MAX_SAVED_SEARCH_NAME_LENGTH);
  }
  const cleanFallback = fallback.replace(/\s+/g, " ").trim() || "Saved search";
  return truncateCodePoints(cleanFallback, MAX_SAVED_SEARCH_NAME_LENGTH);
}

/** Sanitize a URL search string into either "" or a "?..." query string. */
export function sanitizeSavedSearchQuery(raw: string): string {
  // Strip control characters and any hash fragment.
  const withoutControls = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  const hashIndex = withoutControls.indexOf("#");
  const withoutHash =
    hashIndex === -1 ? withoutControls : withoutControls.slice(0, hashIndex);
  const body = withoutHash.startsWith("?")
    ? withoutHash.slice(1).trim()
    : withoutHash.trim();
  if (!body) {
    return "";
  }
  const limited = body.slice(0, MAX_SAVED_SEARCH_QUERY_LENGTH - 1);
  return `?${limited}`;
}

function formatSavedWorkplace(state: AppState): string {
  const labelA = state.pinA.label.trim() || "Workplace";
  const labelB = state.pinB.label.trim() || "Workplace B";
  if (!state.coupleMode) {
    return labelA;
  }
  const combined = `${labelA} + ${labelB}`;
  return combined.length <= 32 ? combined : "2 workplaces";
}

/** Generate a readable default name for the current map filters and workplace. */
export function formatDefaultSavedSearchName(state: AppState): string {
  const workplace = formatSavedWorkplace(state);
  const beds = formatRentBedroomShortLabel(state.rentBedrooms);
  return sanitizeSavedSearchName(
    `${workplace} \u00b7 \u2264${state.maxCutoffMins}m \u00b7 ${beds}`,
  );
}

function formatCompactGbp(gbp: number): string {
  if (gbp % 1000 === 0) {
    return `\u00a3${gbp / 1000}k`;
  }
  if (gbp % 100 === 0) {
    return `\u00a3${(gbp / 1000).toFixed(1)}k`;
  }
  return `\u00a3${gbp.toLocaleString("en-GB")}`;
}

function formatAccessTag(accessMode: AccessMode): string | null {
  const hasCycle = hasWay(accessMode, "cycle");
  const hasDrive = hasWay(accessMode, "drive");
  if (hasCycle && hasDrive) {
    return "Cycle + drive";
  }
  if (hasDrive) {
    return "Drive";
  }
  if (hasCycle) {
    return "Cycle";
  }
  return null;
}

function parseSavedSearchState(query: string): AppState {
  return parseUrlState(sanitizeSavedSearchQuery(query), DEFAULT_APP_STATE);
}

/**
 * Extract concise filter preview tags from a saved search query so each item
 * in the Saved searches popover summarizes its workplace, budget, and limits.
 */
export function summarizeSavedSearchTags(
  search: SavedSearch,
): readonly string[] {
  const parsed = parseSavedSearchState(search.query);
  const workplace = formatSavedWorkplace(parsed);

  const beds = formatRentBedroomShortLabel(parsed.rentBedrooms);
  const { maxTotal } = parsed.areaLimits;
  let budgetTag: string;
  if (maxTotal !== undefined) {
    budgetTag = `${beds} \u2264${formatCompactGbp(maxTotal)} total`;
  } else if (parsed.maxRentGbp < MAX_RENT_UNCAPPED_GBP) {
    budgetTag = `${beds} \u2264${formatCompactGbp(parsed.maxRentGbp)}`;
  } else {
    budgetTag = beds;
  }

  const tags: string[] = [
    workplace,
    `\u2264${parsed.maxCutoffMins}m`,
    budgetTag,
  ];

  const constraints: string[] = [];
  if (parsed.maxChanges === 0) {
    constraints.push("Direct");
  } else if (parsed.maxChanges !== null) {
    constraints.push(
      `\u2264${parsed.maxChanges} change${parsed.maxChanges === 1 ? "" : "s"}`,
    );
  }
  if (!parsed.includeBuses) {
    constraints.push("No buses");
  }
  if (parsed.trip === "evening") {
    constraints.push("Evening");
  }
  const accessTag = formatAccessTag(parsed.accessMode);
  if (accessTag !== null) {
    constraints.push(accessTag);
  }
  if (parsed.isTotalBudget && maxTotal === undefined) {
    constraints.push("Total");
  }
  if (parsed.mode === "scheduled") {
    constraints.push("Scheduled");
  } else if (parsed.mode === "p50") {
    constraints.push("Typical day");
  }
  if (!parsed.includeHighSpeed) {
    constraints.push("No HS1");
  }
  if (parsed.maxCrimePer1k !== null) {
    constraints.push(`Crime \u2264${parsed.maxCrimePer1k}`);
  }

  for (const tag of constraints) {
    if (tags.length >= MAX_PREVIEW_TAGS) {
      break;
    }
    tags.push(tag);
  }
  return tags;
}

function stripTransientSelection(state: AppState): AppState {
  if (state.selectedHexId === null && state.comparedHexIds.length === 0) {
    return state;
  }
  return {
    ...state,
    selectedHexId: null,
    comparedHexIds: [],
  };
}

/**
 * Return whether a saved search matches the live map state after normalizing
 * both through URL state parsing and serialization, ignoring transient map
 * selection and comparison state.
 */
export function isSavedSearchActive(
  search: SavedSearch,
  currentState: AppState,
): boolean {
  const normalizedSearch = serializeUrlState(
    stripTransientSelection(parseSavedSearchState(search.query)),
  );
  return (
    normalizedSearch ===
    serializeUrlState(stripTransientSelection(currentState))
  );
}

function isValidSavedSearchCandidate(value: unknown): value is SavedSearch {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    record.id.trim().length > 0 &&
    typeof record.name === "string" &&
    record.name.trim().length > 0 &&
    typeof record.query === "string" &&
    typeof record.savedAt === "number" &&
    Number.isFinite(record.savedAt)
  );
}

function persistSearches(
  searches: readonly SavedSearch[],
  storage: Storage | null,
): boolean {
  if (!storage) {
    return false;
  }
  try {
    storage.setItem(SAVED_SEARCHES_STORAGE_KEY, JSON.stringify(searches));
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the stored list with this tab's unsynced changes replayed over it.
 * Re-reading storage keeps edits from other tabs, and replaying only what
 * storage refused stops a search deleted in another tab from coming back.
 */
export function readSavedSearches(
  unsynced: UnsyncedSearches,
  storage: Storage | null = getDefaultStorage(),
): SavedSearch[] {
  const hiddenIds = new Set(unsynced.deletedIds);
  for (const item of unsynced.saved) {
    hiddenIds.add(item.id);
  }
  return [
    ...unsynced.saved,
    ...loadSavedSearches(storage).filter((item) => !hiddenIds.has(item.id)),
  ].slice(0, MAX_SAVED_SEARCHES);
}

function syncSearches(
  unsynced: UnsyncedSearches,
  storage: Storage | null,
): DeleteSearchResult {
  const searches = readSavedSearches(unsynced, storage);
  const persisted = persistSearches(searches, storage);
  if (persisted) {
    unsynced.saved = [];
    unsynced.deletedIds.clear();
  }
  return { searches, persisted };
}

function createSearchId(now: number): string {
  const randomSuffix = Math.random().toString(36).slice(2, 8);
  return `s_${now}_${randomSuffix}`;
}

/**
 * Load saved searches from localStorage. Defensively handles unavailable or
 * corrupt storage without throwing.
 */
export function loadSavedSearches(
  storage: Storage | null = getDefaultStorage(),
): SavedSearch[] {
  if (!storage) {
    return [];
  }
  let raw: string | null = null;
  try {
    raw = storage.getItem(SAVED_SEARCHES_STORAGE_KEY);
  } catch {
    return [];
  }
  if (!raw) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }

  const seenIds = new Set<string>();
  const valid: SavedSearch[] = [];
  for (const item of parsed) {
    if (!isValidSavedSearchCandidate(item)) {
      continue;
    }
    const id = item.id.trim();
    if (seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);
    valid.push({
      id,
      name: sanitizeSavedSearchName(item.name),
      query: sanitizeSavedSearchQuery(item.query),
      savedAt: item.savedAt,
    });
    if (valid.length >= MAX_SAVED_SEARCHES) {
      break;
    }
  }
  return valid;
}

/**
 * Prepend a new saved search (capping stored entries at MAX_SAVED_SEARCHES)
 * and persist to localStorage without throwing on quota or access errors.
 */
export function saveSavedSearch(
  input: SaveSearchInput,
  unsynced: UnsyncedSearches,
  storage: Storage | null = getDefaultStorage(),
): SaveSearchResult {
  const now = input.now ?? Date.now();
  const id = input.id?.trim() || createSearchId(now);
  const saved: SavedSearch = {
    id,
    name: sanitizeSavedSearchName(input.name, input.fallbackName),
    query: sanitizeSavedSearchQuery(input.query),
    savedAt: now,
  };
  unsynced.saved = [
    saved,
    ...unsynced.saved.filter((item) => item.id !== id),
  ].slice(0, MAX_SAVED_SEARCHES);
  return { ...syncSearches(unsynced, storage), saved };
}

/**
 * Take quick-trip places that the reader now has out of older searches, so
 * that a search can't bring back a place once the reader removes it.
 */
export function dropSavedPlaces(places: readonly PinInput[]): void {
  const storage = getDefaultStorage();
  const spots = places.map(describeSpot);
  const isHeld = (entry: string): boolean => {
    const [lat = NaN, lng = NaN] = entry.split(",").map(Number);
    return spots.includes(describeSpot({ lat, lng }));
  };
  let isChanged = false;
  const searches = loadSavedSearches(storage).map((search) => {
    const params = new URLSearchParams(search.query);
    const entries = params.getAll("qt");
    const kept = entries.filter((entry) => !isHeld(entry));
    if (kept.length === entries.length) return search;
    isChanged = true;
    params.delete("qt");
    for (const entry of kept) params.append("qt", entry);
    return { ...search, query: `?${params}` };
  });
  if (isChanged) persistSearches(searches, storage);
}

/**
 * Remove a saved search by ID and persist to localStorage without throwing.
 */
export function deleteSavedSearch(
  id: string,
  unsynced: UnsyncedSearches,
  storage: Storage | null = getDefaultStorage(),
): DeleteSearchResult {
  unsynced.saved = unsynced.saved.filter((item) => item.id !== id);
  unsynced.deletedIds.add(id);
  return syncSearches(unsynced, storage);
}
