/** Say what each area's row shows. To show more, add a fact to its list. */
import type { RouteLine } from "../../worker/types";
import { labelArea, type AreaLabel } from "../areaName";
import { getAreaRouteLines } from "../routeLines";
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

export interface AreaRow extends AreaLabel {
  /** Ordered unique transit lines ridden from this area, when known. */
  readonly lines?: readonly RouteLine[];
  /** Facts under the name, in order. */
  readonly facts: readonly (Fact | false)[];
  /** Facts on the right, one above the other. */
  readonly costs: readonly (Fact | false)[];
  /** Other stations in the same place. */
  readonly nearby?: readonly string[];
  /** A fact with a line to itself. */
  readonly note?: Fact;
}

type RowView = Pick<
  ShortlistPanelViewState,
  "areaTotals" | "areaTravel" | "sortBy" | "totalsUnavailable" | "whatMatters"
>;

/** Format a month's total, which takes a moment to work out. */
function describeTotal(
  { totalGbp, upTo }: ShortlistArea,
  { areaTotals, sortBy }: RowView,
): Fact {
  if (totalGbp === undefined) {
    const isMissing = Boolean(areaTotals);
    const text = isMissing ? "Total not known" : "\u2026";
    return { id: "total", text, isMissing };
  }
  const text = `${upTo ? "Up to " : ""}\u00a3${totalGbp.toLocaleString("en-GB")}`;
  return { id: "total", text, isPrimary: sortBy === "total" };
}

export function describeArea(area: ShortlistArea, view: RowView): AreaRow {
  const { sortBy, totalsUnavailable, whatMatters } = view;
  const { activeMins, nearby, rentGbp } = area;
  const rent = `\u00a3${rentGbp.toLocaleString("en-GB")}`;
  const lines = getAreaRouteLines(view.areaTravel, area.hexId);
  return {
    ...labelArea(area.hexId, area.stationName),
    lines,
    nearby,
    facts: [
      {
        id: "commute",
        text: `${activeMins} min`,
        isPrimary: sortBy === "commute",
      },
    ],
    costs:
      rentGbp > 0
        ? [
            !totalsUnavailable && describeTotal(area, view),
            {
              id: "rent",
              text: totalsUnavailable ? rent : `rent ${rent}`,
              isPrimary: sortBy === "rent",
            },
          ]
        : [{ id: "rent", text: "Not known", isMissing: true }],
    note: whatMatters
      ? {
          id: "matters",
          text: whatMatters.explain(area.hexId),
          isPrimary: sortBy === "best",
        }
      : undefined,
  };
}
