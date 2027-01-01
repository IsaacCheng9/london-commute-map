/** Say in words what Top areas shows, and why it can be empty. */
import {
  formatMaxChanges,
  formatRentBedroomShortLabel,
} from "../../worker/types";
import { dayText } from "../figureInfo";
import type { ShortlistPanelViewState } from "./panel";
import { buildTopAreasShortlist } from "./ranking";
import {
  SHORTLIST_WEIGHT_PRESETS,
  getShortlistWeightPresetId,
} from "./weights";

/** Say what the areas were searched for, as the list can cover the filters. */
export function describeSearch(view: ShortlistPanelViewState): string {
  const { maxChanges, maxRentGbp } = view;
  const office = view.coupleMode ? "both workplaces" : view.workplaceLabel;
  const size =
    view.rentBedrooms === "all"
      ? "Any size"
      : formatRentBedroomShortLabel(view.rentBedrooms);
  const search = [
    `${size} within ${view.maxCutoffMins} min of ${office ?? "work"} ${dayText[view.mode][0]}`,
    maxRentGbp !== null && `rent up to \u00a3${maxRentGbp.toLocaleString("en-GB")}`,
    maxChanges !== null && formatMaxChanges(maxChanges).toLowerCase(),
  ];
  return [
    // Lead with this, as a phone cuts the end off.
    view.addingBuses && "Buses loading",
    search.filter(Boolean).join(", "),
    view.areaLimitsLabel,
  ]
    .filter(Boolean)
    .join(". ");
}

/** Say which settings under Tune aren't the usual ones. */
export function describeTuning(view: ShortlistPanelViewState): string {
  const { maxCrimePer1k, sortBy, weights } = view;
  const chosen = getShortlistWeightPresetId(weights);
  const preset = SHORTLIST_WEIGHT_PRESETS.find(({ id }) => id === chosen);
  return [
    sortBy === "best" && chosen !== "balanced" && (preset?.label ?? "Tuned"),
    maxCrimePer1k !== null && `Crime up to ${maxCrimePer1k} per 1,000`,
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
