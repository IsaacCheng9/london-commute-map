// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import type { AreaDetailsView } from "../src/app/areaDetails";
import { createInitialAppState } from "../src/state/appState";
import { createComparisonPanel } from "../src/ui/comparison/panel";
import { notes } from "../src/ui/figureInfo";
import { roundCount } from "../src/ui/nearby";
import type {
  HexExplanation,
  NearestPlaces,
  NeighbourhoodSummary,
  ResolvedPin,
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

const explain = (
  neighbourhood: NeighbourhoodSummary,
  h3Index = HEXES[0]!,
): HexExplanation => ({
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
  neighbourhood,
});

function card(
  neighbourhood: NeighbourhoodSummary,
  view: Partial<AreaDetailsView> = {},
) {
  const root = document.createElement("aside");
  const shown = new TestCard(root, () => {});
  shown.change(view);
  shown.render(explain(neighbourhood), "p90", "morning", PIN, null, "wasm");
  const read = (selector: string) => root.querySelector(selector)?.textContent;
  return {
    root,
    row: (key: string) => read(`[data-neighbourhood-row="${key}"] dd`),
    line: read('[data-section="neighbourhood"] .fold__line'),
    note: root
      .querySelector('[data-section="neighbourhood"] .figure-info')
      ?.getAttribute("aria-description"),
  };
}

/** Compare areas, and read a row's label and cells. */
function compare(...areas: readonly NeighbourhoodSummary[]) {
  const root = document.createElement("aside");
  const ids = HEXES.slice(0, areas.length);
  createComparisonPanel(root, {
    onSelectHex: vi.fn(),
    onRemoveHex: vi.fn(),
    onClearAll: vi.fn(),
    onToggleOpen: vi.fn(),
  }).update({
    ...createInitialAppState(),
    comparedHexIds: ids,
    comparedExplanations: Object.fromEntries(
      ids.map((id, i) => [id, explain(areas[i]!, id)]),
    ),
    cells: [],
    open: true,
    activeMode: "p90",
    trip: "morning",
    times: { morningArriveMins: 540, eveningDepartMins: 1080 },
    coupleMode: false,
    pinALabel: "King's Cross",
    pinBLabel: "",
    inspectorOpen: false,
    mapPickActive: false,
    loading: false,
    engineSource: "wasm",
  });
  return {
    best: (metric: string) =>
      [...root.querySelectorAll(`tr[data-metric="${metric}"] td`)].map((cell) =>
        cell.classList.contains("is-best"),
      ),
    row: (metric: string) =>
      root.querySelector(`tr[data-metric="${metric}"]`) &&
      [...root.querySelectorAll(`tr[data-metric="${metric}"] > *`)].map(
        (cell) => cell.textContent,
      ),
    note: root
      .querySelector('[data-metric="group-Neighbourhood"] .figure-info')
      ?.getAttribute("aria-description"),
  };
}

const OLD = { parkWalkMins: 3, supermarketWalkMins: 2, gymWalkMins: 6 };

it("tells supermarkets from convenience stores only where the data does", () => {
  const old = card(OLD);
  expect(old.row("amenities")).toBe("Park 3m \u00b7 Shop 2m \u00b7 Gym 6m");
  expect(old.note).toBe(notes.amenities);

  const text =
    "Park 3m \u00b7 Supermarket 9m \u00b7 Convenience store 2m \u00b7 Gym 6m";
  const area = { ...OLD, supermarketWalkMins: 9, convenienceWalkMins: 2 };
  const now = card(area);
  expect(now.row("amenities")).toBe(text);
  expect(now.line).toBe(text);
  expect(now.note).toBe(notes.amenities + notes.shops);
});

it("says when newer data found no shop within 5 km", () => {
  const { row } = card({ parkWalkMins: 3, convenienceWalkMins: null });
  expect(row("amenities")).toBe(
    "Park 3m \u00b7 Supermarket none within 5\u00a0km \u00b7 Convenience store none within 5\u00a0km",
  );
  // Older data left both a far shop and an unknown one out.
  expect(card({ parkWalkMins: 3 }).row("amenities")).toBe("Park 3m");
});

it("shows a drive where it saves enough, and explains it", () => {
  const area = {
    ...OLD,
    supermarketWalkMins: 37,
    convenienceWalkMins: 11,
    schoolWalks: { good_any: 16 },
    gpWalkMins: 4,
    hospitalWalkMins: null,
  };
  const { root, row, note } = card(area, { drives: true });
  expect(row("amenities")).toBe(
    "Park 3m \u00b7 Supermarket 14m drive \u00b7 Convenience store 11m \u00b7 Gym 6m",
  );
  expect(row("schools-health")).toBe(
    "School (Good+) 9m drive \u00b7 GP 4m \u00b7 Hospital none within 5\u00a0km",
  );
  expect(note).toBe(notes.amenities + notes.shops + notes.driving);
  expect(
    root
      .querySelector('[data-neighbourhood-row="schools-health"] .figure-info')
      ?.getAttribute("aria-description"),
  ).toBe(notes.services + notes.driving);
});

it("names the nearest convenience store", () => {
  const place = { name: "", lat: 51.5, lng: -0.1 };
  const places: NearestPlaces = { convenience: place };
  const { root } = card({ ...OLD, convenienceWalkMins: 2 }, { places });
  const button = root.querySelector('[data-place="convenience"] button')!;
  expect(button.textContent).toBe("Convenience store 2m");
  expect(button.getAttribute("aria-description")).toBe(
    "Unnamed convenience store, nearest convenience store",
  );
});

it.each([
  [0, 0],
  [1, 1],
  [9, 9],
  [10, 10],
  [12, 10],
  [13, 15],
  [97, 95],
  [99, 100],
  [124, 100],
  [125, 150],
  [896, 900],
])("rounds %i places to %i", (count, rounded) => {
  expect(roundCount(count)).toBe(rounded);
});

it("counts pubs, restaurants and caf\u00e9s, and says that some are missing", () => {
  const going = (pubs: number, restaurants: number, cafes: number) =>
    card({ goingOut: { pubs, restaurants, cafes } });
  const { row, note } = going(1, 47, 0);
  expect(row("going-out")).toBe("1 pub \u00b7 45 restaurants \u00b7 0 caf\u00e9s");
  expect(note).toBe(notes.goingOut);
  expect(notes.goingOut).toContain("OpenStreetMap misses some");
  expect(going(0, 0, 0).row("going-out")).toBe("No pubs, restaurants or caf\u00e9s");
  for (const goingOut of [null, undefined]) {
    expect(card({ ...OLD, goingOut }).row("going-out")).toBeUndefined();
  }
});

it.each<[string, NeighbourhoodSummary, string | undefined]>([
  ["older data", { gigabitPct: 62 }, "Gigabit 62%"],
  [
    "every speed",
    { gigabitPct: 0, broadband100Pct: 0, broadband30Pct: 94 },
    "Gigabit 0% \u00b7 100 Mbps 0% \u00b7 30 Mbps 94%",
  ],
  [
    "one share for every speed",
    { gigabitPct: 92, broadband100Pct: 92, broadband30Pct: 92 },
    "Gigabit 92% \u00b7 100 Mbps 92% \u00b7 30 Mbps 92%",
  ],
  [
    "a median speed",
    { gigabitPct: 62, broadband100Pct: 80, broadband30Pct: 99, medianDownloadMbps: 1145 },
    "Gigabit 62% \u00b7 100 Mbps 80% \u00b7 30 Mbps 99% \u00b7 1,145 Mbps median",
  ],
  ["unknown shares", { broadband100Pct: null, broadband30Pct: null }, undefined],
])("shows broadband with %s", (_, area, text) => {
  expect(card({ ...OLD, ...area }).row("broadband")).toBe(text);
});

it("explains the broadband speeds that it shows", () => {
  expect(card({ gigabitPct: 62 }).note).toBe(notes.broadband);
  const area = { gigabitPct: 62, broadband100Pct: 80, broadband30Pct: 99 };
  expect(card(area).note).toBe(notes.speeds);
  expect(card({ ...area, medianDownloadMbps: 145 }).note).toBe(
    notes.speeds + notes.median,
  );
});

it("compares the new figures, with nothing for an unknown area", () => {
  const { row, note } = compare(
    {
      ...OLD,
      convenienceWalkMins: 1,
      goingOut: { pubs: 4, restaurants: 47, cafes: 130 },
      gigabitPct: 62,
      broadband100Pct: 80,
      broadband30Pct: 90,
      medianDownloadMbps: 145,
      no2Ugm3: 9,
    },
    { convenienceWalkMins: null, goingOut: null, broadband100Pct: null },
  );
  expect(row("amenities")).toEqual(["Park / Gym", "3m / 6m", "\u2014"]);
  expect(row("shops")).toEqual([
    "Supermarket / Convenience store",
    "2m / 1m",
    "none within 5\u00a0km / none within 5\u00a0km",
  ]);
  expect(row("going-out")).toEqual([
    "Pubs / Restaurants / Caf\u00e9s",
    "4 / 45 / 150",
    "\u2014",
  ]);
  expect(row("broadband")).toEqual([
    "Gigabit / 100 Mbps / 30 Mbps",
    "62% / 80% / 90%145 Mbps median",
    "\u2014",
  ]);
  expect(row("air")).toEqual([
    "Air (NO\u2082)",
    "9.0 \u00b5g/m\u00b3 (Meets WHO guideline)",
    "\u2014",
  ]);
  expect(note).toBe(
    [
      notes.amenities + notes.shops,
      notes.goingOut,
      notes.speeds + notes.median,
      notes.no2,
    ].join("\n\n"),
  );
});

it("explains a figure in the comparison that only one area has", () => {
  const { note } = compare(OLD, { ...OLD, medianDownloadMbps: 145 });
  expect(note).toContain(notes.median.trim());
});

it("keeps the comparison's old rows for older data", () => {
  const { row, note } = compare({ ...OLD, gigabitPct: 62 });
  expect(row("amenities")).toEqual(["Park / Shop / Gym", "3m / 2m / 6m"]);
  expect(row("broadband")).toEqual(["Gigabit", "62%"]);
  for (const metric of ["shops", "going-out", "air"]) {
    expect(row(metric)).toBeNull();
  }
  expect(note).toBe(
    [notes.amenities, notes.broadband, notes.no2].join("\n\n"),
  );
});

it("shows how much nearby land is green space, where the data has it", () => {
  const now = card({ ...OLD, greenSpacePct: 23 });
  expect(now.row("green")).toBe("23% of nearby land");
  expect(now.note).toBe(`${notes.amenities}\n\n${notes.green}`);
  const rows = [...now.root.querySelectorAll("[data-neighbourhood-row]")];
  expect(rows.map((row) => row.getAttribute("data-neighbourhood-row"))).toEqual(
    ["amenities", "green"],
  );
  // None at all is a figure, unlike an unknown one.
  expect(card({ greenSpacePct: 0 }).row("green")).toBe("0% of nearby land");
  expect(card({ greenSpacePct: null }).row("green")).toBe("Unavailable");
  expect(card(OLD).row("green")).toBeUndefined();
});

it("marks the most green space as best in the comparison", () => {
  const { best, row, note } = compare(
    { ...OLD, greenSpacePct: 0 },
    { ...OLD, greenSpacePct: 23 },
  );
  expect(row("green")).toEqual(["Green space", "0%", "23%"]);
  expect(best("green")).toEqual([false, true]);
  expect(note).toContain(notes.green);
  const unknown = compare({ greenSpacePct: null }, { greenSpacePct: 7 });
  expect(unknown.row("green")).toEqual(["Green space", "\u2014", "7%"]);
  const old = compare(OLD, OLD);
  expect(old.row("green")).toBeNull();
  expect(old.note).not.toContain(notes.green);
});

it.each<[NeighbourhoodSummary, string]>([
  [
    { no2Ugm3: 22, pm25Ugm3: 9 },
    "Above WHO guideline: NO\u2082 22.0 \u00b7 PM2.5 9.0 \u00b5g/m\u00b3",
  ],
  [
    { no2Ugm3: 8, pm25Ugm3: 12 },
    "NO\u2082 8.0 \u00b5g/m\u00b3 (Meets WHO guideline) \u00b7 PM2.5 12.0 \u00b5g/m\u00b3 (Above 2040 target)",
  ],
  [{ no2Ugm3: 22 }, "NO\u2082 22.0 \u00b5g/m\u00b3 (Above WHO guideline)"],
  [{ pm25Ugm3: 9 }, "PM2.5 9.0 \u00b5g/m\u00b3 (Above WHO guideline)"],
])("says a rating once only if both pollutants share it", (area, text) => {
  expect(card(area).row("air")).toBe(text);
});

it("puts a dot beside each figure that it can compare", () => {
  const best = { level: 1, matchesPct: 97 } as const;
  const worst = { level: 5, matchesPct: 0 } as const;
  const area: NeighbourhoodSummary = {
    ...{ parkWalkMins: 3, gymWalkMins: 60, gpWalkMins: 4 },
    schoolWalks: { good_any: 5 },
    ...{ gigabitPct: 40, broadband100Pct: 95, broadband30Pct: 99 },
    ...{ greenSpacePct: 30, no2Ugm3: 22, pm25Ugm3: 9 },
    ...{ noiseDb: 65, floodPct: 0 },
    goingOut: { pubs: 9, restaurants: 9, cafes: 9 },
    compared: {
      ...{ park: best, gym: worst, gp: best, good_any: best },
      ...{ gigabit: worst, mbps100: best, green: best, no2: worst },
      ...{ noise: worst, flood: best },
    },
  };
  const list = ({ root }: ReturnType<typeof card>) =>
    [...root.querySelectorAll<HTMLElement>(".neighbourhood-list .compared-dot")]
      .map((dot) => `${dot.dataset.level} ${dot.parentElement!.textContent}`);
  const onFoot = card(area);
  expect(list(onFoot)).toEqual([
    "1 Park 3m",
    "5 Gym 60m",
    "1 30% of nearby land",
    "1 School (Good+) 5m",
    "1 GP 4m",
    "5 Gigabit 40%",
    "1 100 Mbps 95%",
    "5 NO\u2082 22.0",
    "5 High (65 dB)",
    "1 Low (<1% of land)",
  ]);
  // A dot sets its figure apart, so only one without a dot needs a separator.
  expect(onFoot.row("amenities")).toBe("Park 3m Gym 60m");
  expect(onFoot.row("broadband")).toBe(
    "Gigabit 40% 100 Mbps 95% \u00b7 30 Mbps 99%",
  );
  const says = [...onFoot.root.querySelectorAll(".compared-dot")].map((dot) =>
    dot.getAttribute("aria-label"),
  );
  expect(says[0]).toBe("As good as or better than 97% of the map");
  expect(says[1]).toBe("As good as or better than under 1% of the map");
  expect(onFoot.note).toContain(notes.compared);
  // The colour of a long walk would be wrong beside a short drive.
  expect(list(card(area, { drives: true }))).not.toContain("5 Gym 19m drive");
  expect(card(area, { drives: true }).row("amenities")).toBe(
    "Park 3m \u00b7 Gym 19m drive",
  );
  // Demo data can't compare these, so don't explain dots that aren't there.
  const { compared: _, ...plain } = area;
  expect(list(card(plain))).toEqual([]);
  expect(card(plain).note).not.toContain(notes.compared);
});

it("compares crime with London, except where visitors raise it", () => {
  const dot = (percentileRank: number, highFootfall: boolean) => {
    const root = document.createElement("aside");
    const exp = {
      ...explain(OLD),
      crime: {
        ...{ residentialRatePer1k: 40, totalRatePer1k: 60 },
        ...{ violenceRatePer1k: 9, asbOrderRatePer1k: 9 },
        ...{ burglaryRobberyRatePer1k: 9, vehicleRatePer1k: 9 },
        ...{ percentileRank, highFootfall },
        ...{ monthsCovered: 12, latestYearMonth: 24322 },
      },
    };
    new TestCard(root, () => {}).render(exp, "p90", "morning", PIN, null, "wasm");
    return root.querySelector<HTMLElement>(".inspector-crime .compared-dot")
      ?.dataset.level;
  };
  expect([1, 20, 21, 80, 100].map((rank) => dot(rank, false))).toEqual([
    "1", "1", "2", "4", "5",
  ]);
  expect(dot(90, true)).toBeUndefined();
});
