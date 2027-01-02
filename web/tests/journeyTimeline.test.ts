// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  getStepDurationMins,
  shouldShowDurationBar,
} from "../src/ui/areaDetails/journeyText";
import {
  MODE_TAG_COLOURS,
  WALK_COLOUR,
  getLineColour,
} from "../src/ui/areaDetails/lineColour";
import type {
  Backups,
  HexExplanation,
  ResolvedPin,
  RouteLeg,
} from "../src/worker/types";
import { TestCard as HexInspectorCard } from "./areaCard";
import { readStylesCss } from "./readStylesCss";

const PIN_A: ResolvedPin = {
  lng: -0.1238,
  lat: 51.5308,
  label: "King's Cross",
  hubId: "kings_cross",
  snappedStationId: "kings_cross",
  snappedStationName: "King's Cross St. Pancras",
  snapWalkMins: 2,
};

const PIN_B: ResolvedPin = {
  lng: -0.0195,
  lat: 51.5035,
  label: "Canary Wharf",
  hubId: "canary_wharf",
  snappedStationId: "canary_wharf",
  snappedStationName: "Canary Wharf",
  snapWalkMins: 3,
};

const DISTRICT_LEG: RouteLeg = {
  routeName: "District line to Upminster",
  mode: "tube",
  fromStop: "Richmond",
  toStop: "Victoria",
  durationMins: 44,
  cancelRatePct: 2.8,
  p90DelayMins: 9,
};

const TRANSFER_LEG: RouteLeg = {
  routeName: "Transfer",
  fromStop: "Victoria (District)",
  toStop: "Victoria (Victoria)",
  durationMins: 4,
  cancelRatePct: 0,
  p90DelayMins: 0,
};

const VICTORIA_LEG: RouteLeg = {
  routeName: "Victoria line to Walthamstow Central",
  mode: "tube",
  fromStop: "Victoria",
  toStop: "King's Cross St. Pancras",
  durationMins: 16,
  cancelRatePct: 1.1,
  p90DelayMins: 4,
};

function makeExplanation(
  overrides: Partial<HexExplanation> = {},
): HexExplanation {
  return {
    h3Index: "89194ad867bffff",
    bestStationName: "Richmond",
    walkMins: 6,
    accessMode: "walk",
    pinAAccessMode: "walk",
    scheduledMins: 56,
    p50Mins: 60,
    p90Mins: 72,
    medianRentGbp: 1900,
    medianRent1BedGbp: 1900,
    medianRent2BedGbp: 2400,
    medianRent3BedGbp: 3100,
    medianPriceKGbp: 680,
    legs: [DISTRICT_LEG, TRANSFER_LEG, VICTORIA_LEG],
    degradationDriver: "District line delays drive P90 risk.",
    reliabilityNotice: "",
    ...overrides,
  };
}

describe("journey line colour tokens", () => {
  it("matches every .mode-tag--* foreground colour in styles.css", async () => {
    const css = await readStylesCss();
    const matches = [
      ...css.matchAll(
        /(?:^|\n)\.(mode-tag--[a-z0-9_-]+)\s*\{([^}]*)\}/g,
      ),
    ];
    expect(matches.length).toBeGreaterThanOrEqual(35);

    const seen = new Set<string>();
    for (const [, className, body] of matches) {
      const colourMatch = body!.match(/\bcolor\s*:\s*(#[0-9a-fA-F]{6})\b/);
      expect(colourMatch, `Missing hex color for .${className}`).not.toBeNull();
      seen.add(className!);
      expect(
        MODE_TAG_COLOURS[className!],
        `MODE_TAG_COLOURS.${className} should match styles.css`,
      ).toBe(colourMatch![1]!.toLowerCase());
    }
    expect(Object.keys(MODE_TAG_COLOURS).sort()).toEqual([...seen].sort());
  });

  it("resolves line-specific colours, mode fallbacks, and walk neutral", () => {
    expect(getLineColour(undefined, "Transfer")).toBe(WALK_COLOUR);
    expect(getLineColour("tube", "Victoria line to Brixton")).toBe("#006791");
    expect(getLineColour("tube", "District line to Upminster")).toBe("#006422");
    expect(getLineColour("tube", "Unknown Underground line")).toBe("#113880");
    expect(getLineColour("national_rail", "Great Northern to Moorgate")).toBe(
      "#43165c",
    );
    expect(getLineColour("national_rail", "Unlisted Rail Co")).toBe("#9e2f23");
    expect(getLineColour("overground", "Mildmay to Stratford")).toBe("#0057b3");
    expect(getLineColour("elizabeth", "Elizabeth line to Abbey Wood")).toBe(
      "#533a8a",
    );
    expect(getLineColour("bus", "Bus 38")).toBe("#c62828");
  });
});

describe("journey duration bar helpers", () => {
  it("skips empty and single-step walk-only journeys", () => {
    expect(shouldShowDurationBar([])).toBe(false);
    expect(
      shouldShowDurationBar([{ label: "Walk directly to King's Cross", mins: 12 }]),
    ).toBe(false);
    expect(
      shouldShowDurationBar([
        { label: "Walk to Richmond", mins: 0 },
        { ...DISTRICT_LEG, durationMins: 0 },
      ]),
    ).toBe(false);
  });

  it("shows for multi-step journeys or a single transit leg", () => {
    expect(shouldShowDurationBar([DISTRICT_LEG])).toBe(true);
    expect(
      shouldShowDurationBar([
        { label: "Walk to Richmond", mins: 6 },
        DISTRICT_LEG,
      ]),
    ).toBe(true);
    expect(getStepDurationMins({ label: "Walk to Richmond", mins: 6 })).toBe(6);
    expect(getStepDurationMins(DISTRICT_LEG)).toBe(44);
  });
});

describe("journey timeline rendering", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders a proportional duration strip and colour-coded spine for multi-leg journeys", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    card.render(
      makeExplanation({ leaveArriveMins: [484, 540] }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );

    const journey = container.querySelector('[data-section="journey"]')!;
    const leaveArrive = journey.querySelector(".leave-arrive")!;
    expect(leaveArrive.textContent).toBe(
      "Leave 08:04, arrive 09:00 with no delays",
    );

    const bar = journey.querySelector<HTMLElement>(".journey-bar")!;
    expect(bar).not.toBeNull();
    expect(bar.getAttribute("aria-hidden")).toBe("true");

    const segments = [...bar.querySelectorAll<HTMLElement>(".journey-bar__segment")];
    expect(segments.map((seg) => seg.style.flexGrow)).toEqual([
      "6",
      "44",
      "4",
      "16",
      "2",
    ]);
    expect(
      segments.map((seg) => seg.classList.contains("journey-bar__segment--walk")),
    ).toEqual([true, false, true, false, true]);
    expect(segments.map((seg) => seg.style.backgroundColor)).toEqual([
      "",
      "rgb(0, 100, 34)",
      "",
      "rgb(0, 103, 145)",
      "",
    ]);

    const items = [...journey.querySelectorAll<HTMLLIElement>(".leg-item")];
    expect(items).toHaveLength(5);

    // Step 0: start walk has hollow dot and dashed connector.
    expect(items[0]!.querySelector(".leg-item__dot--walk")).not.toBeNull();
    expect(items[0]!.querySelector(".leg-item__line--walk")).not.toBeNull();

    // Step 1: District line has solid green boarding dot and green bar.
    const districtDot = items[1]!.querySelector<HTMLElement>(".leg-item__dot--transit")!;
    const districtLine = items[1]!.querySelector<HTMLElement>(".leg-item__line--transit")!;
    expect(districtDot.style.backgroundColor).toBe("rgb(0, 100, 34)");
    expect(districtLine.style.backgroundColor).toBe("rgb(0, 100, 34)");
    expect(items[1]!.querySelector(".leg-item__dot--end")).toBeNull();

    // Step 2: transfer walk has hollow dot and dashed connector.
    expect(items[2]!.querySelector(".leg-item__dot--walk")).not.toBeNull();
    expect(items[2]!.querySelector(".leg-item__line--walk")).not.toBeNull();

    // Step 3: Victoria line has solid blue boarding dot and blue bar.
    const victoriaDot = items[3]!.querySelector<HTMLElement>(".leg-item__dot--transit")!;
    const victoriaLine = items[3]!.querySelector<HTMLElement>(".leg-item__line--transit")!;
    expect(victoriaDot.style.backgroundColor).toBe("rgb(0, 103, 145)");
    expect(victoriaLine.style.backgroundColor).toBe("rgb(0, 103, 145)");

    // Step 4: final walk has solid dark arrival dot and no trailing connector.
    expect(items[4]!.querySelector(".leg-item__dot--arrival")).not.toBeNull();
    expect(items[4]!.querySelector(".leg-item__line")).toBeNull();

    card.dispose();
  });

  it("omits the duration bar and connector line on single-step direct walks", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    card.render(
      makeExplanation({
        bestStationName: "King's Cross",
        walkMins: 12,
        directWalkMins: 12,
        legs: [],
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );

    const journey = container.querySelector('[data-section="journey"]')!;
    expect(journey.querySelector(".journey-bar")).toBeNull();
    const items = [...journey.querySelectorAll(".leg-item")];
    expect(items).toHaveLength(1);
    expect(items[0]!.querySelector(".leg-item__dot--walk")).not.toBeNull();
    expect(items[0]!.querySelector(".leg-item__line")).toBeNull();

    card.dispose();
  });

  it("draws a terminal arrival dot when a transit leg is the last step", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const noOfficeWalkPin: ResolvedPin = { ...PIN_A, snapWalkMins: 0 };
    card.render(
      makeExplanation({ legs: [VICTORIA_LEG] }),
      "p90",
      "morning",
      noOfficeWalkPin,
      null,
      "wasm",
    );

    const items = [...container.querySelectorAll('[data-section="journey"] .leg-item')];
    expect(items).toHaveLength(2);
    const last = items[1]!;
    expect(last.classList.contains("leg-item--terminal-transit")).toBe(true);
    expect(last.querySelector(".leg-item__dot--transit")).not.toBeNull();
    expect(last.querySelector(".leg-item__line--terminal")).not.toBeNull();
    expect(last.querySelector(".leg-item__dot--arrival.leg-item__dot--end")).not.toBeNull();

    card.dispose();
  });

  it("renders a trailing non-transit RouteLeg as an arrival step without a connector", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const exitLeg: RouteLeg = {
      routeName: "Station exit",
      fromStop: "King's Cross St. Pancras",
      toStop: "King's Cross St. Pancras",
      durationMins: 2,
      cancelRatePct: 0,
      p90DelayMins: 0,
    };
    card.render(
      makeExplanation({ legs: [VICTORIA_LEG, exitLeg] }),
      "p90",
      "morning",
      { ...PIN_A, snapWalkMins: 0 },
      null,
      "wasm",
    );

    const items = [...container.querySelectorAll('[data-section="journey"] .leg-item')];
    expect(items).toHaveLength(3);
    const last = items[2]!;
    expect(last.classList.contains("leg-item--transfer")).toBe(true);
    expect(last.classList.contains("leg-item--terminal-transit")).toBe(false);
    expect(last.querySelector(".leg-item__dot--arrival")).not.toBeNull();
    expect(last.querySelector(".leg-item__line")).toBeNull();

    card.dispose();
  });

  it("prefixes Bus in the duration bar tooltip for bus legs", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const busLeg: RouteLeg = {
      routeName: "Bus 38 to Victoria",
      mode: "bus",
      fromStop: "Angel",
      toStop: "Victoria",
      durationMins: 12,
      cancelRatePct: 3.2,
      p90DelayMins: 7,
    };
    card.render(
      makeExplanation({ walkMins: 4, legs: [busLeg] }),
      "p90",
      "morning",
      { ...PIN_A, snapWalkMins: 0 },
      null,
      "wasm",
    );

    const segments = [
      ...container.querySelectorAll<HTMLElement>(".journey-bar__segment"),
    ];
    expect(segments.map((seg) => seg.title)).toEqual([
      "Walk to Richmond: 4 min",
      "Bus 38: 12 min",
    ]);

    card.dispose();
  });

  it("skips zero-minute segments in the duration bar while keeping positive steps", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    card.render(
      makeExplanation({
        walkMins: 0,
        legs: [{ ...VICTORIA_LEG, durationMins: 14 }],
      }),
      "p90",
      "morning",
      { ...PIN_A, snapWalkMins: 0 },
      null,
      "wasm",
    );

    const segments = [
      ...container.querySelectorAll<HTMLElement>(".journey-bar__segment"),
    ];
    expect(segments.map((seg) => seg.style.flexGrow)).toEqual(["14"]);

    card.dispose();
  });

  it("renders independent duration bars and spines for dual workplaces and backup routes", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const jubileeLeg: RouteLeg = {
      routeName: "Jubilee line to Stratford",
      mode: "tube",
      fromStop: "West Ham",
      toStop: "Canary Wharf",
      durationMins: 6,
      cancelRatePct: 1.5,
      p90DelayMins: 4,
    };
    const backups: Backups = {
      edgeMins: 360,
      workplaces: [
        {
          main: {
            mins: 24,
            dayMins: 28,
            legs: [VICTORIA_LEG],
            stationName: "Victoria",
            walkMins: 4,
            accessMode: "walk",
            officeStationName: "King's Cross St. Pancras",
            officeWalkMins: 2,
            leaveArriveMins: [516, 540],
          },
          backups: [
            {
              service: "Victoria line",
              lossMins: 8,
              mins: 32,
              dayMins: 32,
              legs: [DISTRICT_LEG],
              stationName: "Richmond",
              walkMins: 6,
              accessMode: "walk",
              officeStationName: "Victoria",
              officeWalkMins: 3,
              leaveArriveMins: [508, 540],
            },
          ],
        },
        {
          main: {
            mins: 14,
            dayMins: 18,
            legs: [jubileeLeg],
            stationName: "West Ham",
            walkMins: 5,
            accessMode: "walk",
            officeStationName: "Canary Wharf",
            officeWalkMins: 3,
            leaveArriveMins: [526, 540],
          },
          backups: [],
        },
      ],
    };

    card.change({ backups });
    card.render(
      makeExplanation({
        pinAStationName: "Richmond",
        pinAWalkMins: 6,
        pinBStationName: "West Ham",
        pinBWalkMins: 5,
        pinBLegs: [jubileeLeg],
      }),
      "p90",
      "morning",
      PIN_A,
      PIN_B,
      "wasm",
    );

    const journeyBars = container.querySelectorAll(
      '[data-section="journey"] .journey-bar',
    );
    expect(journeyBars).toHaveLength(2);

    const backupBar = container.querySelector(
      '[data-section="backups"] .backup .journey-bar',
    );
    expect(backupBar).not.toBeNull();
    expect(
      container.querySelector('[data-section="backups"] .backup .leg-item__dot--transit'),
    ).not.toBeNull();

    card.dispose();
  });

  it("keeps timeline CSS scoped in areaDetails.css without tiny font sizes", async () => {
    const nodePathModule = "node:path";
    const nodeUrlModule = "node:url";
    const { dirname, resolve } = (await import(nodePathModule)) as {
      dirname(path: string): string;
      resolve(...segments: string[]): string;
    };
    const { fileURLToPath } = (await import(nodeUrlModule)) as {
      fileURLToPath(url: string): string;
    };
    const cssPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../src/ui/areaDetails/areaDetails.css",
    );
    const css = await readStylesCss(cssPath);
    expect(css).toContain(".inspector-card .journey-bar");
    expect(css).toContain(".inspector-card .journey-bar__segment--walk");
    expect(css).toContain(".inspector-card .leg-item__track");
    expect(css).toContain(".inspector-card .leg-item__line--transit");
    expect(css).toContain(".inspector-card .leg-item__line--walk");
    expect(css).toContain("@media (max-width: 768px)");
    const walkToken = css.match(/--spine-walk:\s*(#[0-9a-fA-F]{6})\b/);
    expect(walkToken?.[1]?.toLowerCase()).toBe(WALK_COLOUR);
    expect(css).toMatch(/\.journey-bar__segment--walk\s*\{[^}]*var\(--spine-walk\)/);
    expect(css).toMatch(/\.inspector-card \.journey-bar\s*\{[^}]*min-height:\s*7px/);
    expect(css).toMatch(/\.inspector-card \.backup \.journey-bar\s*\{[^}]*min-height:\s*5px/);
    expect(css).toMatch(/\.inspector-card \.leg-item__dot\s*\{[^}]*min-height:\s*var\(--spine-dot-size\)/);
    const smallFonts = [...css.matchAll(/font-size:\s*([\d.]+)rem/g)].filter(
      ([, rem]) => Number(rem) < 0.75,
    );
    expect(smallFonts).toEqual([]);
  });
});
