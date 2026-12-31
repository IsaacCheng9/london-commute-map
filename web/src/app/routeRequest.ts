/** Turn the settings into the question that the engine answers. */
import type { AreaRoutesRequest } from "../worker/types";
import { state } from "./store";

/**
 * Read what decides each area's route, so that its time, details and price
 * all use the same one.
 */
export function getRouteRequest(): Required<AreaRoutesRequest> {
  return {
    mode: state.mode,
    trip: state.trip,
    pinA: state.pinA,
    pinB: state.coupleMode ? state.pinB : null,
    morningArriveMins: state.morningArriveMins,
    eveningDepartMins: state.eveningDepartMins,
    accessMode: state.accessMode,
    maxAccessMins: state.maxAccessMins,
    maxChanges: state.maxChanges,
    includeBuses: state.includeBuses,
    includeHighSpeed: state.includeHighSpeed,
  };
}
