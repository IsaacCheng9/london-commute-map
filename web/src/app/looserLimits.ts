/** Work out which limit to loosen while no area fits. */
import { findLooserLimits, type LooserLimits } from "../ui/findLooserLimits";
import type { MapTotals } from "./mapTotals";
import { state } from "./store";

export interface LooserLimitsNeeds {
  readonly totals: Pick<MapTotals, "areaTotals">;
}

export type LooserLimitFinder = ReturnType<typeof createLooserLimits>;

export function createLooserLimits({ totals }: LooserLimitsNeeds) {
  let latest: LooserLimits | undefined;
  return {
    get latest(): LooserLimits | undefined {
      return latest;
    },
    /** Look again after any change, given whether no area fits now. */
    update(nothingFits: boolean): void {
      latest = nothingFits
        ? findLooserLimits(state, totals.areaTotals)
        : undefined;
    },
  };
}
