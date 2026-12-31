/** Compare an area's figures with the rest of the map. */
import { ASPECTS, type Aspect } from "../map/areaAspects";
import {
  NEIGHBOURHOOD_NO_DATA_U8,
  type NeighbourhoodSnapshot,
} from "./snapshotClient";
import type {
  ComparedFigure,
  ComparedFigures,
  ComparedKey,
  SchoolKey,
} from "./types";

type Column = Uint8Array | Uint16Array;

interface Rule {
  /** The last figure that is good in itself, wherever else is better. */
  readonly good: number;
  /** The first figure that is bad in itself, wherever else is worse. */
  readonly bad: number;
  readonly moreIsBetter?: boolean;
  readonly unknown?: number;
}

/** Use the limits that the words describing an area do, so that they agree. */
const limitsOf = ({ good, bad }: Aspect) => ({
  good: good.limit,
  bad: bad.limit,
});

const WALK: Rule = limitsOf(ASPECTS.parks);
const share = (good: number, bad: number): Rule => ({
  good,
  bad,
  moreIsBetter: true,
  unknown: NEIGHBOURHOOD_NO_DATA_U8,
});

const RULES: Readonly<Record<Exclude<ComparedKey, SchoolKey>, Rule>> = {
  park: WALK,
  shop: WALK,
  convenience: WALK,
  gym: WALK,
  gp: WALK,
  // Few areas have a hospital close by, and most trips to one aren't on foot.
  hospital: { good: 20, bad: 45 },
  green: share(ASPECTS.green.good.limit, ASPECTS.green.bad.limit),
  gigabit: share(90, 50),
  mbps100: share(90, 50),
  // Almost everyone can get this, so lacking it is worse.
  mbps30: share(95, 80),
  // The World Health Organization's guidelines are 10 and 5, here in tenths.
  no2: { ...limitsOf(ASPECTS.air), unknown: 0 },
  pm25: { good: 50, bad: 51, unknown: 0 },
  noise: { ...limitsOf(ASPECTS.quiet), unknown: NEIGHBOURHOOD_NO_DATA_U8 },
  // Match the Low and High that area details show.
  flood: { good: 9, bad: 30, unknown: NEIGHBOURHOOD_NO_DATA_U8 },
};

const tallies = new WeakMap<Column, readonly number[]>();

/** Count the areas with each figure, once, as figures are small numbers. */
function tally(column: Column): readonly number[] {
  let counts = tallies.get(column) as number[] | undefined;
  if (!counts) {
    counts = [];
    for (const value of column) counts[value] = (counts[value] ?? 0) + 1;
    tallies.set(column, counts);
  }
  return counts;
}

/** Compare one area's figure with every other, or return null if unknown. */
export function compareFigure(
  column: Column,
  area: number,
  { good, bad, moreIsBetter = false, unknown }: Rule,
): ComparedFigure | null {
  const value = column[area];
  if (value === undefined || value === unknown) return null;
  let below = 0;
  let above = 0;
  let same = 0;
  tally(column).forEach((count, other) => {
    if (other === unknown) return;
    if (other === value) same = count;
    else if (other < value) below += count;
    else above += count;
  });
  const known = below + same + above;
  const [better, worse] = moreIsBetter ? [above, below] : [below, above];
  // Many areas can share the best or worst figure, so count all of them as
  // the best or worst fifth.
  const fifth =
    better < known / 5
      ? 1
      : worse < known / 5
        ? 5
        : Math.min(4, Math.max(2, Math.ceil((5 * (better + same / 2)) / known)));
  // A 9-minute walk isn't bad because many are shorter, nor is dirty air good
  // because most is dirtier.
  const isGood = moreIsBetter ? value >= good : value <= good;
  const isBad = moreIsBetter ? value <= bad : value >= bad;
  const [best, worst] = isGood ? [1, 3] : isBad ? [3, 5] : [2, 4];
  const level = Math.min(worst, Math.max(best, fifth));
  return {
    level: level as ComparedFigure["level"],
    matchesPct: Math.floor((100 * (known - better)) / known),
  };
}

/** Compare every figure that an area's details can show. */
export function compareFigures(
  areas: NeighbourhoodSnapshot,
  area: number,
  schoolColumns: readonly (readonly [SchoolKey, Uint8Array])[],
): ComparedFigures {
  const columns: Readonly<Record<keyof typeof RULES, Column | undefined>> = {
    park: areas.parkWalkMins,
    shop: areas.supermarketWalkMins,
    convenience: areas.convenienceWalkMins,
    gym: areas.gymWalkMins,
    gp: areas.gpWalkMins,
    hospital: areas.hospitalWalkMins,
    green: areas.greenSpacePct,
    gigabit: areas.gigabitPct,
    mbps100: areas.broadband100Pct,
    mbps30: areas.broadband30Pct,
    no2: areas.no2Ugm3X10,
    pm25: areas.pm25Ugm3X10,
    noise: areas.noiseDb,
    flood: areas.floodPct,
  };
  const compared: Partial<Record<ComparedKey, ComparedFigure>> = {};
  const add = (key: ComparedKey, column: Column | undefined, rule: Rule) => {
    const figure = column && compareFigure(column, area, rule);
    if (figure) compared[key] = figure;
  };
  for (const [key, rule] of Object.entries(RULES)) {
    add(key as ComparedKey, columns[key as keyof typeof RULES], rule);
  }
  for (const [key, column] of schoolColumns) add(key, column, WALK);
  return compared;
}
