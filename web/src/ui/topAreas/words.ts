/** Say in words what Top areas shows, and why it can be empty. */
import {
  formatMaxChanges,
  formatRentBedroomShortLabel,
} from "../../worker/types";
import type { ShortlistPanelViewState } from "./panel";
import { buildTopAreasShortlist } from "./ranking";

export function describeFilters(view: ShortlistPanelViewState): string {
  const { maxChanges, maxCrimePer1k, maxRentGbp } = view;
  return [
    // Lead with this, as a phone cuts the end off.
    view.addingBuses && "Buses loading",
    formatRentBedroomShortLabel(view.rentBedrooms),
    `\u2264${view.maxCutoffMins}m`,
    maxChanges !== null && formatMaxChanges(maxChanges),
    maxRentGbp !== null && `\u2264\u00a3${maxRentGbp.toLocaleString("en-GB")}/mo`,
    maxCrimePer1k !== null && `\u2264${maxCrimePer1k}/1k`,
    view.coupleMode && "Both pins",
    view.areaLimitsLabel,
  ]
    .filter(Boolean)
    .join(" \u00b7 ");
}

/** Say why no area is listed. */
export function explainEmpty(view: ShortlistPanelViewState): string {
  if (view.loading) return "Updating reachable areas...";
  // Ranking by total leaves out areas that fit, if their total isn't known.
  if (
    view.sortBy === "total" &&
    buildTopAreasShortlist(view.cells, { ...view, sortBy: "rent" }).length > 0
  ) {
    return "Total cost isn't known for any area that matches your filters.";
  }
  return `No areas fit your limits${view.addingBuses ? " yet" : ""}.`;
}
