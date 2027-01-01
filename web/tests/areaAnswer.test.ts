// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { AreaDetailsView } from "../src/app/areaDetails";
import type {
  AreaFigures,
  HexExplanation,
  ResolvedPin,
  RouteLeg,
} from "../src/worker/types";
import { TestCard } from "./areaCard";

const pin = (label: string): ResolvedPin => ({
  lat: 51.53,
  lng: -0.12,
  label,
  snappedStationId: "bank",
  snappedStationName: "Bank",
  snapWalkMins: 0,
});
const central: RouteLeg = {
  routeName: "Central line to Ealing Broadway",
  mode: "tube",
  fromStop: "Leyton",
  toStop: "Bank",
  viaStops: [],
  durationMins: 14,
  cancelRatePct: 1,
  p90DelayMins: 4,
};
const leyton: HexExplanation = {
  h3Index: "89194ad1683ffff",
  bestStationName: "Leyton",
  walkMins: 4,
  pinAWalkMins: 4,
  scheduledMins: 28,
  p50Mins: 30,
  p90Mins: 35,
  medianRentGbp: 1700,
  medianRent1BedGbp: 1435,
  medianPriceKGbp: 451,
  neighbourhood: { councilTaxBandDGbp: 2388 },
  legs: [central],
  degradationDriver: "",
  reliabilityNotice: "",
};
const limits = {
  maxCutoffMins: 60,
  maxRentGbp: 4000,
  fitsOthers: true,
  pending: false,
};

/** Read the lines above the figures. */
function answer(
  details: Partial<HexExplanation> = {},
  view: Partial<AreaDetailsView> = {},
) {
  const root = document.createElement("aside");
  const card = new TestCard(root, () => {});
  card.change(view);
  card.render({ ...leyton, ...details }, "p90", "morning", pin("Bank"), null, "wasm");
  const read = (name: string) =>
    root.querySelector(`.area-answer__${name}`)?.textContent;
  return {
    root,
    commute: read("commute"),
    cost: read("cost"),
    limits: read("limits"),
    standsOut: read("stands-out"),
    isMissed: root.querySelector(".area-answer__limits.is-missed") !== null,
  };
}

describe("the answer above an area's figures", () => {
  it("doesn't judge a time that may change, or one that is made up", () => {
    const adding = { limits: { ...limits, addingBuses: true } };
    for (const p90Mins of [35, 90]) {
      const { root, limits } = answer({ p90Mins }, adding);
      expect(limits).toBe("Adding buses\u2026 times may change");
      expect(root.querySelector(".is-met, .is-missed")).toBeNull();
    }
    expect(answer({}, { engineSource: "demo" }).limits).toBeUndefined();
  });

  it("names an area without a route after its borough", () => {
    const none = { bestStationName: undefined, walkMins: undefined };
    const read = (neighbourhood: HexExplanation["neighbourhood"]) => {
      const { root } = answer({ ...none, neighbourhood });
      return ["title", "area"].map(
        (name) => root.querySelector(`.inspector-card__${name}`)?.textContent,
      );
    };
    expect(read({ boroughName: "Dartford", outcode: "DA2" })).toEqual(["Dartford", "DA2"]);
    expect(read(undefined)).toEqual(["No route available", undefined]);
  });

  it.each<[string, string, Partial<HexExplanation>, Partial<AreaDetailsView>]>([
    ["a usual area", "30 min to Bank on a typical day, 35 min on a bad day.", {}, {}],
    [
      "the timetable",
      "28 min to Bank with no delays, 30 min on a typical day, 35 min on a bad day.",
      {},
      { mode: "scheduled" },
    ],
    [
      "going home",
      "30 min home from Bank on a typical day, 35 min on a bad day.",
      {},
      { trip: "evening" },
    ],
    [
      "two workplaces",
      "30 min for the longer of your two commutes on a typical day, 35 min on a bad day.",
      {},
      { pinB: pin("Soho") },
    ],
    [
      "the same time on both days",
      "30 min to Bank on a typical day and on a bad day.",
      { p90Mins: 30 },
      {},
    ],
    [
      "the same time on every day",
      "28 min to Bank with no delays, on a typical day and on a bad day.",
      { p50Mins: 28, p90Mins: 28 },
      { mode: "scheduled" },
    ],
    [
      "a bad day that is too late",
      "30 min to Bank on a typical day. A bad day is too late to time.",
      { p90Mins: null },
      {},
    ],
    [
      "both days too late",
      "28 min to Bank with no delays. Typical and bad days are too late to time.",
      { p50Mins: null, p90Mins: null },
      {},
    ],
    [
      "no route",
      "No route to Bank with these settings.",
      { scheduledMins: null, p50Mins: null, p90Mins: null },
      {},
    ],
    [
      "no route to one of two",
      "No route home from both workplaces with these settings.",
      { scheduledMins: null, p50Mins: null, p90Mins: null },
      { pinB: pin("Soho"), trip: "evening" },
    ],
    [
      "a drive to the station",
      "30 min to Bank on a typical day, 35 min on a bad day, including the drive.",
      { accessMode: "drive" },
      {},
    ],
    [
      "a drive on the other commute only",
      "30 min for the longer of your two commutes on a typical day, 35 min on a bad day. Your other commute includes a drive.",
      { pinAAccessMode: "walk", pinBAccessMode: "drive" },
      { pinB: pin("Soho") },
    ],
    [
      "a drive on both commutes",
      "30 min for the longer of your two commutes on a typical day, 35 min on a bad day, including the drive.",
      { accessMode: "drive", pinAAccessMode: "drive", pinBAccessMode: "drive" },
      { pinB: pin("Soho") },
    ],
    [
      "driving all the way",
      "30 min to Bank on a typical day, 35 min on a bad day, by car.",
      { accessMode: "drive", legs: [] },
      {},
    ],
    [
      "cycling all the way",
      "30 min to Bank on a typical day, 35 min on a bad day, by bike.",
      { accessMode: "cycle", legs: [] },
      {},
    ],
  ])("says how long %s takes", (_, text, details, view) => {
    expect(answer(details, view).commute).toBe(text);
  });

  it("gives the times that the figures below show", () => {
    const { root, commute } = answer();
    for (const mode of ["p50", "p90"]) {
      const shown = root.querySelector(`[data-mode="${mode}"] strong`)!.textContent!;
      expect(commute).toContain(shown);
    }
  });

  it("gives the total once, and what it covers", () => {
    const { root, cost } = answer();
    expect(cost).toMatch(
      /^(Up to )?\u00a3[\d,]+ a month for a 1-bed, council tax and travel\.$/,
    );
    const heading = root.querySelector('[data-section="cost"] > summary')!;
    expect(heading.textContent).toMatch(/^Monthly costRent /);
  });

  it.each<[string, RegExp, Partial<HexExplanation>, Partial<AreaDetailsView>]>([
    ["any size", / for a typical home, council tax and travel\.$/, {}, { rentBedrooms: "all" }],
    [
      "two workplaces",
      / for a 1-bed, council tax and travel to both workplaces\.$/,
      { pinBLegs: [central], pinBWalkMins: 4 },
      { pinB: pin("Soho") },
    ],
    [
      "no council tax",
      / a month for a 1-bed and travel, with no council tax figure\.$/,
      { neighbourhood: undefined },
      {},
    ],
    [
      "no fare",
      /^\u00a31,634 a month for a 1-bed and council tax, with no travel figure\.$/,
      { legs: [{ ...central, mode: "national_rail", fromStop: "Nowhere" }] },
      {},
    ],
    [
      "no rent",
      /^No monthly total, as there is no rent figure\.$/,
      { medianRent1BedGbp: 0, medianRentGbp: 0 },
      {},
    ],
  ])("says what a month costs with %s", (_, text, details, view) => {
    expect(answer(details, view).cost).toMatch(text);
  });

  it.each<[string | undefined, Partial<HexExplanation>, Partial<AreaDetailsView>]>([
    ["Within your 60 min limit on a bad day.", {}, {}],
    ["Within your 60 min limit with no delays.", {}, { mode: "scheduled" }],
    [
      "Within your 60 min limit on a bad day, and your \u00a31,500 rent limit.",
      {},
      { limits: { ...limits, maxRentGbp: 1500 } },
    ],
    // The limit itself is still within the limit.
    [
      "Within your 35 min limit on a bad day, and your \u00a31,435 rent limit.",
      {},
      { limits: { ...limits, maxCutoffMins: 35, maxRentGbp: 1435 } },
    ],
    // There is no time to check, which the first line says.
    [undefined, { p90Mins: null }, {}],
    [undefined, { p90Mins: null }, { limits: { ...limits, fitsOthers: false } }],
  ])("says %s", (text, details, view) => {
    const shown = answer(details, view);
    expect(shown.limits).toBe(text);
    expect(shown.isMissed).toBe(false);
  });

  it.each<[string, Partial<HexExplanation>, Partial<AreaDetailsView["limits"]>]>([
    ["5 min over your 30 min limit on a bad day.", {}, { maxCutoffMins: 30 }],
    ["\u00a335 over your \u00a31,400 rent limit.", {}, { maxRentGbp: 1400 }],
    [
      "No rent figure to check against your \u00a31,400 limit.",
      { medianRent1BedGbp: 0, medianRentGbp: 0 },
      { maxRentGbp: 1400 },
    ],
    ["Outside your other limits.", {}, { fitsOthers: false }],
    [
      "5 min over your 30 min limit on a bad day. \u00a335 over your \u00a31,400 rent limit. Outside your other limits.",
      {},
      { maxCutoffMins: 30, maxRentGbp: 1400, fitsOthers: false },
    ],
  ])("warns: %s", (text, details, missed) => {
    const shown = answer(details, { limits: { ...limits, ...missed } });
    expect(shown.limits).toBe(text);
    expect(shown.isMissed).toBe(true);
  });

  it("compares the total with its limit", () => {
    const against = (
      maxTotalGbp: number,
      others: Partial<AreaDetailsView["limits"]> = {},
      details: Partial<HexExplanation> = {},
    ) => {
      const shown = answer(details, { limits: { ...limits, maxTotalGbp, ...others } });
      return [shown.limits, shown.isMissed];
    };
    const shownTotal = answer().cost!.match(/\u00a3([\d,]+)/)![1]!;
    const total = Number(shownTotal.replace(",", ""));
    const commute = "Within your 60 min limit on a bad day";
    expect(against(total)).toEqual([
      `${commute}, and your \u00a3${shownTotal} total limit.`,
      false,
    ]);
    expect(against(1500)).toEqual([
      `\u00a3${total - 1500} over your \u00a31,500 total limit.`,
      true,
    ]);
    expect(against(3000, { maxRentGbp: 1500 })).toEqual([
      `${commute}, your \u00a31,500 rent limit, and your \u00a33,000 total limit.`,
      false,
    ]);
    // An area with a rent but no total is neither within nor over the limit.
    expect(against(1500, {}, { neighbourhood: {} })).toEqual([
      "No total to check against your \u00a31,500 total limit.",
      true,
    ]);
    for (const maxTotalGbp of [1500, 3000]) {
      expect(against(maxTotalGbp, { pending: true })).toEqual(["\u00a0", false]);
    }
  });

  it("looks for homes at what a total limit leaves for rent", () => {
    const shown = answer(
      { neighbourhood: { councilTaxBandDGbp: 2388, outcode: "E10" } },
      { limits: { ...limits, maxTotalGbp: 1500 } },
    );
    const total = Number(shown.cost!.match(/\u00a3([\d,]+)/)![1]!.replace(",", ""));
    const left = 1500 - (total - leyton.medianRent1BedGbp!);
    expect(left).toBeGreaterThan(1000);
    const zoopla = shown.root.querySelectorAll<HTMLAnchorElement>(".listing-pill")[1]!;
    expect(zoopla.href).toContain(`price_max=${Math.floor(left / 100) * 100}`);
  });

  it("says nothing about the limits while the figures for one arrive", () => {
    // Even a miss that is known would leave out the one still to come.
    for (const maxRentGbp of [4000, 1400]) {
      const shown = answer({}, { limits: { ...limits, maxRentGbp, pending: true } });
      expect(shown.limits).toBe("\u00a0");
      expect(shown.root.querySelector(".is-met, .is-missed")).toBeNull();
    }
  });

  it("gives the map's times while the rest loads, but promises nothing", () => {
    const { root, commute, cost, limits: text } = answer({ loading: true });
    expect(commute).toBe("30 min to Bank on a typical day, 35 min on a bad day.");
    expect(cost).toBe("Loading\u2026");
    expect(text).toBe("\u00a0");
    expect(root.querySelector(".is-met, .is-missed")).toBeNull();
  });
});

describe("what stands out about an area", () => {
  const column = (mine: number, others: number) =>
    Uint8Array.of(mine, ...Array<number>(10).fill(others));
  // Compare the area with ten others that only differ in their schools.
  const areaFigures: AreaFigures = {
    h3Indexes: [leyton.h3Index, ..."abcdefghij"],
    parkWalkMins: column(15, 15),
    schoolWalkMins: { good_any: column(3, 15), outstanding_any: column(40, 15) },
  };
  const plain: AreaFigures = { ...areaFigures, schoolWalkMins: {} };

  it("comes after the commute, cost and limits, and follows the chosen school", () => {
    const { root, standsOut } = answer({}, { areaFigures });
    expect(standsOut).toBe("A good school close by.");
    expect(root.querySelector(".area-answer")!.lastElementChild!.className).toBe(
      "area-answer__stands-out",
    );
    expect(
      answer({}, { areaFigures, schoolKey: "outstanding_any" }).standsOut,
    ).toBe("A long walk to an outstanding school.");
  });

  it("counts the area's crime", () => {
    const crime = {
      residentialRatePer1k: 9,
      totalRatePer1k: 9,
      violenceRatePer1k: 1,
      asbOrderRatePer1k: 1,
      burglaryRobberyRatePer1k: 1,
      vehicleRatePer1k: 1,
      percentileRank: 5,
      highFootfall: false,
      monthsCovered: 12,
      latestYearMonth: 2026 * 12 + 9,
    };
    expect(answer({ crime }, { areaFigures: plain }).standsOut).toBe(
      "Lower crime than most of the map.",
    );
  });

  it("is left out if nothing stands out", () => {
    for (const figures of [plain, null, undefined]) {
      expect(answer({}, { areaFigures: figures }).standsOut).toBeUndefined();
    }
  });

  it("keeps room for the words while the area's crime could change them", () => {
    // The areas' own figures may still be loading too.
    for (const figures of [areaFigures, undefined]) {
      const waiting = answer({ loading: true }, { areaFigures: figures });
      expect(waiting.standsOut).toBe("");
      expect(
        waiting.root.querySelector(".area-answer__stands-out")?.classList,
      ).toContain("is-loading");
    }
    // Nothing follows if the map has no figures.
    expect(
      answer({ loading: true }, { areaFigures: null }).standsOut,
    ).toBeUndefined();
  });
});
