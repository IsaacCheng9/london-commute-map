// @vitest-environment jsdom
import { cellToLatLng } from "h3-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_RENT_UNCAPPED_GBP } from "../src/map/hexLayer";
import { createFlat } from "../src/state/flats";
import { getComparisonModePills } from "../src/ui/comparison/access";
import { findBestMin } from "../src/ui/comparison/columns";
import {
  createComparisonPanel,
  type ComparisonPanel,
  type ComparisonPanelViewState,
} from "../src/ui/comparison/panel";
import { crowdingNote } from "../src/ui/crowding";
import { costNote, notes } from "../src/ui/figureInfo";
import {
  DEFAULT_COMMUTE_TIMES,
  type HexCommuteCell,
  type HexExplanation,
  type LastTrain,
  type RouteLeg,
  type TransitMode,
} from "../src/worker/types";
import { installPopovers, removePopovers } from "./popovers";
import { presetTimes } from "./quickTripTimes";
import { readStylesCss } from "./readStylesCss";

const HEX_A = "89194ad1683ffff";
const HEX_B = "89194e699d7ffff";
const HEX_C = "89195da4a8fffff";

function makeExplanation(
  h3Index: string,
  overrides: Partial<HexExplanation> = {},
): HexExplanation {
  return {
    h3Index,
    bestStationName: "Hatfield",
    walkMins: 7,
    accessMode: "walk",
    scheduledMins: 32,
    p50Mins: 35,
    p90Mins: 44,
    medianRentGbp: 1850,
    medianRent1BedGbp: 1450,
    medianRent2BedGbp: 1950,
    medianRent3BedGbp: 2500,
    medianPriceKGbp: 420,
    priceSalesCount: 14,
    legs: [
      {
        routeName: "Great Northern",
        mode: "national_rail",
        fromStop: "Hatfield",
        toStop: "King's Cross St. Pancras",
        durationMins: 23,
        cancelRatePct: 8.2,
        p90DelayMins: 18,
      },
    ],
    degradationDriver: "Great Northern tail delays drive P90 overhead.",
    reliabilityNotice: "Methodology notice.",
    ...overrides,
  };
}

function makeViewState(
  overrides: Partial<ComparisonPanelViewState> = {},
): ComparisonPanelViewState {
  return {
    comparedHexIds: [HEX_A, HEX_B],
    comparedExplanations: {
      [HEX_A]: makeExplanation(HEX_A, {
        bestStationName: "Hatfield",
        scheduledMins: 32,
        p50Mins: 35,
        p90Mins: 44,
        medianRent1BedGbp: 1450,
        medianRent2BedGbp: 1950,
        medianPriceKGbp: 420,
        priceSalesCount: 14,
        walkMins: 7,
        accessMode: "walk",
      }),
      [HEX_B]: makeExplanation(HEX_B, {
        bestStationName: "Stratford",
        scheduledMins: 18,
        p50Mins: 21,
        p90Mins: 26,
        medianRent1BedGbp: 1900,
        medianRent2BedGbp: 2450,
        medianPriceKGbp: 1050,
        priceSalesCount: 1,
        walkMins: 5,
        accessMode: "cycle",
        legs: [
          {
            routeName: "Victoria line to Brixton",
            mode: "tube",
            fromStop: "Stratford",
            toStop: "King's Cross St. Pancras",
            durationMins: 12,
            cancelRatePct: 1.4,
            p90DelayMins: 4,
          },
          {
            routeName: "Elizabeth line",
            mode: "elizabeth",
            fromStop: "Stratford",
            toStop: "Farringdon",
            durationMins: 9,
            cancelRatePct: 2.1,
            p90DelayMins: 6,
          },
        ],
      }),
    },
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
    selectedHexId: HEX_A,
    inspectorOpen: true,
    mapPickActive: false,
    loading: false,
    engineSource: "wasm",
    ...overrides,
  };
}

describe("ComparisonPanel helpers", () => {
  it("finds the minimum only when at least 2 finite values differ", () => {
    expect(findBestMin([20])).toBeNull();
    expect(findBestMin([20, null])).toBeNull();
    expect(findBestMin([20, 20])).toBeNull();
    expect(findBestMin([20, 35])).toBe(20);
    expect(findBestMin([20, 20, 35])).toBe(20);
    expect(findBestMin([null, 30, 18])).toBe(18);
  });

  it("extracts deduplicated TfL Tube line and transit mode pills", () => {
    const pills = getComparisonModePills([
      {
        routeName: "Metropolitan line to Aldgate",
        mode: "tube",
        fromStop: "A",
        toStop: "B",
        durationMins: 8,
        cancelRatePct: 2,
        p90DelayMins: 8,
      },
      {
        routeName: "Metropolitan line to Uxbridge",
        mode: "tube",
        fromStop: "B",
        toStop: "C",
        durationMins: 5,
        cancelRatePct: 2,
        p90DelayMins: 8,
      },
      {
        routeName: "Hammersmith & City line",
        mode: "tube",
        fromStop: "C",
        toStop: "D",
        durationMins: 4,
        cancelRatePct: 2,
        p90DelayMins: 6,
      },
      {
        routeName: "Bus 38",
        mode: "bus",
        fromStop: "D",
        toStop: "E",
        durationMins: 10,
        cancelRatePct: 3,
        p90DelayMins: 5,
      },
    ]);

    expect(pills).toEqual([
      {
        label: "Metropolitan",
        className: "mode-tag mode-tag--tube mode-tag--tube-metropolitan",
        mode: "tube",
      },
      {
        label: "H&C",
        className: "mode-tag mode-tag--tube mode-tag--tube-hammersmith-city",
        mode: "tube",
      },
      {
        label: "Bus",
        className: "mode-tag mode-tag--bus",
        mode: "bus",
      },
    ]);
  });

  it("names each train company once and marks it as National Rail", () => {
    const ride = (routeName: string, mode: TransitMode = "national_rail") => ({
      routeName,
      mode,
      fromStop: "A",
      toStop: "B",
      durationMins: 8,
      cancelRatePct: 2,
      p90DelayMins: 8,
    });
    const pills = getComparisonModePills(
      [ride("Great Northern to Moorgate"), ride("Northern line to Bank", "tube")],
      [
        ride("Great Northern to King's Cross"),
        ride("South Western Railway to Waterloo"),
        ride("Southeastern High Speed to St Pancras"),
        ride("Mildmay to Stratford", "overground"),
      ],
    );
    expect(pills.map(({ label, mode }) => [label, mode])).toEqual([
      ["Great Northern", "national_rail"],
      ["Northern", "tube"],
      ["South Western", "national_rail"],
      ["Southeastern", "national_rail"],
      ["Mildmay", "overground"],
    ]);
    expect(pills[4]!.className).toContain("mode-tag--overground-mildmay");
    expect(pills[0]!.className).toBe(
      "mode-tag mode-tag--national_rail mode-tag--national_rail-great-northern",
    );
    // High-speed trains are the same company, so they share its colour.
    expect(pills[3]!.className).toContain("mode-tag--national_rail-southeastern");
  });
});

describe("ComparisonPanel", () => {
  afterEach(() => {
    removePopovers();
    document.body.innerHTML = "";
  });

  it("hides completely when no hexes are pinned or during map-pick mode", () => {
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });

    panel.update(makeViewState({ comparedHexIds: [], open: false }));
    expect(root.hidden).toBe(true);

    panel.update(makeViewState({ mapPickActive: true, open: true }));
    expect(root.hidden).toBe(true);
    expect(root.querySelector<HTMLElement>("#comparison-tray")?.hidden).toBe(
      true,
    );

    panel.dispose();
  });

  it("renders side-by-side commute, housing, access, modes, and best-value highlights", () => {
    const root = document.createElement("aside");
    const onSelectHex = vi.fn();
    const onRemoveHex = vi.fn();
    const onClearAll = vi.fn();
    const onToggleOpen = vi.fn();
    const panel = createComparisonPanel(root, {
      onSelectHex,
      onRemoveHex,
      onClearAll,
      onToggleOpen,
    });

    panel.update(makeViewState());

    expect(root.hidden).toBe(false);
    expect(root.querySelector(".comparison-toggle__label")?.textContent).toBe(
      "Compare (2)",
    );
    const tray = root.querySelector<HTMLElement>("#comparison-tray")!;
    expect(tray.hidden).toBe(false);
    // The button above already counts the areas.
    expect(tray.querySelector(".comparison-tray__subtitle")!.textContent).toBe(
      "1-bed \u00b7 Weekday Morning",
    );
    panel.update(makeViewState({ open: true, addingBuses: true }));
    expect(tray.querySelector(".comparison-tray__subtitle")!.textContent).toBe(
      "1-bed \u00b7 Weekday Morning \u00b7 Buses loading",
    );

    // P90 row is marked active and Stratford (26 min) is highlighted best.
    const p90Row = tray.querySelector('tr[data-metric="p90"]')!;
    expect(p90Row.classList.contains("is-active-horizon")).toBe(true);
    expect(p90Row.classList.contains("comparison-row--p90")).toBe(true);
    const p90Cells = [...p90Row.querySelectorAll("td")];
    expect(p90Cells[0]?.querySelector(".comparison-cell__value")?.textContent).toBe("44 min");
    expect(p90Cells[0]?.querySelector(".comparison-cell__delta")?.textContent).toBe("+18 min");
    expect(p90Cells[0]?.classList.contains("is-best")).toBe(false);
    expect(p90Cells[1]?.querySelector(".comparison-cell__value")?.textContent).toBe("26 min");
    expect(p90Cells[1]?.querySelector(".comparison-cell__delta")?.textContent).toBe("Fastest");
    expect(p90Cells[1]?.classList.contains("is-best")).toBe(true);

    // 1-Bed Rent highlights Hatfield (cheaper: GBP 1,450/mo vs GBP 1,900/mo).
    const rentRow = tray.querySelector('tr[data-metric="rent"]')!;
    expect(rentRow.querySelector("th")?.textContent).toBe("1-Bed Rent");
    const rentCells = [...rentRow.querySelectorAll("td")];
    expect(rentCells[0]?.querySelector(".comparison-cell__value")?.textContent).toBe("\u00a31,450/mo");
    expect(rentCells[0]?.querySelector(".comparison-cell__delta")?.textContent).toBe("Cheapest");
    expect(rentCells[0]?.classList.contains("is-best")).toBe(true);
    expect(rentCells[1]?.querySelector(".comparison-cell__value")?.textContent).toBe("\u00a31,900/mo");
    expect(rentCells[1]?.querySelector(".comparison-cell__delta")?.textContent).toBe("+\u00a3450");
    expect(rentCells[1]?.classList.contains("is-best")).toBe(false);

    // Sold price formats millions, shows compact sales count, and highlights the lowest price.
    const priceCells = [
      ...tray.querySelectorAll('tr[data-metric="price"] td'),
    ];
    expect(priceCells[0]?.textContent).toContain("\u00a3420k");
    expect(priceCells[0]?.textContent).toContain("14 sales");
    expect(priceCells[0]?.classList.contains("is-best")).toBe(true);
    expect(priceCells[1]?.textContent).toContain("\u00a31.05M");
    expect(priceCells[1]?.textContent).toContain("1 sale");
    expect(priceCells[1]?.classList.contains("is-best")).toBe(false);

    // Crime row is omitted when no pinned area has crime.
    expect(tray.querySelector('tr[data-metric="crime"]')).toBeNull();

    // Access and transport reuses TfL Tube line classes.
    const accessCells = [
      ...tray.querySelectorAll('tr[data-metric="access"] td'),
    ];
    expect(accessCells[0]?.textContent).toContain("7m walk");
    expect(accessCells[0]?.classList.contains("is-best")).toBe(false);
    const icons = accessCells.map((cell) => cell.querySelector(".mode-tag svg"));
    expect(icons[0]?.querySelector("title")?.textContent).toBe("National Rail");
    expect(icons[1]?.querySelector("title")?.textContent).toBe("Tube");
    expect(accessCells[1]?.textContent).toContain("5m cycle");
    // Two minutes is too little to call either the best.
    expect(accessCells[1]?.classList.contains("is-best")).toBe(false);
    expect(
      accessCells[1]?.querySelector(".mode-tag--tube-victoria"),
    ).not.toBeNull();
    // The label already says Elizabeth, so its drawing doesn't repeat it.
    const elizabeth = accessCells[1]?.querySelector(".mode-tag--elizabeth svg");
    expect(elizabeth?.getAttribute("aria-hidden")).toBe("true");

    // Clicking area header, remove button, clear all, and close fires callbacks.
    const selectBtns = [
      ...tray.querySelectorAll<HTMLButtonElement>(".comparison-col__select"),
    ];
    // Print hides these buttons and shows the names from their headings instead.
    expect(
      selectBtns.map(
        (btn) => btn.closest<HTMLElement>(".comparison-col__head")?.dataset.name,
      ),
    ).toEqual(selectBtns.map((btn) => btn.textContent));
    expect(selectBtns[0]?.classList.contains("is-selected")).toBe(true);
    selectBtns[1]?.click();
    expect(onSelectHex).toHaveBeenCalledWith(HEX_B);

    const removeBtns = [
      ...tray.querySelectorAll<HTMLButtonElement>(".comparison-col__remove"),
    ];
    removeBtns[0]?.click();
    expect(onRemoveHex).toHaveBeenCalledWith(HEX_A);

    tray.querySelector<HTMLButtonElement>(".comparison-tray__clear")?.click();
    expect(onClearAll).toHaveBeenCalledTimes(1);

    tray.querySelector<HTMLButtonElement>(".comparison-tray__close")?.click();
    expect(onToggleOpen).toHaveBeenCalledWith(false);

    panel.dispose();
  });

  it("renders Crime row with lowest-rate highlight and Busy area badge, plus couple Pin A / Pin B sub-line", () => {
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });

    const cells: HexCommuteCell[] = [
      {
        h3Index: HEX_A,
        scheduledMins: 32,
        p50Mins: 35,
        p90Mins: 44,
        medianRentGbp: 1850,
        medianRent1BedGbp: 1450,
        medianPriceKGbp: 420,
        pinAMins: 44,
        pinBMins: 38,
      },
      {
        h3Index: HEX_B,
        scheduledMins: 18,
        p50Mins: 21,
        p90Mins: 26,
        medianRentGbp: 2300,
        medianRent1BedGbp: 1900,
        medianPriceKGbp: 610,
        pinAMins: 22,
        pinBMins: 26,
      },
      {
        h3Index: HEX_C,
        scheduledMins: 24,
        p50Mins: 27,
        p90Mins: 34,
        medianRentGbp: 2100,
        medianRent1BedGbp: 1650,
        medianPriceKGbp: 530,
        pinAMins: 34,
        pinBMins: null,
      },
    ];

    panel.update(
      makeViewState({
        comparedHexIds: [HEX_A, HEX_B, HEX_C],
        coupleMode: true,
        cells,
        comparedExplanations: {
          [HEX_A]: makeExplanation(HEX_A, {
            bestStationName: "Hatfield",
            crime: {
              residentialRatePer1k: 37.2,
              totalRatePer1k: 41.0,
              violenceRatePer1k: 14.0,
              asbOrderRatePer1k: 11.2,
              burglaryRobberyRatePer1k: 6.0,
              vehicleRatePer1k: 6.0,
              percentileRank: 21,
              highFootfall: false,
              monthsCovered: 12,
              latestYearMonth: 2026 * 12 + 9,
            },
          }),
          [HEX_B]: makeExplanation(HEX_B, {
            bestStationName: "Stratford",
            p90Mins: 26,
            crime: {
              residentialRatePer1k: 126.4,
              totalRatePer1k: 165.0,
              violenceRatePer1k: 48.0,
              asbOrderRatePer1k: 42.4,
              burglaryRobberyRatePer1k: 20.0,
              vehicleRatePer1k: 16.0,
              percentileRank: 93,
              highFootfall: true,
              monthsCovered: 12,
              latestYearMonth: 2026 * 12 + 9,
            },
          }),
          [HEX_C]: makeExplanation(HEX_C, {
            bestStationName: "Brixton",
            p90Mins: 34,
            crime: undefined,
          }),
        },
      }),
    );

    expect(root.querySelector(".comparison-toggle__label")?.textContent).toBe(
      "Compare (3)",
    );

    const p90Cells = [...root.querySelectorAll('tr[data-metric="p90"] td')];
    expect(p90Cells[0]?.textContent).toContain("Pin A 44m / Pin B 38m");
    expect(p90Cells[1]?.textContent).toContain("Pin A 22m / Pin B 26m");
    expect(p90Cells[2]?.textContent).toContain("Pin A 34m / Pin B \u2014");

    const crimeRow = root.querySelector('tr[data-metric="crime"]')!;
    const crimeCells = [...crimeRow.querySelectorAll("td")];
    expect(crimeCells[0]?.textContent).toContain("37.2");
    expect(crimeCells[0]?.textContent).toContain("Above 20% of London");
    expect(crimeCells[0]?.classList.contains("is-best")).toBe(true);
    expect(crimeCells[0]?.querySelector(".comparison-footfall-tag")).toBeNull();

    expect(crimeCells[1]?.textContent).toContain("126.4");
    expect(crimeCells[1]?.textContent).toContain("Above 92% of London");
    expect(crimeCells[1]?.classList.contains("is-best")).toBe(false);
    expect(
      crimeCells[1]?.querySelector(".comparison-footfall-tag")?.textContent,
    ).toBe("Busy area");

    expect(crimeCells[2]?.textContent).toBe("No data");
    panel.dispose();
  });

  it("respects missing-data, tie, and direct-walk rules for Sold Price and Access and transport highlights", () => {
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });

    // Equal sold prices and equal station access times -> no winner highlighted.
    panel.update(
      makeViewState({
        comparedExplanations: {
          [HEX_A]: makeExplanation(HEX_A, {
            medianPriceKGbp: 500,
            walkMins: 5,
          }),
          [HEX_B]: makeExplanation(HEX_B, {
            medianPriceKGbp: 500,
            walkMins: 5,
          }),
        },
      }),
    );
    expect(root.querySelector('tr[data-metric="price"] th button')).toBeNull();
    expect(
      [...root.querySelectorAll('tr[data-metric="price"] td')].some((td) =>
        td.classList.contains("is-best"),
      ),
    ).toBe(false);
    expect(
      [...root.querySelectorAll('tr[data-metric="access"] td')].some((td) =>
        td.classList.contains("is-best"),
      ),
    ).toBe(false);

    // Missing price (0) and direct-walk-only vs station walk -> neither row highlights a single valid value.
    panel.update(
      makeViewState({
        comparedExplanations: {
          [HEX_A]: makeExplanation(HEX_A, {
            medianPriceKGbp: 0,
            walkMins: 12,
            directWalkMins: 12,
            legs: [],
          }),
          [HEX_B]: makeExplanation(HEX_B, {
            medianPriceKGbp: 620,
            walkMins: 6,
          }),
        },
      }),
    );
    expect(
      [...root.querySelectorAll('tr[data-metric="price"] td')].some((td) =>
        td.classList.contains("is-best"),
      ),
    ).toBe(false);
    const accessCells = [
      ...root.querySelectorAll('tr[data-metric="access"] td'),
    ];
    expect(accessCells[0]?.textContent).toBe("12m direct walk");
    expect(accessCells.some((td) => td.classList.contains("is-best"))).toBe(
      false,
    );

    panel.dispose();
  });

  it("classifies Pin B direct walks accurately in couple mode without mixing Pin A legs or governing walkMins", () => {
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });

    const HEX_CLERKENWELL = "89194ad329bffff";
    const wasmCells: HexCommuteCell[] = [
      {
        h3Index: HEX_CLERKENWELL,
        scheduledMins: 22,
        p50Mins: 22,
        p90Mins: 22,
        medianRentGbp: 2600,
        medianRent1BedGbp: 2300,
        medianPriceKGbp: 780,
      },
      {
        h3Index: HEX_B,
        scheduledMins: 16,
        p50Mins: 16,
        p90Mins: 16,
        medianRentGbp: 2800,
        medianRent1BedGbp: 2500,
        medianPriceKGbp: 820,
      },
    ];

    panel.update(
      makeViewState({
        comparedHexIds: [HEX_CLERKENWELL, HEX_B],
        coupleMode: true,
        pinALabel: "King's Cross",
        pinBLabel: "Bank",
        cells: wasmCells,
        comparedExplanations: {
          [HEX_CLERKENWELL]: makeExplanation(HEX_CLERKENWELL, {
            bestStationName: "Bank",
            walkMins: 22,
            accessMode: "walk",
            scheduledMins: 22,
            p50Mins: 22,
            p90Mins: 22,
            pinAStationName: "Farringdon",
            pinAWalkMins: 4,
            pinAAccessMode: "walk",
            legs: [
              {
                routeName: "Metropolitan line",
                mode: "tube",
                fromStop: "Farringdon",
                toStop: "King's Cross St. Pancras",
                durationMins: 3,
                cancelRatePct: 2.0,
                p90DelayMins: 6,
              },
            ],
            pinBStationName: "Bank",
            pinBWalkMins: 22,
            pinBAccessMode: "walk",
            pinBDirectWalkMins: 22,
            pinBLegs: [],
          }),
          [HEX_B]: makeExplanation(HEX_B, {
            bestStationName: "King's Cross",
            walkMins: 16,
            accessMode: "walk",
            directWalkMins: 10,
            pinAStationName: "King's Cross",
            pinAWalkMins: 10,
            pinAAccessMode: "walk",
            legs: [],
            pinBStationName: "Bank",
            pinBWalkMins: 16,
            pinBAccessMode: "walk",
            pinBDirectWalkMins: 16,
            pinBLegs: [],
          }),
        },
      }),
    );

    const p90Cells = [...root.querySelectorAll('tr[data-metric="p90"] td')];
    expect(p90Cells[0]?.textContent).toContain(
      "Pin A 4m access / Pin B 22m direct walk",
    );
    expect(p90Cells[1]?.textContent).toContain(
      "Pin A 10m direct walk / Pin B 16m direct walk",
    );

    const accessCells = [
      ...root.querySelectorAll('tr[data-metric="access"] td'),
    ];
    expect(accessCells[0]?.querySelector(".comparison-access-text")?.textContent).toBe(
      "A: 4m walk \u00b7 B: 22m direct walk",
    );
    expect(
      accessCells[0]?.querySelector(".mode-tag--tube-metropolitan"),
    ).not.toBeNull();
    expect(accessCells[0]?.querySelectorAll(".mode-tag")).toHaveLength(1);

    expect(accessCells[1]?.querySelector(".comparison-access-text")?.textContent).toBe(
      "A: 10m direct walk \u00b7 B: 16m direct walk",
    );
    expect(accessCells[1]?.querySelectorAll(".mode-tag")).toHaveLength(0);

    panel.dispose();
  });

  it("says when a bad day is too late to time, not unreachable", () => {
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });
    panel.update(
      makeViewState({
        comparedExplanations: {
          [HEX_A]: makeExplanation(HEX_A, { p90Mins: null }),
          [HEX_B]: makeExplanation(HEX_B, {
            scheduledMins: null,
            p50Mins: null,
            p90Mins: null,
          }),
        },
      }),
    );
    const cells = root.querySelectorAll(
      'tr[data-metric="p90"] .comparison-cell__value',
    );
    expect([...cells].map((node) => node.textContent)).toEqual([
      "Too late to time",
      "No route",
    ]);
    panel.dispose();
  });

  it("shows Unavailable instead of ellipsis in metric cells after a routing failure when not loading", () => {
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });

    // While loading with no cells or explanations -> muted ellipsis.
    panel.update(
      makeViewState({
        comparedHexIds: [HEX_A, HEX_B],
        comparedExplanations: {},
        cells: [],
        loading: true,
      }),
    );
    for (const metric of ["scheduled", "p50", "p90", "rent", "price", "access"]) {
      const cells = [...root.querySelectorAll(`tr[data-metric="${metric}"] td .comparison-cell__value`)];
      expect(cells.map((node) => node.textContent)).toEqual(["\u2026", "\u2026"]);
      expect(cells.every((node) => node.classList.contains("is-muted"))).toBe(true);
    }

    // After a routing failure (loading: false, cells: [], comparedExplanations: {}) -> muted Unavailable.
    panel.update(
      makeViewState({
        comparedHexIds: [HEX_A, HEX_B],
        comparedExplanations: {},
        cells: [],
        loading: false,
      }),
    );
    for (const metric of ["scheduled", "p50", "p90", "rent", "price", "access"]) {
      const cells = [...root.querySelectorAll(`tr[data-metric="${metric}"] td .comparison-cell__value`)];
      expect(cells.map((node) => node.textContent)).toEqual([
        "Unavailable",
        "Unavailable",
      ]);
      expect(cells.every((node) => node.classList.contains("is-muted"))).toBe(true);
    }

    panel.dispose();
  });

  it("wraps comparison metric labels on mobile, allows couple sub-lines to wrap, sets table min-width, and docks Top areas beside Compare below 1640px", async () => {
    const stylesCss = await readStylesCss();

    expect(stylesCss).toMatch(
      /@media\s*\(min-width:\s*769px\)\s*and\s*\(max-width:\s*1639px\)\s*and\s*\(min-height:\s*501px\),\s*\(min-width:\s*769px\)\s*and\s*\(max-width:\s*1280px\)\s*\{\s*\.app-shell--has-comparison\s+\.shortlist-panel:not\(\s*\.shortlist-panel--inspector-open,\s*\.shortlist-panel--expanded\s*\)\s*\{[^}]*bottom:\s*16px/,
    );
    expect(stylesCss).toMatch(
      /\.comparison-table\s*\{[^}]*min-width\s*:/,
    );
    expect(stylesCss).toMatch(
      /\.comparison-cell__couple\s*\{[^}]*white-space:\s*normal[^}]*overflow-wrap:\s*anywhere/,
    );
    expect(stylesCss).toMatch(
      /\.comparison-table__label\s*\{[^}]*white-space:\s*normal/,
    );
    // Printed names wrap inside their columns, even without spaces.
    expect(stylesCss).toMatch(
      /\.comparison-col__head::before\s*\{[^}]*overflow-wrap:\s*anywhere/,
    );
  });

  it("returns to the chosen column when a flat is in the same area", () => {
    const root = document.createElement("aside");
    document.body.append(root);
    const [lat, lng] = cellToLatLng(HEX_A);
    const flat = {
      ...createFlat({ lat, lng, label: "Mine" }, 1),
      rentGbp: 1650,
    };
    const view = makeViewState({
      comparedHexIds: [HEX_A],
      flats: [flat],
      open: true,
    });
    const panel: ComparisonPanel = createComparisonPanel(root, {
      onSelectHex: () => panel.update(view),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });
    panel.update(view);
    expect(root.querySelector(".comparison-tray__subtitle")!.textContent).toBe(
      "1 flat \u00b7 1 area \u00b7 1-bed \u00b7 Weekday Morning",
    );
    const area = () =>
      root.querySelectorAll<HTMLElement>(".comparison-col__select")[1]!;
    area().focus();
    area().click();
    expect(document.activeElement).toBe(area());
    panel.dispose();
    root.remove();
  });

  it("restores keyboard focus after column remove and column select re-renders", () => {
    const root = document.createElement("aside");
    document.body.append(root);
    let currentView = makeViewState({
      comparedHexIds: [HEX_A, HEX_B, HEX_C],
      comparedExplanations: {
        ...makeViewState().comparedExplanations,
        [HEX_C]: makeExplanation(HEX_C, { bestStationName: "Brixton" }),
      },
      open: true,
    });
    const panel = createComparisonPanel(root, {
      onSelectHex: (hexId) => {
        currentView = { ...currentView, selectedHexId: hexId };
        panel.update(currentView);
      },
      onRemoveHex: (hexId) => {
        const nextIds = currentView.comparedHexIds.filter((id) => id !== hexId);
        currentView = { ...currentView, comparedHexIds: nextIds };
        panel.update(currentView);
      },
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });

    try {
      panel.update(currentView);

      // 1. Selecting column B via keyboard keeps focus on column B's select button when tray stays open.
      const selectBtns = [
        ...root.querySelectorAll<HTMLButtonElement>(".comparison-col__select"),
      ];
      selectBtns[1]!.focus();
      selectBtns[1]!.click();
      expect(document.activeElement).not.toBe(document.body);
      expect(
        (document.activeElement as HTMLButtonElement | null)?.dataset.hexId,
      ).toBe(HEX_B);

      // 2. Removing the first column focuses the next remaining column's remove button (Stratford).
      const removeBtns = [
        ...root.querySelectorAll<HTMLButtonElement>(".comparison-col__remove"),
      ];
      removeBtns[0]!.focus();
      removeBtns[0]!.click();
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement?.getAttribute("aria-label")).toBe(
        "Remove Stratford from Compare",
      );

      // 3. Removing the last column focuses the previous remaining column's remove button.
      const remainingRemoves = [
        ...root.querySelectorAll<HTMLButtonElement>(".comparison-col__remove"),
      ];
      remainingRemoves[1]!.focus();
      remainingRemoves[1]!.click();
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement?.getAttribute("aria-label")).toBe(
        "Remove Stratford from Compare",
      );

      // 4. If removing collapses the tray while pins remain, focus returns to the Compare pill toggle.
      panel.dispose();
      const togglePanel: ComparisonPanel = createComparisonPanel(root, {
        onSelectHex: vi.fn(),
        onRemoveHex: () => {
          togglePanel.update(
            makeViewState({ comparedHexIds: [HEX_B], open: false }),
          );
        },
        onClearAll: vi.fn(),
        onToggleOpen: vi.fn(),
      });
      togglePanel.update(makeViewState({ comparedHexIds: [HEX_A, HEX_B], open: true }));
      const firstRemove = root.querySelector<HTMLButtonElement>(
        ".comparison-col__remove",
      )!;
      firstRemove.focus();
      firstRemove.click();
      expect(document.activeElement).toBe(
        root.querySelector(".comparison-toggle"),
      );
      togglePanel.dispose();
    } finally {
      panel.dispose();
    }
  });

  it("shows the next button to remove a column, without scrolling past it", () => {
    const root = document.createElement("aside");
    document.body.append(root);
    let view = makeViewState();
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: (hexId) => {
        view = {
          ...view,
          comparedHexIds: view.comparedHexIds.filter((id) => id !== hexId),
        };
        panel.update(view);
      },
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });
    panel.update(view);
    const wrap = root.querySelector(".comparison-table-wrap")!;
    const corner = root.querySelector(".comparison-table__corner")!;
    const [first, last] = root.querySelectorAll<HTMLElement>(
      ".comparison-col__remove",
    );
    // The row names stay put on the left, and cover what scrolls under them.
    corner.getBoundingClientRect = () => new DOMRect(16, 0, 98, 40);
    first!.getBoundingClientRect = () =>
      new DOMRect(294 - wrap.scrollLeft, 0, 24, 24);
    wrap.scrollLeft = 204;
    const focus = vi.spyOn(first!, "focus");
    last!.focus();
    last!.click();
    expect(document.activeElement).toBe(first);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(first!.getBoundingClientRect().left).toBe(114);
    panel.dispose();
  });

  it("shows the next button when removing a column shortens the headings", () => {
    const root = document.createElement("aside");
    document.body.append(root);
    let view = makeViewState();
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: () => {
        view = { ...view, comparedHexIds: [HEX_B] };
        panel.update(view);
      },
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });
    panel.update(view);
    const wrap = root.querySelector(".comparison-table-wrap")!;
    const [first, last] = root.querySelectorAll<HTMLElement>(
      ".comparison-col__remove",
    );
    wrap.getBoundingClientRect = () => new DOMRect(16, 100, 358, 300);
    // A long name in the first column makes the headings taller.
    const setTop = (button: HTMLElement) => {
      button.getBoundingClientRect = () => {
        const top = view.comparedHexIds.length > 1 ? 160 : 106;
        return new DOMRect(200, top - wrap.scrollTop, 32, 32);
      };
    };
    setTop(first!);
    setTop(last!);
    wrap.scrollTop = 46;
    first!.focus();
    first!.click();
    expect(document.activeElement).toBe(last);
    expect(wrap.scrollTop).toBe(0);

    // Leave the table alone while the button shows.
    view = makeViewState();
    panel.update(view);
    wrap.scrollTop = 5;
    const added = root.querySelector<HTMLElement>(".comparison-col__remove")!;
    setTop(added);
    added.focus();
    added.click();
    expect(wrap.scrollTop).toBe(5);
    panel.dispose();
  });

  it("keeps a flat apart from an area, even if a file gave it the same ID", () => {
    const root = document.createElement("aside");
    const flat = (id: string, name: string) => ({
      ...createFlat({ lat: 51.5, lng: -0.1, label: name }, 1),
      id,
      rentGbp: 1650,
    });
    const flats = [flat("other", "Other"), flat(HEX_A, "Imported")];
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });
    const names = () =>
      [...root.querySelectorAll(".comparison-col__select")].map(
        (button) => button.textContent,
      );
    const view = makeViewState({ comparedHexIds: [HEX_A], flats });
    panel.update(view);
    expect(names()).toEqual(["Other", "Imported", "Hatfield"]);
    panel.update({ ...view, flats: flats.slice(1) });
    expect(names()).toEqual(["Imported", "Hatfield"]);
    panel.dispose();
  });

  it("draws once when closed from full screen, and not again while closed", () => {
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });
    panel.update(makeViewState());
    root.querySelector<HTMLElement>(".comparison-tray__full")!.click();
    expect(root.classList).toContain("comparison-panel--full");
    // The tray's heading reads this on every draw.
    const read = vi.fn(() => "1bed" as const);
    const closed = Object.defineProperty(
      makeViewState({ open: false }),
      "rentBedrooms",
      { get: read },
    );
    panel.update(closed);
    expect(read).toHaveBeenCalledOnce();
    expect(root.classList).not.toContain("comparison-panel--full");
    panel.showPlaces();
    expect(read).toHaveBeenCalledOnce();
    panel.dispose();
  });

  it("closes on Escape when open without propagating to other window handlers", () => {
    const root = document.createElement("aside");
    document.body.append(root);
    const onToggleOpen = vi.fn();
    const otherEscape = vi.fn();
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen,
    });
    window.addEventListener("keydown", otherEscape);

    try {
      panel.update(makeViewState({ open: true }));
      const button = root.querySelector<HTMLButtonElement>('[data-metric="times"] .figure-info')!;
      button.focus();
      expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
      expect(document.activeElement).toBe(button);
      expect(onToggleOpen).not.toHaveBeenCalled();
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
      expect(onToggleOpen).toHaveBeenCalledWith(false);
      expect(otherEscape).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", otherEscape);
      panel.dispose();
    }
  });

  it("supports handle/header swipe-to-dismiss, snap-back, horizontal abort, button exclusion, desktop no-op, and mid-drag hide cleanup", () => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const makePointer = (
      type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
      clientY: number,
      clientX = 180,
      pointerId = 1,
    ): PointerEvent =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
        pointerId,
        pointerType: "touch",
        button: 0,
      });

    const root = document.createElement("aside");
    document.body.append(root);
    const onToggleOpen = vi.fn();
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen,
    });

    try {
      panel.update(makeViewState({ open: true }));
      const tray = root.querySelector<HTMLElement>("#comparison-tray")!;
      const handle = root.querySelector<HTMLElement>(
        ".comparison-tray__handle",
      )!;
      const header = root.querySelector<HTMLElement>(
        ".comparison-tray__header",
      )!;
      const clearBtn = root.querySelector<HTMLButtonElement>(
        ".comparison-tray__clear",
      )!;

      // 1. Short slow drag snaps back without dismissing.
      handle.dispatchEvent(makePointer("pointerdown", 320));
      now += 300;
      window.dispatchEvent(makePointer("pointermove", 344));
      expect(tray.classList.contains("is-dragging")).toBe(true);
      expect(tray.style.transform).toBe("translateY(24px)");
      now += 300;
      window.dispatchEvent(makePointer("pointerup", 344));
      expect(tray.classList.contains("is-dragging")).toBe(false);
      expect(tray.style.transform).toBe("");
      expect(onToggleOpen).not.toHaveBeenCalled();

      // 2. Horizontal drag aborts cleanly.
      now += 100;
      handle.dispatchEvent(makePointer("pointerdown", 320, 180));
      window.dispatchEvent(makePointer("pointermove", 322, 210));
      window.dispatchEvent(makePointer("pointermove", 420, 210));
      expect(tray.classList.contains("is-dragging")).toBe(false);
      expect(tray.style.transform).toBe("");
      window.dispatchEvent(makePointer("pointerup", 420, 210));
      expect(onToggleOpen).not.toHaveBeenCalled();

      // 3. Interactive header buttons do not initiate drag.
      clearBtn.dispatchEvent(makePointer("pointerdown", 320));
      window.dispatchEvent(makePointer("pointermove", 420));
      expect(tray.classList.contains("is-dragging")).toBe(false);
      window.dispatchEvent(makePointer("pointerup", 420));
      expect(onToggleOpen).not.toHaveBeenCalled();

      // 4. Desktop no-op when handle is hidden.
      handle.style.display = "none";
      header.dispatchEvent(makePointer("pointerdown", 320));
      window.dispatchEvent(makePointer("pointermove", 420));
      expect(tray.classList.contains("is-dragging")).toBe(false);
      window.dispatchEvent(makePointer("pointerup", 420));
      expect(onToggleOpen).not.toHaveBeenCalled();

      // 5. Header downward swipe past threshold invokes onToggleOpen(false).
      handle.style.display = "flex";
      now += 100;
      header.dispatchEvent(makePointer("pointerdown", 320));
      now += 50;
      window.dispatchEvent(makePointer("pointermove", 390));
      expect(tray.classList.contains("is-dragging")).toBe(true);
      expect(tray.style.transform).toBe("translateY(70px)");
      window.dispatchEvent(makePointer("pointerup", 390));
      expect(tray.classList.contains("is-dragging")).toBe(false);
      expect(tray.style.transform).toBe("");
      expect(onToggleOpen).toHaveBeenCalledTimes(1);
      expect(onToggleOpen).toHaveBeenLastCalledWith(false);

      // 6. Hiding panel mid-drag (comparedHexIds becomes empty) cleans up drag state and listeners.
      onToggleOpen.mockClear();
      handle.dispatchEvent(makePointer("pointerdown", 320));
      window.dispatchEvent(makePointer("pointermove", 355));
      expect(tray.classList.contains("is-dragging")).toBe(true);
      expect(tray.style.transform).toBe("translateY(35px)");
      panel.update(makeViewState({ comparedHexIds: [], open: false }));
      expect(tray.classList.contains("is-dragging")).toBe(false);
      expect(tray.style.transform).toBe("");
      window.dispatchEvent(makePointer("pointermove", 420));
      window.dispatchEvent(makePointer("pointerup", 420));
      expect(tray.classList.contains("is-dragging")).toBe(false);
      expect(tray.style.transform).toBe("");
      expect(onToggleOpen).not.toHaveBeenCalled();

      // 7. Hiding panel mid-drag via mapPickActive cleans up drag state and listeners too.
      panel.update(makeViewState({ open: true }));
      handle.dispatchEvent(makePointer("pointerdown", 320));
      window.dispatchEvent(makePointer("pointermove", 360));
      expect(tray.classList.contains("is-dragging")).toBe(true);
      panel.update(makeViewState({ open: true, mapPickActive: true }));
      expect(tray.classList.contains("is-dragging")).toBe(false);
      expect(tray.style.transform).toBe("");
      window.dispatchEvent(makePointer("pointermove", 430));
      window.dispatchEvent(makePointer("pointerup", 430));
      expect(onToggleOpen).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      panel.dispose();
    }
  });

  it("hands on the focus when closed in Safari, which doesn't focus a press", () => {
    const root = document.createElement("aside");
    document.body.append(root);
    const panel: ComparisonPanel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: (open) => panel.update(makeViewState({ open })),
    });
    panel.update(makeViewState());
    expect(document.activeElement).toBe(document.body);
    root.querySelector<HTMLElement>(".comparison-tray__close")!.click();
    expect(document.activeElement).toBe(root.querySelector(".comparison-toggle"));
    panel.dispose();
  });

  it("restores focus via onRestoreFocus only when swipe-dismissing with focus inside the tray", () => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const makePointer = (
      type: "pointerdown" | "pointermove" | "pointerup",
      clientY: number,
    ): PointerEvent =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: 180,
        clientY,
        pointerId: 1,
        pointerType: "touch",
        button: 0,
      });

    const root = document.createElement("aside");
    const mobileChip = document.createElement("button");
    const outsideBtn = document.createElement("button");
    document.body.append(root, mobileChip, outsideBtn);

    const onRestoreFocus = vi.fn(() => {
      mobileChip.focus();
      return true;
    });
    const onToggleOpen = vi.fn((open: boolean) => {
      panel.update(makeViewState({ open }));
    });
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen,
      onRestoreFocus,
    });

    try {
      panel.update(makeViewState({ open: true }));
      const handle = root.querySelector<HTMLElement>(
        ".comparison-tray__handle",
      )!;
      const header = root.querySelector<HTMLElement>(
        ".comparison-tray__header",
      )!;
      const clearBtn = root.querySelector<HTMLButtonElement>(
        ".comparison-tray__clear",
      )!;
      handle.style.display = "flex";

      // Focus inside tray -> swipe dismiss restores focus to visible mobile chip.
      clearBtn.focus();
      expect(document.activeElement).toBe(clearBtn);
      header.dispatchEvent(makePointer("pointerdown", 320));
      now += 40;
      window.dispatchEvent(makePointer("pointermove", 390));
      window.dispatchEvent(makePointer("pointerup", 390));
      expect(onToggleOpen).toHaveBeenLastCalledWith(false);
      expect(onRestoreFocus).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(mobileChip);

      // Focus outside tray -> swipe dismiss does not steal focus.
      onRestoreFocus.mockClear();
      panel.update(makeViewState({ open: true }));
      outsideBtn.focus();
      now += 100;
      header.dispatchEvent(makePointer("pointerdown", 320));
      now += 40;
      window.dispatchEvent(makePointer("pointermove", 390));
      window.dispatchEvent(makePointer("pointerup", 390));
      expect(onToggleOpen).toHaveBeenLastCalledWith(false);
      expect(onRestoreFocus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(outsideBtn);
    } finally {
      root.remove();
      mobileChip.remove();
      outsideBtn.remove();
      vi.restoreAllMocks();
      panel.dispose();
    }
  });

  it("renders est. total, council tax, neighbourhood metrics, quick trips, and listing links when present", () => {
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });

    panel.update(
      makeViewState({
        maxRentGbp: 2600,
        comparedExplanations: {
          [HEX_A]: makeExplanation(HEX_A, {
            bestStationName: "Clapham Junction",
            medianRent1BedGbp: 2050,
            neighbourhood: {
              boroughName: "Wandsworth",
              outcode: "SW11",
              councilTaxBandDGbp: 1015,
              parkWalkMins: 4,
              supermarketWalkMins: 2,
              gymWalkMins: 6,
              gigabitPct: 92,
              no2Ugm3: 22.4,
            },
            weekdayQuickTrips: true,
            quickTrips: {
              presets: presetTimes({
                Soho: 24,
                Shoreditch: 31,
                Heathrow: 52,
                Gatwick: 74,
              }),
            },
          }),
          [HEX_B]: makeExplanation(HEX_B, {
            bestStationName: "Highbury & Islington",
            medianRent1BedGbp: 2000,
            neighbourhood: {
              boroughName: "Islington",
              outcode: "N1",
              councilTaxBandDGbp: 2010,
              parkWalkMins: 0,
              supermarketWalkMins: 3,
              gymWalkMins: 4,
              gigabitPct: 91,
              medianDownloadMbps: 145,
              no2Ugm3: 24.5,
            },
            quickTrips: {
              presets: presetTimes({ Soho: 18 }),
            },
          }),
        },
      }),
    );

    const tray = root.querySelector<HTMLElement>("#comparison-tray")!;

    // Est. total highlights Wandsworth (2050 + 85 = 2135) over Islington (2000 + 168 = 2168).
    const totalCells = [
      ...tray.querySelectorAll('tr[data-metric="est-total"] td'),
    ];
    expect(totalCells[0]?.textContent).toContain("\u00a32,135/mo");
    expect(totalCells[0]?.classList.contains("is-best")).toBe(true);
    expect(totalCells[1]?.textContent).toContain("\u00a32,168/mo");
    expect(totalCells[1]?.classList.contains("is-best")).toBe(false);

    // Council tax highlights lowest monthly Band D tax.
    const taxCells = [
      ...tray.querySelectorAll('tr[data-metric="council-tax"] td'),
    ];
    expect(taxCells[0]?.textContent).toBe("\u00a385/mo");
    expect(taxCells[0]?.classList.contains("is-best")).toBe(true);
    expect(taxCells[1]?.textContent).toBe("\u00a3168/mo");
    expect(taxCells[1]?.classList.contains("is-best")).toBe(false);

    const amenityCells = [
      ...tray.querySelectorAll('tr[data-metric="amenities"] td'),
    ];
    expect(amenityCells[0]?.textContent).toBe("4m / 2m / 6m");
    expect(amenityCells[1]?.textContent).toBe("<1m / 3m / 4m");

    const cells = (metric: string) =>
      [...tray.querySelectorAll(`tr[data-metric="${metric}"] td`)].map(
        (cell) => cell.textContent,
      );
    expect(cells("broadband")).toEqual(["92%", "91%145 Mbps median"]);
    expect(cells("air")).toEqual([
      "22.4 \u00b5g/m\u00b3 (Above WHO guideline)",
      "24.5 \u00b5g/m\u00b3 (Above WHO guideline)",
    ]);

    const quickRow = tray.querySelector('tr[data-metric="quick-trips"]')!;
    expect(quickRow.querySelector("th")?.textContent).toBe(
      "Soho / Shoreditch / Heathrow / Gatwick (Bad day)",
    );
    const quickCells = [...quickRow.querySelectorAll("td")];
    expect(quickCells[0]?.textContent).toBe("24m / 31m / 52m / 74m");
    expect(quickCells[1]?.textContent).toBe("18m / \u2014 / \u2014 / \u2014");

    const listingCells = [
      ...tray.querySelectorAll('tr[data-metric="listings"] td'),
    ];
    const firstLinks = [
      ...listingCells[0]!.querySelectorAll<HTMLAnchorElement>(
        ".comparison-listing-link",
      ),
    ];
    expect(firstLinks.map((a) => a.textContent)).toEqual([
      "Rightmove",
      "Zoopla",
      "OpenRent",
    ]);
    for (const a of firstLinks) {
      expect(a.target).toBe("_blank");
      expect(a.rel).toBe("noopener noreferrer");
    }
    expect(firstLinks[1]?.href).toContain("beds_min=1");
    expect(firstLinks[1]?.href).toContain("price_max=2600");

    panel.dispose();
  });

  it("looks for homes at what a total limit leaves for rent", () => {
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });
    const area = makeExplanation(HEX_A, {
      medianRent1BedGbp: 2050,
      neighbourhood: { outcode: "E10", councilTaxBandDGbp: 1015 },
      legs: [
        {
          routeName: "Central line to Ealing Broadway",
          mode: "tube",
          fromStop: "Leyton",
          toStop: "Bank",
          viaStops: [],
          durationMins: 14,
          cancelRatePct: 1,
          p90DelayMins: 4,
        },
      ],
    });
    const view = makeViewState({
      comparedHexIds: [HEX_A],
      comparedExplanations: { [HEX_A]: area },
      maxTotalGbp: 1800,
    });
    panel.update(view);
    const read = (metric: string) =>
      root.querySelector(`tr[data-metric="${metric}"] td`)!.textContent!;
    const [tax, travel] = ["council-tax", "travel"].map((metric) =>
      Number(read(metric).match(/\u00a3([\d,.]+)/)![1]!.replace(",", "")),
    );
    const left = Math.floor((1800 - tax! - travel!) / 100) * 100;
    expect(left).toBeGreaterThan(1000);
    const zoopla = root.querySelectorAll<HTMLAnchorElement>(".comparison-listing-link")[1]!;
    expect(zoopla.href).toContain(`price_max=${left}`);
    panel.dispose();
  });

  it("compares borough rent changes without ranking them", () => {
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });
    panel.update(
      makeViewState({
        comparedExplanations: {
          [HEX_A]: makeExplanation(HEX_A, {
            neighbourhood: {
              boroughRentTrend: { month: "2026-11", oneYearPct: -1.6, fiveYearPct: 35.7 },
            },
          }),
          [HEX_B]: makeExplanation(HEX_B, {
            neighbourhood: { boroughRentTrend: null },
          }),
        },
      }),
    );

    const row = root.querySelector('tr[data-metric="rent-trend"]')!;
    expect(row.previousElementSibling).toBe(root.querySelector('tr[data-metric="rent"]'));
    expect(
      root.querySelector('[data-metric="group-Monthly cost"] .figure-info')
        ?.getAttribute("aria-description"),
    ).toContain("\n\nBorough rents show how private rents have changed");
    expect(row.querySelector("th")?.textContent).toBe("Borough rents (to Nov 2026)");
    expect([...row.querySelectorAll("td")].map((td) => td.textContent)).toEqual([
      "+36% in 5 years\u22122% in a year",
      "Not available",
    ]);
    expect(row.querySelector(".is-best")).toBeNull();
    panel.dispose();
  });

  it("omits neighbourhood, quick-trip, and listing rows when no pinned area has data", () => {
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });

    panel.update(makeViewState());
    const tray = root.querySelector<HTMLElement>("#comparison-tray")!;
    expect(tray.querySelector('tr[data-metric="est-total"]')).toBeNull();
    expect(tray.querySelector('tr[data-metric="council-tax"]')).toBeNull();
    expect(tray.querySelector('tr[data-metric="amenities"]')).toBeNull();
    expect(tray.querySelector('tr[data-metric="rent-trend"]')).toBeNull();
    expect(tray.querySelector('tr[data-metric="school-health"]')).toBeNull();
    expect(tray.querySelector('tr[data-metric="broadband"]')).toBeNull();
    expect(tray.querySelector('tr[data-metric="air"]')).toBeNull();
    expect(tray.querySelector('tr[data-metric="quick-trips"]')).toBeNull();
    expect(tray.querySelector('tr[data-metric="listings"]')).toBeNull();

    panel.dispose();
  });

  it("renders School / GP / Hospital row when v2 data exists and maps tram and river_bus mode pills", () => {
    expect(
      getComparisonModePills([
        {
          routeName: "Tram",
          mode: "tram",
          fromStop: "Wimbledon Tram",
          toStop: "East Croydon",
          durationMins: 24,
          cancelRatePct: 1.5,
          p90DelayMins: 4,
        },
        {
          routeName: "RB1",
          mode: "river_bus",
          fromStop: "Greenwich Pier",
          toStop: "Canary Wharf Pier",
          durationMins: 11,
          cancelRatePct: 2.0,
          p90DelayMins: 5,
        },
      ]),
    ).toEqual([
      {
        label: "Tram",
        className: "mode-tag mode-tag--tram",
        mode: "tram",
      },
      {
        label: "River Bus",
        className: "mode-tag mode-tag--river_bus",
        mode: "river_bus",
      },
    ]);

    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });

    panel.update(
      makeViewState({
        comparedExplanations: {
          [HEX_A]: makeExplanation(HEX_A, {
            neighbourhood: {
              schoolWalks: { good_any: 6 },
              gpWalkMins: 4,
              hospitalWalkMins: 15,
            },
          }),
          [HEX_B]: makeExplanation(HEX_B, {
            neighbourhood: {
              gpWalkMins: 0,
            },
          }),
        },
      }),
    );

    const row = root.querySelector('tr[data-metric="school-health"]')!;
    expect(row.querySelector("th")?.textContent).toBe(
      "School (Good+) / GP / Hospital",
    );
    const cells = [...row.querySelectorAll("td")];
    expect(cells[0]?.textContent).toBe("6m / 4m / 15m");
    expect(row.querySelector("th button")?.getAttribute("aria-description")).toContain("Good+");
    expect(row.querySelector("td [title]")).toBeNull();
    expect(cells[1]?.textContent).toBe("\u2014 / <1m / \u2014");

    panel.dispose();
  });

  it("leaves the menus and school button alone while the figures around them change", () => {
    installPopovers();
    const root = document.createElement("aside");
    document.body.append(root);
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
      onTravelChange: vi.fn(),
      onSchoolChange: vi.fn(),
    });
    const neighbourhood = {
      parkWalkMins: 3,
      supermarketWalkMins: 2,
      schoolWalks: { good_any: 6, outstanding_any: 14 },
      councilTaxBandDGbp: 1200,
    };
    const view = makeViewState({
      comparedExplanations: { [HEX_A]: makeExplanation(HEX_A, { neighbourhood }) },
      officeDays: 1,
      homeView: {
        home: { lat: 51.5, lng: -0.1, label: "Home", housingGbp: null },
      },
    });
    panel.update(view);
    const menu = root.querySelector<HTMLSelectElement>(
      '[data-metric="travel"] .label-menu select',
    )!;
    const schoolButton = root.querySelector<HTMLElement>(".school-options-btn")!;
    // Moving a menu closes it, even when it goes straight back.
    const moves = new MutationObserver(() => {});
    for (const metric of ["travel", "school-health"]) {
      const label = root.querySelector(`[data-metric="${metric}"] th`)!;
      moves.observe(label, { childList: true });
    }
    const quickTrips = { presets: presetTimes({ Soho: 24 }) };
    for (const change of [
      { quickTripPlaces: [{ label: "Gym", lat: 51.5, lng: -0.1 }] },
      { homeView: { home: null } },
      { schoolKey: "good_any" as const },
      {
        comparedExplanations: {
          [HEX_A]: makeExplanation(HEX_A, { neighbourhood, quickTrips }),
        },
      },
    ]) {
      for (const control of [menu, schoolButton]) {
        control.focus();
        panel.update({ ...view, ...change });
        expect(document.activeElement).toBe(control);
      }
      expect(moves.takeRecords()).toEqual([]);
    }
    expect(menu.selectedOptions[0]!.textContent).toBe("1 day a week");
    expect(
      root.querySelector<HTMLElement>('[data-metric="est-total"] th')!.dataset.hint,
    ).toBe("rent + council tax + travel, 1 day a week");
    moves.disconnect();
    panel.dispose();
  });

  it("adds, drops and marks quick trip rows when only they change", () => {
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });
    const quickTrips = { presets: presetTimes({ Soho: 24 }) };
    const place = { label: "Gym", lat: 51.5, lng: -0.1 };
    const without = makeViewState({
      comparedExplanations: { [HEX_A]: makeExplanation(HEX_A) },
    });
    const timed = makeViewState({
      comparedExplanations: { [HEX_A]: makeExplanation(HEX_A, { quickTrips }) },
    });
    const rows = () =>
      [...root.querySelectorAll<HTMLElement>('[data-metric*="quick-trip"], [data-metric="saturday-home"]')].map(
        (row) => row.dataset.metric + (row.matches(".comparison-row--extra") ? "" : " (shown)"),
      );
    panel.update(without);
    expect(rows()).toEqual([]);
    panel.update({ ...timed });
    expect(rows()).toEqual(["quick-trips", "saturday-home"]);
    panel.update({ ...timed, quickTripPlaces: [place] });
    expect(rows()).toEqual(["quick-trips", "quick-trip-place", "saturday-home"]);
    expect(
      root.querySelector('[data-metric="group-Quick trips"] button')!.textContent,
    ).toContain("Gym");
    panel.update({ ...without });
    expect(rows()).toEqual([]);
    panel.dispose();
  });

  it("names each area's own places beside its walking times", () => {
    const root = document.createElement("aside");
    const place = (name: string) => ({ name, lat: 51.5, lng: -0.1 });
    let loaded = false;
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
      getPlaces: (id) =>
        loaded
          ? { shop: place(`Shop ${id}`), outstanding_any: place(`School ${id}`) }
          : undefined,
    });
    const neighbourhood = {
      parkWalkMins: 3,
      supermarketWalkMins: 2,
      schoolWalks: { good_any: 6, outstanding_any: 14 },
    };
    const view = makeViewState({
      comparedExplanations: {
        [HEX_A]: makeExplanation(HEX_A, { neighbourhood }),
        [HEX_B]: makeExplanation(HEX_B, { neighbourhood }),
      },
      schoolKey: "outstanding_any",
    });
    const names = () =>
      [...root.querySelectorAll<HTMLElement>("td .place-figure")].map(
        (el) => `${el.getAttribute("aria-label")}: ${el.dataset.name}`,
      );
    panel.update(view);
    expect(names()).toEqual([]);
    const text = root.textContent;
    loaded = true;
    panel.showPlaces();
    const expected = [
      `Shop 2m: Shop ${HEX_A}`,
      `Shop 2m: Shop ${HEX_B}`,
      `School (Outstanding) 14m: School ${HEX_A}`,
      `School (Outstanding) 14m: School ${HEX_B}`,
    ];
    expect(names()).toEqual(expected);
    expect(root.textContent).toBe(text);
    // Keep them after a redraw.
    panel.update({ ...view, officeDays: 2 });
    expect(names()).toEqual(expected);
    panel.dispose();
  });

  it("compares last trains home once they are known, without a full redraw", () => {
    const root = document.createElement("aside");
    const trains = new Map<string, LastTrain>();
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
      getLastTrain: (id) => ({ weeknight: trains.get(id) }),
    });
    const view = makeViewState({ coupleMode: true, pinALabel: "Bank" });
    const cells = () =>
      [...root.querySelectorAll<HTMLElement>('[data-metric="last-train"] td')].map(
        (cell) => cell.textContent + (cell.matches(".is-best") ? " (best)" : ""),
      );
    panel.update(view);
    expect(cells()).toEqual([]);

    trains.set(HEX_A, { leaveMins: 23 * 60 + 44 });
    panel.update({ ...view });
    expect(cells()).toEqual(["23:40", "\u2014"]);
    expect(root.querySelector('[data-metric="last-train"] th')!.textContent).toBe(
      "Last weeknight train home from Bank",
    );

    const access = root.querySelector('[data-metric="access"]');
    expect(
      root.querySelector('[data-metric="last-train"]')!.closest("tbody"),
    ).toBe(access!.closest("tbody"));
    trains.set(HEX_B, { leaveMins: 26 * 60 + 40, nightGapMins: 60 });
    panel.update({ ...view });
    expect(cells()).toEqual(["23:40", "All night (best)"]);
    // Times that look the same are a tie, as are trains that run all night.
    trains.set(HEX_A, { leaveMins: 27 * 60, nightGapMins: 30 });
    panel.update({ ...view });
    expect(cells()).toEqual(["All night", "All night"]);
    expect(root.querySelector('[data-metric="access"]')).toBe(access);
    panel.dispose();
  });

  it("names the chosen schools and shows areas with none in range", () => {
    const root = document.createElement("aside");
    installPopovers();
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
      onSchoolChange: vi.fn(),
    });
    const view = makeViewState({
      comparedExplanations: {
        [HEX_A]: makeExplanation(HEX_A, {
          neighbourhood: {
            schoolWalks: { good_any: 6, outstanding_any: 14 },
            gpWalkMins: 4,
          },
        }),
        [HEX_B]: makeExplanation(HEX_B, {
          neighbourhood: {
            schoolWalks: { good_any: 8, outstanding_any: null },
            gpWalkMins: 5,
          },
        }),
      },
    });
    const row = () => root.querySelector('tr[data-metric="school-health"]')!;
    const cells = () =>
      [...row().querySelectorAll("td")].map((cell) => cell.textContent);

    panel.update(view);
    // Keep the button with the school part, and out of the row's name.
    const label = row().querySelector("th")!;
    const button = label.querySelector<HTMLElement>(".school-options-btn")!;
    expect(button.previousElementSibling!.textContent).toBe("School (Good+)");
    expect(button.nextSibling!.textContent).toBe(" / GP / Hospital");
    expect(label.getAttribute("aria-label")).toBe(
      "School (Good+) / GP / Hospital",
    );
    expect(cells()).toEqual(["6m / 4m / \u2014", "8m / 5m / \u2014"]);

    panel.update({ ...view, schoolKey: "outstanding_any" });
    expect(row().querySelector("th")?.textContent).toBe(
      "School (Outstanding) / GP / Hospital",
    );
    expect(cells()).toEqual([
      "14m / 4m / \u2014",
      "none within 5\u00a0km / 5m / \u2014",
    ]);

    // Keep the button when only quick trips change, and its focus otherwise.
    document.body.append(root);
    panel.update({ ...view });
    expect(row().contains(button)).toBe(true);
    button.focus();
    panel.update(view);
    expect(document.activeElement).toBe(button);
    root.remove();
    panel.dispose();
  });

  it("renders the School / GP / Hospital row when only hospital times exist", () => {
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });

    panel.update(
      makeViewState({
        comparedHexIds: [HEX_A, HEX_B, HEX_C],
        comparedExplanations: {
          [HEX_A]: makeExplanation(HEX_A, {
            neighbourhood: { hospitalWalkMins: 12 },
          }),
          [HEX_B]: makeExplanation(HEX_B, { neighbourhood: {} }),
          [HEX_C]: makeExplanation(HEX_C, {
            neighbourhood: { hospitalWalkMins: null },
          }),
        },
      }),
    );

    const cells = [
      ...root.querySelectorAll('tr[data-metric="school-health"] td'),
    ].map((cell) => cell.textContent);
    expect(cells.slice(0, 3)).toEqual([
      "\u2014 / \u2014 / 12m",
      "\u2014",
      "\u2014 / \u2014 / none within 5\u00a0km",
    ]);

    panel.dispose();
  });
});

describe("ComparisonPanel crowding", () => {
  function mount(overrides: Partial<ComparisonPanelViewState> = {}) {
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });
    const leg: RouteLeg = {
      routeName: "Victoria line to Brixton",
      mode: "tube",
      fromStop: "Highbury & Islington (Victoria)",
      toStop: "King's Cross St. Pancras (Victoria)",
      viaStops: [],
      viaDepartureMins: [],
      departureMins: 540,
      durationMins: 3,
      cancelRatePct: 0,
      p90DelayMins: 0,
    };
    panel.update(
      makeViewState({
        comparedHexIds: [HEX_A, HEX_B, HEX_C],
        comparedExplanations: {
          [HEX_A]: makeExplanation(HEX_A, { legs: [leg] }),
          [HEX_B]: makeExplanation(HEX_B, { legs: [] }),
        },
        ...overrides,
      }),
    );
    const row = root.querySelector<HTMLTableRowElement>('[data-metric="crowding"]');
    return { root, panel, cells: [...(row?.cells ?? [])] };
  }

  it("shows how busy each journey is", async () => {
    const { panel, cells } = mount();
    await vi.waitFor(() =>
      expect(cells[1]?.textContent).toMatch(
        /^[A-Z][a-z ]+Highbury & Islington to King's Cross St\. Pancras, about \d+0 people, 252 seats$/,
      ),
    );
    expect(cells.map((cell) => cell.textContent)).toEqual([
      "How busy",
      cells[1]!.textContent,
      "No trains",
      "Unavailable",
    ]);
    panel.dispose();
  });

  it("leaves the row and its note out of the demo", () => {
    const { root, panel, cells } = mount({ engineSource: "demo" });
    expect(cells).toEqual([]);
    expect(root.innerHTML).not.toContain("How busy");
    panel.dispose();
  });
});

describe("ComparisonPanel explanations", () => {
  const crime = {
    residentialRatePer1k: 54.2,
    totalRatePer1k: 64.8,
    violenceRatePer1k: 21.4,
    asbOrderRatePer1k: 18.1,
    burglaryRobberyRatePer1k: 7.5,
    vehicleRatePer1k: 7.2,
    percentileRank: 42,
    highFootfall: true,
    monthsCovered: 12,
    latestYearMonth: 2026 * 12 + 9,
  };

  function mount(medianDownloadMbps?: number) {
    const root = document.createElement("aside");
    document.body.append(root);
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });
    const view = makeViewState({
      comparedHexIds: [HEX_A],
      comparedExplanations: {
        [HEX_A]: makeExplanation(HEX_A, {
          crime,
          neighbourhood: {
            councilTaxBandDGbp: 1015,
            parkWalkMins: 4,
            schoolWalks: { good_any: 6 },
            gigabitPct: 92,
            no2Ugm3: 22.4,
            medianDownloadMbps,
          },
        }),
      },
    });
    panel.update(view);
    const button = (metric: string) =>
      root.querySelector<HTMLButtonElement>(`tr[data-metric="${metric}"] .figure-info`);
    return { root, panel, view, button };
  }

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it.each([
    ["times", notes.times],
    ["crowding", crowdingNote],
    ["group-Monthly cost", costNote(false, false)],
    [
      "group-Neighbourhood",
      `${notes.amenities}\n\n${notes.broadband}\n\n${notes.no2}`,
    ],
    ["crime", notes.crime],
    ["school-health", notes.services],
  ])("explains %s", (metric, note) => {
    const { root, panel, button } = mount();
    expect(button(metric)?.getAttribute("aria-description")).toBe(note);
    const header = button(metric)!.closest("th")!;
    const name = header.querySelector(".inspector-section__title") ?? header;
    expect(header.getAttribute("aria-label")).toBe(name.textContent);
    expect(root.querySelectorAll(".figure-info")).toHaveLength(6);
    panel.dispose();
  });

  it("groups the rows under the heading that explains them", () => {
    const { root, panel } = mount();
    const metrics = [...root.querySelectorAll("tbody")].map((group) =>
      [...group.rows].map((row) => row.dataset.metric),
    );
    expect(metrics.slice(0, 2)).toEqual([
      ["scheduled", "p50", "p90"],
      ["group-Journey", "backups", "crowding", "access"],
    ]);
    // Put the total first, as it settles most choices.
    expect(metrics[2]!.slice(0, 3)).toEqual([
      "group-Monthly cost",
      "est-total",
      "rent",
    ]);
    expect(metrics[2]).toEqual(expect.arrayContaining(["travel", "price"]));
    expect(metrics[3]![0]).toBe("group-Neighbourhood");
    expect(metrics[3]).toEqual(
      expect.arrayContaining(["crime", "amenities", "school-health"]),
    );
    panel.dispose();
  });

  it("hides all but the main rows until a group is opened, and remembers", async () => {
    localStorage.setItem("lcm.openSections.v1", '["journey"]');
    const { root, panel, view } = mount();
    const group = (title: string) =>
      root.querySelector<HTMLButtonElement>(
        `[data-metric="group-${title}"] .comparison-group__toggle`,
      )!;
    // Styles hide the marked rows of a closed group, on screens only.
    const shown = () =>
      [...root.querySelectorAll("tbody tr")]
        .filter((row) => !row.matches(".is-closed > .comparison-row--extra"))
        .map((row) => (row as HTMLElement).dataset.metric);
    const closed = [
      ...["scheduled", "p50", "p90", "group-Journey"],
      ...["group-Monthly cost", "est-total", "rent"],
      ...["group-Neighbourhood", "crime", "group-Quick trips"],
    ];
    expect(shown()).toEqual(closed);
    expect(group("Neighbourhood").textContent).toBe(
      "NeighbourhoodPark / Shop / Gym \u00b7 School / GP / Hospital \u00b7 Gigabit \u00b7 Air",
    );
    expect(group("Neighbourhood").getAttribute("aria-label")).toBe("Neighbourhood");
    expect(group("Journey").getAttribute("aria-expanded")).toBe("false");

    const opened = [
      ...closed.slice(0, 4),
      ...["backups", "crowding", "access"],
      ...closed.slice(4),
    ];
    const check = (rows: readonly string[], expanded: string) => {
      expect(shown()).toEqual(rows);
      expect(group("Journey").getAttribute("aria-expanded")).toBe(expanded);
    };
    // React draws a press once its event ends. Nothing else may redraw here.
    const press = async () => {
      group("Journey").click();
      await Promise.resolve();
    };
    group("Journey").focus();
    await press();
    check(opened, "true");
    panel.update({ ...view });
    check(opened, "true");
    expect(document.activeElement).toBe(group("Journey"));
    // Keep the sections that area details left open.
    expect(localStorage.getItem("lcm.openSections.v1")).toBe(
      '["journey","compare-group-Journey"]',
    );
    // Keep the choices through a redraw if they cannot be stored.
    localStorage.setItem("lcm.openSections.v1", '["compare-group-Journey"]');
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    await press();
    check(closed, "false");
    panel.update({ ...view });
    check(closed, "false");
    await press();
    check(opened, "true");
    panel.update({ ...view });
    check(opened, "true");
    full.mockRestore();
    await press();
    check(closed, "false");
    panel.update({ ...view });
    check(closed, "false");
    expect(localStorage.getItem("lcm.openSections.v1")).toBe("[]");
    // Once saving works again, follow what other tabs choose.
    localStorage.setItem("lcm.openSections.v1", '["compare-group-Journey"]');
    panel.update({ ...view });
    expect(shown()).toContain("crowding");
    localStorage.clear();
    panel.dispose();
  });

  it("opens every group in full screen, and keeps one closed until the comparison closes", async () => {
    const { root, panel, view } = mount();
    const group = (title: string) =>
      root.querySelector<HTMLButtonElement>(
        `[data-metric="group-${title}"] .comparison-group__toggle`,
      )!;
    const areOpen = () =>
      ["Journey", "Monthly cost", "Neighbourhood"].map(
        (title) => group(title).getAttribute("aria-expanded") === "true",
      );
    const press = async (button: HTMLElement) => {
      button.click();
      await Promise.resolve();
    };
    const fullScreen = () =>
      root.querySelector<HTMLElement>(".comparison-tray__full")!;
    expect(areOpen()).toEqual([false, false, false]);
    await press(fullScreen());
    expect(areOpen()).toEqual([true, true, true]);
    await press(group("Journey"));
    expect(areOpen()).toEqual([false, true, true]);

    // The small version has its own choices, which this leaves alone.
    await press(fullScreen());
    expect(areOpen()).toEqual([false, false, false]);
    expect(localStorage.getItem("lcm.openSections.v1")).toBeNull();
    await press(fullScreen());
    panel.update({ ...view });
    expect(areOpen()).toEqual([false, true, true]);

    panel.update({ ...view, open: false });
    panel.update(view);
    await press(fullScreen());
    expect(areOpen()).toEqual([true, true, true]);
    panel.dispose();
  });

  it("leaves a plain heading over a group whose rows all show", () => {
    const { root, panel, view } = mount();
    const heading = () =>
      root.querySelector<HTMLButtonElement>(
        '[data-metric="group-Neighbourhood"] .comparison-group__toggle',
      )!;
    expect(heading().disabled).toBe(false);
    const comparedExplanations = { [HEX_A]: makeExplanation(HEX_A, { crime }) };
    panel.update({ ...view, comparedExplanations });
    expect(heading().disabled).toBe(true);
    expect(root.querySelector('[data-metric="crime"]')).not.toBeNull();
    panel.dispose();
  });

  it("explains the median speed only when one is shown", () => {
    const { panel, button } = mount(145);
    expect(
      button("group-Neighbourhood")?.getAttribute("aria-description"),
    ).toContain(notes.broadband + notes.median);
    panel.dispose();
  });

  it("keeps an open explanation open and focused through a refresh", async () => {
    const { panel, view, button } = mount();
    const before = button("crime")!;
    before.click();
    panel.update({ ...view });
    await new Promise((resolve) => setTimeout(resolve));
    expect(button("crime")).toBe(before);
    expect(document.activeElement).toBe(button("crime"));
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(notes.crime);
    button("crime")!.click();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    panel.dispose();
  });

  it("gives an open explanation its new words when a redraw changes them", () => {
    const { panel, view, button } = mount();
    button("group-Monthly cost")!.click();
    const tooltip = () => document.querySelector('[role="tooltip"]')?.textContent;
    expect(tooltip()).toBe(costNote(false, false));
    const [area] = Object.values(view.comparedExplanations);
    panel.update({
      ...view,
      comparedExplanations: {
        [HEX_A]: { ...area!, neighbourhood: { ...area!.neighbourhood, boroughRentTrend: null } },
      },
    });
    expect(tooltip()).toBe(costNote(true, false));
    expect(document.activeElement).toBe(button("group-Monthly cost"));
    // A closed one stays closed when its words change back.
    button("group-Monthly cost")!.click();
    panel.update({ ...view });
    expect(tooltip()).toBeUndefined();
    panel.dispose();
  });

  it("keeps every element, scroll position and drag through a redraw", () => {
    const { root, panel, view } = mount();
    const press = (type: string, clientY: number) =>
      new PointerEvent(type, {
        bubbles: true,
        clientX: 180,
        clientY,
        pointerId: 1,
        pointerType: "touch",
      });
    const tray = root.querySelector<HTMLElement>("#comparison-tray")!;
    const wrap = root.querySelector(".comparison-table-wrap")!;
    wrap.scrollTop = 120;
    root.querySelector(".comparison-tray__header")!
      .dispatchEvent(press("pointerdown", 320));
    window.dispatchEvent(press("pointermove", 344));
    // Safari drops a drag or a scroll when the element under the finger goes.
    const before = [...root.querySelectorAll("*")];
    const [area] = Object.values(view.comparedExplanations);
    panel.update({
      ...view,
      activeMode: "p50",
      comparedExplanations: { [HEX_A]: { ...area!, p50Mins: 51 } },
    });
    expect(root.querySelector('[data-metric="p50"]')!.textContent).toContain("51 min");
    expect(before.filter((element) => !element.isConnected)).toEqual([]);
    expect(wrap.scrollTop).toBe(120);
    expect(tray.classList.contains("is-dragging")).toBe(true);
    window.dispatchEvent(press("pointermove", 350));
    expect(tray.style.transform).toBe("translateY(30px)");
    panel.dispose();
  });

  it("returns to an explanation whose row drops out while details reload", async () => {
    const { root, panel, view, button } = mount();
    const cells = [{ ...makeExplanation(HEX_A), legs: undefined }] as unknown as HexCommuteCell[];
    const reloading = { ...view, cells, comparedExplanations: {} };
    const wrap = root.querySelector(".comparison-table-wrap")!;
    wrap.scrollTop = 120;
    button("crime")!.click();
    panel.update(reloading);
    expect(button("crime")).toBeNull();
    wrap.scrollTop = 0;
    panel.update({ ...view });
    expect(wrap.scrollTop).toBe(120);
    expect(document.activeElement).toBe(button("crime"));
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(notes.crime);

    // Leave focus alone when it moves elsewhere before the row returns.
    const outside = document.createElement("input");
    document.body.append(outside);
    panel.update(reloading);
    outside.focus();
    panel.update({ ...view });
    expect(document.activeElement).toBe(outside);

    // Forget the row when the reloaded details no longer include it.
    button("crime")!.click();
    panel.update({ ...view, comparedExplanations: { [HEX_A]: makeExplanation(HEX_A) } });
    panel.update({ ...view });
    expect(document.activeElement).toBe(document.body);
    await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')).toBeNull());
    panel.dispose();
  });

  it.each(["outside press", "closed tray", "hidden panel"])(
    "forgets an explanation dismissed by %s while details reload",
    async (how) => {
      const { panel, view, button } = mount();
      const cells = [{ ...makeExplanation(HEX_A), legs: undefined }] as unknown as HexCommuteCell[];
      button("crime")!.click();
      panel.update({ ...view, cells, comparedExplanations: {} });
      if (how === "outside press") document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      else if (how === "closed tray") panel.update({ ...view, open: false });
      else panel.update({ ...view, mapPickActive: true });
      panel.update({ ...view });
      expect(button("crime")).not.toBeNull();
      expect(document.activeElement).toBe(document.body);
      await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')).toBeNull());
      panel.dispose();
    },
  );

  it("keeps a dismissed explanation closed but focused through a refresh", () => {
    const { panel, view, button } = mount();
    button("crime")!.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    panel.update({ ...view });
    expect(document.activeElement).toBe(button("crime"));
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    panel.dispose();
  });

  it("does not take focus from anything else on a refresh", () => {
    const { root, panel, view } = mount();
    const outside = document.createElement("input");
    document.body.append(outside);
    for (const target of [outside, root.querySelector<HTMLElement>(".comparison-tray__close")]) {
      target?.focus();
      const focused = document.activeElement;
      panel.update({ ...view });
      expect(document.activeElement).toBe(focused);
    }
    // A column's own button is redrawn, so the focus goes to its replacement.
    const select = () => root.querySelector(".comparison-col__select");
    (select() as HTMLElement).focus();
    panel.update({ ...view });
    expect(document.activeElement).toBe(select());
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    panel.dispose();
  });
});
