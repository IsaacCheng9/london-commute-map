import { describe, expect, it } from "vitest";
import { rankWhatMatters } from "../src/map/whatMatters";
import type { AspectKey } from "../src/map/areaAspects";
import type { AreaFigures } from "../src/worker/types";

// The first area is best at everything, and the last is unknown or too far.
const figures: AreaFigures = {
  h3Indexes: ["best", "good", "middle", "poor", "worst", "none"],
  noiseDb: Uint8Array.of(0, 45, 52, 58, 70, 255),
  no2Ugm3X10: Uint16Array.of(80, 90, 120, 150, 200, 0),
  greenSpacePct: Uint8Array.of(60, 40, 12, 5, 0, 255),
  parkWalkMins: Uint8Array.of(0, 3, 8, 15, 25, 255),
  schoolWalkMins: { good_any: Uint8Array.of(2, 4, 8, 15, 25, 255) },
};
const rank = (...matters: AspectKey[]) =>
  rankWhatMatters(figures, matters, "good_any")!;

describe("rankWhatMatters", () => {
  it("leaves Best match alone if nothing ticked can be answered", () => {
    expect(rankWhatMatters(figures, [], "good_any")).toBeNull();
    expect(rankWhatMatters(figures, ["gym"], "good_any")).toBeNull();
    expect(rankWhatMatters(undefined, ["quiet"], "good_any")).toBeNull();
    expect(rankWhatMatters(null, ["quiet"], "good_any")).toBeNull();
  });

  it("takes 60% of the score from Best match, and shares out the rest", () => {
    // Lower is better, so only what an area misses out on adds to its score.
    expect(rank("quiet").blend(0.5, "best")).toBeCloseTo(0.3);
    expect(rank("quiet").blend(0.5, "worst")).toBeCloseTo(0.7);
    expect(rank("quiet", "parks").blend(0.5, "best")).toBeCloseTo(0.3);
    expect(rank("quiet", "parks").blend(0, "poor")).toBeCloseTo(
      (rank("quiet").blend(0, "poor") + rank("parks").blend(0, "poor")) / 2,
    );
  });

  it("ignores anything the data can't answer", () => {
    expect(rank("quiet", "gym").blend(0.5, "poor")).toBe(
      rank("quiet").blend(0.5, "poor"),
    );
    expect(rank("quiet", "gym").explain("poor")).toBe("58 dB");
    expect(rank("quiet", "gym").label).toBe("Quiet streets");
    expect(rank("quiet", "parks").label).toBe("Quiet streets, Park");
  });

  it("treats the best areas alike, so that remote ones don't win", () => {
    const { blend } = rank("quiet");
    expect(blend(0.5, "good")).toBe(blend(0.5, "best"));
    // It beats half of the others, which is 5/7 of the way to the best 30%.
    expect(blend(0, "middle")).toBeCloseTo(0.4 * (2 / 7), 5);
  });

  it("puts areas with more green space first", () => {
    const { label, blend, explain } = rank("green");
    expect(label).toBe("Green space");
    expect(blend(0.5, "best")).toBeCloseTo(0.3);
    expect(blend(0.5, "worst")).toBeCloseTo(0.7);
    expect(blend(0.5, "none")).toBeCloseTo(0.5);
    expect(explain("middle")).toBe("12% green space");
    expect(explain("worst")).toBe("0% green space");
    expect(explain("none")).toBe("green space unknown");
  });

  it("counts an unknown figure as halfway, but nothing within 5 km as worst", () => {
    expect(rank("quiet").blend(0.5, "none")).toBeCloseTo(0.5);
    expect(rank("quiet").blend(0.5, "elsewhere")).toBeCloseTo(0.5);
    expect(rank("parks").blend(0.5, "none")).toBeCloseTo(0.7);
  });

  it("says how an area does on each thing", () => {
    const { explain } = rank("quiet", "air", "parks", "schools");
    expect(explain("middle")).toBe(
      "52 dB, NO\u2082 12 \u00b5g/m\u00b3, park 8 min walk, good school 8 min walk",
    );
    expect(explain("best")).toBe(
      "under 40 dB, NO\u2082 8 \u00b5g/m\u00b3, park <1 min walk, good school 2 min walk",
    );
    expect(explain("none")).toBe(
      "noise unknown, air quality unknown, no park within 5 km, no good school within 5 km",
    );
    expect(rank("parks").explain("elsewhere")).toBe("park unknown");
  });
});

describe("rankWhatMatters cache", () => {
  it("keeps the same answer while the inputs are the same objects", () => {
    const matters: AspectKey[] = ["quiet", "parks"];
    const first = rankWhatMatters(figures, matters, "good_any")!;
    // The panels ask again on every redraw with the same state.
    expect(rankWhatMatters(figures, matters, "good_any")).toBe(first);

    // Prime the cache with the baseline before each single-input change so
    // dropping any field from the key fails this test.
    const beforeMatters = rankWhatMatters(figures, matters, "good_any")!;
    expect(rankWhatMatters(figures, ["quiet", "parks"], "good_any")).not.toBe(
      beforeMatters,
    );

    const beforeFigures = rankWhatMatters(figures, matters, "good_any")!;
    const other = { ...figures, h3Indexes: [...figures.h3Indexes] };
    expect(rankWhatMatters(other, matters, "good_any")).not.toBe(
      beforeFigures,
    );

    const beforeSchool = rankWhatMatters(figures, matters, "good_any")!;
    expect(rankWhatMatters(figures, matters, "expected_any")).not.toBe(
      beforeSchool,
    );
  });
});
