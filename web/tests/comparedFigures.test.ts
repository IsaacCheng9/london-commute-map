import { describe, expect, it } from "vitest";
import {
  compareFigures,
  warmComparedFigures,
} from "../src/worker/comparedFigures";
import { ASPECTS } from "../src/map/areaAspects";
import { SCALES, findStep, type FigureScale } from "../src/map/figureScales";
import { rateAir } from "../src/ui/figureInfo";
import type { NeighbourhoodSnapshot } from "../src/worker/snapshotClient";
import type { ComparedKey } from "../src/worker/types";
import figurePercentiles from "./figurePercentiles.json";

/** Real figures at every percent of the map, from December 2026. */
const columns: readonly (readonly [ComparedKey, keyof typeof figurePercentiles])[] = [
  ["park", "parkWalkMins"],
  ["shop", "supermarketWalkMins"],
  ["convenience", "convenienceWalkMins"],
  ["gym", "gymWalkMins"],
  ["gp", "gpWalkMins"],
  ["good_any", "schoolWalkMins"],
  ["hospital", "hospitalWalkMins"],
  ["green", "greenSpacePct"],
  ["gigabit", "gigabitPct"],
  ["mbps100", "broadband100Pct"],
  ["mbps30", "broadband30Pct"],
  ["no2", "no2Ugm3X10"],
  ["pm25", "pm25Ugm3X10"],
  ["noise", "noiseDb"],
  ["flood", "floodPct"],
];

/** Give the level of each figure, with only these on the map. */
const levels = (
  key: ComparedKey,
  name: keyof typeof figurePercentiles,
  values: readonly number[],
) => {
  const column = Uint16Array.from(values);
  const areas = { [name]: column } as unknown as NeighbourhoodSnapshot;
  const schools =
    key === "good_any"
      ? [["good_any", Uint8Array.from(values)] as const]
      : [];
  return values.map((_, area) => {
    const compared = compareFigures(areas, area, schools);
    expect(Object.keys(compared)).toEqual([key]);
    return compared[key]!.level;
  });
};

describe("comparing a figure with the rest of the map", () => {
  // The last figure in each step but the worst, as stored.
  it.each<[keyof typeof SCALES, number[]]>([
    ["walk", [5, 10, 20, 30]],
    ["hospital", [15, 30, 45, 60]],
    ["noise", [46, 50, 54, 59]],
    ["flood", [1, 4, 9, 29]],
    ["no2", [80, 100, 150, 200]],
    ["pm25", [40, 50, 80, 90]],
    ["green", [20, 15, 10, 5]],
    ["broadband", [100, 90, 70, 50]],
    ["mbps30", [100, 95, 90, 80]],
    ["crime", [39.9, 59.9, 79.9, 109.9]],
  ])("starts each step of %s where it should", (key, lasts) => {
    const scale: FigureScale = SCALES[key];
    const next = key === "crime" ? 0.1 : scale.moreIsBetter ? -1 : 1;
    const steps = lasts.map((last) => [
      findStep(scale, last),
      findStep(scale, last + next),
    ]);
    expect(steps).toEqual([[1, 2], [2, 3], [3, 4], [4, 5]]);
  });

  it.each(columns)("spreads the map over the steps for %s", (key, name) => {
    const found = levels(key, name, figurePercentiles[name]);
    const shares = [1, 2, 3, 4, 5].map(
      (step) => found.filter((level) => level === step).length,
    );
    // Nowhere meets the guideline for PM2.5, so none of it can be green.
    if (key === "pm25") expect(shares.slice(0, 2)).toEqual([0, 0]);
    // Most of the map has the most of this that there can be.
    else if (key === "mbps30") expect(shares[0]).toBeGreaterThan(75);
    else {
      // Few areas are far from a park, which uses the same limits as a gym.
      expect(Math.min(...shares)).toBeGreaterThanOrEqual(key === "park" ? 2 : 4);
      expect(Math.max(...shares)).toBeLessThanOrEqual(47);
    }
  });

  // The last good figure and the first bad one, whatever the rest are like.
  it.each<[ComparedKey, keyof typeof figurePercentiles, number, number]>([
    ["park", "parkWalkMins", 10, 25],
    ["shop", "supermarketWalkMins", 10, 25],
    ["convenience", "convenienceWalkMins", 10, 25],
    ["gym", "gymWalkMins", 10, 25],
    ["gp", "gpWalkMins", 10, 25],
    ["good_any", "schoolWalkMins", 10, 25],
    ["hospital", "hospitalWalkMins", 20, 46],
    ["green", "greenSpacePct", 20, 5],
    ["gigabit", "gigabitPct", 90, 50],
    ["mbps100", "broadband100Pct", 90, 50],
    ["mbps30", "broadband30Pct", 95, 80],
    ["no2", "no2Ugm3X10", 100, 101],
    ["pm25", "pm25Ugm3X10", 50, 51],
    ["noise", "noiseDb", 50, 60],
    ["flood", "floodPct", 4, 30],
  ])("never calls a good %s bad, or a bad one good", (key, name, good, bad) => {
    const extremes = [1, 1, 1, 200, 200, 200];
    const [best, worst] = levels(key, name, [good, bad, ...extremes]);
    expect(best).toBeLessThanOrEqual(2);
    expect(worst).toBeGreaterThanOrEqual(3);
  });

  it.each([
    ["no2", "no2Ugm3X10", 10],
    ["pm25", "pm25Ugm3X10", 5],
  ] as const)("agrees with the words for %s", (kind, name, guideline) => {
    const values = Array.from({ length: 450 }, (_, i) => i + 1);
    levels(kind, name, values).forEach((level, i) => {
      const { rating } = rateAir(kind, values[i]! / 10)!;
      expect(level <= 2).toBe(rating === "Meets WHO guideline");
      expect(level <= 2).toBe(values[i]! <= guideline * 10);
      if (!rating.includes("WHO")) expect(level).toBe(5);
    });
  });

  it("only calls a walk close or long in a sentence if its dot agrees", () => {
    const { good, bad } = ASPECTS.parks;
    const walks = [good.limit, bad.limit, 255];
    const [close, long, tooFar] = levels("park", "parkWalkMins", walks);
    expect(bad.limit).toBe(25);
    expect(close).toBe(2);
    expect(long).toBe(4);
    expect(tooFar).toBe(5);
  });

  it("keeps a figure's level when the rest of the map changes", () => {
    expect(levels("noise", "noiseDb", [51, 40, 40, 40, 40, 40])[0]).toBe(3);
    expect(levels("noise", "noiseDb", [51, 70, 70, 70, 70, 70])[0]).toBe(3);
  });

  it.each([
    ["greenSpacePct", 255],
    ["gigabitPct", 255],
    ["broadband100Pct", 255],
    ["broadband30Pct", 255],
    ["no2Ugm3X10", 0],
    ["pm25Ugm3X10", 0],
    ["noiseDb", 255],
    ["floodPct", 255],
  ])("doesn't compare an unknown %s", (name, unknown) => {
    const areas = { [name]: Uint8Array.of(unknown, 20, 30) };
    const compare = (area: number) =>
      Object.values(
        compareFigures(areas as unknown as NeighbourhoodSnapshot, area, []),
      );
    expect(compare(0)).toEqual([]);
    // The unknown area doesn't count towards the others either.
    expect(compare(1).concat(compare(2)).map((it) => it?.matchesPct).sort())
      .toEqual([100, 50]);
  });

  it("says how much of the map a figure matches or beats", () => {
    const areas = { greenSpacePct: Uint8Array.of(95, 60, 255, 255) };
    const match = (area: number) =>
      compareFigures(areas as unknown as NeighbourhoodSnapshot, area, []).green
        ?.matchesPct;
    expect([0, 1, 2, 9].map(match)).toEqual([100, 50, undefined, undefined]);
  });

  it("warms every column tally, even where the first area is unknown", () => {
    const countReads = (raw: Uint8Array) => {
      let reads = 0;
      const column = new Proxy(raw, {
        get(target, prop) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) reads += 1;
          return Reflect.get(target, prop, target);
        },
      });
      return {
        column,
        get reads() {
          return reads;
        },
        reset() {
          reads = 0;
        },
      };
    };
    const noise = countReads(Uint8Array.of(255, 60, 50, 40, 55));
    const school = countReads(Uint8Array.of(255, 10, 5, 15, 20));
    const areas = { noiseDb: noise.column } as unknown as NeighbourhoodSnapshot;
    const schools = [["good_any", school.column]] as const;
    warmComparedFigures(areas, schools);
    expect(noise.reads).toBe(5);
    expect(school.reads).toBe(5);
    noise.reset();
    school.reset();
    const compared = compareFigures(areas, 1, schools);
    expect(compared.noise?.matchesPct).toBe(25);
    expect(compared.good_any?.matchesPct).toBe(80);
    expect(noise.reads).toBe(1);
    expect(school.reads).toBe(1);
  });
});
