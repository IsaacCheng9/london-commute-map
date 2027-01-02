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
    scheduledMins: spec.sched ?? spec.p50 ?? null,
    p50Mins: spec.p50 ?? null,
    p90Mins: spec.p90 ?? spec.p50 ?? null,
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
    expect(getRentPercentile(tooFew, "1bed", 1500)).toBeNull();
    expect(getCommutePercentile(undefined, "p50", 20)).toBeNull();
    expect(getRentPercentile(undefined, "1bed", 1500)).toBeNull();

    const enough = makeCells(
      Array.from({ length: 10 }, (_, i) => ({
        p50: 15 + i * 5,
        rent1: 1400 + i * 100,
      })),
    );
    expect(getCommutePercentile(enough, "p50", null)).toBeNull();
    expect(getRentPercentile(enough, "1bed", null)).toBeNull();
    expect(getRentPercentile(enough, "1bed", 0)).toBeNull();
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
    const rent1 = getRentPercentile(cells, "1bed", 1200 + 37 * 20)!;
    expect(rent1).toEqual({
      betterPct: 62,
      band: 2,
      color: PERCENTILE_DOT_COLOURS[1],
      title: "Cheaper than 62% of areas on the map",
    });

    const rent2 = getRentPercentile(cells, "2bed", 1800 + 89 * 30)!;
    expect(rent2).toEqual({
      betterPct: 10,
      band: 5,
      color: PERCENTILE_DOT_COLOURS[4],
      title: "Cheaper than 10% of areas on the map",
    });
  });

  it("ignores unreachable cells and missing rents when counting the sample", () => {
    const cells = makeCells([
      { p50: null, rent1: 0 },
      { p50: null, rent1: 0 },
      { p50: 20, rent1: 1500 },
      { p50: 25, rent1: 1700 },
      { p50: 30, rent1: 1900 },
      { p50: 35, rent1: 2100 },
      { p50: 40, rent1: 2300 },
    ]);

    // 4 out of 5 reachable cells are strictly slower than 20 min -> 80%.
    expect(getCommutePercentile(cells, "p50", 20)).toMatchObject({
      betterPct: 80,
      band: 1,
      title: "Faster than 80% of reachable areas",
    });
    // 2 out of 5 priced cells are strictly pricier than 1900 -> 40%.
    expect(getRentPercentile(cells, "1bed", 1900)).toMatchObject({
      betterPct: 40,
      band: 3,
      title: "Cheaper than 40% of areas on the map",
    });
  });

  it("counts strictly slower/pricier cells on ties and clamps top rank at 99%", () => {
    const cells = makeCells(
      Array.from({ length: 1000 }, (_, i) => ({
        p50: i < 500 ? 30 : 45,
        rent1: i === 0 ? 1000 : 2000,
      })),
    );
    expect(getCommutePercentile(cells, "p50", 30)?.betterPct).toBe(50);
    // 999 / 1000 = 99.9% clamps cleanly to 99%, never 100%.
    expect(getRentPercentile(cells, "1bed", 1000)?.betterPct).toBe(99);
    expect(getRentPercentile(cells, "1bed", 1000)?.title).toBe(
      "Cheaper than 99% of areas on the map",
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
      title: "Cheaper total than 99% of areas on the map",
    });

    // 37th index (1500 + 37*25 = 2425): 62 strictly pricier out of 100 -> 62%.
    expect(getTotalPercentile(areaTotals, 1500 + 37 * 25)).toEqual({
      betterPct: 62,
      band: 2,
      color: PERCENTILE_DOT_COLOURS[1],
      title: "Cheaper total than 62% of areas on the map",
    });

    expect(getTotalPercentile(areaTotals, 1500 + 99 * 25)).toEqual({
      betterPct: 0,
      band: 5,
      color: PERCENTILE_DOT_COLOURS[4],
      title: "Cheaper total than under 1% of areas on the map",
    });
  });
});
