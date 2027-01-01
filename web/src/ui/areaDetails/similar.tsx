/** The Similar but cheaper section: places much like this one for less. */
import type { AreaDetailsView } from "../../app/areaDetails";
import {
  MAX_EXTRA_MINS,
  MIN_SAVING_GBP,
  type SimilarArea,
} from "../../map/similarAreas";
import { namePlace, nameStop, tidyAreaName } from "../areaName";
import { formatMonthlyGbp } from "../monthlyCost";
import type { AreaRow } from "../topAreas/areaRows";
import { Row } from "../topAreas/list";
import { loadingSection, type Section } from "./fold";
import type { AreaActions } from "./panel";

/** Treat commutes closer than this as the same, as for the current home. */
const MIN_SHOWN_MINS = 3;
const LIST = new Intl.ListFormat("en-GB");

const getNote = (usesTotals: boolean): string =>
  [
    `Similar means a commute at most ${MAX_EXTRA_MINS} minutes longer, with about the same green space, crime, and road and rail noise, or better. Places over your limits are left out.`,
    `The list has the two biggest savings, then the nearest other place that saves at least \u00a3${MIN_SAVING_GBP} a month. Each borough or postcode district is listed once. ${usesTotals ? "Savings count rent, council tax and travel." : "Savings are for rent alone, as a full cost isn't known here, so check what travel would cost."} Rents are estimates for a whole district.`,
  ].join("\n\n");

/** Say what differs, and then once what doesn't. */
function describeMatch(area: SimilarArea): string {
  const { extraMins, hasMoreGreen, hasLessNoise } = area;
  const mins = Math.abs(extraMins);
  const pace = extraMins < 0 ? "quicker" : "slower";
  const parts = [
    ["commute", mins >= MIN_SHOWN_MINS && `${mins} min ${pace}`],
    ["green space", hasMoreGreen && "more green space"],
    ["noise", hasLessNoise && "less noise"],
  ] as const;
  const same = parts.flatMap(([name, change]) => (change ? [] : [name]));
  const text = [
    ...parts.flatMap(([, change]) => change || []),
    ...(same.length > 0 ? [`similar ${LIST.format(same)}`] : []),
  ].join(" \u00b7 ");
  return text[0]!.toUpperCase() + text.slice(1);
}

/** Allow for travel that may cost less than its figure, on either side. */
function formatSaving({ savingGbp, upTo }: SimilarArea): string {
  const prefix = upTo && { here: "Up to ", there: "At least " }[upTo];
  return `${prefix ?? ""}${formatMonthlyGbp(savingGbp)} less`;
}

/** Give the rent too, where fares make it save much more or less. */
function describeRent({ savingGbp, rentSavingGbp }: SimilarArea): string {
  if (Math.abs(savingGbp - rentSavingGbp) < MIN_SAVING_GBP) return "";
  const gbp = Math.abs(rentSavingGbp);
  if (gbp < MIN_SAVING_GBP) return "similar rent";
  return `rent \u00a3${gbp} ${rentSavingGbp > 0 ? "less" : "more"}`;
}

function describeArea(area: SimilarArea, usesTotals: boolean): AreaRow {
  const rent = describeRent(area);
  const place = namePlace(area.h3Index);
  return {
    name: place ?? `Near ${tidyAreaName(area.stationName)}`,
    near: place && nameStop(area.stationName, place),
    facts: [{ id: "match", text: describeMatch(area) }],
    costs: [
      { id: "saving", text: `${formatSaving(area)}${usesTotals ? "" : " rent"}` },
      rent !== "" && { id: "rent-saving", text: rent },
    ],
  };
}

export function getSimilarSection(
  { details, similar }: AreaDetailsView,
  { onOpenArea }: AreaActions,
): Section | null {
  const key = "similar";
  const title = "Similar but cheaper";
  if (similar === null) return null;
  if (details.loading || !similar) return loadingSection(key, title);
  if (similar === "unknown") {
    return { key, title, line: "Too little is known here to compare" };
  }
  const { areas, usesTotals } = similar;
  const note = getNote(usesTotals);
  const rows = areas.map((area) => describeArea(area, usesTotals));
  const [first] = rows;
  if (!first) {
    const line = `Nowhere similar within your limits saves \u00a3${MIN_SAVING_GBP} a month`;
    return { key, title, line, note, content: <p className="snap-caption">{line}</p> };
  }
  const saving = first.costs[0] as { readonly text: string };
  return {
    key,
    title,
    line: `${saving.text} ${first.name.replace(/^(?:Near )?/, "near ")}`,
    note,
    content: (
      <ol className="shortlist-list">
        {rows.map((row, index) => (
          <Row
            key={areas[index]!.h3Index}
            rank={index + 1}
            row={row}
            onPick={() => onOpenArea(areas[index]!.h3Index)}
          />
        ))}
      </ol>
    ),
  };
}
