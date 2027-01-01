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

/** Compare one area's figure with every other, or return null if unknown. */
export function compareFigure(
  column: Column,
  area: number,
  scale: FigureScale,
): ComparedFigure | null {
  const { moreIsBetter, unknown } = scale;
  const value = column[area];
  if (value === undefined || value === unknown) return null;
  let tally = tallies.get(column);
  if (!tally) {
    tally = countFigures({ values: column, unknown });
    tallies.set(column, tally);
  }
  const { counts, known } = tally;
  let better = 0;
  counts.forEach((count, other) => {
    if (moreIsBetter ? other > value : other < value) better += count;
  });
  return {
    level: findStep(scale, value),
    matchesPct: Math.floor((100 * (known - better)) / known),
  };
}

/** Compare every figure that an area's details can show. */
export function compareFigures(
  areas: NeighbourhoodSnapshot,
  area: number,
  schoolColumns: readonly (readonly [SchoolKey, Uint8Array])[],
): ComparedFigures {
  const { walk, broadband } = SCALES;
  const compared: Partial<Record<ComparedKey, ComparedFigure>> = {};
  const add = (
    key: ComparedKey,
    column: Column | undefined,
    scale: FigureScale,
  ) => {
    const figure = column && compareFigure(column, area, scale);
    if (figure) compared[key] = figure;
  };
  add("park", areas.parkWalkMins, walk);
  add("shop", areas.supermarketWalkMins, walk);
  add("convenience", areas.convenienceWalkMins, walk);
  add("gym", areas.gymWalkMins, walk);
  add("gp", areas.gpWalkMins, walk);
  for (const [key, column] of schoolColumns) add(key, column, walk);
  add("hospital", areas.hospitalWalkMins, SCALES.hospital);
  add("green", areas.greenSpacePct, SCALES.green);
  add("gigabit", areas.gigabitPct, broadband);
  add("mbps100", areas.broadband100Pct, broadband);
  add("mbps30", areas.broadband30Pct, SCALES.mbps30);
  add("no2", areas.no2Ugm3X10, SCALES.no2);
  add("pm25", areas.pm25Ugm3X10, SCALES.pm25);
  add("noise", areas.noiseDb, SCALES.noise);
  add("flood", areas.floodPct, SCALES.flood);
  return compared;
}
