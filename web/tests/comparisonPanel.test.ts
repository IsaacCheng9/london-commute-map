// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComparisonPanel,
  findBestMin,
  getComparisonModePills,
  type ComparisonPanelViewState,
} from "../src/ui/comparisonPanel";
import {
  DEFAULT_COMMUTE_TIMES,
  type HexCommuteCell,
  type HexExplanation,
} from "../src/worker/types";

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
    satLateMins: 58,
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
        satLateMins: 58,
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
        satLateMins: 31,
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
        key: "tube:metropolitan",
        label: "Metropolitan",
        className: "mode-tag mode-tag--tube mode-tag--tube-metropolitan",
      },
      {
        key: "tube:hammersmith-city",
        label: "H&C",
        className: "mode-tag mode-tag--tube mode-tag--tube-hammersmith-city",
      },
      {
        key: "bus",
        label: "Bus",
        className: "mode-tag mode-tag--bus",
      },
    ]);
  });
});

describe("ComparisonPanel", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("hides completely when no hexes are pinned or during map-pick mode", () => {
    const root = document.createElement("aside");
    const panel = new ComparisonPanel(root, {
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
    const panel = new ComparisonPanel(root, {
      onSelectHex,
      onRemoveHex,
      onClearAll,
      onToggleOpen,
    });

    panel.update(makeViewState());

    expect(root.hidden).toBe(false);
    expect(root.querySelector(".comparison-toggle__label")?.textContent).toBe(
      "Compare (2/3)",
    );
    const tray = root.querySelector<HTMLElement>("#comparison-tray")!;
    expect(tray.hidden).toBe(false);

    // P90 row is marked active and Stratford (26 min) is highlighted best.
    const p90Row = tray.querySelector('tr[data-metric="p90"]')!;
    expect(p90Row.classList.contains("is-active-horizon")).toBe(true);
    expect(p90Row.classList.contains("comparison-row--p90")).toBe(true);
    const p90Cells = [...p90Row.querySelectorAll("td")];
    expect(p90Cells[0]?.textContent).toBe("44 min");
    expect(p90Cells[0]?.classList.contains("is-best")).toBe(false);
    expect(p90Cells[1]?.textContent).toBe("26 min");
    expect(p90Cells[1]?.classList.contains("is-best")).toBe(true);

    // 1-Bed Rent highlights Hatfield (cheaper: GBP 1,450/mo vs GBP 1,900/mo).
    const rentRow = tray.querySelector('tr[data-metric="rent"]')!;
    expect(rentRow.querySelector("th")?.textContent).toBe("1-Bed Rent");
    const rentCells = [...rentRow.querySelectorAll("td")];
    expect(rentCells[0]?.textContent).toBe("\u00a31,450/mo");
    expect(rentCells[0]?.classList.contains("is-best")).toBe(true);
    expect(rentCells[1]?.textContent).toBe("\u00a31,900/mo");
    expect(rentCells[1]?.classList.contains("is-best")).toBe(false);

    // Sold price formats millions and shows compact sales count.
    const priceCells = [
      ...tray.querySelectorAll('tr[data-metric="price"] td'),
    ];
    expect(priceCells[0]?.textContent).toContain("\u00a3420k");
    expect(priceCells[0]?.textContent).toContain("14 sales");
    expect(priceCells[1]?.textContent).toContain("\u00a31.05M");
    expect(priceCells[1]?.textContent).toContain("1 sale");

    // Crime row is omitted when no pinned area has crime.
    expect(tray.querySelector('tr[data-metric="crime"]')).toBeNull();

    // Access & Modes reuses TfL Tube line classes.
    const accessCells = [
      ...tray.querySelectorAll('tr[data-metric="access"] td'),
    ];
    expect(accessCells[0]?.textContent).toContain("7m walk");
    expect(accessCells[0]?.querySelector(".mode-tag--national_rail")).not.toBeNull();
    expect(accessCells[1]?.textContent).toContain("5m cycle");
    expect(
      accessCells[1]?.querySelector(".mode-tag--tube-victoria"),
    ).not.toBeNull();
    expect(
      accessCells[1]?.querySelector(".mode-tag--elizabeth"),
    ).not.toBeNull();

    // Clicking area header, remove button, clear all, and close fires callbacks.
    const selectBtns = [
      ...tray.querySelectorAll<HTMLButtonElement>(".comparison-col__select"),
    ];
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

  it("renders Crime row with lowest-rate highlight and Commercial badge, plus couple Pin A / Pin B sub-line", () => {
    const root = document.createElement("aside");
    const panel = new ComparisonPanel(root, {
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
        satLateMins: 58,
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
        satLateMins: 31,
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
        satLateMins: null,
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
            satLateMins: null,
            crime: undefined,
          }),
        },
      }),
    );

    expect(root.querySelector(".comparison-toggle__label")?.textContent).toBe(
      "Compare (3/3)",
    );

    const p90Cells = [...root.querySelectorAll('tr[data-metric="p90"] td')];
    expect(p90Cells[0]?.textContent).toContain("Pin A 44m / Pin B 38m");
    expect(p90Cells[1]?.textContent).toContain("Pin A 22m / Pin B 26m");
    expect(p90Cells[2]?.textContent).toContain("Pin A 34m / Pin B \u2014");

    const crimeRow = root.querySelector('tr[data-metric="crime"]')!;
    const crimeCells = [...crimeRow.querySelectorAll("td")];
    expect(crimeCells[0]?.textContent).toContain("37.2 / 1k");
    expect(crimeCells[0]?.textContent).toContain("21st pct");
    expect(crimeCells[0]?.classList.contains("is-best")).toBe(true);
    expect(crimeCells[0]?.querySelector(".comparison-footfall-tag")).toBeNull();

    expect(crimeCells[1]?.textContent).toContain("126.4 / 1k");
    expect(crimeCells[1]?.textContent).toContain("93rd pct");
    expect(crimeCells[1]?.classList.contains("is-best")).toBe(false);
    expect(
      crimeCells[1]?.querySelector(".comparison-footfall-tag")?.textContent,
    ).toBe("Commercial");

    expect(crimeCells[2]?.textContent).toBe("No data");
    panel.dispose();
  });

  it("closes on Escape when open without propagating to other window handlers", () => {
    const root = document.createElement("aside");
    document.body.append(root);
    const onToggleOpen = vi.fn();
    const otherEscape = vi.fn();
    const panel = new ComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen,
    });
    window.addEventListener("keydown", otherEscape);

    try {
      panel.update(makeViewState({ open: true }));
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
});
