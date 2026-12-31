/** Say whether anything differs from its default, for Reset and the badge. */
import type { AppState } from "../../state/appState";
import {
  defaultMaxAccessMinsFor,
  hasWay,
  type PinInput,
} from "../../worker/types";
import { isDefaultShortlistWeights } from "../topAreas/weights";
import { DEFAULTS } from "./words";

/** Count the settings under More options that differ from their defaults. */
export function countMoreOptions(state: AppState): number {
  const changed = [
    state.quickTripPlaces.length > 0,
    state.accessMode !== DEFAULTS.accessMode,
    state.maxAccessMins !== defaultMaxAccessMinsFor(state.accessMode),
    hasWay(state.accessMode, "drive") &&
      state.parkingGbp !== DEFAULTS.parkingGbp,
    state.walkSpeed !== DEFAULTS.walkSpeed,
    state.maxChanges !== DEFAULTS.maxChanges,
    state.hasBuses && state.includeBuses !== DEFAULTS.includeBuses,
    state.hasHighSpeed &&
      state.includeHighSpeed !== DEFAULTS.includeHighSpeed,
    state.showTransitLines !== DEFAULTS.showTransitLines,
  ].filter(Boolean);
  return changed.length + Object.keys(state.areaLimits).length;
}

function isSamePinInput(a: PinInput, b: PinInput): boolean {
  return (
    a.hubId !== undefined &&
    a.hubId === b.hubId &&
    a.officeWalkMins === b.officeWalkMins
  );
}

/**
 * Return true when any filter, horizon, or workplace setting differs from
 * initial defaults (excluding hex selection and comparison pins).
 */
export function hasNonDefaultFilters(state: AppState): boolean {
  return (
    countMoreOptions(state) > 0 ||
    // Omit pinB, which only counts while there are two workplaces.
    state.coupleMode !== DEFAULTS.coupleMode ||
    state.mode !== DEFAULTS.mode ||
    state.trip !== DEFAULTS.trip ||
    state.morningArriveMins !== DEFAULTS.morningArriveMins ||
    state.eveningDepartMins !== DEFAULTS.eveningDepartMins ||
    state.maxCutoffMins !== DEFAULTS.maxCutoffMins ||
    state.maxRentGbp !== DEFAULTS.maxRentGbp ||
    state.rentBedrooms !== DEFAULTS.rentBedrooms ||
    (state.hasCrime &&
      state.maxCrimePer1k !== DEFAULTS.maxCrimePer1k) ||
    !isSamePinInput(state.pinA, DEFAULTS.pinA)
  );
}

/** Return true when any URL-synced setting differs from initial defaults. */
export function hasNonDefaultState(state: AppState): boolean {
  return (
    hasNonDefaultFilters(state) ||
    state.overlayMode !== DEFAULTS.overlayMode ||
    state.schoolKey !== DEFAULTS.schoolKey ||
    state.officeDays !== DEFAULTS.officeDays ||
    state.railcard !== DEFAULTS.railcard ||
    state.shortlistSort !== DEFAULTS.shortlistSort ||
    !isDefaultShortlistWeights(state.shortlistWeights) ||
    state.whatMatters.length > 0 ||
    state.selectedHexId !== DEFAULTS.selectedHexId ||
    state.comparedHexIds.length > 0
  );
}
