// @vitest-environment jsdom
import { cellToLatLng } from "h3-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_RENT_UNCAPPED_GBP } from "../src/map/hexLayer";
import { createFlat } from "../src/state/flats";
import { getColumnTransitDots } from "../src/ui/comparison/access";
import {
  createComparisonPanel,
  type ComparisonPanelHandlers,
  type ComparisonPanelViewState,
} from "../src/ui/comparison/panel";
import {
  DEFAULT_COMMUTE_TIMES,
  type HexExplanation,
  type RouteLeg,
} from "../src/worker/types";
import { readStylesCss } from "./readStylesCss";

const HEXES = [
  "89194ad1683ffff",
  "89194e699d7ffff",
  "89195da4a8fffff",
  "89194ad998fffff",
  "89194ad2ecfffff",
] as const;

function makeLeg(
  routeName: string,
  mode: RouteLeg["mode"] = "tube",
  fromStop = "Stratford",
  toStop = "King's Cross St. Pancras",
): RouteLeg {
  return {
    routeName,
    mode,
    fromStop,
    toStop,
    viaStops: [],
    durationMins: 12,
    cancelRatePct: 1.5,
    p90DelayMins: 4,
  };
}

function makeExplanation(
  h3Index: string,
  overrides: Partial<HexExplanation> = {},
): HexExplanation {
  return {
    h3Index,
    bestStationName: "Stratford",
    walkMins: 6,
    accessMode: "walk",
    scheduledMins: 22,
    p50Mins: 25,
    p90Mins: 30,
    medianRentGbp: 1800,
    medianRent1BedGbp: 1800,
    medianRent2BedGbp: 2300,
    medianRent3BedGbp: 2900,
    medianPriceKGbp: 550,
    priceSalesCount: 8,
    legs: [makeLeg("Victoria line to Brixton", "tube")],
    degradationDriver: "",
    reliabilityNotice: "",
    neighbourhood: {
      outcode: "E15",
      boroughName: "Newham",
      councilTaxBandDGbp: 1500,
      greenSpacePct: 24,
      parkWalkMins: 4,
      gymWalkMins: 6,
      goingOut: { pubs: 12, restaurants: 20, cafes: 14 },
    },
    ...overrides,
  };
}

let cleanup = () => {};

afterEach(() => {
  cleanup();
  cleanup = () => {};
  document.body.innerHTML = "";
});

function mountComparison(
  explanations: readonly HexExplanation[],
  overrides: Partial<ComparisonPanelViewState> = {},
  handlers: Partial<ComparisonPanelHandlers> = {},
) {
  const root = document.createElement("aside");
  document.body.append(root);
  const panel = createComparisonPanel(root, {
    onSelectHex: vi.fn(),
    onRemoveHex: vi.fn(),
    onClearAll: vi.fn(),
    onToggleOpen: vi.fn(),
    ...handlers,
  });
  cleanup = () => panel.dispose();
  const view: ComparisonPanelViewState = {
    comparedHexIds: explanations.map((exp) => exp.h3Index),
    comparedExplanations: Object.fromEntries(
      explanations.map((exp) => [exp.h3Index, exp]),
    ),
    cells: [],
    open: true,
    activeMode: "p90",
    trip: "morning",
    times: DEFAULT_COMMUTE_TIMES,
    rentBedrooms: "1bed",
    maxRentGbp: MAX_RENT_UNCAPPED_GBP,
    coupleMode: false,
    pinALabel: "King's Cross",
    pinBLabel: "Canary Wharf",
    selectedHexId: explanations[0]?.h3Index ?? null,
    inspectorOpen: false,
    loading: false,
    engineSource: "wasm",
    ...overrides,
  };
  panel.update(view);
  return { root, panel, view };
}

describe("Compare header transit line dots and postcode context", () => {
  it("renders unique ordered mode-tag colour dots alongside normalised outcodes", () => {
    const { root } = mountComparison([
      makeExplanation(HEXES[0], {
        bestStationName: "Stratford",
        legs: [
          makeLeg("Victoria line to Brixton", "tube"),
          makeLeg("Victoria line to Walthamstow", "tube"),
          makeLeg("Elizabeth line to Paddington", "elizabeth"),
        ],
        neighbourhood: { outcode: "e15 " },
      }),
      makeExplanation(HEXES[1], {
        bestStationName: "Hatfield",
        legs: [makeLeg("Great Northern to Moorgate", "national_rail")],
        neighbourhood: { outcode: "AL10" },
      }),
    ]);

    const cols = [...root.querySelectorAll<HTMLElement>("th.comparison-col")];
    expect(cols).toHaveLength(2);

    const firstDotsWrap = cols[0]!.querySelector<HTMLElement>(".comparison-col__dots")!;
    expect(firstDotsWrap.getAttribute("aria-hidden")).toBe("true");
    expect(firstDotsWrap.title).toBe("Victoria, Elizabeth");
    const firstDots = [...firstDotsWrap.querySelectorAll<HTMLElement>(".comparison-col__dot")];
    expect(firstDots).toHaveLength(2);
    expect(firstDots[0]!.className).toContain("mode-tag--tube-victoria");
    expect(firstDots[0]!.className).not.toMatch(/(?:^|\s)mode-tag(?:\s|$)/);
    expect(firstDots[1]!.className).toContain("mode-tag--elizabeth");
    expect(cols[0]!.querySelector(".comparison-col__context")?.textContent).toBe("E15");

    const secondDots = [...cols[1]!.querySelectorAll<HTMLElement>(".comparison-col__dot")];
    expect(secondDots).toHaveLength(1);
    expect(secondDots[0]!.className).toContain("mode-tag--national_rail-great-northern");
    expect(cols[1]!.querySelector(".comparison-col__context")?.textContent).toBe("AL10");
  });

  it("falls back to boroughName when outcode is absent and omits it when matching column name", () => {
    const { root } = mountComparison([
      makeExplanation(HEXES[0], {
        bestStationName: "Stratford",
        neighbourhood: { boroughName: "Newham" },
      }),
      makeExplanation(HEXES[1], {
        bestStationName: "newham",
        neighbourhood: { boroughName: "Newham" },
      }),
    ]);

    const cols = [...root.querySelectorAll<HTMLElement>("th.comparison-col")];
    expect(cols).toHaveLength(2);
    expect(cols[0]!.querySelector(".comparison-col__context")?.textContent).toBe(
      "Newham",
    );
    expect(cols[1]!.querySelector(".comparison-col__context")).toBeNull();
  });

  it("omits dots while loading or for direct-walk-only areas", () => {
    const walkOnly = makeExplanation(HEXES[0], {
      bestStationName: "King's Cross",
      walkMins: 12,
      directWalkMins: 12,
      legs: [],
      neighbourhood: { outcode: "N1C" },
    });
    const { root } = mountComparison([walkOnly], {
      comparedHexIds: [HEXES[0], HEXES[1]],
      comparedExplanations: { [HEXES[0]]: walkOnly },
      loading: true,
    });

    const cols = [...root.querySelectorAll<HTMLElement>("th.comparison-col")];
    // Walk-only area keeps its postcode outcode without any transit dots.
    expect(cols[0]!.querySelector(".comparison-col__dots")).toBeNull();
    expect(cols[0]!.querySelector(".comparison-col__context")?.textContent).toBe("N1C");
    // Loading area without explanation omits the meta row entirely.
    expect(cols[1]!.querySelector(".comparison-col__meta")).toBeNull();
  });

  it("combines deduplicated dots across both workplaces in couple mode", () => {
    const exp = makeExplanation(HEXES[0], {
      pinAWalkMins: 5,
      pinBWalkMins: 6,
      legs: [makeLeg("Northern line to Bank", "tube")],
      pinBLegs: [
        makeLeg("Northern line to Camden", "tube"),
        makeLeg("Jubilee line to Stratford", "tube"),
      ],
    });
    const dots = getColumnTransitDots(exp, true);
    expect(dots.map(({ label }) => label)).toEqual(["Northern", "Jubilee"]);
    expect(dots[1]!.colorClassName).toContain("mode-tag--tube-jubilee");

    // Walk-only leg to Pin A still keeps transit dots for Pin B.
    const mixed = makeExplanation(HEXES[1], {
      pinAWalkMins: 10,
      directWalkMins: 10,
      legs: [],
      pinBWalkMins: 5,
      pinBLegs: [makeLeg("DLR to Bank", "dlr")],
    });
    expect(getColumnTransitDots(mixed, true).map(({ label }) => label)).toEqual([
      "DLR",
    ]);
  });

  it("caps rendered header dots at 5 while naming every line in the tooltip", () => {
    const manyLegs = makeExplanation(HEXES[0], {
      legs: [
        makeLeg("Victoria line", "tube"),
        makeLeg("Central line", "tube"),
        makeLeg("Jubilee line", "tube"),
        makeLeg("Northern line", "tube"),
        makeLeg("Piccadilly line", "tube"),
        makeLeg("Elizabeth line", "elizabeth"),
      ],
    });
    const { root } = mountComparison([manyLegs, makeExplanation(HEXES[1])]);
    const wrap = root.querySelector<HTMLElement>(".comparison-col__dots")!;
    expect(wrap.querySelectorAll(".comparison-col__dot")).toHaveLength(5);
    expect(wrap.title).toBe(
      "Victoria, Central, Jubilee, Northern, Piccadilly, Elizabeth",
    );
  });
});

describe("Compare soft winner tint and quiet relative deltas", () => {
  it("shows Fastest/Cheapest on unique winners and relative deltas with large-gap emphasis", () => {
    const { root } = mountComparison([
      makeExplanation(HEXES[0], {
        bestStationName: "Stratford",
        scheduledMins: 18,
        p50Mins: 21,
        p90Mins: 26,
        medianRent1BedGbp: 1900,
        neighbourhood: { outcode: "E15", councilTaxBandDGbp: 1500 },
      }),
      makeExplanation(HEXES[1], {
        bestStationName: "Clapham",
        scheduledMins: 23,
        p50Mins: 26,
        p90Mins: 31,
        medianRent1BedGbp: 1773,
        neighbourhood: { outcode: "SW4", councilTaxBandDGbp: 1500 },
      }),
      makeExplanation(HEXES[2], {
        bestStationName: "Hatfield",
        scheduledMins: 32,
        p50Mins: 35,
        p90Mins: 44,
        medianRent1BedGbp: 1700,
        neighbourhood: { outcode: "AL10", councilTaxBandDGbp: 1500 },
      }),
    ]);

    const readRow = (metric: string) =>
      [...root.querySelectorAll<HTMLElement>(`tr[data-metric="${metric}"] td`)].map(
        (td) => {
          const delta = td.querySelector(".comparison-cell__delta");
          return {
            isBest: td.classList.contains("is-best"),
            delta: delta?.textContent ?? null,
            isWinnerCue:
              delta?.classList.contains("comparison-cell__delta--winner") ?? false,
            isLargeGap:
              delta?.classList.contains("comparison-cell__delta--large") ?? false,
          };
        },
      );

    // Commute rows: 26 min winner, +5 min quiet gap, +18 min large terracotta gap.
    expect(readRow("p90")).toEqual([
      { isBest: true, delta: "Fastest", isWinnerCue: true, isLargeGap: false },
      { isBest: false, delta: "+5 min", isWinnerCue: false, isLargeGap: false },
      { isBest: false, delta: "+18 min", isWinnerCue: false, isLargeGap: true },
    ]);
    expect(readRow("p50")).toEqual([
      { isBest: true, delta: "Fastest", isWinnerCue: true, isLargeGap: false },
      { isBest: false, delta: "+5 min", isWinnerCue: false, isLargeGap: false },
      { isBest: false, delta: "+14 min", isWinnerCue: false, isLargeGap: true },
    ]);
    expect(readRow("scheduled")).toEqual([
      { isBest: true, delta: "Fastest", isWinnerCue: true, isLargeGap: false },
      { isBest: false, delta: "+5 min", isWinnerCue: false, isLargeGap: false },
      { isBest: false, delta: "+14 min", isWinnerCue: false, isLargeGap: true },
    ]);

    // Monthly rent: GBP 1,700 winner, +GBP 73 quiet gap, +GBP 200 large terracotta gap.
    expect(readRow("rent")).toEqual([
      { isBest: false, delta: "+\u00a3200", isWinnerCue: false, isLargeGap: true },
      { isBest: false, delta: "+\u00a373", isWinnerCue: false, isLargeGap: false },
      { isBest: true, delta: "Cheapest", isWinnerCue: true, isLargeGap: false },
    ]);

    // Monthly total row also gets Cheapest + GBP deltas.
    const totalRow = readRow("est-total");
    expect(totalRow[2]).toEqual({
      isBest: true,
      delta: "Cheapest",
      isWinnerCue: true,
      isLargeGap: false,
    });
    expect(totalRow[1]!.delta).toMatch(/^\+\u00a3\d+/);
    expect(totalRow[0]!.isLargeGap).toBe(true);
  });

  it("highlights ties cleanly without winner cue and omits deltas when no real gap exists", () => {
    // Exact tie [26, 26, 44] and close tie [26, 28, 44]: both winners keep is-best,
    // neither gets Fastest, and the slower area still shows +18 min.
    for (const secondMins of [26, 28]) {
      const { root } = mountComparison([
        makeExplanation(HEXES[0], { p90Mins: 26, medianRent1BedGbp: 1500 }),
        makeExplanation(HEXES[1], { p90Mins: secondMins, medianRent1BedGbp: 1520 }),
        makeExplanation(HEXES[2], { p90Mins: 44, medianRent1BedGbp: 1510 }),
      ]);
      const p90Tds = [...root.querySelectorAll('tr[data-metric="p90"] td')];
      expect(p90Tds.map((td) => td.classList.contains("is-best"))).toEqual([
        true,
        true,
        false,
      ]);
      expect(
        p90Tds.map((td) => td.querySelector(".comparison-cell__delta")?.textContent ?? null),
      ).toEqual([null, null, "+18 min"]);

      // Rent values within GBP 25 close gap: no winner tint and no deltas.
      const rentTds = [...root.querySelectorAll('tr[data-metric="rent"] td')];
      expect(rentTds.some((td) => td.classList.contains("is-best"))).toBe(false);
      expect(rentTds.some((td) => td.querySelector(".comparison-cell__delta"))).toBe(
        false,
      );
      cleanup();
    }

    // Only one valid numeric value: no winner tint and no deltas.
    const { root } = mountComparison([
      makeExplanation(HEXES[0], { p90Mins: 26 }),
      makeExplanation(HEXES[1], { p90Mins: null }),
    ]);
    const p90Tds = [...root.querySelectorAll('tr[data-metric="p90"] td')];
    expect(p90Tds.some((td) => td.classList.contains("is-best"))).toBe(false);
    expect(p90Tds.some((td) => td.querySelector(".comparison-cell__delta"))).toBe(
      false,
    );
  });

  it("never shows relative deltas on qualitative, preference-dependent, or non-directional rows", () => {
    const baseCrime = {
      totalRatePer1k: 60,
      violenceRatePer1k: 20,
      asbOrderRatePer1k: 10,
      burglaryRobberyRatePer1k: 5,
      vehicleRatePer1k: 5,
      monthsCovered: 12,
      latestYearMonth: 202611,
    };
    const { root } = mountComparison(
      [
        makeExplanation(HEXES[0], {
          crime: {
            ...baseCrime,
            residentialRatePer1k: 35.4,
            highFootfall: false,
            percentileRank: 18,
          },
          medianPriceKGbp: 420,
          neighbourhood: {
            outcode: "E15",
            councilTaxBandDGbp: 1400,
            greenSpacePct: 32,
            parkWalkMins: 3,
            gymWalkMins: 5,
            goingOut: { pubs: 8, restaurants: 15, cafes: 10 },
          },
        }),
        makeExplanation(HEXES[1], {
          crime: {
            ...baseCrime,
            residentialRatePer1k: 128.6,
            highFootfall: true,
            percentileRank: 92,
          },
          medianPriceKGbp: 850,
          neighbourhood: {
            outcode: "W1",
            councilTaxBandDGbp: 2100,
            greenSpacePct: 8,
            parkWalkMins: 9,
            gymWalkMins: 2,
            goingOut: { pubs: 45, restaurants: 90, cafes: 60 },
          },
        }),
      ],
      {},
      {
        getPeople: (hexId) =>
          hexId === HEXES[0]
            ? {
                under15: { value: 14, moreThanPct: 55 },
                twenties: { value: 38, moreThanPct: 85 },
                thirtiesForties: { value: 26, moreThanPct: 40 },
                over65: { value: 7, moreThanPct: 20 },
                children: { value: 22, moreThanPct: 45 },
                privateRent: { value: 48, moreThanPct: 80 },
              }
            : {
                under15: { value: 8, moreThanPct: 20 },
                twenties: { value: 22, moreThanPct: 35 },
                thirtiesForties: { value: 30, moreThanPct: 60 },
                over65: { value: 16, moreThanPct: 75 },
                children: { value: 14, moreThanPct: 25 },
                privateRent: { value: 32, moreThanPct: 50 },
              },
      },
    );

    const nonDeltaMetrics = [
      "crime",
      "green",
      "price",
      "council-tax",
      "travel",
      "access",
      "amenities",
      "going-out",
      "people-adults",
      "people-others",
      "people-homes",
    ];
    for (const metric of nonDeltaMetrics) {
      const row = root.querySelector(`tr[data-metric="${metric}"]`);
      expect(row, `expected row ${metric} to render`).not.toBeNull();
      expect(
        row!.querySelector(".comparison-cell__delta"),
        `unexpected delta on ${metric}`,
      ).toBeNull();
    }
    // Crime row keeps Busy area badge and soft is-best highlight, with no delta.
    const crimeCells = [...root.querySelectorAll('tr[data-metric="crime"] td')];
    expect(crimeCells[0]!.classList.contains("is-best")).toBe(true);
    expect(crimeCells[1]!.querySelector(".comparison-footfall-tag")?.textContent).toBe(
      "Busy area",
    );
  });

  it("scales cleanly to 5 columns, saved flats, and full-screen Compare", () => {
    const [lat, lng] = cellToLatLng(HEXES[0]);
    const flat = createFlat({ lat, lng, label: "My flat" }, 1);
    const savedFlat = { ...flat, rentGbp: 1550 };
    const explanations = HEXES.map((hexId, index) =>
      makeExplanation(hexId, {
        bestStationName: `Area ${index + 1}`,
        p90Mins: 22 + index * 6,
        medianRent1BedGbp: 1600 + index * 120,
        neighbourhood: { outcode: `E${10 + index}`, councilTaxBandDGbp: 1500 },
      }),
    );

    const { root } = mountComparison(explanations.slice(0, 4), {
      flats: [savedFlat],
    });

    // 1 saved flat + 4 compared areas = 5 columns.
    expect(root.querySelectorAll("th.comparison-col")).toHaveLength(5);
    expect(root.querySelector(".comparison-table--wide")).not.toBeNull();
    // Saved flat wins rent (GBP 1,550 vs GBP 1,600+): unique Cheapest cue.
    const rentDeltas = [
      ...root.querySelectorAll('tr[data-metric="rent"] td .comparison-cell__delta'),
    ].map((el) => el.textContent);
    expect(rentDeltas).toEqual([
      "Cheapest",
      "+\u00a350",
      "+\u00a3170",
      "+\u00a3290",
      "+\u00a3410",
    ]);

    // Full-screen Compare preserves dots, winner tint, and deltas.
    root.querySelector<HTMLButtonElement>(".comparison-tray__full")!.click();
    expect(root.classList.contains("comparison-panel--full")).toBe(true);
    expect(root.querySelectorAll(".comparison-col__dots")).toHaveLength(5);
    expect(
      root.querySelectorAll('tr[data-metric="rent"] .comparison-cell__delta'),
    ).toHaveLength(5);
  });

  it("suppresses deltas and Cheapest cue on est-total when any figure is unsure", () => {
    const outerStAlbans = makeLeg(
      "Thameslink to Brighton",
      "national_rail",
      "St Albans City",
      "St Pancras",
    );
    const outerHatfield = makeLeg(
      "Great Northern to Moorgate",
      "national_rail",
      "Hatfield",
      "King's Cross",
    );
    const unpricedLeg = makeLeg(
      "South Western Railway",
      "national_rail",
      "Guildford",
      "Waterloo",
    );

    const assertNoTotalDeltas = (
      explanations: readonly HexExplanation[],
      expectedValues: readonly RegExp[],
    ) => {
      const { root } = mountComparison(explanations);
      const totalRow = root.querySelector('tr[data-metric="est-total"]')!;
      expect(totalRow).not.toBeNull();
      const cells = [...totalRow.querySelectorAll("td")];
      expect(cells).toHaveLength(expectedValues.length);
      // Row still ranks values (best !== null), confirming isUnsure suppressed deltas.
      expect(cells.some((cell) => cell.classList.contains("is-best"))).toBe(true);
      cells.forEach((cell, index) => {
        expect(cell.querySelector(".comparison-cell__value")?.textContent).toMatch(
          expectedValues[index]!,
        );
        expect(cell.querySelector(".comparison-cell__delta")).toBeNull();
        expect(cell.textContent).not.toContain("Cheapest");
      });
      // Exact rent row still keeps its winner cue and relative deltas.
      const rentDeltas = [
        ...root.querySelectorAll('tr[data-metric="rent"] .comparison-cell__delta'),
      ].map((el) => el.textContent);
      expect(rentDeltas).toContain("Cheapest");
      cleanup();
    };

    // Single "Up to" outer-fare total alongside an exact TfL total.
    assertNoTotalDeltas(
      [
        makeExplanation(HEXES[0], {
          bestStationName: "Hatfield",
          medianRent1BedGbp: 1070,
          legs: [outerHatfield],
          neighbourhood: { outcode: "AL10", councilTaxBandDGbp: 1500 },
        }),
        makeExplanation(HEXES[1], {
          bestStationName: "Stratford",
          medianRent1BedGbp: 1540,
          legs: [makeLeg("Central line", "tube", "Stratford", "Liverpool Street")],
          neighbourhood: { outcode: "E15", councilTaxBandDGbp: 1500 },
        }),
      ],
      [/^Up to \u00a3/, /^\u00a3/],
    );

    // Two "Up to" outer-fare totals.
    assertNoTotalDeltas(
      [
        makeExplanation(HEXES[0], {
          bestStationName: "Hatfield",
          medianRent1BedGbp: 1070,
          legs: [outerHatfield],
          neighbourhood: { outcode: "AL10", councilTaxBandDGbp: 1500 },
        }),
        makeExplanation(HEXES[1], {
          bestStationName: "St Albans",
          medianRent1BedGbp: 1650,
          legs: [outerStAlbans],
          neighbourhood: { outcode: "AL1", councilTaxBandDGbp: 1500 },
        }),
      ],
      [/^Up to \u00a3/, /^Up to \u00a3/],
    );

    // Incomplete totals (both missing travel, so canRankTotals is true but
    // total.complete is false -> isUnsure is true).
    assertNoTotalDeltas(
      [
        makeExplanation(HEXES[0], {
          bestStationName: "Guildford",
          medianRent1BedGbp: 1300,
          legs: [unpricedLeg],
          neighbourhood: { outcode: "GU1", councilTaxBandDGbp: 1500 },
        }),
        makeExplanation(HEXES[1], {
          bestStationName: "Woking",
          medianRent1BedGbp: 1700,
          legs: [unpricedLeg],
          neighbourhood: { outcode: "GU21", councilTaxBandDGbp: 1500 },
        }),
      ],
      [/^\u00a3/, /^\u00a3/],
    );
  });

  it("defines colocated soft winner tint, dot, and terracotta large-delta rules", async () => {
    const css = await readStylesCss("src/ui/comparison/comparisonTable.css");
    expect(css).toContain("rgba(11, 110, 110, 0.08)");
    expect(css).toContain(".comparison-col__dots > .comparison-col__dot");
    expect(css).toContain("min-height: 7px");
    expect(css).toContain("min-height: 6px");
    expect(css).toContain(".comparison-cell__delta--winner");
    expect(css).toContain(".comparison-cell__delta--large");
  });
});
