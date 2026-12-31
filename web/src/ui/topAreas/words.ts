/** Say in words what Top areas shows, and why it can be empty. */
import {
  formatMaxChanges,
  formatRentBedroomShortLabel,
  type HexCommuteCell,
} from "../../worker/types";
import type { ShortlistPanelViewState } from "./panel";
import { buildTopAreasShortlist } from "./ranking";

export function describeFilters(view: ShortlistPanelViewState): string {
  const { maxChanges, maxCrimePer1k, maxRentGbp } = view;
  return [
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

/**
 * Return whether areas match every other filter, but none has a known total.
 * Relaxing the total cost limit would not help then.
 */
function onlyTotalsMissing(view: ShortlistPanelViewState): boolean {
  const { cells, areaTotals, findAreasIgnoringTotal } = view;
  if (!areaTotals || !findAreasIgnoringTotal) return false;
  const allowedAreas = findAreasIgnoringTotal();
  const anyMatch = (candidates: readonly HexCommuteCell[]) =>
    buildTopAreasShortlist(candidates, {
      ...view,
      allowedAreas,
      sortBy: "rent",
    }).length > 0;
  return (
    anyMatch(cells) &&
    !anyMatch(cells.filter(({ h3Index }) => areaTotals.has(h3Index)))
  );
}

/** Say why no area is listed, and what could change that. */
export function explainEmpty(view: ShortlistPanelViewState): string {
  if (view.loading) return "Updating reachable areas...";
  if (onlyTotalsMissing(view)) {
    return "Total cost isn't known for any area that matches your filters.";
  }
  if (view.areaLimitsLabel) {
    return "No areas match all your filters. Try relaxing one.";
  }
  return view.maxCrimePer1k !== null
    ? "No areas match the active commute, rent, and crime filters."
    : "No station areas match your current commute and rent filters.";
}
