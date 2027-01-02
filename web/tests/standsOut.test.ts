// @vitest-environment jsdom
import { cellToLatLng } from "h3-js";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_RENT_UNCAPPED_GBP } from "../src/map/hexLayer";
import { createFlat, type Flat } from "../src/state/flats";
import {
  createComparisonPanel,
  type ComparisonPanelHandlers,
  type ComparisonPanelViewState,
} from "../src/ui/comparison/panel";
import {
  DEFAULT_COMMUTE_TIMES,
  type Backups,
  type CrimeSummary,
  type HexExplanation,
  type LastTrain,
  type RouteLeg,
} from "../src/worker/types";

const IDS = ["89194ad998fffff", "89194e69a0fffff", "89194ad2ecfffff"];

const tube: RouteLeg = {
  ...{ routeName: "Victoria line to Walthamstow Central", mode: "tube" },
  ...{ fromStop: "Brixton (Victoria)", toStop: "Oxford Circus (Victoria)" },
  ...{ viaStops: [], viaDepartureMins: [], departureMins: 520 },
  ...{ durationMins: 20, cancelRatePct: 1, p90DelayMins: 4 },
};

/** A season ticket could cost less than this, so its price says "Up to". */
const outer: RouteLeg = {
  ...{ ...tube, routeName: "Thameslink to Brighton", mode: "national_rail" },
  ...{ fromStop: "St Albans City", toStop: "St Pancras" },
};

/** What a test sets about one area. Areas are otherwise all the same. */
interface Area {
  readonly mins?: number | null;
  readonly typicalMins?: number;
  readonly rent?: number;
  readonly tax?: number | null;
  readonly isUpTo?: boolean;
  readonly crime?: number | null;
  readonly isBusy?: boolean;
  readonly green?: number | null;
  readonly noise?: number | null;
  /** When the last train leaves, or how far apart they are all night. */
  readonly lastTrain?: number | "all night" | null;
  /** Minutes longer without the line, or sooner to leave, or what is known. */
  readonly longer?: number;
  readonly sooner?: number;
  /** Whether the other way needs a car. */
  readonly byCar?: boolean;
  readonly backups?: Backups | null | "loading" | "no other way" | "not certain";
  readonly isLoading?: boolean;
}

function explain(h3Index: string, area: Area): HexExplanation {
  const { mins = 30, typicalMins = 25, rent = 1500, tax = 1800 } = area;
  const { crime = 65, green = 20, noise = 50, isBusy = false } = area;
  return {
    ...{ h3Index, bestStationName: "Brixton", walkMins: 5, accessMode: "walk" },
    ...{ scheduledMins: 20, p50Mins: typicalMins, p90Mins: mins },
    ...{ medianRentGbp: rent, medianRent1BedGbp: rent, medianPriceKGbp: 400 },
    ...{ medianRent2BedGbp: 3000 - rent, medianRent3BedGbp: 3000 },
    ...{ legs: [area.isUpTo ? outer : tube], degradationDriver: "", reliabilityNotice: "" },
    ridesRequest: { numStops: 1, rides: [] },
    ...(crime !== null && {
      crime: {
        residentialRatePer1k: crime,
        highFootfall: isBusy,
        percentileRank: 50,
      } as CrimeSummary,
    }),
    neighbourhood: {
      ...(tax !== null && { councilTaxBandDGbp: tax }),
      ...{ greenSpacePct: green, noiseDb: noise, floodPct: 2 },
    },
  } as HexExplanation;
}

function getBackups({ longer = 10, sooner, byCar, backups }: Area): Backups | null | undefined {
  if (backups === "loading") return undefined;
  if (backups === null || typeof backups === "object") return backups;
  const journey = {
    ...{ mins: 30, dayMins: 30, legs: [tube], accessMode: "walk" as const },
    ...{ officeStationName: "Oxford Circus", officeWalkMins: 0 },
  };
  const isNone = backups === "no other way" || backups === "not certain";
  const backup = {
    ...{ ...journey, service: "Victoria line" },
    ...(byCar && { accessMode: "drive" as const }),
    mins: isNone ? null : sooner ? 20 : 30 + longer,
    // A way that is 10 minutes quicker leaves that much less sooner.
    lossMins: isNone ? Infinity : sooner ? sooner - 10 : longer,
  };
  return {
    workplaces: [{ main: journey, backups: [backup] }],
    // The timetable may be missing a way if it starts just before the trip.
    edgeMins:
      DEFAULT_COMMUTE_TIMES.morningArriveMins - (backups === "not certain" ? 30 : 180),
  };
}

const getLastTrain = ({ lastTrain = 1440 }: Area): LastTrain | undefined =>
  lastTrain === null
    ? undefined
    : lastTrain === "all night"
      ? { leaveMins: 1700, nightGapMins: 20 }
      : { leaveMins: lastTrain };

const flatIn = (index: number, changes: Partial<Flat>): Flat => {
  const [lat, lng] = cellToLatLng(IDS[index]!);
  const flat = createFlat({ lat, lng, label: "Flat" }, 1);
  return { ...flat, rentGbp: 1500, ...changes };
};

let dispose = () => {};
afterEach(() => dispose());

/** Fill the window with these areas, and read what the page says. */
function compare(
  areas: readonly Area[],
  more: Partial<ComparisonPanelViewState> = {},
  isFullScreen = true,
) {
  const root = document.createElement("aside");
  const noop = () => {};
  const find = (id: string) => areas[IDS.indexOf(id)]!;
  const handlers: ComparisonPanelHandlers = {
    ...{ onSelectHex: noop, onRemoveHex: noop, onClearAll: noop, onToggleOpen: noop },
    getBackups: (id) => getBackups(find(id)),
    getLastTrain: (id) => {
      const weeknight = getLastTrain(find(id));
      return weeknight && { weeknight };
    },
  };
  dispose();
  const panel = createComparisonPanel(root, handlers);
  dispose = () => panel.dispose();
  const ids = IDS.slice(0, areas.length);
  panel.update({
    ...{ comparedHexIds: ids, open: true, activeMode: "p90", trip: "morning" },
    comparedExplanations: Object.fromEntries(
      ids.flatMap((id, i) =>
        areas[i]!.isLoading ? [] : [[id, explain(id, areas[i]!)]],
      ),
    ),
    // The map's own figures arrive before an area's details.
    cells: ids.flatMap((id, i) => (areas[i]!.isLoading ? [explain(id, {})] : [])),
    ...{ times: DEFAULT_COMMUTE_TIMES, rentBedrooms: "1bed" },
    ...{ maxRentGbp: MAX_RENT_UNCAPPED_GBP, coupleMode: false },
    ...{ pinALabel: "Bank", pinBLabel: "Soho", selectedHexId: null },
    ...{ inspectorOpen: false, loading: false, engineSource: "wasm" },
    ...more,
  } as ComparisonPanelViewState);
  if (isFullScreen) {
    root.querySelector<HTMLElement>(".comparison-tray__full")!.click();
  }
  const cells = (metric: string) => [
    ...root.querySelectorAll<HTMLElement>(`[data-metric="${metric}"] td`),
  ];
  return {
    /** Each column's points, as a screen reader says them. */
    points: cells("stands-out").map((cell) => {
      const list = [...cell.querySelectorAll("li")].map((li) =>
        [...li.childNodes]
          .filter(
            (node) =>
              !(
                node instanceof Element &&
                node.getAttribute("aria-hidden") === "true"
              ),
          )
          .map((node) => node.textContent ?? "")
          .join(""),
      );
      return list.length > 0 ? list : cell.textContent!;
    }),
    best: (metric: string) => cells(metric).map((cell) => cell.matches(".is-best")),
    texts: (metric: string) => cells(metric).map((cell) => cell.textContent),
    headings: [...root.querySelectorAll<HTMLElement>(".comparison-group")].map(
      (row) => row.dataset.metric,
    ),
    corner: root.querySelector(".comparison-table__corner")!.textContent,
  };
}

const NONE = "No clear lead";

describe("what stands out", () => {
  it("names the best and worst, by how much, with the good points first", () => {
    const { points, corner, headings } = compare([
      { mins: 45, rent: 1300 },
      { mins: 35, rent: 1500 },
      { mins: 25, rent: 1700, longer: 30 },
    ]);
    expect(points).toEqual([
      ["Good: Cheapest, by \u00a3200", "Bad: Slowest, by 10 min"],
      NONE,
      [
        "Good: Quickest, by 10 min",
        "Bad: Costs most, by \u00a3200",
        "Bad: Worst if a line stops, by 20 min",
      ],
    ]);
    // The commute has its own heading, now that it isn't the first row.
    expect(corner).toBe("");
    expect(headings[0]).toBe("group-Commute");
  });

  const rows: [string, (by: number) => Area, number, string, string | null][] = [
    ["p90", (by) => ({ mins: 30 + by }), 2, "Quickest, by 3 min", "Slowest, by 3 min"],
    [
      "est-total",
      (by) => ({ rent: 1500 + by }),
      25,
      "Cheapest, by \u00a326",
      "Costs most, by \u00a326",
    ],
    [
      "backups",
      (by) => ({ longer: 10 + by }),
      4,
      "Best if a line stops, by 5 min",
      "Worst if a line stops, by 5 min",
    ],
    // These are rounded down to five minutes before they are compared.
    [
      "last-train",
      (by) => ({ lastTrain: 1440 - (by === 10 ? 10 : Math.sign(by) * 15) }),
      10,
      "Latest train home, by 15 min",
      "Earliest last train, by 15 min",
    ],
    ["crime", (by) => ({ crime: 65 + by }), 10, "Least crime", "Most crime"],
    ["green", (by) => ({ green: 20 - by }), 4, "Most green space", "Least green space"],
    ["noise-flood", (by) => ({ noise: 50 + by }), 2, "Quietest streets", "Noisiest streets"],
  ];

  it.each(rows)("needs a clear gap in the %s row", (metric, make, close, best, worst) => {
    const clear = close + 1;
    // That row has two figures in a cell, so it never marks one.
    const isMarked = metric !== "noise-flood";
    const first = compare([make(-clear), make(0), make(0)]);
    expect(first.points).toEqual([[`Good: ${best}`], NONE, NONE]);
    expect(first.best(metric)).toEqual([isMarked, false, false]);
    const last = compare([make(0), make(0), make(clear)]);
    expect(last.points).toEqual([NONE, NONE, [`Bad: ${worst}`]]);
    expect(last.best(metric)).toEqual([isMarked, isMarked, false]);
    // Too close to say, so the row goes and nothing is marked.
    const near = compare([make(0), make(0), make(close)]);
    expect(near.points).toEqual([]);
    expect(near.best(metric)).toEqual([false, false, false]);
  });

  it("marks all that are about as good as the best, which then has no lead", () => {
    const { points, best } = compare([{ mins: 30 }, { mins: 32 }, { mins: 40 }]);
    expect(best("p90")).toEqual([true, true, false]);
    expect(points).toEqual([NONE, NONE, ["Bad: Slowest, by 8 min"]]);
  });

  it("gives the lowest rent only to an area that isn't the cheapest", () => {
    // Council tax is for a year, so this is \u00a3100 more a month.
    const areas = [{ rent: 1400, tax: 3000 }, { rent: 1450 }, { rent: 1700 }];
    expect(compare(areas).points).toEqual([
      ["Good: Lowest rent, by \u00a350"],
      ["Good: Cheapest, by \u00a350"],
      ["Bad: Costs most, by \u00a3200"],
    ]);
  });

  it("uses the chosen kind of day, and the chosen bedrooms", () => {
    const areas = [
      { mins: 30, typicalMins: 29, rent: 1400 },
      { mins: 40, typicalMins: 20, rent: 1600 },
    ];
    expect(compare(areas).points).toEqual([
      ["Good: Quickest, by 10 min", "Good: Cheapest, by \u00a3200"],
      NONE,
    ]);
    // Two bedrooms cost less where one costs more.
    const other = compare(areas, { activeMode: "p50", rentBedrooms: "2bed" });
    expect(other.points).toEqual([
      NONE,
      ["Good: Quickest, by 9 min", "Good: Cheapest, by \u00a3200"],
    ]);
  });

  it("names only the better of two areas, as the other is then worse", () => {
    expect(compare([{ mins: 20 }, { mins: 40 }]).points).toEqual([
      ["Good: Quickest, by 20 min"],
      NONE,
    ]);
  });

  it("gives a flat and its own area the same points where they tie", () => {
    const flats = [flatIn(0, { name: "Mine", rentGbp: 1400 })];
    const { points } = compare([{ mins: 20 }, { mins: 30 }, { mins: 45 }], { flats });
    expect(points).toEqual([
      ["Good: Quickest, by 10 min", "Good: Cheapest, by \u00a3100"],
      ["Good: Quickest, by 10 min"],
      NONE,
      ["Bad: Slowest, by 15 min"],
    ]);
  });

  it("compares two flats in one area by their own costs alone", () => {
    const flats = [
      flatIn(0, { id: "a", rentGbp: 1400.5 }),
      flatIn(0, { id: "b", rentGbp: 1500, councilTaxBand: "A" }),
    ];
    const { points, texts } = compare([{ mins: 20 }], { flats, comparedHexIds: [] });
    // Band A is two thirds of Band D, which makes up half of the difference.
    expect(texts("est-total").map((text) => /\u00a3[\d,]+/.exec(text!)![0])).toEqual([
      "\u00a31,707",
      "\u00a31,756",
    ]);
    expect(points).toEqual([["Good: Cheapest, by \u00a349"], NONE]);
  });

  it("never says that a busy area has the most crime", () => {
    const areas = (isBusy: boolean) => [{}, {}, { crime: 300, isBusy }];
    expect(compare(areas(false)).points).toEqual([NONE, NONE, ["Bad: Most crime"]]);
    expect(compare(areas(true)).points).toEqual([]);
  });

  it("leaves out a gap to trains all night, or to no other way", () => {
    const night = compare([{ lastTrain: "all night" }, {}, {}]);
    expect(night.points).toEqual([["Good: Latest train home"], NONE, NONE]);
    const stuck = compare([{}, {}, { backups: "no other way" }]);
    expect(stuck.points).toEqual([NONE, NONE, ["Bad: Worst if a line stops"]]);
    expect(stuck.best("backups")).toEqual([true, true, false]);
  });

  it("counts the minutes on screen if a line stops, not the engine's own", () => {
    // This leaves 18 minutes sooner, though the engine calls it a loss of 8.
    const { points, texts } = compare([{ longer: 10 }, { longer: 10 }, { sooner: 18 }]);
    expect(texts("backups")[2]).toContain("Leaving 18 min sooner");
    expect(points).toEqual([NONE, NONE, ["Bad: Worst if a line stops, by 8 min"]]);
  });

  it("says when the best way round a stopped line needs a car", () => {
    const { points, texts } = compare([{ longer: 6, byCar: true }, { longer: 20 }]);
    expect(points[0]).toEqual(["Good: Best if a line stops, by 14 min"]);
    expect(texts("backups")[0]).toContain(
      "+6 min36 min without the Victoria line, driving to the station",
    );
  });

  it("judges crime on the figures shown", () => {
    // The first pair shows as 61.0 and 71.0. Both are too close to call.
    for (const [low, high] of [[60.96, 71.04], [54.4, 64.4]]) {
      const { points, best } = compare([{ crime: low }, { crime: high }]);
      expect(points).toEqual([]);
      expect(best("crime")).toEqual([false, false]);
    }
  });

  it("treats anything below 40 dB as 40, as it could be just under", () => {
    expect(compare([{ noise: 0 }, { noise: 42 }]).points).toEqual([]);
    expect(compare([{ noise: 0 }, { noise: 43 }]).points).toEqual([
      ["Good: Quietest streets"],
      NONE,
    ]);
  });

  it("says which workplace the last train is from", () => {
    const areas = [{ lastTrain: 1500 }, {}];
    expect(compare(areas, { coupleMode: true }).points[0]).toEqual([
      "Good: Latest train home from Bank, by 60 min",
    ]);
  });

  it.each<[string, Area, Area]>([
    ["a commute", { mins: 20 }, { mins: null }],
    ["crime", { crime: 20 }, { crime: null }],
    ["green space", { green: 60 }, { green: null }],
    ["noise", { noise: 42 }, { noise: null }],
    ["a last train", { lastTrain: 1500 }, { lastTrain: null }],
    ["part of a total", { tax: 300 }, { tax: null }],
    ["a way without the line", { longer: 1 }, { backups: null }],
    ["a certain way without the line", { longer: 1 }, { backups: "not certain" }],
  ])("claims nothing from a row that is missing %s", (_, good, missing) => {
    expect(compare([good, {}, {}]).points).not.toEqual([]);
    expect(compare([good, {}, missing]).points).toEqual([]);
  });

  it("says nothing of totals that could be less, or that lack a part", () => {
    const upTo = compare([{ tax: 300 }, {}, { isUpTo: true }]);
    expect(upTo.texts("est-total")[2]).toMatch(/^Up to /);
    expect(upTo.points).toEqual([]);
    // These all lack council tax, so only their rents are certain.
    const areas = [{ rent: 1300, tax: null }, { tax: null }, { tax: null }];
    expect(compare(areas).points[0]).toEqual(["Good: Lowest rent, by \u00a3200"]);
  });

  it("claims nothing until every area and backup is here", () => {
    const waiting = ["\u2026", "\u2026", "\u2026"];
    const good = { mins: 20 };
    expect(compare([good, {}, { isLoading: true }]).points).toEqual(waiting);
    expect(compare([good, {}, { backups: "loading" }]).points).toEqual(waiting);
    // One that failed will never come, so don't wait for it.
    const failed = { failedHexIds: [IDS[2]!] };
    expect(compare([good, {}, { isLoading: true }], failed).points).toEqual([]);
  });

  it("leaves the row out of the demo, the small version and a single area", () => {
    const areas = [{ mins: 20 }, {}];
    expect(compare(areas, { engineSource: "demo" }).points).toEqual([]);
    expect(compare([{ mins: 20 }]).points).toEqual([]);
    const small = compare(areas, {}, false);
    expect(small.points).toEqual([]);
    expect(small.corner).toContain("Commute");
    expect(small.headings).not.toContain("group-Commute");
  });
});
