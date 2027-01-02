// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getModeTagClass } from "../src/ui/modeTag";
import {
  TUBE_LINE_SLUGS,
  getTubeLineSlug,
  type TubeLineSlug,
} from "../src/ui/tubeLines";
import { airConditioningNote } from "../src/ui/airConditioning";
import { crowdingNote } from "../src/ui/crowding";
import { lineNote, notes } from "../src/ui/figureInfo";
import { floodNote, noiseNote } from "../src/ui/noiseFlood";
import {
  buildTflStatusSnapshot,
  parseTflStatusResponse,
} from "../src/ui/tflStatus";
import type { RentTrend } from "../src/worker/rentTrends";
import type {
  HexExplanation,
  NearestPlaces,
  ResolvedPin,
  RouteLeg,
  TransitMode,
} from "../src/worker/types";
import { TestCard as HexInspectorCard, readFact, readNote } from "./areaCard";
import { installPopovers, removePopovers } from "./popovers";
import { presetTimes, tripLine } from "./quickTripTimes";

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

function makeExplanation(
  overrides: Partial<HexExplanation> = {},
): HexExplanation {
  return {
    h3Index: "89194ad1683ffff",
    bestStationName: "Hatfield",
    walkMins: 7,
    accessMode: "walk",
    pinAAccessMode: "walk",
    scheduledMins: 32,
    p50Mins: 35,
    p90Mins: 44,
    medianRentGbp: 1850,
    medianRent1BedGbp: 1450,
    medianRent2BedGbp: 1950,
    medianRent3BedGbp: 2500,
    medianPriceKGbp: 420,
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

describe("HexInspectorCard access mode copy", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders cycling header and timeline labels for outbound and homebound single-pin routes", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const exp = makeExplanation({
      accessMode: "cycle",
      pinAAccessMode: "cycle",
      walkMins: 6,
    });

    card.render(exp, "p90", "morning", PIN_A, null, "wasm");
    expect(container.querySelector(".inspector-card__meta")?.textContent).toContain(
      "6 min cycle to station",
    );
    const morningRows = Array.from(container.querySelectorAll(".leg-item")).map(
      (node) => node.textContent ?? "",
    );
    expect(morningRows[0]).toContain("Cycle to Hatfield");
    expect(morningRows[0]).toContain("6 min");
    expect(morningRows[0]).not.toContain("Cycle 6 min");
    expect(morningRows.at(-1)).toContain("Walk to King's Cross");

    card.render(exp, "p90", "evening", PIN_A, null, "wasm");
    expect(container.querySelector(".inspector-card__meta")?.textContent).toContain(
      "6 min cycle home",
    );
    const eveningRows = Array.from(container.querySelectorAll(".leg-item")).map(
      (node) => node.textContent ?? "",
    );
    expect(eveningRows[0]).toContain("Walk to King's Cross St. Pancras");
    expect(eveningRows.at(-1)).toContain("Cycle home from Hatfield");
    expect(eveningRows.at(-1)).not.toContain("Cycle 6 min");

  });

  it("says what a drive includes and leaves out, in both directions", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const drive = { accessMode: "drive", pinAAccessMode: "drive" } as const;
    const exp = makeExplanation({ ...drive, walkMins: 11 });
    const rows = () =>
      [...container.querySelectorAll(".leg-item")].map((row) => row.textContent);
    const left = "Leaves out traffic on the day and whether the car park is full.";
    card.render(exp, "p90", "morning", PIN_A, null, "wasm");
    expect(rows()[0]).toBe(
      `Drive to Hatfield11 minIncludes 5 min to park and walk in. ${left}`,
    );
    card.render(exp, "p90", "evening", PIN_A, null, "wasm");
    expect(rows().at(-1)).toBe(
      `Drive home from Hatfield11 minIncludes 5 min to walk to the car. ${left}`,
    );
  });

  it("compares a high-speed route with the normal one", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const line = () => container.querySelector(".normal-route")?.textContent;
    const exp = makeExplanation();
    card.render(exp, "p90", "morning", PIN_A, null, "wasm");
    expect(line()).toBeUndefined();
    const normalRoute = { mins: 41, legs: [], walkMins: 41 };
    card.render({ ...exp, normalRoute }, "p90", "morning", PIN_A, null, "wasm");
    expect(line()).toBe("Without high-speed trains: 41 min, travel \u00a30/mo");
  });

  it("keeps walk access labels unchanged for outbound, homebound, and direct walk-only routes", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const walkExp = makeExplanation({
      accessMode: "walk",
      pinAAccessMode: "walk",
      walkMins: 9,
    });

    card.render(walkExp, "p90", "morning", PIN_A, null, "wasm");
    expect(container.querySelector(".inspector-card__meta")?.textContent).toContain(
      "9 min walk to station",
    );
    expect(container.querySelector(".leg-item")?.textContent).toContain(
      "Walk to Hatfield",
    );

    card.render(walkExp, "p90", "evening", PIN_A, null, "wasm");
    expect(container.querySelector(".inspector-card__meta")?.textContent).toContain(
      "9 min walk home",
    );
    const eveningRows = Array.from(container.querySelectorAll(".leg-item")).map(
      (node) => node.textContent ?? "",
    );
    expect(eveningRows.at(-1)).toContain("Walk home from Hatfield");

    const directWalkExp = makeExplanation({
      bestStationName: "King's Cross",
      walkMins: 12,
      directWalkMins: 12,
      accessMode: "walk",
      pinAAccessMode: "walk",
      legs: [],
    });
    card.render(directWalkExp, "p90", "morning", PIN_A, null, "wasm");
    expect(container.querySelector(".inspector-card__meta")?.textContent).toContain(
      "12 min direct walk",
    );
    expect(container.querySelector(".leg-item")?.textContent).toContain(
      "Walk directly to King's Cross",
    );
  });

  it("ends each walk at the office once a preset has a walk to it", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const office = { ...PIN_A, officeWalkMins: 6, snapWalkMins: 6 };
    const texts = (selector: string) =>
      [...container.querySelectorAll(selector)].map((node) => node.textContent);
    const onFoot = { walkMins: 18, directWalkMins: 18, legs: [] };
    for (const [trip, walk, alternative] of [
      ["morning", "Walk directly to your office", "to your office"],
      ["evening", "Walk directly home from your office", "from your office"],
    ] as const) {
      card.render(makeExplanation(onFoot), "p90", trip, office, null, "wasm");
      expect(texts(".leg-item")).toEqual([expect.stringContaining(walk)]);
      card.render(
        makeExplanation({ directWalkMins: 33 }),
        ...(["p90", trip, office, null, "wasm"] as const),
      );
      expect(texts(".walk-alternative")).toEqual([
        `Walk-only alternative: about 33 min directly ${alternative} (no rail delay risk).`,
      ]);
      if (trip === "morning") {
        expect(texts(".leg-item").at(-1)).toContain("Walk to your office");
      }
    }
  });

  it("renders Pin A and Pin B access modes independently in couple overlap mode", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const coupleExp = makeExplanation({
      bestStationName: "Stratford",
      walkMins: 5,
      accessMode: "cycle",
      pinAStationName: "Stratford",
      pinAWalkMins: 5,
      pinAAccessMode: "cycle",
      pinBStationName: "West Ham",
      pinBWalkMins: 11,
      pinBAccessMode: "walk",
      pinBLegs: [
        {
          routeName: "Jubilee Line",
          mode: "tube",
          fromStop: "West Ham",
          toStop: "Canary Wharf",
          durationMins: 6,
          cancelRatePct: 1.5,
          p90DelayMins: 4,
        },
      ],
    });

    card.render(coupleExp, "p90", "morning", PIN_A, PIN_B, "wasm");
    expect(container.querySelector(".inspector-card__meta")?.textContent).toContain(
      "5 min cycle to station",
    );

    const sections = Array.from(
      container.querySelectorAll("section.inspector-section"),
    );
    const pinASection = sections.find((s) =>
      s.querySelector("h5")?.textContent?.includes("Workplace A"),
    )!;
    const pinBSection = sections.find((s) =>
      s.querySelector("h5")?.textContent?.includes("Workplace B"),
    )!;

    expect(pinASection.querySelector(".leg-item")?.textContent).toContain(
      "Cycle to Stratford",
    );
    expect(pinBSection.querySelector(".leg-item")?.textContent).toContain(
      "Walk to West Ham",
    );
    expect(pinBSection.textContent).not.toContain("Cycle");

    // Verify homebound reverses labels independently too.
    card.render(coupleExp, "p90", "evening", PIN_A, PIN_B, "wasm");
    expect(container.querySelector(".inspector-card__meta")?.textContent).toContain(
      "5 min cycle home",
    );
    const eveningSections = Array.from(
      container.querySelectorAll("section.inspector-section"),
    );
    const pinAEveningRows = Array.from(
      eveningSections
        .find((s) => s.querySelector("h5")?.textContent?.includes("Workplace A"))!
        .querySelectorAll(".leg-item"),
    );
    const pinBEveningRows = Array.from(
      eveningSections
        .find((s) => s.querySelector("h5")?.textContent?.includes("Workplace B"))!
        .querySelectorAll(".leg-item"),
    );
    expect(pinAEveningRows.at(-1)?.textContent).toContain(
      "Cycle home from Stratford",
    );
    expect(pinBEveningRows.at(-1)?.textContent).toContain(
      "Walk home from West Ham",
    );
  });
});

describe("HexInspectorCard sold-price sample metadata", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  const oct14Days = Date.UTC(2026, 9, 14) / 86_400_000;

  it("renders sample count and last sold date under Typical Sold Price when present", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const exp = makeExplanation({
      medianPriceKGbp: 540,
      priceSalesCount: 14,
      lastSoldDays: oct14Days,
    });

    card.render(exp, "p90", "morning", PIN_A, null, "wasm");
    const metrics = container.querySelectorAll(".housing-metric");
    expect(metrics).toHaveLength(2);
    expect(metrics[0]?.querySelector(".housing-metric__meta")).toBeNull();

    const priceBox = metrics[1]!;
    const meta = priceBox.querySelector(".housing-metric__meta");
    expect(meta?.textContent).toBe("14 sales \u00b7 last 14 Oct 2026");
    expect(priceBox.lastElementChild).toBe(meta);
  });

  it("renders count-only and date-only variants when one field is absent", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});

    card.render(
      makeExplanation({ medianPriceKGbp: 540, priceSalesCount: 1 }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    expect(container.querySelector(".housing-metric__meta")?.textContent).toBe(
      "1 sale",
    );

    card.render(
      makeExplanation({ medianPriceKGbp: 540, lastSoldDays: oct14Days }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    expect(container.querySelector(".housing-metric__meta")?.textContent).toBe(
      "Last sold 14 Oct 2026",
    );
  });

  it("omits .housing-metric__meta when sample metadata is absent or medianPriceKGbp is 0 or non-finite", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});

    card.render(
      makeExplanation({ medianPriceKGbp: 540 }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    expect(container.querySelector(".housing-metric__meta")).toBeNull();

    card.render(
      makeExplanation({
        medianPriceKGbp: 0,
        priceSalesCount: 14,
        lastSoldDays: oct14Days,
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    expect(container.querySelector(".housing-metric__meta")).toBeNull();

    card.render(
      makeExplanation({
        medianPriceKGbp: Number.POSITIVE_INFINITY,
        priceSalesCount: 14,
        lastSoldDays: oct14Days,
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    expect(container.querySelector(".housing-metric__meta")).toBeNull();
  });

  it("aligns housing metric rows across columns with CSS Grid subgrid", async () => {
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
    const stylesPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../src/styles.css",
    );
    const stylesCss = readFileSync(stylesPath, "utf8");

    const housingBlock = stylesCss.match(
      /(?:^|\n)\.inspector-housing\s*\{([^}]*)\}/,
    );
    expect(housingBlock).not.toBeNull();
    expect(housingBlock?.[1]).toMatch(/\bdisplay\s*:\s*grid\b/);
    expect(housingBlock?.[1]).toMatch(/\brow-gap\s*:\s*0\b/);

    const metricBlock = stylesCss.match(
      /(?:^|\n)\.housing-metric\s*\{([^}]*)\}/,
    );
    expect(metricBlock).not.toBeNull();
    expect(metricBlock?.[1]).toMatch(/\bdisplay\s*:\s*grid\b/);
    expect(metricBlock?.[1]).toMatch(/\bgrid-template-rows\s*:\s*subgrid\b/);
    expect(metricBlock?.[1]).toMatch(/\bgrid-row\s*:\s*span\s+3\b/);
  });

  it("uses the short name, and says that the walk is to a bus stop", () => {
    const onSetHome = vi.fn();
    const root = document.createElement("aside");
    const args = [undefined, undefined, { onSetHome }] as const;
    const card = new HexInspectorCard(root, () => {}, ...args);
    const details = makeExplanation({ bestStationName: "Goodge Street Station (Bus)" });
    card.change({ areaName: "Goodge Street" });
    card.render(details, "p90", "morning", PIN_A, null, "wasm");
    expect(root.querySelector("h2")!.textContent).toBe("Goodge Street");
    expect(root.querySelector(".inspector-card__meta")!.textContent).toContain(
      `${details.walkMins} min walk to the bus stop`,
    );
    // The steps still name the stop itself.
    expect(root.querySelector(".leg-item")!.textContent).toContain(
      "Walk to Goodge Street Station (Bus)",
    );
    root.querySelector<HTMLButtonElement>(".home-link--set")!.click();
    expect(onSetHome).toHaveBeenCalledWith(details.h3Index, "Goodge Street");
  });

  it("renders a bus route leg with the .mode-tag--bus badge and preserves bus stop names", async () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const exp = makeExplanation({
      bestStationName: "Dalston Junction (Bus)",
      walkMins: 3,
      legs: [
        {
          routeName: "Bus 38",
          mode: "bus",
          fromStop: "Dalston Junction (Bus)",
          toStop: "Angel (Bus)",
          durationMins: 14,
          cancelRatePct: 2.0,
          p90DelayMins: 6.5,
        },
      ],
    });

    card.render(exp, "p90", "morning", PIN_A, null, "wasm");
    expect(container.querySelector(".inspector-card__title")?.textContent).toBe(
      "Dalston Junction",
    );

    const busTag = container.querySelector(".mode-tag--bus");
    expect(busTag).not.toBeNull();
    // The drawing is called "Bus", for screen readers.
    expect(busTag?.textContent).toBe("Bus38");

    const legRows = Array.from(container.querySelectorAll(".leg-item")).map(
      (node) => node.textContent ?? "",
    );
    expect(legRows[0]).toContain("Walk to Dalston Junction (Bus)");
    expect(legRows[1]).toContain("Bus3814 min");
    expect(legRows[1]).toContain("Dalston Junction \u2192 Angel");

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
    const stylesPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../src/styles.css",
    );
    const stylesCss = readFileSync(stylesPath, "utf8");
    expect(stylesCss).toMatch(/\.mode-tag--bus\s*\{[^}]*color\s*:\s*#c62828/i);
  });

  it("shows the walk added to a preset as a walk to the office", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const pin = { ...PIN_A, officeWalkMins: 6, snapWalkMins: 6 };
    const show = (exp: HexExplanation, trip: "morning" | "evening") => {
      card.render(exp, "p90", trip, pin, null, "wasm");
      return [...container.querySelectorAll(".leg-item--walk")].map(
        ({ textContent }) => textContent,
      );
    };
    expect(show(makeExplanation(), "morning").at(-1)).toBe(
      "Walk to your office6 min",
    );
    expect(show(makeExplanation(), "evening")[0]).toBe(
      "Walk to King's Cross St. Pancras6 min",
    );
  });

  it("uses the winning target office station and walk time when a non-hub pin's bus stop wins", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const customOfficePin: ResolvedPin = {
      lng: -0.025,
      lat: 51.506,
      label: "Custom Office",
      snappedStationId: "0",
      snappedStationName: "Canary Wharf",
      snapWalkMins: 8,
    };
    const busWinnerExp = makeExplanation({
      bestStationName: "Poplar (Bus)",
      walkMins: 3,
      pinAStationName: "Poplar (Bus)",
      pinAWalkMins: 3,
      pinAOfficeStationName: "Westferry Road (Bus)",
      pinAOfficeWalkMins: 2,
      legs: [
        {
          routeName: "Bus 135",
          mode: "bus",
          fromStop: "Poplar (Bus)",
          toStop: "Westferry Road (Bus)",
          durationMins: 15,
          cancelRatePct: 1.5,
          p90DelayMins: 4,
        },
      ],
    });

    // Morning outbound: office walk uses winning bus target's 2 min, not rail's 8 min.
    card.render(busWinnerExp, "p90", "morning", customOfficePin, null, "wasm");
    const morningRows = Array.from(container.querySelectorAll(".leg-item")).map(
      (node) => node.textContent ?? "",
    );
    expect(morningRows.at(-1)).toContain("Walk to Custom Office");
    expect(morningRows.at(-1)).toContain("2 min");
    expect(morningRows.at(-1)).not.toContain("8 min");

    // Evening homebound: office walk starts toward winning bus stop (2 min), not Canary Wharf (8 min).
    card.render(busWinnerExp, "p90", "evening", customOfficePin, null, "wasm");
    const eveningRows = Array.from(container.querySelectorAll(".leg-item")).map(
      (node) => node.textContent ?? "",
    );
    expect(eveningRows[0]).toContain("Walk to Westferry Road (Bus)");
    expect(eveningRows[0]).toContain("2 min");
    expect(eveningRows[0]).not.toContain("Canary Wharf");
    expect(eveningRows[0]).not.toContain("8 min");

    // Couple mode: Pin B also uses pinBOfficeStationName / pinBOfficeWalkMins.
    const coupleBusExp = makeExplanation({
      bestStationName: "Poplar (Bus)",
      walkMins: 3,
      pinAStationName: "Hatfield",
      pinAWalkMins: 7,
      pinAOfficeStationName: "King's Cross St. Pancras",
      pinAOfficeWalkMins: 2,
      pinBStationName: "Poplar (Bus)",
      pinBWalkMins: 3,
      pinBOfficeStationName: "Westferry Road (Bus)",
      pinBOfficeWalkMins: 2,
      pinBLegs: [
        {
          routeName: "Bus 135",
          mode: "bus",
          fromStop: "Poplar (Bus)",
          toStop: "Westferry Road (Bus)",
          durationMins: 15,
          cancelRatePct: 1.5,
          p90DelayMins: 4,
        },
      ],
    });
    card.render(
      coupleBusExp,
      "p90",
      "morning",
      PIN_A,
      customOfficePin,
      "wasm",
    );
    const morningPinB = Array.from(
      container.querySelectorAll("section.inspector-section"),
    ).find((s) => s.querySelector("h5")?.textContent?.includes("Workplace B"))!;
    const morningPinBRows = Array.from(
      morningPinB.querySelectorAll(".leg-item"),
    ).map((node) => node.textContent ?? "");
    expect(morningPinBRows.at(-1)).toContain("Walk to Custom Office");
    expect(morningPinBRows.at(-1)).toContain("2 min");
    expect(morningPinBRows.at(-1)).not.toContain("8 min");

    card.render(
      coupleBusExp,
      "p90",
      "evening",
      PIN_A,
      customOfficePin,
      "wasm",
    );
    const eveningPinB = Array.from(
      container.querySelectorAll("section.inspector-section"),
    ).find((s) => s.querySelector("h5")?.textContent?.includes("Workplace B"))!;
    const eveningPinBRows = Array.from(
      eveningPinB.querySelectorAll(".leg-item"),
    ).map((node) => node.textContent ?? "");
    expect(eveningPinBRows[0]).toContain("Walk to Westferry Road (Bus)");
    expect(eveningPinBRows[0]).toContain("2 min");
    expect(eveningPinBRows[0]).not.toContain("Canary Wharf");
    expect(eveningPinBRows[0]).not.toContain("8 min");
  });
});

describe("HexInspectorCard Tube line mode pill colours", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  const lineCases: ReadonlyArray<readonly [string, TubeLineSlug]> = [
    ["Bakerloo line to Elephant & Castle", "bakerloo"],
    ["Central line to Epping", "central"],
    ["Circle line to Edgware Road", "circle"],
    ["Circle & H&C lines", "circle"],
    ["District line to Upminster", "district"],
    ["Hammersmith & City line to Barking", "hammersmith-city"],
    ["Hammersmith and City line", "hammersmith-city"],
    ["Jubilee line to Stratford", "jubilee"],
    ["Metropolitan line to Aldgate", "metropolitan"],
    ["Northern line to Morden", "northern"],
    ["Piccadilly line to Cockfosters", "piccadilly"],
    ["Victoria line to Brixton", "victoria"],
    ["  victoria  ", "victoria"],
    ["Waterloo & City line to Bank", "waterloo-city"],
    ["Waterloo and City line", "waterloo-city"],
  ];

  it("applies the matching mode-tag--tube-<slug> class for all 11 Underground lines", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const coveredSlugs = new Set<TubeLineSlug>();

    for (const [routeName, expectedSlug] of lineCases) {
      coveredSlugs.add(expectedSlug);
      const exp = makeExplanation({
        legs: [
          {
            routeName,
            mode: "tube",
            fromStop: "Oxford Circus",
            toStop: "King's Cross St. Pancras",
            durationMins: 6,
            cancelRatePct: 1.2,
            p90DelayMins: 4,
          },
        ],
      });

      card.render(exp, "p90", "morning", PIN_A, null, "wasm");
      const tag = container.querySelector(".mode-tag");
      expect(tag, routeName).not.toBeNull();
      expect(tag?.querySelector("title")?.textContent).toBe("Tube");
      expect(tag?.lastChild?.textContent).toBe(routeName.split(" to ")[0]);
      expect(tag?.classList.contains("mode-tag--tube")).toBe(true);
      expect(
        tag?.classList.contains(`mode-tag--tube-${expectedSlug}`),
        `${routeName} should have mode-tag--tube-${expectedSlug}`,
      ).toBe(true);
    }

    expect(coveredSlugs.size).toBe(TUBE_LINE_SLUGS.length);
  });

  it("anchors line matching to the start so destination names never trigger false matches", () => {
    const trapCases: ReadonlyArray<
      readonly [string, TubeLineSlug, TubeLineSlug]
    > = [
      ["Bakerloo line to Waterloo", "bakerloo", "waterloo-city"],
      ["Circle line to Hammersmith", "circle", "hammersmith-city"],
      ["District line to Victoria", "district", "victoria"],
      // Destinations matching earlier TUBE_LINE_PATTERNS entries fail this
      // rendered check directly if the start anchor is removed.
      ["Victoria line to Central", "victoria", "central"],
      ["Piccadilly line to Bakerloo", "piccadilly", "bakerloo"],
    ];

    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});

    for (const [routeName, expectedSlug, wrongSlug] of trapCases) {
      const exp = makeExplanation({
        legs: [
          {
            routeName,
            mode: "tube",
            fromStop: "Start",
            toStop: "End",
            durationMins: 10,
            cancelRatePct: 1.5,
            p90DelayMins: 5,
          },
        ],
      });

      card.render(exp, "p90", "morning", PIN_A, null, "wasm");
      const tag = container.querySelector(".mode-tag");
      expect(tag?.classList.contains(`mode-tag--tube-${expectedSlug}`)).toBe(
        true,
      );
      expect(tag?.classList.contains(`mode-tag--tube-${wrongSlug}`)).toBe(
        false,
      );
    }

    // Word boundary check prevents prefix collisions like "Victorian".
    expect(getTubeLineSlug("Victorian line")).toBeNull();
    expect(getTubeLineSlug("Line to Victoria")).toBeNull();
  });

  it("falls back to plain mode-tag--tube for unrecognised Underground route names", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const exp = makeExplanation({
      legs: [
        {
          routeName: "Night Underground Shuttle",
          mode: "tube",
          fromStop: "Station A",
          toStop: "Station B",
          durationMins: 8,
          cancelRatePct: 2.0,
          p90DelayMins: 6,
        },
      ],
    });

    card.render(exp, "p90", "morning", PIN_A, null, "wasm");
    const tag = container.querySelector(".mode-tag");
    expect(tag).not.toBeNull();
    expect(Array.from(tag!.classList)).toEqual(["mode-tag", "mode-tag--tube"]);
  });

  it("never adds a mode-tag--tube-* class to non-tube transit modes", () => {
    const nonTubeCases: ReadonlyArray<readonly [TransitMode, string]> = [
      ["bus", "Victoria Express"],
      ["bus", "Central Bus"],
      ["national_rail", "Northern Rail to Leeds"],
      ["elizabeth", "Central London Elizabeth line"],
      ["overground", "District Overground"],
      ["dlr", "Bank DLR"],
    ];

    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});

    for (const [mode, routeName] of nonTubeCases) {
      const exp = makeExplanation({
        legs: [
          {
            routeName,
            mode,
            fromStop: "Stop A",
            toStop: "Stop B",
            durationMins: 12,
            cancelRatePct: 1.8,
            p90DelayMins: 5,
          },
        ],
      });

      card.render(exp, "p90", "morning", PIN_A, null, "wasm");
      const tag = container.querySelector(".mode-tag");
      expect(tag).not.toBeNull();
      const classes = Array.from(tag!.classList);
      expect(classes.slice(0, 2)).toEqual(["mode-tag", `mode-tag--${mode}`]);
      expect(classes.some((c) => c.startsWith("mode-tag--tube-"))).toBe(false);
    }
  });

  it("gives every line and train company a readable colour of its own", async () => {
    type Rgb = readonly [number, number, number];
    const relativeLuminance = ([r, g, b]: Rgb): number => {
      const linearise = (channel: number): number => {
        const srgb = channel / 255;
        return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
      };
      return (
        0.2126 * linearise(r) + 0.7152 * linearise(g) + 0.0722 * linearise(b)
      );
    };
    const contrastRatio = (fg: Rgb, bg: Rgb): number => {
      const l1 = relativeLuminance(fg);
      const l2 = relativeLuminance(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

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
    const stylesPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../src/styles.css",
    );
    const stylesCss = readFileSync(stylesPath, "utf8");

    // Every company in the timetable or the list of trains with air conditioning.
    const companies = [
      ...["c2c", "Chiltern", "CrossCountry", "EMR", "Gatwick Express"],
      ...["Great Northern", "Great Western Railway", "Greater Anglia"],
      ...["Heathrow Express", "London Northwestern", "South Western Railway"],
      ...["Southeastern High Speed", "Southern", "Thameslink"],
    ];
    const labels = [
      ...TUBE_LINE_SLUGS.map((slug) => ["tube", `mode-tag--tube-${slug}`]),
      ...["Liberty", "Lioness", "Mildmay", "Suffragette", "Weaver", "Windrush"]
        .map((name) => [
          "overground",
          getModeTagClass("overground", `${name} to Bank`).split(" ").at(-1)!,
        ]),
      ...companies.map((name) => [
        "national_rail",
        getModeTagClass("national_rail", `${name} to Bank`).split(" ").at(-1)!,
      ]),
    ];
    const colours = new Set<string>();
    for (const [mode, label] of labels) {
      const baseIdx = stylesCss.search(
        new RegExp(`(?:^|\\n)\\.mode-tag--${mode}\\s*\\{`),
      );
      expect(baseIdx).toBeGreaterThan(-1);
      const rulePattern = new RegExp(
        `(?:^|\\n)\\.${label}\\s*\\{([^}]*)\\}`,
      );
      const match = stylesCss.match(rulePattern);
      expect(
        match,
        `Missing CSS rule for .${label}`,
      ).not.toBeNull();
      expect(match!.index).toBeGreaterThan(baseIdx);

      const declarations = match![1] ?? "";
      const bgMatch = declarations.match(
        /\bbackground\s*:\s*rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d*\.?\d+)\s*\)/,
      );
      expect(
        bgMatch,
        `Missing rgba() background for .${label}`,
      ).not.toBeNull();
      const fgMatch = declarations.match(/\bcolor\s*:\s*#([0-9a-fA-F]{6})\b/);
      expect(
        fgMatch,
        `Missing #rrggbb color for .${label}`,
      ).not.toBeNull();

      colours.add(`${bgMatch![0]} ${fgMatch![0]}`);
      const [, rStr, gStr, bStr, aStr] = bgMatch!;
      const alpha = Number(aStr);
      expect(
        alpha,
        `Invalid alpha for .${label}`,
      ).toBeGreaterThanOrEqual(0);
      expect(
        alpha,
        `Invalid alpha for .${label}`,
      ).toBeLessThanOrEqual(1);

      // Composite translucent tint over the #ffffff .leg-item card surface.
      const bg: Rgb = [
        Number(rStr) * alpha + 255 * (1 - alpha),
        Number(gStr) * alpha + 255 * (1 - alpha),
        Number(bStr) * alpha + 255 * (1 - alpha),
      ];
      const hex = fgMatch![1]!;
      const fg: Rgb = [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
      ];
      const ratio = contrastRatio(fg, bg);
      expect(
        ratio,
        `.${label} contrast ratio ${ratio.toFixed(2)}:1 is below WCAG AA 4.5:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }
    expect(colours.size).toBe(labels.length);
    // Other labels are in capitals, but the company writes its name like this.
    expect(stylesCss).toMatch(
      /\.mode-tag--national_rail-c2c\s*\{[^}]*text-transform:\s*none/,
    );
  });

  it("marks each ride with its drawing and its company's colour", () => {
    const root = document.createElement("aside");
    const leg = makeExplanation().legs[0]!;
    const rides: ReadonlyArray<readonly [TransitMode, string]> = [
      ["national_rail", "Southeastern High Speed to St Pancras"],
      ["tube", "Victoria line to Brixton"],
      ["bus", "73 to Oxford Circus"],
      ["elizabeth", "Elizabeth line to Abbey Wood"],
      ["overground", "Mildmay to Stratford"],
      ["dlr", "DLR to Bank"],
      ["tram", "Tram to Wimbledon"],
      ["river_bus", "RB1 to Greenwich"],
    ];
    new HexInspectorCard(root, () => {}).render(
      makeExplanation({
        legs: rides.map(([mode, routeName]) => ({ ...leg, mode, routeName })),
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    const tags = [...root.querySelectorAll(".mode-tag")];
    expect(tags[0]!.className).toContain("mode-tag--national_rail-southeastern");
    const drawings = tags.map((tag) => tag.querySelector("svg")?.innerHTML);
    expect(drawings.every(Boolean)).toBe(true);
    expect(new Set(drawings).size).toBe(rides.length);
    // The print styles would flatten a rectangle to nothing.
    expect(root.querySelector(".mode-tag rect")).toBeNull();
    // Each label is the line's name, and its drawing says what kind it is.
    expect(tags.map((tag) => tag.lastChild!.textContent)).toEqual([
      ...["Southeastern High Speed", "Victoria line", "73", "Elizabeth line"],
      ...["Mildmay line", "DLR", "Tram", "RB1"],
    ]);
    expect(
      tags.map((tag) => tag.querySelector("title")?.textContent ?? null),
    ).toEqual([
      ...["National Rail", "Tube", "Bus", null],
      ...["Overground", null, null, "River Bus"],
    ]);
    expect(
      root.querySelector('[data-section="journey"] > summary')!.textContent,
    ).toContain(
      "Southeastern, then Victoria line, then Bus, then Elizabeth line, then Mildmay line",
    );
  });
});

describe("HexInspectorCard Residential Crime summary", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  const sampleCrime = {
    residentialRatePer1k: 54.2,
    totalRatePer1k: 64.8,
    violenceRatePer1k: 21.4,
    asbOrderRatePer1k: 18.1,
    burglaryRobberyRatePer1k: 7.5,
    vehicleRatePer1k: 7.2,
    percentileRank: 42,
    highFootfall: false,
    monthsCovered: 12,
    latestYearMonth: 2026 * 12 + 9,
  };

  it("renders rate, percentile pill, live period meta, 4-category breakdown, and total sub-text", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});

    card.render(
      makeExplanation({ crime: sampleCrime }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );

    const crimeEl = container.querySelector('[data-section="crime"]')!;
    expect(crimeEl.querySelector("summary")?.textContent).toBe(
      "CrimeAbove 41% of London",
    );
    expect(crimeEl.querySelector(".inspector-crime__period")?.textContent).toBe(
      "12 months to Oct 2026",
    );
    expect(crimeEl.querySelector(".inspector-crime__rate")?.textContent).toBe(
      "54.2 per 1,000 residents",
    );
    expect(crimeEl.querySelector(".inspector-crime__pct")?.textContent).toBe(
      "Above 41% of London",
    );
    expect(
      crimeEl.querySelector(".inspector-crime__breakdown")?.textContent,
    ).toBe(
      "Violence 21.4 \u00b7 Antisocial behaviour & public order 18.1 \u00b7 Burglary & robbery 7.5 \u00b7 Vehicle 7.2",
    );
    expect(crimeEl.querySelector(".inspector-crime__total")?.textContent).toBe(
      "All crime, including theft: 64.8 per 1,000",
    );
    expect(crimeEl.querySelector(".inspector-crime__caveat")).toBeNull();
  });

  it("shows Illustrative period in demo mode, renders highFootfall caveat, and words every rank correctly", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});

    for (const [rank, expected] of [
      [1, "Lowest 1% in London"],
      [2, "Above 1% of London"],
      [3, "Above 2% of London"],
      [11, "Above 10% of London"],
      [12, "Above 11% of London"],
      [13, "Above 12% of London"],
      [21, "Above 20% of London"],
      [98, "Above 97% of London"],
      [100, "Above 99% of London"],
    ] as const) {
      card.render(
        makeExplanation({
          crime: {
            ...sampleCrime,
            residentialRatePer1k: 152.0,
            totalRatePer1k: 152.0,
            percentileRank: rank,
            highFootfall: true,
          },
        }),
        "p90",
        "morning",
        PIN_A,
        null,
        "demo",
      );

      expect(
        container.querySelector(".inspector-crime__period")?.textContent,
      ).toBe("Illustrative");
      expect(
        container.querySelector(".inspector-crime__pct")?.textContent,
      ).toBe(expected);
      expect(container.querySelector(".inspector-crime__total")).toBeNull();
      expect(
        container.querySelector(".inspector-crime__caveat")?.textContent,
      ).toBe(
        "Busy area: visitors can make this rate look higher",
      );
    }
  });

  it("omits the Residential Crime section when explanation.crime is absent", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});

    card.render(makeExplanation(), "p90", "morning", PIN_A, null, "wasm");
    expect(container.querySelector(".inspector-crime")).toBeNull();
  });
});

describe("HexInspectorCard Compare pin button", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders + Compare, \u2713 Compare and a disabled Compare is full, with callbacks", () => {
    const container = document.createElement("aside");
    const toggled: string[] = [];
    const card = new HexInspectorCard(
      container,
      () => {},
      (hex) => toggled.push(hex),
    );
    const exp = makeExplanation();

    // Unpinned with capacity available.
    card.render(exp, "p90", "morning", PIN_A, null, "wasm", undefined, "1bed", {
      pinned: false,
      count: 1,
      max: 3,
    });
    const addBtn = container.querySelector<HTMLButtonElement>(
      ".inspector-card__compare",
    )!;
    expect(addBtn.textContent).toBe("+ Compare");
    expect(addBtn.disabled).toBe(false);
    expect(addBtn.getAttribute("aria-pressed")).toBe("false");
    addBtn.click();
    expect(toggled).toEqual([exp.h3Index]);

    // Pinned state shows checkmark and unpins on click.
    card.render(exp, "p90", "morning", PIN_A, null, "wasm", undefined, "1bed", {
      pinned: true,
      count: 3,
      max: 3,
    });
    const pinnedBtn = container.querySelector<HTMLButtonElement>(
      ".inspector-card__compare",
    )!;
    expect(pinnedBtn.textContent).toBe("\u2713 Compare");
    expect(pinnedBtn.disabled).toBe(false);
    expect(pinnedBtn.classList.contains("is-pinned")).toBe(true);
    expect(pinnedBtn.getAttribute("aria-pressed")).toBe("true");
    pinnedBtn.click();
    expect(toggled).toEqual([exp.h3Index, exp.h3Index]);

    // When full, for another unpinned hex: disabled with explanatory tooltip.
    card.render(exp, "p90", "morning", PIN_A, null, "wasm", undefined, "1bed", {
      pinned: false,
      count: 3,
      max: 3,
    });
    const fullBtn = container.querySelector<HTMLButtonElement>(
      ".inspector-card__compare",
    )!;
    expect(fullBtn.textContent).toBe("Compare is full");
    expect(fullBtn.disabled).toBe(true);
    expect(fullBtn.title).toBe("Take an area out of Compare to add another");
    fullBtn.click();
    expect(toggled).toEqual([exp.h3Index, exp.h3Index]);

    // A phone that was sent five needs more than one taken out.
    card.render(exp, "p90", "morning", PIN_A, null, "wasm", undefined, "1bed", {
      pinned: false,
      count: 5,
      max: 3,
    });
    expect(
      container.querySelector<HTMLElement>(".inspector-card__compare")!.title,
    ).toBe("Take areas out of Compare to add another");
  });
});

describe("HexInspectorCard leg profile and Reliability Driver clarity", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders per-leg Line average figures", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const exp = makeExplanation({
      scheduledMins: 21,
      p50Mins: 24,
      p90Mins: 28,
      legs: [
        {
          routeName: "Metropolitan line",
          mode: "tube",
          fromStop: "Baker Street",
          toStop: "King's Cross St. Pancras",
          durationMins: 3,
          cancelRatePct: 4.5,
          p90DelayMins: 15,
        },
      ],
      degradationDriver: "Metropolitan line delays drive P90 risk.",
    });

    card.render(exp, "p90", "morning", PIN_A, null, "wasm");
    const metrics = container.querySelector<HTMLElement>(".leg-item__metrics")!;
    expect(metrics.textContent).toBe(
      "Line average: 4.5% cancelled \u00b7 15 min late on a bad day (P90)",
    );
    expect(metrics.querySelector("button")).toBeNull();
  });

  it("names the source of the delay figures once for each kind of leg", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});

    card.render(
      makeExplanation({
        scheduledMins: 34,
        p50Mins: 36,
        p90Mins: 42,
        legs: [
          {
            routeName: "Great Northern",
            mode: "national_rail",
            fromStop: "Hatfield",
            toStop: "Finsbury Park",
            durationMins: 18,
            cancelRatePct: 2.0,
            p90DelayMins: 6,
          },
          {
            routeName: "Bus 29",
            mode: "bus",
            fromStop: "Finsbury Park",
            toStop: "Camden Town",
            durationMins: 10,
            cancelRatePct: 3.5,
            p90DelayMins: 5,
          },
          {
            routeName: "DLR",
            mode: "dlr",
            fromStop: "Bank",
            toStop: "Cutty Sark",
            durationMins: 14,
            cancelRatePct: 1.0,
            p90DelayMins: 2,
          },
          {
            routeName: "Mildmay to Stratford",
            mode: "overground",
            fromStop: "Highbury & Islington",
            toStop: "Hackney Central",
            durationMins: 8,
            cancelRatePct: 5.5,
            p90DelayMins: 3,
          },
          {
            routeName: "Elizabeth line",
            mode: "elizabeth",
            fromStop: "Stratford",
            toStop: "Whitechapel",
            durationMins: 7,
            cancelRatePct: 4.0,
            p90DelayMins: 4,
          },
        ],
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );

    expect(
      container
        .querySelector('[data-section="journey"] .figure-info')
        ?.getAttribute("aria-description"),
    ).toContain(
      "averages for the whole operator at all times of day or the bus network or the whole line, so",
    );
    const labels = Array.from(
      container.querySelectorAll<HTMLElement>(".leg-item__metrics"),
    ).map((node) => node.textContent);
    expect(labels).toEqual([
      "Operator estimate: 2.0% cancelled \u00b7 6 min late on a bad day (P90)",
      "Line average: 3.5% cancelled \u00b7 5 min late on a bad day (P90)",
      "Line average: 1.0% cancelled \u00b7 2 min late on a bad day (P90)",
      "Line or operator estimate: 5.5% cancelled \u00b7 3 min late on a bad day (P90)",
      "Line or operator estimate: 4.0% cancelled \u00b7 4 min late on a bad day (P90)",
    ]);
  });

  it("appends cushioned-delay clarifying note only when single-pin weekday driver leg rounded P90 exceeds journey P90 spread", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});

    // +15m single-line P90 vs +7m journey P90 spread -> clarifying note shown.
    card.render(
      makeExplanation({
        scheduledMins: 21,
        p50Mins: 24,
        p90Mins: 28,
        legs: [
          {
            routeName: "Metropolitan line",
            mode: "tube",
            fromStop: "Baker Street",
            toStop: "King's Cross St. Pancras",
            durationMins: 3,
            cancelRatePct: 4.5,
            p90DelayMins: 15,
          },
        ],
        degradationDriver: "Metropolitan line delays drive P90 risk.",
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    expect(container.querySelector(".inspector-driver__note")?.textContent).toBe(
      "A bad day adds less to the whole journey (7 min) when other departures or routes can absorb one line's delays.",
    );

    // 5.4m line P90 rounds to 5m (<= +5m spread) -> suppressed.
    card.render(
      makeExplanation({
        scheduledMins: 20,
        p50Mins: 22,
        p90Mins: 25,
        legs: [
          {
            routeName: "Victoria line",
            mode: "tube",
            fromStop: "Brixton",
            toStop: "King's Cross St. Pancras",
            durationMins: 14,
            cancelRatePct: 1.4,
            p90DelayMins: 5.4,
          },
        ],
        degradationDriver: "Victoria line delays drive P90 risk.",
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    expect(container.querySelector(".inspector-driver__note")).toBeNull();

    // Direct walk only or null horizons -> suppressed.
    card.render(
      makeExplanation({
        scheduledMins: 12,
        p50Mins: 12,
        p90Mins: 12,
        walkMins: 12,
        directWalkMins: 12,
        legs: [],
        degradationDriver: "Direct walk to King's Cross.",
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    expect(container.querySelector(".inspector-driver__note")).toBeNull();

    card.render(
      makeExplanation({
        scheduledMins: null,
        p90Mins: null,
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    expect(container.querySelector(".inspector-driver__note")).toBeNull();
  });

  it("says why a journey has no P90, wherever the P90 would be", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const text = (times: Partial<HexExplanation>, trip: "morning" | "evening") => {
      card.render(makeExplanation(times), "p90", trip, PIN_A, null, "wasm");
      return container.textContent;
    };
    const late = text({ p90Mins: null }, "morning");
    expect(late).toContain("Too late to time");
    expect(late).toContain("A bad day (P90) is too late to time");
    expect(late).toContain(
      "Bad day (P90) has no time because it means reaching work over 45 minutes after your chosen time, or not at all.",
    );
    expect(text({ p50Mins: null, p90Mins: null }, "evening")).toContain(
      "Typical day (P50) and bad day (P90) have no time because even a typical day means getting home over 90 minutes later than planned, or not at all. The map leaves out trains that start late in the evening, so a later one may get you home.",
    );
    expect(late).not.toContain("late in the evening");
    // An area that no train serves has no late journey to explain.
    const none = { scheduledMins: null, p50Mins: null, p90Mins: null };
    for (const times of [{}, none]) {
      expect(text(times, "morning")).not.toMatch(/too late|no time because/i);
    }
  });

  it("says when to leave and arrive above each journey, if known", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const lines = (overrides: Partial<HexExplanation>, pinB = PIN_B) => {
      card.render(
        makeExplanation(overrides),
        "p90",
        "morning",
        PIN_A,
        pinB,
        "wasm",
      );
      return [...container.querySelectorAll(".leave-arrive")].map((line) => [
        line.textContent,
        line.nextElementSibling?.className,
      ]);
    };
    expect(
      lines({
        leaveArriveMins: [489, 523],
        pinBLeaveArriveMins: [475, 531],
        pinBLegs: makeExplanation().legs,
      }),
    ).toEqual([
      ["Leave 08:09, arrive 08:43 with no delays", "leg-list"],
      ["Leave 07:55, arrive 08:51 with no delays", "leg-list"],
    ]);
    expect(lines({ pinBLegs: makeExplanation().legs })).toEqual([]);
  });

  it("shows the cushioned-delay note when any displayed transit leg exceeds journey spread even if another leg is named as the reliability driver", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});

    // Journey spread is +7m, Great Northern driver leg has +5m P90, but Victoria line leg displays +12m P90.
    card.render(
      makeExplanation({
        scheduledMins: 20,
        p50Mins: 23,
        p90Mins: 27,
        legs: [
          {
            routeName: "Great Northern",
            mode: "national_rail",
            fromStop: "Hatfield",
            toStop: "Finsbury Park",
            durationMins: 14,
            cancelRatePct: 6.4,
            p90DelayMins: 5,
          },
          {
            routeName: "Victoria line",
            mode: "tube",
            fromStop: "Finsbury Park",
            toStop: "King's Cross St. Pancras",
            durationMins: 4,
            cancelRatePct: 1.5,
            p90DelayMins: 12,
          },
        ],
        degradationDriver: "Great Northern cancellations drive P90 risk.",
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    expect(container.querySelector(".inspector-driver__note")?.textContent).toBe(
      "A bad day adds less to the whole journey (7 min) when other departures or routes can absorb one line's delays.",
    );

    // Non-transit legs (mode undefined, no displayed line profile) do not trigger the note.
    card.render(
      makeExplanation({
        scheduledMins: 20,
        p50Mins: 23,
        p90Mins: 27,
        legs: [
          {
            routeName: "Great Northern",
            mode: "national_rail",
            fromStop: "Hatfield",
            toStop: "King's Cross St. Pancras",
            durationMins: 18,
            cancelRatePct: 6.4,
            p90DelayMins: 5,
          },
          {
            routeName: "Transfer walk",
            fromStop: "Platform A",
            toStop: "Platform B",
            durationMins: 2,
            cancelRatePct: 0,
            p90DelayMins: 15,
          },
        ],
        degradationDriver: "Great Northern cancellations drive P90 risk.",
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    expect(container.querySelector(".inspector-driver__note")).toBeNull();
  });

  it("suppresses the cushioned-delay note in dual-workplace mode even when governing line P90 exceeds spread", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});

    card.render(
      makeExplanation({
        scheduledMins: 24,
        p50Mins: 27,
        p90Mins: 30,
        legs: [
          {
            routeName: "Great Northern",
            mode: "national_rail",
            fromStop: "Hatfield",
            toStop: "King's Cross St. Pancras",
            durationMins: 20,
            cancelRatePct: 8.2,
            p90DelayMins: 18,
          },
        ],
        pinBLegs: [
          {
            routeName: "Jubilee line",
            mode: "tube",
            fromStop: "West Ham",
            toStop: "Canary Wharf",
            durationMins: 6,
            cancelRatePct: 1.5,
            p90DelayMins: 14,
          },
        ],
        degradationDriver:
          "The longer commute is for Canary Wharf. Jubilee line delays drive P90 risk.",
      }),
      "p90",
      "morning",
      PIN_A,
      PIN_B,
      "wasm",
    );
    expect(container.querySelector(".inspector-driver__note")).toBeNull();
  });

  it("restores keyboard focus to the Compare button across inspector re-renders", () => {
    const container = document.createElement("aside");
    document.body.append(container);
    let pinned = false;
    const exp = makeExplanation();
    const card = new HexInspectorCard(
      container,
      () => {},
      () => {
        pinned = !pinned;
        card.render(exp, "p90", "morning", PIN_A, null, "wasm", undefined, undefined, {
          pinned,
          count: pinned ? 1 : 0,
          max: 3,
        });
      },
    );

    card.render(exp, "p90", "morning", PIN_A, null, "wasm", undefined, undefined, {
      pinned: false,
      count: 0,
      max: 3,
    });
    const compareBtn = container.querySelector<HTMLButtonElement>(
      ".inspector-card__compare",
    )!;
    compareBtn.focus();
    compareBtn.click();

    const updatedBtn = container.querySelector<HTMLButtonElement>(
      ".inspector-card__compare",
    )!;
    expect(updatedBtn.textContent).toBe("\u2713 Compare");
    expect(document.activeElement).toBe(updatedBtn);
    expect(document.activeElement).not.toBe(document.body);

    // New figures leave a section's heading and its focus alone too.
    const heading = () =>
      container.querySelector<HTMLElement>(
        '[data-section="cost"] > .fold__summary',
      )!;
    const before = heading();
    before.focus();
    card.render(exp, "p90", "morning", PIN_A, null, "wasm");
    expect(heading()).toBe(before);
    expect(document.activeElement).toBe(before);

    // So does the bar that resizes the panel on phones.
    const bar = container.querySelector<HTMLElement>(".inspector-card__handle")!;
    bar.focus();
    card.render(exp, "p90", "morning", PIN_A, null, "wasm");
    expect(document.activeElement).toBe(bar);
    expect([...bar.parentElement!.children].map((el) => el.className)).toEqual([
      "inspector-card__handle",
      "inspector-card__header",
      "inspector-card__body",
    ]);
  });
});

describe("HexInspectorCard mobile bottom sheet swipe-to-dismiss", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  function makePointerEvent(
    type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
    clientY: number,
    clientX = 180,
    pointerId = 1,
  ): PointerEvent {
    return new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX,
      clientY,
      pointerId,
      pointerType: "touch",
      button: 0,
    });
  }

  it("dismisses on downward swipe from the handle/header and snaps back on short drags", () => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const onClose = vi.fn();
    const container = document.createElement("aside");
    document.body.append(container);
    const card = new HexInspectorCard(container, onClose, () => {});
    card.render(makeExplanation(), "p90", "morning", PIN_A, null, "wasm");

    const handle = container.querySelector<HTMLElement>(
      ".inspector-card__handle",
    )!;
    const header = container.querySelector<HTMLElement>(
      ".inspector-card__header",
    )!;
    const body = container.querySelector<HTMLElement>(".inspector-card__body")!;
    expect(handle).not.toBeNull();
    expect(body).not.toBeNull();

    // Short slow drag below threshold snaps back without closing.
    handle.dispatchEvent(makePointerEvent("pointerdown", 360));
    now += 300;
    window.dispatchEvent(makePointerEvent("pointermove", 384));
    expect(container.classList.contains("is-dragging")).toBe(true);
    expect(container.style.transform).toBe("translateY(24px)");
    now += 300;
    window.dispatchEvent(makePointerEvent("pointerup", 384));
    expect(container.classList.contains("is-dragging")).toBe(false);
    expect(container.style.transform).toBe("");
    expect(onClose).not.toHaveBeenCalled();

    // Downward swipe past threshold on the header dismisses cleanly.
    now += 100;
    header.dispatchEvent(makePointerEvent("pointerdown", 360));
    now += 60;
    window.dispatchEvent(makePointerEvent("pointermove", 430));
    expect(container.style.transform).toBe("translateY(70px)");
    window.dispatchEvent(makePointerEvent("pointerup", 430));
    expect(container.style.transform).toBe("");
    expect(onClose).toHaveBeenCalledTimes(1);

    card.dispose();
  });

  it("ignores interactive header buttons, scrolled body drags, horizontal swipes, and desktop mode", () => {
    let now = 2000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const onClose = vi.fn();
    const container = document.createElement("aside");
    document.body.append(container);
    const card = new HexInspectorCard(container, onClose, () => {});
    card.render(makeExplanation(), "p90", "morning", PIN_A, null, "wasm");

    const compareBtn = container.querySelector<HTMLButtonElement>(
      ".inspector-card__compare",
    )!;
    const body = container.querySelector<HTMLElement>(".inspector-card__body")!;
    const handle = container.querySelector<HTMLElement>(
      ".inspector-card__handle",
    )!;

    // Starting a drag on an interactive button does not start sheet dragging.
    compareBtn.dispatchEvent(makePointerEvent("pointerdown", 360));
    window.dispatchEvent(makePointerEvent("pointermove", 450));
    expect(container.classList.contains("is-dragging")).toBe(false);
    window.dispatchEvent(makePointerEvent("pointerup", 450));
    expect(onClose).not.toHaveBeenCalled();

    // Body drag when scrolled past top does not dismiss.
    body.scrollTop = 32;
    body.dispatchEvent(makePointerEvent("pointerdown", 420));
    window.dispatchEvent(makePointerEvent("pointermove", 510));
    expect(container.classList.contains("is-dragging")).toBe(false);
    window.dispatchEvent(makePointerEvent("pointerup", 510));
    expect(onClose).not.toHaveBeenCalled();

    // Horizontal swipe aborts drag cleanly.
    handle.dispatchEvent(makePointerEvent("pointerdown", 360, 180));
    window.dispatchEvent(makePointerEvent("pointermove", 362, 210));
    window.dispatchEvent(makePointerEvent("pointermove", 460, 210));
    expect(container.classList.contains("is-dragging")).toBe(false);
    window.dispatchEvent(makePointerEvent("pointerup", 460, 210));
    expect(onClose).not.toHaveBeenCalled();

    // Hidden handle (desktop viewport) disables swipe-to-dismiss.
    handle.style.display = "none";
    const header = container.querySelector<HTMLElement>(
      ".inspector-card__header",
    )!;
    header.dispatchEvent(makePointerEvent("pointerdown", 360));
    window.dispatchEvent(makePointerEvent("pointermove", 460));
    expect(container.classList.contains("is-dragging")).toBe(false);
    window.dispatchEvent(makePointerEvent("pointerup", 460));
    expect(onClose).not.toHaveBeenCalled();

    // Body drag at scrollTop 0 dismisses when mobile handle is visible.
    handle.style.display = "flex";
    body.scrollTop = 0;
    body.dispatchEvent(makePointerEvent("pointerdown", 420));
    now += 40;
    window.dispatchEvent(makePointerEvent("pointermove", 490));
    expect(container.classList.contains("is-dragging")).toBe(true);
    window.dispatchEvent(makePointerEvent("pointerup", 490));
    expect(onClose).toHaveBeenCalledTimes(1);

    card.dispose();
  });
});

describe("HexInspectorCard neighbourhood details, quick trips, and property links", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("names missing costs and explains only the neighbourhood rows shown", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    card.render(makeExplanation({
      medianRent1BedGbp: 0,
      medianPriceKGbp: 0,
      neighbourhood: { parkWalkMins: 2, no2Ugm3: 0 },
    }), "p90", "morning", PIN_A, null, "wasm", undefined, "1bed");
    expect(container.querySelector(".inspector-housing")).not.toBeNull();
    expect(container.querySelector('[data-section="cost"] summary')?.textContent).toBe(
      "Monthly costno rent figure \u00b7 no council tax figure \u00b7 no travel figure",
    );
    expect(container.querySelector('[data-neighbourhood-row="air"]')).toBeNull();
    expect(readNote(container, "Amenities")).toBe(notes.amenities);
    expect(readNote(container, "Air Quality")).toBeUndefined();
    card.dispose();
  });

  it("shows borough rent changes, says when ONS has none, and hides them for old snapshots", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const render = (boroughRentTrend?: RentTrend | null) => {
      card.render(makeExplanation({
        neighbourhood: { boroughName: "Camden", parkWalkMins: 2, boroughRentTrend },
      }), "p90", "morning", PIN_A, null, "wasm");
      return container.querySelector('[data-section="cost"] [data-metric="rent-trend"]');
    };

    const note = () => readNote(container, "rent");

    const row = render({ month: "2026-11", oneYearPct: 3.9, fiveYearPct: 39.1 });
    expect(row?.textContent).toBe(
      "Borough rents: +39% in 5 years \u00b7 +4% in a year (to\u00a0Nov\u00a02026)",
    );
    // Keep it under the rent, which it helps to judge.
    expect(row?.parentElement?.textContent).toContain("Rent\u00a3");
    expect(note()).toContain("Borough rents show how private rents have");
    expect(render(null)?.textContent).toBe("Borough rents: not available");
    expect(render(undefined)).toBeNull();
    expect(note()).not.toContain("Borough rents show");
    card.dispose();
  });

  it("renders borough/outcode, council tax, est. monthly total, neighbourhood, quick trips, and listing links", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const exp = makeExplanation({
      bestStationName: "Clapham Junction",
      medianRent1BedGbp: 2100,
      neighbourhood: {
        boroughName: "Wandsworth",
        outcode: "SW11",
        councilTaxBandDGbp: 1015,
        parkWalkMins: 0,
        supermarketWalkMins: 2,
        gymWalkMins: 6,
        gigabitPct: 92,
        no2Ugm3: 22.4,
        pm25Ugm3: 9.8,
      },
      weekdayQuickTrips: true,
      quickTrips: {
        presets: presetTimes({ Soho: 24, Heathrow: 52, Gatwick: 74 }),
      },
    });

    card.render(
      exp,
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
      undefined,
      "1bed",
      undefined,
      2500,
    );

    expect(container.querySelector(".inspector-card__area")?.textContent).toBe(
      "Wandsworth \u00b7 SW11",
    );

    const taxSection = container.querySelector(".inspector-tax")!;
    expect(taxSection.textContent).toContain("Council Tax (Band D)");
    expect(taxSection.textContent).toContain("\u00a385/mo \u00b7 \u00a31,015/yr");
    expect(
      container.querySelector('[data-section="cost"] summary')?.textContent,
    ).toMatch(/^Partial monthly costRent /);
    expect(
      container.querySelector(".area-answer__cost")?.textContent,
    ).toContain("\u00a32,185 a month");

    expect(
      container.querySelector('[data-neighbourhood-row="amenities"]')
        ?.textContent,
    ).toContain("Park <1m \u00b7 Shop 2m \u00b7 Gym 6m");
    expect(
      container.querySelector('[data-neighbourhood-row="schools-health"]'),
    ).toBeNull();

    const broadbandText =
      container.querySelector('[data-neighbourhood-row="broadband"]')
        ?.textContent ?? "";
    expect(broadbandText).toContain("Gigabit 92%");
    expect(broadbandText).not.toContain("Mbps");

    expect(
      container.querySelector('[data-neighbourhood-row="air"]')?.textContent,
    ).toContain("Above WHO guideline: NO\u2082 22.4 \u00b7 PM2.5 9.8 \u00b5g/m\u00b3");

    expect(container.querySelector(".inspector-quick-trips")?.textContent).toContain(
      tripLine("Soho 24m", "Heathrow 52m", "Gatwick 74m"),
    );

    const links = Array.from(
      container.querySelectorAll<HTMLAnchorElement>(".listing-pill"),
    );
    expect(links.map((a) => a.textContent)).toEqual([
      "Rightmove",
      "Zoopla",
      "OpenRent",
    ]);
    for (const a of links) {
      expect(a.target).toBe("_blank");
      expect(a.rel).toBe("noopener noreferrer");
    }
    expect(links[0]?.href).toBe(
      "https://www.rightmove.co.uk/property-to-rent/search.html?searchLocation=SW11&minBedrooms=1&maxBedrooms=1&maxPrice=2500",
    );
    expect(links[1]?.href).toBe(
      "https://www.zoopla.co.uk/to-rent/property/sw11/?beds_min=1&beds_max=1&price_max=2500",
    );
    expect(links[2]?.href).toBe(
      "https://www.openrent.co.uk/properties-to-rent/sw11?term=SW11&bedrooms_min=1&bedrooms_max=1&prices_max=2500",
    );

    card.dispose();
  });

  it("shows median Mbps only when > 0, omits the total without rent, and hides empty blocks", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});

    card.render(
      makeExplanation({
        medianRent1BedGbp: 0,
        neighbourhood: {
          councilTaxBandDGbp: 2010,
          gigabitPct: 88,
          medianDownloadMbps: 145,
        },
        weekdayQuickTrips: true,
        quickTrips: {
          presets: presetTimes({ Soho: 19 }),
        },
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );

    expect(container.querySelector(".inspector-card__area")).toBeNull();
    expect(
      container.querySelector(".area-answer__cost")?.textContent,
    ).toMatch(/^No monthly total, /);
    expect(container.querySelector(".inspector-tax")?.textContent).toContain(
      "\u00a3168/mo \u00b7 \u00a32,010/yr",
    );
    expect(
      container.querySelector('[data-neighbourhood-row="broadband"]')
        ?.textContent,
    ).toContain("Gigabit 88% \u00b7 145 Mbps median");
    expect(
      container.querySelector('[data-neighbourhood-row="amenities"]'),
    ).toBeNull();
    expect(container.querySelector('[data-neighbourhood-row="air"]')).toBeNull();
    expect(
      container.querySelector(".inspector-quick-trips__value")?.textContent,
    ).toBe(tripLine("Soho 19m"));
    expect(container.querySelector(".inspector-listings")).toBeNull();

    // medianDownloadMbps === 0 omits Mbps and both-null quickTrips hides the bar.
    card.render(
      makeExplanation({
        neighbourhood: {
          gigabitPct: 75,
          medianDownloadMbps: 0,
        },
        quickTrips: {
          presets: presetTimes({}),
        },
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    const gigaOnly =
      container.querySelector('[data-neighbourhood-row="broadband"]')
        ?.textContent ?? "";
    expect(gigaOnly).toContain("Gigabit 75%");
    expect(gigaOnly).not.toContain("Mbps");
    expect(container.querySelector(".inspector-quick-trips")).toBeNull();

    card.dispose();
  });

  it("renders LCMN v2 School (Good+), GP, and Hospital walk times and omits undefined fields cleanly", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});

    // All three v2 metrics present.
    card.render(
      makeExplanation({
        neighbourhood: {
          parkWalkMins: 4,
          schoolWalks: { good_any: 5 },
          gpWalkMins: 0,
          hospitalWalkMins: 16,
        },
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    const fullRow = container.querySelector(
      '[data-neighbourhood-row="schools-health"]',
    )!;
    expect(fullRow.querySelector("dt")?.textContent).toBe("Schools & Health");
    expect(fullRow.querySelector("dd")?.textContent).toBe(
      "School (Good+) 5m \u00b7 GP <1m \u00b7 Hospital 16m",
    );

    // Health-only (OSM GP + Hospital without Ofsted school data).
    card.render(
      makeExplanation({
        neighbourhood: {
          gpWalkMins: 6,
          hospitalWalkMins: 18,
        },
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    const healthRow = container.querySelector(
      '[data-neighbourhood-row="schools-health"]',
    )!;
    expect(healthRow.querySelector("dt")?.textContent).toBe("Health");
    expect(healthRow.querySelector("dd")?.textContent).toBe(
      "GP 6m \u00b7 Hospital 18m",
    );

    // Say when the search found no hospital, unlike when there is no data.
    card.render(
      makeExplanation({
        neighbourhood: { gpWalkMins: 6, hospitalWalkMins: null },
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    expect(
      container.querySelector('[data-neighbourhood-row="schools-health"] dd')
        ?.textContent,
    ).toBe("GP 6m \u00b7 Hospital none within 5\u00a0km");

    // School-only.
    card.render(
      makeExplanation({
        neighbourhood: {
          schoolWalks: { good_any: 3 },
        },
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    const schoolRow = container.querySelector(
      '[data-neighbourhood-row="schools-health"]',
    )!;
    expect(schoolRow.querySelector("dt")?.textContent).toBe("Schools");
    expect(schoolRow.querySelector("dd")?.textContent).toBe("School (Good+) 3m");

    card.dispose();
  });

  it("changes the school figure in place and says when none is in range", () => {
    const container = document.createElement("aside");
    document.body.append(container);
    installPopovers();
    const onSchoolChange = vi.fn();
    const actions = { onSchoolChange };
    const card = new HexInspectorCard(container, () => {}, undefined, undefined, actions);
    const schoolWalks = {
      good_any: 5,
      good_primary: 5,
      good_secondary: 9,
      outstanding_any: 14,
      outstanding_primary: 14,
      outstanding_secondary: null,
    };
    const render = () =>
      card.render(
        makeExplanation({ neighbourhood: { schoolWalks, gpWalkMins: 4 } }),
        "p90",
        "morning",
        PIN_A,
        null,
        "wasm",
      );
    card.setSchoolKey("outstanding_primary");
    render();
    const value = container.querySelector(
      '[data-neighbourhood-row="schools-health"] dd',
    )!;
    expect(value.textContent).toBe(
      "School (Outstanding, primary) 14m \u00b7 GP 4m",
    );
    const button = container.querySelector(".school-options-btn")!;
    const choices = [...document.querySelectorAll(".school-options .segmented-control__btn")];
    expect(choices.map((choice) => choice.textContent)).toEqual([
      "Good or better",
      "Outstanding only",
      "Any",
      "Primary",
      "Secondary",
    ]);
    (choices[4] as HTMLElement).click();
    expect(onSchoolChange.mock.calls).toEqual([["outstanding_secondary"]]);
    expect(button.previousElementSibling!.textContent).toBe(
      "School (Outstanding, primary) 14m",
    );
    expect(button.nextSibling!.textContent).toBe(" \u00b7 ");

    card.setSchoolKey("outstanding_secondary");
    expect(container.contains(value)).toBe(true);
    expect(value.textContent).toBe(
      "School (Outstanding, secondary) none within 5\u00a0km \u00b7 GP 4m",
    );
    // A later redraw keeps the choice.
    render();
    expect(container.textContent).toContain("(Outstanding, secondary)");
    expect(container.querySelector(".school-options-btn")).toBe(button);
    card.dispose();
    expect(document.querySelector(".school-options")).toBeNull();
    removePopovers();
    container.remove();
  });

  it("names the school that matches the chosen options", () => {
    const container = document.createElement("aside");
    const place = (name: string) => ({ name, lat: 51.5, lng: -0.1 });
    let places: NearestPlaces | undefined;
    const card = new HexInspectorCard(
      container,
      () => {},
      undefined,
      (id) => (id === "89194ad1683ffff" ? places : undefined),
    );
    const neighbourhood = {
      parkWalkMins: 6,
      schoolWalks: { good_any: 5, outstanding_any: 14, outstanding_primary: null },
      gpWalkMins: 4,
    };
    card.render(makeExplanation({ neighbourhood }), "p90", "morning", PIN_A, null, "wasm");
    const names = () =>
      [...container.querySelectorAll<HTMLElement>(".place-figure")].map(
        (el) => `${el.textContent}: ${el.dataset.name}`,
      );
    expect(names()).toEqual([]);

    places = {
      park: place("Hyde Park"),
      gp: place("The Surgery"),
      good_any: place("Good School"),
      outstanding_any: place("Top School"),
    };
    card.showPlaces();
    expect(names()).toEqual([
      "Park 6m: Hyde Park",
      "School (Good+) 5m: Good School",
      "GP 4m: The Surgery",
    ]);
    card.setSchoolKey("outstanding_any");
    expect(names()[1]).toBe("School (Outstanding) 14m: Top School");
    card.setSchoolKey("outstanding_primary");
    expect(names()).toHaveLength(2);
    card.dispose();
  });

  it("renders tram and river_bus mode tags, tooltips, and accessible CSS rules", async () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});

    card.render(
      makeExplanation({
        legs: [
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
        ],
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );

    const tramTag = container.querySelector(".mode-tag--tram");
    const riverTag = container.querySelector(".mode-tag--river_bus");
    expect(tramTag?.textContent).toBe("Tram");
    expect(riverTag?.textContent).toBe("River BusRB1");

    expect(
      container
        .querySelector('[data-section="journey"] .figure-info')
        ?.getAttribute("aria-description"),
    ).toContain("whole line or the River Bus service");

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
    const stylesPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../src/styles.css",
    );
    const stylesCss = readFileSync(stylesPath, "utf8");
    expect(stylesCss).toMatch(/\.mode-tag--tram\s*\{[^}]*rgba\(\s*132\s*,\s*184\s*,\s*23/i);
    expect(stylesCss).toMatch(/\.mode-tag--river_bus\s*\{[^}]*rgba\(\s*0\s*,\s*160\s*,\s*226/i);

    card.dispose();
  });
});

describe("HexInspectorCard live TfL leg badges", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  const liveStatuses = buildTflStatusSnapshot(
    parseTflStatusResponse([
      {
        id: "northern",
        name: "Northern",
        modeName: "tube",
        lineStatuses: [
          {
            statusSeverity: 6,
            statusSeverityDescription: "Severe Delays",
            reason: "Northern Line: Severe delays due to signal failure.",
          },
        ],
      },
      {
        id: "dlr",
        name: "DLR",
        modeName: "dlr",
        lineStatuses: [
          {
            statusSeverity: 9,
            statusSeverityDescription: "Minor Delays",
            reason: "DLR: Minor delays between Bank and Lewisham.",
          },
        ],
      },
      {
        id: "victoria",
        name: "Victoria",
        modeName: "tube",
        lineStatuses: [
          {
            statusSeverity: 10,
            statusSeverityDescription: "Good Service",
          },
        ],
      },
      {
        id: "hammersmith-city",
        name: "Hammersmith & City",
        modeName: "tube",
        lineStatuses: [
          {
            statusSeverity: 3,
            statusSeverityDescription: "Part Suspended",
            reason: "No service between Baker Street and Barking.",
          },
        ],
      },
    ]),
  ).byLine;

  it("renders inline minor and severe badges with reason tooltip on disrupted legs and omits them on good or non-TfL legs", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const exp = makeExplanation({
      bestStationName: "Camden Town",
      pinAStationName: "Camden Town",
      pinAWalkMins: 7,
      legs: [
        {
          routeName: "Northern line to Golders Green",
          mode: "tube",
          fromStop: "Camden Town",
          toStop: "Euston",
          durationMins: 5,
          cancelRatePct: 2.0,
          p90DelayMins: 6,
        },
        {
          routeName: "Victoria line to Brixton",
          mode: "tube",
          fromStop: "Euston",
          toStop: "King's Cross St. Pancras",
          durationMins: 3,
          cancelRatePct: 1.0,
          p90DelayMins: 3,
        },
        {
          routeName: "DLR to Bank",
          mode: "dlr",
          fromStop: "Shadwell",
          toStop: "Bank",
          durationMins: 6,
          cancelRatePct: 1.2,
          p90DelayMins: 4,
        },
        {
          routeName: "Northern Rail to Leeds",
          mode: "national_rail",
          fromStop: "King's Cross",
          toStop: "Finsbury Park",
          durationMins: 6,
          cancelRatePct: 4.0,
          p90DelayMins: 10,
        },
      ],
      pinBStationName: "Whitechapel",
      pinBWalkMins: 5,
      pinBLegs: [
        {
          routeName: "Hammersmith & City line to Barking",
          mode: "tube",
          fromStop: "Whitechapel",
          toStop: "Liverpool Street",
          durationMins: 5,
          cancelRatePct: 3.0,
          p90DelayMins: 9,
        },
      ],
    });

    card.render(
      exp,
      "p90",
      "morning",
      PIN_A,
      PIN_B,
      "wasm",
      undefined,
      "1bed",
      undefined,
      4000,
      liveStatuses,
    );

    const badges = Array.from(
      container.querySelectorAll<HTMLElement>(".leg-live-badge"),
    );
    expect(badges).toHaveLength(3);

    expect(badges[0]?.textContent).toBe("Severe Delays");
    expect(badges[0]?.classList.contains("leg-live-badge--severe")).toBe(true);
    expect(badges[0]?.title).toBe(
      "Northern Line: Severe delays due to signal failure.",
    );

    expect(badges[1]?.textContent).toBe("Minor Delays");
    expect(badges[1]?.classList.contains("leg-live-badge--minor")).toBe(true);
    expect(badges[1]?.title).toBe(
      "DLR: Minor delays between Bank and Lewisham.",
    );

    // Couple mode Pin B leg also receives its live disruption badge.
    expect(badges[2]?.textContent).toBe("Part Suspended");
    expect(badges[2]?.classList.contains("leg-live-badge--severe")).toBe(true);
    expect(badges[2]?.title).toBe(
      "No service between Baker Street and Barking.",
    );

    // Re-rendering without liveStatuses omits all live badges cleanly.
    card.render(exp, "p90", "morning", PIN_A, PIN_B, "wasm");
    expect(container.querySelectorAll(".leg-live-badge")).toHaveLength(0);

    card.dispose();
  });

  it("updates live TfL leg badges in place without rebuilding the inspector DOM, focus, or scroll position", () => {
    const container = document.createElement("aside");
    document.body.append(container);
    const card = new HexInspectorCard(container, () => {});
    const exp = makeExplanation({
      bestStationName: "Camden Town",
      pinAStationName: "Camden Town",
      pinAWalkMins: 7,
      legs: [
        {
          routeName: "Northern line to Golders Green",
          mode: "tube",
          fromStop: "Camden Town",
          toStop: "Euston",
          durationMins: 5,
          cancelRatePct: 2.0,
          p90DelayMins: 6,
        },
        {
          routeName: "DLR to Bank",
          mode: "dlr",
          fromStop: "Shadwell",
          toStop: "Bank",
          durationMins: 6,
          cancelRatePct: 1.2,
          p90DelayMins: 4,
        },
      ],
      pinBStationName: "Whitechapel",
      pinBWalkMins: 5,
      pinBLegs: [
        {
          routeName: "Hammersmith & City line to Barking",
          mode: "tube",
          fromStop: "Whitechapel",
          toStop: "Liverpool Street",
          durationMins: 5,
          cancelRatePct: 3.0,
          p90DelayMins: 9,
        },
      ],
    });

    card.render(exp, "p90", "morning", PIN_A, PIN_B, "wasm");
    expect(container.querySelectorAll(".leg-live-badge")).toHaveLength(0);

    const closeBtn = container.querySelector<HTMLButtonElement>(
      ".inspector-card__close",
    )!;
    const bodyEl = container.querySelector<HTMLElement>(
      ".inspector-card__body",
    )!;
    closeBtn.focus();
    bodyEl.scrollTop = 120;

    // Insert badges on previously clean legs in place.
    card.updateLiveStatuses(liveStatuses);
    expect(container.querySelector(".inspector-card__close")).toBe(closeBtn);
    expect(container.querySelector(".inspector-card__body")).toBe(bodyEl);
    expect(document.activeElement).toBe(closeBtn);
    expect(bodyEl.scrollTop).toBe(120);

    const initialBadges = Array.from(
      container.querySelectorAll<HTMLElement>(".leg-live-badge"),
    );
    expect(initialBadges.map((b) => b.textContent)).toEqual([
      "Severe Delays",
      "Minor Delays",
      "Part Suspended",
    ]);

    // Update severity and clear stale reason tooltip in place on the same badge node.
    const downgradedStatuses = buildTflStatusSnapshot(
      parseTflStatusResponse([
        {
          id: "northern",
          name: "Northern",
          modeName: "tube",
          lineStatuses: [
            {
              statusSeverity: 9,
              statusSeverityDescription: "Minor Delays",
            },
          ],
        },
        {
          id: "dlr",
          name: "DLR",
          modeName: "dlr",
          lineStatuses: [
            {
              statusSeverity: 10,
              statusSeverityDescription: "Good Service",
            },
          ],
        },
        {
          id: "hammersmith-city",
          name: "Hammersmith & City",
          modeName: "tube",
          lineStatuses: [
            {
              statusSeverity: 10,
              statusSeverityDescription: "Good Service",
            },
          ],
        },
      ]),
    ).byLine;

    card.updateLiveStatuses(downgradedStatuses);
    const updatedBadges = Array.from(
      container.querySelectorAll<HTMLElement>(".leg-live-badge"),
    );
    expect(updatedBadges).toHaveLength(1);
    expect(updatedBadges[0]).toBe(initialBadges[0]);
    expect(updatedBadges[0]?.textContent).toBe("Minor Delays");
    expect(updatedBadges[0]?.className).toBe(
      "leg-live-badge leg-live-badge--minor",
    );
    expect(updatedBadges[0]?.hasAttribute("title")).toBe(false);
    expect(document.activeElement).toBe(closeBtn);
    expect(bodyEl.scrollTop).toBe(120);

    // Clearing liveStatuses removes remaining badges without touching card DOM.
    card.updateLiveStatuses(undefined);
    expect(container.querySelectorAll(".leg-live-badge")).toHaveLength(0);
    expect(document.activeElement).toBe(closeBtn);
    expect(bodyEl.scrollTop).toBe(120);

    card.dispose();
  });
});

describe("HexInspectorCard explanations", () => {
  it.each([
    ["Times (Weekday Morning)", {}, notes.times],
    ["Partial monthly cost", { councilTaxBandDGbp: 1015 }, notes.total],
    ["rent", {}, notes.rent],
    ["rent", { boroughRentTrend: null }, `${notes.rent}\n\n${notes.rentTrend}`],
    ["sold price", {}, notes.price],
    ["council tax", { councilTaxBandDGbp: 1015 }, notes.tax],
    ["travel", {}, `${notes.travel}\n\n${notes.zone}`],
    ["Neighbourhood", { gymWalkMins: 6 }, undefined],
    ["Amenities", { gymWalkMins: 6 }, notes.amenities],
    ["Road & Rail Noise", { gymWalkMins: 6, noiseDb: 57 }, noiseNote],
    ["Flood Risk", { gymWalkMins: 6, floodPct: null }, floodNote],
    ["Schools", { schoolWalks: { good_any: 6 } }, notes.school],
    ["Health", { gpWalkMins: 4 }, notes.health],
    ["Schools & Health", { schoolWalks: { good_any: 6 }, gpWalkMins: 4 }, notes.services],
    ["Broadband", { gigabitPct: 92 }, notes.broadband],
    ["Broadband", { medianDownloadMbps: 145 }, notes.broadband + notes.median],
    ["Air Quality", { gymWalkMins: 6, gpWalkMins: 4, pm25Ugm3: 9.8 }, notes.air],
    ["Crime", {}, notes.crime],
    ["Journey to King's Cross", {}, lineNote(["national_rail"])],
    ["How busy", {}, crowdingNote],
    ["Air conditioning", {}, airConditioningNote],
  ])("explains %s with %o", (label, neighbourhood, note) => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const crime = {
      residentialRatePer1k: 54.2,
      totalRatePer1k: 64.8,
      violenceRatePer1k: 21.4,
      asbOrderRatePer1k: 18.1,
      burglaryRobberyRatePer1k: 7.5,
      vehicleRatePer1k: 7.2,
      percentileRank: 42,
      highFootfall: false,
      monthsCovered: 12,
      latestYearMonth: 2026 * 12 + 9,
    };
    card.render(
      makeExplanation({ neighbourhood, crime }),
      "p90", "morning", PIN_A, null, "wasm", undefined, "1bed",
    );
    expect(readNote(container, label)).toBe(note);
    card.dispose();
  });

  it("opens a row's explanation under it, and keeps it open until it is closed", () => {
    const container = document.createElement("aside");
    document.body.append(container);
    const card = new HexInspectorCard(container, () => {});
    const open = (h3Index: string) =>
      card.render(
        makeExplanation({ h3Index, neighbourhood: { gymWalkMins: 6, floodPct: 8 } }),
        ...(["p90", "morning", PIN_A, null, "wasm"] as const),
      );
    open("89194ad1683ffff");
    const row = container.querySelector('[data-neighbourhood-row="flood"]')!;
    const button = row.querySelector<HTMLButtonElement>(".figure-info")!;
    const read = () => [
      button.getAttribute("aria-expanded"),
      container.querySelectorAll(".neighbourhood-row__note").length,
    ];
    // Only pressing it opens it, so that nothing moves under the pointer.
    button.focus();
    expect(read()).toEqual(["false", 0]);
    flushSync(() => button.click());
    expect(read()).toEqual(["true", 1]);
    expect(row.lastElementChild!.textContent).toBe(floodNote);
    expect(document.querySelector(".figure-tip")).toBeNull();
    card.change({});
    open("89194ad11d7ffff");
    expect(read()).toEqual(["true", 1]);
    expect(document.activeElement).toBe(button);
    flushSync(() => button.click());
    expect(read()).toEqual(["false", 0]);
    card.dispose();
    container.remove();
  });
});

describe("HexInspectorCard TfL link", () => {
  const homeCoords = [-0.207, 51.801] as const;
  const draw = (
    changes: Partial<HexExplanation>,
    trip: "morning" | "evening" = "morning",
    pinB: ResolvedPin | null = null,
  ) => {
    const container = document.createElement("div");
    new HexInspectorCard(container, vi.fn()).render(
      makeExplanation({ homeCoords, ...changes }),
      "scheduled",
      trip,
      PIN_A,
      pinB,
      "wasm",
      { morningArriveMins: 510, eveningDepartMins: 1095 },
    );
    return [...container.querySelectorAll<HTMLAnchorElement>(".tfl-check a")];
  };
  const read = (link: HTMLAnchorElement) => {
    const query = new URL(link.href).searchParams;
    return ["Time", "TimeIs", "InputFrom", "InputTo"].map((k) => query.get(k));
  };

  it("ends the journey's steps with a link for the chosen time", () => {
    const [morning, ...others] = draw({});
    expect(others).toEqual([]);
    const { previousElementSibling, nextElementSibling } = morning!.parentElement!;
    expect(previousElementSibling!.tagName).toBe("OL");
    expect(nextElementSibling!.className).toBe("other-station");
    expect(read(morning!)).toEqual([
      "0830",
      "arriving",
      "51.8010,-0.2070",
      "51.5308,-0.1238",
    ]);
    const evening = draw({}, "evening")[0]!;
    expect(evening.textContent).toBe(
      "Check this journey on TfL from King's Cross",
    );
    expect(read(evening)).toEqual([
      "1815",
      "departing",
      "51.5308,-0.1238",
      "51.8010,-0.2070",
    ]);
  });

  it("moves the day on when clicked in a tab left open", () => {
    vi.useFakeTimers({ now: new Date("2027-02-01T12:00:00Z") });
    try {
      const [link] = draw({});
      expect(link!.href).toContain("Date=20270202");
      vi.setSystemTime(new Date("2027-02-08T12:00:00Z"));
      link!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      expect(link!.href).toContain("Date=20270209");
    } finally {
      vi.useRealTimers();
    }
  });

  it("links each of two workplaces, except one within a walk", () => {
    const pinBLegs = makeExplanation().legs;
    const both = draw({ pinBLegs, pinBWalkMins: 9 }, "morning", PIN_B);
    expect(both.map((link) => [link.textContent, read(link)[3]])).toEqual([
      ["Check this journey on TfL to King's Cross", "51.5308,-0.1238"],
      ["Check this journey on TfL to Canary Wharf", "51.5035,-0.0195"],
    ]);
    const near = { pinBLegs, pinBWalkMins: 9, directWalkMins: 25 };
    expect(
      draw(near, "morning", PIN_B).map((link) => read(link)[3]),
    ).toEqual(["51.5035,-0.0195"]);
    const nearB = { pinBLegs, pinBWalkMins: 9, pinBDirectWalkMins: 25 };
    expect(
      draw(nearB, "morning", PIN_B).map((link) => read(link)[3]),
    ).toEqual(["51.5308,-0.1238"]);
  });

  it("starts from each workplace's own station when only one needs a drive", () => {
    const [leg] = makeExplanation().legs;
    const pinBLegs = [{ ...leg!, fromCoords: [-0.19, 51.82] as const }];
    const [onlyA] = draw({
      legs: pinBLegs,
      pinAAccessMode: "drive",
      bestStationName: "Hatfield",
      pinBStationName: "Welwyn North",
    });
    expect(onlyA!.parentElement!.textContent).toContain("Starts at Hatfield,");
    const links = draw(
      {
        pinBLegs,
        pinBWalkMins: 9,
        pinBAccessMode: "drive",
        pinBStationName: "Welwyn North",
      },
      "morning",
      PIN_B,
    );
    expect(links.map((link) => read(link)[2])).toEqual([
      "51.8010,-0.2070",
      "51.8200,-0.1900",
    ]);
    expect(links[1]!.parentElement!.textContent).toContain(
      "Starts at Welwyn North, leaving out your drive.",
    );
  });
});

describe("HexInspectorCard crowding", () => {
  function mount(engine: "wasm" | "demo", Card = HexInspectorCard) {
    const container = document.createElement("aside");
    const card = new Card(container, () => {});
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
    card.render(makeExplanation({ legs: [leg] }), "p90", "morning", PIN_A, null, engine);
    const note = container
      .querySelector('[data-section="journey"] .figure-info')
      ?.getAttribute("aria-description");
    return { container, card, note };
  }

  it("keeps both lines when drawn again before the figures arrive", async () => {
    // Forget the figures if another test has downloaded them.
    vi.resetModules();
    const { TestCard } = await import("./areaCard");
    const { container, card } = mount("wasm", TestCard);
    const lines = () =>
      ["crowding", "air"].map((id) => readFact(container, id));
    // Keep a second line for what is on its way.
    const waiting = [["\u2026", "\u00a0"], ["No"]];
    expect(lines()).toEqual(waiting);
    card.change({});
    expect(lines()).toEqual(waiting);
    await vi.waitFor(() => expect(lines()[0]![0]).toMatch(/^[A-Z]/));
    expect(lines()[1]).toEqual(["No"]);
    card.dispose();
  });

  it("downloads the figures again when a setting changes if that failed", async () => {
    vi.resetModules();
    let online = false;
    vi.doMock("../src/ui/crowding.json", async (load) => {
      if (!online) throw new Error("Offline");
      return load();
    });
    const { TestCard } = await import("./areaCard");
    const { container, card } = mount("wasm", TestCard);
    const line = () => readFact(container, "crowding")!;
    await vi.waitFor(() => expect(line()).toEqual(["Not known"]));
    online = true;
    // This draws the same details again.
    card.setTravelOptions({ officeDays: 3, railcard: "none", parkingGbp: 0 });
    await vi.waitFor(() => expect(line()[1]).toContain("Highbury & Islington"));
    card.dispose();
    vi.doUnmock("../src/ui/crowding.json");
    vi.resetModules();
  });

  it("leaves out lines that say nothing about a journey", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const listLines = (legs: RouteLeg[]) => {
      card.render(makeExplanation({ legs }), "p90", "morning", PIN_A, null, "wasm");
      return [...container.querySelectorAll<HTMLElement>("[data-train-fact]")].map(
        (row) => row.dataset.trainFact,
      );
    };
    const [train] = makeExplanation().legs;
    const walk = { ...train!, mode: undefined, routeName: "Transfer" };
    expect(listLines([])).toEqual([]);
    expect(listLines([walk])).toEqual([]);
    expect(listLines([{ ...train!, mode: "bus", routeName: "25 to Bank" }])).toEqual([
      "crowding",
    ]);
    card.dispose();
  });

  it("says how busy the trains of a journey are", async () => {
    const { container, card, note } = mount("wasm");
    await vi.waitFor(() =>
      expect(readFact(container, "crowding")).toEqual([
        expect.stringMatching(/^[A-Z][a-z ]+$/),
        expect.stringMatching(
          /^Between Highbury & Islington and King's Cross St\. Pancras, about \d+0 people on a train with 252 seats\.$/,
        ),
      ]),
    );
    expect(note).toBe(lineNote(["tube"]));
    card.dispose();
  });

  it("says whether the trains have air conditioning", () => {
    const { container, card } = mount("wasm");
    expect(readFact(container, "air")).toEqual(["No"]);
    card.dispose();
  });

  it("has no figures in the demo", () => {
    const { container, card, note } = mount("demo");
    expect(container.querySelector(".train-facts")).toBeNull();
    expect(note).toBe(lineNote(["tube"]));
    card.dispose();
  });
});

describe("HexInspectorCard from one area to the next", () => {
  afterEach(() => {
    document.body.replaceChildren();
    removePopovers();
  });

  /** Open the first of two areas that differ in all that a control uses. */
  function mount() {
    const root = document.createElement("aside");
    document.body.append(root);
    const onToggleCompare = vi.fn();
    const onSetHome = vi.fn();
    installPopovers();
    const places: Record<string, NearestPlaces> = {
      a: { park: { name: "Hyde Park", lat: 51.5, lng: -0.16 } },
      b: { park: { name: "Wardown Park", lat: 51.9, lng: -0.42 } },
    };
    const card = new HexInspectorCard(
      root,
      () => {},
      onToggleCompare,
      (h3Index) => places[h3Index],
      { onSetHome },
    );
    const open = (
      h3Index: string,
      bestStationName: string | undefined,
      outcode: string,
      homeCoords: readonly [number, number],
    ) => {
      const neighbourhood = {
        outcode,
        parkWalkMins: 4,
        schoolWalks: { good_any: 6, good_primary: 8 },
      };
      card.render(
        makeExplanation({ h3Index, bestStationName, homeCoords, neighbourhood }),
        "p90", "morning", PIN_A, null, "wasm",
      );
    };
    open("a", "Hatfield", "AL10", [-0.207, 51.801]);
    return {
      card,
      onSetHome,
      onToggleCompare,
      openNext: () => open("b", undefined, "LU1", [-0.414, 51.882]),
      find: <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
        root.querySelector<T>(selector)!,
    };
  }

  it("keeps its controls, which then act on the new area", () => {
    const { card, find, openNext, onSetHome, onToggleCompare } = mount();
    const controls = () => ({
      compare: find(".inspector-card__compare"),
      home: find(".home-link--set"),
      tfl: find<HTMLAnchorElement>(".tfl-check a"),
      park: find('[data-place="park"] button'),
      listing: find<HTMLAnchorElement>("a.listing-pill"),
    });
    const first = controls();
    openNext();
    const { compare, home, tfl, park, listing } = controls();
    for (const [name, control] of Object.entries(controls())) {
      expect(control, name).toBe(first[name as keyof typeof first]);
    }

    compare.click();
    expect(onToggleCompare.mock.calls).toEqual([["b"]]);
    home.click();
    // Without a station to name it, use its postcode.
    expect(onSetHome.mock.calls).toEqual([["b", "LU1"]]);
    tfl.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(new URL(tfl.href).searchParams.get("InputFrom")).toBe("51.8820,-0.4140");
    park.click();
    const tip = document.querySelector(".figure-tip")!;
    expect(tip.querySelector("a")!.textContent).toBe("Wardown Park");
    expect(tip.querySelector("a")!.href).toMatch(/query=51\.9,-0\.42$/);
    expect(listing.href).toContain("LU1");
    card.dispose();
  });

  it("closes an open note, even one that says the same in both areas", () => {
    const { card, find, openNext } = mount();
    const tips = () => document.querySelectorAll(".figure-tip").length;
    const button = find(".inspector-section .figure-info");
    const text = button.getAttribute("aria-description");
    button.click();
    card.change({});
    expect(tips()).toBe(1);
    openNext();
    expect(button.isConnected).toBe(true);
    expect(button.getAttribute("aria-description")).toBe(text);
    expect(tips()).toBe(0);
    card.dispose();
  });

  it("moves the focus to Close when its control goes or is switched off", () => {
    const { card, find } = mount();
    const close = find(".inspector-card__close");
    const compare = find(".inspector-card__compare");
    compare.focus();
    card.change({ compare: { pinned: false, count: 3, max: 3 } });
    expect(compare.disabled).toBe(true);
    expect(document.activeElement).toBe(close);
    find(".home-link--set").focus();
    card.setHome({
      home: { lat: 51.5, lng: -0.1, label: "Home", housingGbp: null },
    });
    expect(find(".home-link--set")).toBeNull();
    expect(document.activeElement).toBe(close);
    card.dispose();
  });

  it("leaves the focus on the school options button", () => {
    const { card, find, openNext } = mount();
    const school = find(".school-options-btn");
    school.focus();
    const blurred = vi.fn();
    school.addEventListener("blur", blurred);
    openNext();
    expect(document.activeElement).toBe(school);
    expect(blurred).not.toHaveBeenCalled();
    card.dispose();
  });
});

describe("HexInspectorCard sections", () => {
  const STORAGE_KEY = "lcm.openSections.v1";
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    document.body.innerHTML = "";
  });

  function mount(overrides: Partial<HexExplanation> = {}) {
    const root = document.createElement("aside");
    document.body.append(root);
    const card = new HexInspectorCard(root, () => {});
    const render = (next: Partial<HexExplanation> = {}, pinB: ResolvedPin | null = null) =>
      card.render(
        makeExplanation({
          crime: {
            residentialRatePer1k: 54.2,
            totalRatePer1k: 64.8,
            violenceRatePer1k: 21.4,
            asbOrderRatePer1k: 18.1,
            burglaryRobberyRatePer1k: 7.5,
            vehicleRatePer1k: 7.2,
            percentileRank: 99,
            highFootfall: true,
            monthsCovered: 12,
            latestYearMonth: 2026 * 12 + 9,
          },
          neighbourhood: { outcode: "AL10", councilTaxBandDGbp: 1200, parkWalkMins: 4, gigabitPct: 92 },
          weekdayQuickTrips: true,
          quickTrips: { presets: presetTimes({ Soho: 24, Heathrow: 52 }) },
          ...overrides,
          ...next,
        }),
        "p90", "morning", PIN_A, pinB, "wasm", undefined, "1bed",
      );
    render();
    const section = (key: string) =>
      root.querySelector<HTMLDetailsElement>(`[data-section="${key}"]`)!;
    const open = () =>
      [...root.querySelectorAll<HTMLDetailsElement>("details[open]")].map(
        (fold) => fold.dataset.section,
      );
    /** Open or close a section and wait for the browser to report it. */
    const toggle = async (key: string) => {
      const done = new Promise((resolve) =>
        section(key).addEventListener("toggle", resolve, { once: true }),
      );
      section(key).querySelector("summary")!.click();
      await done;
    };
    return { root, card, render, section, open, toggle };
  }

  it.each([
    ["walk", 5, "morning", "Walk all the way"],
    ["cycle", 0, "morning", "Cycle all the way"],
    ["cycle", 5, "morning", "Cycle, then walk"],
    ["cycle", 5, "evening", "Walk, then cycle"],
    ["drive", 5, "morning", "Drive, then walk"],
  ] as const)(
    "sums up a route without a ride (%s, %i min walk, %s)",
    (accessMode, pinAOfficeWalkMins, trip, line) => {
      const root = document.createElement("aside");
      const legs = { legs: [], pinAWalkMins: 9, pinAOfficeWalkMins };
      new HexInspectorCard(root, () => {}).render(
        makeExplanation({ ...legs, pinAAccessMode: accessMode }),
        "p90",
        trip,
        PIN_A,
        null,
        "wasm",
      );
      const summary = root.querySelector('[data-section="journey"] > summary')!;
      expect(summary.textContent).toContain(line);
    },
  );

  it("sums up a route to two workplaces, and one that walks between stops", () => {
    const root = document.createElement("aside");
    const between = { ...makeExplanation().legs[0]!, mode: undefined };
    new HexInspectorCard(root, () => {}).render(
      makeExplanation({
        legs: [between],
        pinAWalkMins: 9,
        pinAOfficeWalkMins: 0,
        pinAAccessMode: "cycle",
        pinBLegs: [],
        pinBWalkMins: 12,
        pinBOfficeWalkMins: 4,
        pinBAccessMode: "drive",
      }),
      "p90",
      "morning",
      PIN_A,
      PIN_B,
      "wasm",
    );
    const summary = root.querySelector('[data-section="journey"] > summary')!;
    expect(summary.textContent).toContain(
      "A: Cycle, then walk \u00b7 B: Drive, then walk",
    );
  });

  it("starts closed, with a summary in each heading and the listings in view", () => {
    const { root, card, open, section } = mount();
    // The main part of a group shows as soon as the group opens.
    expect(open()).toEqual(["journey", "crime"]);
    expect(section("commute").contains(section("journey"))).toBe(true);
    expect(section("neighbourhood").contains(section("crime"))).toBe(true);
    expect(
      [...root.querySelectorAll(".fold > summary")].map((node) =>
        [...node.children].map((child) => child.textContent),
      ),
    ).toEqual([
      ["Commute", "", "Great Northern"],
      ["Journey to King's Cross", "", "Great Northern"],
      ["If a line stops", "", "Loading\u2026"],
      ["Delays", "", "A bad day (P90) adds 12 min"],
      [
        "Partial monthly cost",
        "",
        "Rent \u00a31,450 \u00b7 Council tax \u00a3100 \u00b7 no travel figure",
      ],
      ["Neighbourhood", "", "Park 4m \u00b7 Crime above 98% of London \u00b7 Busy area"],
      ["Environment & broadband", "", "Gigabit 92%"],
      ["Crime", "", "Above 98% of London \u00b7 Busy area"],
      ["Quick Trips (Bad day)", "weekday by 09:00", tripLine("Soho 24m", "Heathrow 52m")],
      ["Similar but cheaper", "", "Loading\u2026"],
    ]);
    expect(root.querySelector(".inspector-listings")?.closest(".fold")).toBeNull();
    expect(root.querySelector("summary button")).toBeNull();
    expect(root.textContent).not.toContain("89194ad1683ffff");
    card.dispose();
  });

  it("summarises both journeys for two workplaces", () => {
    const { card, render, section } = mount();
    render(
      {
        pinAWalkMins: 7,
        pinBWalkMins: 4,
        pinBLegs: [
          {
            routeName: "Jubilee line to Stratford",
            mode: "tube",
            fromStop: "Baker Street",
            toStop: "Canary Wharf",
            durationMins: 20,
            cancelRatePct: 1,
            p90DelayMins: 4,
          },
        ],
      },
      PIN_B,
    );
    const journey = section("journey");
    expect(journey.querySelector("summary")?.textContent).toBe(
      "JourneysA: Great Northern \u00b7 B: Jubilee line",
    );
    expect([...journey.querySelectorAll("h5")].map((h) => h.textContent)).toEqual([
      "Workplace A: King's Cross",
      "Workplace B: Canary Wharf",
    ]);
    card.dispose();
  });

  it("remembers open sections between areas and after a reload", async () => {
    const first = mount();
    await first.toggle("neighbourhood");
    await first.toggle("crime");
    await first.toggle("cost");
    first.render({ h3Index: "89195da49b7ffff" });
    expect(first.open()).toEqual(["journey", "cost", "neighbourhood"]);
    await first.toggle("cost");
    first.card.dispose();

    const reloaded = mount();
    expect(reloaded.open()).toEqual(["journey", "neighbourhood"]);
    // Keep a choice for a section that this area does not have.
    reloaded.render({ crime: undefined });
    expect(reloaded.section("crime")).toBeNull();
    expect(reloaded.section("neighbourhood").textContent).not.toMatch(/crime/i);
    reloaded.render();
    expect(reloaded.open()).toEqual(["journey", "neighbourhood"]);
    await reloaded.toggle("crime");
    expect(mount().open()).toEqual(["journey", "neighbourhood", "crime"]);
    reloaded.card.dispose();
  });

  it("saves only the section that someone opens or closes", async () => {
    const save = vi.spyOn(Storage.prototype, "setItem");
    const { card, render, toggle } = mount();
    // The browser also says that sections which start open have opened, and
    // React passes what it says on to the group around each one.
    await new Promise((resolve) => setTimeout(resolve));
    render({ h3Index: "89195da49b7ffff" });
    expect(save).not.toHaveBeenCalled();
    await toggle("crime");
    expect(save.mock.calls).toEqual([[STORAGE_KEY, '["crime:closed"]']]);
    card.dispose();
  });

  it.each(["not json", "{}", "null"])("ignores a damaged saved value: %s", (saved) => {
    localStorage.setItem(STORAGE_KEY, saved);
    const { card, open } = mount();
    expect(open()).toEqual(["journey", "crime"]);
    card.dispose();
  });

  it("still remembers sections until a reload when storage is blocked", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const { card, open, render, toggle } = mount();
    await toggle("crime");
    await toggle("cost");
    render({ h3Index: "89195da49b7ffff" });
    expect(open()).toEqual(["journey", "cost"]);
    card.dispose();
  });

  it("keeps the Commute group in place while everything in it changes", async () => {
    const { card, section, toggle, render } = mount();
    await toggle("commute");
    await toggle("journey");
    const group = section("commute");
    const time = group.querySelector<HTMLButtonElement>('[data-mode="p50"]')!;
    time.focus();
    render({ p50Mins: 47, loading: true });
    render({ p50Mins: 48, h3Index: "89195da49b7ffff" });
    expect(section("commute")).toBe(group);
    expect(group.open).toBe(true);
    expect(section("journey").open).toBe(false);
    expect(document.activeElement).toBe(time);
    expect(time.textContent).toContain("48 min");
    card.dispose();
  });

  it("holds the space of the last area's figures while the next one loads", () => {
    const { card, root, render } = mount();
    // Give each part a height of its own, as there is no layout here.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        if (this.matches(".fold--group > .fold__body")) return 500;
        if (this.matches(".fold__body")) return 90;
        return this.matches(".inspector-neighbourhood") ? 300 : 0;
      },
    );
    render({ h3Index: "89195da49b7ffff", loading: true });
    const held = [...root.querySelectorAll<HTMLElement>("[style*=min-height]")];
    const heights = held.map((part) => [
      part.closest<HTMLElement>(".fold")!.dataset.section,
      part.className,
      part.style.minHeight,
    ]);
    // A group leaves out the sections in it, which hold their own.
    expect(heights).toContainEqual(["crime", "fold__body", "90px"]);
    expect(heights.filter(([key]) => key === "neighbourhood")).toEqual([
      ["neighbourhood", "snap-caption loading-mark", "300px"],
    ]);
    card.dispose();
  });

  it("keeps crime in view for an area without other figures", () => {
    const { card, section } = mount({ neighbourhood: undefined });
    const [title, , line] = section("neighbourhood").querySelector("summary")!.children;
    expect(title!.textContent).toBe("Neighbourhood");
    expect(line!.textContent).toBe("Crime above 98% of London \u00b7 Busy area");
    expect(section("crime").textContent).toContain("54.2 per 1,000 residents");
    card.dispose();
  });

  it("says in the closed heading when a line is disrupted now", () => {
    const { card, section } = mount({
      legs: [
        {
          routeName: "Victoria line",
          mode: "tube",
          fromStop: "Victoria",
          toStop: "King's Cross St. Pancras",
          durationMins: 9,
          cancelRatePct: 1,
          p90DelayMins: 4,
        },
      ],
    });
    const status = () => {
      const [group, journey] = ["commute", "journey"].map(
        (key) => section(key).querySelector(".fold__value")!.textContent,
      );
      expect(group).toBe(journey);
      return journey;
    };
    const warnings = () =>
      ["commute", "journey"].map((key) =>
        section(key).classList.contains("fold--warning"),
      );
    const report = (statusSeverity: number, statusSeverityDescription: string) =>
      card.updateLiveStatuses(
        buildTflStatusSnapshot(
          parseTflStatusResponse([
            {
              id: "victoria",
              name: "Victoria",
              modeName: "tube",
              lineStatuses: [{ statusSeverity, statusSeverityDescription }],
            },
          ]),
        ).byLine,
      );
    expect(status()).toBe("");
    report(6, "Severe Delays");
    expect(status()).toBe("Disrupted now");
    expect(warnings()).toEqual([true, true]);
    report(10, "Good Service");
    expect(status()).toBe("");
    expect(warnings()).toEqual([false, false]);
    card.dispose();
  });

  it("keeps everyday neighbourhood rows direct and groups technical rows in a closed sub-fold", async () => {
    const best = { level: 1, matchesPct: 95 } as const;
    const worst = { level: 5, matchesPct: 2 } as const;
    const { card, root, section, toggle } = mount({
      neighbourhood: {
        parkWalkMins: 4,
        greenSpacePct: 28,
        goingOut: { pubs: 6, restaurants: 15, cafes: 8 },
        schoolWalks: { good_any: 5 },
        gpWalkMins: 4,
        gigabitPct: 92,
        broadband100Pct: 98,
        no2Ugm3: 22.4,
        pm25Ugm3: 9.8,
        noiseDb: 50,
        floodPct: 0,
        compared: {
          park: best,
          gigabit: best,
          no2: worst,
          noise: best,
          flood: best,
        },
      },
    });

    const primaryKeys = [
      ...root.querySelectorAll(
        ".inspector-neighbourhood [data-neighbourhood-row]",
      ),
    ].map((row) => row.getAttribute("data-neighbourhood-row"));
    expect(primaryKeys).toEqual([
      "amenities",
      "green",
      "going-out",
      "schools-health",
    ]);

    const env = section("environment");
    expect(env).not.toBeNull();
    expect(section("neighbourhood").contains(env)).toBe(true);
    expect(env.open).toBe(false);
    expect(env.querySelector("h4")?.textContent).toBe("Environment & broadband");
    expect(env.querySelector(".fold__line")?.textContent).toBe(
      "Gigabit 92% \u00b7 Low noise \u00b7 Very low flood risk",
    );

    const secondaryKeys = [
      ...env.querySelectorAll("[data-neighbourhood-row]"),
    ].map((row) => row.getAttribute("data-neighbourhood-row"));
    expect(secondaryKeys).toEqual(["broadband", "air", "noise", "flood"]);
    expect(env.querySelectorAll(".compared-dot")).toHaveLength(4);

    // Expanding the card opens the secondary sub-fold automatically.
    const expand = root.querySelector<HTMLButtonElement>(".expand-button")!;
    flushSync(() => expand.click());
    expect(env.open).toBe(true);
    flushSync(() => expand.click());
    expect(env.open).toBe(false);

    // Opening it manually reveals all notes and remembers the open state.
    await toggle("environment");
    expect(env.open).toBe(true);
    expect(readNote(env, "Broadband")).toBe(notes.speeds);
    expect(readNote(env, "Air Quality")).toBe(notes.air);
    expect(readNote(env, "Road & Rail Noise")).toBe(noiseNote);
    expect(readNote(env, "Flood Risk")).toBe(floodNote);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toContain(
      "environment",
    );
    card.dispose();
  });

  it("handles primary-only, secondary-only, and notable-air environment summaries cleanly", () => {
    const primaryOnly = mount({
      neighbourhood: { parkWalkMins: 4, greenSpacePct: 20 },
    });
    expect(primaryOnly.section("environment")).toBeNull();
    expect(
      primaryOnly.root.querySelectorAll(
        ".inspector-neighbourhood [data-neighbourhood-row]",
      ),
    ).toHaveLength(2);
    primaryOnly.card.dispose();

    const secondaryOnly = mount({
      neighbourhood: { gigabitPct: 88, no2Ugm3: 44, noiseDb: 62, floodPct: 5 },
      crime: undefined,
    });
    expect(
      secondaryOnly.root.querySelector(".inspector-neighbourhood"),
    ).toBeNull();
    expect(
      secondaryOnly
        .section("neighbourhood")
        .querySelector(":scope > summary > .fold__line")?.textContent,
    ).toBe("Gigabit 88% \u00b7 Air above UK limit \u00b7 High noise");
    expect(
      secondaryOnly
        .section("environment")
        .querySelector(".fold__line")?.textContent,
    ).toBe("Gigabit 88% \u00b7 Air above UK limit \u00b7 High noise");
    secondaryOnly.card.dispose();

    const unavailableOnly = mount({
      neighbourhood: { parkWalkMins: 4, noiseDb: null, floodPct: null },
    });
    expect(
      unavailableOnly
        .section("environment")
        .querySelector(".fold__line")?.textContent,
    ).toBe("Unavailable");
    unavailableOnly.card.dispose();

    const partialAir = mount({
      neighbourhood: { parkWalkMins: 4, gigabitPct: 92, no2Ugm3: 22.9 },
    });
    expect(
      partialAir
        .section("environment")
        .querySelector(".fold__line")?.textContent,
    ).toBe("Gigabit 92% \u00b7 Air above WHO");
    partialAir.card.dispose();
  });
});

describe("HexInspectorCard last train home", () => {
  it("shows nothing until a time is known, and then explains it", () => {
    const root = document.createElement("aside");
    const card = new HexInspectorCard(root, () => {});
    card.render(makeExplanation(), "p90", "morning", PIN_A, null, "wasm");
    const line = () => root.querySelector(".last-train");
    expect(line()).toBeNull();
    card.change({ lastTrain: { weeknight: { leaveMins: 1420 } } });
    expect(line()!.textContent).toBe(
      "Last weeknight train home: leave by about 23:40",
    );
    const button = line()!.querySelector("button")!;
    expect(button.getAttribute("aria-label")).toBe("Explain last train home");
    expect(button.getAttribute("aria-description")).toBe(notes.lastTrain);
    card.dispose();
  });
});
