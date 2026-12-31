/** Say what each area's row shows. To show more, add a fact to its list. */
import { ASPECTS, TOO_FAR, readAspect } from "../../map/areaAspects";
import { DEFAULT_SCHOOL_KEY } from "../../worker/types";
import { tidyAreaName } from "../areaName";
import { formatHousing } from "../housing";
import type { ShortlistPanelViewState } from "./panel";
import type { ShortlistArea } from "./ranking";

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
  /** Facts under the name, in order. */
  readonly facts: readonly (Fact | false)[];
  /** Facts on the right, one above the other. */
  readonly costs: readonly (Fact | false)[];
}

/**
 * Give what matters to someone, or the walk to a park and the noise if they
 * haven't said. Leave out what isn't known until the figures have loaded.
 */
function describeSurroundings(
  hexId: string,
  {
    areaFigures: figures,
    sortBy,
    whatMatters,
  }: Pick<ShortlistPanelViewState, "areaFigures" | "sortBy" | "whatMatters">,
): readonly (Fact | false)[] {
  if (whatMatters) {
    const text = whatMatters.explain(hexId);
    return [{ id: "matters", text, isPrimary: sortBy === "best" }];
  }
  if (!figures) return [];
  const read = (key: "parks" | "quiet") =>
    readAspect(figures, key, DEFAULT_SCHOOL_KEY)(hexId);
  const park = read("parks");
  const noiseDb = read("quiet");
  return [
    park >= 0 && {
      id: "park",
      text: park === TOO_FAR ? "no park" : `park ${park || "<1"}m walk`,
    },
    noiseDb >= 0 && { id: "noise", text: ASPECTS.quiet.figure.format(noiseDb) },
  ];
}

export function describeArea(
  area: ShortlistArea,
  view: Pick<ShortlistPanelViewState, "areaFigures" | "sortBy" | "whatMatters">,
): AreaRow {
  const { sortBy } = view;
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
      ...describeSurroundings(area.hexId, view),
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
