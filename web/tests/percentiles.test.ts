import { describe, expect, it } from "vitest";
import {
  getCommutePercentile,
  getRentPercentile,
  getTotalPercentile,
  MIN_PERCENTILE_SAMPLE,
  PERCENTILE_DOT_COLOURS,
} from "../src/ui/areaDetails/percentiles";
import type { HexCommuteCell } from "../src/worker/types";

function makeCells(
  specs: readonly {
    readonly p50?: number | null;
    readonly p90?: number | null;
    readonly sched?: number | null;
    readonly rent1?: number;
    readonly rent2?: number;
    readonly rentAll?: number;
  }[],
): HexCommuteCell[] {
  return specs.map((spec, index) => ({
    h3Index: `89194ad168${index.toString(16).padStart(5, "0")}`,
    scheduledMins: "sched" in spec ? (spec.sched ?? null) : (spec.p50 ?? null),
    p50Mins: spec.p50 ?? null,
    p90Mins: "p90" in spec ? (spec.p90 ?? null) : (spec.p50 ?? null),
    medianRentGbp: spec.rentAll ?? spec.rent1 ?? 0,
    medianRent1BedGbp: spec.rent1 ?? 0,
    medianRent2BedGbp: spec.rent2 ?? 0,
    medianPriceKGbp: 500,
  }));
}

describe("area details percentile dots", () => {
  it("omits dots when there are too few areas or the value is missing", () => {
    const tooFew = makeCells(
      Array.from({ length: MIN_PERCENTILE_SAMPLE - 1 }, (_, i) => ({
        p50: 20 + i * 5,
        rent1: 1500 + i * 100,
      })),
    );
    expect(getCommutePercentile(tooFew, "p50", 20)).toBeNull();
    expect(getRentPercentile(tooFew, "p50", "1bed", 1500)).toBeNull();
    expect(getCommutePercentile(undefined, "p50", 20)).toBeNull();
    expect(getRentPercentile(undefined, "p50", "1bed", 1500)).toBeNull();

    const enough = makeCells(
      Array.from({ length: 10 }, (_, i) => ({
        p50: 15 + i * 5,
        rent1: 1400 + i * 100,
      })),
    );
    expect(getCommutePercentile(enough, "p50", null)).toBeNull();
    expect(getRentPercentile(enough, "p50", "1bed", null)).toBeNull();
    expect(getRentPercentile(enough, "p50", "1bed", 0)).toBeNull();
  });

  it("rates commute and rent percentiles across the five colour bands", () => {
    const cells = makeCells(
      Array.from({ length: 100 }, (_, i) => ({
        p50: 10 + i,
        p90: 15 + i,
        rent1: 1200 + i * 20,
        rent2: 1800 + i * 30,
      })),
    );

    const fastest = getCommutePercentile(cells, "p50", 10)!;
    expect(fastest).toEqual({
      betterPct: 99,
      band: 1,
      color: PERCENTILE_DOT_COLOURS[0],
      title: "Faster than 99% of reachable areas",
    });

    const good = getCommutePercentile(cells, "p50", 33)!;
    expect(good).toEqual({
      betterPct: 76,
      band: 2,
      color: PERCENTILE_DOT_COLOURS[1],
      title: "Faster than 76% of reachable areas",
    });

    const mid = getCommutePercentile(cells, "p50", 59)!;
    expect(mid.band).toBe(3);
    expect(mid.color).toBe(PERCENTILE_DOT_COLOURS[2]);

    const poor = getCommutePercentile(cells, "p50", 79)!;
    expect(poor.band).toBe(4);
    expect(poor.color).toBe(PERCENTILE_DOT_COLOURS[3]);

    const slowest = getCommutePercentile(cells, "p50", 109)!;
    expect(slowest).toEqual({
      betterPct: 0,
      band: 5,
      color: PERCENTILE_DOT_COLOURS[4],
      title: "Faster than under 1% of reachable areas",
    });

    // Rent uses the selected bedroom band independently.
    const rent1 = getRentPercentile(cells, "p50", "1bed", 1200 + 37 * 20)!;
    expect(rent1).toEqual({
      betterPct: 62,
      band: 2,
      color: PERCENTILE_DOT_COLOURS[1],
      title: "Cheaper than 62% of reachable areas",
    });

    const rent2 = getRentPercentile(cells, "p50", "2bed", 1800 + 89 * 30)!;
    expect(rent2).toEqual({
      betterPct: 10,
      band: 5,
      color: PERCENTILE_DOT_COLOURS[4],
      title: "Cheaper than 10% of reachable areas",
    });
  });

  it("ignores unreachable cells and missing rents, and re-filters when mode changes", () => {
    const cells = makeCells([
      // Unreachable in p50 and p90, but priced cheaply to verify exclusion.
      { p50: null, p90: null, rent1: 800 },
      { p50: null, p90: null, rent1: 900 },
      // Reachable in p50 only (too late on a bad day): included for p50, excluded for p90.
      { p50: 55, p90: null, rent1: 3000 },
      { p50: 58, p90: null, rent1: 3200 },
      { p50: 59, p90: null, rent1: 3400 },
      // Reachable in both p50 and p90.
      { p50: 20, p90: 25, rent1: 1500 },
      { p50: 25, p90: 30, rent1: 1700 },
      { p50: 30, p90: 35, rent1: 1900 },
      { p50: 35, p90: 40, rent1: 2100 },
      { p50: 40, p90: 45, rent1: 2300 },
    ]);

    // In p90, 4 out of 5 reachable cells are strictly slower than 25 min -> 80%.
    expect(getCommutePercentile(cells, "p90", 25)).toMatchObject({
      betterPct: 80,
      band: 1,
      title: "Faster than 80% of reachable areas",
    });
    // In p90, the 5 reachable cells have rents 1500..2300; 2 out of 5 are > 1900 -> 40%.
    // The 800/900 unreachable cells and 3000..3400 p50-only cells are excluded.
    expect(getRentPercentile(cells, "p90", "1bed", 1900)).toMatchObject({
      betterPct: 40,
      band: 3,
      title: "Cheaper than 40% of reachable areas",
    });
    // Switching to p50 on the same cells array uses a distinct cache entry:
    // 8 reachable cells (1500..2300 and 3000..3400); 5 out of 8 are > 1900 -> 63%.
    expect(getRentPercentile(cells, "p50", "1bed", 1900)).toMatchObject({
      betterPct: 63,
      band: 2,
      title: "Cheaper than 63% of reachable areas",
    });
  });

  it("counts strictly slower/pricier cells on ties, clamps top rank at 99%, and keeps under-1% consistent", () => {
    const cells = makeCells(
      Array.from({ length: 1000 }, (_, i) => ({
        p50: i < 500 ? 30 : i < 994 ? 45 : 60,
        rent1: i === 0 ? 1000 : 2000,
      })),
    );
    expect(getCommutePercentile(cells, "p50", 30)?.betterPct).toBe(50);
    // 6 / 1000 = 0.6%: rawPct < 1 must keep betterPct = 0 alongside "under 1%".
    expect(getCommutePercentile(cells, "p50", 45)).toEqual({
      betterPct: 0,
      band: 5,
      color: PERCENTILE_DOT_COLOURS[4],
      title: "Faster than under 1% of reachable areas",
    });
    // 999 / 1000 = 99.9% clamps cleanly to 99%, never 100%.
    expect(getRentPercentile(cells, "p50", "1bed", 1000)?.betterPct).toBe(99);
    expect(getRentPercentile(cells, "p50", "1bed", 1000)?.title).toBe(
      "Cheaper than 99% of reachable areas",
    );
  });

  it("rates monthly totals across areaTotals and omits dots for missing or small samples", () => {
    const tooFew = new Map(
      Array.from({ length: MIN_PERCENTILE_SAMPLE - 1 }, (_, i) => [
        `hex-${i}`,
        1600 + i * 100,
      ]),
    );
    expect(getTotalPercentile(tooFew, 1600)).toBeNull();
    expect(getTotalPercentile(null, 1600)).toBeNull();
    expect(getTotalPercentile(undefined, 1600)).toBeNull();

    const areaTotals = new Map<string, number>(
      Array.from({ length: 100 }, (_, i) => [`hex-${i}`, 1500 + i * 25]),
    );
    // Non-positive and non-finite map entries are ignored.
    areaTotals.set("zero", 0);
    areaTotals.set("nan", Number.NaN);

    expect(getTotalPercentile(areaTotals, null)).toBeNull();
    expect(getTotalPercentile(areaTotals, 0)).toBeNull();
    expect(getTotalPercentile(areaTotals, -100)).toBeNull();
    expect(getTotalPercentile(areaTotals, Number.NaN)).toBeNull();

    expect(getTotalPercentile(areaTotals, 1500)).toEqual({
      betterPct: 99,
      band: 1,
      color: PERCENTILE_DOT_COLOURS[0],
      title: "Cheaper total than 99% of priced areas",
    });

    // 37th index (1500 + 37*25 = 2425): 62 strictly pricier out of 100 -> 62%.
    expect(getTotalPercentile(areaTotals, 1500 + 37 * 25)).toEqual({
      betterPct: 62,
      band: 2,
      color: PERCENTILE_DOT_COLOURS[1],
      title: "Cheaper total than 62% of priced areas",
    });

    expect(getTotalPercentile(areaTotals, 1500 + 99 * 25)).toEqual({
      betterPct: 0,
      band: 5,
      color: PERCENTILE_DOT_COLOURS[4],
      title: "Cheaper total than under 1% of priced areas",
    });
  });
});
