// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import type { PeopleKey, PeopleNearby } from "../src/app/people";
import { createInitialAppState } from "../src/state/appState";
import { createComparisonPanel } from "../src/ui/comparison/panel";
import { notes } from "../src/ui/figureInfo";
import {
  DEFAULT_COMMUTE_TIMES,
  type HexExplanation,
  type ResolvedPin,
} from "../src/worker/types";
import { TestCard } from "./areaCard";

const PIN: ResolvedPin = {
  lat: 51.5308,
  lng: -0.1238,
  label: "King's Cross",
  snappedStationId: "kings_cross",
  snappedStationName: "King's Cross St. Pancras",
  snapWalkMins: 2,
};
const HEXES = ["89194ad1683ffff", "89194ad1687ffff"];

const explain = (h3Index: string): HexExplanation => ({
  h3Index,
  bestStationName: "Leyton",
  walkMins: 4,
  scheduledMins: 28,
  p50Mins: 30,
  p90Mins: 35,
  medianRentGbp: 1700,
  medianPriceKGbp: 451,
  legs: [],
  degradationDriver: "",
  reliabilityNotice: "",
  neighbourhood: { parkWalkMins: 6 },
  crime: {
    residentialRatePer1k: 40,
    totalRatePer1k: 60,
    violenceRatePer1k: 20,
    asbOrderRatePer1k: 10,
    burglaryRobberyRatePer1k: 5,
    vehicleRatePer1k: 5,
    percentileRank: 40,
    highFootfall: false,
    monthsCovered: 12,
    latestYearMonth: 202611,
  },
});

/** Give shares, each with the same place among the map's areas. */
const people = (
  shares: Partial<Record<PeopleKey, number>>,
  moreThanPct = 50,
): PeopleNearby =>
  Object.fromEntries(
    Object.entries(shares).map(([key, value]) => [key, { value, moreThanPct }]),
  );
const YOUNG = {
  under15: 8,
  twenties: 34,
  thirtiesForties: 32,
  over65: 7,
  medianAge: 31,
  children: 13,
  privateRent: 38,
};

function openDetails(shown: PeopleNearby | undefined, explanation = explain(HEXES[0]!)) {
  const root = document.createElement("aside");
  const card = new TestCard(root, () => {});
  card.change({ people: shown });
  card.render(explanation, "p90", "morning", PIN, null, "wasm");
  const section = () => root.querySelector<HTMLDetailsElement>('[data-section="people"]');
  return {
    root,
    card,
    section,
    line: () => section()?.querySelector(".fold__line")?.textContent,
    rows: () =>
      [...root.querySelectorAll("[data-people-row]")].map((row) =>
        [...row.children].map(({ textContent }) => textContent),
      ),
  };
}

function compare(...areas: readonly (PeopleNearby | undefined)[]) {
  const root = document.createElement("aside");
  const ids = HEXES.slice(0, areas.length);
  createComparisonPanel(root, {
    onSelectHex: vi.fn(),
    onRemoveHex: vi.fn(),
    onClearAll: vi.fn(),
    onToggleOpen: vi.fn(),
    getPeople: (h3Index) => areas[ids.indexOf(h3Index)],
  }).update({
    ...createInitialAppState(),
    comparedHexIds: ids,
    comparedExplanations: Object.fromEntries(ids.map((id) => [id, explain(id)])),
    open: true,
    activeMode: "p90",
    times: DEFAULT_COMMUTE_TIMES,
    pinALabel: "Bank",
    pinBLabel: "",
    inspectorOpen: false,
  });
  return {
    root,
    metrics: [...root.querySelectorAll<HTMLElement>("tr[data-metric]")].map(
      (row) => row.dataset.metric!,
    ),
    rows: [...root.querySelectorAll('[data-metric^="people-"]')].map((row) =>
      [...row.children].map(({ textContent }) => textContent),
    ),
    note: root
      .querySelector('[data-metric="group-Neighbourhood"] .figure-info')!
      .getAttribute("aria-description")!,
  };
}

beforeEach(() => localStorage.clear());

it("lists who lives nearby in a closed section after Crime", () => {
  const { root, section, line, rows } = openDetails(people(YOUNG));
  const sections = root.querySelectorAll<HTMLElement>(
    '[data-section="neighbourhood"] .fold',
  );
  expect([...sections].map(({ dataset }) => dataset.section)).toEqual([
    "crime",
    "people",
  ]);
  expect(section()!.open).toBe(false);
  expect(section()!.querySelector("h4")!.textContent).toBe("Who lives nearby");
  expect(line()).toBe("34% in their 20s \u00b7 13% of homes with children");
  expect(rows()).toEqual([
    ["Under 15", "8%"],
    ["In their 20s", "34%"],
    ["In their 30s and 40s", "32%"],
    ["65 or over", "7%"],
    ["Homes with children", "13%"],
    ["Homes rented privately", "38%"],
  ]);
});

it("explains in one note that the figures are old and from nearby", () => {
  const { root } = openDetails(people(YOUNG));
  const all = [...root.querySelectorAll(".figure-info")].map((button) =>
    button.getAttribute("aria-description"),
  );
  expect(all.filter((note) => note?.includes("Census"))).toEqual([notes.people]);
  expect(notes.people).toContain("nearby");
  expect(notes.people).toContain("March 2021 Census");
  expect(notes.people).not.toMatch(/this area/i);
});

it("leaves out unknown figures, and the section if there are none", () => {
  const { section, line, rows, card } = openDetails(people({ over65: 0, children: 25 }));
  expect(line()).toBe("25% of homes with children");
  expect(rows()).toEqual([
    ["65 or over", "0%"],
    ["Homes with children", "25%"],
  ]);
  for (const none of [{}, undefined]) {
    card.change({ people: none });
    expect(section()).toBeNull();
  }
});

it("still shows who lives nearby when nothing else about a place is known", () => {
  const { neighbourhood: _, crime: __, ...bare } = explain(HEXES[0]!);
  const { rows, root } = openDetails(people(YOUNG), bare);
  expect(rows()).toHaveLength(6);
  expect(root.querySelector('[data-section="neighbourhood"] .fold__line')!.textContent).toBe(
    "34% in their 20s \u00b7 13% of homes with children",
  );
  expect(openDetails({}, bare).root.querySelector('[data-section="neighbourhood"]')).toBeNull();
});

it("compares areas without marking any as best", () => {
  const { root, rows, note } = compare(
    people(YOUNG),
    people({ ...YOUNG, twenties: 9, over65: 29, children: 20 }),
  );
  expect(rows).toEqual([
    ["People in their 20s / 30s and 40s", "34% / 32%", "9% / 32%"],
    ["People under 15 / 65 or over", "8% / 7%", "8% / 29%"],
    ["Homes with children / rented privately", "13% / 38%", "20% / 38%"],
  ]);
  expect(root.querySelector('[data-metric^="people-"] .is-best')).toBeNull();
  expect(note.split("\n\n").filter((part) => part === notes.people)).toHaveLength(1);
});

it("marks unknown shares, and adds no rows before the figures arrive", () => {
  const { rows } = compare(people({ twenties: 9 }), {});
  expect(rows).toEqual([["People in their 20s / 30s and 40s", "9% / \u2014", "\u2014"]]);
  const known = compare(people(YOUNG), people(YOUNG));
  const waiting = compare(undefined, undefined);
  expect(waiting.rows).toEqual([]);
  expect(waiting.note).not.toContain("Census");
  // Every row from before is still there, in the same order.
  expect(known.metrics.filter((metric) => !metric.startsWith("people-"))).toEqual(
    waiting.metrics,
  );
});

it("never says how a place ranks", () => {
  const low = people(YOUNG, 0);
  const high = people(YOUNG, 90);
  const details = (shown: PeopleNearby) => openDetails(shown).section()!.outerHTML;
  expect(details(low)).toBe(details(high));
  const table = (shown: PeopleNearby) =>
    compare(shown, shown).root.querySelector("table")!.outerHTML.replace(/_r_\w+_/g, "");
  expect(table(low)).toBe(table(high));
});

it("keeps who lives nearby out of rankings, filters and map colours", () => {
  const sources = import.meta.glob<string>("../src/**/*.{ts,tsx}", {
    query: "?raw",
    import: "default",
    eager: true,
  });
  const readers = Object.entries(sources)
    .filter(([, source]) =>
      /"[./\w]*\/(people|peopleNearby)"|\bgetPeople\b/.test(source),
    )
    .map(([path]) => path.replace("../src/", ""));
  // Only fetch these figures and show them. Nothing should judge an area by
  // them, so think twice before adding a file here.
  expect(readers.sort()).toEqual([
    "app/areaDetails.ts",
    "app/areaFacts.ts",
    "app/comparedAreas.ts",
    "main.ts",
    "ui/areaDetails/neighbourhood.tsx",
    "ui/areaDetails/people.tsx",
    "ui/comparison/neighbourhoodRows.tsx",
    "ui/comparison/panel.tsx",
    "ui/comparison/table.tsx",
    "ui/peopleNearby.ts",
  ]);
});
