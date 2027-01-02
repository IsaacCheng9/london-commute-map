/** Hold what every part of the app shares: the settings and their results. */
import { createInitialAppState, type AppState } from "../state/appState";
import { readCurrentHome } from "../state/currentHome";
import { readLastSearch, saveLastSearch } from "../state/lastSearch";
import {
  readQuickTripPlaces,
  saveQuickTripPlaces,
} from "../state/quickTripPlaces";
import {
  hasUrlState,
  nameSearch,
  parseUrlState,
  serializeUrlState,
  writeUrlState,
} from "../state/urlState";
import { dropSavedPlaces } from "../ui/savedSearches";
import { isMobileViewport } from "./viewport";

const URL_SYNCED_KEYS: readonly (keyof AppState)[] = [
  "mode",
  "trip",
  "morningArriveMins",
  "eveningDepartMins",
  "maxCutoffMins",
  "accessMode",
  "maxAccessMins",
  "walkSpeed",
  "maxChanges",
  "includeBuses",
  "includeHighSpeed",
  "maxRentGbp",
  "rentBedrooms",
  "maxCrimePer1k",
  "areaLimits",
  "isTotalBudget",
  "schoolKey",
  "officeDays",
  "railcard",
  "parkingGbp",
  "shortlistSort",
  "shortlistWeights",
  "whatMatters",
  "overlayMode",
  "showTransitLines",
  "coupleMode",
  "pinA",
  "pinB",
  "selectedHexId",
  "comparedHexIds",
];

const lastSearch = readLastSearch();
/** Whether this visit follows a link, whose settings then win. */
let isLink = hasUrlState(window.location.search);
/** Whether this visit carries on with the last search. */
export const isRestored = !isLink && lastSearch !== null;
/** Whether nothing says yet where the reader works. */
export const isFirstVisit = !isLink && lastSearch === null;

// Start with the last search, so that no other workplace is planned first.
const initialParsed = parseUrlState(
  isLink ? window.location.search : (lastSearch ?? ""),
  createInitialAppState(),
);

const ownPlaces = readQuickTripPlaces();

/** Whether someone shared a comparison, which then opens on a phone too. */
const isComparisonShared =
  new URLSearchParams(window.location.search).get("show") === "compare";

/** Read this anywhere, but change it only through the setState you are given. */
export let state: AppState = {
  ...initialParsed,
  home: readCurrentHome(),
  // An older link's places may be the reader's own, but never replace any.
  quickTripPlaces:
    ownPlaces.length > 0 ? ownPlaces : initialParsed.quickTripPlaces,
  comparisonOpen:
    isLink &&
    (isComparisonShared ||
      (initialParsed.comparedHexIds.length >= 2 && !isMobileViewport())),
};

/** Describe the search, without the open area, as that would hide the map. */
const describeSearch = () => nameSearch({ ...state, selectedHexId: null });

/** Whether the map lacks data, so that saving could lose the real search. */
let isIncomplete = false;

/**
 * Whether the reader chose this search, so that it is remembered. A friend's
 * link isn't, until its workplace changes. Reloading the page is not a link,
 * even if another tab has since kept its own, so the address carries a mark.
 */
let isOwn =
  isRestored ||
  describeSearch() === lastSearch ||
  window.history.state?.isOwn === true;
if (state.quickTripPlaces.length > 0) keepQuickTripPlaces();
if (isOwn) writeAddress();

function keepQuickTripPlaces(): void {
  const isKept = saveQuickTripPlaces(state.quickTripPlaces);
  // A full browser would otherwise lose the only copy of a place.
  if (isKept) dropSavedPlaces(state.quickTripPlaces);
}

/**
 * Show the search and an open area in the address. Name the default workplace
 * only if nothing else is set, as the plain address opens the last search or
 * asks for one.
 */
export function writeAddress(selectedHexId = state.selectedHexId): void {
  // The example drops settings that the real map needs again, such as driving.
  if (state.loadFailure) return;
  const shown = { ...state, selectedHexId };
  const query = serializeUrlState(shown);
  const search = query || !(isLink || isOwn) ? query : nameSearch(shown);
  writeUrlState(search, isOwn && !isIncomplete);
}

/** Remember this search from now on, as the reader has chosen it. */
function rememberSearch(): void {
  isOwn = true;
  if (!isIncomplete && !state.loadFailure) saveLastSearch(describeSearch());
  writeAddress();
}

/** Keep the remembered search as it is for the rest of this visit. */
export function stopRemembering(): void {
  isIncomplete = true;
}

let isReplacing = false;

/** Replace every setting, but remember none until a workplace is chosen. */
export function withoutRemembering(replace: () => void): void {
  isOwn = false;
  isLink = false;
  isIncomplete = false;
  isReplacing = true;
  replace();
  isReplacing = false;
}

/** Apply filter resets without adopting a shared link as the saved search. */
export function withoutAdopting(update: () => void): void {
  const previous = isReplacing;
  isReplacing = true;
  try {
    update();
  } finally {
    isReplacing = previous;
  }
}

/**
 * A setState that can change only these, to show what each part may change.
 * Name the rest as never, as a spread or variable could otherwise bring them.
 */
export type SetState<K extends keyof AppState> = (
  patch: Partial<Pick<AppState, K>> &
    Partial<Record<Exclude<keyof AppState, K>, never>>,
) => void;

let onChange: (patch: Partial<AppState>, previous: AppState) => void = () => {};

/** Set what to work out again after each change. */
export function onStateChange(listener: typeof onChange): void {
  onChange = listener;
}

/** Return whether these changes make every area's travel price out of date. */
export function changesTravelPrices(patch: Partial<AppState>): boolean {
  return ["cells", "officeDays", "railcard", "parkingGbp"].some(
    (key) => key in patch,
  );
}

export function setState(patch: Partial<AppState>): void {
  const previous = state;
  const before = describeSearch();
  state = { ...state, ...patch };
  // Compare home and each area only when both use the same settings.
  if ("cells" in patch) state = { ...state, homeDetails: undefined };
  // Never show a price for settings or a map that have since changed.
  if (changesTravelPrices(patch)) {
    state = { ...state, areaTravel: patch.areaTravel };
  }
  if ("quickTripPlaces" in patch) keepQuickTripPlaces();
  if (URL_SYNCED_KEYS.some((key) => key in patch)) {
    const isChosen = ["pinA", "pinB", "coupleMode"].some((key) => key in patch);
    // Start-up sets the same values again, which must not save an old tab's
    // search over a newer one.
    const isSame = describeSearch() === before;
    if (isOwn ? !isSame : isChosen && !isReplacing) rememberSearch();
    else writeAddress();
  }
  onChange(patch, previous);
}

/**
 * Change what follows from the data. Keep the remembered search as it is once
 * that drops a setting, or shows the demo, as the next visit may have the files.
 */
export function setStateFromData(patch: Partial<AppState>): void {
  const before = describeSearch();
  const after = nameSearch({ ...state, ...patch, selectedHexId: null });
  if (patch.engineSource === "demo" || after !== before) stopRemembering();
  setState(patch);
}
