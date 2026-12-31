import { describe, expect, it } from "vitest";
import { compareFigure } from "../src/worker/comparedFigures";

const WALK = { good: 10, bad: 25 };
const SHARE = { good: 90, bad: 50, moreIsBetter: true, unknown: 255 };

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

  it("leaves out areas without a figure", () => {
    const column = Uint8Array.from([95, 60, 255, 255]);
    expect(compareFigure(column, 2, SHARE)).toBeNull();
    expect(compareFigure(column, 9, SHARE)).toBeNull();
    expect(compareFigure(column, 0, SHARE)?.matchesPct).toBe(100);
    expect(compareFigure(column, 1, SHARE)?.matchesPct).toBe(50);
  });
});
