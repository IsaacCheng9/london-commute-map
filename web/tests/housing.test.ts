import { describe, expect, it } from "vitest";
import {
  formatHousing,
  formatLastSoldDate,
  formatRentTrend,
  formatSoldPriceSample,
} from "../src/ui/housing";

const OCT_14_2026_DAYS = Date.UTC(2026, 9, 14) / 86_400_000;
const LEAP_DAY_2024_DAYS = Date.UTC(2024, 1, 29) / 86_400_000;

describe("formatHousing", () => {
  it.each([0, -0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "returns 'No data' for missing or non-finite value %s",
    (value) => {
      expect(formatHousing(value, "k")).toBe("No data");
      expect(formatHousing(value, "/mo")).toBe("No data");
    },
  );

  it.each([
    [461, "\u00a3461k"],
    [999, "\u00a3999k"],
  ])("formats sub-1M sold price %i in thousands as %s", (value, expected) => {
    expect(formatHousing(value, "k")).toBe(expected);
  });

  it.each([
    [1000, "\u00a31.00M"],
    [1050, "\u00a31.05M"],
    [1254, "\u00a31.25M"],
    [1255, "\u00a31.26M"],
    [2475, "\u00a32.48M"],
    [2500, "\u00a32.50M"],
    [10500, "\u00a310.50M"],
    [12345, "\u00a312.35M"],
  ])("formats 1M+ sold price %i in millions as %s", (value, expected) => {
    expect(formatHousing(value, "k")).toBe(expected);
  });

  it.each([
    [1050, "\u00a31,050/mo"],
    [1573, "\u00a31,573/mo"],
    [2500, "\u00a32,500/mo"],
  ])("keeps monthly rent %i formatted as %s", (value, expected) => {
    expect(formatHousing(value, "/mo")).toBe(expected);
  });
});

describe("formatLastSoldDate", () => {
  it("formats valid UTC day offsets including leap day and u16 bounds", () => {
    expect(formatLastSoldDate(1)).toBe("2 Jan 1970");
    expect(formatLastSoldDate(LEAP_DAY_2024_DAYS)).toBe("29 Feb 2024");
    expect(formatLastSoldDate(OCT_14_2026_DAYS)).toBe("14 Oct 2026");
    expect(formatLastSoldDate(65535)).toBe("6 Jun 2149");
  });

  it.each([
    0,
    -1,
    65536,
    20740.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ])("returns null for invalid day offset %s", (days) => {
    expect(formatLastSoldDate(days)).toBeNull();
  });
});

describe("formatSoldPriceSample", () => {
  it("formats singular, plural, and thousands-separated counts with a last sold date", () => {
    expect(formatSoldPriceSample(1, OCT_14_2026_DAYS)).toBe(
      "1 sale \u00b7 last 14 Oct 2026",
    );
    expect(formatSoldPriceSample(14, OCT_14_2026_DAYS)).toBe(
      "14 sales \u00b7 last 14 Oct 2026",
    );
    expect(formatSoldPriceSample(1250, OCT_14_2026_DAYS)).toBe(
      "1,250 sales \u00b7 last 14 Oct 2026",
    );
  });

  it("formats count-only and date-only fallbacks cleanly", () => {
    expect(formatSoldPriceSample(1)).toBe("1 sale");
    expect(formatSoldPriceSample(14, 0)).toBe("14 sales");
    expect(formatSoldPriceSample(1250, 65536)).toBe("1,250 sales");
    expect(formatSoldPriceSample(undefined, OCT_14_2026_DAYS)).toBe(
      "Last sold 14 Oct 2026",
    );
    expect(formatSoldPriceSample(0, OCT_14_2026_DAYS)).toBe(
      "Last sold 14 Oct 2026",
    );
  });

  it("returns null when neither count nor date is valid", () => {
    expect(formatSoldPriceSample()).toBeNull();
    expect(formatSoldPriceSample(0, 0)).toBeNull();
    expect(formatSoldPriceSample(-3, 65536)).toBeNull();
    expect(formatSoldPriceSample(2.5, Number.NaN)).toBeNull();
  });
});

describe("formatRentTrend", () => {
  it("rounds rises, falls and flat rents to whole percentages", () => {
    const format = (oneYearPct: number) =>
      formatRentTrend({ month: "2026-11", oneYearPct, fiveYearPct: 39.1 });

    expect(format(3.9)).toEqual({
      oneYear: "+4% in a year",
      fiveYear: "+39% in 5 years",
      month: "Nov 2026",
    });
    expect(format(-1.5).oneYear).toBe("\u22122% in a year");
    expect(format(-0.4).oneYear).toBe("About the same in a year");
  });
});
