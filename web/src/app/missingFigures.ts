/** Fall back from choices that need figures this map's data doesn't have. */
import { isAspect, lacksAspect } from "../map/areaAspects";
import { lacksTotals } from "../map/areaLimits";
import type { MapOverlayMode } from "../map/hexLayer";
import type { AppState } from "../state/appState";
import {
  DEFAULT_SHORTLIST_WEIGHTS,
  getShortlistWeightPresetId,
  type ShortlistWeights,
} from "../ui/topAreas/weights";

/** Swap choices that need total costs for the usual ones. */
export function withoutTotals({
  overlayMode,
  shortlistSort,
}: Pick<AppState, "overlayMode" | "shortlistSort">): Pick<
  AppState,
  "overlayMode" | "shortlistSort"
> {
  return {
    overlayMode: overlayMode === "total" ? "commute" : overlayMode,
    shortlistSort: shortlistSort === "total" ? "best" : shortlistSort,
  };
}

/** Swap every choice that needs missing figures for the usual one. */
export function withoutMissingFigures(
  chosen: AppState,
  { hasCrime, areaFigures }: Pick<AppState, "hasCrime" | "areaFigures">,
): Pick<
  AppState,
  "overlayMode" | "maxCrimePer1k" | "shortlistSort" | "shortlistWeights"
> {
  const { overlayMode, shortlistSort } = lacksTotals(areaFigures)
    ? withoutTotals(chosen)
    : chosen;
  const coercedOverlayMode: MapOverlayMode =
    (!hasCrime && overlayMode === "crime") ||
    (isAspect(overlayMode) &&
      lacksAspect(areaFigures, overlayMode, chosen.schoolKey))
      ? "commute"
      : overlayMode;
  const coercedMaxCrimePer1k: number | null = !hasCrime
    ? null
    : chosen.maxCrimePer1k;
  const coercedShortlistWeights: ShortlistWeights =
    !hasCrime &&
    getShortlistWeightPresetId(chosen.shortlistWeights) === "safety"
      ? DEFAULT_SHORTLIST_WEIGHTS
      : chosen.shortlistWeights;
  return {
    overlayMode: coercedOverlayMode,
    maxCrimePer1k: coercedMaxCrimePer1k,
    shortlistSort,
    shortlistWeights: coercedShortlistWeights,
  };
}
