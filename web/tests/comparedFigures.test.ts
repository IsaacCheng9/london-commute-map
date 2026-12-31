import { describe, expect, it } from "vitest";
import {
  compareFigure,
  compareFigures,
} from "../src/worker/comparedFigures";
import type { NeighbourhoodSnapshot } from "../src/worker/snapshotClient";
import type { ComparedKey } from "../src/worker/types";

const WALK = { good: 10, bad: 25 };
const SHARE = { good: 90, bad: 50, moreIsBetter: true, unknown: 255 } as const;

/** Give every area's level, in the order of its figures. */
const levels = (
  values: readonly number[],
  rule: Parameters<typeof compareFigure>[2],
) => {
  const column = Uint8Array.from(values);
  return values.map((_, area) => compareFigure(column, area, rule)?.level);
};

describe("comparing a figure with the rest of the map", () => {
  it("gives each fifth of the map a level", () => {
    const walks = [2, 5, 12, 18, 20, 21, 22, 24, 30, 40];
    expect(levels(walks, WALK)).toEqual([1, 1, 2, 2, 3, 3, 4, 4, 5, 5]);
    const shares = [95, 92, 80, 75, 70, 65, 60, 55, 40, 30];
    expect(levels(shares, SHARE)).toEqual([1, 1, 2, 2, 3, 3, 4, 4, 5, 5]);
  });

  it("never calls a good figure bad, or a bad one good", () => {
    expect(levels([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], WALK)).toEqual([
      1, 1, 2, 2, 3, 3, 3, 3, 3, 3,
    ]);
    expect(levels([30, 31, 32, 33, 34, 35, 36, 37, 38, 39], WALK)).toEqual([
      3, 3, 3, 3, 3, 3, 4, 4, 5, 5,
    ]);
    // One that is neither is never the best or the worst.
    expect(levels([12, 13, 14, 15, 16], WALK)).toEqual([2, 2, 3, 4, 4]);
  });

  it("counts everywhere that shares the best or worst figure alike", () => {
    // Half of these have the most there can be.
    const shares = [100, 100, 100, 100, 100, 80, 70, 60, 55, 20];
    expect(levels(shares, SHARE)[0]).toBe(1);
    // 255 marks a walk of over 5 km, which is the longest.
    const walks = [1, 2, 3, 15, 20, 255, 255, 255, 255, 255];
    expect(levels(walks, WALK).slice(5)).toEqual([5, 5, 5, 5, 5]);
  });

  // Each figure is the best on the map, then the worst, so the level says only
  // whether it is good, neither or bad in itself.
  it.each<[ComparedKey, string, number, number, number]>([
    ["park", "parkWalkMins", 10, 25, 1],
    ["shop", "supermarketWalkMins", 10, 25, 1],
    ["convenience", "convenienceWalkMins", 10, 25, 1],
    ["gym", "gymWalkMins", 10, 25, 1],
    ["gp", "gpWalkMins", 10, 25, 1],
    ["good_any", "school", 10, 25, 1],
    ["hospital", "hospitalWalkMins", 20, 45, 1],
    ["green", "greenSpacePct", 20, 5, -1],
    ["gigabit", "gigabitPct", 90, 50, -1],
    ["mbps100", "broadband100Pct", 90, 50, -1],
    ["mbps30", "broadband30Pct", 95, 80, -1],
    ["no2", "no2Ugm3X10", 100, 101, 1],
    ["pm25", "pm25Ugm3X10", 50, 51, 1],
    ["noise", "noiseDb", 54, 60, 1],
    ["flood", "floodPct", 9, 30, 1],
  ])("knows what is good and bad for %s", (key, name, good, bad, step) => {
    const level = (value: number, others: number) => {
      const column = Uint8Array.of(value, others, others, others, others, others);
      const areas = { [name]: column } as unknown as NeighbourhoodSnapshot;
      const schools = name === "school" ? [["good_any", column] as const] : [];
      const compared = compareFigures(areas, 0, schools);
      expect(Object.keys(compared)).toEqual([key]);
      return compared[key]!.level;
    };
    const best = step > 0 ? 1 : 100;
    const worst = step > 0 ? 200 : 1;
    // The last good figure and the next one, where nowhere is better.
    expect(level(good, worst)).toBe(1);
    expect(level(good + step, worst)).toBe(good + step === bad ? 3 : 2);
    // The first bad figure and the one before it, where nowhere is worse.
    expect(level(bad, best)).toBe(5);
    expect(level(bad - step, best)).toBe(bad - step === good ? 3 : 4);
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

  it("leaves out areas without a figure", () => {
    const column = Uint8Array.from([95, 60, 255, 255]);
    expect(compareFigure(column, 2, SHARE)).toBeNull();
    expect(compareFigure(column, 9, SHARE)).toBeNull();
    expect(compareFigure(column, 0, SHARE)?.matchesPct).toBe(100);
    expect(compareFigure(column, 1, SHARE)?.matchesPct).toBe(50);
  });
});
