// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  extractReplacementLines,
  getBackupSeverity,
} from "../src/ui/areaDetails/backups";
import {
  describeDelaysSummaryWithSeverity,
  getBadDayDeltaTier,
} from "../src/ui/areaDetails/commute";
import { shortLineName } from "../src/ui/areaDetails/journeyText";
import { MODE_TAG_COLOURS } from "../src/ui/areaDetails/lineColour";
import { getQuickTripTier } from "../src/ui/areaDetails/quickTrips";
import {
  COMMUTE_TIME_OPTIONS,
  type BackupJourney,
  type Backups,
  type CommuteByTime,
  type HexExplanation,
  type ResolvedPin,
  type RouteLeg,
} from "../src/worker/types";
import { TestCard } from "./areaCard";
import { presetTimes } from "./quickTripTimes";

const PIN_A: ResolvedPin = {
  lng: -0.1238,
  lat: 51.5308,
  label: "King's Cross",
  hubId: "kings_cross",
  snappedStationId: "kings_cross",
  snappedStationName: "King's Cross St. Pancras",
  snapWalkMins: 5,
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

const THAMESLINK_LEG: RouteLeg = {
  routeName: "Thameslink to Brighton",
  mode: "national_rail",
  fromStop: "New Southgate",
  toStop: "King's Cross St. Pancras",
  durationMins: 16,
  cancelRatePct: 5.6,
  p90DelayMins: 7,
};

const CENTRAL_LEG: RouteLeg = {
  routeName: "Central line to Epping",
  mode: "tube",
  fromStop: "Leyton",
  toStop: "Stratford",
  durationMins: 5,
  cancelRatePct: 2.1,
  p90DelayMins: 4,
};

const JUBILEE_LEG: RouteLeg = {
  routeName: "Jubilee line to Stanmore",
  mode: "tube",
  fromStop: "Stratford",
  toStop: "Canary Wharf",
  durationMins: 10,
  cancelRatePct: 1.5,
  p90DelayMins: 3,
};

const TRANSFER_LEG: RouteLeg = {
  routeName: "Transfer",
  fromStop: "Stratford (Central)",
  toStop: "Stratford (Jubilee)",
  durationMins: 3,
  cancelRatePct: 0,
  p90DelayMins: 0,
};

const STATION_ENTRY_LEG: RouteLeg = {
  routeName: "Station entry",
  fromStop: "Leyton",
  toStop: "Leyton (Central)",
  durationMins: 2,
  cancelRatePct: 0,
  p90DelayMins: 0,
};

const STATION_EXIT_LEG: RouteLeg = {
  routeName: "Station exit",
  fromStop: "Canary Wharf (Jubilee)",
  toStop: "Canary Wharf",
  durationMins: 2,
  cancelRatePct: 0,
  p90DelayMins: 0,
};

const PICCADILLY_LEG: RouteLeg = {
  routeName: "Piccadilly line to Uxbridge",
  mode: "tube",
  fromStop: "Arnos Grove",
  toStop: "King's Cross St. Pancras",
  durationMins: 21,
  cancelRatePct: 3.1,
  p90DelayMins: 8,
};

const BUS_257_LEG: RouteLeg = {
  routeName: "Bus 257",
  mode: "bus",
  fromStop: "Leyton",
  toStop: "Stratford",
  durationMins: 9,
  cancelRatePct: 2.0,
  p90DelayMins: 5,
};

const ELIZABETH_LEG: RouteLeg = {
  routeName: "Elizabeth line to Paddington",
  mode: "elizabeth",
  fromStop: "Stratford",
  toStop: "Liverpool Street",
  durationMins: 11,
  cancelRatePct: 1.8,
  p90DelayMins: 4,
};

function makeExplanation(
  overrides: Partial<HexExplanation> = {},
): HexExplanation {
  return {
    h3Index: "89194ad867bffff",
    bestStationName: "New Southgate",
    walkMins: 13,
    accessMode: "walk",
    pinAAccessMode: "walk",
    scheduledMins: 34,
    p50Mins: 36,
    p90Mins: 41,
    medianRentGbp: 1510,
    medianRent1BedGbp: 1510,
    medianPriceKGbp: 460,
    neighbourhood: {
      boroughName: "Barnet",
      outcode: "N11",
      councilTaxBandDGbp: 2136,
      parkWalkMins: 2,
      supermarketWalkMins: 10,
      convenienceWalkMins: 9,
      gymWalkMins: 10,
      compared: {
        park: { level: 1, matchesPct: 92 },
        shop: { level: 3, matchesPct: 48 },
        convenience: { level: 4, matchesPct: 22 },
        gym: { level: 3, matchesPct: 50 },
      },
    },
    legs: [THAMESLINK_LEG],
    degradationDriver:
      "Biggest risk \u2013 Thameslink: New Southgate \u2192 King's Cross St. Pancras, 5.6% cancelled, 7 min late on a bad day (P90)",
    reliabilityNotice: "",
    ...overrides,
  };
}

function makeBackup(
  overrides: Partial<BackupJourney> = {},
): BackupJourney {
  return {
    service: "Thameslink",
    lossMins: 4,
    mins: 38,
    dayMins: 38,
    legs: [PICCADILLY_LEG],
    stationName: "Arnos Grove",
    walkMins: 12,
    accessMode: "walk",
    officeStationName: "King's Cross St. Pancras",
    officeWalkMins: 5,
    leaveArriveMins: [502, 540],
    ...overrides,
  };
}

function makeBackups(backups: BackupJourney[]): Backups {
  return {
    edgeMins: 360,
    workplaces: [
      {
        main: {
          mins: 34,
          dayMins: 41,
          legs: [THAMESLINK_LEG],
          stationName: "New Southgate",
          walkMins: 13,
          accessMode: "walk",
          officeStationName: "King's Cross St. Pancras",
          officeWalkMins: 5,
          leaveArriveMins: [506, 540],
        },
        backups,
      },
    ],
  };
}

const BY_TIME: CommuteByTime = {
  edgeMins: 360,
  times: COMMUTE_TIME_OPTIONS.morning.map(() => 34),
};

async function readMicroVisualsCss(): Promise<string> {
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
    resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../src/ui/areaDetails/microVisuals.css",
    ),
    "utf8",
  );
}

function hexToRgb(hex: string): readonly [number, number, number] {
  const clean = hex.replace("#", "");
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

afterEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
});

describe("Commute order and Bad-day delta cue", () => {
  it("renders Delays directly above If a line stops inside Commute", () => {
    const root = document.createElement("aside");
    document.body.append(root);
    const card = new TestCard(root, () => {});
    card.change({ backups: makeBackups([makeBackup()]), commuteByTime: BY_TIME });
    card.render(makeExplanation(), "p90", "morning", PIN_A, null, "wasm");

    const commuteBody = root.querySelector('[data-section="commute"] > .fold__body')!;
    const subFolds = [
      ...commuteBody.querySelectorAll<HTMLElement>(":scope > .fold"),
    ].map((el) => el.dataset.section);
    expect(subFolds).toEqual(["journey", "reliability", "backups", "by-time"]);

    card.dispose();
  });

  it("applies green, amber, coral, or neutral delta styling on the Bad day button", () => {
    const cases: readonly [number, number, string | null][] = [
      [30, 30, null],
      [30, 33, "low"],
      [30, 34, "medium"],
      [30, 39, "medium"],
      [30, 40, "high"],
    ];
    for (const [scheduledMins, p90Mins, expected] of cases) {
      const exp = makeExplanation({ scheduledMins, p50Mins: scheduledMins + 2, p90Mins });
      expect(getBadDayDeltaTier(exp, "scheduled")).toBeNull();
      expect(getBadDayDeltaTier(exp, "p50")).toBeNull();
      expect(getBadDayDeltaTier(exp, "p90")).toBe(expected);

      const root = document.createElement("aside");
      const card = new TestCard(root, () => {});
      card.render(exp, "p90", "morning", PIN_A, null, "wasm");
      const badDayDelta = root.querySelector(
        '.horizon-stat[data-mode="p90"] .horizon-stat__delta',
      )!;
      expect(badDayDelta.getAttribute("data-delta-tier")).toBe(expected);
      expect(Boolean(badDayDelta.querySelector(".mv-dot"))).toBe(expected !== null);
      if (expected === null) {
        expect(badDayDelta.textContent).toBe("Same time");
      }
      card.dispose();
    }
  });
});

describe("Collapsed Journey compact route strip and line pills", () => {
  it("renders a 6px proportional route strip, walk durations, coloured pills, and total for single-leg routes", () => {
    const root = document.createElement("aside");
    const card = new TestCard(root, () => {});
    card.render(makeExplanation(), "p90", "morning", PIN_A, null, "wasm");

    const summary = root.querySelector('[data-section="journey"] > summary')!;
    expect(summary.querySelector(".fold__value")?.textContent).toBe("34m");

    const segs = [...summary.querySelectorAll<HTMLElement>(".mv-route-strip__seg")];
    expect(segs.map((s) => s.style.flexGrow)).toEqual(["13", "16", "5"]);
    expect(segs.map((s) => s.classList.contains("mv-route-strip__seg--walk"))).toEqual([
      true,
      false,
      true,
    ]);
    expect(segs[1]!.style.backgroundColor).toBe("rgb(180, 5, 83)");

    const pills = [...summary.querySelectorAll<HTMLElement>(".mv-line-pill")];
    expect(pills.map((p) => p.textContent)).toEqual(["Thameslink 16m"]);
    expect(pills[0]!.style.backgroundColor).toBe("rgb(180, 5, 83)");

    const walks = [...summary.querySelectorAll(".mv-journey-meta__walk")].map(
      (w) => w.textContent,
    );
    expect(walks).toEqual(["13m walk", "5m walk"]);

    card.dispose();
  });

  it("renders multi-leg coloured pills and merges adjacent walks cleanly", () => {
    const root = document.createElement("aside");
    const card = new TestCard(root, () => {});
    card.render(
      makeExplanation({
        bestStationName: "Leyton",
        walkMins: 6,
        scheduledMins: 31,
        legs: [
          STATION_ENTRY_LEG,
          CENTRAL_LEG,
          TRANSFER_LEG,
          JUBILEE_LEG,
          STATION_EXIT_LEG,
        ],
      }),
      "p90",
      "morning",
      PIN_B,
      null,
      "wasm",
    );

    const summary = root.querySelector('[data-section="journey"] > summary')!;
    const pills = [...summary.querySelectorAll<HTMLElement>(".mv-line-pill")];
    expect(pills.map((p) => p.textContent)).toEqual(["Central 5m", "Jubilee 10m"]);
    expect(pills[0]!.style.backgroundColor).toBe("rgb(184, 24, 17)");
    expect(pills[1]!.style.backgroundColor).toBe("rgb(75, 82, 88)");

    // Adjacent walk steps merge in the meta row: 6m + 2m entry -> 8m walk,
    // 3m transfer stays separate, and 2m exit + 3m office walk -> 5m walk.
    const walks = [...summary.querySelectorAll(".mv-journey-meta__walk")].map(
      (w) => w.textContent,
    );
    expect(walks).toEqual(["8m walk", "3m walk", "5m walk"]);

    const segs = [...summary.querySelectorAll<HTMLElement>(".mv-route-strip__seg")];
    expect(segs.map((s) => s.style.flexGrow)).toEqual([
      "6",
      "2",
      "5",
      "3",
      "10",
      "2",
      "3",
    ]);

    card.dispose();
  });

  it("omits the route strip and transit pills on direct walk or cycle-only journeys", () => {
    const root = document.createElement("aside");
    const card = new TestCard(root, () => {});
    card.render(
      makeExplanation({
        bestStationName: "King's Cross",
        walkMins: 12,
        directWalkMins: 12,
        scheduledMins: 12,
        legs: [],
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );

    const summary = root.querySelector('[data-section="journey"] > summary')!;
    expect(summary.querySelector(".mv-route-strip")).toBeNull();
    expect(summary.querySelector(".mv-line-pill")).toBeNull();
    expect(summary.querySelector(".fold__line")?.textContent).toBe("Walk all the way");
    expect(summary.querySelector(".fold__value")?.textContent).toBe("12m");

    card.dispose();
  });

  it("renders concise A/B rows with pills in dual-workplace mode and omits strip while loading", () => {
    const root = document.createElement("aside");
    const card = new TestCard(root, () => {});
    card.render(
      makeExplanation({
        pinAStationName: "New Southgate",
        pinAWalkMins: 13,
        pinBStationName: "Stratford",
        pinBWalkMins: 4,
        pinBLegs: [JUBILEE_LEG],
      }),
      "p90",
      "morning",
      PIN_A,
      PIN_B,
      "wasm",
    );

    const summary = root.querySelector('[data-section="journey"] > summary')!;
    expect(summary.querySelector(".mv-route-strip")).not.toBeNull();
    const dualRows = [...summary.querySelectorAll(".mv-journey-dual__row")];
    expect(dualRows).toHaveLength(2);
    expect(
      [...summary.querySelectorAll(".mv-line-pill")].map((p) => p.textContent),
    ).toEqual(["Thameslink 16m", "Jubilee 10m"]);

    // Loading state omits rich route strip.
    card.render(makeExplanation({ loading: true, legs: [] }), "p90", "morning", PIN_A, null, "wasm");
    expect(root.querySelector('[data-section="journey"] .mv-route-strip')).toBeNull();

    card.dispose();
  });

  it("shortens tube, Elizabeth, Overground, rail, and bus names for pills", () => {
    expect(shortLineName("tube", "Piccadilly line to Uxbridge")).toBe("Piccadilly");
    expect(shortLineName("elizabeth", "Elizabeth line to Shenfield")).toBe("Elizabeth");
    expect(shortLineName("overground", "Mildmay to Stratford")).toBe("Mildmay");
    expect(shortLineName("national_rail", "Thameslink to Brighton")).toBe("Thameslink");
    expect(shortLineName("bus", "Bus 257")).toBe("Bus 257");
    expect(shortLineName("bus", "38")).toBe("Bus 38");
    expect(shortLineName("dlr", "DLR to Bank DLR")).toBe("DLR");
  });
});

describe("Delays severity dot thresholds", () => {
  it("classifies every severity threshold accurately including isTooLate and no major risk", () => {
    expect(
      describeDelaysSummaryWithSeverity(
        makeExplanation({
          scheduledMins: 12,
          p90Mins: 12,
          walkMins: 12,
          directWalkMins: 12,
          legs: [],
          degradationDriver: "No rail reliability penalty applies.",
        }),
        PIN_A,
        null,
      ),
    ).toEqual({ line: "No rail delay risk", severity: "none" });

    expect(
      describeDelaysSummaryWithSeverity(
        makeExplanation({
          scheduledMins: 20,
          p90Mins: 20,
          legs: [{ ...CENTRAL_LEG, cancelRatePct: 0.4, p90DelayMins: 0 }],
          degradationDriver: "",
        }),
        PIN_A,
        null,
      ),
    ).toEqual({ line: "No major delay risks", severity: "none" });

    expect(
      describeDelaysSummaryWithSeverity(
        makeExplanation({
          scheduledMins: 20,
          p90Mins: 23,
          legs: [{ ...CENTRAL_LEG, cancelRatePct: 2.1, p90DelayMins: 3 }],
          degradationDriver: "",
        }),
        PIN_A,
        null,
      ).severity,
    ).toBe("mild");

    expect(
      describeDelaysSummaryWithSeverity(
        makeExplanation({
          scheduledMins: 20,
          p90Mins: 27,
          legs: [{ ...THAMESLINK_LEG, cancelRatePct: 5.6, p90DelayMins: 7 }],
          degradationDriver: "",
        }),
        PIN_A,
        null,
      ).severity,
    ).toBe("moderate");

    expect(
      describeDelaysSummaryWithSeverity(
        makeExplanation({
          scheduledMins: 20,
          p90Mins: 32,
          legs: [{ ...THAMESLINK_LEG, cancelRatePct: 5.6, p90DelayMins: 12 }],
          degradationDriver: "",
        }),
        PIN_A,
        null,
      ).severity,
    ).toBe("heavy");

    expect(
      describeDelaysSummaryWithSeverity(
        makeExplanation({
          scheduledMins: 20,
          p90Mins: 36,
          legs: [{ ...THAMESLINK_LEG, cancelRatePct: 5.6, p90DelayMins: 16 }],
          degradationDriver: "",
        }),
        PIN_A,
        null,
      ).severity,
    ).toBe("severe");

    expect(
      describeDelaysSummaryWithSeverity(
        makeExplanation({
          scheduledMins: 20,
          p90Mins: 22,
          legs: [{ ...THAMESLINK_LEG, cancelRatePct: 15.0, p90DelayMins: 2 }],
          degradationDriver: "",
        }),
        PIN_A,
        null,
      ).severity,
    ).toBe("severe");

    expect(
      describeDelaysSummaryWithSeverity(
        makeExplanation({ scheduledMins: 42, p90Mins: null }),
        PIN_A,
        null,
      ),
    ).toEqual({
      line: "A bad day (P90) is too late to time",
      severity: "severe",
    });

    expect(
      describeDelaysSummaryWithSeverity(
        makeExplanation({ scheduledMins: null, p90Mins: null, legs: [] }),
        PIN_A,
        null,
      ),
    ).toEqual({ line: "No delay estimate", severity: null });
  });

  it("renders the severity dot beside the collapsed Delays text", () => {
    const root = document.createElement("aside");
    const card = new TestCard(root, () => {});
    card.render(makeExplanation(), "p90", "morning", PIN_A, null, "wasm");

    const delays = root.querySelector('[data-section="reliability"]')!;
    const dot = delays.querySelector(".mv-dot")!;
    expect(dot).not.toBeNull();
    expect(dot.getAttribute("data-delay-severity")).toBe("moderate");
    expect(dot.getAttribute("aria-hidden")).toBe("true");

    card.dispose();
  });
});

describe("If a line stops Option A1 inline replacement line pills", () => {
  it("extracts deduplicated ordered replacement pills and neutral Walk/Drive fallback pills", () => {
    expect(
      extractReplacementLines(
        makeBackup({
          legs: [BUS_257_LEG, TRANSFER_LEG, ELIZABETH_LEG, BUS_257_LEG],
        }),
      ),
    ).toEqual([
      { key: "Bus 257", label: "Bus 257", colour: "#c62828" },
      { key: "Elizabeth line", label: "Elizabeth", colour: "#533a8a" },
    ]);

    expect(
      extractReplacementLines(makeBackup({ legs: [], accessMode: "walk" })),
    ).toEqual([{ key: "walk", label: "Walk" }]);

    expect(
      extractReplacementLines(makeBackup({ legs: [], accessMode: "cycle" })),
    ).toEqual([{ key: "cycle", label: "Cycle" }]);

    expect(
      extractReplacementLines(makeBackup({ legs: [], accessMode: "drive" })),
    ).toEqual([{ key: "drive", label: "Drive" }]);

    expect(extractReplacementLines(makeBackup({ mins: null, legs: [] }))).toEqual([]);
  });

  it("renders single-line, multi-line, walk/cycle/drive, doubtful, no-route, and !worst summaries plus expanded row dots and pills", () => {
    const root = document.createElement("aside");
    const card = new TestCard(root, () => {});

    // Single-line replacement pill (+4m mild green).
    card.change({ backups: makeBackups([makeBackup()]) });
    card.render(makeExplanation(), "p90", "morning", PIN_A, null, "wasm");
    const backupsFold = () => root.querySelector('[data-section="backups"]')!;
    expect(
      backupsFold().querySelector(":scope > summary > .fold__value")?.textContent,
    ).toBe("38m (+4m)");
    expect(
      backupsFold().querySelector(":scope > summary .mv-dot")?.getAttribute("data-backup-severity"),
    ).toBe("mild");
    expect(
      [...backupsFold().querySelectorAll(":scope > summary .mv-line-pill")].map(
        (p) => p.textContent,
      ),
    ).toEqual(["Piccadilly"]);
    // Expanded individual Backup row includes severity dot beside title and inline replacement pill.
    expect(
      backupsFold().querySelector(".backup .backup__title-row > .mv-dot")?.getAttribute(
        "data-backup-severity",
      ),
    ).toBe("mild");
    expect(
      [...backupsFold().querySelectorAll(".backup .backup__via .mv-line-pill")].map(
        (p) => p.textContent,
      ),
    ).toEqual(["Piccadilly"]);

    // Multi-line replacement pills (+14m heavy orange).
    card.change({
      backups: makeBackups([
        makeBackup({
          mins: 48,
          dayMins: 48,
          lossMins: 14,
          legs: [BUS_257_LEG, TRANSFER_LEG, ELIZABETH_LEG],
        }),
      ]),
    });
    expect(
      backupsFold().querySelector(":scope > summary > .fold__value")?.textContent,
    ).toBe("48m (+14m)");
    expect(
      backupsFold().querySelector(":scope > summary .mv-dot")?.getAttribute("data-backup-severity"),
    ).toBe("heavy");
    expect(
      backupsFold().querySelector(".backup .backup__title-row > .mv-dot")?.getAttribute(
        "data-backup-severity",
      ),
    ).toBe("heavy");
    expect(
      [...backupsFold().querySelectorAll(":scope > summary .mv-line-pill")].map(
        (p) => p.textContent,
      ),
    ).toEqual(["Bus 257", "Elizabeth"]);

    // Walk-only fallback renders neutral Walk pill.
    card.change({
      backups: makeBackups([
        makeBackup({ mins: 42, dayMins: 42, lossMins: 8, legs: [], accessMode: "walk" }),
      ]),
    });
    const walkPill = backupsFold().querySelector(":scope > summary .mv-line-pill")!;
    expect(walkPill.textContent).toBe("Walk");
    expect(walkPill.classList.contains("mv-line-pill--neutral")).toBe(true);

    // Cycle-only fallback renders neutral Cycle pill.
    card.change({
      backups: makeBackups([
        makeBackup({ mins: 40, dayMins: 40, lossMins: 6, legs: [], accessMode: "cycle" }),
      ]),
    });
    const cyclePill = backupsFold().querySelector(":scope > summary .mv-line-pill")!;
    expect(cyclePill.textContent).toBe("Cycle");
    expect(cyclePill.classList.contains("mv-line-pill--neutral")).toBe(true);

    // Doubtful finite backup shows "At most 80m (+53m)" in summary value.
    card.change({
      backups: {
        edgeMins: 360,
        workplaces: [
          {
            main: {
              mins: 27,
              dayMins: 27,
              legs: [THAMESLINK_LEG],
              stationName: "New Southgate",
              walkMins: 13,
              accessMode: "walk",
              officeStationName: "King's Cross St. Pancras",
              officeWalkMins: 5,
              leaveArriveMins: [443, 470],
            },
            backups: [
              makeBackup({
                mins: 80,
                dayMins: 80,
                lossMins: 53,
                legs: [PICCADILLY_LEG],
              }),
            ],
          },
        ],
      },
    });
    card.render(
      makeExplanation(),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
      { morningArriveMins: 470 },
    );
    expect(
      backupsFold().querySelector(":scope > summary > .fold__value")?.textContent,
    ).toBe("At most 80m (+53m)");
    expect(
      backupsFold().querySelector(".backup .backup__title-row > .mv-dot")?.getAttribute(
        "data-backup-severity",
      ),
    ).toBe("severe");

    // Leaving sooner (longerMins === undefined) shows time value and summary note.
    card.change({
      backups: {
        edgeMins: 360,
        workplaces: [
          {
            main: {
              mins: 27,
              dayMins: 27,
              legs: [THAMESLINK_LEG],
              stationName: "New Southgate",
              walkMins: 13,
              accessMode: "walk",
              officeStationName: "King's Cross St. Pancras",
              officeWalkMins: 5,
              leaveArriveMins: [513, 540],
            },
            backups: [
              makeBackup({
                mins: 22,
                dayMins: 22,
                lossMins: 13,
                legs: [PICCADILLY_LEG],
              }),
            ],
          },
        ],
      },
    });
    card.render(makeExplanation(), "p90", "morning", PIN_A, null, "wasm");
    expect(
      backupsFold().querySelector(":scope > summary > .fold__value")?.textContent,
    ).toBe("22m");
    expect(
      backupsFold().querySelector(":scope > summary .mv-backup-summary__note")?.textContent,
    ).toContain("leaving 18 min sooner");

    // Drive backup shows driving note in summary (both when longer and when longerMins is undefined).
    card.change({
      backups: makeBackups([
        makeBackup({
          mins: 45,
          dayMins: 45,
          lossMins: 11,
          accessMode: "drive",
          legs: [PICCADILLY_LEG],
        }),
      ]),
    });
    expect(
      backupsFold().querySelector(":scope > summary > .fold__value")?.textContent,
    ).toBe("45m (+11m)");
    expect(
      backupsFold().querySelector(":scope > summary .mv-backup-summary__note")?.textContent,
    ).toContain("driving to the station");

    card.change({
      backups: makeBackups([
        makeBackup({
          mins: 29,
          dayMins: 29,
          lossMins: 0,
          accessMode: "drive",
          legs: [PICCADILLY_LEG],
        }),
      ]),
    });
    expect(
      backupsFold().querySelector(":scope > summary > .fold__value")?.textContent,
    ).toBe("29m");
    expect(
      backupsFold().querySelector(":scope > summary .mv-backup-summary__note")?.textContent,
    ).toContain("driving to the station");

    // No route renders coral severe dot in both collapsed summary and expanded row.
    card.change({
      backups: makeBackups([makeBackup({ mins: null, lossMins: Infinity, legs: [] })]),
    });
    expect(
      backupsFold().querySelector(":scope > summary > .fold__value")?.textContent,
    ).toBe("No route");
    expect(
      backupsFold().querySelector(":scope > summary .mv-dot")?.getAttribute("data-backup-severity"),
    ).toBe("severe");
    expect(
      backupsFold().querySelector(".backup .backup__title-row > .mv-dot")?.getAttribute(
        "data-backup-severity",
      ),
    ).toBe("severe");

    // No worse backup (!worst) keeps green dot on summary and "good" dot on "About as long" expanded row.
    card.change({ backups: makeBackups([]) });
    expect(
      backupsFold().querySelector(":scope > summary .mv-dot")?.getAttribute("data-backup-severity"),
    ).toBe("good");
    expect(
      backupsFold().querySelector(":scope > summary > .fold__line")?.textContent,
    ).toBe("Another way takes about as long");
    expect(
      backupsFold().querySelector(":scope > summary > .fold__value")?.textContent,
    ).toBe("");
    expect(
      backupsFold().querySelector(".backup .backup__title-row > .mv-dot")?.getAttribute(
        "data-backup-severity",
      ),
    ).toBe("good");

    expect(getBackupSeverity(undefined)).toBe("good");
    expect(
      getBackupSeverity({
        without: "without Thameslink",
        time: "About as long",
        change: "",
        isDoubtful: false,
        rank: 0,
      }),
    ).toBe("good");

    card.dispose();
  });
});

describe("Collapsed Monthly cost stacked bar and colour key", () => {
  it("renders formatted total, 5px proportional stacked bar, colour swatches, and unusual travel options", () => {
    const root = document.createElement("aside");
    const card = new TestCard(root, () => {});
    card.change({
      travel: { officeDays: 3, railcard: "anytime", parkingGbp: 8 },
    });
    card.render(
      makeExplanation({
        bestStationName: "Brixton",
        legs: [
          {
            routeName: "Victoria line to Walthamstow Central",
            mode: "tube",
            fromStop: "Brixton",
            toStop: "King's Cross St. Pancras",
            viaStops: [],
            durationMins: 16,
            cancelRatePct: 1,
            p90DelayMins: 3,
          },
        ],
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );

    const costSummary = root.querySelector('[data-section="cost"] > summary')!;
    expect(costSummary.querySelector(".fold__value")?.textContent).toMatch(
      /^\u00a3[\d,]+\/mo$/,
    );

    const segs = [...costSummary.querySelectorAll<HTMLElement>(".mv-cost-bar__seg")];
    expect(segs.map((s) => s.dataset.costPart)).toEqual(["rent", "tax", "travel"]);
    expect(segs.map((s) => s.style.backgroundColor)).toEqual([
      "rgb(11, 110, 110)",
      "rgb(217, 138, 18)",
      "rgb(123, 75, 148)",
    ]);
    expect(costSummary.querySelectorAll(".mv-swatch")).toHaveLength(3);
    const noteText = costSummary.querySelector(".mv-cost-note")?.textContent ?? "";
    expect(noteText).toContain("3 days a week");
    expect(noteText).not.toMatch(/^,/);

    card.dispose();
  });

  it("omits the swatch for a GBP 0 travel component when rent and tax are positive", () => {
    const root = document.createElement("aside");
    const card = new TestCard(root, () => {});
    card.render(
      makeExplanation({
        bestStationName: "King's Cross",
        walkMins: 10,
        directWalkMins: 10,
        legs: [],
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );

    const costSummary = root.querySelector('[data-section="cost"] > summary')!;
    const segs = [...costSummary.querySelectorAll<HTMLElement>(".mv-cost-bar__seg")];
    expect(segs.map((s) => s.dataset.costPart)).toEqual(["rent", "tax"]);
    expect(costSummary.querySelectorAll(".mv-swatch")).toHaveLength(2);
    const travelKey = costSummary.querySelector('.mv-cost-key[data-cost-part="travel"]')!;
    expect(travelKey.textContent).toBe("Travel \u00a30");
    expect(travelKey.querySelector(".mv-swatch")).toBeNull();

    card.dispose();
  });

  it("omits the stacked bar when fewer than 2 positive components exist or while loading", () => {
    const root = document.createElement("aside");
    const card = new TestCard(root, () => {});
    card.render(
      makeExplanation({
        medianRent1BedGbp: 1510,
        neighbourhood: undefined,
        legs: [],
        bestStationName: "King's Cross",
        walkMins: 10,
        directWalkMins: 10,
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );
    expect(root.querySelector('[data-section="cost"] .mv-cost-bar')).toBeNull();

    card.render(makeExplanation({ loading: true }), "p90", "morning", PIN_A, null, "wasm");
    expect(root.querySelector('[data-section="cost"] .mv-cost-bar')).toBeNull();

    card.dispose();
  });
});

describe("Collapsed Neighbourhood inline ComparedDots", () => {
  it("renders inline ComparedDots for primary amenities and non-high-footfall crime", () => {
    const root = document.createElement("aside");
    const card = new TestCard(root, () => {});
    card.render(
      makeExplanation({
        crime: {
          residentialRatePer1k: 54.2,
          totalRatePer1k: 64.8,
          violenceRatePer1k: 21.4,
          asbOrderRatePer1k: 18.1,
          burglaryRobberyRatePer1k: 7.5,
          vehicleRatePer1k: 7.2,
          percentileRank: 37,
          highFootfall: false,
          monthsCovered: 12,
          latestYearMonth: 2026 * 12 + 9,
        },
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );

    const nbhdSummary = root.querySelector('[data-section="neighbourhood"] > summary')!;
    const items = [...nbhdSummary.querySelectorAll(".mv-nbhd-item")];
    expect(items.map((el) => el.textContent)).toEqual([
      "Park 2m",
      "Supermarket 10m",
      "Convenience store 9m",
      "Gym 10m",
      "Crime above 36% of London",
    ]);
    // All 4 compared amenities + crime get a ComparedDot.
    expect(nbhdSummary.querySelectorAll(".mv-nbhd-item > .compared-dot")).toHaveLength(5);

    card.dispose();
  });

  it("falls back to plain text when no compared levels or crime dots exist", () => {
    const root = document.createElement("aside");
    const card = new TestCard(root, () => {});
    card.render(
      makeExplanation({
        neighbourhood: { parkWalkMins: 3, gymWalkMins: 8 },
        crime: undefined,
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );

    const nbhdSummary = root.querySelector('[data-section="neighbourhood"] > summary')!;
    expect(nbhdSummary.querySelector(".mv-nbhd-summary")).toBeNull();
    expect(nbhdSummary.querySelector(".fold__line")?.textContent).toBe(
      "Park 3m \u00b7 Gym 8m",
    );

    card.dispose();
  });
});

describe("Quick Trips 2x2 grid, time-tier dots, and Saturday all-night pill", () => {
  it("classifies London hubs and airports with their respective duration tiers", () => {
    expect(getQuickTripTier("Soho", 25)).toBe("fast");
    expect(getQuickTripTier("Soho", 45)).toBe("good");
    expect(getQuickTripTier("Shoreditch", 60)).toBe("moderate");
    expect(getQuickTripTier("Shoreditch", 75)).toBe("slow");
    expect(getQuickTripTier("Soho", 90)).toBe("far");

    expect(getQuickTripTier("Heathrow", 48)).toBe("fast");
    expect(getQuickTripTier("Heathrow", 65)).toBe("good");
    expect(getQuickTripTier("Gatwick", 85)).toBe("moderate");
    expect(getQuickTripTier("Gatwick", 105)).toBe("slow");
    expect(getQuickTripTier("Gatwick", 120)).toBe("far");
  });

  it("renders the 2x2 preset grid, custom places below, and All night pill when trains run all night", () => {
    const root = document.createElement("aside");
    const card = new TestCard(root, () => {});
    card.change({ lastTrain: { saturday: { leaveMins: 1630, nightGapMins: 18 } } });
    card.render(
      makeExplanation({
        weekdayQuickTrips: true,
        quickTrips: {
          presets: presetTimes({
            Soho: 28,
            Shoreditch: 44,
            Heathrow: 66,
            Gatwick: 92,
          }),
          places: [
            {
              label: "Gym HQ",
              lat: 51.52,
              lng: -0.1,
              times: { scheduledMins: 18, p50Mins: 20, p90Mins: 22 },
            },
          ],
          saturdayHomeMins: 42,
        },
      }),
      "p90",
      "morning",
      PIN_A,
      null,
      "wasm",
    );

    const qt = root.querySelector('[data-section="quick-trips"]')!;
    const grid = qt.querySelector(".mv-qt-grid")!;
    expect(grid).not.toBeNull();
    const cells = [...grid.querySelectorAll<HTMLElement>(".mv-qt-cell")];
    expect(
      cells.map((c) => [
        c.dataset.quickTrip,
        c.querySelector(".mv-dot")?.getAttribute("data-trip-tier"),
        c.querySelector(".mv-qt-cell__time")?.textContent,
      ]),
    ).toEqual([
      ["Soho", "fast", "28m"],
      ["Shoreditch", "good", "44m"],
      ["Heathrow", "good", "66m"],
      ["Gatwick", "slow", "92m"],
    ]);

    // Custom added place sits below the 2x2 grid.
    expect(grid.nextElementSibling?.className).toBe("inspector-quick-trips__place");
    expect(qt.querySelector(".inspector-quick-trips__place")?.textContent).toBe("Gym HQ22m");

    // All night pill accompanies full last-train detail text.
    const last = qt.querySelector(".inspector-quick-trips__last")!;
    expect(last.querySelector(".mv-all-night-pill")?.textContent).toBe("All night");
    expect(last.querySelector(".inspector-quick-trips__last-text")?.textContent).toContain(
      "run all night",
    );

    card.dispose();
  });
});

describe("microVisuals.css print and WCAG AA invariants", () => {
  it("preserves explicit min-height and exact print colours on every dot, bar, and swatch", async () => {
    const css = await readMicroVisualsCss();
    const requiredRules = [
      { selector: ".inspector-card .mv-dot", minHeight: "7px" },
      { selector: ".inspector-card .horizon-stat__delta > .mv-dot", minHeight: "6px" },
      { selector: ".inspector-card .mv-route-strip", minHeight: "6px" },
      { selector: ".inspector-card .mv-route-strip__seg", minHeight: "6px" },
      { selector: ".inspector-card .mv-cost-bar", minHeight: "5px" },
      { selector: ".inspector-card .mv-cost-bar__seg", minHeight: "5px" },
      { selector: ".inspector-card .mv-swatch", minHeight: "7px" },
      { selector: ".inspector-card .mv-nbhd-item > .compared-dot", minHeight: "7px" },
    ];
    for (const { selector, minHeight } of requiredRules) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      expect(match, `Missing rule for ${selector}`).not.toBeNull();
      expect(match![1], `${selector} must set min-height: ${minHeight}`).toContain(
        `min-height: ${minHeight}`,
      );
    }

    for (const selector of [
      ".inspector-card .mv-dot",
      ".inspector-card .mv-line-pill",
      ".inspector-card .mv-route-strip__seg",
      ".inspector-card .mv-cost-bar__seg",
      ".inspector-card .mv-swatch",
      ".inspector-card .mv-all-night-pill",
    ]) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      expect(match, `Missing rule for ${selector}`).not.toBeNull();
      expect(match![1]).toContain("print-color-adjust: exact;");
      expect(match![1]).toContain("forced-color-adjust: none;");
    }

    const smallFonts = [...css.matchAll(/font-size:\s*([\d.]+)rem/g)].filter(
      ([, rem]) => Number(rem) < 0.75,
    );
    expect(smallFonts).toEqual([]);

    const qtTimeRule = css.match(/\.inspector-card \.mv-qt-cell__time\s*\{([^}]*)\}/);
    expect(qtTimeRule).not.toBeNull();
    expect(qtTimeRule![1]).not.toContain("white-space: nowrap");
    expect(qtTimeRule![1]).toContain("overflow-wrap: break-word;");
    expect(qtTimeRule![1]).toContain("text-align: right;");
    expect(css).not.toMatch(/\.mv-cost-note\s*\{[^}]*margin-left:\s*-/);
  });

  it("ensures every line pill colour meets WCAG AA (>= 4.5:1) with white text", async () => {
    for (const [token, hex] of Object.entries(MODE_TAG_COLOURS)) {
      const ratio = contrastRatio(hex, "#ffffff");
      expect(ratio, `${token} (${hex}) contrast with #ffffff`).toBeGreaterThanOrEqual(4.5);
    }
    // Bad-day delta text tints parsed from CSS also meet WCAG AA on white and active teal tint (#e1eded).
    const css = await readMicroVisualsCss();
    for (const tier of ["low", "medium", "high"] as const) {
      const selector = `.inspector-card .horizon-stat__delta--${tier}`;
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const rule = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      expect(rule, `Missing CSS rule for ${selector}`).not.toBeNull();
      const colourMatch = rule![1]!.match(/(?:^|[;\s])color:\s*(#[0-9a-fA-F]{6})\b/);
      expect(colourMatch, `Missing hex color in ${selector}`).not.toBeNull();
      const hex = colourMatch![1]!;
      expect(
        contrastRatio(hex, "#ffffff"),
        `${selector} (${hex}) contrast with #ffffff`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(hex, "#e1eded"),
        `${selector} (${hex}) contrast with #e1eded`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});
