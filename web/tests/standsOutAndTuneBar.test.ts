// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_RENT_UNCAPPED_GBP } from "../src/map/hexLayer";
import {
  createComparisonPanel,
  type ComparisonPanelHandlers,
  type ComparisonPanelViewState,
} from "../src/ui/comparison/panel";
import { WeightChoices } from "../src/ui/topAreas/controls";
import type { ShortlistPanelViewState } from "../src/ui/topAreas/panel";
import {
  DEFAULT_SHORTLIST_WEIGHTS,
  type ShortlistWeights,
} from "../src/ui/topAreas/weights";
import {
  DEFAULT_COMMUTE_TIMES,
  type CrimeSummary,
  type HexExplanation,
  type RouteLeg,
} from "../src/worker/types";
import { moveSlider } from "./moveSlider";
import { readStylesCss } from "./readStylesCss";
import { renderElement } from "./renderElement";
import { makeViewState } from "./topAreasPanel";

const IDS = [
  "89194ad998fffff",
  "89194e69a0fffff",
  "89194ad2ecfffff",
] as const;

const TUBE_LEG: RouteLeg = {
  routeName: "Victoria line to Walthamstow Central",
  mode: "tube",
  fromStop: "Brixton (Victoria)",
  toStop: "Oxford Circus (Victoria)",
  viaStops: [],
  viaDepartureMins: [],
  departureMins: 520,
  durationMins: 20,
  cancelRatePct: 1,
  p90DelayMins: 4,
};

function makeExplanation(
  h3Index: string,
  mins: number,
  rent: number,
): HexExplanation {
  return {
    h3Index,
    bestStationName: "Brixton",
    walkMins: 5,
    accessMode: "walk",
    scheduledMins: mins - 5,
    p50Mins: mins - 2,
    p90Mins: mins,
    medianRentGbp: rent,
    medianRent1BedGbp: rent,
    medianRent2BedGbp: rent + 400,
    medianRent3BedGbp: rent + 900,
    medianPriceKGbp: 450,
    legs: [TUBE_LEG],
    degradationDriver: "",
    reliabilityNotice: "",
    ridesRequest: { numStops: 1, rides: [] },
    crime: {
      residentialRatePer1k: 65,
      highFootfall: false,
      percentileRank: 50,
    } as CrimeSummary,
    neighbourhood: {
      councilTaxBandDGbp: 1800,
      greenSpacePct: 20,
      noiseDb: 50,
      floodPct: 2,
    },
  } as HexExplanation;
}

function makeShortlistView(
  overrides: Partial<ShortlistPanelViewState> = {},
): ShortlistPanelViewState {
  return makeViewState({
    hasCrime: true,
    sortBy: "best",
    weights: DEFAULT_SHORTLIST_WEIGHTS,
    ...overrides,
  });
}

function hasRuleDeclaration(
  css: string,
  targetSelector: string,
  declaration: RegExp,
): boolean {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1]!
      .split(",")
      .map((part) => part.trim().replace(/\s+/g, " "));
    if (selectors.includes(targetSelector) && declaration.test(match[2]!)) {
      return true;
    }
  }
  return false;
}

let dispose = () => {};

afterEach(() => {
  dispose();
  dispose = () => {};
  document.body.innerHTML = "";
});

describe("Compare What stands out semantic win/warn pills", () => {
  it("renders win and warn pills with aria-hidden markers, sr-only labels, and No clear lead", () => {
    const root = document.createElement("aside");
    document.body.append(root);
    const noop = () => {};
    const handlers: ComparisonPanelHandlers = {
      onSelectHex: noop,
      onRemoveHex: noop,
      onClearAll: noop,
      onToggleOpen: noop,
      getBackups: () => null,
      getLastTrain: () => ({ weeknight: { leaveMins: 1440 } }),
    };
    const panel = createComparisonPanel(root, handlers);
    dispose = () => panel.dispose();

    const explanations = [
      makeExplanation(IDS[0], 45, 1300),
      makeExplanation(IDS[1], 35, 1500),
      makeExplanation(IDS[2], 25, 1700),
    ];
    panel.update({
      comparedHexIds: [...IDS],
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
      pinALabel: "Bank",
      pinBLabel: "Soho",
      selectedHexId: null,
      inspectorOpen: false,
      loading: false,
      engineSource: "wasm",
    } as ComparisonPanelViewState);

    root.querySelector<HTMLElement>(".comparison-tray__full")!.click();

    const cells = [
      ...root.querySelectorAll<HTMLElement>('[data-metric="stands-out"] td'),
    ];
    expect(cells).toHaveLength(3);

    // Column 1: one good pill (Cheapest), one bad pill (Slowest).
    const col1Pills = [
      ...cells[0]!.querySelectorAll<HTMLLIElement>("li.stands-out__pill"),
    ];
    expect(col1Pills).toHaveLength(2);

    const winPill = col1Pills[0]!;
    expect(winPill.classList.contains("is-good")).toBe(true);
    expect(winPill.classList.contains("is-bad")).toBe(false);
    const winSign = winPill.querySelector<HTMLElement>(".stands-out__sign");
    expect(winSign?.getAttribute("aria-hidden")).toBe("true");
    expect(winSign?.textContent).toBe("+");
    expect(winPill.querySelector(".sr-only")?.textContent).toBe("Good: ");
    expect(winPill.querySelector(".stands-out__gap")?.textContent).toBe(
      ", by \u00a3200",
    );

    const badPill = col1Pills[1]!;
    expect(badPill.classList.contains("is-bad")).toBe(true);
    expect(badPill.classList.contains("is-good")).toBe(false);
    const badSign = badPill.querySelector<HTMLElement>(".stands-out__sign");
    expect(badSign?.getAttribute("aria-hidden")).toBe("true");
    expect(badSign?.textContent).toBe("\u2212");
    expect(badPill.querySelector(".sr-only")?.textContent).toBe("Bad: ");
    expect(badPill.querySelector(".stands-out__gap")?.textContent).toBe(
      ", by 10 min",
    );

    // Column 2: middle area shows No clear lead with no list pills.
    expect(cells[1]!.querySelectorAll("li")).toHaveLength(0);
    expect(cells[1]!.querySelector("ul")).toBeNull();
    expect(cells[1]!.textContent).toBe("No clear lead");

    // Column 3: Quickest (good) and Costs most (bad).
    const col3Pills = [
      ...cells[2]!.querySelectorAll<HTMLLIElement>("li.stands-out__pill"),
    ];
    expect(col3Pills.map((li) => li.classList.contains("is-good"))).toEqual([
      true,
      false,
    ]);
    expect(
      col3Pills.map(
        (li) => li.querySelector(".stands-out__sign")?.textContent,
      ),
    ).toEqual(["+", "\u2212"]);
  });

  it("defines accessible win/warn pill styles and suppresses legacy ::before markers", async () => {
    const css = await readStylesCss("src/ui/comparison/standsOut.css");
    expect(css).toContain(".stands-out li.stands-out__pill.is-good");
    expect(css).toContain("rgba(11, 110, 110, 0.10)");
    expect(css).toContain("#0b5d5d");
    expect(css).toContain("rgba(11, 110, 110, 0.20)");
    expect(css).toContain(".stands-out li.stands-out__pill.is-bad");
    expect(css).toContain("rgba(196, 69, 54, 0.10)");
    expect(css).toContain("#a73326");
    expect(css).toContain("rgba(196, 69, 54, 0.20)");
    expect(css).toContain("gap: 4px");
    expect(
      hasRuleDeclaration(
        css,
        ".stands-out li.stands-out__pill::before",
        /(?:^|;)\s*content\s*:\s*none(?:\s*;|\s*$)/,
      ),
    ).toBe(true);
    expect(
      hasRuleDeclaration(
        css,
        ".stands-out li.stands-out__pill.is-bad::before",
        /(?:^|;)\s*content\s*:\s*none(?:\s*;|\s*$)/,
      ),
    ).toBe(true);
  });
});

describe("Top Areas Tune live stacked share bar and colour-keyed sliders", () => {
  function readSegments(root: HTMLElement) {
    return [
      ...root.querySelectorAll<HTMLElement>(".shortlist-weights__share-segment"),
    ].map((el) => ({
      key: el.dataset.weightSegment,
      flexGrow: Number(el.style.flexGrow),
    }));
  }

  it("renders proportional segments with and without crime data", () => {
    const { root, draw, unmount } = renderElement(
      createElement(WeightChoices, {
        view: makeShortlistView({
          hasCrime: true,
          weights: DEFAULT_SHORTLIST_WEIGHTS,
        }),
        onChange: () => {},
      }),
    );
    dispose = unmount;

    const bar = root.querySelector<HTMLElement>(".shortlist-weights__share-bar");
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute("aria-hidden")).toBe("true");
    // Placed right at the top of .shortlist-weights__sliders.
    expect(bar?.parentElement?.className).toBe("shortlist-weights__sliders");
    expect(bar?.parentElement?.firstElementChild).toBe(bar);

    const withCrime = readSegments(root);
    expect(withCrime.map((s) => s.key)).toEqual(["commute", "rent", "crime"]);
    expect(withCrime[0]!.flexGrow).toBeCloseTo(0.45, 5);
    expect(withCrime[1]!.flexGrow).toBeCloseTo(0.35, 5);
    expect(withCrime[2]!.flexGrow).toBeCloseTo(0.2, 5);

    // Every slider row carries its data-weight-key attribute.
    const rowKeys = [
      ...root.querySelectorAll<HTMLElement>(".shortlist-weight-row"),
    ].map((row) => row.dataset.weightKey);
    expect(rowKeys).toEqual(["commute", "rent", "crime"]);

    // Without crime data: omits crime segment and keeps the 55/45 split.
    draw(
      createElement(WeightChoices, {
        view: makeShortlistView({
          hasCrime: false,
          weights: DEFAULT_SHORTLIST_WEIGHTS,
        }),
        onChange: () => {},
      }),
    );
    const noCrime = readSegments(root);
    expect(noCrime.map((s) => s.key)).toEqual(["commute", "rent"]);
    expect(noCrime[0]!.flexGrow).toBeCloseTo(0.55, 5);
    expect(noCrime[1]!.flexGrow).toBeCloseTo(0.45, 5);
  });

  it("omits zero-share segments and handles all-zero fallback cleanly", () => {
    const { root, draw, unmount } = renderElement(
      createElement(WeightChoices, {
        view: makeShortlistView({
          hasCrime: true,
          weights: { commute: 60, rent: 40, crime: 0 },
        }),
        onChange: () => {},
      }),
    );
    dispose = unmount;

    const noZeroCrime = readSegments(root);
    expect(noZeroCrime.map((s) => s.key)).toEqual(["commute", "rent"]);
    expect(noZeroCrime[0]!.flexGrow).toBeCloseTo(0.6, 5);
    expect(noZeroCrime[1]!.flexGrow).toBeCloseTo(0.4, 5);

    // Single active slider fills 100% with one segment.
    draw(
      createElement(WeightChoices, {
        view: makeShortlistView({
          hasCrime: true,
          weights: { commute: 0, rent: 100, crime: 0 },
        }),
        onChange: () => {},
      }),
    );
    const rentOnly = readSegments(root);
    expect(rentOnly).toEqual([{ key: "rent", flexGrow: 1 }]);

    // All-zero weights fall back cleanly to Balanced proportions.
    draw(
      createElement(WeightChoices, {
        view: makeShortlistView({
          hasCrime: true,
          weights: { commute: 0, rent: 0, crime: 0 },
        }),
        onChange: () => {},
      }),
    );
    const allZeroFallback = readSegments(root);
    expect(allZeroFallback.map((s) => s.key)).toEqual([
      "commute",
      "rent",
      "crime",
    ]);
    expect(allZeroFallback[0]!.flexGrow).toBeCloseTo(0.45, 5);
    expect(allZeroFallback[1]!.flexGrow).toBeCloseTo(0.35, 5);
    expect(allZeroFallback[2]!.flexGrow).toBeCloseTo(0.2, 5);
  });

  it("updates share bar dynamically when presets or sliders change", () => {
    let currentWeights: ShortlistWeights = DEFAULT_SHORTLIST_WEIGHTS;
    const renderView = (weights: ShortlistWeights) =>
      createElement(WeightChoices, {
        view: makeShortlistView({ hasCrime: true, weights }),
        onChange: (next) => {
          currentWeights = next;
          draw(renderView(currentWeights));
        },
      });

    const { root, draw, unmount } = renderElement(renderView(currentWeights));
    dispose = unmount;

    // Click Budget preset (25 / 60 / 15).
    root
      .querySelector<HTMLButtonElement>('[data-weight-preset="budget"]')!
      .click();
    const afterBudget = readSegments(root);
    expect(afterBudget[0]!.flexGrow).toBeCloseTo(0.25, 5);
    expect(afterBudget[1]!.flexGrow).toBeCloseTo(0.6, 5);
    expect(afterBudget[2]!.flexGrow).toBeCloseTo(0.15, 5);

    // Move crime slider to 0 -> crime segment disappears, commute/rent rescale.
    const crimeSlider = root.querySelector<HTMLInputElement>(
      '[data-weight-slider="crime"]',
    )!;
    moveSlider(crimeSlider, 0);
    const afterZeroCrime = readSegments(root);
    expect(afterZeroCrime.map((s) => s.key)).toEqual(["commute", "rent"]);
    expect(afterZeroCrime[0]!.flexGrow).toBeCloseTo(25 / 85, 5);
    expect(afterZeroCrime[1]!.flexGrow).toBeCloseTo(60 / 85, 5);
  });

  it("preserves print min-height, colour-adjust, and colour-keyed slider rules in tuneBar.css", async () => {
    const css = await readStylesCss("src/ui/topAreas/tuneBar.css");
    expect(css).toMatch(
      /\.shortlist-weights__share-bar\s*\{[^}]*min-height:\s*6px/,
    );
    expect(css).toMatch(
      /\.shortlist-weights__share-bar\s*\{[^}]*print-color-adjust:\s*exact/,
    );
    expect(css).toMatch(
      /\.shortlist-weights__share-bar\s*\{[^}]*forced-color-adjust:\s*none/,
    );
    expect(css).toMatch(
      /\.shortlist-weights__share-segment\s*\{[^}]*min-height:\s*6px/,
    );
    expect(css).toMatch(
      /\.shortlist-weights__share-segment\s*\{[^}]*print-color-adjust:\s*exact/,
    );
    expect(css).toMatch(
      /\.shortlist-weights__share-segment\s*\{[^}]*forced-color-adjust:\s*none/,
    );
    expect(
      hasRuleDeclaration(
        css,
        ".shortlist-weights__share-segment--rent",
        /(?:^|;)\s*background\s*:\s*#d98a12(?:\s*;|\s*$)/i,
      ),
    ).toBe(true);
    expect(
      hasRuleDeclaration(
        css,
        '.shortlist-weight-row[data-weight-key="rent"] .shortlist-weight-row__slider',
        /(?:^|;)\s*accent-color\s*:\s*#9a5f04(?:\s*;|\s*$)/i,
      ),
    ).toBe(true);
    expect(css).toContain("#0b6e6e");
    expect(css).toContain("#d98a12");
    expect(css).toContain("#7b4b94");
    expect(css).toContain("#9a5f04");
    expect(css).toContain("#653b7a");
  });
});
