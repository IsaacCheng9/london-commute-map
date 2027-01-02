// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeDelaysSummary } from "../src/ui/areaDetails/commute";
import { NAME_LOADING } from "../src/ui/areaName";
import {
  buildTflStatusSnapshot,
  parseTflStatusResponse,
} from "../src/ui/tflStatus";
import {
  COMMUTE_TIME_OPTIONS,
  type Backups,
  type CommuteByTime,
  type HexExplanation,
  type ResolvedPin,
  type RouteLeg,
} from "../src/worker/types";
import { TestCard } from "./areaCard";
import { createPanel, makeViewState } from "./topAreasPanel";

const PIN_A: ResolvedPin = {
  lat: 51.53,
  lng: -0.12,
  label: "King's Cross",
  snappedStationId: "kings_cross",
  snappedStationName: "King's Cross",
  snapWalkMins: 0,
};

const PIN_B: ResolvedPin = {
  lat: 51.505,
  lng: -0.018,
  label: "Canary Wharf",
  snappedStationId: "canary_wharf",
  snappedStationName: "Canary Wharf",
  snapWalkMins: 0,
};

const LEG: RouteLeg = {
  routeName: "Victoria line",
  mode: "tube",
  fromStop: "Tottenham Hale",
  toStop: "King's Cross St Pancras",
  viaStops: [],
  durationMins: 14,
  cancelRatePct: 1,
  p90DelayMins: 4,
};

const AREA: HexExplanation = {
  h3Index: "89194ad1683ffff",
  bestStationName: "Tottenham Hale",
  walkMins: 2,
  pinAWalkMins: 2,
  scheduledMins: 16,
  p50Mins: 17,
  p90Mins: 20,
  medianRentGbp: 1750,
  medianRent1BedGbp: 1440,
  medianPriceKGbp: 460,
  neighbourhood: { councilTaxBandDGbp: 2174 },
  legs: [LEG],
  degradationDriver: "",
  reliabilityNotice: "",
};

async function readComponentCss(relativePath: string): Promise<string> {
  const nodeFsModule = "node:fs";
  const nodePathModule = "node:path";
  const nodeUrlModule = "node:url";
  const { readFileSync } = (await import(nodeFsModule)) as {
    readFileSync(path: string, encoding: "utf8"): string;
  };
  const { dirname, resolve } = (await import(nodePathModule)) as {
    dirname(path: string): string;
    resolve(...segments: string[]): string;
  };
  const { fileURLToPath } = (await import(nodeUrlModule)) as {
    fileURLToPath(url: string): string;
  };
  return readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), relativePath),
    "utf8",
  );
}

afterEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
});

describe("Area Details calm layout", () => {
  it("places Set as home in the header and restores focus", () => {
    const root = document.createElement("aside");
    root.id = "inspector-card";
    document.body.append(root);
    let card!: TestCard;
    const onSetHome = vi.fn((_h3Index: string, label: string) => {
      card.setHome({
        home: { lat: 51.58, lng: -0.06, label, housingGbp: null },
        homeDetails: AREA,
      });
    });
    card = new TestCard(root, () => {}, () => {}, undefined, { onSetHome });
    card.render(AREA, "p90", "morning", PIN_A, null, "wasm");

    const setHome = root.querySelector<HTMLButtonElement>(
      ".inspector-card__header .home-link--set",
    );
    expect(setHome).not.toBeNull();
    expect(setHome!.textContent).toBe("Set as home");
    expect(setHome!.title).toBe(
      "Compare other areas with this one. Kept only in this browser.",
    );
    // FlatsHere keeps only flat actions so existing flat assertions stay exact.
    expect(root.querySelector(".flats-here")!.textContent).toBe("Save a flat here");
    // Benchmark hook selectors stay intact.
    expect(root.getAttribute("aria-busy")).toBe("false");
    expect(root.querySelector('[data-section="journey"]')).not.toBeNull();

    // Respect visibility guards for loading and unresolved area names.
    card.render({ ...AREA, loading: true }, "p90", "morning", PIN_A, null, "wasm");
    expect(root.querySelector(".home-link--set")).toBeNull();
    expect(root.getAttribute("aria-busy")).toBe("true");

    card.render(AREA, "p90", "morning", PIN_A, null, "wasm");
    card.change({ areaName: NAME_LOADING });
    expect(root.querySelector(".home-link--set")).toBeNull();

    card.change({ areaName: "Tottenham Hale" });
    const button = root.querySelector<HTMLButtonElement>(".home-link--set")!;
    button.focus();
    button.click();
    expect(onSetHome).toHaveBeenCalledWith(AREA.h3Index, "Tottenham Hale");
    expect(root.querySelector(".home-link--set")).toBeNull();
    expect(document.activeElement).toBe(
      root.querySelector(".home-line > .home-link"),
    );

    card.dispose();
  });

  it("renders a crisp Travel tile label and places TravelMenus in a dedicated assumptions bar", () => {
    const root = document.createElement("aside");
    document.body.append(root);
    const onTravelChange = vi.fn();
    const card = new TestCard(root, () => {}, () => {}, undefined, {
      onTravelChange,
    });
    card.render(AREA, "p90", "morning", PIN_A, null, "wasm");

    const travelTile = root.querySelector(".tax-metric--travel")!;
    expect(travelTile.querySelector(".tax-metric__label")!.textContent).toBe(
      "Travel (Adult)",
    );
    expect(travelTile.querySelector("select")).toBeNull();

    const costBody = root.querySelector('[data-section="cost"] > .fold__body')!;
    const taxGrid = costBody.querySelector(".inspector-tax")!;
    const assumptions = costBody.querySelector(".cost-assumptions")!;
    expect(taxGrid.nextElementSibling).toBe(assumptions);

    const daysSelect = assumptions.querySelector<HTMLSelectElement>(
      'select[aria-label="Days in the office"]',
    )!;
    const railcardSelect = assumptions.querySelector<HTMLSelectElement>(
      'select[aria-label="Railcard"]',
    )!;
    expect(daysSelect.value).toBe("5");
    expect(railcardSelect.value).toBe("none");

    daysSelect.value = "3";
    daysSelect.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onTravelChange).toHaveBeenCalledWith({ officeDays: 3 });

    railcardSelect.value = "anytime";
    railcardSelect.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onTravelChange).toHaveBeenCalledWith({ railcard: "anytime" });

    // Two-workplace label stays clean without inline menus.
    card.render(
      { ...AREA, pinBLegs: [LEG], pinBWalkMins: 2 },
      "p90",
      "morning",
      PIN_A,
      PIN_B,
      "wasm",
    );
    expect(
      root.querySelector(".tax-metric--travel .tax-metric__label")!.textContent,
    ).toBe("Travel to Both Workplaces (Adult)");

    card.dispose();
  });

  it("tones down info icons at rest in areaDetails.css without editing styles.css", async () => {
    const css = await readComponentCss("../src/ui/areaDetails/areaDetails.css");
    expect(css).toMatch(/\.inspector-card \.figure-info:not\(\[hidden\]\)\s*\{[^}]*opacity:\s*0\.7;/);
    expect(css).toMatch(/\.inspector-card \.figure-info:hover,[^}]*opacity:\s*1;/);
  });
});

describe("Commute section hierarchy", () => {
  const BACKUPS: Backups = {
    edgeMins: 360,
    workplaces: [
      {
        main: {
          mins: 18,
          dayMins: 22,
          legs: [LEG],
          stationName: "Tottenham Hale",
          walkMins: 2,
          accessMode: "walk",
          officeStationName: "King's Cross St Pancras",
          officeWalkMins: 0,
          leaveArriveMins: [522, 540],
        },
        backups: [
          {
            service: "Victoria line",
            lossMins: 9,
            mins: 27,
            dayMins: 27,
            legs: [
              {
                ...LEG,
                routeName: "Greater Anglia",
                mode: "national_rail",
                durationMins: 22,
              },
            ],
            stationName: "Tottenham Hale",
            walkMins: 2,
            accessMode: "walk",
            officeStationName: "Liverpool Street",
            officeWalkMins: 3,
            leaveArriveMins: [513, 540],
          },
        ],
      },
    ],
  };

  const BY_TIME: CommuteByTime = {
    edgeMins: 360,
    times: COMMUTE_TIME_OPTIONS.morning.map(() => 18),
  };

  const toggleFold = async (fold: HTMLDetailsElement) => {
    const done = new Promise((resolve) =>
      fold.addEventListener("toggle", resolve, { once: true }),
    );
    fold.querySelector("summary")!.click();
    await done;
  };

  it("opens Journey by default and collapses secondary commute diagnostics underneath", async () => {
    const root = document.createElement("aside");
    document.body.append(root);
    const card = new TestCard(root, () => {});
    card.render(
      {
        ...AREA,
        scheduledMins: 20,
        p50Mins: 24,
        p90Mins: 40,
        legs: [
          {
            routeName: "Piccadilly line to Uxbridge",
            mode: "tube",
            fromStop: "Manor House",
            toStop: "King's Cross St. Pancras",
            durationMins: 14,
            cancelRatePct: 11.1,
            p90DelayMins: 20,
          },
        ],
        degradationDriver:
          "Biggest risk \u2013 Piccadilly line: Manor House \u2192 King's Cross St. Pancras, 11.1% cancelled, 20 min late on a bad day (P90)",
        reliabilityNotice:
          "Based on average delays, not today's service. See About.",
      },
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    card.change({ backups: BACKUPS, commuteByTime: BY_TIME });

    const section = (key: string) =>
      root.querySelector<HTMLDetailsElement>(`[data-section="${key}"]`)!;

    const journey = section("journey");
    const backups = section("backups");
    const byTime = section("by-time");
    const delays = section("reliability");

    expect(journey.open).toBe(true);
    expect(journey.classList.contains("fold--secondary")).toBe(false);

    for (const secondary of [backups, byTime, delays]) {
      expect(secondary.open).toBe(false);
      expect(secondary.classList.contains("fold--secondary")).toBe(true);
    }

    expect(
      delays.querySelector(":scope > summary > .fold__line")?.textContent,
    ).toBe("Piccadilly line \u00b7 11.1% cancelled \u00b7 +20 min bad day");

    // Order puts Delays directly above If a line stops: Journey -> Delays -> Backups -> By-time.
    expect(journey.nextElementSibling).toBe(delays);
    expect(delays.nextElementSibling).toBe(backups);
    expect(backups.nextElementSibling).toBe(byTime);

    // Toggling each disclosure opens/closes cleanly and persists state.
    await toggleFold(delays);
    expect(delays.open).toBe(true);
    await toggleFold(backups);
    expect(backups.open).toBe(true);
    await toggleFold(byTime);
    expect(byTime.open).toBe(true);
    await toggleFold(journey);
    expect(journey.open).toBe(false);

    // Reloading into a fresh card preserves saved toggle states.
    card.dispose();
    const secondRoot = document.createElement("aside");
    document.body.append(secondRoot);
    const secondCard = new TestCard(secondRoot, () => {});
    secondCard.render(AREA, "p90", "morning", PIN_A, null, "wasm");
    secondCard.change({ backups: BACKUPS, commuteByTime: BY_TIME });
    expect(
      secondRoot.querySelector<HTMLDetailsElement>('[data-section="journey"]')!
        .open,
    ).toBe(false);
    expect(
      secondRoot.querySelector<HTMLDetailsElement>(
        '[data-section="reliability"]',
      )!.open,
    ).toBe(true);
    expect(
      secondRoot.querySelector<HTMLDetailsElement>('[data-section="backups"]')!
        .open,
    ).toBe(true);
    expect(
      secondRoot.querySelector<HTMLDetailsElement>('[data-section="by-time"]')!
        .open,
    ).toBe(true);
    secondCard.dispose();
  });

  it("keeps secondary commute rows marked secondary while loading", () => {
    const root = document.createElement("aside");
    document.body.append(root);
    const card = new TestCard(root, () => {});
    card.render(
      { ...AREA, loading: true, legs: [] },
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );

    const journey = root.querySelector<HTMLDetailsElement>(
      '[data-section="journey"]',
    )!;
    const backups = root.querySelector<HTMLDetailsElement>(
      '[data-section="backups"]',
    )!;
    const delays = root.querySelector<HTMLDetailsElement>(
      '[data-section="reliability"]',
    )!;

    expect(journey.open).toBe(true);
    expect(journey.classList.contains("fold--secondary")).toBe(false);
    expect(backups.open).toBe(false);
    expect(backups.classList.contains("fold--secondary")).toBe(true);
    expect(delays.open).toBe(false);
    expect(delays.classList.contains("fold--secondary")).toBe(true);
    expect(
      delays.querySelector(":scope > summary > .fold__line")?.textContent,
    ).toBe("+4 min bad day \u00b7 Loading\u2026");

    card.dispose();
  });

  it("keeps Journeys open and Delays collapsed with workplace prefix in dual-workplace mode", () => {
    const root = document.createElement("aside");
    document.body.append(root);
    const card = new TestCard(root, () => {});
    const jubilee: RouteLeg = {
      routeName: "Jubilee line to Stratford",
      mode: "tube",
      fromStop: "Baker Street",
      toStop: "Canary Wharf",
      durationMins: 22,
      cancelRatePct: 3.2,
      p90DelayMins: 8,
    };
    card.render(
      {
        ...AREA,
        scheduledMins: 28,
        p50Mins: 31,
        p90Mins: 37,
        pinBWalkMins: 4,
        pinBLegs: [jubilee],
        degradationDriver:
          "The longer commute is for Canary Wharf. Biggest risk \u2013 Jubilee line: Baker Street \u2192 Canary Wharf, 3.2% cancelled, 8 min late on a bad day (P90)",
      },
      "p90",
      "morning",
      PIN_A,
      PIN_B,
      "wasm",
    );

    const journey = root.querySelector<HTMLDetailsElement>(
      '[data-section="journey"]',
    )!;
    const delays = root.querySelector<HTMLDetailsElement>(
      '[data-section="reliability"]',
    )!;

    expect(journey.open).toBe(true);
    expect(
      [...journey.querySelectorAll("h5")].map((h) => h.textContent),
    ).toEqual(["Workplace A: King's Cross", "Workplace B: Canary Wharf"]);
    expect(delays.open).toBe(false);
    expect(delays.classList.contains("fold--secondary")).toBe(true);
    expect(
      delays.querySelector(":scope > summary > .fold__line")?.textContent,
    ).toBe("B: Jubilee line \u00b7 3.2% cancelled \u00b7 +9 min bad day");

    card.dispose();
  });

  it("keeps Delays historical summary clean when a line is disrupted live", () => {
    const root = document.createElement("aside");
    document.body.append(root);
    const card = new TestCard(root, () => {});
    const liveStatuses = buildTflStatusSnapshot(
      parseTflStatusResponse([
        {
          id: "victoria",
          name: "Victoria",
          modeName: "tube",
          lineStatuses: [
            {
              statusSeverity: 6,
              statusSeverityDescription: "Severe Delays",
              reason: "Signal failure at Brixton.",
            },
          ],
        },
      ]),
    );
    card.render(
      {
        ...AREA,
        degradationDriver:
          "Biggest risk \u2013 Victoria line: Tottenham Hale \u2192 King's Cross St. Pancras, 7.3% cancelled, 0 min late on a bad day (P90)",
      },
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    card.change({ lineStatuses: liveStatuses.byLine, backups: BACKUPS });

    const journey = root.querySelector<HTMLDetailsElement>(
      '[data-section="journey"]',
    )!;
    const delays = root.querySelector<HTMLDetailsElement>(
      '[data-section="reliability"]',
    )!;
    expect(journey.classList.contains("fold--warning")).toBe(true);
    expect(
      journey.querySelector(":scope > summary > .fold__value")?.textContent,
    ).toBe("Disrupted now");
    expect(delays.open).toBe(false);
    expect(
      delays.querySelector(":scope > summary > .fold__line")?.textContent,
    ).toBe("Victoria line \u00b7 7.3% cancelled \u00b7 +4 min bad day");

    card.dispose();
  });

  it("formats Delays collapsed summary cleanly across all risk and fallback cases", () => {
    // WASM driver with risk.
    expect(
      describeDelaysSummary(
        {
          ...AREA,
          scheduledMins: 20,
          p90Mins: 40,
          degradationDriver:
            "Biggest risk \u2013 Piccadilly line: Manor House \u2192 King's Cross St. Pancras, 11.1% cancelled, 20 min late on a bad day (P90)",
        },
        PIN_A,
        null,
      ),
    ).toBe("Piccadilly line \u00b7 11.1% cancelled \u00b7 +20 min bad day");

    // Demo driver with risk.
    expect(
      describeDelaysSummary(
        {
          ...AREA,
          scheduledMins: 25,
          p90Mins: 45,
          degradationDriver:
            "The example assumes a 6.1% cancellation rate and a 15 min delay on Southern to Victoria on a bad day (P90).",
        },
        PIN_A,
        null,
      ),
    ).toBe("Southern \u00b7 6.1% cancelled \u00b7 +20 min bad day");

    // Fallback to worst transit leg with 0% cancellations.
    expect(
      describeDelaysSummary(
        {
          ...AREA,
          scheduledMins: 20,
          p90Mins: 28,
          legs: [
            {
              ...LEG,
              routeName: "Elizabeth line",
              mode: "elizabeth",
              cancelRatePct: 0,
              p90DelayMins: 8,
            },
          ],
          degradationDriver: "",
        },
        PIN_A,
        null,
      ),
    ).toBe("Elizabeth line \u00b7 +8 min bad day");

    // Tiny cancellation rate that formats as 0.0% omits the cancellation segment.
    expect(
      describeDelaysSummary(
        {
          ...AREA,
          scheduledMins: 20,
          p90Mins: 28,
          legs: [
            {
              ...LEG,
              routeName: "Elizabeth line",
              mode: "elizabeth",
              cancelRatePct: 0.02,
              p90DelayMins: 8,
            },
          ],
          degradationDriver: "",
        },
        PIN_A,
        null,
      ),
    ).toBe("Elizabeth line \u00b7 +8 min bad day");

    // High cancellation rate even when whole-journey bad-day spread is +0 min.
    expect(
      describeDelaysSummary(
        {
          ...AREA,
          scheduledMins: 16,
          p90Mins: 16,
          legs: [{ ...LEG, cancelRatePct: 7.3, p90DelayMins: 0 }],
          degradationDriver: "",
        },
        PIN_A,
        null,
      ),
    ).toBe("Victoria line \u00b7 7.3% cancelled");

    // Low-risk transit route with no extra bad-day time.
    expect(
      describeDelaysSummary(
        {
          ...AREA,
          scheduledMins: 16,
          p90Mins: 16,
          legs: [{ ...LEG, cancelRatePct: 0.4, p90DelayMins: 0 }],
          degradationDriver: "No dominant risk reported.",
        },
        PIN_A,
        null,
      ),
    ).toBe("No major delay risks");

    // Direct walk-only journey.
    expect(
      describeDelaysSummary(
        {
          ...AREA,
          scheduledMins: 12,
          p50Mins: 12,
          p90Mins: 12,
          walkMins: 12,
          directWalkMins: 12,
          legs: [],
          degradationDriver:
            "Walking distance directly to King's Cross (about 12 min). No rail reliability penalty applies.",
        },
        PIN_A,
        null,
      ),
    ).toBe("No rail delay risk");

    // Bad day too late to time.
    expect(
      describeDelaysSummary(
        { ...AREA, scheduledMins: 42, p90Mins: null },
        PIN_A,
        null,
      ),
    ).toBe("A bad day (P90) is too late to time");

    // No delay estimate when unreachable.
    expect(
      describeDelaysSummary(
        { ...AREA, scheduledMins: null, p90Mins: null, legs: [] },
        PIN_A,
        null,
      ),
    ).toBe("No delay estimate");

    // Loading with and without known bad-day spread.
    expect(
      describeDelaysSummary(
        { ...AREA, loading: true, scheduledMins: 20, p90Mins: 32, legs: [] },
        PIN_A,
        null,
      ),
    ).toBe("+12 min bad day \u00b7 Loading\u2026");
    expect(
      describeDelaysSummary(
        { ...AREA, loading: true, scheduledMins: null, p90Mins: null, legs: [] },
        PIN_A,
        null,
      ),
    ).toBe("Loading\u2026");

    // Dual-workplace with same labels omits ambiguous A/B prefix.
    expect(
      describeDelaysSummary(
        {
          ...AREA,
          scheduledMins: 20,
          p90Mins: 26,
          degradationDriver:
            "The longer commute is for King's Cross. Biggest risk \u2013 Victoria line: Brixton \u2192 King's Cross, 2.5% cancelled, 6 min late on a bad day (P90)",
        },
        PIN_A,
        PIN_A,
      ),
    ).toBe("Victoria line \u00b7 2.5% cancelled \u00b7 +6 min bad day");

    // Dual-workplace switchover: walk-only A is named in driver, while B's rail leg drives P90 spread.
    expect(
      describeDelaysSummary(
        {
          ...AREA,
          scheduledMins: 20,
          p90Mins: 25,
          walkMins: 20,
          directWalkMins: 20,
          legs: [],
          pinBLegs: [
            {
              ...LEG,
              routeName: "Jubilee line to Stratford",
              mode: "tube",
              cancelRatePct: 3.2,
              p90DelayMins: 9,
            },
          ],
          degradationDriver:
            "The longer commute is for King's Cross. Walking distance directly to King's Cross (about 20 min). No rail reliability penalty applies.",
        },
        PIN_A,
        PIN_B,
      ),
    ).toBe("Jubilee line \u00b7 3.2% cancelled \u00b7 +5 min bad day");

    // Dual-workplace fallback without a matching transit risk omits A:/B: prefix.
    expect(
      describeDelaysSummary(
        {
          ...AREA,
          scheduledMins: 20,
          p90Mins: 25,
          legs: [],
          pinBLegs: [],
          degradationDriver:
            "The longer commute is for King's Cross. No dominant risk reported.",
        },
        PIN_A,
        PIN_B,
      ),
    ).toBe("+5 min bad day");
  });

  it("styles secondary commute disclosures calmly without overriding print", async () => {
    const css = await readComponentCss("../src/ui/areaDetails/areaDetails.css");
    expect(css).toMatch(/\[data-section="journey"\]\s*\+\s*\.fold--secondary/);
    expect(css).toMatch(/\.fold--secondary:not\(\[open\]\)\s*>\s*\.fold__summary\s*>\s*\.inspector-section__title/);
    expect(css).toMatch(/@media screen\s*\{[\s\S]*?\.fold--secondary:not\(\[open\]\)/);
    expect(css).toMatch(/\.fold--secondary\s*>\s*\.fold__body\s*>\s*\.fold__info\s*\{[^}]*top:\s*1px;/);
    expect(css).toMatch(/\[data-section="by-time"\]\[open\]\s*>\s*\.fold__summary\s*>\s*\.fold__line\s*\{[^}]*margin-right:\s*48px;/);
  });

  it("omits static Scheduled badges and tucks methodology caveats into info tooltips without toggling folds", async () => {
    const root = document.createElement("aside");
    document.body.append(root);
    const card = new TestCard(root, () => {});
    card.render(
      {
        ...AREA,
        scheduledMins: 18,
        p50Mins: 19,
        p90Mins: 22,
        legs: [
          {
            ...LEG,
            routeName: "Victoria line",
            cancelRatePct: 7.3,
            p90DelayMins: 10,
          },
        ],
        degradationDriver:
          "Biggest risk \u2013 Victoria line: Finsbury Park \u2192 King's Cross St. Pancras, 7.3% cancelled, 10 min late on a bad day (P90)",
        reliabilityNotice:
          "Based on average delays, not today's service. See About.",
        crime: {
          residentialRatePer1k: 120.4,
          totalRatePer1k: 155.2,
          violenceRatePer1k: 41.2,
          asbOrderRatePer1k: 39.8,
          burglaryRobberyRatePer1k: 21.1,
          vehicleRatePer1k: 18.3,
          percentileRank: 86,
          highFootfall: true,
          monthsCovered: 12,
          latestYearMonth: 2026 * 12 + 9,
        },
        quickTrips: {
          presets: [
            {
              label: "Soho",
              lat: 51.513,
              lng: -0.131,
              times: { scheduledMins: 27, p50Mins: 29, p90Mins: 33 },
            },
          ],
          saturdayHomeMins: 36,
        },
      },
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    card.change({ backups: BACKUPS, commuteByTime: BY_TIME });

    const section = (key: string) =>
      root.querySelector<HTMLDetailsElement>(`[data-section="${key}"]`)!;

    const backups = section("backups");
    const byTime = section("by-time");
    const delays = section("reliability");
    const crime = section("crime");
    const quickTrips = section("quick-trips");

    // No static 'Scheduled' value badge on secondary commute disclosures or '(Scheduled)' on Quick Trips.
    expect(backups.querySelector(":scope > summary > .fold__value")?.textContent).toBe("27m (+9m)");
    expect(byTime.querySelector(":scope > summary > .fold__value")?.textContent).toBe("");
    expect(quickTrips.querySelector(":scope > summary > h3")?.textContent).toBe("Quick Trips");
    expect(quickTrips.querySelector(":scope > summary > .fold__value")?.textContent).toBe(
      "Saturday by 14:00",
    );
    expect(root.querySelector("summary button")).toBeNull();

    // Open each secondary disclosure and inspect inline content vs tooltip caveats.
    await toggleFold(delays);
    await toggleFold(backups);
    await toggleFold(byTime);
    await toggleFold(quickTrips);

    const openTip = (fold: HTMLDetailsElement) => {
      const wasOpen = fold.open;
      const button = fold.querySelector<HTMLButtonElement>(
        ":scope > .fold__body > .fold__info",
      )!;
      expect(button).not.toBeNull();
      button.click();
      expect(fold.open).toBe(wasOpen);
      const tip = document.querySelector<HTMLElement>('[role="tooltip"]');
      expect(tip).not.toBeNull();
      const text = tip!.textContent!;
      // Clicking again closes the tooltip and still never toggles the fold.
      button.click();
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
      expect(fold.open).toBe(wasOpen);
      return text;
    };

    // Delays keeps the actionable risk text inline and tucks cushion + reliability notice into (i).
    expect(delays.querySelector(".inspector-driver__text")?.textContent).toContain(
      "Biggest risk \u2013 Victoria line",
    );
    expect(delays.querySelector(".inspector-driver__note")).toBeNull();
    expect(delays.querySelector(".fold__body")?.textContent).not.toContain(
      "Based on average delays",
    );
    const delaysTip = openTip(delays);
    expect(delaysTip).toContain("A bad day adds less to the whole journey (4 min)");
    expect(delaysTip).toContain("Based on average delays, not today's service. See About.");

    // If a line stops keeps only the backup rows inline and tucks the caveat into (i).
    expect(backups.querySelector(".fold__body")?.textContent).not.toContain(
      "Other lines get busier",
    );
    const backupsTip = openTip(backups);
    expect(backupsTip).toContain(
      "Other lines get busier when one stops, and a track fault can stop more than one company.",
    );
    expect(backupsTip).toContain("Timetable times, without delays.");

    // Other arrival times keeps only the bar chart inline and tucks timetable methodology into (i).
    expect(byTime.querySelector(".fold__body")?.textContent).not.toContain(
      "Minutes from door to door",
    );
    const byTimeTip = openTip(byTime);
    expect(byTimeTip).toContain("Timetable times, without delays.");
    expect(byTimeTip).toContain("Minutes from door to door.");

    // Crime keeps a compact visible Busy area marker without repeating the caveat in the tooltip.
    expect(crime.querySelector(".inspector-crime__caveat")).toBeNull();
    expect(crime.querySelector(".inspector-crime__busy")?.textContent).toBe(
      "Busy area",
    );
    const crimeTip = openTip(crime);
    expect(crimeTip).toContain("Offences recorded by police");
    expect(crimeTip).toContain(
      "Places with many visitors, marked as a busy area, can look worse.",
    );
    expect(crimeTip).not.toContain(
      "Busy area: visitors can make this rate look higher.",
    );

    // Quick Trips keeps the scheduled timetable explanation inside its (i) tooltip.
    const quickTripsTip = openTip(quickTrips);
    expect(quickTripsTip).toContain("timetabled times");

    // Too-late actionable note remains inline inside Delays when P90 is too late to time.
    card.render(
      {
        ...AREA,
        scheduledMins: 42,
        p50Mins: 48,
        p90Mins: null,
        degradationDriver: "Piccadilly line delays drive P90 risk.",
        reliabilityNotice:
          "Based on average delays, not today's service. See About.",
      },
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    expect(delays.querySelector(".inspector-driver")?.textContent).toContain(
      "Bad day (P90) has no time because",
    );
    expect(delays.querySelector(".inspector-driver")?.textContent).toContain(
      "Piccadilly line delays drive P90 risk.",
    );
    expect(delays.querySelector(".inspector-driver")?.textContent).not.toContain(
      "Based on average delays",
    );

    card.dispose();
  });
});

describe("Top Areas calm drawer", () => {
  it("omits disabled export buttons in demo mode and keeps only the subtle caption", () => {
    const host = document.createElement("aside");
    document.body.append(host);
    const panel = createPanel(host);

    panel.update(makeViewState({ engineSource: "demo" }));
    panel.expand();

    const footer = host.querySelector(".shortlist-drawer__footer")!;
    expect(footer.classList.contains("shortlist-drawer__footer--note")).toBe(true);
    expect(footer.textContent).toBe("Made-up figures can't be exported");
    expect(footer.querySelectorAll("[data-shortlist-export]")).toHaveLength(0);

    // Real data keeps both export buttons intact.
    panel.update(makeViewState({ engineSource: "wasm" }));
    const realFooter = host.querySelector(".shortlist-drawer__footer")!;
    expect(realFooter.classList.contains("shortlist-drawer__footer--note")).toBe(false);
    expect(realFooter.querySelectorAll("[data-shortlist-export]")).toHaveLength(2);

    panel.dispose();
  });

  it("removes shortlist-panel--expanded before restoring focus to the toggle on close and Escape", async () => {
    const host = document.createElement("aside");
    document.body.append(host);
    const panel = createPanel(host);
    panel.update(makeViewState({ engineSource: "wasm" }));

    const toggle = host.querySelector<HTMLButtonElement>(".shortlist-toggle")!;
    panel.expand();
    expect(host.classList.contains("shortlist-panel--expanded")).toBe(true);

    // Closing via the close button clears the expanded class before focusing the toggle.
    const closeBtn = host.querySelector<HTMLButtonElement>(
      ".shortlist-drawer__close",
    )!;
    let expandedWhenFocused: boolean | undefined;
    toggle.addEventListener("focus", () => {
      expandedWhenFocused = host.classList.contains("shortlist-panel--expanded");
    });
    closeBtn.focus();
    closeBtn.click();
    expect(expandedWhenFocused).toBe(false);
    expect(document.activeElement).toBe(toggle);

    // Closing via Escape does the same.
    panel.expand();
    expandedWhenFocused = undefined;
    closeBtn.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(expandedWhenFocused).toBe(false);
    expect(document.activeElement).toBe(toggle);

    const css = await readComponentCss("../src/ui/topAreas/topAreas.css");
    expect(css).toMatch(/\.shortlist-panel--expanded \.shortlist-toggle\s*\{\s*display:\s*none;/);
    expect(css).toMatch(
      /@media screen and \(min-width: 1221px\) and \(max-height: 640px\)\s*\{\s*\.app-shell--has-comparison[\s\S]*?\.shortlist-panel--expanded\.shortlist-panel--inspector-open:not\(\.expanded-panel\)[\s\S]*?> \.shortlist-drawer\s*\{[^}]*margin-bottom:\s*42px;/,
    );
    expect(css).not.toMatch(
      /\.shortlist-panel--expanded:not\(\.expanded-panel\)\s*>\s*\.shortlist-drawer\s*\{[^}]*margin-bottom:\s*42px;/,
    );
    expect(css).toMatch(/\.shortlist-drawer \.shortlist-row\s*\{/);
    expect(css).not.toMatch(/^\s*\.shortlist-(?:list|row|item)\b/m);
    // Touch tablets keep the floating Compare pill, so never drop the clearance
    // for pointer type alone.
    expect(css).not.toMatch(/@media \(hover: none\) and \(pointer: coarse\)/);

    panel.dispose();
  });

  it("moves focus from the toggle to the drawer close button on open and restores it on Escape", () => {
    const host = document.createElement("aside");
    document.body.append(host);
    const panel = createPanel(host);
    panel.update(makeViewState({ engineSource: "wasm" }));

    const toggle = host.querySelector<HTMLButtonElement>(".shortlist-toggle")!;
    const closeBtn = host.querySelector<HTMLButtonElement>(
      ".shortlist-drawer__close",
    )!;

    toggle.focus();
    expect(document.activeElement).toBe(toggle);
    toggle.click();
    expect(document.activeElement).toBe(closeBtn);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(panel.isExpanded()).toBe(false);
    expect(document.activeElement).toBe(toggle);

    // Programmatic expand when another control holds focus does not hijack it.
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    panel.expand();
    expect(document.activeElement).toBe(outside);

    panel.dispose();
  });
});
