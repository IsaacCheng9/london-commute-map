// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createInitialAppState, type AppState } from "../src/state/appState";
import { notes } from "../src/ui/figureInfo";
import { createMapKey } from "../src/ui/mapKey";
import { noiseNote } from "../src/ui/noiseFlood";
import {
  SCHOOL_KEYS,
  type HexCommuteCell,
  type SchoolKey,
} from "../src/worker/types";
import { readStylesCss } from "./readStylesCss";

const DAY = 'select[aria-label="Kind of day"]';
const HINT = "Choose any area on the map to see its details.";
const loaded: AppState = {
  ...createInitialAppState(),
  loading: false,
  cells: [{} as HexCommuteCell],
};

function mount() {
  const root = document.createElement("aside");
  document.body.append(root);
  const onColour = vi.fn();
  const onDay = vi.fn();
  const onSchool = vi.fn();
  const key = createMapKey(root, onColour, onDay, onSchool);
  const show = (
    change: Partial<AppState> = {},
    {
      totalsDrawn = true,
      lacksFigures = false,
      drawnMode = change.mode ?? loaded.mode,
      hasOutside = false,
      isOutlined = false,
    } = {},
  ) =>
    key.update(
      { ...loaded, ...change },
      { totalsDrawn, drawnMode, lacksFigures, hasOutside, isOutlined },
    );
  show();
  const el = <T extends HTMLElement>(selector: string) =>
    root.querySelector<T>(selector)!;
  return {
    root,
    onColour,
    onDay,
    onSchool,
    show,
    el,
    text: (selector: string) => el(selector).textContent,
    button: (colour: string) =>
      el<HTMLButtonElement>(`[data-overlay-mode="${colour}"]`),
    scale: () =>
      [...root.querySelectorAll(".legend-labels span")].map(
        (label) => label.textContent,
      ),
  };
}

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

it("offers each colour, and marks the one that shows", () => {
  const { root, onColour, show, button } = mount();
  const group = root.querySelector('[role="group"]')!;
  expect(root.getAttribute("aria-label")).toBe("Map colours");
  expect(group.getAttribute("aria-label")).toBe("Colour the map by");
  const buttons = [...group.querySelectorAll("button")];
  expect(buttons.map((choice) => choice.textContent)).toEqual([
    "Commute",
    "Rent",
    "Total cost",
    "Crime",
  ]);
  expect(button("commute").getAttribute("aria-pressed")).toBe("true");
  button("crime").click();
  expect(onColour).toHaveBeenCalledWith("crime");
  show({ overlayMode: "crime" });
  expect(button("crime").getAttribute("aria-pressed")).toBe("true");
  expect(button("crime").classList).toContain("is-active");
  expect(button("commute").getAttribute("aria-pressed")).toBe("false");
  expect(button("crime").disabled).toBe(false);
  expect(button("crime").title).toBe("");

  show({ hasCrime: false });
  expect(button("crime").disabled).toBe(true);
  expect(button("crime").title).toBe("Crime data unavailable in this snapshot");
  expect(button("rent").disabled).toBe(false);
});

it("keeps the other colours in one menu, which names the chosen one", () => {
  const { onColour, show, el, text, button } = mount();
  const menu = el<HTMLSelectElement>(".map-key__more select");
  const choices = () => [...menu.options].filter((option) => !option.hidden);
  expect(menu.getAttribute("aria-label")).toBe("More colours");
  expect(choices().map((option) => option.text)).toEqual([
    "Delay risk",
    "Noise",
    "Air quality",
    "Green space",
    "Parks",
    "Schools",
    "Supermarkets",
    "Gyms",
  ]);
  expect(text(".map-key__more span")).toBe("More");
  expect(menu.selectedOptions[0]!.text).toBe("More");

  menu.value = "quiet";
  menu.dispatchEvent(new Event("change", { bubbles: true }));
  expect(onColour).toHaveBeenCalledWith("quiet");
  show({ overlayMode: "quiet" });
  expect(text(".map-key__more span")).toBe("Noise");
  expect(menu.value).toBe("quiet");
  expect(el(".map-key__more").classList).toContain("is-active");
  expect(button("commute").getAttribute("aria-pressed")).toBe("false");

  show({ overlayMode: "rent" });
  expect(text(".map-key__more span")).toBe("More");
  expect(menu.value).toBe("");
  expect(el(".map-key__more").classList).not.toContain("is-active");
});

it("turns off a colour that the data cannot answer, and says why", () => {
  const { show, el } = mount();
  const option = (value: string) =>
    el<HTMLOptionElement>(`.map-key__more option[value="${value}"]`);
  // Figures load after the map, so offer every colour until they have.
  expect(option("gym").disabled).toBe(false);
  const areaFigures = {
    h3Indexes: ["a"],
    schoolWalkMins: {},
    parkWalkMins: Uint8Array.of(4),
  };
  show({ areaFigures });
  expect(option("parks").disabled).toBe(false);
  expect(option("fragility").disabled).toBe(false);
  expect(option("gym").disabled).toBe(true);
  expect(option("gym").text).toBe("Gyms unavailable in this snapshot");
  expect(option("schools").disabled).toBe(true);
});

it("offers the kinds of school that the data has", () => {
  const { root, onSchool, show, text } = mount();
  const menus = (schoolWalkMins: object, schoolKey: SchoolKey) => {
    const areaFigures = { h3Indexes: ["a"], schoolWalkMins };
    show({ overlayMode: "schools", schoolKey, areaFigures });
    return [...root.querySelectorAll<HTMLSelectElement>(".map-key__row select")]
      .filter((menu) => !menu.hidden)
      .map((menu) => [
        menu.getAttribute("aria-label"),
        menu.selectedOptions[0]!.text,
        menu.options.length,
      ]);
  };
  const mins = Uint8Array.of(4);
  const all = Object.fromEntries(SCHOOL_KEYS.map((key) => [key, mins]));
  expect(menus(all, "outstanding_primary")).toEqual([
    ["Minimum rating", "Outstanding only", 3],
    ["Type of school", "Primary", 3],
  ]);
  expect(text("h2")).toBe("Walk to the nearest school");

  // Change one half of the choice, and keep the other.
  const choose = (name: string, value: string) => {
    const menu = root.querySelector<HTMLSelectElement>(`[aria-label="${name}"]`)!;
    menu.value = value;
    menu.dispatchEvent(new Event("change", { bubbles: true }));
  };
  choose("Minimum rating", "expected");
  expect(onSchool).toHaveBeenLastCalledWith("expected_primary");
  choose("Type of school", "any");
  expect(onSchool).toHaveBeenLastCalledWith("outstanding_any");

  // Older data shows what it has, whatever was asked for.
  expect(menus({ good_any: mins }, "outstanding_primary")).toEqual([
    ["Minimum rating", "Good or better", 1],
    ["Type of school", "Primary or secondary", 1],
  ]);
  show({ overlayMode: "parks" });
  expect(root.querySelector('[aria-label="Minimum rating"]')).toBeNull();
});

const COMMUTE_NOTE_P90 = `${notes.commute} 9 in 10 journeys are quicker.`;

it.each([
  [{}, "Time to King's Cross", COMMUTE_NOTE_P90],
  [{ trip: "evening" }, "Time home from King's Cross", COMMUTE_NOTE_P90],
  [{ coupleMode: true }, "Longer of your two commutes", COMMUTE_NOTE_P90],
  [
    { coupleMode: true, trip: "evening" },
    "Longer of your two commutes home",
    COMMUTE_NOTE_P90,
  ],
  [{ overlayMode: "rent" }, "1-bed rent a month", notes.rent],
  [
    { overlayMode: "rent", rentBedrooms: "all" },
    "All-sizes rent a month",
    notes.rent,
  ],
  [
    { overlayMode: "total", rentBedrooms: "2bed" },
    "2-bed rent, council tax and travel a month",
    notes.areaTotal,
  ],
  [
    { overlayMode: "crime" },
    "Crimes a year for every 1,000 residents",
    notes.crime,
  ],
  [{ overlayMode: "fragility" }, "Minutes a bad day adds", notes.fragility],
  [{ overlayMode: "quiet" }, "Road and rail noise in decibels (dB)", noiseNote],
  [
    { overlayMode: "green" },
    "Share of nearby land that is public green space",
    notes.green,
  ],
  [
    { overlayMode: "parks" },
    "Walk to the nearest park",
    `${notes.amenities} The last colour includes areas with none within 5 km.`,
  ],
  [
    { overlayMode: "supermarket" },
    "Walk to the nearest supermarket",
    `${notes.amenities} The last colour includes areas with none within 5 km.`,
  ],
] satisfies [Partial<AppState>, string, string][])(
  "titles and explains %o",
  (change, title, note) => {
    const { show, text, el } = mount();
    show(change);
    expect(text("h2")).toBe(title);
    const info = el(".figure-info");
    expect(info.getAttribute("aria-label")).toBe(`Explain ${title}`);
    expect(info.getAttribute("aria-description")).toBe(note);
    // The day is about times, so leave it out when the colours are not.
    expect(el(DAY).hidden).toBe(note !== COMMUTE_NOTE_P90);
  },
);

it("hides the day's words with its menu", async () => {
  const style = document.createElement("style");
  // The print styles hide more, and come after the rest.
  style.textContent = (await readStylesCss()).split("@media print")[0]!;
  document.head.append(style);
  const { show, el } = mount();
  const display = () => getComputedStyle(el(DAY).parentElement!).display;
  expect(display()).not.toBe("none");
  show({ overlayMode: "schools" });
  expect(display()).toBe("none");
  style.remove();
});

it("shows each scale, with only the greys that the map can have", () => {
  const { show, text, scale } = mount();
  const keys = () => text(".legend-keys");
  show({ overlayMode: "crime" });
  expect(scale()).toEqual([
    "0\u201340",
    "40\u201360",
    "60\u201380",
    "80\u2013110",
    "110+",
  ]);
  expect(keys()).toBe("No route in timeNo homes or station nearbyNo crime figure");
  show({ overlayMode: "crime", maxCrimePer1k: 80 });
  expect(keys()).toBe("No route in timeNo homes or station nearbyNo crime figure");
  show({ overlayMode: "rent" });
  expect(keys()).toBe("No route in timeNo homes or station nearbyNo rent figure");
  show({ overlayMode: "total" });
  expect(keys()).toBe("No route in timeNo homes or station nearbyTotal not known");
  show({ overlayMode: "fragility" });
  expect(scale()).toEqual(["0 min", "5 min", "10 min", "15 min", "25+ min"]);
  expect(keys()).toBe("No route in timeNo homes or station nearbyNot known");
  show({ overlayMode: "air" });
  expect(scale()).toEqual([
    "0\u20138",
    "8\u201310",
    "10\u201315",
    "15\u201320",
    "20+",
  ]);
  expect(keys()).toBe("No route in timeNo homes or station nearby");
  show({ overlayMode: "quiet" });
  expect(scale()).toEqual([
    "0\u201346 dB",
    "47\u201350 dB",
    "51\u201354 dB",
    "55\u201359 dB",
    "60+ dB",
  ]);
  // More green space is better, so its scale starts from the highest.
  show({ overlayMode: "green" });
  expect(scale()).toEqual([
    "20%+",
    "15\u201319%",
    "10\u201314%",
    "5\u20139%",
    "0\u20134%",
  ]);
  show({ overlayMode: "supermarket" });
  expect(scale()).toEqual([
    "0\u20135 min",
    "6\u201310 min",
    "11\u201320 min",
    "21\u201330 min",
    "31+ min",
  ]);
  expect(keys()).toBe("No route in timeNo homes or station nearby");
  // Name a gap in the figures only while the map shows one.
  for (const [overlayMode, missing] of [
    ["quiet", "Noise not known"],
    ["air", "Air not known"],
    ["green", "Green space not known"],
    ["supermarket", "Walk not known"],
  ] as const) {
    show({ overlayMode }, { lacksFigures: true });
    expect(keys()).toBe(`No route in timeNo homes or station nearby${missing}`);
  }
});

it("explains the line and the paler colours only while the map has them", () => {
  const { show, el, text } = mount();
  const keys = () => text(".legend-keys");
  show({ overlayMode: "rent", maxRentGbp: 1500 });
  expect(keys()).not.toMatch(/Fits|Outside/);
  show({ overlayMode: "rent" }, { hasOutside: true });
  expect(keys()).toBe("No route in timeNo homes or station nearbyNo rent figureOutside your limits");
  const drawn = { hasOutside: true, isOutlined: true };
  show({ overlayMode: "rent", maxRentGbp: 1500 }, drawn);
  expect(keys()).toBe("No route in timeNo homes or station nearbyNo rent figureFitsOutside your limits");

  const bar = () => el(".legend-bar").style.background;
  show({ maxCutoffMins: 45 }, drawn);
  expect(bar()).toMatch(/0\) 50%.* 50%/);
  // Only the commute scale can show where its own limit is.
  show({ overlayMode: "rent", maxCutoffMins: 45 }, drawn);
  expect(bar()).not.toContain("50%");
});

it("matches the map, which shows commutes until the totals are ready", () => {
  const { show, text, button, el } = mount();
  show({ overlayMode: "total" }, { totalsDrawn: false });
  expect(button("total").getAttribute("aria-pressed")).toBe("true");
  expect(text("h2")).toBe("Time to King's Cross");
  expect(el(DAY).hidden).toBe(false);
  expect(text(".legend-keys")).toMatch(/Updating\u2026$/);
  // Some data has no council tax, so no totals are on their way.
  const areaFigures = { ...loaded.areaFigures!, councilTaxBandDGbp: undefined };
  show({ overlayMode: "total", areaFigures }, { totalsDrawn: false });
  expect(text(".legend-keys")).not.toContain("Updating");
});

it("says it is updating until the map shows the new one", () => {
  const { show, text, el } = mount();
  const day = el<HTMLSelectElement>(DAY);
  show({ mode: "scheduled" }, { drawnMode: "p90" });
  // The menu keeps the choice, so that arrow keys carry on from it.
  expect(day.value).toBe("scheduled");
  expect(text(".legend-keys")).toMatch(/Updating\u2026$/);
  show({ mode: "scheduled" });
  expect(text(".legend-keys")).not.toContain("Updating");
  expect(el(".figure-info").getAttribute("aria-description")).toContain(
    "Times come from the timetable.",
  );
});

it("changes the kind of day from the menu", () => {
  const { onDay, show, el } = mount();
  const day = el<HTMLSelectElement>(DAY);
  const label = () => day.previousElementSibling!.textContent;
  expect([...day.options].map((option) => option.text)).toEqual([
    "Scheduled (no delays)",
    "Typical day",
    "Bad day",
  ]);
  expect(day.value).toBe("p90");
  expect(label()).toBe("Bad day");
  day.value = "scheduled";
  day.dispatchEvent(new Event("change", { bubbles: true }));
  expect(onDay).toHaveBeenCalledWith("scheduled");
  show({ mode: "p50" });
  expect(label()).toBe("Typical");
  show({ mode: "scheduled" });
  expect(label()).toBe("Scheduled");
});

it("keeps switcher and inline controls in one dock row, adding a sub-row only for schools", () => {
  const { show, el } = mount();
  const top = el(".map-key__top");
  expect(top.contains(el(".map-key__colours"))).toBe(true);
  expect(top.contains(el(".map-key__row"))).toBe(true);
  expect(top.contains(el(".figure-info"))).toBe(true);
  expect(top.classList.contains("map-key__top--schools")).toBe(false);
  expect(el(".map-key__scale").contains(el(".legend-bar"))).toBe(true);
  expect(el(".map-key__scale").contains(el(".legend-labels"))).toBe(true);
  expect(el(".map-key__scale").contains(el(".legend-keys"))).toBe(true);

  show({ overlayMode: "schools" });
  expect(top.classList.contains("map-key__top--schools")).toBe(true);
  show({ overlayMode: "rent" });
  expect(top.classList.contains("map-key__top--schools")).toBe(false);
});

it("marks contextual limit and missing swatches for inline separation", () => {
  const { root, show } = mount();
  const contextLabels = () =>
    [...root.querySelectorAll(".legend-key--context")].map(
      (node) => node.textContent,
    );
  expect(contextLabels()).toEqual([]);
  show({ overlayMode: "rent" }, { hasOutside: true, isOutlined: true });
  expect(contextLabels()).toEqual([
    "No rent figure",
    "Fits",
    "Outside your limits",
  ]);
});

it("says how to open an area until someone has, even on a later visit", () => {
  const { show, text, el } = mount();
  expect(text(".map-key__line")).toBe(HINT);
  expect(el(".map-key__line").hidden).toBe(false);
  show({ selectedHexId: "89194ad36c3ffff" });
  show();
  expect(el(".map-key__line").hidden).toBe(true);
  expect(mount().el(".map-key__line").hidden).toBe(true);
});

it("still works when the browser blocks storage", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  const { show, el } = mount();
  expect(el(".map-key__line").hidden).toBe(false);
  show({ selectedHexId: "89194ad36c3ffff" });
  expect(el(".map-key__line").hidden).toBe(true);
});

it("leaves the count of areas to the filters, and says when it is behind", () => {
  const { root, show, text } = mount();
  for (const change of [
    {},
    { maxRentGbp: 1500 },
    { overlayMode: "crime" },
    { selectedHexId: "89194ad36c3ffff" },
  ] satisfies Partial<AppState>[]) {
    show(change);
    expect(root.textContent).not.toMatch(/areas? within/);
    expect(text(".legend-keys")).not.toContain("Updating");
    // It takes the place of other words, as a new line would move the filters.
    const parts = root.querySelectorAll("*").length;
    show({ ...change, loading: true });
    expect(text(".legend-keys")).toMatch(/Updating\u2026$/);
    expect(root.querySelectorAll("*")).toHaveLength(parts);
  }
});

it("has no area to offer before the first map, or while picking a place", () => {
  const { show, text, el } = mount();
  show({ cells: [], loading: true });
  expect(el(".map-key__line").hidden).toBe(true);
  expect(text(".legend-keys")).toContain("Updating\u2026");
  show(
    { cells: [], routingError: "Failed", mode: "scheduled" },
    { drawnMode: "p90" },
  );
  expect(el(".map-key__line").hidden).toBe(true);
  expect(text(".legend-keys")).not.toContain("Updating");
  show({ interactionMode: "drop_a" });
  expect(el(".map-key__line").hidden).toBe(true);
});

it("keeps an open explanation, and focus, through a refresh", async () => {
  const { show, el } = mount();
  const button = el<HTMLButtonElement>(".figure-info");
  button.click();
  show();
  await new Promise((resolve) => setTimeout(resolve));
  expect(document.activeElement).toBe(button);
  expect(document.querySelector('[role="tooltip"]')!.textContent).toBe(
    COMMUTE_NOTE_P90,
  );
});

it("makes way for sheets on phones, and for the opening screen", async () => {
  const css = (await readStylesCss()).replace(/\s+/g, " ");
  expect(css).toContain(
    ".app-shell--mobile-sheet-active .map-key, .control-panel--expanded ~ .map-key { visibility: hidden; }",
  );
  expect(css).toMatch(/:has\(~ \.opening-screen\) :is\([^)]*\.map-key/);
});

it("stacks the filters and the map key at the same edge and width", async () => {
  const css = (await readStylesCss()).replace(/\s+/g, " ");
  const rule = (name: string) => css.match(new RegExp(`\\.${name} \\{[^}]*`))![0];
  for (const name of ["control-panel", "map-key"]) {
    expect(rule(name)).toContain("left: calc(16px + env(safe-area-inset-left, 0px));");
    expect(rule(name)).toContain(" width: 372px;");
  }
  expect(rule("control-panel")).toContain(
    "max-height: calc(100dvh - 44px - var(--map-key, 0px));",
  );
});

it("shrinks the search results, not the way to reach them, in short windows", async () => {
  const css = (await readStylesCss()).replace(/\s+/g, " ");
  const rule = (name: string) => css.match(new RegExp(` \\.${name} \\{[^}]*`))![0];
  expect(rule("control-panel__body")).toContain("flex-shrink: 9999;");
  // The opening screen borrows this box, and its grid would close a row that
  // can shrink to nothing.
  expect(rule("control-panel__search")).toContain("display: flex;");
  expect(rule("control-panel__search")).not.toMatch(/min-height|flex-shrink/);
  expect(css).toContain(
    ".control-panel > .control-panel__search { min-height: 0; }",
  );
  expect(rule("search-box")).toContain("min-height: 0;");
  expect(rule("search-input-wrap")).toContain("flex-shrink: 0;");
});

it("narrows the map key with the folded filters", async () => {
  const css = (await readStylesCss()).replace(/\s+/g, " ");
  const folded =
    ".app-shell--panel-open .control-panel:not(.control-panel--expanded)";
  expect(css).toContain(
    `${folded}, ${folded} ~ .map-key { width: min( 372px, 100vw - 462px`,
  );
});

it("puts the map key beside the filters in windows too short to stack them", async () => {
  const css = (await readStylesCss()).replace(/\s+/g, " ");
  const short = css.slice(
    css.indexOf("/* Too short to stack the filters and map key"),
    css.indexOf("/* Lift Top areas above the map key"),
  );
  expect(short).toContain(
    ".control-panel { max-height: calc(100dvh - 32px); }",
  );
  expect(short).toMatch(/\.map-key \{ left: calc\(404px [^}]* max-height: 60dvh;/);
  expect(short).toContain(
    ".shortlist-panel--expanded ~ .map-key { visibility: hidden; }",
  );
});

it("keeps the comparison and its button clear of each other and the map key", async () => {
  const css = (await readStylesCss()).replace(/\s+/g, " ");
  expect(css).toMatch(/\.map-key \{ position: absolute; [^}]* max-height: calc\(100dvh \/ 3\);/);
  expect(css).toMatch(/\.comparison-tray \{ position: absolute; [^}]*bottom: calc\(42px \+ 1rem\);/);
  expect(css).toContain(
    ".comparison-panel--inspector-open .comparison-toggle { left: max(50%, min(100vw - 423px, 411px) + 3.25rem); }",
  );
});

it("makes way for a comparison only where both do not fit", async () => {
  const css = (await readStylesCss()).replace(/\s+/g, " ");
  expect(css).toContain(
    "@media (min-width: 769px) and (max-width: 1039px) { .comparison-panel--expanded ~ .map-key { visibility: hidden; } }",
  );
  expect(css).toContain(
    "@media (min-width: 1040px) and (max-width: 1639px) and (min-height: 501px) { .comparison-panel .comparison-tray { left: calc(50% + 194px); width: min(max(var(--widest), 720px), 100vw - 420px); } }",
  );
});

it("explains blank areas, unless a notice does or the figures are made up", () => {
  const { show, text } = mount();
  const keys = () => text(".legend-keys");
  // Say so from the start, so that the key doesn't grow later.
  show({ loading: true, cells: [] });
  expect(keys()).toContain("No homes or station nearby");
  show({ accessMode: "walk,drive" });
  expect(keys()).toContain("No homes or station nearby");
  show({ accessMode: "drive" });
  expect(keys()).not.toContain("No homes");
  show({ engineSource: "demo" });
  expect(keys()).not.toContain("No homes");
});

it("says that times may change until the buses are in them", () => {
  const { show, el } = mount();
  const words = () => el(".legend-keys").lastChild!.textContent;
  const adding = { busTimes: "adding" } as const;
  show(adding);
  expect(words()).toBe("Adding buses\u2026 times may change");
  show({ ...adding, loading: true });
  expect(words()).toBe("Updating\u2026");
  show({ ...adding, includeBuses: false });
  expect(words()).toBe("No homes or station nearby");
  // An open area says so itself, so don't repeat it.
  show({ ...adding, selectedHexId: "a" });
  expect(words()).toBe("Updating\u2026");
  show({ busTimes: "failed" });
  expect(words()).toBe("No homes or station nearby");
});

it("keeps compact map key layout, zoom wrapping, touch targets, and landscape grid invariants", async () => {
  const nodePathModule = "node:path";
  const nodeUrlModule = "node:url";
  const { dirname, resolve } = (await import(nodePathModule)) as {
    dirname(path: string): string;
    resolve(...segments: string[]): string;
  };
  const { fileURLToPath } = (await import(nodeUrlModule)) as {
    fileURLToPath(url: string): string;
  };
  const mapKeyCss = (
    await readStylesCss(
      resolve(dirname(fileURLToPath(import.meta.url)), "../src/ui/mapKey.css"),
    )
  ).replace(/\s+/g, " ");
  const stylesCss = (await readStylesCss()).replace(/\s+/g, " ");

  // Keep the heading accessible to screen readers without taking a visual row.
  expect(mapKeyCss).toMatch(
    /\.map-key__title \{[^}]*position: absolute;[^}]*width: 1px;[^}]*height: 1px;[^}]*overflow: hidden;[^}]*clip-path: inset\(50%\);/,
  );

  // Allow the colour switcher to wrap cleanly at 125%-150% text zoom.
  const coloursRule = mapKeyCss.match(
    /\.map-key__top > \.map-key__colours \{[^}]*\}/,
  )?.[0];
  expect(coloursRule).toBeDefined();
  expect(coloursRule).not.toContain("flex-wrap: nowrap");
  expect(coloursRule).toContain("flex-wrap: wrap;");
  expect(coloursRule).toContain("flex: 1 0 auto;");
  expect(coloursRule).toContain("max-width: 100%;");

  // Keep wrapped inline controls right-aligned and avoid dangling dividers.
  expect(mapKeyCss).toMatch(/\.map-key__row \{[^}]*margin-left: auto;/);
  expect(mapKeyCss).not.toMatch(/\.legend-key--context[^}]*border-left:/);

  // Preserve >= 32px touch targets on phones and coarse-pointer tablets.
  const touchBlock = mapKeyCss.slice(
    mapKeyCss.indexOf(
      "@media (max-width: 768px), (hover: none) and (pointer: coarse) {",
    ),
    mapKeyCss.indexOf("@media (max-width: 768px) {"),
  );
  expect(touchBlock).toMatch(
    /\.map-key__colours \.segmented-control__btn \{[^}]*min-height: 32px;/,
  );
  expect(touchBlock).toMatch(
    /\.map-key__row > \.label-menu:not\(\[hidden\]\)[^}]*min-height: 32px;/,
  );
  expect(touchBlock).toMatch(
    /\.map-key \.figure-info:not\(\[hidden\]\) \{[^}]*width: 32px;[^}]*height: 32px;/,
  );
  const mobileBlock = mapKeyCss.slice(
    mapKeyCss.indexOf("@media (max-width: 768px) {"),
    mapKeyCss.indexOf("@media (max-width: 375px) {"),
  );
  const mobileControlRules = [
    ...mobileBlock.matchAll(
      /([^{}]*(?:segmented-control__btn|label-menu|figure-info|map-key__row)[^{}]*)\{([^}]*)\}/g,
    ),
  ];
  expect(mobileControlRules.length).toBeGreaterThan(0);
  for (const [, , body] of mobileControlRules) {
    expect(body).not.toMatch(/(?:min-height|height|width):\s*(?:[12]\d|\d)px/);
  }

  // Keep the landscape-phone grid rule in statusPills.css targeting .map-key__scale.
  expect(stylesCss).toMatch(
    /@media \(max-width: 768px\) and \(max-height: 500px\) \{[\s\S]*\.map-key > \.map-key__scale \{ grid-column: 2; \}/,
  );
  expect(stylesCss).not.toContain(
    ".map-key > :is(.legend-bar, .legend-labels, .legend-keys)",
  );
  expect(mapKeyCss).not.toContain(".map-key > .map-key__scale");
});
