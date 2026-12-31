/** Say what each area's row shows. To show more, add a fact to its list. */
import { tidyAreaName } from "../areaName";
import { formatHousing } from "../housing";
import type { ShortlistArea, ShortlistSortBy } from "./ranking";

/** One thing to know about an area, in a few words. */
export interface Fact {
  /** Name it in the page, for styles and tests. */
  readonly id: string;
  readonly text: string;
  /** Whether the list is ranked by this. */
  readonly isPrimary?: boolean;
  readonly isMissing?: boolean;
}

export interface AreaRow {
  readonly name: string;
  /** Facts on one line under the name, in order. */
  readonly facts: readonly (Fact | false)[];
  /** Facts on the right, one above the other. */
  readonly costs: readonly (Fact | false)[];
}

export function describeArea(
  area: ShortlistArea,
  sortBy: ShortlistSortBy,
): AreaRow {
  const { activeMins, crimeRatePer1k, rentGbp, totalGbp, walkMins } = area;
  const name = tidyAreaName(area.stationName);
  return {
    name: area.isApproximateStation ? `Near ${name}` : name,
    facts: [
      {
        id: "commute",
        text: `${activeMins}m`,
        isPrimary: sortBy === "commute",
      },
      walkMins !== null && {
        id: "walk",
        text: `${walkMins}m ${area.accessMode ?? "walk"}`,
      },
      crimeRatePer1k > 0 && {
        id: "crime",
        text: `${Math.max(1, Math.round(crimeRatePer1k))}/1k`,
      },
    ],
    costs: [
      {
        id: "rent",
        text: formatHousing(rentGbp, "/mo"),
        isPrimary: rentGbp > 0 && sortBy === "rent",
        isMissing: rentGbp <= 0,
      },
      totalGbp !== undefined && {
        id: "total",
        text: `${area.upTo ? "Up to " : ""}\u00a3${totalGbp.toLocaleString("en-GB")} total`,
        isPrimary: sortBy === "total",
      },
    ],
  };
}
