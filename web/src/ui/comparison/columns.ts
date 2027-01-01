/** Work out what the comparison's columns are, and which figure is best. */
import { getHomeHex } from "../../state/currentHome";
import type { Flat } from "../../state/flats";
import type { HexCommuteCell, HexExplanation } from "../../worker/types";
import {
  formatLabel,
  nameArea,
  namePlace,
  nameStop,
  type AreaLabel,
} from "../areaName";
import type { ComparisonPanelViewState } from "./panel";

/**
 * Return the minimum value across at least two valid entries when values
 * differ by more than a close gap, so ties are not highlighted as winners.
 */
export function findBestMin(
  values: readonly (number | null)[],
  close = 0,
): number | null {
  let count = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (value === null || !Number.isFinite(value)) {
      continue;
    }
    count += 1;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (count < 2 || max - min <= close) {
    return null;
  }
  return min;
}

function getAreaDisplayName(
  hexId: string,
  exp: HexExplanation | undefined,
  cell: HexCommuteCell | undefined,
  loading: boolean,
): string {
  const name = nameArea(cell) ?? namePlace(hexId, exp?.bestStationName);
  if (name) return name;
  if (exp) {
    return exp.neighbourhood?.boroughName?.trim() || "No route";
  }
  return loading ? "Loading..." : hexId.slice(0, 9);
}

export const formatCompareLabel = (columns: number): string =>
  `Compare (${columns})`;

/** One area or saved flat, with what is known about it so far. */
export interface Column extends AreaLabel {
  /** Tell the columns apart, as an imported flat can have any ID. */
  readonly key: string;
  readonly hexId: string;
  /** The area's details, with a flat's own costs in place of typical ones. */
  readonly exp: HexExplanation | undefined;
  /** The area's figures from the map, which arrive before its details. */
  readonly cell: HexCommuteCell | undefined;
  /** The name, with which column it is if another has the same one. */
  readonly label: string;
  readonly isRepeated: boolean;
  readonly flat: Flat | undefined;
  /** The area that a flat is in. */
  readonly place: string;
  /** The area without the flat's own costs. */
  readonly typical: HexExplanation | HexCommuteCell | undefined;
  /** What to say for a figure that needs the area's details. */
  readonly pending: string;
}

/** List the columns, with flats before areas. */
export function getColumns(view: ComparisonPanelViewState): readonly Column[] {
  const cellMap = new Map(view.cells.map((cell) => [cell.h3Index, cell]));
  const columns = [
    ...(view.flats ?? []).map((flat) => ({ flat, hexId: getHomeHex(flat) })),
    ...view.comparedHexIds.map((hexId) => ({ flat: undefined, hexId })),
  ];
  const known = columns.map(({ flat, hexId }) => {
    const areaExp = view.comparedExplanations[hexId];
    const areaCell = view.failedHexIds?.includes(hexId)
      ? undefined
      : cellMap.get(hexId);
    // Give a flat all that is known about its area, with its own costs.
    const own = flat && {
      flatRentGbp: flat.rentGbp,
      flatTaxBand: flat.councilTaxBand,
    };
    const exp = areaExp && { ...areaExp, ...own };
    const cell = areaCell && { ...areaCell, ...own };
    const area = getAreaDisplayName(hexId, exp, cell, view.loading);
    const name = flat?.name ?? area;
    const station =
      cell?.bestStationName || cell?.nearestStationName || exp?.bestStationName;
    // Off the map, only what the user typed is known.
    const place = exp || cell || view.loading ? area : "Commute not known";
    const typical = areaExp ?? areaCell;
    const pending = cell || view.loading ? "\u2026" : "Unavailable";
    const key = flat ? `flat-${flat.id}` : `area-${hexId}`;
    const near = flat ? undefined : nameStop(station, area);
    return { key, hexId, exp, cell, name, near, flat, place, typical, pending };
  });
  const labels = known.map(formatLabel);
  return known.map((column, index) => {
    const name = labels[index]!;
    const isRepeated = labels.filter((other) => other === name).length > 1;
    const label = isRepeated ? `${name} (${index + 1} of ${known.length})` : name;
    return { ...column, label, isRepeated };
  });
}
