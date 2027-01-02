// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { AreaDetailsView } from "../src/app/areaDetails";
import type {
  AreaFigures,
  HexCommuteCell,
  HexExplanation,
  ResolvedPin,
  RouteLeg,
  WorkplaceBackups,
} from "../src/worker/types";
import { TestCard, readNote } from "./areaCard";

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
const backupWorkplace = (dayMins: number): WorkplaceBackups => ({
  main: {
    mins: Number.isFinite(dayMins) ? dayMins : null,
    dayMins,
    legs: [central],
    officeStationName: "Bank",
    officeWalkMins: 0,
  },
  backups: [],
});
const limits = {
  maxCutoffMins: 60,
  maxRentGbp: 4000,
  fitsOthers: true,
  pending: false,
};

/** Read the header fit badge, 2-metric verdict hero, and summary line. */
function answer(
  details: Partial<HexExplanation> = {},
  view: Partial<AreaDetailsView> = {},
) {
  const root = document.createElement("aside");
  const card = new TestCard(root, () => {});
  card.change(view);
  card.render({ ...leyton, ...details }, "p90", "morning", pin("Bank"), null, "wasm");
  const badgeEl = root.querySelector<HTMLElement>(".verdict-badge");
  const commuteTile = root.querySelector(".area-answer__commute");
  const costTile = root.querySelector(".area-answer__cost");
  return {
    root,
    badge: badgeEl?.querySelector("[aria-hidden='true']")?.textContent,
    badgeFull: badgeEl?.querySelector(".sr-only")?.textContent,
    badgeTitle: badgeEl?.title,
    badgeClass: badgeEl?.className ?? "",
    commuteLabel: commuteTile?.querySelector(".verdict-tile__label")?.textContent,
    commuteValue: commuteTile?.querySelector(".verdict-tile__value")?.textContent,
    commuteTitle:
      commuteTile?.querySelector<HTMLElement>(".verdict-tile__value")?.title,
    commuteSub: commuteTile?.querySelector(".verdict-tile__sub")?.textContent,
    commuteDot: commuteTile?.querySelector<HTMLElement>(".verdict-dot"),
    rentLabel: costTile?.querySelector(".verdict-tile__label")?.textContent,
    rentValue: costTile?.querySelector(".verdict-tile__value")?.textContent,
    rentDot: costTile?.querySelector<HTMLElement>(".verdict-dot"),
    rentSub: costTile?.querySelector(".verdict-tile__rent")?.textContent,
    total: costTile?.querySelector(".verdict-tile__total")?.textContent,
    costLabelHasExplain:
      costTile?.querySelector(".verdict-tile__label-row .figure-info") !== null,
    costSubHasExplain:
      costTile?.querySelector(".verdict-tile__sub .figure-info") !== null,
    totalNote: readNote(root, "monthly total"),
    limitsNote: root.querySelector(".area-answer__limits")?.textContent,
    standsOut: root.querySelector(".area-answer__stands-out")?.textContent,
    isMissed: root.querySelector(".area-answer__limits.is-missed") !== null,
  };
}

describe("the verdict hero and inline fit badge", () => {
  it("doesn't judge a time that may change, or one that is made up", () => {
    const adding = { limits: { ...limits, addingBuses: true } };
    for (const p90Mins of [35, 90]) {
      const shown = answer({ p90Mins }, adding);
      expect(shown.badge).toBe("Adding buses\u2026");
      expect(shown.badgeFull).toBeUndefined();
      expect(shown.limitsNote).toBe("Adding buses\u2026 times may change");
      expect(shown.root.querySelector(".is-met, .is-missed")).toBeNull();
    }
    const demo = answer({}, { engineSource: "demo" });
    expect(demo.badge).toBeUndefined();
    expect(demo.limitsNote).toBeUndefined();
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

  it.each<
    [
      string,
      { label: string; value: string; sub: string; title?: string },
      Partial<HexExplanation>,
      Partial<AreaDetailsView>,
    ]
  >([
    [
      "bad day mode (default)",
      { label: "Bad day commute", value: "35 min", sub: "30m typical", title: "To Bank" },
      {},
      {},
    ],
    [
      "typical day mode",
      { label: "Typical commute", value: "30 min", sub: "35m bad", title: "To Bank" },
      {},
      { mode: "p50" },
    ],
    [
      "scheduled mode",
      { label: "Scheduled commute", value: "28 min", sub: "30m typical", title: "To Bank" },
      {},
      { mode: "scheduled" },
    ],
    [
      "going home",
      { label: "Bad day commute", value: "35 min", sub: "30m typical", title: "Home from Bank" },
      {},
      { trip: "evening" },
    ],
    [
      "two workplaces without per-pin mins",
      {
        label: "Bad day commute",
        value: "35 min",
        sub: "30m typical",
        title: "Longer commute to Bank and Soho",
      },
      {},
      { pinB: pin("Soho") },
    ],
    [
      "two workplaces with per-pin mins on cells",
      {
        label: "Typical commute",
        value: "A 23m \u00b7 B 31m",
        sub: "35m bad",
        title: "Bank: 23 min \u00b7 Soho: 31 min",
      },
      {},
      {
        mode: "p50",
        pinB: pin("Soho"),
        cells: [
          {
            ...leyton,
            pinAMins: 23,
            pinBMins: 31,
          },
        ],
      },
    ],
    [
      "two workplaces falling back to backups.workplaces when cells omit pin mins",
      {
        label: "Bad day commute",
        value: "A 24m \u00b7 B 35m",
        sub: "30m typical",
        title: "Bank: 24 min \u00b7 Soho: 35 min",
      },
      {},
      {
        pinB: pin("Soho"),
        cells: [{ ...leyton }],
        backups: {
          workplaces: [backupWorkplace(24), backupWorkplace(35)],
          edgeMins: 360,
        },
      },
    ],
    [
      "two workplaces falling back to longest commute when a backup dayMins is non-finite",
      {
        label: "Bad day commute",
        value: "35 min",
        sub: "30m typical",
        title: "Longer commute to Bank and Soho",
      },
      {},
      {
        pinB: pin("Soho"),
        cells: [{ ...leyton }],
        backups: {
          workplaces: [
            backupWorkplace(24),
            backupWorkplace(Number.POSITIVE_INFINITY),
          ],
          edgeMins: 360,
        },
      },
    ],
    [
      "a bad day that is too late",
      { label: "Bad day commute", value: "Too late", sub: "30m typical" },
      { p90Mins: null },
      {},
    ],
    [
      "typical mode when bad day is too late",
      { label: "Typical commute", value: "30 min", sub: "Bad day too late" },
      { p90Mins: null },
      { mode: "p50" },
    ],
    [
      "both days too late",
      { label: "Bad day commute", value: "Too late", sub: "28m scheduled" },
      { p50Mins: null, p90Mins: null },
      {},
    ],
    [
      "no route",
      { label: "Bad day commute", value: "No route", sub: "With these settings" },
      { scheduledMins: null, p50Mins: null, p90Mins: null },
      {},
    ],
    [
      "no route to one of two workplaces",
      { label: "Bad day commute", value: "No route", sub: "To both workplaces" },
      { scheduledMins: null, p50Mins: null, p90Mins: null },
      { pinB: pin("Soho"), trip: "evening" },
    ],
    [
      "a drive to the station",
      { label: "Bad day commute", value: "35 min", sub: "30m typical \u00b7 incl. drive" },
      { accessMode: "drive" },
      {},
    ],
    [
      "a drive on the other commute only",
      { label: "Bad day commute", value: "35 min", sub: "30m typical \u00b7 incl. drive" },
      { pinAAccessMode: "walk", pinBAccessMode: "drive" },
      { pinB: pin("Soho") },
    ],
    [
      "driving all the way",
      { label: "Bad day commute", value: "35 min", sub: "30m typical \u00b7 by car" },
      { accessMode: "drive", legs: [] },
      {},
    ],
    [
      "cycling all the way",
      { label: "Bad day commute", value: "35 min", sub: "30m typical \u00b7 by bike" },
      { accessMode: "cycle", legs: [] },
      {},
    ],
  ])("formats the commute tile for %s", (_, expected, details, view) => {
    const shown = answer(details, view);
    expect(shown.commuteLabel).toBe(expected.label);
    expect(shown.commuteValue).toBe(expected.value);
    expect(shown.commuteSub).toBe(expected.sub);
    if (expected.title !== undefined) {
      expect(shown.commuteTitle).toBe(expected.title);
    }
  });

  it("matches the active commute time shown in the horizon buttons below", () => {
    const shown = answer();
    const active = shown.root.querySelector('[data-mode="p90"] strong')!.textContent!;
    expect(shown.commuteValue).toBe(active);
  });

  it("shows rent primary, total secondary, and an Explain tooltip reflecting active settings", () => {
    const shown = answer();
    expect(shown.rentLabel).toBe("1-bed rent");
    expect(shown.rentValue).toBe("\u00a31,435/mo");
    expect(shown.total).toMatch(/^(Up to )?\u00a3[\d,]+ total$/);
    expect(shown.totalNote).toContain("estimated 1-bed rent (\u00a31,435)");
    expect(shown.totalNote).toContain("Band D council tax (\u00a3199)");
    expect(shown.totalNote).toContain("commute travel for 5 days a week");
    expect(shown.totalNote).toContain("excluding utility bills");

    const custom = answer(
      { accessMode: "drive" },
      {
        rentBedrooms: "2bed",
        travel: { officeDays: 3, railcard: "anytime", parkingGbp: 9 },
      },
    );
    expect(custom.rentLabel).toBe("2-bed rent");
    expect(custom.rentValue).toBe("Not known");
    expect(custom.total).toBe("No total");
    expect(custom.totalNote).toContain("3 days a week");
    expect(custom.totalNote).toContain("with railcard and \u00a39/day station parking");

    const withRentAndOptions = answer(
      { accessMode: "drive", medianRent2BedGbp: 1950 },
      {
        rentBedrooms: "2bed",
        travel: { officeDays: 3, railcard: "disabled", parkingGbp: 9 },
      },
    );
    expect(withRentAndOptions.rentValue).toBe("\u00a31,950/mo");
    expect(withRentAndOptions.totalNote).toContain("estimated 2-bed rent (\u00a31,950)");
    expect(withRentAndOptions.totalNote).toContain("3 days a week");
    expect(withRentAndOptions.totalNote).toContain("Disabled Persons Railcard");
    expect(withRentAndOptions.totalNote).toContain("\u00a39/day station parking");
  });

  it("handles all-sizes rent, two workplaces, missing tax/fare, and missing rent gracefully", () => {
    const all = answer({}, { rentBedrooms: "all" });
    expect(all.rentLabel).toBe("Typical rent");
    expect(all.rentValue).toBe("\u00a31,700/mo");
    expect(all.totalNote).toContain("estimated typical rent (\u00a31,700)");

    const two = answer(
      { pinBLegs: [central], pinBWalkMins: 4 },
      { pinB: pin("Soho") },
    );
    expect(two.totalNote).toContain("to both workplaces");

    const noTax = answer({ neighbourhood: undefined });
    expect(noTax.total).toMatch(/^\u00a3[\d,]+ partial$/);
    expect(noTax.totalNote).toContain("Council tax is not known here.");

    const noFare = answer({
      legs: [{ ...central, mode: "national_rail", fromStop: "Nowhere" }],
    });
    expect(noFare.total).toBe("\u00a31,634 partial");
    expect(noFare.totalNote).toContain("Travel is not known here.");

    const noTaxOrFare = answer({
      neighbourhood: undefined,
      legs: [{ ...central, mode: "national_rail", fromStop: "Nowhere" }],
    });
    expect(noTaxOrFare.rentValue).toBe("\u00a31,435/mo");
    expect(noTaxOrFare.total).toBe("No total");
    expect(noTaxOrFare.totalNote).toContain(
      "No monthly total here because council tax and travel are not known.",
    );
    expect(noTaxOrFare.totalNote).not.toContain("rent is not known");

    const noRent = answer({ medianRent1BedGbp: 0, medianRentGbp: 0 });
    expect(noRent.rentValue).toBe("Not known");
    expect(noRent.total).toBe("No total");
    expect(noRent.totalNote).toContain("estimated 1-bed rent is not known");
  });

  it("renders colour-coded percentile dots when enough map cells exist and omits them otherwise", () => {
    const cells: HexCommuteCell[] = Array.from({ length: 20 }, (_, i) => ({
      h3Index: i === 0 ? leyton.h3Index : `89194ad168${i.toString(16).padStart(5, "0")}`,
      scheduledMins: 20 + i * 2,
      p50Mins: 22 + i * 2,
      p90Mins: 25 + i * 2,
      medianRentGbp: 1500 + i * 50,
      medianRent1BedGbp: 1300 + i * 50,
      medianPriceKGbp: 450,
    }));

    const shown = answer({}, { cells });
    expect(shown.commuteDot?.title).toMatch(/^Faster than \d+% of reachable areas$/);
    expect(shown.rentDot?.title).toMatch(/^Cheaper than \d+% of reachable areas$/);

    // Unreachable commute or missing rent omits only its own dot.
    const noRoute = answer(
      { scheduledMins: null, p50Mins: null, p90Mins: null },
      { cells },
    );
    expect(noRoute.commuteDot).toBeNull();
    expect(noRoute.rentDot).not.toBeNull();

    const noRent = answer({ medianRent1BedGbp: 0, medianRentGbp: 0 }, { cells });
    expect(noRent.commuteDot).not.toBeNull();
    expect(noRent.rentDot).toBeNull();

    // Without enough cells, both dots are omitted.
    expect(answer({}, { cells: cells.slice(0, 3) }).commuteDot).toBeNull();
    expect(answer({}, { cells: cells.slice(0, 3) }).rentDot).toBeNull();
  });

  it("swaps Total to primary and Rent to secondary when isTotalBudget is enabled", () => {
    const areaTotals = new Map<string, number>(
      Array.from({ length: 20 }, (_, i) => [
        i === 0 ? leyton.h3Index : `89194ad168${i.toString(16).padStart(5, "0")}`,
        1600 + i * 50,
      ]),
    );

    // Default (isTotalBudget: false): Rent primary, Total secondary + tooltip.
    const rentMode = answer({}, { isTotalBudget: false, areaTotals });
    expect(rentMode.rentLabel).toBe("1-bed rent");
    expect(rentMode.rentValue).toBe("\u00a31,435/mo");
    expect(rentMode.total).toMatch(/^\u00a3[\d,]+ total$/);
    expect(rentMode.costLabelHasExplain).toBe(false);
    expect(rentMode.costSubHasExplain).toBe(true);

    // Total-budget mode: Total primary + total dot + label tooltip, Rent secondary.
    const totalMode = answer({}, { isTotalBudget: true, areaTotals });
    expect(totalMode.rentLabel).toBe("1-bed total");
    expect(totalMode.rentValue).toMatch(/^\u00a3[\d,]+\/mo$/);
    expect(totalMode.rentSub).toBe("\u00a31,435 rent");
    expect(totalMode.total).toBeUndefined();
    expect(totalMode.costLabelHasExplain).toBe(true);
    expect(totalMode.costSubHasExplain).toBe(false);
    expect(totalMode.totalNote).toContain("estimated 1-bed rent (\u00a31,435)");
    expect(totalMode.rentDot?.dataset.percentileMetric).toBe("total");
    expect(totalMode.rentDot?.title).toMatch(
      /^Cheaper total than \d+% of priced areas$/,
    );

    // Bedroom band label follows rentBedrooms in total mode too.
    expect(
      answer({}, { isTotalBudget: true, rentBedrooms: "all", areaTotals })
        .rentLabel,
    ).toBe("Typical total");
    expect(
      answer(
        { medianRent2BedGbp: 1950 },
        { isTotalBudget: true, rentBedrooms: "2bed", areaTotals },
      ).rentLabel,
    ).toBe("2-bed total");

    // Up-to travel prefixes the primary monthly total cleanly.
    const upTo = answer(
      {
        legs: [
          {
            ...central,
            routeName: "Thameslink to Brighton",
            mode: "national_rail",
            fromStop: "St Albans City",
            toStop: "St Pancras",
          },
        ],
      },
      { isTotalBudget: true, areaTotals },
    );
    expect(upTo.rentValue).toMatch(/^Up to \u00a3[\d,]+\/mo$/);

    // Null or undersized areaTotals omits the dot without breaking the figure.
    expect(
      answer({}, { isTotalBudget: true, areaTotals: null }).rentDot,
    ).toBeNull();
    expect(
      answer(
        {},
        { isTotalBudget: true, areaTotals: new Map([["a", 1800], ["b", 1900]]) },
      ).rentDot,
    ).toBeNull();

    // Incomplete total (missing council tax or travel) omits the total dot.
    const noTax = answer(
      { neighbourhood: undefined },
      { isTotalBudget: true, areaTotals },
    );
    expect(noTax.rentValue).toMatch(/^\u00a3[\d,]+ partial$/);
    expect(noTax.rentSub).toBe("\u00a31,435 rent");
    expect(noTax.rentDot).toBeNull();
    expect(noTax.costLabelHasExplain).toBe(true);

    // Missing total (no rent) falls back to Not known + No rent and omits dot.
    const missing = answer(
      { medianRent1BedGbp: 0, medianRentGbp: 0 },
      { isTotalBudget: true, areaTotals },
    );
    expect(missing.rentValue).toBe("Not known");
    expect(missing.rentSub).toBe("No rent");
    expect(missing.rentDot).toBeNull();
    expect(missing.costLabelHasExplain).toBe(true);

    // Loading state shows ellipsis primary, hides tooltip and dot, keeps rent sub.
    const loading = answer(
      { loading: true },
      { isTotalBudget: true, areaTotals },
    );
    expect(loading.rentValue).toBe("\u2026");
    expect(loading.rentSub).toBe("\u00a31,435 rent");
    expect(loading.rentDot).toBeNull();
    expect(loading.costLabelHasExplain).toBe(false);
  });

  it.each<[string | undefined, Partial<HexExplanation>, Partial<AreaDetailsView>]>([
    ["Within your 60 min limit on a bad day.", {}, {}],
    ["Within your 60 min limit with no delays.", {}, { mode: "scheduled" }],
    [
      "Within your 60 min limit on a bad day, and your \u00a31,500 rent limit.",
      {},
      { limits: { ...limits, maxRentGbp: 1500 } },
    ],
    [
      "Within your 35 min limit on a bad day, and your \u00a31,435 rent limit.",
      {},
      { limits: { ...limits, maxCutoffMins: 35, maxRentGbp: 1435 } },
    ],
    [undefined, { p90Mins: null }, {}],
    [undefined, { p90Mins: null }, { limits: { ...limits, fitsOthers: false } }],
  ])("shows a compact Fits header badge for %s without an extra body row", (text, details, view) => {
    const shown = answer(details, view);
    if (text === undefined) {
      expect(shown.badge).toBeUndefined();
      expect(shown.badgeFull).toBeUndefined();
    } else {
      expect(shown.badge).toBe("\u2713 Fits");
      expect(shown.badgeFull).toBe(text);
      expect(shown.badgeTitle).toBe(text);
      expect(shown.badgeClass).toContain("is-met");
    }
    expect(shown.limitsNote).toBeUndefined();
    expect(shown.isMissed).toBe(false);
  });

  it.each<[string, string, Partial<HexExplanation>, Partial<AreaDetailsView["limits"]>]>([
    ["\u2717 Over time", "5 min over your 30 min limit on a bad day.", {}, { maxCutoffMins: 30 }],
    ["\u2717 Over rent", "\u00a335 over your \u00a31,400 rent limit.", {}, { maxRentGbp: 1400 }],
    [
      "\u2717 No rent",
      "No rent figure to check against your \u00a31,400 limit.",
      { medianRent1BedGbp: 0, medianRentGbp: 0 },
      { maxRentGbp: 1400 },
    ],
    ["\u2717 Outside limits", "Outside your other limits.", {}, { fitsOthers: false }],
    [
      "\u2717 3 limits missed",
      "5 min over your 30 min limit on a bad day. \u00a335 over your \u00a31,400 rent limit. Outside your other limits.",
      {},
      { maxCutoffMins: 30, maxRentGbp: 1400, fitsOthers: false },
    ],
  ])("shows missed badge %s and full reason: %s", (badge, text, details, missed) => {
    const shown = answer(details, { limits: { ...limits, ...missed } });
    expect(shown.badge).toBe(badge);
    expect(shown.badgeFull).toBeUndefined();
    expect(shown.badgeClass).toContain("is-missed");
    expect(shown.limitsNote).toBe(text);
    expect(shown.isMissed).toBe(true);
  });

  it("compares the total with its limit", () => {
    const against = (
      maxTotalGbp: number,
      others: Partial<AreaDetailsView["limits"]> = {},
      details: Partial<HexExplanation> = {},
    ) => {
      const shown = answer(details, { limits: { ...limits, maxTotalGbp, ...others } });
      return [shown.limitsNote ?? shown.badgeFull, shown.isMissed];
    };
    const shownTotal = answer().total!.match(/\u00a3([\d,]+)/)![1]!;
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
    expect(against(1500, {}, { neighbourhood: {} })).toEqual([
      "No total to check against your \u00a31,500 total limit.",
      true,
    ]);
    for (const maxTotalGbp of [1500, 3000]) {
      expect(against(maxTotalGbp, { pending: true })).toEqual([undefined, false]);
    }
  });

  it("looks for homes at what a total limit leaves for rent", () => {
    const shown = answer(
      { neighbourhood: { councilTaxBandDGbp: 2388, outcode: "E10" } },
      { limits: { ...limits, maxTotalGbp: 1500 } },
    );
    const total = Number(shown.total!.match(/\u00a3([\d,]+)/)![1]!.replace(",", ""));
    const left = 1500 - (total - leyton.medianRent1BedGbp!);
    expect(left).toBeGreaterThan(1000);
    const zoopla = shown.root.querySelectorAll<HTMLAnchorElement>(".listing-pill")[1]!;
    expect(zoopla.href).toContain(`price_max=${Math.floor(left / 100) * 100}`);
  });

  it("omits the fit badge while limits are pending or details are loading", () => {
    for (const maxRentGbp of [4000, 1400]) {
      const shown = answer({}, { limits: { ...limits, maxRentGbp, pending: true } });
      expect(shown.badge).toBeUndefined();
      expect(shown.limitsNote).toBeUndefined();
      expect(shown.root.querySelector(".is-met, .is-missed")).toBeNull();
    }

    const loading = answer({ loading: true });
    expect(loading.commuteValue).toBe("35 min");
    expect(loading.rentValue).toBe("\u00a31,435/mo");
    expect(loading.total).toBe("\u2026");
    expect(loading.badge).toBeUndefined();
    expect(loading.limitsNote).toBeUndefined();
    expect(loading.root.querySelector(".is-met, .is-missed")).toBeNull();
  });
});

describe("what stands out about an area", () => {
  const column = (mine: number, others: number) =>
    Uint8Array.of(mine, ...Array<number>(10).fill(others));
  const areaFigures: AreaFigures = {
    h3Indexes: [leyton.h3Index, ..."abcdefghij"],
    parkWalkMins: column(15, 15),
    schoolWalkMins: { good_any: column(3, 15), outstanding_any: column(40, 15) },
  };
  const plain: AreaFigures = { ...areaFigures, schoolWalkMins: {} };

  it("comes after the verdict hero strip and follows the chosen school", () => {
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
    for (const figures of [areaFigures, undefined]) {
      const waiting = answer({ loading: true }, { areaFigures: figures });
      expect(waiting.standsOut).toBe("");
      expect(
        waiting.root.querySelector(".area-answer__stands-out")?.classList,
      ).toContain("is-loading");
    }
    expect(
      answer({ loading: true }, { areaFigures: null }).standsOut,
    ).toBeUndefined();
  });
});
