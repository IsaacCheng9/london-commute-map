// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { HexInspectorCard } from "../src/ui/inspectorCard";
import type { HexExplanation, ResolvedPin } from "../src/worker/types";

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
    satLateMins: 58,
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

    card.render(exp, "sat_late", "morning", PIN_A, null, "wasm");
    expect(container.querySelector(".inspector-card__meta")?.textContent).toContain(
      "6 min cycle home",
    );
    const satRows = Array.from(container.querySelectorAll(".leg-item")).map(
      (node) => node.textContent ?? "",
    );
    expect(satRows.at(-1)).toContain("Cycle home from Hatfield");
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
      s.querySelector("h3")?.textContent?.includes("Pin A"),
    )!;
    const pinBSection = sections.find((s) =>
      s.querySelector("h3")?.textContent?.includes("Pin B"),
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
        .find((s) => s.querySelector("h3")?.textContent?.includes("Pin A"))!
        .querySelectorAll(".leg-item"),
    );
    const pinBEveningRows = Array.from(
      eveningSections
        .find((s) => s.querySelector("h3")?.textContent?.includes("Pin B"))!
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

  it("renders sample count and last sold date under Median Sold Price when present", () => {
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
      "Dalston Junction (Bus)",
    );

    const busTag = container.querySelector(".mode-tag--bus");
    expect(busTag).not.toBeNull();
    expect(busTag?.textContent).toBe("Bus");

    const legRows = Array.from(container.querySelectorAll(".leg-item")).map(
      (node) => node.textContent ?? "",
    );
    expect(legRows[0]).toContain("Walk to Dalston Junction (Bus)");
    expect(legRows[1]).toContain("Bus 38");
    expect(legRows[1]).toContain("Dalston Junction (Bus) \u2192 Angel (Bus)");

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

    // Saturday homebound: same winning bus stop and walk time.
    card.render(
      busWinnerExp,
      "sat_late",
      "morning",
      customOfficePin,
      null,
      "wasm",
    );
    const satRows = Array.from(container.querySelectorAll(".leg-item")).map(
      (node) => node.textContent ?? "",
    );
    expect(satRows[0]).toContain("Walk to Westferry Road (Bus)");
    expect(satRows[0]).toContain("2 min");
    expect(satRows[0]).not.toContain("Canary Wharf");
    expect(satRows[0]).not.toContain("8 min");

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
    ).find((s) => s.querySelector("h3")?.textContent?.includes("Pin B"))!;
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
    ).find((s) => s.querySelector("h3")?.textContent?.includes("Pin B"))!;
    const eveningPinBRows = Array.from(
      eveningPinB.querySelectorAll(".leg-item"),
    ).map((node) => node.textContent ?? "");
    expect(eveningPinBRows[0]).toContain("Walk to Westferry Road (Bus)");
    expect(eveningPinBRows[0]).toContain("2 min");
    expect(eveningPinBRows[0]).not.toContain("Canary Wharf");
    expect(eveningPinBRows[0]).not.toContain("8 min");
  });
});
