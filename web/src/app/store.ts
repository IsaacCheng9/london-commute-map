/** Hold what every part of the app shares: the settings and their results. */
import { createInitialAppState, type AppState } from "../state/appState";
import { readCurrentHome } from "../state/currentHome";
import { parseUrlState, writeUrlState } from "../state/urlState";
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
  "quickTripPlaces",
];

const initialParsed = parseUrlState(
  window.location.search,
  createInitialAppState(),
);

/** Read this anywhere, but change it only through the setState you are given. */
export let state: AppState = {
  ...initialParsed,
  home: readCurrentHome(),
  comparisonOpen:
    initialParsed.comparedHexIds.length >= 2 && !isMobileViewport(),
};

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
  state = { ...state, ...patch };
  // Compare home and each area only when both use the same settings.
  if ("cells" in patch) state = { ...state, homeDetails: undefined };
  // Never show a price for settings or a map that have since changed.
  if (changesTravelPrices(patch)) {
    state = { ...state, areaTravel: patch.areaTravel };
  }
  if (URL_SYNCED_KEYS.some((key) => key in patch)) {
    writeUrlState(state);
  }
  onChange(patch, previous);
}
