import { describe, expect, it, vi } from "vitest";
import {
  ASPECTS,
  ASPECT_KEYS,
  rankAspect,
  readAspect,
} from "../src/map/areaAspects";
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

describe("readAspect", () => {
  it("looks up one area's figure, apart from one that is not known", () => {
    const noise = readAspect(figures, "quiet", "good_any");
    expect(["a", "b", "d", "elsewhere"].map(noise)).toEqual([60, 0, -1, -1]);
    const air = readAspect(figures, "air", "good_any");
    expect(["a", "b"].map(air)).toEqual([300, -1]);
  });

  it("reads each aspect from its own column", () => {
    const one = (value: number) => Uint8Array.of(value);
    const area: AreaFigures = {
      h3Indexes: ["a"],
      noiseDb: one(51),
      no2Ugm3X10: Uint16Array.of(132),
      parkWalkMins: one(3),
      schoolWalkMins: { good_any: one(4) },
      supermarketWalkMins: one(5),
      gymWalkMins: one(6),
      greenSpacePct: one(7),
    };
    const read = ASPECT_KEYS.map((key) => [
      key,
      readAspect(area, key, "good_any")("a"),
    ]);
    expect(Object.fromEntries(read)).toEqual({
      quiet: 51,
      air: 132,
      green: 7,
      parks: 3,
      schools: 4,
      supermarket: 5,
      gym: 6,
    });
  });

  it("keeps a walk that is too far, and follows the kind of school", () => {
    const read = (school: SchoolKey) =>
      ["a", "c"].map(readAspect(figures, "schools", school));
    expect(read("good_any")).toEqual([5, 255]);
    expect(read("good_secondary")).toEqual([30, 20]);
  });
});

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

  it("ranks more green space higher, and none at all lowest", () => {
    const green: AreaFigures = {
      ...figures,
      greenSpacePct: Uint8Array.of(0, 40, 7, 255, 7),
    };
    const { ranks } = rankAspect(green, "green", "good_any")!;
    expect([...ranks]).toEqual([0, 1, 0.5, NaN, 0.5]);
    const read = readAspect(green, "green", "good_any");
    expect(["a", "d"].map(read)).toEqual([0, -1]);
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

  it("finds a warm rank without counting again", () => {
    // A fresh figures object, as the answers are kept per set of figures.
    const warm: AreaFigures = { ...figures, h3Indexes: [...figures.h3Indexes] };
    const find = vi.spyOn(ASPECTS.quiet, "find");
    try {
      const first = rankAspect(warm, "quiet", "good_any");
      const again = rankAspect(warm, "quiet", "good_any");
      expect(find).toHaveBeenCalledTimes(1);
      expect(again).toBe(first);
    } finally {
      find.mockRestore();
    }
  });

  it("has every aspect in the demo", () => {
    const demo = new LondonDemoEngine().getAreaFigures();
    for (const key of ASPECT_KEYS) {
      expect(rankAspect(demo, key, "good_any"), key).not.toBeNull();
    }
    const { ranks } = rankAspect(demo, "green", "good_any")!;
    expect(ranks.some((rank) => rank > 0)).toBe(true);
  });
});
