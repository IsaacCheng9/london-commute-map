/** Compare an area's figures with the rest of the map. */
import { countFigures } from "../map/areaAspects";
import { SCALES, findStep, type FigureScale } from "../map/figureScales";
import type { NeighbourhoodSnapshot } from "./snapshotClient";
import type {
  ComparedFigure,
  ComparedFigures,
  ComparedKey,
  SchoolKey,
} from "./types";

type Column = Uint8Array | Uint16Array;

/** Keep the counts, as they never change for the same column. */
const tallies = new WeakMap<Column, ReturnType<typeof countFigures>>();

/** Count each known value in a column once and keep the tally. */
function tallyColumn(
  column: Column,
  unknown: number | undefined,
): ReturnType<typeof countFigures> {
  let tally = tallies.get(column);
  if (!tally) {
    tally = countFigures({ values: column, unknown });
    tallies.set(column, tally);
  }
  return tally;
}

/** Visit every neighbourhood column that area details can compare. */
function forEachColumn(
  areas: NeighbourhoodSnapshot,
  schoolColumns: readonly (readonly [SchoolKey, Uint8Array])[],
  visit: (
    key: ComparedKey,
    column: Column | undefined,
    scale: FigureScale,
  ) => void,
): void {
  const { walk, broadband } = SCALES;
  visit("park", areas.parkWalkMins, walk);
  visit("shop", areas.supermarketWalkMins, walk);
  visit("convenience", areas.convenienceWalkMins, walk);
  visit("gym", areas.gymWalkMins, walk);
  visit("gp", areas.gpWalkMins, walk);
  for (const [key, column] of schoolColumns) visit(key, column, walk);
  visit("hospital", areas.hospitalWalkMins, SCALES.hospital);
  visit("green", areas.greenSpacePct, SCALES.green);
  visit("gigabit", areas.gigabitPct, broadband);
  visit("mbps100", areas.broadband100Pct, broadband);
  visit("mbps30", areas.broadband30Pct, SCALES.mbps30);
  visit("no2", areas.no2Ugm3X10, SCALES.no2);
  visit("pm25", areas.pm25Ugm3X10, SCALES.pm25);
  visit("noise", areas.noiseDb, SCALES.noise);
  visit("flood", areas.floodPct, SCALES.flood);
}

/** Compare one area's figure with every other, or return null if unknown. */
function compareFigure(
  column: Column,
  area: number,
  scale: FigureScale,
): ComparedFigure | null {
  const { moreIsBetter, unknown } = scale;
  const value = column[area];
  if (value === undefined || value === unknown) return null;
  const { counts, known } = tallyColumn(column, unknown);
  let better = 0;
  counts.forEach((count, other) => {
    if (moreIsBetter ? other > value : other < value) better += count;
  });
  return {
    level: findStep(scale, value),
    matchesPct: Math.floor((100 * (known - better)) / known),
  };
}

/** Warm every column tally so the first opened area finds them ready. */
export function warmComparedFigures(
  areas: NeighbourhoodSnapshot,
  schoolColumns: readonly (readonly [SchoolKey, Uint8Array])[],
): void {
  forEachColumn(areas, schoolColumns, (_key, column, scale) => {
    if (column) tallyColumn(column, scale.unknown);
  });
}

/** Compare every figure that an area's details can show. */
export function compareFigures(
  areas: NeighbourhoodSnapshot,
  area: number,
  schoolColumns: readonly (readonly [SchoolKey, Uint8Array])[],
): ComparedFigures {
  const compared: Partial<Record<ComparedKey, ComparedFigure>> = {};
  forEachColumn(areas, schoolColumns, (key, column, scale) => {
    const figure = column && compareFigure(column, area, scale);
    if (figure) compared[key] = figure;
  });
  return compared;
}
