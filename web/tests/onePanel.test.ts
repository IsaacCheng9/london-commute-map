// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import type { WorkerRequest, WorkerResponse } from "../src/worker/types";
import { readStylesCss } from "./readStylesCss";

const COMPACT_QUERY = "(min-width: 769px) and (max-width: 1639px)";
const engine = new LondonDemoEngine();
const hatfield = engine.getStationHex("hatfield")!;
const stratford = engine.getStationHex("stratford")!;

const { map, listeners } = vi.hoisted(() => ({
  listeners: new Map<string, (event: unknown) => void>(),
  map: {
    fitBounds: vi.fn(),
    isMoving: vi.fn(() => false),
    // Put every place in the middle of a 960px map unless a test moves it.
    project: vi.fn((_place: [number, number]) => ({ x: 480, y: 500 })),
  },
}));
let clicked = hatfield;

vi.mock("maplibre-gl", () => {
  const container = { clientWidth: 960, clientHeight: 1080 };
  const on = (name: string, ...args: ((event: unknown) => void)[]) =>
    listeners.set(name, args.at(-1)!);
  const known: Record<string, unknown> = {
    ...map,
    on,
    once: on,
    getContainer: () => container,
    getZoom: () => 10,
    getCanvas: () => document.createElement("canvas"),
    getSource: () => ({ setData: vi.fn() }),
    queryRenderedFeatures: () => [{ properties: { h3Index: clicked } }],
  };
  class Marker {
    setLngLat = () => this;
    addTo = () => this;
    remove = () => this;
  }
  return {
    default: {
      addProtocol: vi.fn(),
      NavigationControl: class {},
      AttributionControl: class {},
      ScaleControl: class {},
      Marker,
      Map: class {
        constructor() {
          return new Proxy(known, { get: (o, key: string) => o[key] ?? vi.fn() });
        }
      },
    },
  };
});

let compact = true;
let phone = false;
let onLayoutChange: Map<string, () => void>;
let port: EventTarget & { postMessage: (message: WorkerRequest) => void };
const el = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const shell = () => document.querySelector("main")!.classList;
const toggle = () => el(".control-panel__mobile-toggle");
const settle = () => vi.advanceTimersByTimeAsync(0);
const filtersOpen = () => toggle().getAttribute("aria-expanded") === "true";
const press = (key: string) =>
  window.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }));

/** Mirror the stylesheet's rules for hiding panels, which jsdom ignores. */
function isVisible(this: Element): boolean {
  if (!this.isConnected || this.closest("[hidden]")) return false;
  if (this.closest(".mobile-top-chrome")) return phone;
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
function resize(to: "phone" | "compact" | "wide"): void {
  const crossed = [
    ...((to === "phone") !== phone ? ["(max-width: 768px)"] : []),
    ...((to === "compact") !== compact ? [COMPACT_QUERY] : []),
  ];
  phone = to === "phone";
  compact = to === "compact";
  const focused = document.activeElement as HTMLElement;
  if (!focused.checkVisibility()) focused.blur();
  for (const query of crossed) onLayoutChange.get(query)!();
}

/** Search for a place and choose the first result. */
function choosePlace(name: string): void {
  const input = el(".search-input") as HTMLInputElement;
  input.value = name;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  el(".search-result__main").click();
}

async function open(query: string): Promise<void> {
  window.history.replaceState(null, "", `/${query}`);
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

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  compact = true;
  phone = false;
  onLayoutChange = new Map();
  map.fitBounds.mockClear();
  map.isMoving.mockReturnValue(false);
  map.project.mockImplementation(() => ({ x: 480, y: 500 }));
  vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError())));
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches:
      query === COMPACT_QUERY
        ? compact
        : query === (phone ? "(max-width: 768px)" : "(min-width: 769px)"),
    // Keep the last listener, as the map also has one for its own controls.
    addEventListener: (_: string, listener: () => void) =>
      onLayoutChange.set(query, listener),
    removeEventListener: vi.fn(),
  }));
  Element.prototype.checkVisibility = isVisible;
  port = Object.assign(new EventTarget(), {
    postMessage(message: WorkerRequest) {
      const reply = (data: unknown) =>
        queueMicrotask(() =>
          port.dispatchEvent(
            new MessageEvent("message", { data: data as WorkerResponse }),
          ),
        );
      if (message.type === "INIT") {
        const { requestId } = message;
        reply({ type: "INIT_READY", requestId, engineSource: "demo" });
      } else if (message.type === "COMPUTE_ISOCHRONE") {
        const payload = engine.computeIsochrone(message.payload);
        reply({ type: "ISOCHRONE_RESULT", payload });
      } else if (message.type === "EXPLAIN_HEX") {
        const { requestId, h3Index, mode, trip, pinA, pinB } = message;
        const explanation = engine.explainHex(h3Index, mode, trip, pinA, pinB);
        reply({ type: "EXPLAIN_RESULT", requestId, explanation });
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
  vi.unstubAllGlobals();
});

it("folds the filters into a summary while area details are open", async () => {
  await open("?rent=1800&beds=2");
  expect(shell().contains("app-shell--panel-open")).toBe(false);

  await clickArea(hatfield);
  expect(shell().contains("app-shell--panel-open")).toBe(true);
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(toggle().textContent).toMatch(/^Filters.*King's Cross \u00b7 P90 \u00b7 60m/);
  expect(toggle().textContent).toMatch(/2-bed \u2264\u00a31,800$/);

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

it("leaves the comparison open beside area details in a wide window", async () => {
  compact = false;
  await open(`?cmp=${hatfield},${stratford}`);
  await clickArea(hatfield);
  expect(el(".comparison-tray").hidden).toBe(false);
  expect(map.fitBounds).not.toHaveBeenCalled();
});

it("moves the map only when a panel would cover the area or workplace", async () => {
  await open("");
  vi.spyOn(el("#inspector-card"), "getBoundingClientRect").mockReturnValue({
    left: window.innerWidth - 430,
  } as DOMRect);
  vi.spyOn(el("#control-panel"), "getBoundingClientRect").mockReturnValue({
    bottom: 107,
    right: 388,
  } as DOMRect);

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
  ["wide", "compact", "", "#cutoff-slider", ".control-panel__mobile-toggle"],
  ["wide", "compact", COMPARING, ".inspector-card__compare", ".comparison-tray__close"],
  ["wide", "compact", COMPARING, "#cutoff-slider", ".control-panel__mobile-toggle"],
  ["compact", "wide", COMPARING, ".control-panel__mobile-toggle", ".header-action-btn--saved"],
  ["compact", "phone", "", ".control-panel__mobile-toggle", ".mobile-chip--filters"],
  ["phone", "compact", "", ".mobile-chip--filters", ".control-panel__mobile-toggle"],
  // These stay on screen, though the search box moves in the page.
  ["wide", "compact", "", ".inspector-card__close", ".inspector-card__close"],
  ["compact", "phone", "", ".search-input", ".search-input"],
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
