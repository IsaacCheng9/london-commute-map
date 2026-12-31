import { describe, expect, it, vi } from "vitest";
import { ASPECTS, ASPECT_KEYS, rankAspect } from "../src/map/areaAspects";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import type { AreaFigures, SchoolKey } from "../src/worker/types";

const figures: AreaFigures = {
  h3Indexes: ["a", "b", "c", "d", "e"],
  noiseDb: Uint8Array.of(60, 0, 55, 255, 55),
  no2Ugm3X10: Uint16Array.of(300, 0, 150, 200, 100),
  schoolWalkMins: {
    good_any: Uint8Array.of(5, 10, 255, 255, 255),
    good_secondary: Uint8Array.of(30, 25, 20, 5, 10),
    outstanding_primary: Uint8Array.of(20, 10, 255, 255, 255),
  },
};
const ranksOf = (key: (typeof ASPECT_KEYS)[number]) => [
  ...rankAspect(figures, key, "good_any")!.ranks,
];

describe("rankAspect", () => {
  it("puts the lowest figure first, with ties sharing a rank", () => {
    expect(ranksOf("quiet")).toEqual([0, 1, 0.5, NaN, 0.5]);
  });

  it("leaves out unknown figures, which columns mark differently", () => {
    const [worst, unknown, , , best] = ranksOf("air");
    expect([worst, unknown, best]).toEqual([0, NaN, 1]);
  });

  it("puts areas with nothing within 5 km last, not as unknown", () => {
    expect(ranksOf("schools")).toEqual([1, 0.75, 0.25, 0.25, 0.25]);
    expect(rankAspect(figures, "schools", "good_any")!.tooFar).toBe(255);
  });

  it("puts the highest figure first where more is better", () => {
    const find = vi.spyOn(ASPECTS.gym, "find").mockReturnValue({
      values: [0, 40, 7, 255, 7],
      unknown: 255,
      moreIsBetter: true,
    });
    const { ranks } = rankAspect({ ...figures }, "gym", "good_any")!;
    expect([...ranks]).toEqual([0, 1, 0.5, NaN, 0.5]);
    find.mockRestore();
  });

  it("uses the chosen kind of school, or the one area details fall back to", () => {
    const best = (school: SchoolKey) =>
      rankAspect(figures, "schools", school)!.ranks.indexOf(1);
    expect(best("outstanding_primary")).toBe(1);
    // Newer ratings are missing from older data.
    expect(best("expected_secondary")).toBe(3);
    expect(best("expected_primary")).toBe(0);
  });

  it("says when the data cannot answer, and keeps its answers", () => {
    expect(rankAspect(figures, "parks", "good_any")).toBeNull();
    expect(rankAspect(figures, "quiet", "good_any")).toBe(
      rankAspect(figures, "quiet", "good_any"),
    );
  });

  it("has every aspect in the demo", () => {
    const demo = new LondonDemoEngine().getAreaFigures();
    for (const key of ASPECT_KEYS) {
      expect(rankAspect(demo, key, "good_any"), key).not.toBeNull();
    }
  });
});
