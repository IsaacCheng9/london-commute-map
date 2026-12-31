/** Work out what the comparison's columns are, and which figure is best. */
import { MAX_COMPARED_HEXES } from "../../state/appState";
import { getHomeHex } from "../../state/currentHome";
import type { Flat } from "../../state/flats";
import type { HexCommuteCell, HexExplanation } from "../../worker/types";
import { tidyAreaName } from "../areaName";
import type { ComparisonPanelViewState } from "../comparisonPanel";

/**
 * Return the minimum value across at least two valid entries when values
 * differ, so identical ties are not highlighted as a winner.
 */
export function findBestMin(values: readonly (number | null)[]): number | null {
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
  if (count < 2 || min >= max) {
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
  const name =
    exp?.bestStationName?.trim() ||
    cell?.bestStationName?.trim() ||
    cell?.nearestStationName?.trim();
  if (name) {
    return tidyAreaName(name);
  }
  if (exp) {
    return "No route";
  }
  return loading ? "Loading..." : hexId.slice(0, 9);
}

/** Count the columns, with their limit while they are only areas. */
export function formatCompareLabel(areas: number, flats: number): string {
  return flats === 0
    ? `Compare (${areas}/${MAX_COMPARED_HEXES})`
    : `Compare (${areas + flats})`;
}

/** One area or saved flat, with what is known about it so far. */
export interface Column {
  readonly hexId: string;
  /** The area's details, with a flat's own costs in place of typical ones. */
  readonly exp: HexExplanation | undefined;
  /** The area's figures from the map, which arrive before its details. */
  readonly cell: HexCommuteCell | undefined;
  readonly name: string;
  readonly flat: Flat | undefined;
  /** The area that a flat is in. */
  readonly place: string;
  /** The area without the flat's own costs. */
  readonly typical: HexExplanation | HexCommuteCell | undefined;
}

/** List the columns, with flats before areas. */
export function getColumns(view: ComparisonPanelViewState): readonly Column[] {
  const cellMap = new Map(view.cells.map((cell) => [cell.h3Index, cell]));
  const columns = [
    ...(view.flats ?? []).map((flat) => ({ flat, hexId: getHomeHex(flat) })),
    ...view.comparedHexIds.map((hexId) => ({ flat: undefined, hexId })),
  ];
  return columns.map(({ flat, hexId }) => {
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
    // Off the map, only what the user typed is known.
    const place = exp || cell || view.loading ? area : "Commute not known";
    const typical = areaExp ?? areaCell;
    return { hexId, exp, cell, name, flat, place, typical };
  });
}
