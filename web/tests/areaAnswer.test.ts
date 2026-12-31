// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { AreaDetailsView } from "../src/app/areaDetails";
import type { HexExplanation, ResolvedPin, RouteLeg } from "../src/worker/types";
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

/** Read the three lines above the figures. */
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
    isMissed: root.querySelector(".area-answer__limits.is-missed") !== null,
  };
}

describe("the answer above an area's figures", () => {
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
      "a drive that a bad day needs",
      "30 min to Bank on a typical day, 35 min on a bad day. This needs a drive to another station on a bad day.",
      { needsDrive: true },
      {},
    ],
    [
      "a drive that a typical day needs, with a bad day too late",
      "30 min to Bank on a typical day. This needs a drive to another station on a typical day. A bad day is too late to time.",
      { needsDrive: true, p90Mins: null },
      { mode: "p50" },
    ],
    [
      "a drive for one of two workplaces",
      "30 min for the longer of your two commutes on a typical day, 35 min on a bad day. At least one of your commutes needs a drive to another station on a bad day.",
      { needsDrive: true },
      { pinB: pin("Soho") },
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
      "a drive that the other commute needs too",
      "30 min for the longer of your two commutes on a typical day, 35 min on a bad day, including the drive.",
      { accessMode: "drive", needsDrive: true },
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

  it("gives the total that the heading below shows, and what it covers", () => {
    const { root, cost } = answer();
    const total = root.querySelector('[data-section="cost"] .fold__value')!;
    const text = total.textContent!.replace("/mo", " a month");
    expect(text).toMatch(/^(Up to )?\u00a3[\d,]+ a month$/);
    expect(cost).toBe(`${text} for a 1-bed, council tax and travel.`);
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
    ["Greyed out on the map by your other limits.", {}, { fitsOthers: false }],
    [
      "5 min over your 30 min limit on a bad day. \u00a335 over your \u00a31,400 rent limit. Greyed out on the map by your other limits.",
      {},
      { maxCutoffMins: 30, maxRentGbp: 1400, fitsOthers: false },
    ],
  ])("warns: %s", (text, details, missed) => {
    const shown = answer(details, { limits: { ...limits, ...missed } });
    expect(shown.limits).toBe(text);
    expect(shown.isMissed).toBe(true);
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
