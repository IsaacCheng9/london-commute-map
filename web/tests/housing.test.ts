import { describe, expect, it } from "vitest";
import { formatHousing } from "../src/ui/housing";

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
