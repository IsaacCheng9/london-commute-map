import { describe, expect, it } from "vitest";
import { createInitialAppState, type AppState } from "../src/state/appState";
import {
  findLooserLimits,
  findNextChanges,
  type Trial,
} from "../src/ui/findLooserLimits";
import type { HexCommuteCell } from "../src/worker/types";

type Group = readonly [
  n: number,
  mins: number | null,
  rent: number,
  crime?: number,
];
/** Make areas that take these minutes, cost this rent and have this crime. */
const makeCells = (...groups: readonly Group[]): HexCommuteCell[] =>
  groups
    .flatMap((group) => Array.from({ length: group[0] }, () => group))
    .map(([, mins, rent, crime = 40], i) => ({
      h3Index: `area${i}`,
      scheduledMins: mins,
      p50Mins: mins,
      p90Mins: mins,
      medianRentGbp: rent,
      medianRent1BedGbp: rent,
      medianPriceKGbp: 0,
      crimeRatePer1k: crime,
    }));

const find = (
  settings: Partial<AppState>,
  trial?: Trial,
  totals: Trial["totals"] = null,
) => {
  const state = { ...createInitialAppState(), hasCrime: true, ...settings };
  const found = findLooserLimits(state, totals, trial);
  return { labels: found.picks.map(({ label }) => label), ...found };
};

describe("findLooserLimits", () => {
  it("goes a step further only when that adds far more", () => {
    const limits = { maxCutoffMins: 30, maxRentGbp: 1500 };
    const at = (...groups: readonly Group[]) =>
      find({ ...limits, cells: makeCells(...groups) }).labels;
    expect(at([1, 35, 1400], [15, 40, 1400])).toEqual(["10 more minutes: 16 areas"]);
    expect(at([9, 35, 1400], [1, 90, 1400])).toEqual(["5 more minutes: 9 areas"]);
    expect(at([12, 35, 1400], [500, 40, 1400])).toEqual(["5 more minutes: 12 areas"]);
    expect(at([1, 45, 1400])).toEqual(["15 more minutes: 1 area"]);
    // Nobody wants an hour more for a single area.
    expect(at([1, 90, 1400])).toEqual([]);
    // Offer round hundreds, whatever the areas cost.
    expect(at([3, 20, 1610])).toEqual(["\u00a3200 more rent: 3 areas"]);
  });

  it("starts with what adds the most for the smallest change, up to three", () => {
    const { labels, picks } = find({
      maxCutoffMins: 30,
      maxRentGbp: 1500,
      maxCrimePer1k: 50,
      areaLimits: { maxPark: 5 },
      areaFigures: {
        h3Indexes: Array.from({ length: 31 }, (_, i) => `area${i}`),
        parkWalkMins: Uint8Array.from({ length: 31 }, (_, i) => (i < 30 ? 5 : 20)),
        schoolWalkMins: {},
      },
      cells: makeCells([7, 35, 1400], [15, 20, 2100], [8, 20, 1400, 70], [1, 20, 1400]),
    });
    expect(labels).toEqual([
      "Crime rate up to 80: 8 areas",
      "5 more minutes: 7 areas",
      "\u00a3600 more rent: 15 areas",
    ]);
    expect(picks.map(({ settings }) => settings)).toEqual([
      { maxCrimePer1k: 80 },
      { maxCutoffMins: 35 },
      { maxRentGbp: 2100 },
    ]);
  });

  it("says when areas return only without the limit, as they have no figure", () => {
    const only = (settings: Partial<AppState>) => find(settings).labels;
    expect(only({ maxRentGbp: 3900, cells: makeCells([3, 20, 0]) })).toEqual([
      "Any rent: 3 areas with no known rent",
    ]);
    expect(
      only({ maxCrimePer1k: 110, cells: makeCells([2, 20, 1400, 0], [4, 20, 1400, 300]) }),
    ).toEqual(["Any crime rate: 6 areas, 2 with no known crime rate"]);

    const cells = makeCells([2, 20, 1400]);
    const areaFigures = {
      // The second area is missing from the figures.
      h3Indexes: ["area0"],
      parkWalkMins: Uint8Array.of(255),
      no2Ugm3X10: Uint16Array.of(0),
      councilTaxBandDGbp: Uint16Array.of(0),
      schoolWalkMins: { good_primary: Uint8Array.of(12), good_any: Uint8Array.of(12) },
    };
    const area = (areaLimits: AppState["areaLimits"], totals?: Trial["totals"]) =>
      find({ cells, areaFigures, areaLimits }, undefined, totals);
    expect(area({ maxPark: 30 }).labels).toEqual([
      "Any walk to a park: 2 areas with none in range",
    ]);
    expect(area({ maxNo2: 22 }).labels).toEqual([
      "Any NO\u2082: 2 areas with no known NO\u2082",
    ]);
    expect(area({ maxTotal: 3500 }, new Map()).labels).toEqual([
      "Any total: 2 areas with no known total",
    ]);
    // Keep the other limits when one goes.
    const { picks, labels } = area({ maxPrimary: 10, maxNo2: 22 });
    expect([labels, picks]).toEqual([[], []]);
    expect(area({ maxPrimary: 10 }).labels).toEqual([
      "5 more minutes to a primary school: 1 area",
    ]);
    expect(area({ maxPrimary: 10 }).picks[0]!.settings).toEqual({
      areaLimits: { maxPrimary: 15 },
    });
  });

  it("moves an air limit from a link up to the menu's next choice", () => {
    const areaFigures = {
      h3Indexes: ["area0"],
      no2Ugm3X10: Uint16Array.of(181),
      schoolWalkMins: {},
    };
    const cells = makeCells([1, 20, 1400]);
    expect(find({ cells, areaFigures, areaLimits: { maxNo2: 15 } }).labels).toEqual([
      "NO\u2082 up to 20 \u00b5g/m\u00b3: 1 area",
    ]);
  });

  it("puts a commute from a link back on the slider's steps", () => {
    const cells = makeCells([1, 50, 1400]);
    const { picks, labels } = find({ maxCutoffMins: 49, cells });
    expect(labels).toEqual(["1 more minute: 1 area"]);
    expect(picks[0]!.settings).toEqual({ maxCutoffMins: 50 });
  });

  it("names two limits that hide areas together if no one limit is enough", () => {
    const limits = { maxCutoffMins: 30, maxRentGbp: 1500, maxCrimePer1k: 50 };
    const cells = makeCells([3, 45, 1700], [2, 20, 1700, 90], [9, 45, 1700, 90]);
    expect(find({ ...limits, cells })).toEqual({
      labels: [],
      picks: [],
      pair: "commute and rent",
    });
    expect(find({ ...limits, cells: cells.slice(5) }).pair).toBeUndefined();
    // Nothing brings back an area without a route.
    expect(find({ ...limits, cells: makeCells([1, null, 1700]) }).pair).toBeUndefined();
  });

  it("counts areas by the times and totals of a trial with more changes", () => {
    const cells = makeCells([3, 50, 1400]);
    const settings = {
      ...{ maxChanges: 0, maxCutoffMins: 30, cells } as const,
      areaLimits: { maxTotal: 2000 },
      areaFigures: {
        h3Indexes: cells.map(({ h3Index }) => h3Index),
        councilTaxBandDGbp: Uint16Array.of(1, 1, 1),
        schoolWalkMins: {},
      },
    };
    const totals = new Map([["area0", 1900], ["area1", 1900], ["area2", 1900]]);
    const trial = {
      mins: [25, 28, Infinity],
      totals: new Map([["area0", 1950], ["area1", 2050]]),
    };
    expect(find(settings, trial, totals).labels).toEqual([
      "Up to 1 change: 1 area",
      "20 more minutes: 3 areas",
    ]);
    // A trial that failed has no times.
    expect(find(settings, { mins: [], totals: null }, totals).labels).toEqual([
      "20 more minutes: 3 areas",
    ]);
  });

  it("names the cheapest total that meets every other limit", () => {
    // The last three areas are too far, too dear to rent, and not priced.
    const cells = makeCells([2, 20, 1400], [1, 50, 1300], [1, 20, 1700], [1, 20, 1400]);
    const areaFigures = {
      h3Indexes: cells.map(({ h3Index }) => h3Index),
      councilTaxBandDGbp: Uint16Array.of(1, 1, 1, 1, 1),
      schoolWalkMins: {},
    };
    const settings = { maxCutoffMins: 30, maxRentGbp: 1500, cells, areaFigures };
    const totals = new Map([
      ["area0", 1910],
      ["area1", 1870],
      ["area2", 1600],
      ["area3", 1650],
    ]);
    const areaLimits = { maxTotal: 1550 };
    const found = find({ ...settings, areaLimits }, undefined, totals);
    expect(found.cheapestTotal).toBe(1870);
    expect(found.labels).toContain("\u00a3450 more in total: 2 areas");
    // Without a total limit there is no need to name one.
    expect(find(settings, undefined, totals).cheapestTotal).toBeUndefined();
    // None is known to be the cheapest before the totals arrive.
    expect(find({ ...settings, areaLimits }).cheapestTotal).toBeUndefined();
  });

  it("allows one more change at a time", () => {
    const next = ([0, 1, 2, null] as const).map(
      (maxChanges) => findNextChanges({ ...createInitialAppState(), maxChanges })?.label,
    );
    expect(next).toEqual([
      "Up to 1 change",
      "Up to 2 changes",
      "Any number of changes",
      undefined,
    ]);
  });
});
