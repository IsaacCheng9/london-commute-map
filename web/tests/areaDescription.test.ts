import { describe, expect, it, vi } from "vitest";
import { ASPECTS } from "../src/map/areaAspects";
import { describeArea } from "../src/map/areaDescription";
import type { AreaFigures, SchoolKey } from "../src/worker/types";

const MIDDLE = {
  noise: 56,
  air: 130,
  green: 11,
  park: 15,
  school: 15,
  shop: 15,
  gym: 15,
};

/** Put one area among ten that share a middling figure for everything. */
function describeWith(
  area: Partial<typeof MIDDLE>,
  {
    crime,
    others = {},
    school = "good_any",
  }: {
    readonly crime?: Parameters<typeof describeArea>[3];
    readonly others?: Partial<typeof MIDDLE>;
    readonly school?: SchoolKey;
  } = {},
): string {
  const rest = { ...MIDDLE, ...others };
  const mine = { ...rest, ...area };
  const column = (key: keyof typeof MIDDLE) => [
    mine[key],
    ...Array<number>(10).fill(rest[key]),
  ];
  const figures: AreaFigures = {
    h3Indexes: ["mine", ..."abcdefghij"],
    noiseDb: Uint8Array.from(column("noise")),
    no2Ugm3X10: Uint16Array.from(column("air")),
    greenSpacePct: Uint8Array.from(column("green")),
    parkWalkMins: Uint8Array.from(column("park")),
    schoolWalkMins: { [school]: Uint8Array.from(column("school")) },
    supermarketWalkMins: Uint8Array.from(column("shop")),
    gymWalkMins: Uint8Array.from(column("gym")),
  };
  return describeArea(figures, "mine", school, crime);
}
const ranked = (percentileRank: number, highFootfall = false) => ({
  percentileRank,
  highFootfall,
});

describe("describeArea", () => {
  it("puts what is good before what is bad", () => {
    expect(describeWith({ noise: 45, park: 3, shop: 40 })).toBe(
      "A park close by and little road or rail noise, but a long walk to a supermarket",
    );
  });

  it("says what claims share once", () => {
    expect(describeWith({ park: 3, shop: 3, gym: 3 })).toBe(
      "A park, a supermarket and a gym close by",
    );
    expect(describeWith({ shop: 40, gym: 40 })).toBe(
      "A long walk to a supermarket or a gym",
    );
    expect(describeWith({ air: 200 }, { crime: ranked(5) })).toBe(
      "Lower crime than most of the map, but more air pollution",
    );
  });

  it("doesn't let 'close by' or 'little' seem to cover clean air", () => {
    expect(describeWith({ noise: 45, air: 80, school: 3 })).toBe(
      "A good school close by, clean air and little road or rail noise",
    );
  });

  it("mentions green space or a park, but not both for the same reason", () => {
    expect(describeWith({ green: 30, park: 3, shop: 3 })).toBe(
      "A supermarket close by and lots of green space",
    );
    expect(describeWith({ green: 3, park: 40, gym: 40 })).toBe(
      "Little public green space and a long walk to a gym",
    );
    expect(describeWith({ green: 3, park: 3 })).toBe(
      "A park close by, but little public green space",
    );
    expect(describeWith({ green: 30, park: 40 })).toBe(
      "Lots of green space, but a long walk to a park",
    );
  });

  it("says at most three things, and always something bad if there is any", () => {
    const good = { noise: 45, air: 80, park: 3, shop: 3 };
    expect(describeWith({ ...good, gym: 40 })).toBe(
      "Clean air and little road or rail noise, but a long walk to a gym",
    );
    expect(describeWith({ noise: 45, air: 80, shop: 40, gym: 40 })).toBe(
      "Little road or rail noise, but a long walk to a supermarket or a gym",
    );
    // With more good than bad, two of the three are good.
    expect(describeWith({ ...good, shop: 40, gym: 40 })).toBe(
      "Clean air and little road or rail noise, but a long walk to a supermarket",
    );
  });

  it("says nothing if nothing stands out, or about unknown figures", () => {
    expect(describeWith({})).toBe("");
    expect(describeWith({ noise: 255, air: 0 })).toBe("");
    const unknown: AreaFigures = { h3Indexes: ["mine"], schoolWalkMins: {} };
    expect(describeArea(unknown, "mine", "good_any")).toBe("");
    expect(describeArea(unknown, "elsewhere", "good_any")).toBe("");
  });

  it("says when there is no such place within 5 km", () => {
    expect(describeWith({ noise: 45, shop: 40, gym: 255 })).toBe(
      "Little road or rail noise, but a long walk to a supermarket and no gym within 5 km",
    );
    expect(describeWith({ shop: 255, gym: 255 })).toBe(
      "No supermarket or gym within 5 km",
    );
    // It says nothing where no area has one.
    expect(describeWith({ gym: 255 }, { others: { gym: 255 } })).toBe("");
  });

  it("only mentions the best and worst fifth", () => {
    // Give 101 areas different figures, so that their ranks go down from 1 to
    // 0 in hundredths, and 0.8 and 0.2 are the last to be mentioned.
    const h3Indexes = Array.from({ length: 101 }, (_, db) => `area ${db}`);
    const noiseDb = Uint8Array.from(h3Indexes.keys());
    const figures: AreaFigures = { h3Indexes, noiseDb, schoolWalkMins: {} };
    const describe = (db: number) =>
      describeArea(figures, `area ${db}`, "good_any");
    expect(describe(20)).toBe("Little road or rail noise");
    expect(describe(21)).toBe("");
    expect(describe(79)).toBe("");
    expect(describe(80)).toBe("Noisy roads or railways");
  });

  it.each([
    ["noise", 50, 51, 65, "Little road or rail noise"],
    ["noise", 60, 59, 45, "Noisy roads or railways"],
    ["air", 100, 101, 200, "Clean air"],
    ["air", 151, 150, 50, "More air pollution than most of the map"],
    ["green", 20, 19, 5, "Lots of green space"],
    ["green", 5, 6, 30, "Little public green space"],
    ["park", 10, 11, 30, "A park close by"],
    ["park", 25, 24, 3, "A long walk to a park"],
  ] as const)(
    "only says what is true without comparing: %s of %i, not %i",
    (key, isTrue, isNot, others, words) => {
      const describe = (value: number) =>
        describeWith({ [key]: value }, { others: { [key]: others } });
      expect(describe(isTrue)).toBe(words);
      expect(describe(isNot)).toBe("");
    },
  );

  it("turns its limits round where more is better", () => {
    // A gym is close by at 10, and a long walk at 25.
    const describeCount = (mine: number, others: number) => {
      const find = vi.spyOn(ASPECTS.gym, "find").mockReturnValue({
        values: [mine, ...Array<number>(10).fill(others)],
        moreIsBetter: true,
      });
      const sentence = describeWith({});
      find.mockRestore();
      return sentence;
    };
    expect(describeCount(10, 5)).toBe("A gym close by");
    expect(describeCount(9, 5)).toBe("");
    expect(describeCount(25, 40)).toBe("A long walk to a gym");
    expect(describeCount(26, 40)).toBe("");
  });

  it("compares crime with the map, and says when an area is busy", () => {
    expect(describeWith({}, { crime: ranked(70) })).toBe(
      "Higher crime than most of the map",
    );
    expect(describeWith({}, { crime: ranked(69) })).toBe("");
    expect(describeWith({}, { crime: ranked(11) })).toBe("");
    expect(describeWith({}, { crime: ranked(10) })).toBe(
      "Lower crime than most of the map",
    );
    expect(describeWith({ park: 3 }, { crime: ranked(90, true) })).toBe(
      "A park close by, but a busy area with higher crime than most of the map",
    );
  });

  it("names the kind of school measured", () => {
    const near = (school: SchoolKey) => describeWith({ school: 3 }, { school });
    expect(near("outstanding_primary")).toBe(
      "An outstanding primary school close by",
    );
    expect(near("expected_any")).toBe(
      "A school of at least the expected standard close by",
    );
  });

  it("names the school shown if the data lacks the chosen kind", () => {
    const figures: AreaFigures = {
      h3Indexes: ["mine", "a", "b"],
      noiseDb: Uint8Array.of(50, 50, 50),
      parkWalkMins: Uint8Array.of(15, 15, 15),
      schoolWalkMins: { good_any: Uint8Array.of(3, 30, 30) },
    };
    expect(describeArea(figures, "mine", "outstanding_primary")).toBe(
      "A good school close by",
    );
  });
});
