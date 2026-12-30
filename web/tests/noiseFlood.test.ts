// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { MAX_RENT_UNCAPPED_GBP } from "../src/map/hexLayer";
import {
  ComparisonPanel,
  type ComparisonPanelViewState,
} from "../src/ui/comparisonPanel";
import { HexInspectorCard } from "../src/ui/inspectorCard";
import { floodReading, noiseReading } from "../src/ui/noiseFlood";
import {
  DEFAULT_COMMUTE_TIMES,
  type HexExplanation,
  type NeighbourhoodSummary,
  type ResolvedPin,
} from "../src/worker/types";

const HEX = "89194ad1683ffff";
const PIN: ResolvedPin = {
  lng: -0.1238,
  lat: 51.5308,
  label: "King's Cross",
  hubId: "kings_cross",
  snappedStationId: "kings_cross",
  snappedStationName: "King's Cross St. Pancras",
  snapWalkMins: 2,
};

function explanation(neighbourhood: NeighbourhoodSummary): HexExplanation {
  return {
    h3Index: HEX,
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
    legs: [],
    degradationDriver: "",
    reliabilityNotice: "",
    neighbourhood,
  };
}

function details(neighbourhood: NeighbourhoodSummary) {
  const root = document.createElement("aside");
  new HexInspectorCard(root, () => {}).render(
    explanation({ parkWalkMins: 4, ...neighbourhood }),
    "p90",
    "morning",
    PIN,
    null,
    "wasm",
    undefined,
    "1bed",
  );
  return (key: string) =>
    root.querySelector(`[data-neighbourhood-row="${key}"]`)?.textContent;
}

function comparisonRow(
  neighbourhood: NeighbourhoodSummary,
  overrides: Partial<ComparisonPanelViewState> = {},
) {
  const root = document.createElement("div");
  new ComparisonPanel(root, {
    onSelectHex: vi.fn(),
    onRemoveHex: vi.fn(),
    onClearAll: vi.fn(),
    onToggleOpen: vi.fn(),
  }).update({
    comparedHexIds: [HEX],
    comparedExplanations: { [HEX]: explanation(neighbourhood) },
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
    selectedHexId: HEX,
    inspectorOpen: true,
    mapPickActive: false,
    loading: false,
    engineSource: "wasm",
    ...overrides,
  });
  return root.querySelector('tr[data-metric="noise-flood"]');
}

afterEach(() => {
  document.body.innerHTML = "";
});

it.each([
  [0, "Low", "<40 dB"],
  [54, "Low", "54 dB"],
  [55, "Medium", "55 dB"],
  [59, "Medium", "59 dB"],
  [60, "High", "60 dB"],
])("labels %i dB as %s", (db, band, text) => {
  expect(noiseReading(db)).toEqual({ band, text });
});

it.each([
  [0, "Low", "<1% of land"],
  [9, "Low", "9% of land"],
  [10, "Medium", "10% of land"],
  [29, "Medium", "29% of land"],
  [30, "High", "30% of land"],
])("labels %i%% of land as %s", (pct, band, text) => {
  expect(floodReading(pct)).toEqual({ band, text });
});

it("never labels an unknown area", () => {
  for (const unknown of [null, undefined]) {
    expect(noiseReading(unknown)).toBeNull();
    expect(floodReading(unknown)).toBeNull();
  }
});

it("shows both readings in area details and says aircraft are excluded", () => {
  const row = details({ noiseDb: 57, floodPct: 4 });
  expect(row("noise")).toContain("Medium (57 dB) \u00b7 excludes aircraft");
  expect(row("flood")).toContain("Low (4% of land)");
});

it("shows unknown areas as unavailable and leaves older files alone", () => {
  const unknown = details({ noiseDb: null, floodPct: null });
  expect(unknown("noise")).toContain("Unavailable");
  expect(unknown("flood")).toContain("Unavailable");
  const older = details({});
  expect(older("amenities")).toBeDefined();
  expect(older("noise")).toBeUndefined();
  expect(older("flood")).toBeUndefined();
});

it("compares both readings in one row", () => {
  const cell = (n: NeighbourhoodSummary) =>
    [...(comparisonRow(n)?.querySelectorAll("td > span") ?? [])].map(
      (line) => line.textContent,
    );
  expect(cell({ noiseDb: 62, floodPct: 12 })).toEqual([
    "High / Medium",
    "62 dB \u00b7 12% of land",
  ]);
  expect(cell({ noiseDb: null, floodPct: 0 })).toEqual([
    "\u2014 / Low",
    "<1% of land",
  ]);
  expect(cell({ noiseDb: null, floodPct: null })).toEqual(["Unavailable"]);
  expect(comparisonRow({ parkWalkMins: 4 })).toBeNull();
});

it.each([
  [true, "\u2026"],
  [false, "Unavailable"],
])("never rates an area without data (loading: %s)", (loading, text) => {
  const row = comparisonRow(
    { noiseDb: 62, floodPct: 12 },
    { comparedHexIds: [HEX, "89194ad1687ffff"], loading },
  );
  expect(row?.querySelectorAll("td")[1]?.textContent).toBe(text);
});

it("explains both readings in the comparison's Neighbourhood heading", () => {
  const note = (neighbourhood: NeighbourhoodSummary) =>
    comparisonRow(neighbourhood)
      ?.closest("tbody")
      ?.querySelector(".comparison-group .figure-info")
      ?.getAttribute("aria-description");
  const text = note({ noiseDb: 62, floodPct: 12 });
  expect(text).toContain("Aircraft aren't included");
  expect(text).toContain("flood defences");
  expect(text).toContain("It can't tell you about one home");
});
