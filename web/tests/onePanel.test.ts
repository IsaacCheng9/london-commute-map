// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { FLATS_STORAGE_KEY } from "../src/state/flats";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import {
  getOfficeHub,
  type EngineSource,
  type IsochroneResponse,
  type SnapshotExtras,
  type WorkerRequest,
  type WorkerResponse,
} from "../src/worker/types";
import { moveSlider } from "./moveSlider";
import { readStylesCss } from "./readStylesCss";
import { chooseOffice, pickOnMap } from "./workplaceBoxes";

const COMPACT_QUERY = "(min-width: 769px) and (max-width: 1639px)";
const EXPAND_QUERY = "(min-width: 1280px)";
const engine = new LondonDemoEngine();
const hatfield = engine.getStationHex("hatfield")!;
const stratford = engine.getStationHex("stratford")!;
const surbiton = engine.getStationHex("surbiton")!;
const five = [
  stratford,
  ...["brixton", "richmond", "canary_wharf", "clapham_junction"].map(
    (id) => engine.getStationHex(id)!,
  ),
];

const { map, listeners } = vi.hoisted(() => ({
  listeners: new Map<string, (event: unknown) => void>(),
  map: {
    easeTo: vi.fn(),
    fitBounds: vi.fn(),
    getZoom: vi.fn(() => 10),
    isMoving: vi.fn(() => false),
    // Put every place in the middle of a 960px map unless a test moves it.
    project: vi.fn((_place: [number, number]) => ({ x: 480, y: 500 })),
  },
}));
let clicked = hatfield;

vi.mock("maplibre-gl", () => {
  const noop = () => {};
  const source = { setData: noop };
  const container = { clientWidth: 960, clientHeight: 1080 };
  const on = (name: string, ...args: ((event: unknown) => void)[]) =>
    listeners.set(name, args.at(-1)!);
  const known: Record<string, unknown> = {
    ...map,
    on,
    once: on,
    getContainer: () => container,
    getCanvas: () => document.createElement("canvas"),
    getSource: () => source,
    isSourceLoaded: () => true,
    refreshTiles: noop,
    triggerRepaint: noop,
    queryRenderedFeatures: () => [{ properties: { h3Index: clicked } }],
  };
  class Marker {
    setLngLat = () => this;
    addTo = () => this;
    getElement = () => document.createElement("div");
    remove = () => this;
  }
  return {
    default: {
      addProtocol: noop,
      NavigationControl: class {},
      AttributionControl: class {},
      ScaleControl: class {},
      Marker,
      Map: class {
        constructor() {
          return new Proxy(known, { get: (o, key: string) => o[key] ?? noop });
        }
      },
    },
  };
});

let compact = true;
let phone = false;
let printing = false;
let hasRoom = true;
/** Whether Top areas stays open beside an area's details. */
let docks = false;
let hasBuses = false;
/** Changes the next maps that the worker returns. */
let changeMap: ((map: IsochroneResponse) => WorkerResponse) | null = null;
let onLayoutChange: Map<string, (event?: object) => void>;
let asked: WorkerRequest[] = [];
/** Requests whose answers a test holds back, to see the page without them. */
let holding: WorkerRequest["type"][] = [];
let held: (() => void)[] = [];
/** What this map's data has besides times, for tests that need more. */
let extras: SnapshotExtras = {};
let engineSource: EngineSource = "demo";
let port: EventTarget & { postMessage: (message: WorkerRequest) => void };
const el = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const shell = () => document.querySelector("main")!.classList;
const toggle = () => el(".control-panel__mobile-toggle");
const expandButton = () => el(".expand-button");
const settle = () => vi.advanceTimersByTimeAsync(0);
const filtersOpen = () => toggle().getAttribute("aria-expanded") === "true";
const press = (key: string) =>
  window.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }));

/** Mirror the stylesheet's rules for hiding panels, which jsdom ignores. */
function isVisible(this: Element): boolean {
  if (!this.isConnected || this.closest("[hidden]")) return false;
  if (this.closest(".mobile-top-chrome")) return phone;
  if (this.closest("#inspector-card details:not([open]) > .fold__body")) {
    return false;
  }
  if (this.matches(".expand-button")) return hasRoom;
  if (phone && this.closest("#control-panel")) {
    return el("#control-panel").classList.contains("control-panel--expanded");
  }
  const folded =
    compact &&
    shell().contains("app-shell--panel-open") &&
    !el("#control-panel").classList.contains("control-panel--expanded");
  if (this.matches(".control-panel__mobile-toggle")) {
    return compact && shell().contains("app-shell--panel-open");
  }
  if (this.closest(".control-panel__header, .control-panel__body")) {
    return !folded;
  }
  if (compact && this.closest(".inspector-card")) {
    return folded && el(".comparison-tray").hidden === true;
  }
  return true;
}

/** Resize across a threshold, reporting it in the order Chrome does. */
function resize(to: "phone" | "compact" | "wide", print = printing): void {
  const crossed = [
    ...((to === "phone") !== phone ? ["(max-width: 768px)"] : []),
    ...((to === "compact") !== compact ? [COMPACT_QUERY] : []),
  ];
  phone = to === "phone";
  compact = to === "compact";
  const focused = document.activeElement as HTMLElement;
  // Printing neither drops the focus nor resizes the map.
  if (!print && !focused.checkVisibility()) focused.blur();
  for (const query of crossed) onLayoutChange.get(query)!();
  if (!print) listeners.get("resize")!({});
}

/** Lay the panels out as Chrome does at 960x1080, which jsdom cannot. */
function placePanels(): void {
  for (const [selector, rect] of [
    ["#inspector-card", { left: window.innerWidth - 430 }],
    ["#control-panel", { bottom: 107, right: 388 }],
    [".comparison-tray", { top: window.innerHeight - 500 }],
  ] as const) {
    vi.spyOn(el(selector), "getBoundingClientRect").mockReturnValue(
      rect as Partial<DOMRect> as DOMRect,
    );
  }
}

/** Search for a place and choose the first result. */
function choosePlace(name: string): void {
  const input = el('[aria-label="Search location"]') as HTMLInputElement;
  input.value = name;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  el(".search-result__main").click();
}

/** Return the latest move that keeps places clear of a panel. */
function lastFit() {
  const [bounds, options] = map.fitBounds.mock.lastCall!;
  return { bounds, ...options };
}

async function open(query: string, entry: unknown = null): Promise<void> {
  window.history.replaceState(entry, "", `/${query}`);
  document.body.innerHTML =
    '<main><div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside></main>';
  await import("../src/main");
  await settle();
  listeners.get("style.load")!({});
}

async function clickArea(h3Index: string): Promise<void> {
  clicked = h3Index;
  listeners.get("click")!({ point: { x: 1, y: 1 }, lngLat: { lat: 0, lng: 0 } });
  await settle();
}

const TEST_HEXES = new Set(
  [
    "hatfield",
    "stratford",
    "surbiton",
    "brixton",
    "richmond",
    "canary_wharf",
    "clapham_junction",
    "tottenham_hale",
    "walthamstow_central",
    "barking",
    "ilford",
    "woolwich",
    "east_croydon",
    "finsbury_park",
  ].map((id) => engine.getStationHex(id)!),
);

const isochroneCache = new Map<string, IsochroneResponse>();
const explainCache = new Map<
  string,
  ReturnType<LondonDemoEngine["explainHex"]>
>();

function computeDemoIsochrone(
  payload: Extract<WorkerRequest, { type: "COMPUTE_ISOCHRONE" }>["payload"],
): IsochroneResponse {
  const { requestId, ...rest } = payload;
  const key = JSON.stringify(rest);
  let cached = isochroneCache.get(key);
  if (!cached) {
    const found = engine.computeIsochrone(payload);
    // Keep only the canonical station hexes exercised by this suite so map
    // updates and shortlist rendering skip ~700 unused demo cells per test.
    cached = {
      ...found,
      cells: found.cells.filter((cell) => TEST_HEXES.has(cell.h3Index)),
    };
    isochroneCache.set(key, cached);
  }
  return { ...cached, requestId, engineSource };
}

function explainDemoHex(
  message: Extract<WorkerRequest, { type: "EXPLAIN_HEX" }>,
): ReturnType<LondonDemoEngine["explainHex"]> {
  const { h3Index, mode, trip, pinA, pinB } = message;
  if (vi.isMockFunction(engine.explainHex)) {
    return engine.explainHex(h3Index, mode, trip, pinA, pinB);
  }
  const key = JSON.stringify([h3Index, mode, trip, pinA, pinB]);
  let cached = explainCache.get(key);
  if (!cached) {
    cached = engine.explainHex(h3Index, mode, trip, pinA, pinB);
    explainCache.set(key, cached);
  }
  return cached;
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  compact = true;
  phone = false;
  printing = false;
  hasRoom = true;
  docks = false;
  hasBuses = false;
  changeMap = null;
  asked = [];
  holding = [];
  held = [];
  extras = {};
  engineSource = "demo";
  onLayoutChange = new Map();
  map.easeTo.mockClear();
  map.fitBounds.mockReset();
  map.getZoom.mockReturnValue(10);
  map.isMoving.mockReturnValue(false);
  map.project.mockImplementation(() => ({ x: 480, y: 500 }));
  vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError())));
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches:
      query === "print"
        ? printing
        : query === COMPACT_QUERY
          ? compact
          : query.includes("min-height")
            ? docks
            : query === (phone ? "(max-width: 768px)" : "(min-width: 769px)"),
    // Keep the last listener, as the map also has one for its own controls.
    // Two panels expand, so tell both of them.
    addEventListener: (_: string, listener: (event?: object) => void) => {
      const other = query === EXPAND_QUERY && onLayoutChange.get(query);
      onLayoutChange.set(query, (event) => {
        if (other) other(event);
        listener(event);
      });
    },
    removeEventListener: vi.fn(),
  }));
  Element.prototype.checkVisibility = isVisible;
  port = Object.assign(new EventTarget(), {
    postMessage(message: WorkerRequest) {
      asked.push(message);
      const reply = (data: unknown) => {
        const answer = () =>
          port.dispatchEvent(
            new MessageEvent("message", { data: data as WorkerResponse }),
          );
        if (holding.includes(message.type)) held.push(answer);
        else queueMicrotask(answer);
      };
      if (message.type === "INIT") {
        const { requestId } = message;
        const has = { hasBuses, hasDrives: true, hasPlaces: true };
        reply({ type: "INIT_READY", requestId, engineSource, ...has, ...extras });
      } else if (message.type === "COMPUTE_ISOCHRONE") {
        const payload = computeDemoIsochrone(message.payload);
        reply(changeMap?.(payload) ?? { type: "ISOCHRONE_RESULT", payload });
      } else if (message.type === "EXPLAIN_HEX") {
        const { requestId } = message;
        const found = explainDemoHex(message);
        // Only real data has trains to look up.
        const ridesRequest = engineSource === "wasm" && { rides: [] };
        const explanation = { ...found, ...(ridesRequest && { ridesRequest }) };
        reply({ type: "EXPLAIN_RESULT", requestId, explanation });
      } else if (message.type === "BACKUPS") {
        const { requestId } = message;
        reply({ type: "BACKUPS_RESULT", requestId, workplaces: [], edgeMins: 360 });
      } else if (message.type === "NEAREST_PLACES") {
        const { requestId, h3Indexes } = message;
        const near = { park: { name: "Green Park", lat: 51.5, lng: -0.14, mins: 20 } };
        const places = Object.fromEntries(h3Indexes.map((id) => [id, near]));
        reply({ type: "NEAREST_PLACES_RESULT", requestId, places });
      } else if (message.type === "LAST_TRAINS") {
        const { requestId, h3Indexes } = message;
        const train = { weeknight: { leaveMins: 1476 } };
        const lastTrains = Object.fromEntries(h3Indexes.map((id) => [id, train]));
        reply({ type: "LAST_TRAINS_RESULT", requestId, lastTrains });
      }
    },
  });
  vi.stubGlobal("Worker", function () {
    return port;
  });
});

afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  delete (Element.prototype as Partial<Element>).checkVisibility;
  window.history.replaceState(null, "", "/");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("folds the filters into a summary while area details are open", async () => {
  await open("?rent=1800&beds=2");
  expect(shell().contains("app-shell--panel-open")).toBe(false);

  await clickArea(hatfield);
  expect(shell().contains("app-shell--panel-open")).toBe(true);
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(toggle().textContent).toMatch(/^Filters.*King's Cross \u00b7 Bad day \u00b7 60m/);
  expect(toggle().textContent).toMatch(/2-bed \u2264\u00a31,800Limits on$/);

  // Drags only move the phone sheet.
  for (const [type, clientY] of [["down", 400], ["move", 300], ["up", 300]]) {
    const event = new MouseEvent(`pointer${type}`, {
      bubbles: true,
      clientY: Number(clientY),
    });
    toggle().dispatchEvent(Object.assign(event, { pointerId: 1 }));
  }
  expect(toggle().getAttribute("aria-expanded")).toBe("false");

  // Reopen them without losing the area, its link or the way back.
  toggle().focus();
  toggle().click();
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  expect(toggle().getAttribute("aria-label")).toBe("Back to details");
  expect(el("#inspector-card").hidden).toBe(false);
  expect(window.location.search).toContain(`hex=${hatfield}`);
  expect(document.activeElement).toBe(toggle());

  // Escape folds them first, moving focus off a setting that is now hidden.
  el("#cutoff-slider").focus();
  press("Escape");
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(toggle());
  expect(window.location.search).toContain(`hex=${hatfield}`);

  const close = el("#inspector-card .inspector-card__close");
  close.focus();
  close.click();
  expect(shell().contains("app-shell--panel-open")).toBe(false);
  expect(document.activeElement).toBe(el(".header-action-btn--saved"));
});

it("switches between the comparison and area details, one at a time", async () => {
  await open(`?hex=${hatfield}&cmp=${hatfield},${stratford}`);
  const tray = el(".comparison-tray");
  const back = el(".comparison-tray__close");
  expect(tray.hidden).toBe(false);
  expect(back.textContent).toBe("Back to details");

  back.click();
  expect(tray.hidden).toBe(true);
  expect(el("#inspector-card").hidden).toBe(false);
  expect(document.activeElement).toBe(el(".comparison-toggle"));
  el(".comparison-toggle").click();
  expect(tray.hidden).toBe(false);

  // Choosing a column or another area on the map brings details to the front.
  el(`.comparison-col__select[data-hex-id="${stratford}"]`).click();
  await settle();
  expect(tray.hidden).toBe(true);
  expect(window.location.search).toContain(`hex=${stratford}`);
  el(".comparison-toggle").click();
  await clickArea(hatfield);
  expect(tray.hidden).toBe(true);
  expect(window.location.search).toContain(`cmp=${hatfield},${stratford}`);
});

it("moves focus to the comparison when pinning a second area opens it", async () => {
  await open(`?hex=${hatfield}&cmp=${stratford}`);
  const compare = el(".inspector-card__compare");
  compare.focus();
  compare.click();
  expect(el(".comparison-tray").hidden).toBe(false);
  expect(document.activeElement).toBe(el(".comparison-tray__close"));
});

it("keeps every panel's state when the window is resized", async () => {
  await open(`?hex=${hatfield}&cmp=${hatfield},${stratford}`);
  const link = window.location.search;
  resize("wide");
  expect(el(".comparison-tray__close").textContent).toBe("\u00d7");
  expect(el(".comparison-tray").hidden).toBe(false);
  expect(el("#inspector-card").hidden).toBe(false);
  resize("compact");
  expect(el(".comparison-tray__close").textContent).toBe("Back to details");
  expect(window.location.search).toBe(link);
});

it.each([
  ["wide", "phone"],
  ["wide", "compact"],
  ["compact", "phone"],
  ["phone", "compact"],
] as const)("keeps a %s screen as it was after printing", async (screen, paper) => {
  await open(`?hex=${hatfield}&cmp=${hatfield},${stratford}`);
  resize(screen);
  placePanels();
  const focused = el(
    screen === "phone" ? ".mobile-chip--compare" : ".comparison-tray__close",
  );
  focused.focus();
  map.fitBounds.mockClear();
  const look = () => [
    window.location.search,
    shell().value,
    el("#inspector-card").hidden,
    el(".comparison-tray").hidden,
    focused.textContent,
    document.activeElement === focused,
  ];
  const before = look();
  printing = true;
  resize(paper);
  // Paper shows what is open, so nothing may close while it is laid out.
  expect(look()).toEqual(before);
  printing = false;
  resize(screen, true);
  expect(look()).toEqual(before);

  // Nor may the next refresh move a map that the user has moved since.
  map.project.mockImplementation(() => ({ x: 480, y: window.innerHeight - 50 }));
  el(".comparison-tray__full").click();
  press("Escape");
  expect(map.fitBounds).not.toHaveBeenCalled();
});

it("prints details that the comparison covers, and before it", async () => {
  const css = (await readStylesCss()).replace(/\s+/g, " ");
  const print = css.slice(css.indexOf("@media print {"));
  expect(print).toContain(
    ".app-shell > .inspector-card { visibility: visible; }",
  );
  expect(print).toContain(
    ".inspector-card:not([hidden]) ~ .comparison-panel--expanded { break-before: page; }",
  );
  expect(print).toMatch(/\.comparison-tray \{ position: static;/);
});

const full = () => el(".comparison-tray__full");
const isFull = () =>
  el("#comparison-panel").classList.contains("comparison-panel--full");
const covered = () =>
  [...document.querySelectorAll("[inert]")].map(({ id }) => id);

it("fills the window with the comparison and goes back in steps", async () => {
  await open(`?hex=${hatfield}&cmp=${hatfield},${stratford}`);
  const link = window.location.search;
  const others = [...el("main").children]
    .filter((panel) => panel.id !== "comparison-panel")
    .map(({ id }) => id);
  expect(others).toContain("control-panel");
  expect(full().textContent).toBe("Full screen");

  full().click();
  expect(isFull()).toBe(true);
  expect(full().textContent).toBe("Exit full screen");
  expect(covered()).toEqual(others);
  expect(window.location.search).toBe(link);

  // A refresh of the figures doesn't leave it.
  const days = el(".comparison-panel .label-menu select") as HTMLSelectElement;
  days.value = "2";
  days.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(isFull()).toBe(true);

  // The first Escape only leaves full screen, and the second closes it.
  el(".comparison-col__select").focus();
  press("Escape");
  expect(isFull()).toBe(false);
  expect(covered()).toEqual([]);
  expect(full().textContent).toBe("Full screen");
  expect(el(".comparison-tray").hidden).toBe(false);
  expect(document.activeElement).toBe(full());
  press("Escape");
  expect(el(".comparison-tray").hidden).toBe(true);

  // Opening the comparison again starts at its normal size.
  el(".comparison-toggle").click();
  expect(isFull()).toBe(false);
  full().click();
  full().click();
  expect(isFull()).toBe(false);
  expect(document.activeElement).toBe(full());
});

it("closes a note before leaving full screen", async () => {
  await open(`?cmp=${hatfield},${stratford}`);
  full().click();
  const note = el('.comparison-panel [data-metric="group-Commute"] .figure-info');
  note.focus();
  const tip = el(".figure-tip");
  expect(tip.closest("[inert]")).toBeNull();
  note.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  expect(tip.isConnected).toBe(false);
  expect(isFull()).toBe(true);
});

it("leaves full screen to show the details of a chosen area", async () => {
  await open(`?hex=${hatfield}&cmp=${hatfield},${stratford}`);
  full().click();
  el(`.comparison-col__select[data-hex-id="${stratford}"]`).click();
  expect(isFull()).toBe(false);
  expect(covered()).toEqual([]);
  await settle();
  expect(el("#inspector-card").checkVisibility()).toBe(true);
  expect(window.location.search).toContain(`hex=${stratford}`);

  // A wide window keeps the comparison open beside them.
  resize("wide");
  el(".comparison-toggle").click();
  full().click();
  el(`.comparison-col__select[data-hex-id="${hatfield}"]`).click();
  await settle();
  expect(isFull()).toBe(false);
  expect(covered()).toEqual([]);
  expect(el(".comparison-tray").hidden).toBe(false);
});

it.each([
  ["Clear all", ".comparison-tray__clear", 1],
  ["closing", ".comparison-tray__close", 1],
  ["removing the last area", ".comparison-col__remove", 2],
])("leaves full screen on %s", async (_, selector, clicks) => {
  await open(`?cmp=${hatfield},${stratford}`);
  full().click();
  for (let click = 0; click < clicks; click++) {
    expect(isFull()).toBe(true);
    el(selector).click();
    await settle();
  }
  expect(isFull()).toBe(false);
  expect(covered()).toEqual([]);
});

it.each([
  { layouts: ["wide", "compact", "wide"], details: true },
  // Phones show one panel at a time, so the comparison replaces the details.
  { layouts: ["phone", "compact", "phone", "wide"], details: false },
] as const)("stays full screen through $layouts", async ({ layouts, details }) => {
  await open(`?hex=${hatfield}&cmp=${hatfield},${stratford}`);
  full().click();
  for (const to of layouts) {
    resize(to);
    expect(isFull()).toBe(true);
    expect(el(".comparison-tray").hidden).toBe(false);
    expect(covered()).toContain("control-panel");
  }
  press("Escape");
  expect(covered()).toEqual([]);
  expect(el(".comparison-tray").checkVisibility()).toBe(true);
  expect(el("#inspector-card").checkVisibility()).toBe(details);
  expect(el(".control-panel__body").checkVisibility()).toBe(true);
});

it("leaves the map alone until it can be seen again", async () => {
  await open(`?hex=${hatfield}&cmp=${hatfield},${stratford}`);
  placePanels();
  full().click();
  map.fitBounds.mockClear();
  map.project.mockImplementation(() => ({ x: 480, y: window.innerHeight - 50 }));
  resize("wide");
  resize("compact");
  expect(map.fitBounds).not.toHaveBeenCalled();
  press("Escape");
  expect(map.fitBounds).toHaveBeenCalledTimes(1);

  // Without a resize, leave the map where the user moved it.
  full().click();
  press("Escape");
  expect(map.fitBounds).toHaveBeenCalledTimes(1);
  full().click();
  listeners.get("resize")!({});
  press("Escape");
  expect(map.fitBounds).toHaveBeenCalledTimes(2);
});

it("lays the comparison over everything, inside a phone's safe areas", async () => {
  const css = await readStylesCss();
  const start = css.indexOf(".comparison-panel.comparison-panel--full {");
  const rules = css.slice(start, css.indexOf("@media print", start));
  expect(css.slice(0, start)).toMatch(/@media screen \{\s*$/);
  expect(rules).toMatch(/\.comparison-tray \{\s*position: fixed;\s*inset: 0;/);
  for (const side of ["top", "right", "bottom", "left"]) {
    expect(rules).toContain(`env(safe-area-inset-${side}, 0px)`);
  }
  expect(rules).toMatch(/thead th \{\s*position: sticky;\s*top: 0;/);
});

it.each(["phone", "compact", "wide"] as const)(
  "opens a link with five areas in the %s layout",
  async (layout) => {
    phone = layout === "phone";
    compact = layout === "compact";
    const query = `?cmp=${five.join(",")}`;
    await open(query);
    // A phone waits to be asked, as the table would cover the map.
    if (phone) el('[data-mobile-chip="compare"]').click();
    await settle();
    expect(texts(".comparison-tray .comparison-col__select")).toHaveLength(5);
    expect(el(".comparison-toggle").textContent).toContain("Compare (5)");
    expect(window.location.search).toBe(query);
    // Only a phone hides some of them, so only it has to say how many.
    expect(el(".comparison-tray__subtitle").textContent!.startsWith("5 areas")).toBe(
      phone,
    );
  },
);

it("adds up to three areas on a phone, and five in a larger window", async () => {
  compact = false;
  await open(`?cmp=${five.slice(0, 3).join(",")}`);
  el(".comparison-tray__close").click();
  const button = () => el(".inspector-card__compare") as HTMLButtonElement;
  await clickArea(five[3]!);
  expect([button().textContent, button().disabled]).toEqual(["+ Compare", false]);
  resize("phone");
  await settle();
  expect([button().textContent, button().disabled]).toEqual([
    "Compare is full",
    true,
  ]);
  resize("wide");
  await settle();
  button().click();
  await clickArea(five[4]!);
  button().click();
  expect(window.location.search).toContain(`cmp=${five.join(",")}`);

  // Nothing goes when the window gets narrower.
  resize("phone");
  await settle();
  expect(window.location.search).toContain(`cmp=${five.join(",")}`);
});

it("leaves the comparison open beside area details in a wide window", async () => {
  compact = false;
  await open(`?cmp=${hatfield},${stratford}`);
  await clickArea(hatfield);
  expect(el(".comparison-tray").hidden).toBe(false);
  expect(map.fitBounds).not.toHaveBeenCalled();
});

it("moves the map only when a panel would cover the area or workplace", async () => {
  await open("");
  placePanels();

  // Both places sit where the details open.
  await clickArea(hatfield);
  expect(map.fitBounds).toHaveBeenCalledTimes(1);
  const [bounds, options] = map.fitBounds.mock.calls[0]!;
  expect(options).toMatchObject({
    maxZoom: 10,
    padding: { top: 163, right: 494, bottom: 24, left: 64 },
  });
  expect(bounds[0][1]).toBeLessThan(bounds[1][1]);

  // Both places are clear of the next area's details.
  map.project.mockImplementation(() => ({ x: 200, y: 500 }));
  await clickArea(stratford);
  expect(map.fitBounds).toHaveBeenCalledTimes(1);

  // A workplace that was already off the map does not zoom it out.
  map.project.mockImplementation(([, lat]) =>
    lat === 51.5308 ? { x: -900, y: 500 } : { x: 480, y: 500 },
  );
  await clickArea(hatfield);
  expect(map.fitBounds).toHaveBeenCalledTimes(2);
  const [[low, high]] = map.fitBounds.mock.calls[1]!;
  expect(low).toEqual(high);
});

it("moves the map once for an area whose details are still loading", async () => {
  await open("");
  placePanels();
  const post = port.postMessage;
  const held: WorkerRequest[] = [];
  port.postMessage = (message) => {
    if (message.type === "EXPLAIN_HEX") held.push(message);
    else post(message);
  };
  await clickArea(hatfield);
  await vi.advanceTimersByTimeAsync(1000);
  expect(map.fitBounds).toHaveBeenCalledTimes(1);

  // The full details keep the map where it is.
  map.project.mockImplementation(() => ({ x: 200, y: 500 }));
  held.forEach(post);
  await settle();
  expect(map.fitBounds).toHaveBeenCalledTimes(1);
});

it("covers the sides that the comparison and open filters take", async () => {
  await open(`?hex=${hatfield}&cmp=${stratford}`);
  placePanels();
  map.project.mockImplementation(() => ({ x: 300, y: 900 }));
  el(".inspector-card__compare").click();
  expect(lastFit().padding).toEqual({ top: 163, right: 64, bottom: 524, left: 64 });

  el(".comparison-tray__close").click();
  toggle().click();
  expect(lastFit().padding).toEqual({ top: 56, right: 64, bottom: 24, left: 452 });

  // Expanded details leave only the strip beside the folded filters.
  toggle().click();
  expandButton().click();
  expect(lastFit().padding).toMatchObject({ top: 56, bottom: 24 });
  expect(lastFit().padding.left).toBeCloseTo(388 + 142 / 3);
});

it("keeps the chosen area clear of the map key", async () => {
  await open("");
  placePanels();
  const key = el(".map-key");
  vi.spyOn(key, "offsetHeight", "get").mockReturnValue(150);
  const top = window.innerHeight - 166;
  vi.spyOn(key, "getBoundingClientRect").mockReturnValue({ top } as DOMRect);
  map.project.mockImplementation(() => ({ x: 300, y: 950 }));
  await clickArea(hatfield);
  expect(lastFit().padding.bottom).toBe(190);

  // Open filters stand above it, so the map beside both is free to the bottom.
  toggle().click();
  expect(lastFit().padding).toMatchObject({ bottom: 24, left: 452 });
});

it("keeps both workplaces in view for a couple", async () => {
  await open("?couple=1");
  placePanels();
  await clickArea(hatfield);
  const [[west, south], [east, north]] = lastFit().bounds;
  // Workplace B is east and south of King's Cross, and Hatfield is north.
  const { lng, lat } = getOfficeHub("canary_wharf");
  expect([east, south]).toEqual([lng, lat]);
  expect(west).toBeLessThan(-0.2);
  expect(north).toBeGreaterThan(51.7);
});

it("replaces a move under way, which would end behind the panel", async () => {
  await open("");
  placePanels();
  map.project.mockImplementation(() => ({ x: 200, y: 500 }));
  await clickArea(hatfield);
  expect(map.fitBounds).not.toHaveBeenCalled();
  map.isMoving.mockReturnValue(true);
  await clickArea(stratford);
  expect(map.fitBounds).toHaveBeenCalledTimes(1);
});

it.each([
  "a search",
  "a search over an open area and Top areas",
  "a comparison column with cached details",
])(
  "ends at the zoom asked for after choosing %s",
  async (source) => {
    const column = source.includes("column");
    const covered = source.includes("Top areas");
    await open(
      column
        ? `?hex=${hatfield}&cmp=${hatfield},${stratford}`
        : covered
          ? `?hex=${hatfield}`
          : "",
    );
    placePanels();
    if (covered) el(".shortlist-toggle").click();
    // Replacing a move ends it first.
    map.fitBounds.mockImplementation(() => listeners.get("moveend")!({}));
    // Details arrive part-way through the move to zoom 12.
    map.easeTo.mockImplementationOnce(() => {
      map.isMoving.mockReturnValue(true);
      map.getZoom.mockReturnValue(10.7);
    });
    if (column) {
      el(`.comparison-col__select[data-hex-id="${stratford}"]`).click();
    } else {
      choosePlace("Stratford");
    }
    await settle();
    const { center, zoom } = map.easeTo.mock.lastCall![0];
    expect(zoom).toBe(12);
    // A second point would zoom the map out to fit it.
    expect(lastFit()).toMatchObject({ bounds: [center, center], maxZoom: 12 });

    // Opening another panel before that ends must not stop it short either.
    toggle().click();
    expect(lastFit().maxZoom).toBe(12);

    // A finished move leaves the zoom to the user, moving the map or not.
    listeners.get("moveend")!({});
    map.getZoom.mockReturnValue(9);
    toggle().click();
    expect(lastFit().maxZoom).toBe(9);
    map.isMoving.mockReturnValue(false);
    map.getZoom.mockReturnValue(8.5);
    toggle().click();
    toggle().click();
    expect(lastFit().maxZoom).toBe(8.5);
  },
);

it("forgets a chosen place when the map is clicked before its details load", async () => {
  await open("");
  placePanels();
  map.isMoving.mockReturnValue(true);
  choosePlace("Stratford");
  const { center } = map.easeTo.mock.lastCall![0];
  await clickArea(hatfield);
  // Fit the clicked area and the workplace, not only the chosen place.
  expect(lastFit().bounds).not.toEqual([center, center]);
  expect(lastFit().bounds[1][1]).toBeGreaterThan(51.7);
});

it("moves the area clear of the details when the window narrows", async () => {
  compact = false;
  await open("");
  placePanels();
  await clickArea(hatfield);
  expect(map.fitBounds).not.toHaveBeenCalled();
  resize("compact");
  expect(map.fitBounds).toHaveBeenCalledTimes(1);

  // Dragging the window edge narrows it further without crossing a threshold.
  listeners.get("resize")!({});
  expect(map.fitBounds).toHaveBeenCalledTimes(2);

  // Leave the map where the user moved it, away from the area.
  map.project.mockImplementation(() => ({ x: -900, y: 500 }));
  listeners.get("resize")!({});
  expect(map.fitBounds).toHaveBeenCalledTimes(2);

  // Bring back an area that a sudden change, such as tiling, pushes off it.
  resize("wide");
  resize("compact");
  expect(map.fitBounds).toHaveBeenCalledTimes(3);
});

it.each(["compact", "phone"] as const)(
  "folds filters opened at %s width once a wide window opens the comparison",
  async (start) => {
    await open(`?cmp=${stratford}`);
    resize(start);
    if (start === "compact") await clickArea(hatfield);
    (start === "phone" ? el(".mobile-chip--filters") : toggle()).click();
    expect(filtersOpen()).toBe(true);
    resize("wide");
    if (start === "phone") await clickArea(hatfield);
    el(".inspector-card__compare").click();
    expect(filtersOpen()).toBe(false);
    resize("compact");
    expect(el(".comparison-tray").hidden).toBe(false);
    expect(filtersOpen()).toBe(false);
  },
);

it("pulls a phone's panels up to just below the top until each one closes", async () => {
  const reports = new Map<Element, () => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly report: () => void) {}
      observe(element: Element) {
        reports.set(element, this.report);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  phone = true;
  compact = false;
  await open(`?hex=${hatfield}&cmp=${hatfield},${stratford}`);

  // Measure from the lowest thing showing, with or without the live status.
  const chrome = el(".mobile-top-chrome");
  const pills = el(".map-top-pills");
  const place = (element: Element, offsetTop: number, offsetHeight: number) =>
    Object.defineProperties(element, {
      offsetTop: { value: offsetTop, configurable: true },
      offsetHeight: { value: offsetHeight, configurable: true },
    });
  const sheetTop = () => el("main").style.getPropertyValue("--sheet-top");
  place(chrome, 10, 90);
  place(pills, 106, 28);
  reports.get(pills)!();
  expect(sheetTop()).toBe("142px");
  place(pills, 0, 0);
  reports.get(chrome)!();
  expect(sheetTop()).toBe("108px");

  // Keep what else is at the bottom of the map above the map's key.
  place(el(".map-key"), 0, 150);
  reports.get(el(".map-key"))!();
  expect(el("main").style.getPropertyValue("--map-key")).toBe("150px");

  const isTall = (selector: string) =>
    el(selector).classList.contains("sheet--tall");
  el(".inspector-card__handle").click();
  expect(isTall("#inspector-card")).toBe(true);
  await clickArea(stratford);
  expect(isTall("#inspector-card")).toBe(true);
  el(".inspector-card__close").click();
  await clickArea(hatfield);
  expect(isTall("#inspector-card")).toBe(false);

  for (const [panel, open, close] of [
    [".shortlist-drawer", ".shortlist-toggle", ".shortlist-drawer__close"],
    [".comparison-tray", ".comparison-toggle", ".comparison-tray__close"],
  ] as const) {
    el(open).click();
    expect(el(panel).hidden, panel).toBe(false);
    el(`${panel} .sheet-handle`).click();
    expect(isTall(panel), panel).toBe(true);
    el(close).click();
    expect(isTall(panel), panel).toBe(false);
  }

  const css = await readStylesCss();
  const [, rules] = /\.sheet--tall \{([^}]*)\}/.exec(css)!;
  expect(rules).toContain(
    "max-height: max(var(--sheet-low), 100dvh - var(--sheet-top, 100dvh));",
  );
});

it("reopens folded filters to name an added place", async () => {
  await open(`?hex=${hatfield}`);
  toggle().click();
  el(".quick-trips .pin-drop-btn").click();
  expect(filtersOpen()).toBe(false);
  choosePlace("Stratford");
  expect(filtersOpen()).toBe(true);
  const name = el(".quick-trips__row input") as HTMLInputElement;
  expect(name.value).toMatch(/^Stratford/);
  expect(name.checkVisibility()).toBe(true);
});

it("leaves unfolded filters alone when adding a place", async () => {
  await open("");
  el(".quick-trips .pin-drop-btn").click();
  choosePlace("Stratford");
  expect(filtersOpen()).toBe(false);
});

const COMPARING = `&cmp=${hatfield},${stratford}`;
it.each([
  {
    access: "walk",
    amenities: "Park 20m \u00b7 Supermarket 25m \u00b7 Convenience store 1m \u00b7 Gym 6m",
    services: "School (Good+) 16m",
    hospital: "Hospital 30m",
    cells: ["20m / 6m", "25m / 1m", "16m / 4m / 30m"],
    box: "Green Park 20m",
    drives: false,
  },
  {
    access: "walk,drive",
    amenities: "Park 10m drive \u00b7 Supermarket 11m drive \u00b7 Convenience store 1m \u00b7 Gym 6m",
    services: "School (Good+) 9m drive",
    hospital: "Hospital 12m drive",
    cells: ["10m drive / 6m", "11m drive / 1m", "9m drive / 4m / 12m drive"],
    box: "Green Park 20m walk \u00b7 10m drive",
    drives: true,
  },
])("times places nearby for access by $access", async ({ access, amenities, services, hospital, cells, box, drives }) => {
  const explain = engine.explainHex.bind(engine);
  const neighbourhood = {
    parkWalkMins: 20,
    gymWalkMins: 6,
    supermarketWalkMins: 25,
    convenienceWalkMins: 1,
    schoolWalks: { good_any: 16 },
    gpWalkMins: 4,
    hospitalWalkMins: 30,
  };
  const spy = vi.spyOn(engine, "explainHex").mockImplementation((...args) => ({
    ...explain(...args),
    neighbourhood,
  }));
  await open(`?hex=${hatfield}${COMPARING}&access=${access}`);
  const details = el('[data-section="neighbourhood"]').textContent;
  for (const text of [amenities, services, hospital]) expect(details).toContain(text);
  const read = (metric: string) =>
    [...document.querySelectorAll(`tr[data-metric="${metric}"] td`)].map(
      (cell) => cell.textContent,
    );
  expect(["amenities", "shops", "school-health"].map(read)).toEqual(
    cells.map((cell) => [cell, cell]),
  );
  for (const metric of ["group-Neighbourhood", "school-health"]) {
    const note = el(`[data-metric="${metric}"] .figure-info`);
    expect(note.getAttribute("aria-description")!.includes("driving")).toBe(drives);
  }
  for (const panel of ["#inspector-card", ".comparison-tray"]) {
    el(`${panel} [data-place="park"] button`).click();
    expect(el(".figure-tip--place li").textContent).toBe(box);
  }
  spy.mockRestore();
});

it.each([
  ["wide", "compact", "", "#cutoff-slider", ".control-panel__mobile-toggle"],
  ["wide", "compact", COMPARING, ".inspector-card__compare", ".comparison-tray__close"],
  ["wide", "compact", COMPARING, "#cutoff-slider", ".control-panel__mobile-toggle"],
  ["compact", "wide", COMPARING, ".control-panel__mobile-toggle", ".header-action-btn--saved"],
  ["compact", "phone", "", ".control-panel__mobile-toggle", ".mobile-chip--filters"],
  ["phone", "compact", "", ".mobile-chip--filters", ".control-panel__mobile-toggle"],
  // These stay on screen, though the search box moves in the page.
  ["wide", "compact", "", ".inspector-card__close", ".inspector-card__close"],
  ["compact", "phone", "", '[aria-label="Search location"]', '[aria-label="Search location"]'],
] as const)("moves focus from %s to %s%s: %s", async (from, to, query, before, after) => {
  await open(`?hex=${hatfield}${query}`);
  resize(from);
  el(before).focus();
  resize(to);
  expect(document.activeElement).toBe(el(after));
});

it("does not take focus on a resize when the user had none", async () => {
  await open(`?hex=${hatfield}`);
  resize("wide");
  expect(document.activeElement).toBe(document.body);

  // Click away from a setting that the next resize hides.
  el("#cutoff-slider").focus();
  el("#cutoff-slider").blur();
  resize("compact");
  expect(document.activeElement).toBe(document.body);

  // Click away from a popover, which hides it before it loses focus.
  resize("wide");
  el(".header-action-btn--saved").click();
  const name = el(".saved-searches-form input");
  name.focus();
  await clickArea(hatfield);
  expect(name.checkVisibility()).toBe(false);
  name.blur();
  resize("phone");
  expect(document.activeElement).toBe(document.body);
});

const isExpanded = () =>
  el("#inspector-card").classList.contains("expanded-panel");
const openSections = () =>
  [...document.querySelectorAll<HTMLElement>("#inspector-card .fold[open]")].map(
    (fold) => fold.dataset.section,
  );
/** Report the window crossing the width that the expanded details need. */
function changeRoom(matches: boolean): void {
  hasRoom = matches;
  onLayoutChange.get(EXPAND_QUERY)!({ matches });
}

it("expands the area details with every section open, and folds them again", async () => {
  const saved = '["cost"]';
  window.localStorage.setItem("lcm.openSections.v1", saved);
  await open(`?hex=${hatfield}`);
  const link = window.location.search;
  const before = openSections();
  expect(before).toContain("cost");
  expect(before).not.toContain("commute");
  expect(expandButton().getAttribute("aria-label")).toBe("Expand");

  expandButton().focus();
  expandButton().click();
  await settle();
  expect(isExpanded()).toBe(true);
  expect(expandButton().getAttribute("aria-label")).toBe("Shrink");
  expect(expandButton().title).toBe("Shrink");
  expect(document.activeElement).toBe(expandButton());
  const all = [...document.querySelectorAll("#inspector-card .fold")];
  expect(openSections()).toHaveLength(all.length);

  // Closing one lasts only until the card shrinks, and is not remembered.
  const cost = el('#inspector-card [data-section="cost"]') as HTMLDetailsElement;
  cost.open = false;
  await settle();
  expect(openSections()).not.toContain("cost");
  expandButton().click();
  await settle();
  expect(isExpanded()).toBe(false);
  expect(openSections()).toEqual(before);
  expect(document.activeElement).toBe(expandButton());
  expandButton().click();
  await settle();
  expect(openSections()).toHaveLength(all.length);
  expect(window.localStorage.getItem("lcm.openSections.v1")).toBe(saved);
  expect(window.location.search).toBe(link);
  window.localStorage.removeItem("lcm.openSections.v1");
});

it("shrinks the area details on Escape before closing them", async () => {
  await open(`?hex=${hatfield}`);
  expandButton().click();
  // The filters are in front once they open, so they close first.
  toggle().click();
  press("Escape");
  expect(filtersOpen()).toBe(false);
  expect(isExpanded()).toBe(true);
  press("Escape");
  expect(isExpanded()).toBe(false);
  expect(el("#inspector-card").hidden).toBe(false);
  press("Escape");
  expect(el("#inspector-card").hidden).toBe(true);
});

it.each([
  ["Escape", () => press("Escape"), ".expand-button"],
  ["a narrower window", () => changeRoom(false), ".inspector-card__close"],
])("keeps the focus in the details when %s shrinks them", async (_, shrink, next) => {
  await open(`?hex=${hatfield}`);
  const inside = () => el('[data-section="cost"] select');
  // This stays on screen, so the focus stays on it.
  expandButton().click();
  const compare = el(".inspector-card__compare");
  compare.focus();
  compare.scrollIntoView = vi.fn();
  shrink();
  expect(isExpanded()).toBe(false);
  expect(document.activeElement).toBe(compare);
  expect(compare.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });

  changeRoom(true);
  expandButton().click();
  inside().focus();
  expect(document.activeElement).toBe(inside());
  el("#inspector-card").scrollTop = 400;
  shrink();
  expect(isExpanded()).toBe(false);
  expect(openSections()).not.toContain("cost");
  expect(el("#inspector-card").scrollTop).toBe(0);
  expect(document.activeElement).toBe(el(next));
});

it("stays expanded for another area, but not once closed", async () => {
  await open(`?hex=${hatfield}`);
  expandButton().click();
  await clickArea(stratford);
  expect(el(".inspector-card__title").textContent).toContain("Stratford");
  expect(isExpanded()).toBe(true);
  el(".inspector-card__close").click();
  await clickArea(hatfield);
  expect(isExpanded()).toBe(false);
  expect(expandButton().title).toBe("Expand");
});

it("stays expanded through a new calculation, until the area closes", async () => {
  compact = false;
  await open(`?hex=${hatfield}`);
  expandButton().click();
  const sections = openSections();
  chooseOffice("Victoria");
  expect(isExpanded()).toBe(true);
  await settle();
  expect(el("#inspector-card").hidden).toBe(false);
  expect(isExpanded()).toBe(true);
  expect(expandButton().title).toBe("Shrink");
  expect(openSections()).toEqual(sections);

  // Escape still shrinks and then closes them, for good.
  chooseOffice("Bank");
  press("Escape");
  expect([el("#inspector-card").hidden, isExpanded()]).toEqual([false, false]);
  press("Escape");
  expect(el("#inspector-card").hidden).toBe(true);
  await settle();
  expect(el("#inspector-card").hidden).toBe(true);
  await clickArea(hatfield);
  expect(isExpanded()).toBe(false);

  expandButton().click();
  el(".header-action-btn--reset").click();
  await settle();
  await clickArea(hatfield);
  expect(isExpanded()).toBe(false);
});

it.each([
  ["Top areas opens", () => el(".shortlist-toggle").click()],
  ["the window narrows", () => changeRoom(false)],
])("comes back at the usual size if %s during a calculation", async (_, act) => {
  compact = false;
  await open(`?hex=${hatfield}`);
  expandButton().click();
  chooseOffice("Victoria");
  act();
  await settle();
  expect(el("#inspector-card").hidden).toBe(false);
  expect(isExpanded()).toBe(false);
});

const card = () => el("#inspector-card");
const isOld = () => card().classList.contains("inspector-card--old");
const isBusy = () => card().getAttribute("aria-busy") === "true";
const answer = () =>
  `${el(".area-answer").textContent} ${el(".area-answer__commute .verdict-tile__value").getAttribute("title") ?? ""}`;
/** Send the answers that were held back, from the last to the first. */
async function sendAnswers(): Promise<void> {
  for (const send of held.splice(0).reverse()) send();
  await settle();
}

it.each(["wide", "phone"])("swaps the figures in place on a %s screen", async (screen) => {
  compact = false;
  phone = screen === "phone";
  await open(`?hex=${hatfield}`);
  const old = answer();
  expect(old).toContain("King's Cross");
  const summary = el('[data-section="cost"] > summary');
  summary.focus();
  card().scrollTop = 120;
  holding = ["COMPUTE_ISOCHRONE", "EXPLAIN_HEX"];
  const check = () => {
    expect([card().hidden, isOld(), isBusy()]).toEqual([false, true, true]);
    expect(answer()).toBe(old);
  };
  chooseOffice("Victoria");
  check();
  // Neither the new map nor a wait for the route blanks them.
  await sendAnswers();
  await vi.advanceTimersByTimeAsync(500);
  check();
  // Nor does a new limit pass the old figures off as new ones.
  const rent = el("#rent-slider") as HTMLInputElement;
  rent.value = "1000";
  rent.dispatchEvent(new Event("input", { bubbles: true }));
  check();
  await sendAnswers();
  expect([card().hidden, isOld(), isBusy()]).toEqual([false, false, false]);
  expect(answer()).toContain("Victoria");
  expect(card().querySelector("select[inert]")).toBeNull();
  expect(document.activeElement).toBe(summary);
  expect(card().scrollTop).toBe(120);
});

it("takes no action from old details, but still folds and closes them", async () => {
  compact = false;
  await open(`?hex=${hatfield}`);
  const menus = () => [...card().querySelectorAll("select")];
  const areInert = () => menus().map((menu) => menu.hasAttribute("inert"));
  expect(areInert()).toEqual([false, false]);
  holding = ["COMPUTE_ISOCHRONE"];
  chooseOffice("Victoria");
  expect(areInert()).toEqual([true, true]);
  el(".inspector-card__compare").click();
  el(".home-link--set").click();
  expect(window.location.search).not.toContain("cmp=");
  expect(window.localStorage.getItem("lcm.currentHome.v1")).toBeNull();
  // A middle click opens a link too, and so can the right-click menu.
  const isBlocked = (type: string) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true });
    return !el("#inspector-card a").dispatchEvent(event);
  };
  const presses = ["click", "auxclick", "contextmenu"];
  expect(presses.map(isBlocked)).toEqual([true, true, true]);
  const fold = el('[data-section="cost"]') as HTMLDetailsElement;
  const wasOpen = fold.open;
  el('[data-section="cost"] > summary').click();
  expect(fold.open).toBe(!wasOpen);
  expandButton().click();
  expect(isExpanded()).toBe(true);
  el(".inspector-card__handle").click();
  expect(card().classList.contains("sheet--tall")).toBe(true);
  el(".inspector-card__close").click();
  expect(card().hidden).toBe(true);

  // New details work as usual.
  await sendAnswers();
  holding = [];
  await clickArea(hatfield);
  expect(areInert()).toEqual([false, false]);
  expect(["auxclick", "contextmenu"].map(isBlocked)).toEqual([false, false]);
  el(".inspector-card__compare").click();
  expect(window.location.search).toContain(`cmp=${hatfield}`);
});

it("hides old details if the new map is slow", async () => {
  compact = false;
  await open(`?hex=${hatfield}`);
  holding = ["COMPUTE_ISOCHRONE"];
  chooseOffice("Victoria");
  await vi.advanceTimersByTimeAsync(2900);
  expect([card().hidden, isOld()]).toEqual([false, true]);
  await vi.advanceTimersByTimeAsync(200);
  expect([card().hidden, isOld()]).toEqual([true, false]);
  await sendAnswers();
  expect([card().hidden, isOld()]).toEqual([false, false]);
  expect(answer()).toContain("Victoria");
});

it("shows the new map's times if only the route is slow", async () => {
  compact = false;
  await open(`?hex=${hatfield}`);
  const summary = el('[data-section="cost"] > summary');
  summary.focus();
  card().scrollTop = 120;
  holding = ["EXPLAIN_HEX"];
  chooseOffice("Victoria");
  await vi.advanceTimersByTimeAsync(3100);
  expect([card().hidden, isOld(), isBusy()]).toEqual([false, false, true]);
  expect(answer()).toContain("Victoria");
  expect(el(".inspector-card__title").textContent).toBe("Loading\u2026");
  expect(document.activeElement).toBe(summary);
  expect(card().scrollTop).toBe(120);
});

/** Press a finger on the card's handle, which holds back any redraw. */
function holdCard(): void {
  const down = new MouseEvent("pointerdown", { bubbles: true, clientY: 400 });
  el(".inspector-card__handle").dispatchEvent(
    Object.assign(down, { pointerId: 1, isPrimary: true, pointerType: "touch" }),
  );
}

it("leaves new details alone once the limit on waiting would have passed", async () => {
  phone = true;
  await open(`?hex=${hatfield}`);
  chooseOffice("Victoria");
  await settle();
  expect(isOld()).toBe(false);
  holdCard();
  const hide = vi.fn();
  new MutationObserver(hide).observe(card(), { attributeFilter: ["hidden"] });
  await vi.advanceTimersByTimeAsync(3500);
  expect(hide).not.toHaveBeenCalled();
});

it("shows the new map's times even while a finger holds the card", async () => {
  phone = true;
  await open(`?hex=${hatfield}`);
  holding = ["EXPLAIN_HEX"];
  chooseOffice("Victoria");
  holdCard();
  await vi.advanceTimersByTimeAsync(3100);
  expect([card().hidden, isOld()]).toEqual([false, false]);
  expect(answer()).toContain("Victoria");
});

it("hides an area that was making way for another one", async () => {
  compact = false;
  await open(`?hex=${hatfield}`);
  const old = answer();
  holding = ["COMPUTE_ISOCHRONE", "EXPLAIN_HEX"];
  await clickArea(stratford);
  expect([card().hidden, answer()]).toEqual([false, old]);
  chooseOffice("Victoria");
  expect(card().hidden).toBe(true);
});

it("doesn't keep one area's old details for another area", async () => {
  compact = false;
  await open(`?hex=${hatfield}`);
  holding = ["EXPLAIN_HEX"];
  chooseOffice("Victoria");
  await settle();
  expect(isOld()).toBe(true);
  await clickArea(stratford);
  await vi.advanceTimersByTimeAsync(100);
  expect([card().hidden, isOld()]).toEqual([false, false]);
  expect(answer()).toContain("Victoria");
});

it.each([
  [
    "the calculation fails",
    ({ requestId }: IsochroneResponse) =>
      ({ type: "ERROR", requestId, message: "No" }) as const,
  ],
  [
    "the area has no route",
    (payload: IsochroneResponse) =>
      ({ type: "ISOCHRONE_RESULT", payload: { ...payload, cells: [] } }) as const,
  ],
  [
    "only buses that are still loading may reach the area",
    (payload: IsochroneResponse) =>
      ({ type: "ISOCHRONE_RESULT", payload: { ...payload, cells: [] } }) as const,
    true,
  ],
])("hides old details if %s", async (_, change, withBuses = false) => {
  compact = false;
  hasBuses = withBuses;
  await open(`?hex=${hatfield}`);
  changeMap = change;
  chooseOffice("Victoria");
  expect(isOld()).toBe(true);
  await settle();
  expect([card().hidden, isOld()]).toEqual([true, false]);
  expect(window.location.search.includes("hex=")).toBe(withBuses);
});

it("settles on the last of several quick changes", async () => {
  compact = false;
  await open(`?hex=${hatfield}`);
  holding = ["COMPUTE_ISOCHRONE", "EXPLAIN_HEX"];
  const old = answer();
  for (const name of ["Victoria", "Bank", "Soho"]) {
    chooseOffice(name);
    await vi.advanceTimersByTimeAsync(1500);
    expect([card().hidden, isOld(), answer()]).toEqual([false, true, old]);
  }
  await sendAnswers();
  expect([isOld(), answer()]).toEqual([true, old]);
  // Change it again while the route for the last one is on its way.
  chooseOffice("Mayfair");
  await sendAnswers();
  expect([isOld(), answer()]).toEqual([true, old]);
  await sendAnswers();
  expect(isOld()).toBe(false);
  expect(answer()).toContain("Mayfair");
});

it("dims old details only once a calculation has taken a while", async () => {
  const css = (await readStylesCss()).replace(/\s+/g, " ");
  expect(css).toMatch(
    /\.inspector-card--old :is\([^{]+\{ opacity: 0\.5; transition: opacity 150ms 150ms; \}/,
  );
});

it("shrinks in a window that is too narrow, but not to print", async () => {
  await open(`?hex=${hatfield}`);
  expandButton().click();
  printing = true;
  changeRoom(false);
  printing = false;
  changeRoom(true);
  expect(isExpanded()).toBe(true);
  changeRoom(false);
  expect(isExpanded()).toBe(false);
});

it("shows the expanded details or another panel, one at a time", async () => {
  compact = false;
  await open(`?hex=${hatfield}&cmp=${stratford}`);
  const list = el(".shortlist-drawer");
  const tray = el(".comparison-tray");

  el(".shortlist-toggle").click();
  expandButton().click();
  expect([isExpanded(), list.hidden]).toEqual([true, true]);
  el(".shortlist-toggle").click();
  expect([isExpanded(), list.hidden]).toEqual([false, false]);

  el(".comparison-toggle").click();
  expandButton().click();
  expect([isExpanded(), tray.hidden]).toEqual([true, true]);
  // Comparing a second area opens the comparison too.
  el(".inspector-card__compare").click();
  expect([isExpanded(), tray.hidden]).toEqual([false, false]);

  // Dropping a pin needs the map.
  expandButton().click();
  pickOnMap();
  expect(isExpanded()).toBe(false);
});

it("keeps the area in the strip of map beside the expanded details", async () => {
  compact = false;
  await open("");
  placePanels();
  await clickArea(hatfield);
  expect(map.fitBounds).not.toHaveBeenCalled();

  // Leave 120px between the filters and the details.
  const left = window.innerWidth - 452;
  const card = vi.spyOn(el("#inspector-card"), "getBoundingClientRect");
  card.mockReturnValue({ left } as DOMRect);
  expandButton().click();
  expect(map.fitBounds).toHaveBeenCalledTimes(1);
  const [[low, high], options] = map.fitBounds.mock.lastCall!;
  expect(low).toEqual(high);
  expect(low[1]).toBeGreaterThan(51.7);
  expect(options).toMatchObject({
    maxZoom: 10,
    padding: { top: 56, right: 492, bottom: 24, left: 428 },
  });
  await clickArea(stratford);
  expect(map.fitBounds).toHaveBeenCalledTimes(2);
  const area = lastFit().bounds;

  // Choosing a workplace keeps the area there, not the workplace.
  chooseOffice("Victoria");
  await settle();
  expect(map.fitBounds).toHaveBeenCalledTimes(3);
  expect(lastFit().bounds).toEqual(area);

  // Show the workplace again too, once there is room for it.
  card.mockReturnValue({ left: window.innerWidth - 430 } as DOMRect);
  map.project.mockImplementation(() => ({ x: 500, y: 500 }));
  expandButton().click();
  expect(map.fitBounds).toHaveBeenCalledTimes(4);
  const { bounds, padding } = lastFit();
  expect(bounds[0]).not.toEqual(bounds[1]);
  expect(padding.right).toBeCloseTo(430 + 142 / 3);
});

const TOP = "#shortlist-panel";
const isTopExpanded = () => el(TOP).classList.contains("expanded-panel");
const texts = (selector: string) =>
  [...document.querySelectorAll(selector)].map((found) => found.textContent!);
const listNames = () =>
  texts(".shortlist-drawer > .shortlist-list .shortlist-row__station").map(
    (name) => name.replace(/^Near /, ""),
  );
const tableNames = () => texts(`${TOP} .comparison-col__select`);
const countAsked = (type: WorkerRequest["type"]) =>
  asked.filter((message) => message.type === type).length;
const compareButtons = () => [
  ...document.querySelectorAll<HTMLButtonElement>(
    `${TOP} .inspector-card__compare`,
  ),
];
async function sendHeld(): Promise<void> {
  holding = [];
  held.splice(0).forEach((answer) => answer());
  await settle();
}
function expandTopAreas(): void {
  if (el(".shortlist-drawer").hidden) el(".shortlist-toggle").click();
  el(`${TOP} .expand-button`).click();
}

it("sets the best areas side by side in the expanded Top areas", async () => {
  compact = false;
  await open("");
  el(".shortlist-toggle").click();
  const names = listNames();
  expect(names.length).toBeGreaterThan(5);
  expect(el(`${TOP} .comparison-table`)).toBeNull();
  expect(countAsked("EXPLAIN_HEX")).toBe(0);

  // Show what the map knows at once, then the rest as it arrives.
  holding = ["EXPLAIN_HEX"];
  el(`${TOP} .expand-button`).focus();
  expandTopAreas();
  expect(isTopExpanded()).toBe(true);
  expect(document.activeElement).toBe(el(`${TOP} .expand-button`));
  expect(tableNames()).toEqual(names.slice(0, 5));
  const row = (metric: string) => texts(`${TOP} [data-metric="${metric}"] > td`);
  expect(row("p90").every((text) => /\d+ min/.test(text))).toBe(true);
  expect(row("rent").every((text) => /\u00a3/.test(text))).toBe(true);
  expect(row("est-total")).toEqual([]);
  await sendHeld();
  expect(row("est-total").every((text) => /\u00a3/.test(text))).toBe(true);
  expect(row("est-total")).toHaveLength(5);
  expect(countAsked("EXPLAIN_HEX")).toBe(5);

  // These are the comparison's own rows, all of them open.
  expect(texts(`${TOP} .comparison-group .inspector-section__title`)).toEqual(
    expect.arrayContaining(["Journey", "Monthly cost"]),
  );
  expect(el(`${TOP} .is-closed`)).toBeNull();
  const minutes = row("p90").map((text) => parseInt(text, 10));
  expect(
    texts(`${TOP} [data-metric="p90"] > .is-best .comparison-cell__value`),
  ).toContain(`${Math.min(...minutes)} min`);
  // Closing a group is only for now, and never changes the comparison.
  el(`${TOP} .comparison-group__toggle`).click();
  await settle();
  expect(document.querySelectorAll(`${TOP} .is-closed`)).toHaveLength(1);
  expect(window.localStorage.getItem("lcm.openSections.v1")).toBeNull();
});

it("names places, finds last trains and compares home for the best areas", async () => {
  compact = false;
  extras = { hasPlaces: true, hasLateTrains: true };
  const [lat, lng] = [51.5396, 0.081];
  const home = JSON.stringify({ lat, lng, label: "Home", housingGbp: 1500 });
  window.localStorage.setItem("lcm.currentHome.v1", home);
  await open("?access=walk,drive");
  // Add each of these as it arrives, even after everything else.
  holding = ["LAST_TRAINS"];
  expandTopAreas();
  await settle();
  window.localStorage.removeItem("lcm.currentHome.v1");
  const row = (metric: string) => texts(`${TOP} [data-metric="${metric}"] > td`);
  expect(row("last-train")).toEqual([]);
  await sendHeld();
  expect(row("last-train")).toEqual(Array(5).fill("00:35"));
  expect(row("home").every((text) => /commute|quicker|slower/.test(text))).toBe(
    true,
  );
  expect(row("home")).toHaveLength(5);
  const countNamed = () =>
    document.querySelectorAll(`${TOP} [data-name="Green Park"]`).length;
  expect(countNamed()).toBe(5);
  holding = ["NEAREST_PLACES"];
  el('[data-shortlist-sort="rent"]').click();
  await settle();
  expect(countNamed()).toBeLessThan(5);
  await sendHeld();
  expect(countNamed()).toBe(5);
  el(`${TOP} [data-place="park"] button`).click();
  expect(el(".figure-tip--place li").textContent).toBe(
    "Green Park 20m walk \u00b7 10m drive",
  );
});

it("adds who lives nearby to the expanded Top areas once the file arrives", async () => {
  compact = false;
  // The demo never shows these real figures.
  engineSource = "wasm";
  await open("");
  let send = (_file: Response): void => {};
  const file = new Promise<Response>((resolve) => (send = resolve));
  vi.stubGlobal("fetch", vi.fn(() => file));
  expandTopAreas();
  await settle();
  const row = () => texts(`${TOP} [data-metric="people-others"] > td`);
  expect(row()).toEqual([]);
  const nodeFsModule = "node:fs";
  const nodePathModule = "node:path";
  const nodeUrlModule = "node:url";
  const [{ readFileSync }, { dirname, resolve }, { fileURLToPath }] =
    await Promise.all([
      import(nodeFsModule) as Promise<{ readFileSync(path: string): Uint8Array }>,
      import(nodePathModule) as Promise<{
        dirname(path: string): string;
        resolve(...segments: string[]): string;
      }>,
      import(nodeUrlModule) as Promise<{ fileURLToPath(url: string): string }>,
    ]);
  const peopleFile = new Uint8Array(
    readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../src/app/people.bin"),
    ),
  );
  send(new Response(peopleFile));
  await vi.waitFor(() => expect(row()).toHaveLength(5));
  expect(row().some((text) => /\d+%/.test(text))).toBe(true);
});

it("finds backups for each of the best areas in turn", async () => {
  compact = false;
  engineSource = "wasm";
  await open("");
  // Answer only once every area's journey is on screen.
  holding = ["BACKUPS"];
  expandTopAreas();
  await settle();
  const row = () => texts(`${TOP} [data-metric="backups"] > td`);
  expect(countAsked("BACKUPS")).toBe(1);
  await sendHeld();
  expect(countAsked("BACKUPS")).toBe(5);
  expect(row()).toEqual(Array(5).fill("About as long"));
});

it("ranks Top areas by what matters as soon as it is ticked", async () => {
  compact = false;
  engineSource = "wasm";
  // Leave every other area unknown, which counts as halfway.
  extras = {
    areaFigures: {
      h3Indexes: [hatfield, stratford],
      noiseDb: Uint8Array.of(40, 70),
      schoolWalkMins: {},
    },
  };
  await open("?sort=rent");
  el(".shortlist-toggle").click();
  const names = listNames;
  const box = el('.what-matters [value="quiet"]') as HTMLInputElement;
  const sortBy = (sort: string) => el(`[data-shortlist-sort="${sort}"]`).click();
  expect(el('.what-matters [value="gym"]').closest("[hidden]")).not.toBeNull();
  sortBy("best");
  await settle();
  const before = names();
  expect(before[0]).not.toBe("Hatfield");
  sortBy("rent");
  await settle();

  // Only Best match counts it, so go back to that rather than do nothing.
  box.click();
  await settle();
  expect(window.location.search).toBe("?matters=quiet");
  expect(names()[0]).toBe("Hatfield");
  expect(texts(".shortlist-row__matters")[0]).toBe("40 dB");

  // The file names it too.
  const saved = vi.fn((_: Blob) => "blob:list");
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: saved, revokeObjectURL: vi.fn() }));
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockReturnValue();
  el('[data-shortlist-export="csv"]').click();
  expect(await saved.mock.lastCall![0].text()).toMatch(
    /What matters: Quiet streets\r\n1,Hatfield,.*,40 dB\r\n/,
  );

  // Taking it away brings the old list back, in whatever order it has.
  box.click();
  await settle();
  expect(names()).toEqual(before);
  box.click();
  sortBy("rent");
  box.click();
  await settle();
  expect(window.location.search).toBe("?sort=rent");
});

it("ranks Top areas by the chosen kind of school", async () => {
  compact = false;
  // Each area is the best one for only one of the two kinds.
  extras = {
    areaFigures: {
      h3Indexes: [hatfield, stratford],
      schoolWalkMins: {
        good_any: Uint8Array.of(30, 2),
        good_primary: Uint8Array.of(3, 40),
      },
    },
  };
  await open("?matters=schools&school=good_primary");
  el(".shortlist-toggle").click();
  expect(listNames()[0]).toBe("Hatfield");
  expect(texts(".shortlist-row__matters")[0]).toBe("good primary school 3 min walk");
});

it("follows the ranking and settings in the expanded Top areas, but not once it shrinks", async () => {
  compact = false;
  await open("");
  expandTopAreas();
  await settle();
  const best = tableNames();
  // Drop the answers that were on their way for the last ranking.
  holding = ["EXPLAIN_HEX"];
  el('[data-shortlist-sort="rent"]').click();
  const cheapest = tableNames();
  expect(cheapest).not.toEqual(best);
  expect(cheapest).toEqual(listNames().slice(0, 5));
  el('[data-shortlist-sort="commute"]').click();
  await sendHeld();
  expect(tableNames()).toEqual(listNames().slice(0, 5));
  const totals = texts(`${TOP} [data-metric="est-total"] > td`);
  expect(totals.filter((text) => /\u00a3/.test(text))).toHaveLength(5);

  // Areas that were here before need no more answers.
  const count = countAsked("EXPLAIN_HEX");
  el('[data-shortlist-sort="best"]').click();
  await settle();
  expect(tableNames()).toEqual(best);
  expect(countAsked("EXPLAIN_HEX")).toBe(count);

  el(`${TOP} .expand-button`).click();
  expect(el(`${TOP} .comparison-table`)).toBeNull();
  el('[data-shortlist-sort="rent"]').click();
  el(".quick-trips .pin-drop-btn").click();
  choosePlace("Stratford");
  await settle();
  expect(countAsked("EXPLAIN_HEX")).toBe(count);
  expect(countAsked("QUICK_TRIPS")).toBe(0);
});

it("clears the expanded Top areas when no area is left, or the workplace changes", async () => {
  compact = false;
  await open("");
  expandTopAreas();
  await settle();
  expect(tableNames()).toHaveLength(5);
  const rent = el("#rent-slider") as HTMLInputElement;
  const setRent = (value: string) => moveSlider(rent, Number(value));
  setRent(rent.min);
  await settle();
  expect(tableNames()).toEqual([]);
  expect(el(".shortlist-empty").hidden).toBe(false);
  expect(isTopExpanded()).toBe(true);
  setRent(rent.max);
  await settle();
  expect(tableNames()).toHaveLength(5);

  holding = ["COMPUTE_ISOCHRONE"];
  chooseOffice("Canary Wharf");
  await settle();
  expect(tableNames()).toEqual([]);
  await sendHeld();
  expect(tableNames()).toEqual(listNames().slice(0, 5));
});

it("charts the expanded Top areas in place of the table", async () => {
  compact = false;
  await open("");
  expandTopAreas();
  await settle();
  const button = el(".cost-chart-toggle");
  button.click();
  expect(button.textContent).toBe("Show table");
  expect(isTopExpanded()).toBe(true);
  expect(el(`${TOP} .comparison-table`)).toBeNull();

  // Ask for no details of areas that nothing shows.
  const count = countAsked("EXPLAIN_HEX");
  el('[data-shortlist-sort="rent"]').click();
  await settle();
  expect(countAsked("EXPLAIN_HEX")).toBe(count);

  button.click();
  await settle();
  expect(tableNames()).toEqual(listNames().slice(0, 5));
  expect(countAsked("EXPLAIN_HEX")).toBeGreaterThan(count);
});

it("opens an area from the expanded Top areas, or adds it to the comparison", async () => {
  compact = false;
  await open(`?cmp=${five.slice(0, 2).join(",")}`);
  expandTopAreas();
  await settle();
  const tray = el(".comparison-tray");
  for (const index of [0, 1, 2]) compareButtons()[index]!.click();
  await settle();
  // Stay here to choose more, even though a second area usually opens it.
  expect([isTopExpanded(), tray.hidden]).toEqual([true, true]);
  expect(el(".comparison-toggle").textContent).toContain("Compare (5)");
  expect(compareButtons().map((button) => button.textContent)).toEqual([
    "\u2713 Compare",
    "\u2713 Compare",
    "\u2713 Compare",
    "Compare is full",
    "Compare is full",
  ]);
  expect(compareButtons()[3]!.disabled).toBe(true);
  expect(compareButtons()[0]!.getAttribute("aria-label")).toContain(
    tableNames()[0],
  );
  compareButtons()[0]!.click();
  expect(el(".comparison-toggle").textContent).toContain("Compare (4)");
  // Leaving the comparison keeps an area in this table.
  expect(tableNames()).toHaveLength(5);

  const [, second] = tableNames();
  const count = countAsked("EXPLAIN_HEX");
  document
    .querySelectorAll<HTMLElement>(`${TOP} .comparison-col__select`)[1]!
    .click();
  await settle();
  expect(isTopExpanded()).toBe(false);
  expect(el(".shortlist-drawer").hidden).toBe(true);
  expect(el(".inspector-card__title").textContent).toContain(second);
  expect(countAsked("EXPLAIN_HEX")).toBe(count);

  expandTopAreas();
  el(".comparison-toggle").click();
  expect([isTopExpanded(), tray.hidden]).toEqual([false, false]);
  expandTopAreas();
  expect([isTopExpanded(), tray.hidden]).toEqual([true, true]);
  pickOnMap();
  expect(isTopExpanded()).toBe(false);
});

it("shrinks the expanded Top areas in the same steps as the area details", async () => {
  compact = false;
  await open("");
  expandTopAreas();
  await settle();
  el(`${TOP} .comparison-group__toggle`).focus();
  press("Escape");
  expect([isTopExpanded(), el(".shortlist-drawer").hidden]).toEqual([
    false,
    false,
  ]);
  expect(document.activeElement).toBe(el(`${TOP} .expand-button`));
  press("Escape");
  expect(el(".shortlist-drawer").hidden).toBe(true);

  expandTopAreas();
  printing = true;
  changeRoom(false);
  printing = false;
  changeRoom(true);
  expect(isTopExpanded()).toBe(true);
  el(`${TOP} .comparison-group__toggle`).focus();
  changeRoom(false);
  expect(isTopExpanded()).toBe(false);
  expect(document.activeElement).toBe(el(".shortlist-drawer__close"));

  // It opens at its usual size again after it closes.
  changeRoom(true);
  expandTopAreas();
  el(".shortlist-drawer__close").click();
  el(".shortlist-toggle").click();
  expect(isTopExpanded()).toBe(false);
});

it("lays the expanded Top areas over the area details", async () => {
  const css = (await readStylesCss()).replace(/\s+/g, " ");
  expect(css).toContain(
    ".app-shell:has(> .shortlist-panel.expanded-panel) > .inspector-card { visibility: hidden; }",
  );
  // The list keeps its place in the page behind the table.
  expect(css).toContain(
    '} .shortlist-drawer[data-view="table"] > :is(.shortlist-list, .shortlist-empty) { display: none; }',
  );
  const print = css.slice(css.indexOf("@media print"));
  expect(print).toContain(
    '.shortlist-drawer[data-view="table"] { width: 100%; }',
  );
  expect(print).toContain(".comparison-col > .inspector-card__compare,");
});

it("offers to expand at the width that the stylesheet has room for", async () => {
  const css = (await readStylesCss()).replace(/\s+/g, " ");
  const start = css.indexOf(`@media screen and ${EXPAND_QUERY} {`);
  expect(start).toBeGreaterThan(-1);
  const block = css.slice(start, css.indexOf("@media", start + 1));
  expect(block).toContain(".expand-button { display: inline-flex; }");
  // It is hidden before that, after the rule that shows every round button.
  const hidden = css.lastIndexOf(".expand-button { display: none; }", start);
  expect(hidden).toBeGreaterThan(css.indexOf(".expand-button, .inspector-card"));
  // Leave 388px for the filters and legend, a strip of map, and 54px for the
  // zoom buttons.
  expect(block).toMatch(
    /\.expanded-panel \{ right: calc\(54px \+ [^;]+; width: min\( 1400px, 100vw - 442px - clamp\(120px, 8vw, 200px\) - env\(safe-area-inset-left, 0px\) - env\(safe-area-inset-right, 0px\) \);/,
  );
  // A notice shows above it, such as one saying that the figures are made up.
  expect(block).toContain(
    ".app-shell:has(.map-notice) > .expanded-panel { --notice-room: 48px; }",
  );
  expect(block).toContain("margin-top: var(--notice-room, 0px);");
  const source = await import("../src/ui/expandButton");
  expect(source.EXPAND_QUERY).toBe(EXPAND_QUERY);
});

it("keeps the stylesheet and script on the same width range", async () => {
  const css = (await readStylesCss()).replace(/\s+/g, " ");
  const start = css.indexOf(`@media ${COMPACT_QUERY} {`);
  expect(start).toBeGreaterThan(-1);
  const block = css.slice(start, css.indexOf("@media", start + 1));
  expect(block).toMatch(
    /\.control-panel--expanded ~ \.inspector-card, \.inspector-card:has\(~ \.comparison-panel--expanded\) \{ visibility: hidden; \}/,
  );
  expect(block).toMatch(
    /\.control-panel__body \{ height: 0; padding-block: 0; visibility: hidden; \}/,
  );
});

const rows = () => [...document.querySelectorAll<HTMLElement>(".shortlist-row")];
const rowNames = () =>
  rows().map((row) => row.querySelector(".shortlist-row__station")!.textContent);
const title = () => el(".inspector-card__title").textContent;

it("fits the numbers beside the open list once, then holds the map still", async () => {
  docks = true;
  await open("");
  placePanels();
  el(".shortlist-toggle").click();
  const drawer = el("#shortlist-drawer");
  const box = vi.spyOn(drawer, "getBoundingClientRect");
  box.mockReturnValue({ left: 16, right: 388 } as DOMRect);
  map.fitBounds.mockClear();

  // Every number starts behind the details.
  map.project.mockImplementation(() => ({ x: 900, y: 500 }));
  rows()[0]!.click();
  await settle();
  expect(title()).toBe(rowNames()[0]);
  expect(map.easeTo).not.toHaveBeenCalled();
  expect(map.fitBounds).toHaveBeenCalledTimes(1);
  const { bounds, padding } = lastFit();
  expect(padding.left).toBeGreaterThan(388);
  expect(bounds[0]).not.toEqual(bounds[1]);

  // Nothing moves while the next area is in view, whatever else is hidden.
  map.project.mockImplementation(() => ({ x: 460, y: 500 }));
  rows()[1]!.click();
  await settle();
  expect(title()).toBe(rowNames()[1]);
  expect(map.fitBounds).toHaveBeenCalledTimes(1);

  // An area behind a panel comes back into view, even if it was open.
  map.project.mockImplementation(() => ({ x: 900, y: 500 }));
  rows()[1]!.click();
  await settle();
  expect(map.fitBounds).toHaveBeenCalledTimes(2);
  expect(lastFit().bounds[0]).toEqual(lastFit().bounds[1]);
  expect(drawer.hidden).toBe(false);

  // The styles hide these while the list is open, and closing it ends them.
  expect(el(".area-steps")).not.toBeNull();
  el(".shortlist-drawer__close").click();
  expect(el("#inspector-card").hidden).toBe(false);
  expect(el(".area-steps")).toBeNull();
});

it("goes through Top areas from the details on a small window", async () => {
  await open("");
  const names = rowNames();
  const steps = () => el(".area-steps");
  const [previous, next] = [0, 1].map(
    (i) => () => steps().querySelectorAll("button")[i]!,
  );
  el(".shortlist-toggle").click();
  rows()[0]!.click();
  await settle();
  expect(el("#shortlist-drawer").hidden).toBe(true);
  const status = () => steps().querySelector("[role=status]")!.textContent;
  expect(status()).toBe(`${names[0]}, 1 of ${names.length} top areas`);
  expect(previous!().getAttribute("aria-disabled")).toBe("true");
  expect(next!().getAttribute("aria-label")).toBe(`Next: ${names[1]}`);

  // Two quick presses move on by two, and the focus stays on the button.
  next!().focus();
  next!().click();
  next!().click();
  await settle();
  expect(title()).toBe(names[2]);
  expect(document.activeElement).toBe(next!());
  previous!().click();
  await settle();
  expect(title()).toBe(names[1]);

  // Pressing the map leaves the list, even for one of its areas.
  await clickArea(engine.getStationHex("tottenham_hale")!);
  expect(title()).toBe(names[0]);
  expect(steps()).toBeNull();
});

const steps = () => window.history.state.steps.length;
/** Say what is open, in place of looking at the page. */
const shown = () => {
  const hex = new URLSearchParams(window.location.search).get("hex");
  const areas = { [surbiton]: "surbiton", [stratford]: "stratford" };
  return [
    hex && (areas[hex] ?? hex),
    !el(".comparison-tray").hidden && "comparison",
    !el("#shortlist-drawer").hidden && "list",
    el(".control-panel--expanded") && "filters",
    el(".map-pick-banner")?.checkVisibility() && "pick",
  ]
    .filter(Boolean)
    .join(" + ");
};
/** Let jsdom reach another entry in its history, which takes two tasks. */
const finishGoingBack = () => vi.advanceTimersByTimeAsync(5);
async function go(by: number): Promise<string> {
  window.history.go(by);
  await finishGoingBack();
  return shown();
}
/** Press something, and wait for any step back that closing it takes. */
async function pressOn(selector: string): Promise<string> {
  el(selector).click();
  await finishGoingBack();
  return shown();
}
/** Leave an area out of the next maps, as new settings can. */
const lose = (lost: string) => {
  changeMap = (payload) => ({
    type: "ISOCHRONE_RESULT",
    payload: {
      ...payload,
      cells: payload.cells.filter(({ h3Index }) => h3Index !== lost),
    },
  });
};
const openList = () =>
  pressOn(phone ? ".mobile-chip--shortlist" : ".shortlist-toggle");

it("goes back through each area on a computer, then to the map", async () => {
  await open("?a=kings_cross");
  await clickArea(surbiton);
  await clickArea(stratford);
  await clickArea(surbiton);
  expect(steps()).toBe(4);
  expect(await go(-1)).toBe("stratford");
  expect(el("#inspector-card").hidden).toBe(false);
  expect(await go(-1)).toBe("surbiton");
  expect(await go(-1)).toBe("");
  expect(el("#inspector-card").hidden).toBe(true);
  // The next press leaves the site, as this is the entry that opened it.
  expect(steps()).toBe(1);
  expect(await go(2)).toBe("stratford");
  // Closing goes to the map, rather than to the area before.
  expect(await pressOn(".inspector-card__close")).toBe("");
  expect(steps()).toBe(1);
});

it("only closes an area on a phone, however many were opened", async () => {
  [phone, compact] = [true, false];
  await open("?a=kings_cross");
  await clickArea(surbiton);
  await clickArea(stratford);
  expect(steps()).toBe(2);
  expect(await go(-1)).toBe("");
  expect(steps()).toBe(1);
});

it.each(["phone", "compact", "wide"])(
  "goes back from an area to the list it came from (%s)",
  async (layout) => {
    [phone, compact] = [layout === "phone", layout === "compact"];
    await open("?a=kings_cross");
    expect(await openList()).toBe("list");
    expect(await pressOn(".shortlist-list button")).not.toMatch(/^$|list/);
    expect(await go(-1)).toBe("list");
    expect(await go(-1)).toBe("");
    // Opening the list over an area on a phone returns to it instead.
    await go(2);
    expect(await openList()).toMatch(layout === "phone" ? /^list/ : / list$/);
    expect(steps()).toBe(layout === "phone" ? 2 : 4);
  },
);

it("goes back through Top areas beside the details, and holds the map still", async () => {
  docks = true;
  await open("?a=kings_cross");
  placePanels();
  await openList();
  const names = rowNames();
  for (const row of [0, 1]) {
    rows()[row]!.click();
    await finishGoingBack();
  }
  expect([title(), steps()]).toEqual([names[1], 4]);
  map.easeTo.mockClear();
  map.fitBounds.mockClear();
  map.project.mockImplementation(() => ({ x: 460, y: 500 }));
  expect(await go(-1)).toMatch(/ list$/);
  expect(title()).toBe(names[0]);
  expect(map.easeTo).not.toHaveBeenCalled();
  expect(map.fitBounds).not.toHaveBeenCalled();
  // Closing the list leaves the area, which Back then closes.
  expect(await pressOn(".shortlist-drawer__close")).not.toMatch(/^$|list/);
  expect(steps()).toBe(2);
  expect(await go(-1)).toBe("");
});

it("drops earlier areas when closing one beside the list", async () => {
  docks = true;
  await open("?a=kings_cross");
  placePanels();
  await clickArea(surbiton);
  await clickArea(stratford);
  await openList();
  expect(await pressOn(".inspector-card__close")).toBe("list");
  expect(await go(-1)).toBe("");
  expect(steps()).toBe(1);
});

/** Add the modal methods that jsdom leaves out of <dialog>. */
function addModals(): void {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
      this.dispatchEvent(new Event("close"));
    },
  });
}
const isAboutOpen = () => document.querySelector(".welcome-guide") !== null;

it("closes About first, and keeps what was open behind it", async () => {
  addModals();
  await open("?a=kings_cross");
  await clickArea(surbiton);
  await pressOn(".about-btn");
  expect([isAboutOpen(), steps()]).toEqual([true, 3]);
  expect(await go(-1)).toBe("surbiton");
  expect([isAboutOpen(), steps()]).toEqual([false, 2]);
  await go(1);
  expect(isAboutOpen()).toBe(true);
  // Its own button goes back too, and leaves nothing for Back to reopen.
  expect(await pressOn(".welcome-guide__open")).toBe("surbiton");
  expect([isAboutOpen(), steps()]).toEqual([false, 2]);
  expect(await go(-1)).toBe("");
  expect([isAboutOpen(), steps()]).toEqual([false, 1]);
});

it("carries on picking a place on the map once Back closes About", async () => {
  addModals();
  await open("?a=kings_cross");
  pickOnMap();
  await finishGoingBack();
  await pressOn(".about-btn");
  expect(await go(-1)).toBe("pick");
  expect(isAboutOpen()).toBe(false);
});

it("keeps a comparison behind About when Forward opens it again", async () => {
  addModals();
  await open(`?a=kings_cross&cmp=${surbiton},${stratford}`);
  expect(shown()).toBe("comparison");
  await pressOn(".about-btn");
  expect(await go(-1)).toBe("comparison");
  await go(1);
  expect(isAboutOpen()).toBe(true);
  expect(await pressOn(".welcome-guide__open")).toBe("comparison");
});

it("goes back from About to the same area, however many steps there are", async () => {
  addModals();
  await open("?a=kings_cross");
  for (let i = 0; i < 40; i++) await clickArea(i % 2 ? surbiton : stratford);
  expect(shown()).toBe("surbiton");
  const before = steps();
  await pressOn(".about-btn");
  expect(await go(-1)).toBe("surbiton");
  expect([isAboutOpen(), steps()]).toEqual([false, before]);
});

const pressExample = async (index: number) => {
  await pressOn(".about-btn");
  document.querySelectorAll<HTMLElement>(".welcome-guide__example")[index]!.click();
  await finishGoingBack();
};

it("never reopens About after an example that opens Top areas", async () => {
  addModals();
  await open("?a=kings_cross");
  await pressExample(0);
  expect([shown(), isAboutOpen(), steps()]).toEqual(["list", false, 2]);
  expect(await go(-1)).toBe("");
  expect([isAboutOpen(), steps()]).toEqual([false, 1]);
});

it("leaves no step behind after an example from About", async () => {
  addModals();
  await open("?a=kings_cross");
  await clickArea(surbiton);
  await pressExample(1);
  expect([isAboutOpen(), steps()]).toEqual([false, 1]);
  expect(window.location.search).toContain("couple=1");
});

it.each([
  ["phone", ["list", ""]],
  ["compact", ["first", "list", ""]],
])("goes back after pressing Next above the details (%s)", async (layout, wanted) => {
  [phone, compact] = [layout === "phone", layout === "compact"];
  await open("?a=kings_cross");
  await openList();
  const names = rowNames();
  await pressOn(".shortlist-row");
  await pressOn(".area-steps button:last-child");
  expect(title()).toBe(names[1]);
  for (const want of wanted) {
    const now = await go(-1);
    if (want === "first") expect(title()).toBe(names[0]);
    else expect(now).toBe(want);
  }
  expect(steps()).toBe(1);
});

it("goes back from an area to the comparison it came from", async () => {
  await open(`?cmp=${surbiton},${stratford}`);
  expect(shown()).toBe("comparison");
  expect(
    await pressOn(`.comparison-col__select[data-hex-id="${stratford}"]`),
  ).toBe("stratford");
  expect(await go(-1)).toBe("comparison");
  expect(await go(-1)).toBe("");
  expect(steps()).toBe(1);
});

it("never reopens a comparison that was closed beside an area", async () => {
  compact = false;
  await open(`?cmp=${surbiton},${stratford}`);
  await pressOn(".comparison-tray__close");
  await pressOn(".comparison-toggle");
  await clickArea(surbiton);
  expect(shown()).toBe("surbiton + comparison");
  expect(await pressOn(".comparison-tray__close")).toBe("surbiton");
  expect(await go(-1)).toBe("");
  expect(steps()).toBe(1);
});

const three = [surbiton, stratford, five[1]].join();

it.each([
  ["compact", "surbiton"],
  ["wide", "surbiton + comparison"],
])("leaves only from the map after a comparison's link (%s)", async (layout, both) => {
  compact = layout === "compact";
  await open(`?cmp=${three}`);
  expect(steps()).toBe(2);
  await clickArea(surbiton);
  expect(shown()).toBe(both);
  // Closing the comparison leaves the area, which Back then closes.
  if (!compact) {
    expect(await pressOn(".comparison-tray__close")).toBe("surbiton");
    expect(steps()).toBe(2);
    expect(await go(-1)).toBe("");
    expect(steps()).toBe(1);
    await pressOn(".comparison-toggle");
    await clickArea(surbiton);
  }
  await pressOn(".inspector-card__close");
  if (!compact) await pressOn(".comparison-tray__close");
  expect([shown(), steps()]).toEqual(["", 1]);
});

it("closes the area that a link opened before leaving", async () => {
  await open(`?hex=${surbiton}`);
  expect([shown(), steps()]).toEqual(["surbiton", 2]);
  expect(await go(-1)).toBe("");
  expect([steps(), window.location.search]).toEqual([1, "?a=kings_cross"]);
});

it("never reopens a comparison that was closed over an area", async () => {
  await open(`?cmp=${three}`);
  await clickArea(surbiton);
  expect(await pressOn(".comparison-toggle")).toMatch(/comparison$/);
  expect(await pressOn(".comparison-tray__close")).toBe("surbiton");
  expect(await go(-1)).toBe("");
  expect(steps()).toBe(1);
});

it("closes an area after a link's own area has left the map", async () => {
  await open(`?hex=${surbiton}`);
  await clickArea(stratford);
  lose(surbiton);
  await pressOn(".control-panel__mobile-toggle");
  chooseOffice("Bank");
  await settle();
  await pressOn(".control-panel__mobile-toggle");
  expect(shown()).toBe("stratford");
  window.history.back();
  for (let i = 0; i < 3; i += 1) await finishGoingBack();
  expect([shown(), steps()]).toEqual(["", 1]);
});

it("gives an area its step if it opens while another closes", async () => {
  await open("?a=kings_cross");
  await clickArea(surbiton);
  el(".inspector-card__close").click();
  // The browser has begun to go back, but hasn't arrived.
  await Promise.resolve();
  await clickArea(stratford);
  await finishGoingBack();
  expect([shown(), steps()]).toEqual(["stratford", 2]);
  expect(await go(-1)).toBe("");
});

it("passes over a comparison that has since been emptied", async () => {
  await open(`?cmp=${surbiton}`);
  await pressOn(".comparison-toggle");
  await clickArea(surbiton);
  await pressOn(".inspector-card__compare");
  expect([shown(), steps()]).toEqual(["surbiton", 3]);
  window.history.back();
  for (let i = 0; i < 3; i += 1) await finishGoingBack();
  expect([shown(), steps()]).toEqual(["", 1]);
});

it("changes something even where the emptied comparison was under the same area", async () => {
  compact = false;
  await open(`?cmp=${surbiton}`);
  await pressOn(".comparison-toggle");
  await clickArea(surbiton);
  await openList();
  expect(await pressOn(".shortlist-drawer__close")).toBe("surbiton");
  await pressOn(".inspector-card__compare");
  window.history.back();
  for (let i = 0; i < 4; i += 1) await finishGoingBack();
  expect(shown()).not.toBe("surbiton");
});

it.each([
  ["moves to the list's button when Back closes it from inside", true],
  ["stays put when Back closes the list from outside", false],
])("the focus %s", async (_, isInside) => {
  await open("?a=kings_cross");
  await openList();
  const outside = el(".about-btn");
  (isInside ? el(".shortlist-list button") : outside).focus();
  expect(await go(-1)).toBe("");
  expect(document.activeElement).toBe(
    isInside ? el(".shortlist-toggle") : outside,
  );
});

it("keeps the address and its area for the real map after an example", async () => {
  extras = { failure: "data" } as SnapshotExtras;
  const query = `?hex=${five[1]}`;
  await open(query);
  await finishGoingBack();
  lose(five[1]!);
  await pressOn(".load-failed .home-link");
  const opened = () => !el("#inspector-card").hidden;
  expect([opened(), window.location.search]).toEqual([false, query]);
  await clickArea(surbiton);
  expect([opened(), window.location.search]).toEqual([true, query]);
  await go(-1);
  expect([opened(), window.location.search]).toEqual([false, query]);
});

it("adds no step for a setting, and keeps it when going back", async () => {
  await open("?a=kings_cross");
  await clickArea(surbiton);
  await pressOn(".control-panel__mobile-toggle");
  const before = steps();
  const slider = el("#cutoff-slider") as HTMLInputElement;
  for (const mins of [50, 45, 40]) moveSlider(slider, mins);
  chooseOffice("Bank");
  await settle();
  expect(steps()).toBe(before);
  const { search } = window.location;
  expect(await go(-1)).toBe("surbiton");
  expect(window.location.search).toBe(search);
  await go(-1);
  expect(window.location.search).toBe("?cutoff=40&a=bank_monument");
});

it("gives the area back when a phone's filters close", async () => {
  [phone, compact] = [true, false];
  await open("?a=kings_cross");
  await clickArea(surbiton);
  expect(await pressOn(".mobile-chip--filters")).toBe("surbiton + filters");
  chooseOffice("Bank");
  await settle();
  expect(await pressOn(".header-action-btn--close")).toBe("surbiton");
  expect(el("#inspector-card").textContent).toContain("to Bank");
  expect(steps()).toBe(2);
  await pressOn(".mobile-chip--filters");
  expect(await go(-1)).toBe("surbiton");
  await pressOn(".mobile-chip--filters");
  // Earlier tests' pages hear this too, and change the address.
  press("Escape");
  expect(el(".control-panel--expanded")).toBeNull();
  expect(el("#inspector-card").hidden).toBe(false);
});

it("stops picking a place on the map, and returns to the filters", async () => {
  [phone, compact] = [true, false];
  await open("?a=kings_cross");
  await pressOn(".mobile-chip--filters");
  pickOnMap();
  await finishGoingBack();
  expect(shown()).toBe("pick");
  expect(await go(-1)).toBe("filters");
  expect(await go(1)).toBe("");
});

it.each([
  ["an area", "compact", [surbiton, stratford], "stratford", "surbiton"],
  // A reload closes the list, so its step goes too.
  ["a list", "compact", [surbiton, "list"], "surbiton", ""],
  ["a phone's filters", "phone", [surbiton, "filters"], "surbiton", ""],
])("carries on after a reload with %s open", async (_, layout, things, now, next) => {
  [phone, compact] = [layout === "phone", layout === "compact"];
  await open("?a=kings_cross");
  for (const thing of things) {
    if (thing === "list") await openList();
    else if (thing === "filters") await pressOn(".mobile-chip--filters");
    else await clickArea(thing);
  }
  const { state } = window.history;
  const { search } = window.location;
  window.dispatchEvent(new Event("pagehide"));
  vi.resetModules();
  await open(search, state);
  await finishGoingBack();
  expect(shown()).toBe(now);
  expect(await go(-1)).toBe(next);
});

it("skips an area that new settings took off the map", async () => {
  await open("?a=kings_cross");
  await clickArea(surbiton);
  await clickArea(stratford);
  lose(surbiton);
  await pressOn(".control-panel__mobile-toggle");
  chooseOffice("Bank");
  await settle();
  await go(-1);
  expect(shown()).toBe("stratford");
  window.history.back();
  // It takes a second step to pass the missing area.
  for (let i = 0; i < 3; i += 1) await finishGoingBack();
  expect(shown()).toBe("");
  expect(steps()).toBe(1);
});

it("goes back to an area while a new map loads, and then opens it", async () => {
  await open("?a=kings_cross");
  await clickArea(surbiton);
  await clickArea(stratford);
  holding = ["COMPUTE_ISOCHRONE"];
  await pressOn(".control-panel__mobile-toggle");
  chooseOffice("Bank");
  await settle();
  expect(await go(-2)).toBe("surbiton");
  for (const answer of held.splice(0)) answer();
  await settle();
  expect(shown()).toBe("surbiton");
  expect(el("#inspector-card").textContent).toContain("to Bank");
  expect(steps()).toBe(2);
});

it("keeps fewer steps than the browser does", async () => {
  await open("?a=kings_cross");
  for (let i = 0; i < 40; i += 1) {
    await clickArea(i % 2 === 0 ? surbiton : stratford);
  }
  expect(steps()).toBe(30);
  expect(await pressOn(".inspector-card__close")).toBe("");
  expect(steps()).toBe(1);
});

it("leaves each entry's own address behind when adding a step", async () => {
  await open("?a=kings_cross");
  const left: string[] = [];
  const { pushState } = window.history;
  vi.spyOn(window.history, "pushState").mockImplementation((...args) => {
    left.push(window.location.search);
    pushState.apply(window.history, args);
  });
  await clickArea(surbiton);
  await clickArea(stratford);
  expect(left).toEqual(["?a=kings_cross", `?hex=${surbiton}`]);
});

it("still opens areas when the browser refuses another step", async () => {
  await open("?a=kings_cross");
  vi.spyOn(window.history, "pushState").mockImplementation(() => {
    throw new DOMException("Too many", "SecurityError");
  });
  await clickArea(surbiton);
  expect(shown()).toBe("surbiton");
  expect(steps()).toBe(1);
  expect(await pressOn(".inspector-card__close")).toBe("");
});

/** Catch what would be copied, or given to a phone's share menu. */
function catchLinks(share?: (data: ShareData) => Promise<void>) {
  const writeText = vi.fn(async (_url: string) => {});
  vi.stubGlobal(
    "navigator",
    Object.create(navigator, {
      clipboard: { value: { writeText } },
      share: { value: share },
    }),
  );
  return { writeText, copied: () => new URL(writeText.mock.lastCall![0]).search };
}
const keepFlats = (count: number) => {
  const flat = { lat: 51.5416, lng: -0.0042, rentGbp: 1700, compared: true };
  const flats = Array.from({ length: count }, (_, i) => ({
    ...flat,
    id: `${i}`,
    name: `Flat ${i}`,
  }));
  window.localStorage.setItem(FLATS_STORAGE_KEY, JSON.stringify({ flats }));
  onTestFinished(() => window.localStorage.removeItem(FLATS_STORAGE_KEY));
};

it("shares an open area on its own, from a button that names itself", async () => {
  const { copied } = catchLinks(vi.fn());
  const areas = `cmp=${surbiton},${stratford}`;
  await open(`?rent=1800&hex=${surbiton}&${areas}`);
  // A comparison's link leaves out the area behind it.
  await pressOn(".comparison-tray .share-button");
  expect(copied()).toBe(`?a=kings_cross&rent=1800&${areas}&show=compare`);
  await pressOn(".comparison-tray__close");
  const button = el(".inspector-card .share-button");
  expect([button.title, button.getAttribute("aria-label")]).toEqual([
    "Share this area",
    "Share this area",
  ]);
  await pressOn(".inspector-card .share-button");
  // A computer copies the link, even where the browser has a share menu.
  expect(copied()).toBe(`?a=kings_cross&rent=1800&hex=${surbiton}`);
  expect(button.textContent).toBe("Link copied");
  await vi.advanceTimersByTimeAsync(2000);
  expect(button.textContent).toBe("");
  expect(button.title).toBe("Share this area");
});

it.each([
  [1, "Your flat isn't in it."],
  [2, "Your 2 flats aren't in it."],
])("says that a shared comparison lacks %i flats", async (count, words) => {
  keepFlats(count);
  const { copied } = catchLinks();
  await open(`?cmp=${surbiton},${stratford}`);
  const subtitle = el(".comparison-tray__subtitle");
  const usual = subtitle.textContent;
  await pressOn(".comparison-tray .share-button");
  expect(subtitle.textContent).toBe(words);
  expect(el(".comparison-tray .sr-only[role=status]").textContent).toBe(
    `Link copied to clipboard. ${words}`,
  );
  // Neither the link nor the address says anything about a flat.
  const areas = `cmp=${surbiton},${stratford}`;
  expect(copied()).toBe(`?a=kings_cross&${areas}&show=compare`);
  expect(window.location.search).toBe(`?${areas}`);
  await vi.advanceTimersByTimeAsync(5000);
  expect(subtitle.textContent).toBe(words);
  await vi.advanceTimersByTimeAsync(1000);
  expect(subtitle.textContent).toBe(usual);
});

it("says so after a phone's share menu, and makes room for the words", async () => {
  [phone, compact] = [true, false];
  keepFlats(2);
  const share = vi.fn(async () => {});
  catchLinks(share);
  await open(`?cmp=${surbiton},${stratford}&show=compare`);
  const button = el(".comparison-tray .share-button");
  const actions = el(".comparison-tray__actions");
  expect(button.getAttribute("aria-label")).toBe("Share this comparison");
  await pressOn(".comparison-tray .share-button");
  const words = "Your 2 flats aren't in it.";
  expect(el(".comparison-tray__subtitle").textContent).toBe(words);
  expect(actions.textContent).toContain("Add a flat");

  share.mockRejectedValueOnce(new DOMException("No", "NotAllowedError"));
  await pressOn(".comparison-tray .share-button");
  expect(button.textContent).toBe("Link copied");
  expect(actions.textContent).not.toContain("Add a flat");
  // A small phone has no room for every button with this one's full name.
  await pressOn(".comparison-tray__full");
  expect(full().textContent).toBe("Exit");
  expect(full().getAttribute("aria-label")).toBe("Exit full screen");
});

it("offers no link to a comparison of flats alone", async () => {
  keepFlats(2);
  await open("?a=kings_cross");
  await pressOn(".comparison-toggle");
  expect(shown()).toBe("comparison");
  expect(document.querySelector(".comparison-tray .share-button")).toBeNull();
});

it("opens a phone's own share menu, and copies only if it can't", async () => {
  [phone, compact] = [true, false];
  const share = vi.fn<(data: ShareData) => Promise<void>>(async () => {});
  const { writeText } = catchLinks(share);
  await open(`?hex=${surbiton}`);
  const button = el(".inspector-card .share-button");
  await pressOn(".inspector-card .share-button");
  const url = `${window.location.origin}/?a=kings_cross&hex=${surbiton}`;
  expect(share).toHaveBeenCalledExactlyOnceWith({ title: document.title, url });

  // Closing the menu is a choice, so say and copy nothing.
  share.mockRejectedValueOnce(new DOMException("Closed", "AbortError"));
  await pressOn(".inspector-card .share-button");
  expect(button.textContent).toBe("");
  expect(writeText).not.toHaveBeenCalled();

  share.mockRejectedValueOnce(new DOMException("No", "NotAllowedError"));
  await pressOn(".inspector-card .share-button");
  expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
  expect(button.textContent).toBe("Link copied");
});

it.each([
  ["a shared comparison", `&cmp=${surbiton},${stratford}&show=compare`, true],
  ["a shared comparison of one area", `&cmp=${surbiton}&show=compare`, true],
  ["a view with compared areas", `&cmp=${surbiton},${stratford}`, false],
])("opens %s on a phone as it was shared", async (_, query, isOpen) => {
  [phone, compact] = [true, false];
  await open(`?a=bank_monument${query}`);
  expect(shown()).toBe(isOpen ? "comparison" : "");
  expect(window.location.search).not.toContain("show");
  expect(steps()).toBe(isOpen ? 2 : 1);
  if (isOpen) expect(await pressOn(".comparison-tray__close")).toBe("");
  expect(steps()).toBe(1);
});
