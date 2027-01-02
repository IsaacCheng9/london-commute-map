// @vitest-environment jsdom
import { cellToLatLng, latLngToCell } from "h3-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { PeopleLookup } from "../src/app/people";
import {
  getHexFillColorExpression,
  getHexFillOpacityExpression,
  UNREACHABLE_FILL,
  type HexFeatureProperties,
} from "../src/map/hexLayer";
import {
  CommuteMapController,
  buildRouteOverlayGeoJson,
  type RouteLineFeatureCollection,
  type RouteStopFeatureCollection,
} from "../src/map/mapController";
import { describeArea } from "../src/map/areaDescription";
import { createInitialAppState, type AppState } from "../src/state/appState";
import { createControlPanel } from "../src/ui/controlPanel";
import { hasNonDefaultState } from "../src/ui/filters/changed";
import type { ControlPanelHandlers } from "../src/ui/filters/view";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import {
  getOfficeHub,
  hubToPinInput,
  type WorkerRequest,
  type WorkerResponse,
  type SnapshotExtras,
} from "../src/worker/types";
import { moveSlider } from "./moveSlider";
import { matchWidth } from "./setup";
import { installPopovers, removePopovers } from "./popovers";
import {
  chooseOffice,
  pickOnMap,
  removeWorkplace,
  typeWorkplace,
  workplaceBox,
} from "./workplaceBoxes";
import { readStylesCss } from "./readStylesCss";
import { finishGoingBack } from "./setup";

const engine = new LondonDemoEngine();
const h3Index = engine.getStationHex("hatfield")!;
const secondH3Index = engine.getStationHex("stratford")!;
let clickedH3Index = h3Index;
const requests: WorkerRequest[] = [];
const listeners = new Map<string, (event: unknown) => void>();
const onceListeners = new Map<string, Array<(event: unknown) => void>>();
const sourceSetData = new Map<
  string,
  ReturnType<typeof vi.fn<(data: unknown) => void>>
>();
const getSourceSetData = (id: string) => {
  let fn = sourceSetData.get(id);
  if (!fn) {
    fn = vi.fn<(data: unknown) => void>();
    sourceSetData.set(id, fn);
  }
  return fn;
};
/** Show Reset as if no search is remembered, as it could forget one. */
const rememberNothing = () =>
  vi.spyOn(Storage.prototype, "getItem").mockReturnValue(null);
/** Every set of areas sent to the map, with the newest last. */
const drawn: (readonly HexFeatureProperties[])[] = [];
/** Figures for an area that replace its own, for the hover text. */
const invented = new Map<unknown, HexFeatureProperties>();
const setFilter = vi.fn();
const setPaintProperty = vi.fn();
const setLayoutProperty = vi.fn();
const addLayer = vi.fn();
const easeTo = vi.fn();
const fitBounds = vi.fn();

vi.mock("../src/map/hexShapes", async (load) => {
  const { HexShapes } =
    await load<typeof import("../src/map/hexShapes")>();
  return {
    HexShapes: class extends HexShapes {
      override update(
        hexes: readonly HexFeatureProperties[],
        isOutlined?: boolean,
      ) {
        drawn.push(hexes);
        super.update(hexes, isOutlined);
      }
      override get(h3Index: unknown) {
        return invented.get(h3Index) ?? super.get(h3Index);
      }
    },
  };
});

// Leave out who lives where unless a test adds it, as some count downloads.
const noPeople = async (): Promise<PeopleLookup> => () => ({});
let loadPeople = noPeople;
vi.mock("../src/app/people", () => ({ loadPeople: () => loadPeople() }));
vi.mock("maplibre-gl", () => ({
  default: {
    addProtocol: vi.fn(),
    NavigationControl: class {},
    AttributionControl: class {},
    ScaleControl: class {},
    Map: class {
      on(name: string, ...args: ((event: unknown) => void)[]) {
        listeners.set(name, args.at(-1)!);
      }
      once(name: string, listener: (event: unknown) => void) {
        const list = onceListeners.get(name) ?? [];
        list.push(listener);
        onceListeners.set(name, list);
        listeners.set(name, (event: unknown) => {
          const pending = onceListeners.get(name) ?? [];
          onceListeners.delete(name);
          for (const fn of pending) {
            fn(event);
          }
        });
      }
      addLayer(layer: unknown) {
        addLayer(layer);
      }
      addControl() {}
      removeControl() {}
      addSource() {}
      getSource(id: string) {
        return { setData: getSourceSetData(id) };
      }
      isSourceLoaded = () => true;
      refreshTiles() {}
      triggerRepaint() {}
      setFeatureState() {}
      setFilter = setFilter;
      setPaintProperty = setPaintProperty;
      setLayoutProperty = setLayoutProperty;
      queryRenderedFeatures() {
        return [{ properties: { h3Index: clickedH3Index } }];
      }
      getCanvas() {
        return document.body;
      }
      getZoom() {
        return 10;
      }
      easeTo = easeTo;
      fitBounds = fitBounds;
      isMoving = () => false;
      getContainer = () => document.body;
      project = () => ({ x: -1, y: -1 });
      remove() {}
    },
    Marker: class {
      constructor(private options: { element: HTMLElement }) {}
      setLngLat() {
        return this;
      }
      getElement() {
        return document.createElement("div");
      }
      addTo() {
        document.body.append(this.options.element);
        return this;
      }
      remove() {
        this.options.element.remove();
      }
    },
  },
}));

const byTimeRequests: Extract<
  WorkerRequest,
  { type: "COMMUTE_BY_TIME" }
>[] = [];

const backupRequests: Extract<
  WorkerRequest,
  { type: "BACKUPS" | "DROP_BACKUPS" }
>[] = [];

class TestWorker extends EventTarget {
  postMessage(message: WorkerRequest) {
    // An earlier test's page can still have a timer running.
    if (this !== port) return;
    // These follow any details on real data, so keep them apart.
    if (message.type === "COMMUTE_BY_TIME") byTimeRequests.push(message);
    else if (message.type === "BACKUPS" || message.type === "DROP_BACKUPS")
      backupRequests.push(message);
    else requests.push(message);
  }
}

let port: TestWorker;
async function reply(data: WorkerResponse) {
  port.dispatchEvent(new MessageEvent("message", { data }));
  await Promise.resolve();
}

function next<T extends WorkerRequest["type"]>(type: T) {
  const request = requests.shift();
  expect(request?.type).toBe(type);
  return request as Extract<WorkerRequest, { type: T }>;
}

/**
 * Take the next explanation request, unless reopening the area replayed its
 * details from cache, which asks nothing.
 */
function nextExplainIfAsked() {
  return requests[0]?.type === "EXPLAIN_HEX"
    ? next("EXPLAIN_HEX")
    : undefined;
}

async function route(
  engineSource: "demo" | "wasm" = "demo",
  hexes: readonly string[] = [h3Index],
  snapshotModes?: readonly string[],
) {
  const { payload } = next("COMPUTE_ISOCHRONE");
  const result = engine.computeIsochrone(payload);
  const allowed = new Set(hexes);
  await reply({
    type: "ISOCHRONE_RESULT",
    payload: {
      ...result,
      engineSource,
      ...(snapshotModes ? { snapshotModes } : {}),
      cells: result.cells.filter((cell) => allowed.has(cell.h3Index)),
    },
  });
}

const el = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const chooseTrip = (trip: "morning" | "evening") => {
  const select = el('select[aria-label="Trip"]') as HTMLSelectElement;
  select.value = trip;
  select.dispatchEvent(new Event("change", { bubbles: true }));
};
/** Read each kind of day as its name, with '*' if selected. */
const kindsOfDay = () =>
  [...document.querySelectorAll<HTMLButtonElement>(".horizon-pill")].map(
    (pill) =>
      pill.textContent +
      (pill.getAttribute("aria-pressed") === "true" ? "*" : ""),
  );
const clickMap = () =>
  listeners.get("click")!({
    point: { x: 10, y: 10 },
    lngLat: { lat: 51.47, lng: -0.454 },
  });
const features = () => drawn.at(-1) ?? [];
/** Hover at a point over an area that has these figures. */
const hover = (
  point: { x: number; y: number },
  figures: Partial<HexFeatureProperties> & { readonly h3Index: string },
) => {
  invented.set(figures.h3Index, {
    ...features()[0]!,
    bestStationName: undefined,
    ...figures,
  });
  listeners.get("mousemove")!({
    point,
    features: [{ properties: { h3Index: figures.h3Index } }],
  });
};
const routeLineCalls = () =>
  (sourceSetData.get("route-overlay-lines")?.mock.calls ?? []).map(
    ([data]) => data as RouteLineFeatureCollection,
  );
const routeStopCalls = () =>
  (sourceSetData.get("route-overlay-stops")?.mock.calls ?? []).map(
    ([data]) => data as RouteStopFeatureCollection,
  );
const routeLines = () => routeLineCalls().at(-1);
const routeStops = () => routeStopCalls().at(-1);

describe("application routing and map interactions", () => {
  beforeEach(async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    invented.clear();
    clickedH3Index = h3Index;
    addLayer.mockClear();
    sourceSetData.clear();
    drawn.length = 0;
    setFilter.mockClear();
    setPaintProperty.mockClear();
    setLayoutProperty.mockClear();
    easeTo.mockClear();
    fitBounds.mockClear();
    port = new TestWorker();
    vi.spyOn(window, "addEventListener");
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Offline in unit test");
      }),
    );
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();
    // Leave "load" unfired, as when a basemap tile never responds.
    listeners.get("style.load")?.({});
  });

  afterEach(() => {
    window.dispatchEvent(new Event("pagehide"));
    const target: EventTarget = window;
    for (const [type, listener] of vi.mocked(target.addEventListener).mock
      .calls) {
      if (type === "keydown") target.removeEventListener(type, listener);
    }
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("says what the colours mean, and which kind of day they allow for", async () => {
    const day = el('select[aria-label="Kind of day"]') as HTMLSelectElement;
    const keys = el(".map-key .legend-keys");
    const info = () => el(".map-key .figure-info").getAttribute("aria-description");
    const count = el(".reach-stat__value");
    expect(el(".map-key__title").textContent).toBe("Time to King's Cross");
    expect(day.selectedOptions[0]!.textContent).toBe("on a bad day");
    expect(info()).toContain("9 in 10 journeys are quicker.");
    expect(keys.textContent).not.toContain("9 in 10 journeys are quicker.");
    // The area takes 34 minutes with no delays, and 55 on a bad day.
    const cutoff = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoff, 45);
    expect(count.textContent).toBe("0");
    const days = [...document.querySelectorAll<HTMLElement>(".horizon-pill")];
    expect(
      days.map((day) => day.closest<HTMLElement>("[data-hint]")!.dataset.hint),
    ).toEqual(["no delays", "P50", "P90"]);
    days[0]!.click();
    expect(count.textContent).toBe("0");
    expect(day.selectedOptions[0]!.textContent).toBe("with no delays");
    // The map keeps its old colours until the new times arrive.
    expect(keys.textContent).toMatch(/Updating\u2026$/);
    expect(info()).not.toContain("timetable");
    await route();
    expect(count.textContent).toBe("1");
    expect(info()).toContain("Times come from the timetable.");
    expect(keys.textContent).not.toContain("Updating");
    day.value = "p50";
    day.dispatchEvent(new Event("change", { bubbles: true }));
    expect(window.location.search).toBe("?mode=p50&cutoff=45");
    await route();
    expect(info()).toContain("Half of journeys are quicker.");
    chooseTrip("evening");
    expect(keys.textContent).toMatch(/Updating\u2026$/);
    await route();
    // The day is about times, so leave it out when the colours are not.
    el('[data-overlay-mode="rent"]').click();
    expect(day.hidden).toBe(true);
    expect(info()).not.toContain("journeys");
  });

  it("says how to see an area's details until someone has", async () => {
    const line = el(".map-key__line");
    const hint = "Choose any area on the map to see its details.";
    expect(line.textContent).toBe(hint);
    // Tapping the map sets the workplace now, so the hint would be wrong.
    pickOnMap();
    expect(line.hidden).toBe(true);
    pickOnMap();
    expect(line.hidden).toBe(false);

    clickMap();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(line.hidden).toBe(true);
    expect(window.localStorage.getItem("lcm.areaOpened.v1")).not.toBeNull();
  });

  it("keeps saying that figures are made up, whatever the map is doing", async () => {
    const notice = () => el(".map-notice")?.textContent;
    expect(notice()).toBe("Made-up figures");
    chooseTrip("evening");
    expect(notice()).toBe("Made-up figures");
    await route();
    expect(notice()).toBe("Made-up figures");
    chooseTrip("morning");
    await route("wasm");
    expect(notice()).toBeUndefined();
  });

  it("neither checks an example's figures nor links them to real homes", async () => {
    clickMap();
    const q = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB),
    });
    expect(el(".area-answer__commute").textContent).toContain("min to");
    expect(el(".area-answer__limits")).toBeNull();
    expect(el(".inspector-listings")).toBeNull();
    el(".inspector-card__compare").click();
    el(".comparison-toggle").click();
    expect(el(".comparison-tray").textContent).not.toContain("Rightmove");
  });

  it("draws the hexes once when the basemap never finishes loading", () => {
    expect(addLayer).toHaveBeenCalledTimes(12);
    expect(features()[0]?.h3Index).toBe(h3Index);
    listeners.get("load")?.({});
    expect(addLayer).toHaveBeenCalledTimes(12);
  });

  it("hovers hexes without filter updates, caches tooltip layout, and keeps click selection", () => {
    const addedLayerIds = addLayer.mock.calls.map(
      ([layer]) => (layer as { id?: string }).id,
    );
    expect(addedLayerIds).not.toContain("commute-hexes-hover");
    expect(addedLayerIds).toContain("commute-hexes-selected");

    setFilter.mockClear();

    const mapEl = el("#map");
    Object.defineProperty(mapEl, "clientWidth", {
      configurable: true,
      value: 800,
    });

    const tooltip = el(".map-tooltip");
    const offsetWidthSpy = vi.fn(() => 180);
    const offsetHeightSpy = vi.fn(() => 28);
    Object.defineProperty(tooltip, "offsetWidth", {
      configurable: true,
      get: offsetWidthSpy,
    });
    Object.defineProperty(tooltip, "offsetHeight", {
      configurable: true,
      get: offsetHeightSpy,
    });

    const firstProps = {
      h3Index,
      bestStationName: "Barking",
      walkMins: 6,
      accessMode: "walk" as const,
      activeMins: 28,
      medianRentGbp: 1850,
      medianPriceKGbp: 450,
    };
    const secondProps = {
      h3Index: secondH3Index,
      bestStationName: "Stratford Bus Station (Bus)",
      walkMins: 4,
      accessMode: "walk" as const,
      activeMins: 19,
      medianRentGbp: 2200,
      medianPriceKGbp: 520,
    };

    hover({ x: 100, y: 200 }, firstProps);
    expect(tooltip.hidden).toBe(false);
    expect(document.body.style.cursor).toBe("pointer");
    expect(tooltip.textContent).toBe(
      "Barking\nStation: 6 min walk\n28 min \u00b7 Rent (1-bed) \u00a31,850/mo \u00b7 Sale \u00a3450k",
    );
    expect(tooltip.style.transform).toMatch(/^translate3d\(114px, 164px, 0(px)?\)$/);
    expect(offsetWidthSpy).toHaveBeenCalledTimes(1);
    expect(offsetHeightSpy).toHaveBeenCalledTimes(1);

    // Moving within the same hex updates position without re-measuring layout.
    hover({ x: 112, y: 215 }, firstProps);
    expect(tooltip.style.transform).toMatch(/^translate3d\(126px, 179px, 0(px)?\)$/);
    expect(offsetWidthSpy).toHaveBeenCalledTimes(1);
    expect(offsetHeightSpy).toHaveBeenCalledTimes(1);

    // Moving onto a different hex updates the tooltip text and refreshes cached size.
    hover({ x: 140, y: 240 }, secondProps);
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toBe(
      "Stratford Bus Station\nBus stop: 4 min walk\n19 min \u00b7 Rent (1-bed) \u00a32,200/mo \u00b7 Sale \u00a3520k",
    );
    expect(offsetWidthSpy).toHaveBeenCalledTimes(2);
    expect(offsetHeightSpy).toHaveBeenCalledTimes(2);
    expect(setFilter).not.toHaveBeenCalled();

    // Leaving the hex layer hides the tooltip and resets cached text.
    listeners.get("mouseleave")!({});
    expect(tooltip.hidden).toBe(true);
    expect(document.body.style.cursor).toBe("");

    // Re-entering the last hovered hex re-displays and re-measures cleanly.
    hover({ x: 150, y: 250 }, secondProps);
    expect(tooltip.hidden).toBe(false);
    expect(document.body.style.cursor).toBe("pointer");
    expect(offsetWidthSpy).toHaveBeenCalledTimes(3);
    expect(offsetHeightSpy).toHaveBeenCalledTimes(3);

    // Updating hex data while hovering hides the tooltip and resets the cursor.
    const cutoff = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoff, 45);
    expect(tooltip.hidden).toBe(true);
    expect(document.body.style.cursor).toBe("");

    // Hovering again then entering pin-drop mode hides the tooltip and shows crosshair.
    hover({ x: 150, y: 250 }, secondProps);
    expect(tooltip.hidden).toBe(false);
    expect(document.body.style.cursor).toBe("pointer");
    pickOnMap();
    expect(tooltip.hidden).toBe(true);
    expect(document.body.style.cursor).toBe("crosshair");

    // Exit pin-drop mode so click selection runs in inspect mode and cursor resets.
    pickOnMap();
    expect(document.body.style.cursor).toBe("");

    // Clicking a hex still filters the selected outline layer.
    clickMap();
    expect(setFilter).toHaveBeenCalledWith("commute-hexes-selected", [
      "==",
      ["get", "h3Index"],
      h3Index,
    ]);
  });

  it("applies pending data on style load and wires the overlay and mobile sheet", () => {
    expect(addLayer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "commute-hexes-fill",
        source: "commute-hexes",
      }),
    );
    expect(features()[0]?.h3Index).toBe(h3Index);
    expect(document.querySelector(".control-panel__subtitle")).toBeNull();
    expect(el(".header-meta-row").hidden).toBe(true);
    expect(el(".map-pin__label").textContent).toBe("King's Cross");
    expect(workplaceBox("B")).toBeNull();
    expect(el(".legend-keys").textContent).toBe("No route in time");
    const expected = document.createElement("span");
    expected.style.backgroundColor = UNREACHABLE_FILL.color;
    expected.style.opacity = String(UNREACHABLE_FILL.opacity);
    const swatch = el(".legend-key__swatch").style;
    expect(swatch.backgroundColor).toBe(expected.style.backgroundColor);
    expect(swatch.opacity).toBe(expected.style.opacity);
    const rent = el("#rent-slider") as HTMLInputElement;
    for (const [value, legend] of [
      [1900, "No route in timeFits"],
      [4000, "No route in time"],
    ] as const) {
      moveSlider(rent, value);
      expect(el(".legend-keys").textContent).toBe(legend);
    }
    const toggle = el(".control-panel__mobile-toggle");
    toggle.click();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(true);
    el('.map-key__colours button[data-overlay-mode="rent"]').click();
    expect(setPaintProperty).toHaveBeenCalledWith(
      "commute-hexes-fill",
      "fill-color",
      expect.any(Array),
    );
    expect(el(".legend-keys").textContent).toBe("No route in timeNo rent figure");
    toggle.click();
  });

  it("dismisses the inspector by button or Escape and ignores late explanations", async () => {
    for (const [asked, action] of ["button", "escape", "late"].entries()) {
      if (asked > 0) {
        // A fresh kind of day makes the area a fresh question again, so that
        // every round still has an explanation on its way.
        document
          .querySelectorAll<HTMLElement>(".horizon-pill")
          [asked === 1 ? 1 : 2]!.click();
        await route();
      }
      clickMap();
      const q = next("EXPLAIN_HEX");
      const escape = () =>
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      if (action === "late") escape();
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: q.requestId,
        explanation: engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB),
      });
      if (action !== "late") {
        expect(el("#inspector-card").hidden).toBe(false);
        if (action === "button") el(".inspector-card__close").click();
        else escape();
      }
      expect(el("#inspector-card").hidden).toBe(true);
      expect(setFilter).toHaveBeenLastCalledWith("commute-hexes-selected", [
        "==",
        ["get", "h3Index"],
        "",
      ]);
    }
  });

  it("invalidates old results, reports a failed drop and recovers with the latest pin", async () => {
    clickMap();
    const q = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB),
    });
    pickOnMap();
    clickMap();
    const { payload } = next("COMPUTE_ISOCHRONE");
    expect(payload.pinA).toMatchObject({ lat: 51.47, lng: -0.454 });
    // Keep old areas drawn while loading rather than blanking in an extra pass.
    expect(features()).toHaveLength(1);
    expect(workplaceBox()!.value).toBe("Pinned location (51.470, -0.454)");
    // The old details wait, marked as out of date, and go if it fails.
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#inspector-card").getAttribute("aria-busy")).toBe("true");
    await reply({
      type: "ERROR",
      requestId: payload.requestId,
      message: "Outside coverage",
    });
    expect(features()).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(true);
    expect(el('[role="alert"]').textContent).toBe("Outside coverage");
    expect(el(".reach-stat__value").textContent).toBe("\u2014");
    expect(el(".pill--status").hidden).toBe(false);
    expect(el(".pill--status").textContent).toBe("Routing failed");
    expect(el("#control-panel").textContent).not.toMatch(/\bms\b/);
    clickMap();
    expect(requests).toHaveLength(0);
    chooseOffice("Bank");
    const stale = next("COMPUTE_ISOCHRONE");
    chooseOffice("Liverpool Street");
    await route();
    await reply({
      type: "ERROR",
      requestId: stale.payload.requestId,
      message: "Stale failure",
    });
    expect(features()).toHaveLength(1);
    expect(el('[role="alert"]').hidden).toBe(true);
    expect(el(".pill--status").hidden).toBe(true);
    expect(el(".pill--status").textContent).toBe("");
    expect(workplaceBox()!.value).toBe("Liverpool Street");
  });

  it("updates areas once on workplace change without a blanking pass", async () => {
    expect(features()).toHaveLength(1);
    drawn.length = 0;

    chooseOffice("Bank");
    // Keep old areas drawn while the new isochrone computes, but ignore clicks.
    expect(drawn).toHaveLength(0);
    clickMap();
    expect(requests.filter(({ type }) => type === "EXPLAIN_HEX")).toHaveLength(
      0,
    );

    await route();
    expect(drawn).toHaveLength(1);
    expect(features()).toHaveLength(1);
  });

  it("ignores stale hex clicks while loading without collapsing Top areas or sheets", async () => {
    vi.stubGlobal("matchMedia", (query: string) => matchWidth(query, 1100));
    const shortlistToggle = el(".shortlist-toggle");
    const shortlistDrawer = el("#shortlist-drawer");

    shortlistToggle.click();
    expect(shortlistDrawer.hidden).toBe(false);
    expect(shortlistToggle.getAttribute("aria-expanded")).toBe("true");

    chooseOffice("Bank");
    expect(features()).toHaveLength(1);

    // Clicking a stale hex while loading must not trigger makeWayForDetails.
    clickMap();
    expect(shortlistDrawer.hidden).toBe(false);
    expect(shortlistToggle.getAttribute("aria-expanded")).toBe("true");
    expect(requests.filter(({ type }) => type === "EXPLAIN_HEX")).toHaveLength(
      0,
    );

    // Open the mobile filter sheet while loading and verify stale clicks leave it open.
    const mobileToggle = el(".control-panel__mobile-toggle");
    mobileToggle.click();
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(true);
    clickMap();
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(true);

    // Once the search finishes, clicking a hex closes the sheet and explains the area.
    await route();
    clickMap();
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(false);
    expect(requests.filter(({ type }) => type === "EXPLAIN_HEX")).toHaveLength(
      1,
    );
  });

  it("hides hover tooltips on new search and ignores stale hex hover while loading", async () => {
    const tooltip = el(".map-tooltip");
    const props = {
      h3Index,
      bestStationName: "Barking",
      walkMins: 6,
      accessMode: "walk" as const,
      activeMins: 28,
      medianRentGbp: 1850,
      medianPriceKGbp: 450,
    };

    hover({ x: 100, y: 200 }, props);
    expect(tooltip.hidden).toBe(false);
    expect(document.body.style.cursor).toBe("pointer");

    // Starting a new search hides the open tooltip and resets the cursor.
    chooseOffice("Bank");
    expect(tooltip.hidden).toBe(true);
    expect(document.body.style.cursor).toBe("");

    // Moving over stale hexes while loading must not show a stale tooltip or pointer.
    hover({ x: 120, y: 220 }, props);
    expect(tooltip.hidden).toBe(true);
    expect(document.body.style.cursor).toBe("");

    // Hover resumes once the new areas finish loading.
    await route();
    hover({ x: 120, y: 220 }, props);
    expect(tooltip.hidden).toBe(false);
    expect(document.body.style.cursor).toBe("pointer");
  });

  it("clears stale areas when a workplace search fails or finds no areas", async () => {
    expect(features()).toHaveLength(1);
    drawn.length = 0;

    chooseOffice("Bank");
    const failed = next("COMPUTE_ISOCHRONE");
    expect(drawn).toHaveLength(0);
    await reply({
      type: "ERROR",
      requestId: failed.payload.requestId,
      message: "Worker error",
    });
    expect(drawn).toHaveLength(1);
    expect(features()).toHaveLength(0);

    // Recover with valid areas, then clear when a search returns empty cells.
    chooseOffice("Liverpool Street");
    await route();
    expect(features()).toHaveLength(1);
    drawn.length = 0;

    chooseOffice("Victoria");
    const empty = next("COMPUTE_ISOCHRONE");
    expect(drawn).toHaveLength(0);
    const result = engine.computeIsochrone(empty.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: { ...result, cells: [] },
    });
    expect(drawn).toHaveLength(1);
    expect(features()).toHaveLength(0);
  });

  it("shows weekday trips home and offers no Saturday trip", async () => {
    const tripSelect = () =>
      el('select[aria-label="Trip"]') as HTMLSelectElement;
    expect(tripSelect().value).toBe("morning");
    expect([...tripSelect().options].map(({ value }) => value)).toEqual([
      "morning",
      "evening",
    ]);
    expect(el(".trip-note").hidden).toBe(true);
    tripSelect().value = "evening";
    tripSelect().dispatchEvent(new Event("change", { bubbles: true }));
    expect(requests[0]).toMatchObject({ payload: { trip: "evening" } });
    await route();
    expect(tripSelect().value).toBe("evening");
    expect(el(".trip-note").textContent).toContain("In the example");
    clickMap();
    const q = next("EXPLAIN_HEX");
    expect(q.trip).toBe("evening");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB),
    });
    expect(el("#inspector-card").textContent).toContain("Weekday Evening");
    expect(el(".leg-item:last-child").textContent).toContain(
      "Walk home from Hatfield",
    );
    expect(
      el(`#${tripSelect().getAttribute("aria-describedby")}`).textContent,
    ).toBe(el(".trip-note").textContent);
    expect(el("#inspector-card").textContent).not.toContain("Sat ");
  });

  it("hides the evening trip note for the WASM engine", async () => {
    const tripSelect = () =>
      el('select[aria-label="Trip"]') as HTMLSelectElement;
    chooseOffice("Bank");
    await route("wasm");
    expect(el(".trip-note").hidden).toBe(true);

    tripSelect().value = "evening";
    tripSelect().dispatchEvent(new Event("change", { bubbles: true }));
    expect(el(".trip-note").hidden).toBe(true);
    await route("wasm");
    expect(tripSelect().value).toBe("evening");
    expect(el(".trip-note").hidden).toBe(true);
    expect(el(".trip-note").textContent).toBe("");
  });

  it("places evening office and home walks on the correct ends of the timeline", async () => {
    chooseTrip("evening");
    await route();
    clickMap();
    const q = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB),
    });
    expect(el(".leg-item:first-child").textContent).toContain(
      "Walk to King's Cross",
    );
    expect(el(".leg-item:last-child").textContent).toContain(
      "Walk home from Hatfield",
    );
    expect(el(".inspector-card__meta").textContent).toContain("walk home");
    expect(el(".inspector-housing").textContent).toContain(
      "Illustrative 1-Bed Rent",
    );
    expect(el(".inspector-housing").textContent).toContain(
      "Illustrative Sold Price (all types)",
    );
    const card = el("#inspector-card").textContent!;
    expect(el(".inspector-driver .inspector-disclosure__text").textContent).toContain(
      "Delay, housing and crime figures are made up for this example.",
    );
    expect(card).not.toMatch(
      /empirical|historical|observed|measured|HSP|EJT|service-level|line-level/i,
    );
  });

  it("omits unknown station metadata and displays missing rent and price independently", async () => {
    const housing = {
      medianRentGbp: 0,
      medianRent1BedGbp: 0,
      medianRent2BedGbp: 0,
      medianRent3BedGbp: 0,
      medianPriceKGbp: 0,
    };
    hover({ x: 200, y: 300 }, { h3Index, activeMins: 25, ...housing });
    expect(el(".map-tooltip").textContent).toBe(
      "25 min \u00b7 Rent (1-bed) No data \u00b7 Sale No data",
    );
    clickMap();
    const q = next("EXPLAIN_HEX");
    const explanation = engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: { ...explanation, ...housing, medianPriceKGbp: 453 },
    });
    expect(el(".housing-metric:first-child strong").textContent).toBe(
      "No data",
    );
    expect(el(".housing-metric:last-child strong").textContent).toBe(
      "\u00a3453k",
    );
  });

  it("formats sold prices of GBP 1M or more in millions in the tooltip and inspector", async () => {
    const housing = {
      medianRentGbp: 2400,
      medianRent1BedGbp: 2400,
      medianRent2BedGbp: 3100,
      medianRent3BedGbp: 4200,
      medianPriceKGbp: 1050,
    };
    hover({ x: 200, y: 300 }, { h3Index, activeMins: 25, ...housing });
    expect(el(".map-tooltip").textContent).toBe(
      "25 min \u00b7 Rent (1-bed) \u00a32,400/mo \u00b7 Sale \u00a31.05M",
    );
    clickMap();
    const q = next("EXPLAIN_HEX");
    const explanation = engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: { ...explanation, ...housing },
    });
    expect(el(".housing-metric:first-child strong").textContent).toBe(
      "\u00a32,400/mo",
    );
    expect(el(".housing-metric:last-child strong").textContent).toBe(
      "\u00a31.05M",
    );
  });

  it("rounds the P90 tail to at most one decimal place", async () => {
    clickMap();
    const q = next("EXPLAIN_HEX");
    const explanation = engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB);
    const leg = explanation.legs[0]!;
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: {
        ...explanation,
        legs: [170, 120].map((s) => ({ ...leg, p90DelayMins: s / 60 })),
      },
    });
    const tails = [...document.querySelectorAll(".leg-item__metrics")].map(
      (metrics) => metrics.textContent?.split(" \u00b7 ")[1],
    );
    expect(tails).toEqual(["2.8 min late on a bad day (P90)", "2 min late on a bad day (P90)"]);
  });

  it("shows partner controls and marker only in couple mode", async () => {
    for (const enabled of [true, false]) {
      if (enabled) chooseOffice("Canary Wharf", "B");
      else removeWorkplace("B");
      expect(workplaceBox("B") === null).toBe(!enabled);
      expect(Boolean(el(".map-pin--b"))).toBe(enabled);
      await route();
      expect(features()[0]?.pinBMins === -1).toBe(!enabled);
    }
  });

  it("updates and clears route overlay sources across inspection lifecycle", async () => {
    const emptyCollection = { type: "FeatureCollection", features: [] };

    const inspectActiveHex = async () => {
      clickMap();
      const q = nextExplainIfAsked();
      if (q) {
        await reply({
          type: "EXPLAIN_RESULT",
          requestId: q.requestId,
          explanation: engine.explainHex(
            q.h3Index,
            q.mode,
            q.trip,
            q.pinA,
            q.pinB,
          ),
        });
      }
      expect(routeLines()?.features.length).toBeGreaterThan(0);
      expect(routeStops()?.features.length).toBeGreaterThan(0);
    };

    // EXPLAIN_RESULT populates both route sources independently of commute-hexes.
    await inspectActiveHex();
    expect(features()).toHaveLength(1);
    expect(features()[0]?.h3Index).toBe(h3Index);

    // Inspector close clears both route sources.
    let lineCount = routeLineCalls().length;
    let stopCount = routeStopCalls().length;
    el(".inspector-card__close").click();
    expect(routeLineCalls()).toHaveLength(lineCount + 1);
    expect(routeStopCalls()).toHaveLength(stopCount + 1);
    expect(routeLines()).toEqual(emptyCollection);
    expect(routeStops()).toEqual(emptyCollection);

    // Escape clears both route sources.
    await inspectActiveHex();
    lineCount = routeLineCalls().length;
    stopCount = routeStopCalls().length;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(routeLineCalls()).toHaveLength(lineCount + 1);
    expect(routeStopCalls()).toHaveLength(stopCount + 1);
    expect(routeLines()).toEqual(emptyCollection);
    expect(routeStops()).toEqual(emptyCollection);

    // Recompute start clears both route sources before ISOCHRONE_RESULT arrives.
    await inspectActiveHex();
    lineCount = routeLineCalls().length;
    stopCount = routeStopCalls().length;
    chooseOffice("Liverpool Street");
    expect(routeLineCalls()).toHaveLength(lineCount + 1);
    expect(routeStopCalls()).toHaveLength(stopCount + 1);
    expect(routeLines()).toEqual(emptyCollection);
    expect(routeStops()).toEqual(emptyCollection);

    // Finish recompute with two available hexes and re-explain the selected hex.
    await route("demo", [h3Index, secondH3Index]);
    const refreshed = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refreshed.requestId,
      explanation: engine.explainHex(
        refreshed.h3Index,
        refreshed.mode,
        refreshed.trip,
        refreshed.pinA,
        refreshed.pinB,
      ),
    });
    expect(routeLines()?.features.length).toBeGreaterThan(0);
    expect(routeStops()?.features.length).toBeGreaterThan(0);

    // New hex click clears both route sources immediately while EXPLAIN_HEX is in flight.
    lineCount = routeLineCalls().length;
    stopCount = routeStopCalls().length;
    clickedH3Index = secondH3Index;
    clickMap();
    expect(routeLineCalls()).toHaveLength(lineCount + 1);
    expect(routeStopCalls()).toHaveLength(stopCount + 1);
    expect(routeLines()).toEqual(emptyCollection);
    expect(routeStops()).toEqual(emptyCollection);

    // EXPLAIN_HEX ERROR pushes empty FeatureCollections to both route sources.
    const failedExplain = next("EXPLAIN_HEX");
    expect(failedExplain.h3Index).toBe(secondH3Index);
    lineCount = routeLineCalls().length;
    stopCount = routeStopCalls().length;
    await reply({
      type: "ERROR",
      requestId: failedExplain.requestId,
      message: "Route details unavailable",
    });
    expect(routeLineCalls()).toHaveLength(lineCount + 1);
    expect(routeStopCalls()).toHaveLength(stopCount + 1);
    expect(routeLines()).toEqual(emptyCollection);
    expect(routeStops()).toEqual(emptyCollection);
    expect(el('[role="alert"]').textContent).toBe("Route details unavailable");
    expect(setFilter).toHaveBeenLastCalledWith("commute-hexes-selected", [
      "==",
      ["get", "h3Index"],
      "",
    ]);
  });

  it("hydrates search state from URL query parameters on startup", async () => {
    vi.resetModules();
    requests.length = 0;
    addLayer.mockClear();
    port = new TestWorker();
    window.history.replaceState(
      null,
      "",
      `/?mode=scheduled&trip=evening&a=bank&couple=1&b=victoria&cutoff=45&overlay=rent&hex=${h3Index}`,
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';

    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });

    const computeReq = next("COMPUTE_ISOCHRONE");
    expect(computeReq.payload).toMatchObject({
      mode: "scheduled",
      trip: "evening",
      maxCutoffMins: 45,
      pinA: { hubId: "bank_monument", label: "Bank" },
      pinB: { hubId: "victoria", label: "Victoria" },
    });

    const result = engine.computeIsochrone(computeReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...result,
        engineSource: "demo",
        cells: result.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    listeners.get("style.load")?.({});

    expect(addLayer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "commute-hexes-fill",
        paint: expect.objectContaining({
          "fill-color": getHexFillColorExpression("rent"),
          "fill-opacity": getHexFillOpacityExpression("rent"),
        }),
      }),
    );

    expect(el(".horizon-pill:first-child").getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(
      (el('select[aria-label="Trip"]') as HTMLSelectElement).value,
    ).toBe("evening");
    expect(workplaceBox("B")!.value).toBe("Victoria");
    expect((el("#cutoff-slider") as HTMLInputElement).value).toBe("45");
    expect(
      el('.map-key__colours button[data-overlay-mode="rent"]').classList.contains(
        "is-active",
      ),
    ).toBe(true);

    const explainReq = next("EXPLAIN_HEX");
    expect(explainReq.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: engine.explainHex(
        explainReq.h3Index,
        explainReq.mode,
        explainReq.trip,
        explainReq.pinA,
        explainReq.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
  });

  it("hydrates legacy hub URL slugs into custom pins without activating any of the 7 preset buttons", async () => {
    vi.resetModules();
    requests.length = 0;
    port = new TestWorker();
    window.history.replaceState(
      null,
      "",
      "/?a=farringdon&couple=1&b=london_bridge",
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';

    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });

    const computeReq = next("COMPUTE_ISOCHRONE");
    expect(computeReq.payload.pinA).toEqual({
      lat: 51.5203,
      lng: -0.1053,
      label: "Farringdon",
    });
    expect(computeReq.payload.pinA.hubId).toBeUndefined();
    expect(computeReq.payload.pinB).toEqual({
      lat: 51.5052,
      lng: -0.0864,
      label: "London Bridge",
    });
    expect(computeReq.payload.pinB?.hubId).toBeUndefined();

    // The second workplace is in view, so More options does not count it.
    const more = el("#control-panel .fold--group");
    expect(more.hasAttribute("open")).toBe(false);
    expect(more.contains(workplaceBox("B"))).toBe(false);
    expect(more.querySelector(".fold__value")!.textContent).toBe("");
    for (const slot of ["A", "B"] as const) {
      workplaceBox(slot)!.click();
      const offices = workplaceBox(slot)!.closest(".work-field")!;
      expect(offices.querySelectorAll(".hub-chip")).toHaveLength(7);
      expect(offices.querySelector(".hub-chip.is-active")).toBeNull();
    }
  });

  it("syncs control changes to window.location.search via replaceState", async () => {
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    expect(window.location.search).toBe("?a=kings_cross");

    el(".horizon-pill:first-child").click();
    await route();
    expect(window.location.search).toBe("?mode=scheduled");

    const cutoff = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoff, 45);
    expect(window.location.search).toBe("?mode=scheduled&cutoff=45");

    chooseOffice("Canary Wharf", "B");
    await route();
    expect(window.location.search).toBe("?mode=scheduled&cutoff=45&couple=1");
    expect(replaceSpy).toHaveBeenCalled();
  });

  it("switches between Scheduled, P50 and P90 in area details, in place", async () => {
    const explain = async () => {
      const request = next("EXPLAIN_HEX");
      const { h3Index, mode, trip, pinA, pinB, requestId } = request;
      const explanation = engine.explainHex(h3Index, mode, trip, pinA, pinB);
      await reply({ type: "EXPLAIN_RESULT", requestId, explanation });
      return mode;
    };
    const time = (mode: string) => el(`.horizon-stat[data-mode="${mode}"]`);
    const pressed = () =>
      [...document.querySelectorAll<HTMLElement>(".horizon-stat")]
        .filter((stat) => stat.getAttribute("aria-pressed") === "true")
        .map((stat) => stat.dataset.mode);
    clickMap();
    await explain();
    expect(pressed()).toEqual(["p90"]);
    el(".inspector-card__body").scrollTop = 40;

    for (const mode of ["p50", "scheduled"]) {
      time(mode).focus();
      time(mode).click();
      // Show the choice at once, and keep details open while routes load.
      const check = () => {
        expect(el("#inspector-card").hidden).toBe(false);
        expect(pressed()).toEqual([mode]);
        expect(document.activeElement).toBe(time(mode));
        expect(el(".inspector-card__body").scrollTop).toBe(40);
      };
      check();
      expect(window.location.search).toContain(`mode=${mode}`);
      expect(kindsOfDay()).toContain(mode === "p50" ? "Typical day*" : "Scheduled*");
      await route();
      check();
      expect(await explain()).toBe(mode);
      check();
    }

    time("scheduled").click();
    expect(requests).toHaveLength(0);

    // Press again while the last choice is still loading its route. A redraw
    // must also leave the boxes in place, or it would lose a click under way.
    const p90 = time("p90");
    time("p50").click();
    await route();
    p90.click();
    expect(el("#inspector-card").hidden).toBe(false);
    expect(pressed()).toEqual(["p90"]);
    requests.length = 0;
    time("p50").click();
    await route();
    await explain();
    expect(time("p90")).toBe(p90);
  });

  it("colours the map for the chosen view even if its search fails", async () => {
    el(".horizon-pill:first-child").click();
    const { payload } = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ERROR",
      requestId: payload.requestId,
      message: "Routing failed",
    });
    const { activeMins, scheduledMins, p90Mins } = features()[0]!;
    expect(scheduledMins).not.toBe(p90Mins);
    expect(activeMins).toBe(scheduledMins);

    // Those areas are out of date, so the next change is not silent and clears
    // the map if it fails too.
    el(".horizon-pill:nth-child(2)").click();
    const retry = next("COMPUTE_ISOCHRONE");
    expect(el("#control-panel").textContent).toContain("Updating");
    expect(el(".reach-stat__value").textContent).toBe("\u2014");
    await reply({
      type: "ERROR",
      requestId: retry.payload.requestId,
      message: "Routing failed",
    });
    expect(features()).toHaveLength(0);
  });

  it("clears an unmapped URL hex after routing so it is not re-serialized", async () => {
    vi.resetModules();
    requests.length = 0;
    port = new TestWorker();
    const unmappedHex = latLngToCell(51.5007, -0.1246, 9);
    expect(unmappedHex).not.toBe(h3Index);
    window.history.replaceState(null, "", `/?mode=scheduled&hex=${unmappedHex}`);
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';

    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();
    listeners.get("style.load")?.({});

    expect(requests).toHaveLength(0);
    expect(window.location.search).toBe("?mode=scheduled");

    const cutoff = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoff, 45);
    expect(window.location.search).toBe("?mode=scheduled&cutoff=45");
  });

  it("uses plain-English workplace labels and toggles the map-pick banner", async () => {
    const sectionTitles = [
      ...document.querySelectorAll(".panel-section__title"),
    ].map((node) => node.textContent);
    expect(sectionTitles.slice(0, 4)).toEqual([
      "Where you work",
      "When you travel",
      "Your limits",
      "Current Home",
    ]);
    expect(el(".what-matters h2").textContent).toBe("What matters to you?");
    expect(sectionTitles).not.toContain("Office Hub & Pins");
    expect(workplaceBox()!.value).toBe("King's Cross");
    // Ways to change it wait until the box is in use.
    const choices = () => el(".work-field__choices")?.textContent;
    expect(choices()).toBeUndefined();
    workplaceBox()!.click();
    expect(choices()).toMatch(/^BankLiverpool Street.*Pick on map$/);

    const banner = el(".map-pick-banner");
    const topBar = el(".mobile-top-chrome");
    expect(banner.hidden).toBe(true);
    // Read out what to do, as the focus stays where it was.
    expect(banner.getAttribute("role")).toBe("status");
    expect(banner.getAttribute("aria-live")).toBe("polite");

    // Arm map pick in single-office mode and cancel with Escape.
    pickOnMap();
    workplaceBox()!.click();
    expect(choices()).toContain("Cancel map pick");
    expect(banner.hidden).toBe(false);
    expect(banner.classList.contains("map-pick-banner--b")).toBe(false);
    expect(topBar.hidden).toBe(true);
    expect(el(".map-pick-banner__text").textContent).toBe(
      "Click anywhere on the map to set your workplace \u00b7 Esc to cancel",
    );

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(banner.hidden).toBe(true);
    expect(topBar.hidden).toBe(false);
    expect(choices()).toContain("Pick on map");

    // Touchscreens have no Escape key, but the Cancel button stays.
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(pointer: coarse)",
    }));
    pickOnMap();
    expect(el(".map-pick-banner__text").textContent).toBe(
      "Tap anywhere on the map to set your workplace",
    );
    el(".map-pick-banner__cancel").click();
    expect(banner.hidden).toBe(true);
    vi.stubGlobal("matchMedia", (query: string) => matchWidth(query, 1920));

    // Name the second workplace, even before it is chosen.
    pickOnMap("B");
    expect(workplaceBox("B")).toBeNull();
    expect(banner.hidden).toBe(false);
    expect(banner.classList.contains("map-pick-banner--b")).toBe(true);
    expect(el(".map-pick-banner__text").textContent).toBe(
      "Click anywhere on the map to set Workplace B \u00b7 Esc to cancel",
    );
    el(".map-pick-banner__cancel").click();
    expect(banner.hidden).toBe(true);
  });

  it("inspects a mapped location, flags an unmapped area, and sets workplace from search", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("SE15%204QN")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 200,
            result: {
              postcode: "SE15 4QN",
              longitude: -0.0688,
              latitude: 51.4712,
              admin_ward: "Peckham",
              admin_district: "Southwark",
            },
          }),
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ type: "FeatureCollection", features: [] }),
      } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    const searchInput = el(
      'input[aria-label="Search location"]',
    ) as HTMLInputElement;

    // 1. Selecting a mapped station from instant local suggestions cancels map pick and opens the inspector.
    pickOnMap();
    expect(el(".map-pick-banner").hidden).toBe(false);
    expect(document.body.style.cursor).toBe("crosshair");
    searchInput.value = "Hatfield";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    const mainBtn = el(".search-result__main");
    expect(mainBtn.textContent).toContain("Hatfield");
    mainBtn.click();

    expect(el(".map-pick-banner").hidden).toBe(true);
    expect(document.body.style.cursor).toBe("");
    expect(easeTo).toHaveBeenLastCalledWith(
      expect.objectContaining({ zoom: 12 }),
    );
    const explain = next("EXPLAIN_HEX");
    expect(explain.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explain.requestId,
      explanation: engine.explainHex(
        explain.h3Index,
        explain.mode,
        explain.trip,
        explain.pinA,
        explain.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el(".search-feedback").hidden).toBe(true);
    expect(routeLines()?.features.length).toBeGreaterThan(0);
    expect(routeStops()?.features.length).toBeGreaterThan(0);
    expect(window.location.search).toBe(`?hex=${h3Index}`);

    // Escape cancels armed map pick first without closing the inspector or route overlay,
    // then closes the inspector, clears the route overlay, and removes hex from the URL.
    pickOnMap();
    expect(el(".map-pick-banner").hidden).toBe(false);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(el(".map-pick-banner").hidden).toBe(true);
    expect(el("#inspector-card").hidden).toBe(false);
    expect(routeLines()?.features.length).toBeGreaterThan(0);
    expect(window.location.search).toBe(`?hex=${h3Index}`);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(el("#inspector-card").hidden).toBe(true);
    expect(routeLines()?.features).toEqual([]);
    expect(routeStops()?.features).toEqual([]);
    expect(window.location.search).toBe("?a=kings_cross");

    // 2. Selecting a postcode outside the loaded hex grid shows an inline note.
    searchInput.value = "SE15 4QN";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);

    el(".search-result__main").click();
    expect(el(".search-feedback").hidden).toBe(false);
    expect(el(".search-feedback").textContent).toBe(
      "SE15 4QN is outside the example's areas.",
    );

    // 3. Choosing a workplace clears any active route overlay, updates pinA, syncs URL, and recomputes.
    clickMap();
    const explainBeforeWorkplace = nextExplainIfAsked();
    if (explainBeforeWorkplace) {
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: explainBeforeWorkplace.requestId,
        explanation: engine.explainHex(
          explainBeforeWorkplace.h3Index,
          explainBeforeWorkplace.mode,
          explainBeforeWorkplace.trip,
          explainBeforeWorkplace.pinA,
          explainBeforeWorkplace.pinB,
        ),
      });
    }
    expect(routeLines()?.features.length).toBeGreaterThan(0);
    expect(routeStops()?.features.length).toBeGreaterThan(0);

    typeWorkplace("SE15 4QN");
    await vi.advanceTimersByTimeAsync(1000);
    el(".work-field .search-result__main").click();

    const { payload } = next("COMPUTE_ISOCHRONE");
    expect(payload.pinA).toMatchObject({
      label: "SE15 4QN",
      lng: -0.0688,
      lat: 51.4712,
    });
    expect(window.location.search).toBe(
      `?a=51.4712,-0.0688&al=SE15%204QN&hex=${h3Index}`,
    );
    expect(routeLines()?.features).toEqual([]);
    expect(routeStops()?.features).toEqual([]);
    expect(easeTo).toHaveBeenLastCalledWith(
      expect.objectContaining({ center: [-0.0688, 51.4712] }),
    );
    vi.useRealTimers();
  });

  it("names an office area's station only if it has another name", () => {
    const caption = () =>
      el(".work-field").parentElement!.querySelector(".snap-caption")
        ?.textContent;
    expect(caption()).toBeUndefined();
    chooseOffice("Soho");
    // Say it before the times arrive, so that nothing below moves.
    expect(caption()).toBe("Via Tottenham Court Road");
    chooseOffice("Bank");
    expect(caption()).toBeUndefined();
  });

  it("sets Workplace B from its own box and keeps both in view", async () => {
    vi.useFakeTimers();
    typeWorkplace("Soho", "B");
    // An empty or unfinished box changes nothing.
    expect(requests).toHaveLength(0);
    expect(window.location.search).toBe("?a=kings_cross");
    el(".work-field--b .search-result__main").click();

    const { payload } = next("COMPUTE_ISOCHRONE");
    expect(payload.pinB).toMatchObject({ label: "Soho", hubId: "soho" });
    expect(window.location.search).toBe("?couple=1&b=soho");
    expect(fitBounds).toHaveBeenCalledOnce();
    expect(workplaceBox("B")!.value).toBe("Soho");

    // While that is still in flight, inspecting a place shows loading feedback.
    const searchInput = el(
      'input[aria-label="Search location"]',
    ) as HTMLInputElement;
    searchInput.value = "Bank";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    el(".control-panel__search .search-result__main").click();
    expect(el(".control-panel__search .search-feedback").textContent).toBe(
      "Still updating commute times. Try again in a moment.",
    );
    expect(requests).toHaveLength(0);
    vi.useRealTimers();
  });

  it("changes a workplace from the keyboard, as often as asked", () => {
    const press = (key: string) =>
      workplaceBox()!.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    workplaceBox()!.focus();
    expect(el(".work-field__choices")).toBeNull();
    press("ArrowDown");
    expect(el(".work-field__choices")).not.toBeNull();
    for (const name of ["Soho", "Bank"]) {
      typeWorkplace(name);
      press("ArrowDown");
      press("ArrowUp");
      press("Enter");
      expect(workplaceBox()!.value).toBe(name);
      expect(el(".work-field .sr-only").textContent).toBe(name);
      expect(next("COMPUTE_ISOCHRONE").payload.pinA.label).toBe(name);
    }
  });

  it("goes back to the workplace in use when its box is left", () => {
    typeWorkplace("moorg");
    expect(workplaceBox()!.value).toBe("moorg");
    workplaceBox()!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(workplaceBox()!.value).toBe("King's Cross");

    typeWorkplace("moorg");
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(workplaceBox()!.value).toBe("King's Cross");

    // An empty second box goes, as nothing was added.
    typeWorkplace("", "B");
    expect(document.activeElement).toBe(workplaceBox("B"));
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(workplaceBox("B")).toBeNull();
    expect(requests).toHaveLength(0);
  });

  it("returns to the workplace's box before its suggestions go", () => {
    const pick = (name: string) => {
      typeWorkplace(name);
      const suggestion = el(".work-field .search-result__main");
      suggestion.focus();
      suggestion.click();
      expect(workplaceBox()!.value).toBe(name);
    };
    pick("Soho");
    expect(document.activeElement).toBe(workplaceBox());
    // A touch screen would open its keyboard over the map.
    Element.prototype.scrollIntoView = () => {};
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) => ({ matches: query === "(pointer: coarse)" }) as MediaQueryList,
    );
    const focus = vi.spyOn(workplaceBox()!, "focus");
    pick("Bank");
    expect(focus).not.toHaveBeenCalled();
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  });

  it("keeps the keyboard's place as the second workplace comes and goes", async () => {
    typeWorkplace("moorg", "B");
    const escape = { key: "Escape", bubbles: true };
    workplaceBox("B")!.dispatchEvent(new KeyboardEvent("keydown", escape));
    expect(workplaceBox("B")).toBeNull();
    expect(document.activeElement).toBe(el(".work-add"));

    typeWorkplace("Soho", "B");
    const box = workplaceBox("B")!;
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await route();
    expect(box.value).toBe("Soho");
    expect(document.activeElement).toBe(box);

    removeWorkplace("B");
    expect(document.activeElement).toBe(el(".work-add"));
  });

  it("scrolls to all of a workplace's suggestions", () => {
    const shown: Element[] = [];
    Element.prototype.scrollIntoView = function () {
      shown.push(this);
    };
    try {
      typeWorkplace("", "B");
      expect(shown.at(-1)).toBe(el(".work-field--b .work-field__choices"));
      typeWorkplace("Clapham", "B");
      expect(shown.at(-1)).toBe(el(".work-field--b .search-results"));
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });

  it("keeps the second workplace when the first is removed", async () => {
    chooseOffice("Bank", "B");
    await route();
    removeWorkplace("A");
    const { payload } = next("COMPUTE_ISOCHRONE");
    expect(payload).toMatchObject({ pinA: { hubId: "bank_monument" }, pinB: null });
    expect(window.location.search).toBe("?a=bank_monument");
    expect(workplaceBox()!.value).toBe("Bank");
    expect(workplaceBox("B")).toBeNull();
  });

  it("switches the inline time selector between morning and evening, syncs URL, and refreshes open inspector", async () => {
    const tripSelect = () =>
      el('select[aria-label="Trip"]') as HTMLSelectElement;
    const timeSelect = () => el("#commute-time-select") as HTMLSelectElement;
    const timeLabel = () => timeSelect().labels![0]!.textContent;
    const optionLabels = () =>
      [...timeSelect().options].map((opt) => opt.textContent);

    // Default morning state: Arrive by 09:00, 11 options from 07:30 to 10:00.
    expect(timeLabel()).toBe("Arrive by");
    expect(tripSelect().value).toBe("morning");
    expect(timeSelect().value).toBe("540");
    expect(optionLabels()[0]).toBe("07:30");
    expect(optionLabels().at(-1)).toBe("10:00");
    expect(optionLabels()).toHaveLength(11);
    expect(el(".trip-note").hidden).toBe(true);

    // Open inspector card on Hatfield first so we verify time changes refresh it.
    clickMap();
    const initialExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: initialExplain.requestId,
      explanation: engine.explainHex(
        initialExplain.h3Index,
        initialExplain.mode,
        initialExplain.trip,
        initialExplain.pinA,
        initialExplain.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);

    // Change morning arrival to 08:30 (510).
    timeSelect().value = "510";
    timeSelect().dispatchEvent(new Event("change", { bubbles: true }));
    expect(window.location.search).toBe(`?am=0830&hex=${h3Index}`);
    expect(requests[0]).toMatchObject({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        morningArriveMins: 510,
        eveningDepartMins: 1050,
      },
    });
    await route("demo");
    expect(timeSelect().value).toBe("510");
    expect(el(".trip-note").hidden).toBe(false);
    expect(el(".trip-note").textContent).toContain("as long at any time");

    // Open inspector refreshes automatically with the new morning time.
    const refreshedAmExplain = next("EXPLAIN_HEX");
    expect(refreshedAmExplain.morningArriveMins).toBe(510);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refreshedAmExplain.requestId,
      explanation: engine.explainHex(
        refreshedAmExplain.h3Index,
        refreshedAmExplain.mode,
        refreshedAmExplain.trip,
        refreshedAmExplain.pinA,
        refreshedAmExplain.pinB,
        {
          morningArriveMins: refreshedAmExplain.morningArriveMins,
          eveningDepartMins: refreshedAmExplain.eveningDepartMins,
        },
      ),
    });
    expect(el(".inspector-card .inspector-section > h4").textContent).toBe(
      "Times (Weekday Morning \u00b7 by 08:30)",
    );

    // Switch to evening: Leave at 17:30, 13 options from 16:30 to 19:30.
    tripSelect().value = "evening";
    tripSelect().dispatchEvent(new Event("change", { bubbles: true }));
    await route("wasm");
    const eveningExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: eveningExplain.requestId,
      explanation: engine.explainHex(
        eveningExplain.h3Index,
        eveningExplain.mode,
        eveningExplain.trip,
        eveningExplain.pinA,
        eveningExplain.pinB,
      ),
    });
    expect(timeLabel()).toBe("Leave at");
    expect(timeSelect().value).toBe("1050");
    expect(optionLabels()[0]).toBe("16:30");
    expect(optionLabels().at(-1)).toBe("19:30");
    expect(optionLabels()).toHaveLength(13);

    // Change evening departure to 18:00 (1080) on WASM: demo caveat stays hidden.
    timeSelect().value = "1080";
    timeSelect().dispatchEvent(new Event("change", { bubbles: true }));
    expect(window.location.search).toBe(
      `?trip=evening&am=0830&pm=1800&hex=${h3Index}`,
    );
    expect(requests[0]).toMatchObject({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        trip: "evening",
        morningArriveMins: 510,
        eveningDepartMins: 1080,
      },
    });
    await route("wasm");
    expect(timeSelect().value).toBe("1080");
    expect(el(".trip-note").hidden).toBe(true);
    const refreshedPmExplain = next("EXPLAIN_HEX");
    expect(refreshedPmExplain.eveningDepartMins).toBe(1080);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refreshedPmExplain.requestId,
      explanation: engine.explainHex(
        refreshedPmExplain.h3Index,
        refreshedPmExplain.mode,
        refreshedPmExplain.trip,
        refreshedPmExplain.pinA,
        refreshedPmExplain.pinB,
      ),
    });
    expect(el(".inspector-card .inspector-section > h4").textContent).toBe(
      "Times (Weekday Evening \u00b7 from 18:00)",
    );
  });

  it("opens old late Saturday links as the default trip and tidies the URL", async () => {
    vi.resetModules();
    requests.length = 0;
    port = new TestWorker();
    window.history.replaceState(
      null,
      "",
      "/?mode=sat_late&trip=evening&am=08:30&pm=1800&sat=00:00",
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';

    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });

    const computeReq = next("COMPUTE_ISOCHRONE");
    expect(computeReq.payload).toMatchObject({
      mode: "p90",
      trip: "morning",
      morningArriveMins: 510,
      eveningDepartMins: 1080,
    });
    const result = engine.computeIsochrone(computeReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...result,
        engineSource: "demo",
        cells: result.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });

    const tripSelect = el(
      'select[aria-label="Trip"]',
    ) as HTMLSelectElement;
    expect(tripSelect.value).toBe("morning");
    expect(kindsOfDay()).toEqual(["Scheduled", "Typical day", "Bad day*"]);
    expect((el("#commute-time-select") as HTMLSelectElement).value).toBe("510");
    expect(el('[role="alert"]').hidden).toBe(true);
    expect(window.location.search).toBe("?am=0830&pm=1800");
  });

  it("switches bedroom rent bands instantly without worker recompute and updates map, legend, tooltip, inspector, and URL", async () => {
    const bedButtons = () => [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Property size for monthly rent"] button',
      ),
    ];
    const rentSliderLabel = () =>
      document.querySelector<HTMLLabelElement>('label[for="rent-slider"]')!
        .textContent;
    const legendTitle = () =>
      el(".map-key__title").textContent;
    const overlayRentBtn = el(
      '.map-key__colours button[data-overlay-mode="rent"]',
    );

    // Default state: 1-bed selected, no beds= param in URL.
    expect(bedButtons().map((btn) => btn.textContent)).toEqual([
      "1-bed",
      "2-bed",
      "3-bed",
      "All",
    ]);
    expect(bedButtons()[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(rentSliderLabel()).toBe("Max 1-Bed Monthly Rent");
    expect(window.location.search).toBe("?a=kings_cross");

    // Switch overlay to Rent Band and open inspector on Hatfield.
    overlayRentBtn.click();
    expect(legendTitle()).toBe("1-bed rent a month");

    clickMap();
    const explainReq = next("EXPLAIN_HEX");
    const hatfieldExp = engine.explainHex(
      explainReq.h3Index,
      explainReq.mode,
      explainReq.trip,
      explainReq.pinA,
      explainReq.pinB,
    );
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: hatfieldExp,
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(requests).toHaveLength(0);

    const expectedByBand = [
      {
        index: 1,
        band: "2bed" as const,
        query: `?beds=2&overlay=rent&hex=${h3Index}`,
        sliderLabel: "Max 2-Bed Monthly Rent",
        legend: "2-bed rent a month",
        inspectorLabel: "Illustrative 2-Bed Rent",
        rent: hatfieldExp.medianRent2BedGbp!,
        tooltipBand: "2-bed",
      },
      {
        index: 2,
        band: "3bed" as const,
        query: `?beds=3&overlay=rent&hex=${h3Index}`,
        sliderLabel: "Max 3-Bed Monthly Rent",
        legend: "3-bed rent a month",
        inspectorLabel: "Illustrative 3-Bed Rent",
        rent: hatfieldExp.medianRent3BedGbp!,
        tooltipBand: "3-bed",
      },
      {
        index: 3,
        band: "all" as const,
        query: `?beds=all&overlay=rent&hex=${h3Index}`,
        sliderLabel: "Max All-Sizes Monthly Rent",
        legend: "All-sizes rent a month",
        inspectorLabel: "Illustrative All-Sizes Rent",
        rent: hatfieldExp.medianRentGbp,
        tooltipBand: "All",
      },
      {
        index: 0,
        band: "1bed" as const,
        query: `?overlay=rent&hex=${h3Index}`,
        sliderLabel: "Max 1-Bed Monthly Rent",
        legend: "1-bed rent a month",
        inspectorLabel: "Illustrative 1-Bed Rent",
        rent: hatfieldExp.medianRent1BedGbp!,
        tooltipBand: "1-bed",
      },
    ];

    for (const step of expectedByBand) {
      bedButtons()[step.index]!.click();

      // Zero worker calls on bedroom switch.
      expect(requests).toHaveLength(0);
      expect(window.location.search).toBe(step.query);
      expect(bedButtons()[step.index]!.getAttribute("aria-pressed")).toBe(
        "true",
      );
      expect(rentSliderLabel()).toBe(step.sliderLabel);
      expect(legendTitle()).toBe(step.legend);

      const featureProps = features()[0]!;
      expect(featureProps.medianRentGbp).toBe(step.rent);
      expect(featureProps.rentBedrooms).toBe(step.band);

      expect(el(".housing-metric:first-child .housing-metric__label").textContent).toBe(
        step.inspectorLabel,
      );
      expect(el(".housing-metric:first-child .housing-metric__value").textContent).toBe(
        `\u00a3${step.rent.toLocaleString("en-GB")}/mo`,
      );
      expect(el(".housing-metric:last-child .housing-metric__label").textContent).toBe(
        "Illustrative Sold Price (all types)",
      );

      hover({ x: 200, y: 300 }, featureProps);
      expect(el(".map-tooltip").textContent).toContain(
        `Rent (${step.tooltipBand}) \u00a3${step.rent.toLocaleString("en-GB")}/mo`,
      );
    }

    // Tight rent cap excludes higher bedroom bands immediately in reachability summary.
    const rentSlider = el("#rent-slider") as HTMLInputElement;
    const capBetween1And2 = Math.floor(
      ((hatfieldExp.medianRent1BedGbp! + hatfieldExp.medianRent2BedGbp!) / 2) /
        100,
    ) * 100;
    moveSlider(rentSlider, capBetween1And2);
    expect(el(".reach-stat__value").textContent).toBe("1");

    bedButtons()[1]!.click();
    expect(requests).toHaveLength(0);
    expect(el(".reach-stat__value").textContent).toBe("0");
  });

  it("hydrates bedroom rent band from URL query parameter on startup", async () => {
    vi.resetModules();
    requests.length = 0;
    port = new TestWorker();
    window.history.replaceState(null, "", "/?beds=2bed&overlay=rent");
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';

    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();
    listeners.get("style.load")?.({});

    const bedButtons = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Property size for monthly rent"] button',
      ),
    ];
    expect(bedButtons[1]!.getAttribute("aria-pressed")).toBe("true");
    expect(
      document.querySelector<HTMLLabelElement>('label[for="rent-slider"]')!
        .textContent,
    ).toBe("Max 2-Bed Monthly Rent");
    expect(
      el(".map-key__title").textContent,
    ).toBe("2-bed rent a month");
    expect(features()[0]!.rentBedrooms).toBe("2bed");

    // Switching band canonicalizes the URL param without re-querying the worker.
    bedButtons[2]!.click();
    expect(requests).toHaveLength(0);
    expect(window.location.search).toBe("?beds=3&overlay=rent");
    bedButtons[1]!.click();
    expect(window.location.search).toBe("?beds=2&overlay=rent");
  });

  it("closes the search dropdown on Escape from a focused result button without dismissing an open inspector", async () => {
    clickMap();
    const explainReq = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: engine.explainHex(
        explainReq.h3Index,
        explainReq.mode,
        explainReq.trip,
        explainReq.pinA,
        explainReq.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(routeLines()?.features.length).toBeGreaterThan(0);

    const searchInput = el(
      'input[aria-label="Search location"]',
    ) as HTMLInputElement;
    const resultsList = el(".search-results");

    for (const selector of [".search-result__main", ".search-remote-action"]) {
      searchInput.value = "Hatfield";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      expect(resultsList.hidden).toBe(false);

      const resultBtn = el(selector) as HTMLButtonElement;
      resultBtn.focus();
      expect(document.activeElement).toBe(resultBtn);

      resultBtn.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );

      expect(resultsList.hidden).toBe(true);
      expect(document.activeElement).toBe(searchInput);
      expect(el("#inspector-card").hidden).toBe(false);
      expect(routeLines()?.features.length).toBeGreaterThan(0);
    }

    // A follow-up Escape once the dropdown is closed dismisses the inspector.
    searchInput.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(el("#inspector-card").hidden).toBe(true);
    expect(routeLines()?.features).toEqual([]);
  });

  it("copies the synced URL via Share, shows timed feedback, and handles clipboard errors", async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const originalExecCommand = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );
    vi.useFakeTimers();
    try {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });

      const shareBtn = el(".share-button") as HTMLButtonElement;
      const statusEl = el(".header-actions .sr-only");
      expect(shareBtn.textContent).toBe("Share");
      expect(statusEl.getAttribute("aria-live")).toBe("polite");

      // Mutate state so the shared URL includes active parameters.
      const cutoff = el("#cutoff-slider") as HTMLInputElement;
      moveSlider(cutoff, 45);

      shareBtn.click();
      await vi.advanceTimersByTimeAsync(0);

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining("?a=kings_cross&cutoff=45"),
      );
      expect(shareBtn.textContent).toBe("Link copied");
      expect(shareBtn.classList.contains("is-copied")).toBe(true);
      expect(statusEl.textContent).toBe("Link copied to clipboard.");

      // A second click resets the 2000ms timer cleanly.
      vi.advanceTimersByTime(1500);
      shareBtn.click();
      await vi.advanceTimersByTimeAsync(0);
      vi.advanceTimersByTime(1000);
      expect(shareBtn.textContent).toBe("Link copied");
      vi.advanceTimersByTime(1000);
      expect(shareBtn.textContent).toBe("Share");
      expect(shareBtn.classList.contains("is-copied")).toBe(false);
      expect(statusEl.textContent).toBe("");

      // Falls back to execCommand when Clipboard API rejects.
      const execCommandMock = vi.fn().mockReturnValue(true);
      Object.defineProperty(document, "execCommand", {
        value: execCommandMock,
        configurable: true,
      });
      writeText.mockRejectedValueOnce(new Error("Permission denied"));
      shareBtn.focus();
      shareBtn.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(execCommandMock).toHaveBeenCalledWith("copy");
      expect(shareBtn.textContent).toBe("Link copied");
      expect(document.activeElement).toBe(shareBtn);
      vi.advanceTimersByTime(2000);
      expect(shareBtn.textContent).toBe("Share");

      // When both Clipboard API and execCommand fail, show clean error feedback.
      writeText.mockRejectedValueOnce(new Error("Permission denied"));
      execCommandMock.mockReturnValueOnce(false);
      shareBtn.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(shareBtn.textContent).toBe("Copy failed");
      expect(shareBtn.classList.contains("is-error")).toBe(true);
      expect(statusEl.textContent).toBe("Could not copy link to clipboard.");

      vi.advanceTimersByTime(2000);
      expect(shareBtn.textContent).toBe("Share");
      expect(shareBtn.classList.contains("is-error")).toBe(false);
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
      if (originalExecCommand) {
        Object.defineProperty(document, "execCommand", originalExecCommand);
      } else {
        delete (document as { execCommand?: unknown }).execCommand;
      }
      vi.useRealTimers();
    }
  });

  it("enables Reset when settings diverge from defaults and restores defaults while preserving engine metadata", async () => {
    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    rememberNothing();

    // Switch to WASM with a custom snapshot notice to verify Reset preserves them.
    chooseOffice("Liverpool Street");
    const hubReq = next("COMPUTE_ISOCHRONE");
    const hubResult = engine.computeIsochrone(hubReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...hubResult,
        engineSource: "wasm",
        snapshotNotice: "Snapshot 2026-12-28 loaded.",
        cells: hubResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    expect(resetBtn.disabled).toBe(false);

    // Change filters, bedroom band, overlay, couple mode, search query, map-pick, and selected hex.
    const cutoff = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoff, 45);

    const rent = el("#rent-slider") as HTMLInputElement;
    moveSlider(rent, 2200);

    document
      .querySelectorAll<HTMLButtonElement>(
        '[aria-label="Property size for monthly rent"] button',
      )[2]!
      .click();
    el('.map-key__colours button[data-overlay-mode="rent"]').click();
    chooseOffice("Canary Wharf", "B");
    await route("wasm");

    clickMap();
    const explainReq = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: engine.explainHex(
        explainReq.h3Index,
        explainReq.mode,
        explainReq.trip,
        explainReq.pinA,
        explainReq.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);

    pickOnMap();
    expect(el(".map-pick-banner").hidden).toBe(false);

    const searchInput = el(
      'input[aria-label="Search location"]',
    ) as HTMLInputElement;
    searchInput.value = "Hatfield";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(el(".search-results").hidden).toBe(false);

    // Click Reset and verify every setting, overlay, inspector, search, and URL resets.
    resetBtn.click();

    expect(window.location.search).toBe("");
    expect(resetBtn.disabled).toBe(true);
    expect(el("#inspector-card").hidden).toBe(true);
    expect(el(".map-pick-banner").hidden).toBe(true);
    expect(workplaceBox("B")).toBeNull();
    expect(searchInput.value).toBe("");
    expect(el(".search-results").hidden).toBe(true);
    expect(routeLines()).toEqual({ type: "FeatureCollection", features: [] });
    expect(routeStops()).toEqual({ type: "FeatureCollection", features: [] });
    expect(setPaintProperty).toHaveBeenCalledWith(
      "commute-hexes-fill",
      "fill-color",
      getHexFillColorExpression("commute"),
    );

    const resetCompute = next("COMPUTE_ISOCHRONE");
    expect(resetCompute.payload).toMatchObject({
      mode: "p90",
      trip: "morning",
      morningArriveMins: 540,
      eveningDepartMins: 1050,
      maxCutoffMins: 60,
      pinA: { hubId: "kings_cross" },
      pinB: null,
    });
    expect(document.querySelector(".control-panel__subtitle")).toBeNull();
    expect(el(".header-meta-row").hidden).toBe(false);
    expect(el(".map-notice")).toBeNull();
    expect(el(".pill--status").hidden).toBe(false);
    expect(el(".pill--status").textContent).toBe("Updating...");
    expect(el(".panel-footnote").textContent).toBe(
      "Snapshot 2026-12-28 loaded.",
    );

    const resetResult = engine.computeIsochrone(resetCompute.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...resetResult,
        engineSource: "wasm",
        cells: resetResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    expect(resetBtn.disabled).toBe(true);
    expect((el("#cutoff-slider") as HTMLInputElement).value).toBe("60");
    expect((el("#rent-slider") as HTMLInputElement).value).toBe("4000");
    expect(
      document
        .querySelectorAll<HTMLButtonElement>(
          '[aria-label="Property size for monthly rent"] button',
        )[0]!
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(el(".header-meta-row").hidden).toBe(true);
    expect(el(".status-pills").hidden).toBe(true);
    expect(el(".map-notice")).toBeNull();
    expect(el(".pill--status").hidden).toBe(true);
    expect(el("#control-panel").textContent).not.toContain("WASM Engine");
    expect(el("#control-panel").textContent).not.toMatch(/\bms\b/);
    expect(el(".panel-footnote").textContent).toBe(
      "Snapshot 2026-12-28 loaded.",
    );
  });

  it("re-disables Reset after clearing selectedHexId via inspector close, Escape, or unmapped URL hex", async () => {
    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    rememberNothing();

    // 1. Inspector close button from default state.
    clickMap();
    expect(resetBtn.disabled).toBe(false);
    const closeExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: closeExplain.requestId,
      explanation: engine.explainHex(
        closeExplain.h3Index,
        closeExplain.mode,
        closeExplain.trip,
        closeExplain.pinA,
        closeExplain.pinB,
      ),
    });
    el(".inspector-card__close").click();
    expect(resetBtn.disabled).toBe(true);

    // 2. Window Escape keydown from default state.
    clickMap();
    expect(resetBtn.disabled).toBe(false);
    const escapeExplain = nextExplainIfAsked();
    if (escapeExplain) {
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: escapeExplain.requestId,
        explanation: engine.explainHex(
          escapeExplain.h3Index,
          escapeExplain.mode,
          escapeExplain.trip,
          escapeExplain.pinA,
          escapeExplain.pinB,
        ),
      });
    }
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(resetBtn.disabled).toBe(true);

    // 3. Dropping an unmapped ?hex= after recomputeIsochrone from default state.
    await finishGoingBack();
    vi.resetModules();
    requests.length = 0;
    port = new TestWorker();
    const unmappedHex = latLngToCell(51.5007, -0.1246, 9);
    expect(unmappedHex).not.toBe(h3Index);
    window.history.replaceState(null, "", `/?hex=${unmappedHex}`);
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';

    await import("../src/main");
    const startupResetBtn = el(
      ".header-action-btn--reset",
    ) as HTMLButtonElement;
    expect(startupResetBtn.disabled).toBe(false);

    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();

    expect(window.location.search).toBe("?a=kings_cross");
    expect(startupResetBtn.disabled).toBe(true);
  });

  it("sets the walking speed before each search that needs it", async () => {
    const menu = el("#walk-speed-select") as HTMLSelectElement;
    const changed = () => el(".fold--group .fold__value").textContent;
    expect(menu.disabled).toBe(true);
    chooseOffice("Bank");
    await route("wasm");
    expect(menu.disabled).toBe(false);
    expect([...menu.options].map(({ text }) => text)).toEqual([
      "Slower (4.2 km/h)",
      "Normal (4.8 km/h)",
      "Faster (5.5 km/h)",
    ]);

    menu.value = "slower";
    menu.dispatchEvent(new Event("change", { bubbles: true }));
    expect(requests).toMatchObject([
      { type: "SET_WALK_SPEED", walkSpeed: "slower" },
      { type: "COMPUTE_ISOCHRONE" },
    ]);
    requests.shift();
    await route("wasm");
    expect(window.location.search).toContain("speed=slower");
    expect(changed()).toBe("1 changed");

    // Say it once, as the worker keeps it.
    chooseOffice("Liverpool Street");
    await route("wasm");
    el(".header-action-btn--reset").click();
    expect(requests[0]).toEqual({
      type: "SET_WALK_SPEED",
      walkSpeed: "normal",
    });
    requests.shift();
    await route("wasm");
    expect(menu.value).toBe("normal");
    expect(window.location.search).toBe("");
    expect(changed()).toBe("");
  });

  it("adds the walk to an office to each preset, and to no other workplace", async () => {
    const walks = () => [
      ...document.querySelectorAll<HTMLSelectElement>('[id^="office-walk-"]'),
    ];
    const walkLinks = () => [
      ...document.querySelectorAll<HTMLButtonElement>(".office-walk-add"),
    ];
    const choose = (index: number, mins: string) => {
      walks()[index]!.value = mins;
      walks()[index]!.dispatchEvent(new Event("change", { bubbles: true }));
    };
    expect(walks()).toHaveLength(0);
    expect(walkLinks()).toHaveLength(1);
    walkLinks()[0]!.click();
    expect(walks()).toHaveLength(1);
    expect(document.activeElement).toBe(walks()[0]);
    // Start each choice with its number, so typing one finds it.
    expect([...walks()[0]!.options].slice(0, 3).map(({ text }) => text)).toEqual([
      "Not added",
      "1 min",
      "2 min",
    ]);
    expect(walks()[0]!.labels![0]!.textContent).toBe("Walk from station to office");
    expect(walks()[0]!.title).toContain("Times stop at the station");

    choose(0, "6");
    expect(requests[0]).toMatchObject({
      payload: { pinA: { hubId: "kings_cross", officeWalkMins: 6 } },
    });
    await route();
    expect(window.location.search).toBe("?aw=6");
    expect(walks()[0]!.title).toBe("");
    const reset = el(".header-action-btn--reset") as HTMLButtonElement;
    expect(reset.disabled).toBe(false);

    // Choosing the same preset again keeps the walk.
    chooseOffice("King's Cross");
    expect(requests).toHaveLength(0);
    expect(window.location.search).toBe("?aw=6");

    chooseOffice("Canary Wharf", "B");
    await route();
    expect(walkLinks()).toHaveLength(1);
    walkLinks()[0]!.click();
    choose(1, "12");
    await route();
    expect(window.location.search).toBe("?aw=6&couple=1&bw=12");
    expect(walks().map((menu) => menu.getAttribute("aria-label"))).toEqual([
      "Walk from station to office (King's Cross)",
      "Walk from station to office (Canary Wharf)",
    ]);

    // Another preset starts without one, and leaves the other workplace alone.
    chooseOffice("Bank");
    await route();
    expect(window.location.search).toBe("?a=bank_monument&couple=1&bw=12");
    expect(walks().map(({ id, value }) => [id, value])).toEqual([
      ["office-walk-B", "12"],
    ]);
    expect(walkLinks()).toHaveLength(1);

    // A place on the map has its own walk, so it needs no menu or link.
    walkLinks()[0]!.click();
    choose(0, "6");
    await route();
    pickOnMap();
    clickMap();
    expect(next("COMPUTE_ISOCHRONE").payload.pinA).not.toHaveProperty(
      "officeWalkMins",
    );
    expect(walks().map(({ id }) => id)).toEqual(["office-walk-B"]);
    expect(walkLinks()).toHaveLength(0);
    expect(window.location.search).not.toContain("aw=");

    el(".header-action-btn--reset").click();
    await route();
    expect(window.location.search).toBe("");
    expect(walks()).toHaveLength(0);
    expect(walkLinks()).toHaveLength(1);

    // Returning a non-zero walk back to 0 collapses cleanly.
    walkLinks()[0]!.click();
    choose(0, "6");
    await route();
    expect(walks()).toHaveLength(1);
    choose(0, "0");
    await route();
    expect(walks()).toHaveLength(0);
    expect(walkLinks()).toHaveLength(1);

    // Opening at 0 then clicking Reset collapses the walk menu back behind the link.
    chooseOffice("Canary Wharf", "B");
    await route();
    walkLinks()[0]!.click();
    expect(walks().map(({ id, value }) => [id, value])).toEqual([
      ["office-walk-A", "0"],
    ]);
    el(".header-action-btn--reset").click();
    await route();
    expect(walks()).toHaveLength(0);
    expect(walkLinks()).toHaveLength(1);

    // Switching Workplace A from King's Cross to Bank and back keeps walk tucked away.
    walkLinks()[0]!.click();
    expect(walks()).toHaveLength(1);
    chooseOffice("Bank");
    await route();
    expect(walks()).toHaveLength(0);
    chooseOffice("King's Cross");
    await route();
    expect(walks()).toHaveLength(0);
    expect(walkLinks()).toHaveLength(1);
  });

  it("re-disables Reset when couple mode is toggled off after picking a non-default Workplace B", async () => {
    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    rememberNothing();

    // Enable couple mode and pick a non-default Workplace B (Bank / Monument).
    chooseOffice("Victoria", "B");
    await route();
    expect(resetBtn.disabled).toBe(false);

    chooseOffice("Bank", "B");
    await route();
    expect(window.location.search).toBe("?couple=1&b=bank_monument");
    expect(resetBtn.disabled).toBe(false);

    // Turning couple mode back off hides Workplace B and returns URL/visible controls to defaults.
    removeWorkplace("B");
    await route();
    expect(window.location.search).toBe("?a=kings_cross");
    expect(resetBtn.disabled).toBe(true);
  });

  it("handles Reset clicked on a non-default URL before INIT_READY without throwing or duplicating COMPUTE_ISOCHRONE", async () => {
    vi.resetModules();
    requests.length = 0;
    port = new TestWorker();
    window.history.replaceState(
      null,
      "",
      "/?mode=scheduled&cutoff=45&overlay=rent&couple=1",
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';

    await import("../src/main");
    const initReq = next("INIT");
    expect(requests).toHaveLength(0);

    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);

    // Click Reset before INIT_READY resolves; routingReady is false so no worker compute fires yet.
    expect(() => resetBtn.click()).not.toThrow();
    expect(requests).toHaveLength(0);
    expect(window.location.search).toBe("");
    expect(resetBtn.disabled).toBe(true);
    expect((el("#cutoff-slider") as HTMLInputElement).value).toBe("60");
    expect(workplaceBox("B")).toBeNull();

    // Once INIT_READY resolves, a single default COMPUTE_ISOCHRONE is issued.
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
    });
    expect(requests).toHaveLength(1);
    const computeReq = next("COMPUTE_ISOCHRONE");
    expect(computeReq.payload).toMatchObject({
      mode: "p90",
      trip: "morning",
      maxCutoffMins: 60,
      pinA: { hubId: "kings_cross" },
      pinB: null,
    });
    const result = engine.computeIsochrone(computeReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...result,
        engineSource: "demo",
        cells: result.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    expect(requests).toHaveLength(0);
    expect(resetBtn.disabled).toBe(true);
  });

  it("shows the coverage badge for partial WASM snapshots and preserves snapshotModes across Reset", async () => {
    const badge = el(".coverage-badge");
    expect(badge.hidden).toBe(true);

    // Reply with a partial WASM snapshot to surface the badge.
    chooseOffice("Liverpool Street");
    await route("wasm", [h3Index], ["Tube", "DLR"]);
    expect(badge.hidden).toBe(false);
    expect(el(".coverage-badge__label").textContent).toBe("Tube & DLR only");

    // Resetting clears suppression and preserves snapshotModes even if the follow-up result omits them.
    pickOnMap();
    expect(badge.hidden).toBe(true);

    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);
    resetBtn.click();
    expect(badge.hidden).toBe(false);

    await route("wasm");
    expect(badge.hidden).toBe(false);
    expect(el(".coverage-badge__label").textContent).toBe("Tube & DLR only");
  });

  it("suppresses the coverage badge during map-pick and hex inspection and restores it on exit unless dismissed", async () => {
    chooseOffice("Bank");
    await route("wasm", [h3Index], ["Tube", "DLR"]);

    const badge = el(".coverage-badge");
    const toggleBtn = el(".coverage-badge__toggle") as HTMLButtonElement;
    const popover = el(".coverage-badge__popover");
    expect(badge.hidden).toBe(false);

    // Open the popover, then enter Pick on map: badge and popover both hide.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);

    pickOnMap();
    expect(el(".map-pick-banner").hidden).toBe(false);
    expect(badge.hidden).toBe(true);
    expect(popover.hidden).toBe(true);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

    // Cancelling map-pick restores the badge automatically with popover closed.
    el(".map-pick-banner__cancel").click();
    expect(el(".map-pick-banner").hidden).toBe(true);
    expect(badge.hidden).toBe(false);
    expect(popover.hidden).toBe(true);

    // Opening the inspector suppresses the badge and closes any open popover.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    clickMap();
    expect(badge.hidden).toBe(true);
    expect(popover.hidden).toBe(true);

    const explainReq = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: engine.explainHex(
        explainReq.h3Index,
        explainReq.mode,
        explainReq.trip,
        explainReq.pinA,
        explainReq.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(badge.hidden).toBe(true);

    // Closing the inspector via close button restores the badge.
    el(".inspector-card__close").click();
    expect(el("#inspector-card").hidden).toBe(true);
    expect(badge.hidden).toBe(false);

    // Opening the inspector and closing via Escape also restores the badge.
    clickMap();
    const secondExplain = nextExplainIfAsked();
    if (secondExplain) {
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: secondExplain.requestId,
        explanation: engine.explainHex(
          secondExplain.h3Index,
          secondExplain.mode,
          secondExplain.trip,
          secondExplain.pinA,
          secondExplain.pinB,
        ),
      });
    }
    expect(badge.hidden).toBe(true);

    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(el("#inspector-card").hidden).toBe(true);
    expect(badge.hidden).toBe(false);

    // Explicitly dismissing the badge keeps it hidden across future suppression cycles.
    el(".coverage-badge__dismiss").click();
    expect(badge.hidden).toBe(true);
    pickOnMap();
    el(".map-pick-banner__cancel").click();
    expect(badge.hidden).toBe(true);
  });

  it("closes the coverage popover on Escape without propagating to window handlers or disturbing app state", async () => {
    chooseOffice("Bank");
    await route("wasm", [h3Index], ["Tube", "DLR"]);

    const cutoff = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoff, 45);
    const searchBeforeEscape = window.location.search;

    const badge = el(".coverage-badge");
    const toggleBtn = el(".coverage-badge__toggle") as HTMLButtonElement;
    const popover = el(".coverage-badge__popover");

    const windowEscape = vi.fn();
    window.addEventListener("keydown", windowEscape);
    try {
      toggleBtn.focus();
      toggleBtn.click();
      expect(popover.hidden).toBe(false);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

      toggleBtn.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );

      expect(popover.hidden).toBe(true);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
      expect(badge.hidden).toBe(false);
      expect(document.activeElement).toBe(toggleBtn);
      expect(windowEscape).not.toHaveBeenCalled();
      expect(cutoff.value).toBe("45");
      expect(window.location.search).toBe(searchBeforeEscape);

      // Once the popover is closed, Escape reaches window map-pick cancellation normally.
      pickOnMap();
      expect(el(".map-pick-banner").hidden).toBe(false);
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(el(".map-pick-banner").hidden).toBe(true);
      expect(badge.hidden).toBe(false);
      expect(windowEscape).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", windowEscape);
    }
  });

  it("expands #shortlist-panel, explains a row beside the open list, and updates inspector-open state", async () => {
    const shortlistPanel = el("#shortlist-panel");
    const toggle = el(".shortlist-toggle");
    const drawer = el("#shortlist-drawer");

    expect(shortlistPanel.hidden).toBe(false);
    expect(drawer.hidden).toBe(true);
    expect(toggle.textContent).toContain("Top areas (1)");

    toggle.click();
    expect(drawer.hidden).toBe(false);
    expect(el(".shortlist-drawer__title").textContent).toBe("Top areas");
    expect(drawer.getAttribute("aria-label")).toBe("Top areas");
    expect(
      el(".shortlist-drawer__close").getAttribute("aria-label"),
    ).toBe("Close top areas");
    const row = el(".shortlist-row");
    expect(row.textContent).toContain("Hatfield");

    easeTo.mockClear();
    row.click();
    // The map only moves if a number is hidden, and the list stays.
    expect(easeTo).not.toHaveBeenCalled();
    expect(drawer.hidden).toBe(false);

    const explainReq = next("EXPLAIN_HEX");
    expect(explainReq.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: engine.explainHex(
        explainReq.h3Index,
        explainReq.mode,
        explainReq.trip,
        explainReq.pinA,
        explainReq.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(
      shortlistPanel.classList.contains("shortlist-panel--inspector-open"),
    ).toBe(true);

    el(".inspector-card__close").click();
    expect(el("#inspector-card").hidden).toBe(true);
    expect(
      shortlistPanel.classList.contains("shortlist-panel--inspector-open"),
    ).toBe(false);
  });

  it("converts uncapped rent (4000) to null for the shortlist while filtering when rent is capped", async () => {
    // Load two distinct stations: one affordable (GBP 1,650) and one above the GBP 4,000 slider ceiling (GBP 4,200).
    chooseOffice("Bank");
    const { payload } = next("COMPUTE_ISOCHRONE");
    const computed = engine.computeIsochrone(payload);
    const hatfieldCell = computed.cells.find((c) => c.h3Index === h3Index)!;
    const stratfordCell = computed.cells.find(
      (c) => c.h3Index === secondH3Index,
    )!;
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...computed,
        engineSource: "demo",
        cells: [
          { ...hatfieldCell, p90Mins: 35, medianRent1BedGbp: 1650 },
          { ...stratfordCell, p90Mins: 22, medianRent1BedGbp: 4200 },
        ],
      },
    });

    const toggle = el(".shortlist-toggle");
    const rentSlider = el("#rent-slider") as HTMLInputElement;
    expect(rentSlider.value).toBe("4000");

    // Uncapped rent (4000) converts to null, so even >GBP 4,000 priced cells stay included.
    expect(toggle.textContent).toContain("Top areas (2)");
    toggle.click();
    expect(
      [...document.querySelectorAll(".shortlist-row__station")].map(
        (node) => node.textContent,
      ),
    ).toEqual(["Hatfield", "Stratford"]);
    expect(el(".shortlist-drawer__subtitle").textContent).not.toContain("rent");

    // Capping rent at GBP 2,000 filters out Stratford (GBP 4,200) and leaves Hatfield (GBP 1,650).
    moveSlider(rentSlider, 2000);
    expect(toggle.textContent).toContain("Top areas (1)");
    expect(
      [...document.querySelectorAll(".shortlist-row__station")].map(
        (node) => node.textContent,
      ),
    ).toEqual(["Hatfield"]);
    expect(el(".shortlist-drawer__subtitle").textContent).toContain(
      "rent up to \u00a32,000",
    );

    // Tightening cap below GBP 1,650 leaves 0 matching areas.
    moveSlider(rentSlider, 1200);
    expect(toggle.textContent).toContain("Top areas (0)");
    expect(el(".shortlist-empty").hidden).toBe(false);

    // Returning slider to 4000 restores uncapped null behaviour.
    moveSlider(rentSlider, 4000);
    expect(toggle.textContent).toContain("Top areas (2)");
  });

  it("collapses, hides, and resets the shortlist on Pick on map, mobile sheet expand, and Reset", async () => {
    const shortlistPanel = el("#shortlist-panel");
    const toggle = el(".shortlist-toggle");
    const drawer = el("#shortlist-drawer");

    // Pin Hatfield so the comparison tray can be opened alongside mutual-exclusion checks.
    clickMap();
    const pinExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: pinExplain.requestId,
      explanation: engine.explainHex(
        pinExplain.h3Index,
        pinExplain.mode,
        pinExplain.trip,
        pinExplain.pinA,
        pinExplain.pinB,
      ),
    });
    el(".inspector-card__compare").click();
    el(".inspector-card__close").click();

    // 1. Pick on map collapses and hides the shortlist while the banner is shown.
    toggle.click();
    expect(drawer.hidden).toBe(false);
    pickOnMap();
    expect(drawer.hidden).toBe(true);
    expect(shortlistPanel.hidden).toBe(true);
    expect(el(".map-pick-banner").hidden).toBe(false);

    // Cancelling map pick restores visibility (staying collapsed).
    el(".map-pick-banner__cancel").click();
    expect(shortlistPanel.hidden).toBe(false);
    expect(drawer.hidden).toBe(true);

    // 2. Expanding the mobile control sheet collapses an open shortlist and open comparison tray, and vice versa.
    el(".comparison-toggle").click();
    expect(el("#comparison-tray").hidden).toBe(false);
    const mobileToggle = el(".control-panel__mobile-toggle");
    mobileToggle.click();
    expect(el("#comparison-tray").hidden).toBe(true);
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(true);

    toggle.click();
    expect(drawer.hidden).toBe(false);
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(false);
    mobileToggle.click();
    expect(drawer.hidden).toBe(true);
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(true);

    toggle.click();
    expect(drawer.hidden).toBe(false);
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(false);

    // 3. Reset collapses the shortlist and restores default Best match sorting.
    const [bestBtn, cheapestBtn, fastestBtn] = [
      ...document.querySelectorAll<HTMLButtonElement>(".shortlist-sort__btn"),
    ];
    fastestBtn!.click();
    expect(bestBtn!.getAttribute("aria-pressed")).toBe("false");
    expect(fastestBtn!.getAttribute("aria-pressed")).toBe("true");
    expect(cheapestBtn!.getAttribute("aria-pressed")).toBe("false");

    const cutoff = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoff, 45);

    el(".header-action-btn--reset").click();
    expect(drawer.hidden).toBe(true);
    expect(shortlistPanel.hidden).toBe(false);
    expect(bestBtn!.getAttribute("aria-pressed")).toBe("true");
    expect(cheapestBtn!.getAttribute("aria-pressed")).toBe("false");
    expect(fastestBtn!.getAttribute("aria-pressed")).toBe("false");
    await route();
  });

  it("moves focus to the inspector close button when a shortlist row opens the inspector on narrow viewports", async () => {
    let narrowViewport = true;
    window.matchMedia = (query) =>
      matchWidth(query, narrowViewport ? 1100 : 1920);
    const originalGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation(
      (element: Element, pseudoElt?: string | null) => {
        if (element === el("#shortlist-panel")) {
          const hiddenByMedia =
            narrowViewport &&
            element.classList.contains("shortlist-panel--inspector-open");
          return {
            display: hiddenByMedia ? "none" : "flex",
          } as CSSStyleDeclaration;
        }
        return originalGetComputedStyle(element, pseudoElt);
      },
    );

    const toggle = el(".shortlist-toggle");

    // 1. Narrow viewport: selecting a shortlist row moves focus to inspector close once rendered.
    toggle.click();
    const row = el(".shortlist-row");
    row.focus();
    row.click();
    expect(document.activeElement).toBe(toggle);

    const narrowExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: narrowExplain.requestId,
      explanation: engine.explainHex(
        narrowExplain.h3Index,
        narrowExplain.mode,
        narrowExplain.trip,
        narrowExplain.pinA,
        narrowExplain.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));

    // 2. Narrow viewport: do not steal focus if user moved focus elsewhere while loading.
    el(".inspector-card__close").click();
    // Switch day-kind so the shortlist row asks the worker again instead of replaying from cache.
    document.querySelectorAll<HTMLElement>(".horizon-pill")[1]!.click();
    await route();
    toggle.click();
    el(".shortlist-row").click();
    const searchInput = el('input[aria-label="Search location"]');
    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);

    const movedFocusExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: movedFocusExplain.requestId,
      explanation: engine.explainHex(
        movedFocusExplain.h3Index,
        movedFocusExplain.mode,
        movedFocusExplain.trip,
        movedFocusExplain.pinA,
        movedFocusExplain.pinB,
      ),
    });
    expect(document.activeElement).toBe(searchInput);

    // 3. Wide viewport: the list stays open and keeps the focus.
    narrowViewport = false;
    el(".inspector-card__close").click();
    toggle.click();
    const wideRow = el(".shortlist-row");
    wideRow.focus();
    wideRow.click();
    expect(document.activeElement).toBe(wideRow);

    const wideExplain = nextExplainIfAsked();
    if (wideExplain) {
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: wideExplain.requestId,
        explanation: engine.explainHex(
          wideExplain.h3Index,
          wideExplain.mode,
          wideExplain.trip,
          wideExplain.pinA,
          wideExplain.pinB,
        ),
      });
    }
    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(wideRow);

    // 4. Narrow viewport cached selection: pin Hatfield, close inspector, re-select from Top areas.
    narrowViewport = true;
    el(".shortlist-drawer__close").click();
    el(".inspector-card__compare").click();
    el(".inspector-card__close").click();
    toggle.click();
    const cachedRow = el(".shortlist-row");
    cachedRow.focus();
    cachedRow.click();
    expect(requests).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));
  });

  it("keeps coverage popover and shortlist drawer mutually exclusive while keeping both pills visible", async () => {
    chooseOffice("Bank");
    await route("wasm", [h3Index], ["Tube", "DLR"]);

    // Pin Hatfield and close inspector so the comparison tray can be opened alongside both pills.
    clickMap();
    const pinExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: pinExplain.requestId,
      explanation: engine.explainHex(
        pinExplain.h3Index,
        pinExplain.mode,
        pinExplain.trip,
        pinExplain.pinA,
        pinExplain.pinB,
      ),
    });
    el(".inspector-card__compare").click();
    el(".inspector-card__close").click();

    const badge = el(".coverage-badge");
    const covToggle = el(".coverage-badge__toggle") as HTMLButtonElement;
    const covPopover = el(".coverage-badge__popover");
    const shortlistToggle = el(".shortlist-toggle") as HTMLButtonElement;
    const shortlistDrawer = el("#shortlist-drawer");
    const comparisonToggle = el(".comparison-toggle") as HTMLButtonElement;
    const comparisonTray = el("#comparison-tray");

    // Both pills are visible together by default.
    expect(badge.hidden).toBe(false);
    expect(el("#shortlist-panel").hidden).toBe(false);
    expect(covPopover.hidden).toBe(true);
    expect(shortlistDrawer.hidden).toBe(true);

    // Expanding the shortlist closes an open comparison tray while keeping the coverage pill visible.
    comparisonToggle.click();
    expect(comparisonTray.hidden).toBe(false);
    shortlistToggle.click();
    expect(shortlistDrawer.hidden).toBe(false);
    expect(comparisonTray.hidden).toBe(true);
    expect(badge.hidden).toBe(false);
    expect(covPopover.hidden).toBe(true);

    // Opening the coverage popover collapses the shortlist drawer cleanly.
    covToggle.click();
    expect(covPopover.hidden).toBe(false);
    expect(shortlistDrawer.hidden).toBe(true);

    // Re-expanding the shortlist closes the coverage popover cleanly.
    shortlistToggle.click();
    expect(shortlistDrawer.hidden).toBe(false);
    expect(covPopover.hidden).toBe(true);

    // Expanding the mobile control sheet closes an open coverage popover too.
    covToggle.click();
    expect(covPopover.hidden).toBe(false);
    el(".control-panel__mobile-toggle").click();
    expect(covPopover.hidden).toBe(true);

    // Escape closes an expanded shortlist without hiding the coverage badge.
    shortlistToggle.click();
    expect(shortlistDrawer.hidden).toBe(false);
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(shortlistDrawer.hidden).toBe(true);
    expect(badge.hidden).toBe(false);
  });

  it("collapses an expanded mobile control sheet when opening the coverage popover", async () => {
    chooseOffice("Bank");
    await route("wasm", [h3Index], ["Tube", "DLR"]);

    // Pin Hatfield and close inspector so the comparison tray can be opened.
    clickMap();
    const pinExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: pinExplain.requestId,
      explanation: engine.explainHex(
        pinExplain.h3Index,
        pinExplain.mode,
        pinExplain.trip,
        pinExplain.pinA,
        pinExplain.pinB,
      ),
    });
    el(".inspector-card__compare").click();
    el(".inspector-card__close").click();

    const mobileToggle = el(
      ".control-panel__mobile-toggle",
    ) as HTMLButtonElement;
    const controlPanel = el("#control-panel");
    const covToggle = el(".coverage-badge__toggle") as HTMLButtonElement;
    const covPopover = el(".coverage-badge__popover");
    const comparisonToggle = el(".comparison-toggle") as HTMLButtonElement;
    const comparisonTray = el("#comparison-tray");

    // Opening the coverage popover closes an open comparison tray.
    comparisonToggle.click();
    expect(comparisonTray.hidden).toBe(false);
    covToggle.click();
    expect(covPopover.hidden).toBe(false);
    expect(comparisonTray.hidden).toBe(true);
    covToggle.click();
    expect(covPopover.hidden).toBe(true);

    mobileToggle.click();
    expect(controlPanel.classList.contains("control-panel--expanded")).toBe(
      true,
    );
    expect(mobileToggle.getAttribute("aria-expanded")).toBe("true");
    expect(covPopover.hidden).toBe(true);

    covToggle.click();
    expect(covPopover.hidden).toBe(false);
    expect(controlPanel.classList.contains("control-panel--expanded")).toBe(
      false,
    );
    expect(mobileToggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("collapses an open shortlist drawer when selecting a hex directly on a narrow window's map", async () => {
    window.matchMedia = (query) => matchWidth(query, 1100);
    const toggle = el(".shortlist-toggle");
    const drawer = el("#shortlist-drawer");

    toggle.click();
    expect(drawer.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    clickMap();
    expect(drawer.hidden).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    const explainReq = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: engine.explainHex(
        explainReq.h3Index,
        explainReq.mode,
        explainReq.trip,
        explainReq.pinA,
        explainReq.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(drawer.hidden).toBe(true);

    // On mobile viewports, clicking a hex on the map also closes an open comparison tray.
    el(".inspector-card__compare").click();
    el(".inspector-card__close").click();
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 768px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    el(".comparison-toggle").click();
    expect(el("#comparison-tray").hidden).toBe(false);
    clickMap();
    expect(el("#comparison-tray").hidden).toBe(true);
    expect(el("#inspector-card").hidden).toBe(false);
  });

  it("collapses an open shortlist drawer when inspecting a place via search", async () => {
    const toggle = el(".shortlist-toggle");
    const drawer = el("#shortlist-drawer");

    toggle.click();
    expect(drawer.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const searchInput = el('[aria-label="Search location"]') as HTMLInputElement;
    searchInput.value = "Hatfield";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    const mainBtn = el(".search-result__main");
    expect(mainBtn.textContent).toContain("Hatfield");
    mainBtn.click();

    expect(drawer.hidden).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    const explainReq = next("EXPLAIN_HEX");
    expect(explainReq.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: engine.explainHex(
        explainReq.h3Index,
        explainReq.mode,
        explainReq.trip,
        explainReq.pinA,
        explainReq.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(drawer.hidden).toBe(true);
  });

  it("keeps an expanded shortlist drawer open across filter recomputes when a hex is selected", async () => {
    const toggle = el(".shortlist-toggle");
    const drawer = el("#shortlist-drawer");

    // Select a hex so the inspector is open.
    clickMap();
    const initialExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: initialExplain.requestId,
      explanation: engine.explainHex(
        initialExplain.h3Index,
        initialExplain.mode,
        initialExplain.trip,
        initialExplain.pinA,
        initialExplain.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);

    // Expand the shortlist drawer alongside the inspector (wide desktop > 1220px).
    toggle.click();
    expect(drawer.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    // Switch reliability mode from P90 to P50, triggering recomputeIsochrone()
    // and re-selecting the active hex.
    const p50Pill = [
      ...document.querySelectorAll<HTMLButtonElement>(".horizon-pill"),
    ][1]!;
    p50Pill.click();

    expect(drawer.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    await route();
    expect(drawer.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const refreshedExplain = next("EXPLAIN_HEX");
    expect(refreshedExplain.h3Index).toBe(h3Index);
    expect(refreshedExplain.mode).toBe("p50");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refreshedExplain.requestId,
      explanation: engine.explainHex(
        refreshedExplain.h3Index,
        refreshedExplain.mode,
        refreshedExplain.trip,
        refreshedExplain.pinA,
        refreshedExplain.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(drawer.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("throws when #shortlist-panel mount node is missing", async () => {
    vi.resetModules();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="comparison-panel"></aside>';
    await expect(import("../src/main")).rejects.toThrow(
      "Required application mount nodes are missing.",
    );
  });

  it("throws when #comparison-panel mount node is missing", async () => {
    vi.resetModules();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside>';
    await expect(import("../src/main")).rejects.toThrow(
      "Required application mount nodes are missing.",
    );
  });
});

describe("CommuteMapController route overlay queuing", () => {
  beforeEach(() => {
    listeners.clear();
    addLayer.mockClear();
    sourceSetData.clear();
    drawn.length = 0;
    setFilter.mockClear();
    setPaintProperty.mockClear();
    document.body.innerHTML = '<div id="map"></div>';
  });

  it("replays a queued route overlay to both route sources when style.load fires", () => {
    const controller = new CommuteMapController(el("#map"), undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });
    const explanation = engine.explainHex(
      h3Index,
      "p50",
      "morning",
      hubToPinInput(getOfficeHub("kings_cross")),
      null,
    );

    // Queue before style.load; neither route source should be updated yet.
    controller.setRouteOverlay(explanation);
    expect(routeLineCalls()).toHaveLength(0);
    expect(routeStopCalls()).toHaveLength(0);

    // Once style.load runs, both route sources receive the queued overlay.
    listeners.get("style.load")!({});
    const expected = buildRouteOverlayGeoJson(explanation);
    expect(expected.lines.features.length).toBeGreaterThan(0);
    expect(expected.stops.features.length).toBeGreaterThan(0);
    expect(routeLineCalls()).toHaveLength(1);
    expect(routeStopCalls()).toHaveLength(1);
    expect(routeLines()).toEqual(expected.lines);
    expect(routeStops()).toEqual(expected.stops);

    controller.dispose();
  });
});

function createControlPanelHandlers(
  overrides: Partial<ControlPanelHandlers> = {},
): ControlPanelHandlers {
  return {
    onModeChange: vi.fn(),
    onTripChange: vi.fn(),
    onMorningArriveChange: vi.fn(),
    onEveningDepartChange: vi.fn(),
    onCutoffChange: vi.fn(),
    onAccessModeChange: vi.fn(),
    onMaxAccessMinsChange: vi.fn(),
    onToggleIncludeBuses: vi.fn(),
    onToggleTransitLines: vi.fn(),
    onMaxRentChange: vi.fn(),
    onRentBedroomsChange: vi.fn(),
    onChooseWorkplace: vi.fn(),
    onRemoveWorkplace: vi.fn(),
    onToggleDropPin: vi.fn(),
    onToggleMobileSheet: vi.fn(),
    onShare: vi.fn(async () => "copied" as const),
    onReset: vi.fn(),
    ...overrides,
  };
}

describe("ControlPanel.dispose()", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  it("ignores pending share resolution and cancels the revert timer after dispose", async () => {
    vi.useFakeTimers();

    // Case 1: Dispose while onShare is still pending.
    let resolvePendingShare: ((result: "copied") => void) | undefined;
    const pendingContainer = document.createElement("aside");
    document.body.appendChild(pendingContainer);
    const pendingPanel = createControlPanel(
      pendingContainer,
      createControlPanelHandlers({
        onShare: () =>
          new Promise<"copied">((resolve) => {
            resolvePendingShare = resolve;
          }),
      }),
    );
    expect(pendingContainer.isConnected).toBe(true);

    const pendingBtn = pendingContainer.querySelector<HTMLButtonElement>(
      ".share-button",
    )!;
    const pendingStatus = pendingContainer.querySelector<HTMLSpanElement>(
      ".header-actions .sr-only",
    )!;
    pendingBtn.click();
    pendingPanel.dispose();
    resolvePendingShare?.("copied");
    await vi.advanceTimersByTimeAsync(0);

    expect(pendingBtn.textContent).toBe("Share");
    expect(pendingBtn.classList.contains("is-copied")).toBe(false);
    expect(pendingBtn.classList.contains("is-error")).toBe(false);
    expect(pendingStatus.textContent).toBe("");
    pendingContainer.remove();

    // Case 2: Dispose while the 2000ms revert timer is active.
    const timerContainer = document.createElement("aside");
    document.body.appendChild(timerContainer);
    const timerPanel = createControlPanel(
      timerContainer,
      createControlPanelHandlers({
        onShare: async () => "copied",
      }),
    );
    expect(timerContainer.isConnected).toBe(true);

    const timerBtn = timerContainer.querySelector<HTMLButtonElement>(
      ".share-button",
    )!;
    const timerStatus = timerContainer.querySelector<HTMLSpanElement>(
      ".header-actions .sr-only",
    )!;
    timerBtn.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(timerBtn.textContent).toBe("Link copied");
    expect(timerBtn.classList.contains("is-copied")).toBe(true);
    expect(timerStatus.textContent).toBe("Link copied to clipboard.");

    timerPanel.dispose();
    vi.advanceTimersByTime(2500);

    expect(timerBtn.textContent).toBe("Link copied");
    expect(timerBtn.classList.contains("is-copied")).toBe(true);
    expect(timerBtn.classList.contains("is-error")).toBe(false);
    expect(timerStatus.textContent).toBe("Link copied to clipboard.");
  });
});

describe("hasNonDefaultState", () => {
  it("returns false for createInitialAppState()", () => {
    expect(hasNonDefaultState(createInitialAppState())).toBe(false);
  });

  const nonDefaultCases: ReadonlyArray<
    readonly [string, Partial<AppState>]
  > = [
    ["mode", { mode: "scheduled" }],
    ["trip", { trip: "evening" }],
    ["morningArriveMins", { morningArriveMins: 510 }],
    ["eveningDepartMins", { eveningDepartMins: 1080 }],
    ["maxCutoffMins", { maxCutoffMins: 45 }],
    ["accessMode", { accessMode: "cycle" }],
    ["maxAccessMins", { maxAccessMins: 15 }],
    ["maxRentGbp", { maxRentGbp: 2200 }],
    ["rentBedrooms", { rentBedrooms: "2bed" }],
    ["overlayMode", { overlayMode: "rent" }],
    ["coupleMode", { coupleMode: true }],
    ["pinA (different hub)", { pinA: hubToPinInput(getOfficeHub("bank_monument")) }],
    ["pinA (custom pin)", { pinA: { lng: -0.12, lat: 51.53, label: "Custom A" } }],
    ["selectedHexId", { selectedHexId: h3Index }],
  ];

  it.each(nonDefaultCases)(
    "returns true when %s differs from initial defaults",
    (_label, patch) => {
      const mutated: AppState = { ...createInitialAppState(), ...patch };
      expect(hasNonDefaultState(mutated)).toBe(true);
    },
  );

  it("ignores a non-default remembered pinB when coupleMode is false", () => {
    expect(
      hasNonDefaultState({
        ...createInitialAppState(),
        coupleMode: false,
        pinB: hubToPinInput(getOfficeHub("victoria")),
      }),
    ).toBe(false);
    expect(
      hasNonDefaultState({
        ...createInitialAppState(),
        coupleMode: false,
        pinB: { lng: -0.02, lat: 51.5, label: "Custom B" },
      }),
    ).toBe(false);
    expect(
      hasNonDefaultState({
        ...createInitialAppState(),
        hasCycles: false,
      }),
    ).toBe(false);
  });
});

describe("station access mode and max access time app wiring", () => {
  beforeEach(() => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    clickedH3Index = h3Index;
    addLayer.mockClear();
    sourceSetData.clear();
    drawn.length = 0;
    setFilter.mockClear();
    setPaintProperty.mockClear();
    setLayoutProperty.mockClear();
    easeTo.mockClear();
    port = new TestWorker();
    vi.spyOn(window, "addEventListener");
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Offline in unit test");
      }),
    );
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );
  });

  afterEach(() => {
    window.dispatchEvent(new Event("pagehide"));
    const target: EventTarget = window;
    for (const [type, listener] of vi.mocked(target.addEventListener).mock
      .calls) {
      if (type === "keydown" || type === "pagehide") {
        target.removeEventListener(type, listener);
      }
    }
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("wires access mode toggle, max access slider, URL sync, EXPLAIN_HEX forwarding, dynamic search feedback, and Reset", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            status: 200,
            result: {
              postcode: "SE15 4QN",
              latitude: 51.466,
              longitude: -0.068,
              admin_district: "Southwark",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
    });
    await route("wasm");
    listeners.get("style.load")?.({});

    // Default Walk mode tooltip labels station access in walk minutes.
    const walkFeatureProps = features()[0]!;
    expect(walkFeatureProps.accessMode).toBe("walk");
    hover({ x: 200, y: 300 }, walkFeatureProps);
    expect(el(".map-tooltip").textContent).toContain(
      `: ${walkFeatureProps.walkMins} min walk\n`,
    );

    // Search feedback in WASM walk mode quotes the walk limit for an unmapped cell.
    const searchInput = el('[aria-label="Search location"]') as HTMLInputElement;
    searchInput.value = "SE15 4QN";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);
    el(".search-result__main").click();
    expect(el(".search-feedback").textContent).toBe(
      "No mapped station within a 30-minute walk of SE15 4QN.",
    );

    // Tick Cycle, then clear Walk.
    el('.access-ways [value="cycle"]').click();
    expect(next("COMPUTE_ISOCHRONE").payload.accessMode).toBe("walk,cycle");
    requests.length = 0;
    el('.access-ways [value="walk"]').click();
    const cycleIso = next("COMPUTE_ISOCHRONE");
    expect(cycleIso.payload.accessMode).toBe("cycle");
    expect(cycleIso.payload.maxAccessMins).toBe(30);
    expect(window.location.search).toBe("?access=cycle");
    const cycleResult = engine.computeIsochrone(cycleIso.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...cycleResult,
        engineSource: "wasm",
        cells: cycleResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    const cycleFeatureProps = features()[0]!;
    expect(cycleFeatureProps.accessMode).toBe("cycle");
    hover({ x: 200, y: 300 }, cycleFeatureProps);
    expect(el(".map-tooltip").textContent).toContain(
      `: ${cycleFeatureProps.walkMins} min cycle\n`,
    );

    // Scrub max access slider to 15 min.
    const slider = el("#max-access-slider") as HTMLInputElement;
    moveSlider(slider, 15);
    const walk15Iso = next("COMPUTE_ISOCHRONE");
    expect(walk15Iso.payload.accessMode).toBe("cycle");
    expect(walk15Iso.payload.maxAccessMins).toBe(15);
    expect(window.location.search).toBe("?access=cycle&walk=15");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(walk15Iso.payload),
        engineSource: "wasm",
        cells: engine
          .computeIsochrone(walk15Iso.payload)
          .cells.filter((cell) => cell.h3Index === h3Index),
      },
    });

    // Inspecting a hex forwards accessMode and maxAccessMins to EXPLAIN_HEX.
    clickMap();
    const explainReq = next("EXPLAIN_HEX");
    expect(explainReq.accessMode).toBe("cycle");
    expect(explainReq.maxAccessMins).toBe(15);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: engine.explainHex(
        explainReq.h3Index,
        explainReq.mode,
        explainReq.trip,
        explainReq.pinA,
        explainReq.pinB,
        undefined,
        explainReq.accessMode,
        explainReq.maxAccessMins,
      ),
    });
    expect(el("#inspector-card").textContent).toContain("min cycle to station");

    // Search feedback reflects cycle mode and 15 min cutoff.
    searchInput.value = "SE15 4QN";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);
    el(".search-result__main").click();
    expect(el(".search-feedback").textContent).toBe(
      "No mapped station within a 15-minute cycle of SE15 4QN.",
    );

    // Tick Walk again and verify combined search feedback phrasing.
    el('.access-ways [value="walk"]').click();
    const bothIso = next("COMPUTE_ISOCHRONE");
    expect(bothIso.payload.accessMode).toBe("walk,cycle");
    expect(window.location.search).toBe(
      `?access=walk,cycle&walk=15&hex=${h3Index}`,
    );
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(bothIso.payload),
        engineSource: "wasm",
        cells: engine
          .computeIsochrone(bothIso.payload)
          .cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    const reExplain = next("EXPLAIN_HEX");
    expect(reExplain.accessMode).toBe("walk,cycle");

    searchInput.value = "SE15 4QN";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);
    el(".search-result__main").click();
    expect(el(".search-feedback").textContent).toBe(
      "No mapped station within a 15-minute walk or cycle of SE15 4QN.",
    );

    // Clicking Reset restores walk mode and 30 min max access.
    el(".header-action-btn--reset").click();
    const resetIso = next("COMPUTE_ISOCHRONE");
    expect(resetIso.payload.accessMode).toBe("walk");
    expect(resetIso.payload.maxAccessMins).toBe(30);
    expect(window.location.search).toBe("");
  });

  /** Start on real data and open an area, which loads its times last. */
  async function openForTimes(engineSource: "demo" | "wasm" = "wasm") {
    byTimeRequests.length = 0;
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource });
    await route(engineSource, [h3Index, secondH3Index]);
    listeners.get("style.load")?.({});
    clickMap();
  }
  async function answerDetails() {
    const asked = next("EXPLAIN_HEX");
    const { h3Index: id, mode, trip, pinA, pinB } = asked;
    await reply({
      ...{ type: "EXPLAIN_RESULT", requestId: asked.requestId },
      explanation: engine.explainHex(id, mode, trip, pinA, pinB),
    });
  }
  const byTimeSection = () =>
    document.querySelector<HTMLElement>('[data-section="by-time"]');
  const sendTimes = (mins: number, requestId = byTimeRequests.at(-1)!.requestId) =>
    reply({
      ...{ type: "COMMUTE_BY_TIME_RESULT", requestId },
      ...{ times: Array<number>(11).fill(mins), edgeMins: 360 },
    });

  it("charts other times once an area's details show, and once for each area", async () => {
    await openForTimes();
    const waitForLoading = () =>
      vi.waitFor(() =>
        expect(byTimeSection()?.textContent).toContain("Loading"),
      );
    await waitForLoading();
    expect(byTimeRequests).toHaveLength(0);
    await answerDetails();
    expect(byTimeRequests).toMatchObject([
      { h3Index, request: { trip: "morning" } },
    ]);
    expect(byTimeSection()?.textContent).toContain("Loading");
    await sendTimes(41);
    expect(byTimeSection()?.textContent).toContain("Other arrival times");
    expect(byTimeSection()?.textContent).toContain(
      "About the same whenever you travel: 41 min",
    );
    expect(byTimeSection()?.querySelector('[aria-current="true"]')?.textContent)
      .toContain("09:00: 41 min");

    // Keep the chart for another kind of day, as it is always Scheduled.
    el(".horizon-pill").click();
    expect(byTimeSection()?.textContent).toContain("41 min");
    await route("wasm", [h3Index, secondH3Index]);
    await answerDetails();
    expect(byTimeRequests).toHaveLength(1);
    expect(byTimeSection()?.textContent).toContain("41 min");

    // Never show one area's times for another.
    clickedH3Index = secondH3Index;
    clickMap();
    await waitForLoading();
    await answerDetails();
    expect(byTimeSection()?.textContent).toContain("Loading");
    expect(byTimeRequests.map((asked) => asked.h3Index)).toEqual([
      h3Index,
      secondH3Index,
    ]);
    clickedH3Index = h3Index;
  });

  it("asks for the times again at a new walking speed, and when buses arrive", async () => {
    await openForTimes();
    await answerDetails();
    await sendTimes(41);
    const menu = el("#walk-speed-select") as HTMLSelectElement;
    menu.value = "slower";
    menu.dispatchEvent(new Event("change", { bubbles: true }));
    expect(requests.shift()).toMatchObject({ type: "SET_WALK_SPEED" });
    await route("wasm", [h3Index, secondH3Index]);
    await answerDetails();
    expect(byTimeRequests).toHaveLength(2);
    expect(byTimeSection()?.textContent).toContain("Loading");
    await sendTimes(43);
    expect(byTimeSection()?.textContent).toContain("43 min");

    await reply({ type: "BUSES_READY", available: true });
    await route("wasm", [h3Index, secondH3Index]);
    await answerDetails();
    expect(byTimeRequests).toHaveLength(3);
    expect(byTimeSection()?.textContent).toContain("Loading");
    await sendTimes(37);
    expect(byTimeSection()?.textContent).toContain("37 min");
  });

  it("asks for the times again after a new map interrupts them", async () => {
    await openForTimes();
    await answerDetails();
    expect(byTimeRequests).toHaveLength(1);
    // The worker drops the first request when the trip changes.
    chooseTrip("evening");
    chooseTrip("morning");
    requests.splice(0, requests.length - 1);
    await route("wasm", [h3Index, secondH3Index]);
    await answerDetails();
    expect(byTimeRequests).toHaveLength(2);
    await sendTimes(33);
    expect(byTimeSection()?.textContent).toContain("33 min");
  });

  it("leaves the chart out after a failure and for the demo network", async () => {
    await openForTimes();
    await answerDetails();
    const { requestId } = byTimeRequests[0]!;
    await reply({ type: "ERROR", requestId, message: "Broken." });
    await vi.waitFor(() => expect(byTimeSection()).toBeNull());
    expect(el("#inspector-card").textContent).not.toContain("Broken.");

    window.dispatchEvent(new Event("pagehide"));
    vi.resetModules();
    requests.length = 0;
    await openForTimes("demo");
    await answerDetails();
    expect(byTimeSection()).toBeNull();
    expect(byTimeRequests).toHaveLength(0);
  });

  describe("ways to go if a line stops", () => {
    beforeEach(() => {
      backupRequests.length = 0;
    });
    const line = () =>
      document.querySelector('#inspector-card [data-section="backups"] .fold__line')
        ?.textContent;
    const asked = () =>
      backupRequests.map((one) => (one.type === "BACKUPS" ? one.h3Index : "drop"));
    /** Explain the next area, with rides to ask about. */
    async function answerRides() {
      const { requestId, h3Index: id, mode, trip, pinA, pinB } = next("EXPLAIN_HEX");
      const explanation = {
        ...engine.explainHex(id, mode, trip, pinA, pinB),
        ridesRequest: { numStops: 1, rides: [] },
      };
      await reply({ type: "EXPLAIN_RESULT", requestId, explanation });
      await new Promise((resolve) => setTimeout(resolve));
    }
    async function sendBackups(mins: number, at = backupRequests.length - 1) {
      const { requestId } = backupRequests[at] as { requestId: number };
      const legs = [{ mode: "tube", routeName: "Victoria line to Brixton" }];
      const main = { mins: 27, legs, leaveArriveMins: [500, 527] };
      const backup = { ...main, service: "Victoria line", mins, lossMins: mins - 27 };
      await reply({
        ...{ type: "BACKUPS_RESULT", requestId, edgeMins: 360 },
        workplaces: [{ main, backups: [backup] }],
      } as unknown as WorkerResponse);
      await new Promise((resolve) => setTimeout(resolve));
    }

    it("asks once an area's details show, and stops when it closes", async () => {
      await openForTimes();
      await vi.waitFor(() => expect(line()).toBe("Loading\u2026"));
      expect(asked()).toEqual([]);
      await answerRides();
      expect(asked()).toEqual([h3Index]);
      expect(line()).toBe("Loading\u2026");
      await sendBackups(38);
      expect(line()).toBe("Without the Victoria line: 38 min, 11 longer");

      // Opening it again asks nothing new, not even its details.
      el(".inspector-card__close").click();
      clickMap();
      expect(requests.some((req) => req.type === "EXPLAIN_HEX")).toBe(false);
      expect(asked()).toEqual([h3Index]);
      expect(line()).toContain("38 min");

      clickedH3Index = secondH3Index;
      clickMap();
      await answerRides();
      expect(asked()).toEqual([h3Index, secondH3Index]);
      expect(line()).toBe("Loading\u2026");
      el(".inspector-card__close").click();
      expect(asked()).toEqual([h3Index, secondH3Index, "drop"]);
      clickedH3Index = h3Index;
    });

    it("drops the question when the settings change, and ignores a late answer", async () => {
      await openForTimes();
      await answerRides();
      chooseTrip("evening");
      expect(asked()).toEqual([h3Index, "drop"]);
      await route("wasm", [h3Index, secondH3Index]);
      await answerRides();
      expect(asked()).toEqual([h3Index, "drop", h3Index]);
      expect(backupRequests.at(-1)).toMatchObject({ request: { trip: "evening" } });
      await sendBackups(99, 0);
      expect(line()).toBe("Loading\u2026");
      await sendBackups(38);
      expect(line()).toContain("38 min");

      // Another kind of day can show another route.
      el(".horizon-pill").click();
      await route("wasm", [h3Index, secondH3Index]);
      await answerRides();
      expect(asked()).toHaveLength(4);
      expect(line()).toBe("Loading\u2026");
    });

    it("asks again at a new walking speed, and when buses arrive", async () => {
      await openForTimes();
      await answerRides();
      await sendBackups(38);
      const menu = el("#walk-speed-select") as HTMLSelectElement;
      menu.value = "slower";
      menu.dispatchEvent(new Event("change", { bubbles: true }));
      expect(requests.shift()).toMatchObject({ type: "SET_WALK_SPEED" });
      await route("wasm", [h3Index, secondH3Index]);
      await answerRides();
      expect(line()).toBe("Loading\u2026");
      expect(asked()).toEqual([h3Index, h3Index]);
      await sendBackups(41);
      expect(line()).toContain("41 min");

      await reply({ type: "BUSES_READY", available: true });
      await route("wasm", [h3Index, secondH3Index]);
      await answerRides();
      expect(line()).toBe("Loading\u2026");
      expect(asked()).toEqual([h3Index, h3Index, h3Index]);
    });

    it("asks again after a new map interrupts it", async () => {
      await openForTimes();
      await answerRides();
      // This keeps the area open while the map is worked out again.
      for (const mode of ["p50", "p90"]) {
        el(`.horizon-stat[data-mode="${mode}"]`).click();
      }
      expect(asked()).toEqual([h3Index, "drop"]);
      requests.splice(0, requests.length - 1);
      await route("wasm", [h3Index, secondH3Index]);
      await answerRides();
      expect(asked()).toEqual([h3Index, "drop", h3Index]);
      await sendBackups(38);
      expect(line()).toContain("38 min");
    });

    it("says so after a failure, and asks nothing without a ride or for the demo", async () => {
      await openForTimes();
      await answerRides();
      const { requestId } = backupRequests[0] as { requestId: number };
      await reply({ type: "ERROR", requestId, message: "Broken." });
      await vi.waitFor(() => expect(line()).toBe("Couldn't look for other ways"));
      expect(asked()).toHaveLength(1);

      clickedH3Index = secondH3Index;
      clickMap();
      await answerDetails();
      expect(asked()).toHaveLength(1);
      clickedH3Index = h3Index;

      window.dispatchEvent(new Event("pagehide"));
      vi.resetModules();
      requests.length = 0;
      await openForTimes("demo");
      await answerDetails();
      expect(line()).toBeUndefined();
      expect(asked()).toHaveLength(1);
    });

    it("asks for the open area first, then each compared one in turn", async () => {
      const hexes = [h3Index, secondH3Index];
      window.history.replaceState(null, "", `/?hex=${secondH3Index}&cmp=${hexes.join(",")}`);
      await import("../src/main");
      const { requestId } = next("INIT");
      await reply({ type: "INIT_READY", requestId, engineSource: "wasm" });
      await route("wasm", hexes);
      await answerRides();
      await answerRides();
      expect(asked()).toEqual([secondH3Index]);
      const cells = () =>
        [...document.querySelectorAll('[data-metric="backups"] td')].map(
          (cell) => cell.textContent,
        );
      // The empty second line keeps the row from growing.
      expect(cells()).toEqual(["\u2026\u00a0", "\u2026\u00a0"]);
      await sendBackups(30);
      expect(asked()).toEqual([secondH3Index, h3Index]);
      await sendBackups(38);
      expect(asked()).toHaveLength(2);
      expect(cells()).toEqual([
        "+11 min38 min without the Victoria line",
        "+3 min30 min without the Victoria line",
      ]);
    });
  });

  it("walks up to 45 minutes from a link and drops to 30 once only cycling", async () => {
    window.history.replaceState(null, "", "/?walk=60");

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
    });
    const slider = el("#max-access-slider") as HTMLInputElement;
    expect(next("COMPUTE_ISOCHRONE").payload.maxAccessMins).toBe(45);
    expect(window.location.search).toBe("?walk=45");
    expect(slider.value).toBe("45");

    el('.access-ways [value="cycle"]').click();
    expect(next("COMPUTE_ISOCHRONE").payload.maxAccessMins).toBe(45);
    requests.length = 0;
    el('.access-ways [value="walk"]').click();
    expect(next("COMPUTE_ISOCHRONE").payload).toMatchObject({
      accessMode: "cycle",
      maxAccessMins: 30,
    });
    expect(window.location.search).toBe("?access=cycle");
    expect([slider.max, slider.value]).toEqual(["30", "30"]);
  });

  describe("driving to the station", () => {
    const ready = async (search: string, hasDrives = true, more = {}) => {
      window.history.replaceState(null, "", `/${search}`);
      await import("../src/main");
      await reply({
        ...{ type: "INIT_READY", requestId: next("INIT").requestId },
        ...{ engineSource: "wasm", hasCycles: true, hasDrives, ...more },
      });
    };
    const box = (way: string) => el(`.access-ways [value="${way}"]`) as HTMLInputElement;
    const parking = () =>
      [...document.querySelectorAll<HTMLElement>(".current-home__row")].find(
        (row) => row.textContent.startsWith("Station parking"),
      )!;
    const note = () => el(".access-ways p").textContent;
    const failed =
      "Drive times didn't load. To try again, tick Drive in More options, under Getting to the station.";
    /**
     * Return the alert if it is in view. Phones also show it while the filters
     * are closed, but only as a direct part of the panel's header.
     */
    const alert = () => {
      const line = el(".control-panel__header > .routing-error");
      return line.closest("details:not([open]), [hidden]")
        ? ""
        : line.textContent;
    };
    /** Fail the map's request, as when the drive times don't load. */
    const fail = () => {
      const { payload } = next("COMPUTE_ISOCHRONE");
      expect(payload).toMatchObject({ accessMode: "walk,drive", maxAccessMins: 30 });
      return reply({
        ...{ type: "ERROR", requestId: payload.requestId },
        message: "HTTP 503",
      });
    };

    it.each([1920, 390])("opens a shared link, and walks if the drive times fail (%i px)", async (width) => {
      const isPhone = width <= 768;
      vi.stubGlobal("innerWidth", width);
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: isPhone && query === "(max-width: 768px)",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      await ready("?access=drive&parking=7.5");
      expect(window.location.search).toBe("?access=walk,drive&parking=7.5");
      expect(note()).toBe("Loading drive times\u2026");
      await fail();
      expect(requests[0]).toMatchObject({
        payload: { accessMode: "walk", maxAccessMins: 30 },
      });
      await route("wasm");
      expect(alert()).toBe(failed);
      expect(note()).toBe("Drive times didn't load. To try again, tick Drive.");
      expect(parking().hidden).toBe(true);
      expect([box("walk").checked, box("drive").checked]).toEqual([true, false]);
      expect(window.location.search).toBe("?a=kings_cross");

      // Trying again works, and still has the price from the link.
      requests.length = 0;
      box("drive").click();
      expect(alert()).toBe("");
      expect(note()).toBe("Loading drive times\u2026");
      await route("wasm");
      expect(note()).toContain("drives only if that saves at least 10 min");
      expect(window.location.search).toBe("?access=walk,drive&parking=7.5");
      expect(parking().hidden).toBe(false);
      expect(parking().querySelector("input")!.value).toBe("7.50");
    });

    it.each(["reset", "cycle", "saved search"])("clears the failure on %s", async (next) => {
      await ready("?access=drive");
      await fail();
      await route("wasm");
      expect(alert()).toBe(failed);
      if (next === "saved search") {
        const input = el(".saved-searches-form__input") as HTMLInputElement;
        input.value = "On foot";
        el(".saved-searches-form").dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
        expect(alert()).toBe(failed);
        el(".saved-searches-item__apply").click();
      } else if (next === "cycle") box("cycle").click();
      else el(".header-action-btn--reset").click();
      expect(alert()).toBe("");
    });

    it("keeps the other ways and the limit if the drives fail", async () => {
      await ready("?access=cycle&walk=15");
      await route("wasm");
      requests.length = 0;
      box("drive").click();
      const { payload } = next("COMPUTE_ISOCHRONE");
      expect(payload).toMatchObject({ accessMode: "cycle,drive", maxAccessMins: 15 });
      const { requestId } = payload;
      await reply({ type: "ERROR", requestId, message: "Timed out" });
      expect(window.location.search).toBe("?access=cycle&walk=15");
      expect(next("COMPUTE_ISOCHRONE").payload).toMatchObject({
        ...{ accessMode: "cycle", maxAccessMins: 15 },
      });
    });

    it("keeps the last box ticked, and uses the usual limit for each mix", async () => {
      await ready("");
      await route("wasm");
      const limit = el("#max-access-slider") as HTMLInputElement;
      for (const [way, search, max, mins] of [
        ["walk", "?a=kings_cross", "45", "30"],
        ["drive", "?access=walk,drive", "45", "30"],
        ["walk", "?access=drive-only", "20", "20"],
        ["drive", "?access=drive-only", "20", "20"],
        ["cycle", "?access=cycle,drive", "30", "30"],
        ["walk", "?access=walk,cycle,drive", "45", "30"],
      ] as const) {
        requests.length = 0;
        const before = window.location.search;
        box(way).click();
        expect([window.location.search, limit.max, limit.value]).toEqual([
          ...[search, max, mins],
        ]);
        // Clearing the last one does nothing, and says why.
        const isKept = search === before;
        expect(box(way).checked).toBe(isKept || search.includes(way));
        expect(note() === "Keep at least one way ticked.").toBe(isKept);
        expect(requests).toHaveLength(isKept ? 0 : 1);
      }
    });

    it("draws only the drive from a link, and keeps it when more loads", async () => {
      await ready("?access=drive", true, { extrasLoading: true });
      const sent = requests.filter(({ type }) => type === "COMPUTE_ISOCHRONE");
      expect(sent).toMatchObject([{ payload: { accessMode: "walk,drive" } }]);
      await reply({
        type: "EXTRAS_READY",
        extras: { hasCycles: false, hasCrime: false },
        crimeRates: new Map(),
      });
      expect(window.location.search).toBe("?access=walk,drive");
      expect(box("drive").checked).toBe(true);
      await route("wasm");

      // The real drives go with the engine if it fails.
      await reply({ type: "EXTRAS_READY", crimeRates: new Map() });
      requests.splice(0, requests.length - 1);
      await reply({
        ...{ type: "INIT_READY", requestId: next("INIT").requestId },
        ...{ engineSource: "demo", hasCycles: true, hasDrives: false },
      });
      expect(next("COMPUTE_ISOCHRONE").payload).toMatchObject({
        ...{ accessMode: "walk", maxAccessMins: 30 },
      });
      expect(window.location.search).toBe("?a=kings_cross");
    });

    it("walks from a shared link when the data has no driving", async () => {
      await ready("?access=drive", false, { extrasLoading: true });
      expect(next("COMPUTE_ISOCHRONE").payload).toMatchObject({
        ...{ accessMode: "walk", maxAccessMins: 30 },
      });
      expect(box("drive").disabled).toBe(true);
      expect(note()).toContain("This map has no driving times.");
    });
  });

  it("coerces accessMode to walk and disables Cycle when INIT_READY reports hasCycles: false", async () => {
    window.history.replaceState(null, "", "/?access=cycle&walk=20");

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: false,
    });

    const isoReq = next("COMPUTE_ISOCHRONE");
    expect(isoReq.payload.accessMode).toBe("walk");
    expect(isoReq.payload.maxAccessMins).toBe(20);
    expect(window.location.search).toBe("?walk=20");

    const box = el('.access-ways [value="cycle"]') as HTMLInputElement;
    expect([box.disabled, box.checked]).toEqual([true, false]);
    expect(el(".access-ways p").textContent).toContain("no cycling or driving times");
  });

  it("shows access-limit search feedback instead of opening the inspector when a cell is present with null durations under maxAccessMins < 30", async () => {
    vi.useFakeTimers();
    const searchLat = 51.466;
    const searchLng = -0.068;
    const searchedHex = latLngToCell(searchLat, searchLng, 9);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            status: 200,
            result: {
              postcode: "SE15 4QN",
              latitude: searchLat,
              longitude: searchLng,
              admin_district: "Southwark",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
    });
    const initialIso = next("COMPUTE_ISOCHRONE");
    const nullCell = {
      h3Index: searchedHex,
      scheduledMins: null,
      p50Mins: null,
      p90Mins: null,
      medianRentGbp: 2000,
      medianRent1BedGbp: 1600,
      medianRent2BedGbp: 2100,
      medianRent3BedGbp: 2700,
      medianPriceKGbp: 500,
    };
    const baseIsoResult = engine.computeIsochrone(initialIso.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...baseIsoResult,
        engineSource: "wasm",
        cells: [nullCell],
      },
    });
    listeners.get("style.load")?.({});

    // Lower maxAccessMins to 15 while the cell remains in state.cells with null durations.
    const slider = el("#max-access-slider") as HTMLInputElement;
    moveSlider(slider, 15);
    const walk15Iso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(walk15Iso.payload),
        engineSource: "wasm",
        cells: [nullCell],
      },
    });

    const searchInput = el('[aria-label="Search location"]') as HTMLInputElement;
    const search = async () => {
      searchInput.value = "SE15 4QN";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(220);
      el(".search-result__main").click();
    };
    await search();
    expect(el(".search-feedback").textContent).toBe(
      "No reachable station within a 15-minute walk of SE15 4QN.",
    );
    expect(requests).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(true);

    // With a limit on changes, a nearby station may only lack a direct route.
    const changesMenu = el("#max-changes-select") as HTMLSelectElement;
    changesMenu.value = "0";
    changesMenu.dispatchEvent(new Event("change", { bubbles: true }));
    const directIso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(directIso.payload),
        engineSource: "wasm",
        cells: [nullCell],
      },
    });
    // With no area left, the page also tries one more change.
    const expectTrial = async () => {
      // A new map cancels the last one, which takes a moment to be noticed.
      await vi.advanceTimersByTimeAsync(0);
      const { payload } = next("COMPUTE_ISOCHRONE");
      expect(payload).toMatchObject({ isTrial: true, maxChanges: 1 });
      return payload;
    };
    await expectTrial();
    await search();
    expect(el(".search-feedback").textContent).toBe(
      "No station within a 15-minute walk of SE15 4QN has a direct route.",
    );
    expect(requests).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(true);

    // With two workplaces, it may have one to either of them.
    const toggleCouple = async () => {
      if (workplaceBox("B")) removeWorkplace("B");
      else chooseOffice("Canary Wharf", "B");
      const iso = next("COMPUTE_ISOCHRONE");
      await reply({
        type: "ISOCHRONE_RESULT",
        payload: {
          ...engine.computeIsochrone(iso.payload),
          engineSource: "wasm",
          cells: [nullCell],
        },
      });
      await expectTrial();
    };
    await toggleCouple();
    await search();
    expect(el(".search-feedback").textContent).toBe(
      "No station within a 15-minute walk of SE15 4QN has a direct route to both workplaces.",
    );
    await toggleCouple();

    // At maxAccessMins = 30, a present cell with null duration still opens the inspector.
    moveSlider(slider, 30);
    const walk30Iso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(walk30Iso.payload),
        engineSource: "wasm",
        cells: [nullCell],
      },
    });
    const lastTrial = await expectTrial();
    await search();

    const explainReq = next("EXPLAIN_HEX");
    expect(explainReq.h3Index).toBe(searchedHex);

    // On a new map, the open area's details don't wait for the trial.
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: { ...engine.computeIsochrone(lastTrial), cells: [nullCell] },
    });
    requests.length = 0;
    moveSlider(slider, 25);
    const walk25Iso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(walk25Iso.payload),
        engineSource: "wasm",
        cells: [nullCell],
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.map(({ type }) => type).slice(0, 2)).toEqual([
      "EXPLAIN_HEX",
      "COMPUTE_ISOCHRONE",
    ]);
  });

  it("opens the inspector with maxAccessMins < 30 when any time is reachable, and rejects only when every time is null", async () => {
    vi.useFakeTimers();
    const reachableLat = 51.466;
    const reachableLng = -0.068;
    const reachableHex = latLngToCell(reachableLat, reachableLng, 9);
    const allNullLat = 51.475;
    const allNullLng = -0.055;
    const allNullHex = latLngToCell(allNullLat, allNullLng, 9);
    expect(allNullHex).not.toBe(reachableHex);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        const result = url.includes("SE14%205AA")
          ? {
              postcode: "SE14 5AA",
              latitude: allNullLat,
              longitude: allNullLng,
              admin_district: "Lewisham",
            }
          : {
              postcode: "SE15 4QN",
              latitude: reachableLat,
              longitude: reachableLng,
              admin_district: "Southwark",
            };
        return new Response(JSON.stringify({ status: 200, result }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
    });
    const initialIso = next("COMPUTE_ISOCHRONE");
    const timetableOnlyCell = {
      h3Index: reachableHex,
      scheduledMins: 30,
      p50Mins: null,
      p90Mins: null,
      medianRentGbp: 2000,
      medianRent1BedGbp: 1600,
      medianRent2BedGbp: 2100,
      medianRent3BedGbp: 2700,
      medianPriceKGbp: 500,
    };
    const allNullCell = {
      ...timetableOnlyCell,
      h3Index: allNullHex,
      scheduledMins: null,
    };
    const cells = [timetableOnlyCell, allNullCell];
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(initialIso.payload),
        engineSource: "wasm",
        cells,
      },
    });
    listeners.get("style.load")?.({});

    // Lower maxAccessMins to 15.
    const slider = el("#max-access-slider") as HTMLInputElement;
    moveSlider(slider, 15);
    const shortIso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(shortIso.payload),
        engineSource: "wasm",
        cells,
      },
    });

    // A cell reachable only when nothing is late (scheduledMins: 30) opens.
    const searchInput = el('[aria-label="Search location"]') as HTMLInputElement;
    searchInput.value = "SE15 4QN";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);
    el(".search-result__main").click();

    const explainReq = next("EXPLAIN_HEX");
    expect(explainReq.h3Index).toBe(reachableHex);
    expect(explainReq.maxAccessMins).toBe(15);
    expect(el(".search-feedback").hidden).toBe(true);

    // Cell with every time null under maxAccessMins: 15 shows "No reachable station within ...".
    await vi.advanceTimersByTimeAsync(1000);
    searchInput.value = "SE14 5AA";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);
    el(".search-result__main").click();

    expect(el(".search-feedback").textContent).toBe(
      "No reachable station within a 15-minute walk of SE14 5AA.",
    );
    expect(requests).toHaveLength(0);
  });

  it("shows demo mapped-areas copy for unmapped cells in demo mode while keeping access-limit feedback for excluded cells", async () => {
    vi.useFakeTimers();
    const unmappedLat = 51.466;
    const unmappedLng = -0.068;
    const excludedLat = 51.475;
    const excludedLng = -0.055;
    const excludedHex = latLngToCell(excludedLat, excludedLng, 9);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        const result = url.includes("SE14%205AA")
          ? {
              postcode: "SE14 5AA",
              latitude: excludedLat,
              longitude: excludedLng,
              admin_district: "Lewisham",
            }
          : {
              postcode: "SE15 4QN",
              latitude: unmappedLat,
              longitude: unmappedLng,
              admin_district: "Southwark",
            };
        return new Response(JSON.stringify({ status: 200, result }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      hasCycles: true,
    });
    const initialIso = next("COMPUTE_ISOCHRONE");
    const excludedCell = {
      h3Index: excludedHex,
      scheduledMins: null,
      p50Mins: null,
      p90Mins: null,
      medianRentGbp: 2000,
      medianRent1BedGbp: 1600,
      medianRent2BedGbp: 2100,
      medianRent3BedGbp: 2700,
      medianPriceKGbp: 500,
    };
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(initialIso.payload),
        engineSource: "demo",
        cells: [excludedCell],
      },
    });
    listeners.get("style.load")?.({});

    // Switch to Cycle mode and lower maxAccessMins to 15.
    el('.access-ways [value="cycle"]').click();
    const cycleIso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(cycleIso.payload),
        engineSource: "demo",
        cells: [excludedCell],
      },
    });

    const slider = el("#max-access-slider") as HTMLInputElement;
    moveSlider(slider, 15);
    const cycle15Iso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(cycle15Iso.payload),
        engineSource: "demo",
        cells: [excludedCell],
      },
    });

    // Unmapped hex in demo mode avoids quoting the slider's cycle limit.
    const searchInput = el('[aria-label="Search location"]') as HTMLInputElement;
    searchInput.value = "SE15 4QN";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);
    el(".search-result__main").click();
    expect(el(".search-feedback").textContent).toBe(
      "SE15 4QN is outside the example's areas.",
    );

    // Present hex excluded by maxAccessMins < 30 still reports the access limit.
    await vi.advanceTimersByTimeAsync(1000);
    searchInput.value = "SE14 5AA";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);
    el(".search-result__main").click();
    expect(el(".search-feedback").textContent).toBe(
      "No reachable station within a 15-minute walk or cycle of SE14 5AA.",
    );
    expect(requests).toHaveLength(0);
  });

  describe("while the cycling, crime and neighbourhood files load", () => {
    /** Open the page, and return a way to answer its search if it is held. */
    const start = async (query: string, hold = false, change = {}, only = [h3Index]) => {
      vi.resetModules();
      requests.length = 0;
      listeners.clear();
      sourceSetData.clear();
      port = new TestWorker();
      document.body.innerHTML =
        '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
      vi.stubGlobal(
        "Worker",
        class {
          constructor() {
            return port;
          }
        },
      );
      window.history.replaceState(null, "", `/${query}`);
      await import("../src/main");
      const { requestId } = next("INIT");
      await reply({
        type: "INIT_READY",
        requestId,
        engineSource: "wasm",
        extrasLoading: true,
      });
      const { payload } = next("COMPUTE_ISOCHRONE");
      const answer = () => {
        const result = engine.computeIsochrone(payload);
        return reply({
          type: "ISOCHRONE_RESULT",
          payload: {
            ...result,
            engineSource: "wasm",
            cells: result.cells
              .filter((cell) => only.includes(cell.h3Index))
              .map(({ crimeRatePer1k: _, ...cell }) => ({ ...cell, ...change })),
          },
        });
      };
      if (!hold) await answer();
      listeners.get("style.load")?.({});
      return answer;
    };
    const figures = engine.getAreaFigures();
    const arrive = (crime: number | null, late: SnapshotExtras = {}) =>
      reply({
        type: "EXTRAS_READY",
        extras: {
          ...late,
          hasCycles: true,
          hasCrime: crime !== null,
          areaFigures: figures,
        },
        crimeRates: new Map(crime === null ? [] : [[h3Index, crime]]),
      });
    const updating = () =>
      el(".control-panel").textContent!.includes("Updating...");
    const exportButtons = () =>
      [
        ...document.querySelectorAll<HTMLButtonElement>(
          "[data-shortlist-export]",
        ),
      ].map((button) => button.disabled);
    afterEach(() => window.history.replaceState(null, "", "/"));

    it("draws a map that needs none of them, then adds crime without a new search", async () => {
      await start("");
      expect(features()).toHaveLength(1);
      expect(updating()).toBe(false);
      expect(exportButtons()).toEqual([true, true]);

      await arrive(42);
      expect(features()[0]!.crimeRatePer1k).toBe(42);
      expect(exportButtons()).toEqual([false, false]);
      expect(requests).toEqual([]);
    });

    /** Draw two areas in one place, and compare them with one open. */
    const openTwo = async () => {
      const ids = [secondH3Index, engine.getStationHex("canary_wharf")!];
      await start(`?cmp=${ids.join()}`, false, {}, ids);
      const texts = (selector: string) =>
        [...document.querySelectorAll(selector)].map((found) => found.textContent);
      const label = () => {
        hover({ x: 200, y: 300 }, { h3Index: ids[1]!, bestStationName: "Canary Wharf", walkMins: 4, accessMode: "walk" });
        return el(".map-tooltip").textContent!.split("\n").slice(0, 2);
      };
      return { texts, label };
    };

    it("gives an area one name everywhere, once the places are known", async () => {
      const { texts, label } = await openTwo();
      expect(label()[0]).toBe("\u2026");
      expect(texts(".comparison-col__select span")).toEqual(["\u2026", "\u2026"]);
      const places = new Uint16Array(figures.h3Indexes.length).fill(1);
      await arrive(42, { areaPlaces: { names: ["Elsewhere", "Stratford"], places } });
      expect(label()).toEqual(["Stratford", "Canary Wharf: 4 min walk"]);
      // The station or stop tells apart two areas in one place.
      const both = ["Stratford", "Stratfordnear Canary Wharf"];
      expect(texts(".comparison-col__select")).toEqual(both);
      const removes = document.querySelectorAll(".comparison-col__remove");
      expect([...removes].map((button) => button.getAttribute("aria-label"))).toEqual([
        "Remove Stratford from Compare",
        "Remove Stratford near Canary Wharf from Compare",
      ]);
      el(".shortlist-toggle").click();
      expect(texts(".shortlist-row__station").sort()).toEqual([
        "Stratford",
        "Stratford near Canary Wharf",
      ]);
    });

    it("names areas after their stations without the list of places", async () => {
      const { texts, label } = await openTwo();
      await arrive(42);
      expect(label()).toEqual(["Canary Wharf", "Station: 4 min walk"]);
      expect(texts(".comparison-col__select")).toEqual(["Stratford", "Canary Wharf"]);
    });

    it.each([
      "?overlay=crime",
      "?overlay=parks",
      "?maxCrime=80",
      "?maxPark=30",
      "?maxPrimary=30",
      "?maxNo2=22",
      "?maxTotal=3500",
      "?overlay=total",
    ])("waits before it draws %s", async (query) => {
      await start(query);
      expect(features()).toEqual([]);
      expect(updating()).toBe(true);
      expect(el(".legend-keys").textContent).toContain("Updating\u2026");
      await arrive(42);
      expect(features()).toHaveLength(1);
      // The total, as a limit or as the colours, still waits for prices.
      expect(el(".legend-keys").textContent!.includes("Updating")).toBe(
        /total/i.test(query),
      );
    });

    it("clears the map for an overlay chosen early, and drops it if its file failed", async () => {
      await start("");
      el('[data-overlay-mode="crime"]').click();
      expect(features()).toEqual([]);
      expect(updating()).toBe(true);
      await arrive(null);
      expect(features()).toHaveLength(1);
      expect(updating()).toBe(false);
      expect(window.location.search).toBe("?a=kings_cross");
    });

    it("draws one aspect at a time, each when it is chosen", async () => {
      await start("");
      await arrive(42);
      expect(features()[0]!.aspect).toBeUndefined();
      const menu = el(".map-key__more select") as HTMLSelectElement;
      const row = figures.h3Indexes.indexOf(h3Index);
      for (const [key, values] of [
        ["air", figures.no2Ugm3X10],
        ["parks", figures.parkWalkMins],
        ["schools", figures.schoolWalkMins.good_any],
      ] as const) {
        menu.value = key;
        menu.dispatchEvent(new Event("change", { bubbles: true }));
        expect(features()[0]!.aspect).toBe(values![row]);
        expect(window.location.search).toBe(`?overlay=${key}`);
      }
      expect(requests).toEqual([]);
    });

    it.each([
      ["outstanding_secondary", "outstanding_secondary"],
      ["expected_primary", "good_any"],
    ])("draws schools for %s as %s, the kind its figures have", async (wanted, kind) => {
      const { good_any, outstanding_secondary } = figures.schoolWalkMins;
      await start(`?overlay=schools&school=${wanted}`);
      await reply({
        type: "EXTRAS_READY",
        extras: {
          areaFigures: {
            ...figures,
            schoolWalkMins: { good_any, outstanding_secondary },
          },
        },
        crimeRates: new Map(),
      });
      expect(features()[0]!.schoolKey).toBe(kind);
    });

    it("names areas without a figure only while the map shows one", async () => {
      const row = figures.h3Indexes.indexOf(h3Index);
      expect(figures.noiseDb![row]).toBe(255);
      await start("?overlay=quiet");
      const keys = () => el(".legend-keys").textContent;
      expect(keys()).not.toContain("not known");
      await arrive(42);
      expect(keys()).toContain("Noise not known");
      const menu = el(".map-key__more select") as HTMLSelectElement;
      menu.value = "parks";
      menu.dispatchEvent(new Event("change", { bubbles: true }));
      expect(keys()).not.toContain("not known");
    });

    it("names areas without a figure only if they have a route", async () => {
      await start("?overlay=quiet&rent=800");
      await arrive(42);
      expect(features()[0]!).toMatchObject({ aspect: -1, fits: false });
      expect(el(".legend-keys").textContent).toContain("Noise not known");
      await start("?overlay=quiet", false, {
        scheduledMins: null,
        p50Mins: null,
        p90Mins: null,
      });
      await arrive(42);
      expect(features()[0]!.aspect).toBe(-1);
      expect(el(".legend-keys").textContent).not.toContain("not known");
    });

    it("draws walking times once if the cycling file failed", async () => {
      const answer = await start("?access=cycle", true);
      await reply({
        type: "EXTRAS_READY",
        extras: { hasCycles: false, hasCrime: true, areaFigures: figures },
        crimeRates: new Map(),
      });
      // The worker answers the search it held with walking times.
      expect(requests).toEqual([]);
      await answer();
      expect(features()).toHaveLength(1);
      expect(updating()).toBe(false);
      expect(window.location.search).toBe("?a=kings_cross");
    });

    it("offers the example if the engine failed partway through a visit", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json([
            {
              id: "victoria",
              name: "Victoria",
              modeName: "tube",
              lineStatuses: [
                {
                  statusSeverity: 6,
                  statusSeverityDescription: "Severe Delays",
                },
              ],
            },
          ]),
        ),
      );
      await start("");
      await vi.waitFor(() => expect(el(".tfl-status").hidden).toBe(false));
      await reply({ type: "EXTRAS_READY", crimeRates: new Map() });
      expect(el(".tfl-status").hidden).toBe(true);
      await reply({
        type: "INIT_READY",
        requestId: next("INIT").requestId,
        engineSource: "demo",
        failure: "data",
        hasCycles: true,
        hasCrime: true,
        areaFigures: figures,
        notice: "Running the demo.",
      });
      // Take the real figures off the map, and wait for someone to ask.
      expect(features()).toEqual([]);
      chooseTrip("evening");
      expect(requests).toEqual([]);
      el(".load-failed .home-link").click();
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      const { payload } = next("COMPUTE_ISOCHRONE");
      await reply({
        type: "ISOCHRONE_RESULT",
        payload: engine.computeIsochrone(payload),
      });
      expect(features().length).toBeGreaterThan(1);
      expect(exportButtons()).toEqual([]);
      expect(document.body.textContent).toContain("Running the demo.");
    });

    it("keeps an area that was opened early, with the focus inside it", async () => {
      await start("");
      clickMap();
      const request = next("EXPLAIN_HEX");
      await vi.waitFor(() =>
        expect(el("#inspector-card").textContent).toContain("Loading"),
      );
      expect(el("#inspector-card").textContent).not.toMatch(/not available/i);
      el(".inspector-card__close").focus();

      await arrive(42);
      expect(el("#inspector-card").hidden).toBe(false);
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: request.requestId,
        explanation: engine.explainHex(
          request.h3Index,
          request.mode,
          request.trip,
          request.pinA,
          request.pinB,
        ),
      });
      expect(document.activeElement?.className).toBe("inspector-card__close");
      expect(
        el('#inspector-card [data-section="crime"]').textContent,
      ).not.toContain("Loading");
    });
  });

  it("silently refreshes hexes and an open inspector card when BUSES_READY arrives and supports Include buses toggle + Reset", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
      hasHighSpeed: true,
      notice: "Live snapshot (2026-12-29): Rail + buses.",
    });

    // Include buses toggle is visible with Loading... while background bus load runs.
    const busRow = el(".bus-toggle");
    const busInput = el(".bus-toggle__input") as HTMLInputElement;
    const busHint = el(".bus-toggle__hint");
    expect(busRow.hidden).toBe(false);
    expect(busInput.checked).toBe(true);
    expect(busHint.hidden).toBe(false);
    expect(busHint.textContent).toContain("Loading...");

    // Rail-only first paint completes immediately.
    const railIsoReq = next("COMPUTE_ISOCHRONE");
    expect(railIsoReq.payload.includeBuses).toBe(true);
    const railResult = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        engineSource: "wasm",
        cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    listeners.get("style.load")?.({});

    // User opens the inspector card on the rail-only hex before buses arrive.
    clickMap();
    const railExplainReq = next("EXPLAIN_HEX");
    expect(railExplainReq.includeBuses).toBe(true);
    const railExplanation = engine.explainHex(
      railExplainReq.h3Index,
      railExplainReq.mode,
      railExplainReq.trip,
      railExplainReq.pinA,
      railExplainReq.pinB,
    );
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railExplainReq.requestId,
      explanation: railExplanation,
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#inspector-card").querySelector(".mode-tag--bus")).toBeNull();

    // BUSES_READY(true) arrives: clears Loading..., silently recomputes WITHOUT closing inspector.
    await reply({ type: "BUSES_READY", available: true });
    expect(busHint.hidden).toBe(true);
    expect(el("#inspector-card").hidden).toBe(false);

    const busIsoReq = next("COMPUTE_ISOCHRONE");
    expect(busIsoReq.payload.includeBuses).toBe(true);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: railResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });
    // The rail details stay until the bus ones replace them in place.
    expect(el("#inspector-card").hidden).toBe(false);

    const busExplainReq = next("EXPLAIN_HEX");
    expect(busExplainReq.h3Index).toBe(h3Index);
    expect(busExplainReq.includeBuses).toBe(true);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busExplainReq.requestId,
      explanation: {
        ...railExplanation,
        bestStationName: "Dalston Junction (Bus)",
        legs: [
          {
            routeName: "Bus 38",
            mode: "bus",
            fromStop: "Dalston Junction (Bus)",
            toStop: "King's Cross St. Pancras",
            durationMins: 14,
            cancelRatePct: 2,
            p90DelayMins: 6,
          },
        ],
      },
    });
    expect(el("#inspector-card").hidden).toBe(false);
    // The area keeps its name, and says where the new route starts.
    expect(el("#inspector-card .inspector-card__title").textContent).toBe(
      railExplanation.bestStationName,
    );
    expect(el("#inspector-card .inspector-card__meta").textContent).toContain(
      "to Dalston Junction",
    );
    expect(el("#inspector-card .mode-tag--bus").textContent).toBe("Bus38");

    // Unchecking Include buses writes ?buses=0, enables Reset, and recomputes with includeBuses: false.
    busInput.click();
    expect(window.location.search).toContain("buses=0");
    expect(
      (el(".header-action-btn--reset") as HTMLButtonElement).disabled,
    ).toBe(false);

    const noBusIsoReq = next("COMPUTE_ISOCHRONE");
    expect(noBusIsoReq.payload.includeBuses).toBe(false);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        requestId: noBusIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    const noBusExplainReq = next("EXPLAIN_HEX");
    expect(noBusExplainReq.includeBuses).toBe(false);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: noBusExplainReq.requestId,
      explanation: railExplanation,
    });

    // Limiting changes routes the map and the open area again, and is shared.
    const changesMenu = el("#max-changes-select") as HTMLSelectElement;
    changesMenu.value = "1";
    changesMenu.dispatchEvent(new Event("change", { bubbles: true }));
    expect(window.location.search).toContain("changes=1");
    const limitedIsoReq = next("COMPUTE_ISOCHRONE");
    expect(limitedIsoReq.payload.maxChanges).toBe(1);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        requestId: limitedIsoReq.payload.requestId,
        engineSource: "wasm",
      },
    });
    expect(next("EXPLAIN_HEX").maxChanges).toBe(1);

    // So does leaving out high-speed trains.
    const highSpeedInput = document.querySelectorAll<HTMLInputElement>(
      ".bus-toggle__input",
    )[1]!;
    highSpeedInput.click();
    expect(window.location.search).toContain("highspeed=0");
    const normalIsoReq = next("COMPUTE_ISOCHRONE");
    expect(normalIsoReq.payload.includeHighSpeed).toBe(false);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        requestId: normalIsoReq.payload.requestId,
        engineSource: "wasm",
      },
    });
    expect(next("EXPLAIN_HEX").includeHighSpeed).toBe(false);

    // Clicking Reset restores every setting and removes them from the URL.
    el(".header-action-btn--reset").click();
    expect(busInput.checked).toBe(true);
    expect(changesMenu.value).toBe("");
    expect(highSpeedInput.checked).toBe(true);
    expect(window.location.search).toBe("");
    const resetIsoReq = next("COMPUTE_ISOCHRONE");
    expect(resetIsoReq.payload.includeBuses).toBe(true);
    expect(resetIsoReq.payload.maxChanges).toBeNull();
    expect(resetIsoReq.payload.includeHighSpeed).toBe(true);
  });

  it("hides Include buses without recomputing on BUSES_READY(false) and respects ?buses=0 on startup", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    window.history.replaceState(null, "", "/?buses=0");
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
    });
    const isoReq = next("COMPUTE_ISOCHRONE");
    expect(isoReq.payload.includeBuses).toBe(false);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(isoReq.payload),
        engineSource: "wasm",
        cells: [],
      },
    });

    // When includeBuses is false (?buses=0), BUSES_READY(true) does not trigger a bus recompute.
    await reply({ type: "BUSES_READY", available: true });
    expect(el(".bus-toggle__hint").hidden).toBe(true);
    expect(requests).toHaveLength(0);

    // If BUSES_READY(false) arrives, the toggle hides cleanly without recomputing.
    await reply({ type: "BUSES_READY", available: false });
    expect(el(".bus-toggle").hidden).toBe(true);
    expect(requests).toHaveLength(0);
  });

  it("preserves a bus-only ?hex URL selection while buses are loading and opens it once BUSES_READY arrives", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    window.history.replaceState(null, "", `/?hex=${secondH3Index}`);
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
    });

    // Rail-only response does not include secondH3Index yet, so ?hex must stay intact.
    const railIsoReq = next("COMPUTE_ISOCHRONE");
    const railResult = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        engineSource: "wasm",
        cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    listeners.get("style.load")?.({});
    expect(window.location.search).toBe(`?hex=${secondH3Index}`);

    // Once BUSES_READY arrives and includes secondH3Index, the inspector opens automatically
    // and the selected-hex map outline is restored even during silent refresh.
    setFilter.mockClear();
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: railResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });
    expect(setFilter).toHaveBeenLastCalledWith("commute-hexes-selected", [
      "==",
      ["get", "h3Index"],
      secondH3Index,
    ]);
    const explainReq = next("EXPLAIN_HEX");
    expect(explainReq.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: engine.explainHex(
        explainReq.h3Index,
        explainReq.mode,
        explainReq.trip,
        explainReq.pinA,
        explainReq.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
  });

  it("preserves a valid rail ?hex deep link when BUSES_READY(false) arrives while initial isochrone is loading", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    window.history.replaceState(null, "", `/?hex=${h3Index}`);
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
    });

    // Initial rail isochrone is in flight (state.loading === true) when BUSES_READY(false) arrives.
    const railIsoReq = next("COMPUTE_ISOCHRONE");
    await reply({ type: "BUSES_READY", available: false });
    expect(window.location.search).toBe(`?hex=${h3Index}`);
    expect(el(".bus-toggle").hidden).toBe(true);

    // Once the initial rail isochrone resolves, EXPLAIN_HEX still runs for the preserved ?hex=.
    const railResult = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        requestId: railIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    const explainReq = next("EXPLAIN_HEX");
    expect(explainReq.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: engine.explainHex(
        explainReq.h3Index,
        explainReq.mode,
        explainReq.trip,
        explainReq.pinA,
        explainReq.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(window.location.search).toBe(`?hex=${h3Index}`);
  });

  it("hides a stale open inspector card when a silent bus refresh fails", async () => {
    const emptyCollection = { type: "FeatureCollection", features: [] };

    for (const failStage of ["isochrone", "explain"] as const) {
      vi.resetModules();
      requests.length = 0;
      listeners.clear();
      sourceSetData.clear();
      drawn.length = 0;
      setFilter.mockClear();
      window.history.replaceState(null, "", "/");
      port = new TestWorker();
      document.body.innerHTML =
        '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
      vi.stubGlobal(
        "Worker",
        class {
          constructor() {
            return port;
          }
        },
      );

      await import("../src/main");
      const initReq = next("INIT");
      await reply({
        type: "INIT_READY",
        requestId: initReq.requestId,
        engineSource: "wasm",
        hasCycles: true,
        hasBuses: true,
      });

      const railIsoReq = next("COMPUTE_ISOCHRONE");
      const railResult = engine.computeIsochrone(railIsoReq.payload);
      await reply({
        type: "ISOCHRONE_RESULT",
        payload: {
          ...railResult,
          engineSource: "wasm",
          cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
        },
      });
      listeners.get("style.load")?.({});

      // Open the inspector on the rail hex before buses arrive.
      clickMap();
      const railExplainReq = next("EXPLAIN_HEX");
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: railExplainReq.requestId,
        explanation: engine.explainHex(
          railExplainReq.h3Index,
          railExplainReq.mode,
          railExplainReq.trip,
          railExplainReq.pinA,
          railExplainReq.pinB,
        ),
      });
      expect(el("#inspector-card").hidden).toBe(false);

      // Trigger silent bus refresh and fail either COMPUTE_ISOCHRONE or EXPLAIN_HEX.
      await reply({ type: "BUSES_READY", available: true });
      const busIsoReq = next("COMPUTE_ISOCHRONE");
      if (failStage === "isochrone") {
        await reply({
          type: "ERROR",
          requestId: busIsoReq.payload.requestId,
          message: "Silent bus isochrone failed",
        });
        expect(el('[role="alert"]').textContent).toBe(
          "Silent bus isochrone failed",
        );
      } else {
        await reply({
          type: "ISOCHRONE_RESULT",
          payload: {
            ...railResult,
            requestId: busIsoReq.payload.requestId,
            engineSource: "wasm",
            cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
          },
        });
        const busExplainReq = next("EXPLAIN_HEX");
        await reply({
          type: "ERROR",
          requestId: busExplainReq.requestId,
          message: "Silent bus explain failed",
        });
        expect(el('[role="alert"]').textContent).toBe(
          "Silent bus explain failed",
        );
      }

      expect(el("#inspector-card").hidden).toBe(true);
      expect(routeLines()).toEqual(emptyCollection);
      expect(routeStops()).toEqual(emptyCollection);
      expect(setFilter).toHaveBeenLastCalledWith("commute-hexes-selected", [
        "==",
        ["get", "h3Index"],
        "",
      ]);
      expect(window.location.search).toBe("?a=kings_cross");
    }
  });

  it("clears an unmatched bus-only ?hex when unchecking Include buses while buses are loading", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    setFilter.mockClear();
    window.history.replaceState(null, "", `/?hex=${secondH3Index}`);
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
    });

    const railIsoReq = next("COMPUTE_ISOCHRONE");
    const railResult = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        engineSource: "wasm",
        cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    listeners.get("style.load")?.({});
    expect(window.location.search).toBe(`?hex=${secondH3Index}`);

    // Uncheck Include buses before BUSES_READY arrives.
    const busInput = el(".bus-toggle__input") as HTMLInputElement;
    busInput.click();

    expect(window.location.search).toBe("?buses=0");
    expect(el("#inspector-card").hidden).toBe(true);
    expect(setFilter).toHaveBeenLastCalledWith("commute-hexes-selected", [
      "==",
      ["get", "h3Index"],
      "",
    ]);
    expect(requests).toHaveLength(0);
  });

  it("clears an unmatched bus-only ?hex when BUSES_READY(false) arrives after rail isochrone resolves", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    setFilter.mockClear();
    window.history.replaceState(null, "", `/?hex=${secondH3Index}`);
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
    });

    const railIsoReq = next("COMPUTE_ISOCHRONE");
    const railResult = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        engineSource: "wasm",
        cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    listeners.get("style.load")?.({});
    expect(window.location.search).toBe(`?hex=${secondH3Index}`);

    await reply({ type: "BUSES_READY", available: false });
    expect(window.location.search).toBe("?a=kings_cross");
    expect(el(".bus-toggle").hidden).toBe(true);
    expect(el("#inspector-card").hidden).toBe(true);
    expect(setFilter).toHaveBeenLastCalledWith("commute-hexes-selected", [
      "==",
      ["get", "h3Index"],
      "",
    ]);
  });

  it("clears prior rail routingError and restores bus-only ?hex when silent bus refresh succeeds", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    setFilter.mockClear();
    window.history.replaceState(null, "", `/?hex=${secondH3Index}`);
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
    });

    // Rail-only lookup fails for a bus-only workplace while buses are still loading.
    const railIsoReq = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ERROR",
      requestId: railIsoReq.payload.requestId,
      message: "No station in the snapshot for Bus Office.",
    });
    listeners.get("style.load")?.({});

    expect(el('[role="alert"]').hidden).toBe(false);
    expect(el('[role="alert"]').textContent).toBe(
      "No station in the snapshot for Bus Office.",
    );
    expect(window.location.search).toBe(`?hex=${secondH3Index}`);
    expect(features()).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(true);

    // BUSES_READY(true) triggers a silent refresh that succeeds and recovers cleanly.
    setFilter.mockClear();
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");
    const busResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });

    expect(el('[role="alert"]').hidden).toBe(true);
    expect(el('[role="alert"]').textContent).toBe("");
    expect(el(".pill--status").hidden).toBe(true);
    expect(features().map((f) => f.h3Index)).toEqual(
      expect.arrayContaining([h3Index, secondH3Index]),
    );
    expect(window.location.search).toBe(`?hex=${secondH3Index}`);
    expect(setFilter).toHaveBeenLastCalledWith("commute-hexes-selected", [
      "==",
      ["get", "h3Index"],
      secondH3Index,
    ]);

    const explainReq = next("EXPLAIN_HEX");
    expect(explainReq.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: engine.explainHex(
        explainReq.h3Index,
        explainReq.mode,
        explainReq.trip,
        explainReq.pinA,
        explainReq.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(el('[role="alert"]').hidden).toBe(true);
    expect(el('[role="alert"]').textContent).toBe("");
    expect(window.location.search).toBe(`?hex=${secondH3Index}`);
  });

  it("clears a preserved ?hex after rail ERROR when BUSES_READY(false) arrives", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    setFilter.mockClear();
    window.history.replaceState(null, "", `/?hex=${secondH3Index}`);
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
    });

    const railIsoReq = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ERROR",
      requestId: railIsoReq.payload.requestId,
      message: "No station in the snapshot for Bus Office.",
    });
    listeners.get("style.load")?.({});
    expect(window.location.search).toBe(`?hex=${secondH3Index}`);

    await reply({ type: "BUSES_READY", available: false });
    expect(window.location.search).toBe("?a=kings_cross");
    expect(el(".bus-toggle").hidden).toBe(true);
    expect(el("#inspector-card").hidden).toBe(true);
    expect(setFilter).toHaveBeenLastCalledWith("commute-hexes-selected", [
      "==",
      ["get", "h3Index"],
      "",
    ]);
  });

  it("switches to Crime overlay, updates map paint and hover tooltip, and syncs ?overlay=crime", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    setPaintProperty.mockClear();
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      hasCycles: true,
      hasBuses: false,
      hasCrime: true,
    });
    await route();
    listeners.get("style.load")?.({});

    const crimeBtn = el(
      '.map-key__colours button[data-overlay-mode="crime"]',
    ) as HTMLButtonElement;
    expect(crimeBtn.disabled).toBe(false);

    crimeBtn.click();
    expect(window.location.search).toBe("?overlay=crime");
    expect(setPaintProperty).toHaveBeenCalledWith(
      "commute-hexes-fill",
      "fill-color",
      getHexFillColorExpression("crime"),
    );
    expect(setPaintProperty).toHaveBeenCalledWith(
      "commute-hexes-fill",
      "fill-opacity",
      getHexFillOpacityExpression("crime"),
    );
    expect(el(".legend-keys").textContent).toBe("No route in timeNo crime figure");

    const tooltip = el(".map-tooltip");
    hover({ x: 100, y: 200 }, {
      h3Index,
      bestStationName: "Barking",
      walkMins: 6,
      accessMode: "walk" as const,
      activeMins: 28,
      medianRentGbp: 1850,
      medianPriceKGbp: 450,
      crimeRatePer1k: 54.2,
    });
    expect(tooltip.textContent).toBe(
      "Barking\nStation: 6 min walk\nCrime 54.2/1k \u00b7 28 min \u00b7 Rent (1-bed) \u00a31,850/mo \u00b7 Sale \u00a3450k",
    );

    hover({ x: 120, y: 210 }, {
      h3Index,
      bestStationName: "Barking",
      walkMins: 6,
      accessMode: "walk" as const,
      activeMins: 28,
      medianRentGbp: 1850,
      medianPriceKGbp: 450,
      crimeRatePer1k: 0,
    });
    expect(tooltip.textContent).toBe(
      "Barking\nStation: 6 min walk\nCrime No data \u00b7 28 min \u00b7 Rent (1-bed) \u00a31,850/mo \u00b7 Sale \u00a3450k",
    );
  });

  it("falls back overlayMode from crime to commute and disables Crime button when INIT_READY reports hasCrime: false", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    setPaintProperty.mockClear();
    window.history.replaceState(null, "", "/?overlay=crime");
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: false,
      hasCrime: false,
    });

    expect(window.location.search).toBe("?a=kings_cross");
    const crimeBtn = el(
      '.map-key__colours button[data-overlay-mode="crime"]',
    ) as HTMLButtonElement;
    const commuteBtn = el(
      '.map-key__colours button[data-overlay-mode="commute"]',
    ) as HTMLButtonElement;
    expect(crimeBtn.disabled).toBe(true);
    expect(crimeBtn.title).toBe("Crime data unavailable in this snapshot");
    expect(commuteBtn.classList.contains("is-active")).toBe(true);
    expect(setPaintProperty).toHaveBeenCalledWith(
      "commute-hexes-fill",
      "fill-color",
      getHexFillColorExpression("commute"),
    );
  });

  it("pins areas from the inspector, auto-opens on desktop on 2nd pin, syncs ?cmp=, and clears on Reset", async () => {
    const thirdH3Index = engine.getStationHex("brixton")!;
    const fourthH3Index = engine.getStationHex("richmond")!;

    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
    });
    // Load 4 cells so we can pin 3 and verify that the 4th can still join them.
    await route("demo", [h3Index, secondH3Index, thirdH3Index, fourthH3Index]);

    const comparisonPanel = el("#comparison-panel");
    const comparisonTray = el("#comparison-tray");
    expect(comparisonPanel.hidden).toBe(true);

    // 1. Inspect and pin 1st hex (Hatfield): pill appears, tray stays collapsed.
    clickedH3Index = h3Index;
    clickMap();
    const exp1 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp1.requestId,
      explanation: engine.explainHex(
        exp1.h3Index,
        exp1.mode,
        exp1.trip,
        exp1.pinA,
        exp1.pinB,
      ),
    });

    const compareBtn1 = el(".inspector-card__compare") as HTMLButtonElement;
    expect(compareBtn1.textContent).toBe("+ Compare");
    compareBtn1.click();
    expect(el(".inspector-card__compare").textContent).toBe("\u2713 Compare");
    expect(comparisonPanel.hidden).toBe(false);
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (1)");
    expect(comparisonTray.hidden).toBe(true);
    expect(window.location.search).toContain(`cmp=${h3Index}`);
    // Reused active explanation: zero extra worker calls.
    expect(requests).toHaveLength(0);

    // 2. Inspect and pin 2nd hex (Stratford): tray auto-opens on desktop.
    clickedH3Index = secondH3Index;
    clickMap();
    const exp2 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp2.requestId,
      explanation: engine.explainHex(
        exp2.h3Index,
        exp2.mode,
        exp2.trip,
        exp2.pinA,
        exp2.pinB,
      ),
    });
    el(".inspector-card__compare").click();
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (2)");
    expect(comparisonTray.hidden).toBe(false);
    expect(window.location.search).toContain(`cmp=${h3Index},${secondH3Index}`);

    // 3. Pin 3rd hex (Brixton), then inspect 4th (Richmond), which still has room.
    clickedH3Index = thirdH3Index;
    clickMap();
    const exp3 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp3.requestId,
      explanation: engine.explainHex(
        exp3.h3Index,
        exp3.mode,
        exp3.trip,
        exp3.pinA,
        exp3.pinB,
      ),
    });
    el(".inspector-card__compare").click();
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (3)");

    clickedH3Index = fourthH3Index;
    clickMap();
    const exp4 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp4.requestId,
      explanation: engine.explainHex(
        exp4.h3Index,
        exp4.mode,
        exp4.trip,
        exp4.pinA,
        exp4.pinB,
      ),
    });
    const compareBtn4 = el(".inspector-card__compare") as HTMLButtonElement;
    expect(compareBtn4.textContent).toBe("+ Compare");
    expect(compareBtn4.disabled).toBe(false);

    // Clicking a pinned column header flies to and inspects that hex using cached explanation.
    const colSelects = [
      ...document.querySelectorAll<HTMLButtonElement>(".comparison-col__select"),
    ];
    expect(colSelects.map((btn) => btn.textContent)).toEqual([
      "Hatfield",
      "Stratford",
      "Brixton",
    ]);
    colSelects[0]!.click();
    const [expectedLat, expectedLon] = cellToLatLng(h3Index);
    expect(easeTo).toHaveBeenLastCalledWith(
      expect.objectContaining({
        center: [expectedLon, expectedLat],
        zoom: 12,
      }),
    );
    expect(el(".inspector-card__title").textContent).toBe("Hatfield");
    expect(requests).toHaveLength(0);

    // Switching horizon recomputes and sequentially refreshes pinned explanations.
    const p50Pill = [
      ...document.querySelectorAll<HTMLButtonElement>(".horizon-pill"),
    ][1]!;
    p50Pill.click();
    await route("demo", [h3Index, secondH3Index, thirdH3Index, fourthH3Index]);

    // First EXPLAIN_HEX is for the selected hex (h3Index), then second & third sequentially.
    const refresh1 = next("EXPLAIN_HEX");
    expect(refresh1.h3Index).toBe(h3Index);
    expect(refresh1.mode).toBe("p50");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refresh1.requestId,
      explanation: engine.explainHex(
        refresh1.h3Index,
        refresh1.mode,
        refresh1.trip,
        refresh1.pinA,
        refresh1.pinB,
      ),
    });

    const refresh2 = next("EXPLAIN_HEX");
    expect(refresh2.h3Index).toBe(secondH3Index);
    expect(refresh2.mode).toBe("p50");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refresh2.requestId,
      explanation: engine.explainHex(
        refresh2.h3Index,
        refresh2.mode,
        refresh2.trip,
        refresh2.pinA,
        refresh2.pinB,
      ),
    });

    const refresh3 = next("EXPLAIN_HEX");
    expect(refresh3.h3Index).toBe(thirdH3Index);
    expect(refresh3.mode).toBe("p50");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refresh3.requestId,
      explanation: engine.explainHex(
        refresh3.h3Index,
        refresh3.mode,
        refresh3.trip,
        refresh3.pinA,
        refresh3.pinB,
      ),
    });
    expect(requests).toHaveLength(0);

    // Reset clears pinned hexes, closes tray, and drops ?cmp= from URL.
    el(".header-action-btn--reset").click();
    expect(comparisonPanel.hidden).toBe(true);
    expect(comparisonTray.hidden).toBe(true);
    expect(window.location.search).toBe("");
    await route();
  });

  it("restores ?cmp= from URL, removes unexplorable hexes cleanly, and never auto-opens on mobile", async () => {
    const thirdH3Index = engine.getStationHex("brixton")!;
    const unmappedHex = latLngToCell(51.1, -0.9, 9);

    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${h3Index},${unmappedHex},${secondH3Index},${thirdH3Index}`,
    );
    // Simulate a mobile viewport (<= 768px) to verify no auto-open.
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 768px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({ type: "INIT_READY", requestId: initReq.requestId, engineSource: "demo" });
    // Note: the link has more areas than a phone can add, and keeps them all.
    // Return only [h3Index, secondH3Index] so that the others are pruned.
    await route("demo", [h3Index, secondH3Index]);

    // Mobile viewport keeps comparison tray closed even with 2 pinned areas.
    expect(el("#comparison-panel").hidden).toBe(false);
    expect(el("#comparison-tray").hidden).toBe(true);
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (2)");
    expect(window.location.search).toBe(`?cmp=${h3Index},${secondH3Index}`);

    // First pinned hex resolves; second throws an error and is removed cleanly.
    const cmp1 = next("EXPLAIN_HEX");
    expect(cmp1.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: cmp1.requestId,
      explanation: engine.explainHex(
        cmp1.h3Index,
        cmp1.mode,
        cmp1.trip,
        cmp1.pinA,
        cmp1.pinB,
      ),
    });

    const cmp2 = next("EXPLAIN_HEX");
    expect(cmp2.h3Index).toBe(secondH3Index);
    await reply({
      type: "ERROR",
      requestId: cmp2.requestId,
      message: "Hex not found",
    });

    expect(el(".comparison-toggle__label").textContent).toBe("Compare (1)");
    expect(window.location.search).toBe(`?cmp=${h3Index}`);
  });

  it("refreshes pinned comparison explanations when BUSES_READY arrives", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(null, "", `/?cmp=${h3Index},${secondH3Index}`);
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });
    await route("wasm", [h3Index, secondH3Index]);

    // Initial explanations for both pinned hexes.
    for (const expectedHex of [h3Index, secondH3Index]) {
      const req = next("EXPLAIN_HEX");
      expect(req.h3Index).toBe(expectedHex);
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: req.requestId,
        explanation: engine.explainHex(
          req.h3Index,
          req.mode,
          req.trip,
          req.pinA,
          req.pinB,
        ),
      });
    }

    // Desktop auto-opened tray with 2 pinned areas.
    expect(el("#comparison-tray").hidden).toBe(false);

    // BUSES_READY triggers silent recompute and refreshes both pinned explanations.
    await reply({ type: "BUSES_READY", available: true });
    await route("wasm", [h3Index, secondH3Index]);

    for (const expectedHex of [h3Index, secondH3Index]) {
      const req = next("EXPLAIN_HEX");
      expect(req.h3Index).toBe(expectedHex);
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: req.requestId,
        explanation: engine.explainHex(
          req.h3Index,
          req.mode,
          req.trip,
          req.pinA,
          req.pinB,
        ),
      });
    }
    expect(requests).toHaveLength(0);
    expect(el("#comparison-tray").hidden).toBe(false);
  });

  it("refreshes a pinned hex with bus-enabled P90 when pinned mid-BUSES_READY silent recomputation", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });
    await route("wasm", [h3Index]);

    // Select Hatfield on rail-only and resolve rail explanation (P90 = 44 min).
    clickedH3Index = h3Index;
    clickMap();
    const railExplainReq = next("EXPLAIN_HEX");
    const railExplanation = {
      ...engine.explainHex(
        railExplainReq.h3Index,
        railExplainReq.mode,
        railExplainReq.trip,
        railExplainReq.pinA,
        railExplainReq.pinB,
      ),
      p90Mins: 44,
    };
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railExplainReq.requestId,
      explanation: railExplanation,
    });
    expect(el("#inspector-card").hidden).toBe(false);

    // BUSES_READY starts silent recomputation (revision advances while old rail explanation stays shown).
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");

    // Pin Hatfield before the bus isochrone resolves: must NOT cache stale rail P90 or fire premature EXPLAIN_HEX.
    el(".inspector-card__compare").click();
    expect(window.location.search).toContain(`cmp=${h3Index}`);
    expect(requests).toHaveLength(0);

    // Resolve the bus isochrone with a faster bus-enabled P90 (31 min).
    const busIsoResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoResult.cells
          .filter((cell) => cell.h3Index === h3Index)
          .map((cell) => ({ ...cell, p90Mins: 31 })),
      },
    });

    // Hatfield must be re-explained for the new bus revision instead of reusing stale rail explanation.
    const busExplainReq = next("EXPLAIN_HEX");
    expect(busExplainReq.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busExplainReq.requestId,
      explanation: {
        ...railExplanation,
        p90Mins: 31,
      },
    });

    // Open comparison tray and verify Hatfield displays the new bus-enabled P90 (31 min).
    el(".comparison-toggle").click();
    expect(el("#comparison-tray").hidden).toBe(false);
    expect(el('tr[data-metric="p90"] td').textContent).toBe("31 min");
  });

  it("defers comparison column selection during in-flight BUSES_READY refresh, preserves keyboard focus intent, and syncs refreshed values", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    port = new TestWorker();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${h3Index},${secondH3Index}`,
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });
    await route("wasm", [h3Index, secondH3Index]);

    // Resolve initial rail-only comparison explanations for both pinned hexes.
    const railCompReqA = next("EXPLAIN_HEX");
    const railExpA = {
      ...engine.explainHex(
        railCompReqA.h3Index,
        railCompReqA.mode,
        railCompReqA.trip,
        railCompReqA.pinA,
        railCompReqA.pinB,
      ),
      p90Mins: 48,
    };
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railCompReqA.requestId,
      explanation: railExpA,
    });
    const railCompReqB = next("EXPLAIN_HEX");
    const railExpB = {
      ...engine.explainHex(
        railCompReqB.h3Index,
        railCompReqB.mode,
        railCompReqB.trip,
        railCompReqB.pinA,
        railCompReqB.pinB,
      ),
      p90Mins: 52,
    };
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railCompReqB.requestId,
      explanation: railExpB,
    });
    expect(el("#comparison-tray").hidden).toBe(false);

    // Open the inspector on the first pinned hex so we can verify stale inspector hides on deferred switch.
    const firstHeaderBtn = document.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    )[0]!;
    firstHeaderBtn.click();
    expect(el("#inspector-card").hidden).toBe(false);

    // BUSES_READY triggers a single silent COMPUTE_ISOCHRONE (in flight while stale rail cells remain).
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");

    // Focus and activate the second pinned column while the bus refresh is still in flight.
    const secondHeaderBtn = document.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    )[1]!;
    secondHeaderBtn.focus();
    secondHeaderBtn.click();

    // Must NOT fire a duplicate COMPUTE_ISOCHRONE or premature EXPLAIN_HEX, and must hide stale inspector.
    expect(requests).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(true);

    // Resolve the single in-flight bus isochrone with refreshed P90 values (43 min and 38 min).
    const busIsoResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoResult.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map((cell) => ({
            ...cell,
            p90Mins: cell.h3Index === h3Index ? 43 : 38,
          })),
      },
    });

    // Selected second hex is explained first, then the remaining pinned comparison hex refreshes.
    const busSelectedExplain = next("EXPLAIN_HEX");
    expect(busSelectedExplain.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busSelectedExplain.requestId,
      explanation: {
        ...railExpB,
        p90Mins: 38,
      },
    });

    // Inspector opens with refreshed P90 and receives the deferred keyboard focus transfer.
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#inspector-card").textContent).toContain("38 min");
    expect(document.activeElement).toBe(
      document.querySelector(".inspector-card__close"),
    );

    const busFirstExplain = next("EXPLAIN_HEX");
    expect(busFirstExplain.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busFirstExplain.requestId,
      explanation: {
        ...railExpA,
        p90Mins: 43,
      },
    });

    // Comparison tray and inspector show consistent refreshed bus-enabled values.
    const p90Cells = Array.from(
      document.querySelectorAll<HTMLTableCellElement>(
        'tr[data-metric="p90"] td',
      ),
    ).map((td) => td.textContent);
    expect(p90Cells).toEqual(["43 min", "38 min"]);
  });

  it("does not steal focus when a user moves focus elsewhere during a deferred comparison selection", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    port = new TestWorker();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${h3Index},${secondH3Index}`,
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });
    await route("wasm", [h3Index, secondH3Index]);

    // Resolve initial comparison explanations.
    for (const _ of [0, 1]) {
      const req = next("EXPLAIN_HEX");
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: req.requestId,
        explanation: engine.explainHex(
          req.h3Index,
          req.mode,
          req.trip,
          req.pinA,
          req.pinB,
        ),
      });
    }

    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");

    const secondHeaderBtn = document.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    )[1]!;
    secondHeaderBtn.focus();
    secondHeaderBtn.click();

    // User moves focus into the control panel before the silent refresh finishes.
    const controlBtn = el(
      "#control-panel button:not([disabled])",
    ) as HTMLButtonElement;
    controlBtn.focus();
    expect(document.activeElement).toBe(controlBtn);

    const busIsoResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });

    const busSelectedExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busSelectedExplain.requestId,
      explanation: engine.explainHex(
        busSelectedExplain.h3Index,
        busSelectedExplain.mode,
        busSelectedExplain.trip,
        busSelectedExplain.pinA,
        busSelectedExplain.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(controlBtn);
  });

  it("preserves keyboard focus intent across recovery recomputation after a failed silent BUSES_READY refresh", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    port = new TestWorker();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${h3Index},${secondH3Index}`,
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });
    await route("wasm", [h3Index, secondH3Index]);

    // Resolve initial rail-only comparison explanations for both pinned hexes.
    for (const _ of [0, 1]) {
      const req = next("EXPLAIN_HEX");
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: req.requestId,
        explanation: engine.explainHex(
          req.h3Index,
          req.mode,
          req.trip,
          req.pinA,
          req.pinB,
        ),
      });
    }
    expect(el("#comparison-tray").hidden).toBe(false);

    // Trigger silent BUSES_READY refresh and fail it so isochroneRevision !== revision with isochroneInFlight === false.
    await reply({ type: "BUSES_READY", available: true });
    const failedBusIsoReq = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ERROR",
      requestId: failedBusIsoReq.payload.requestId,
      message: "Bus refresh failed",
    });

    // Focus and activate the second comparison column to trigger recovery recomputation.
    const secondHeaderBtn = document.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    )[1]!;
    secondHeaderBtn.focus();
    secondHeaderBtn.click();

    const recoveryIsoReq = next("COMPUTE_ISOCHRONE");
    expect(requests).toHaveLength(0);

    // Resolve the recovery isochrone and the resulting explanation for secondH3Index.
    const recoveryIsoResult = engine.computeIsochrone(recoveryIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...recoveryIsoResult,
        requestId: recoveryIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: recoveryIsoResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });

    const recoveryExplain = next("EXPLAIN_HEX");
    expect(recoveryExplain.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: recoveryExplain.requestId,
      explanation: engine.explainHex(
        recoveryExplain.h3Index,
        recoveryExplain.mode,
        recoveryExplain.trip,
        recoveryExplain.pinA,
        recoveryExplain.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));
  });

  it("preserves narrow/mobile shortlist deferred focus intent during an in-flight BUSES_READY refresh", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 768px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });
    await route("wasm", [h3Index, secondH3Index]);

    // Open the mobile shortlist sheet before delivering BUSES_READY.
    const shortlistChip = el(
      '[data-mobile-chip="shortlist"]',
    ) as HTMLButtonElement;
    shortlistChip.click();
    expect(el("#shortlist-drawer").hidden).toBe(false);

    // Deliver BUSES_READY(true) so a silent COMPUTE_ISOCHRONE is in flight.
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");

    // Focus and activate a shortlist row while the silent refresh is in flight.
    const row = el(".shortlist-row") as HTMLButtonElement;
    row.focus();
    row.click();

    // Must not send a premature EXPLAIN_HEX or duplicate COMPUTE_ISOCHRONE.
    expect(requests).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(true);

    // Resolve the in-flight bus isochrone and the resulting EXPLAIN_HEX.
    const busIsoResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });

    const busExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busExplain.requestId,
      explanation: engine.explainHex(
        busExplain.h3Index,
        busExplain.mode,
        busExplain.trip,
        busExplain.pinA,
        busExplain.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));
  });

  it("preserves keyboard focus intent when BUSES_READY interrupts an in-flight EXPLAIN_HEX from Compare selection", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    port = new TestWorker();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${h3Index},${secondH3Index}`,
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });
    await route("wasm", [h3Index, secondH3Index]);

    // Leave the second comparison column uncached so selecting it sends EXPLAIN_HEX immediately.
    const initialCompReqA = next("EXPLAIN_HEX");
    expect(initialCompReqA.h3Index).toBe(h3Index);
    expect(el("#comparison-tray").hidden).toBe(false);

    // Focus and click the second comparison column while isochroneRevision === revision.
    const secondHeaderBtn = document.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    )[1]!;
    secondHeaderBtn.focus();
    secondHeaderBtn.click();

    const staleExplainReq = next("EXPLAIN_HEX");
    expect(staleExplainReq.h3Index).toBe(secondH3Index);

    // Deliver BUSES_READY(true) while that EXPLAIN_HEX is still in flight.
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");

    // Resolve the now-stale EXPLAIN_HEX; inspector stays hidden and focus intent survives.
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: staleExplainReq.requestId,
      explanation: engine.explainHex(
        staleExplainReq.h3Index,
        staleExplainReq.mode,
        staleExplainReq.trip,
        staleExplainReq.pinA,
        staleExplainReq.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(true);

    // Resolve the bus COMPUTE_ISOCHRONE and the refreshed EXPLAIN_HEX.
    const busIsoResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });

    const refreshedExplainReq = next("EXPLAIN_HEX");
    expect(refreshedExplainReq.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refreshedExplainReq.requestId,
      explanation: engine.explainHex(
        refreshedExplainReq.h3Index,
        refreshedExplainReq.mode,
        refreshedExplainReq.trip,
        refreshedExplainReq.pinA,
        refreshedExplainReq.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));
  });

  it("clears pending selection focus after a cached comparison selection completes before BUSES_READY", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    port = new TestWorker();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${h3Index},${secondH3Index}`,
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });
    await route("wasm", [h3Index, secondH3Index]);

    // Populate comparedExplanations for both pinned hexes so selecting the second column uses the cached path.
    for (const _ of [0, 1]) {
      const req = next("EXPLAIN_HEX");
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: req.requestId,
        explanation: engine.explainHex(
          req.h3Index,
          req.mode,
          req.trip,
          req.pinA,
          req.pinB,
        ),
      });
    }
    expect(requests).toHaveLength(0);
    expect(el("#comparison-tray").hidden).toBe(false);

    // Select the second comparison column; cached path opens the inspector and moves focus immediately.
    const secondHeaderBtn = document.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    )[1]!;
    secondHeaderBtn.focus();
    secondHeaderBtn.click();
    expect(requests).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));

    // Move focus back onto a button inside #comparison-panel so isFocusEligible(comparisonEl) is true.
    const comparisonCloseBtn = el(
      ".comparison-tray__close",
    ) as HTMLButtonElement;
    comparisonCloseBtn.focus();
    expect(document.activeElement).toBe(comparisonCloseBtn);

    // Deliver BUSES_READY(true) and resolve the silent bus isochrone and refreshed explanation.
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");
    const busIsoResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });

    const refreshedExplainReq = next("EXPLAIN_HEX");
    expect(refreshedExplainReq.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refreshedExplainReq.requestId,
      explanation: engine.explainHex(
        refreshedExplainReq.h3Index,
        refreshedExplainReq.mode,
        refreshedExplainReq.trip,
        refreshedExplainReq.pinA,
        refreshedExplainReq.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(comparisonCloseBtn);
    expect(document.activeElement).not.toBe(el(".inspector-card__close"));
  });

  it("clears pending selection focus after a fetched comparison selection completes before BUSES_READY", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    port = new TestWorker();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${h3Index},${secondH3Index}`,
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });
    await route("wasm", [h3Index, secondH3Index]);

    // Leave the second comparison column uncached so selecting it fetches via EXPLAIN_HEX.
    const initialCompReqA = next("EXPLAIN_HEX");
    expect(initialCompReqA.h3Index).toBe(h3Index);
    expect(requests).toHaveLength(0);
    expect(el("#comparison-tray").hidden).toBe(false);

    // Select the second comparison column and resolve its EXPLAIN_HEX to complete the selection.
    const secondHeaderBtn = document.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    )[1]!;
    secondHeaderBtn.focus();
    secondHeaderBtn.click();

    const selectExplainReq = next("EXPLAIN_HEX");
    expect(selectExplainReq.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: selectExplainReq.requestId,
      explanation: engine.explainHex(
        selectExplainReq.h3Index,
        selectExplainReq.mode,
        selectExplainReq.trip,
        selectExplainReq.pinA,
        selectExplainReq.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));

    // Consume the follow-up comparison explanation queued for the first pinned hex.
    const followUpCompReqA = next("EXPLAIN_HEX");
    expect(followUpCompReqA.h3Index).toBe(h3Index);

    // Move focus back onto a button inside #comparison-panel so isFocusEligible(comparisonEl) is true.
    const comparisonCloseBtn = el(
      ".comparison-tray__close",
    ) as HTMLButtonElement;
    comparisonCloseBtn.focus();
    expect(document.activeElement).toBe(comparisonCloseBtn);

    // Deliver BUSES_READY(true) and resolve the silent bus isochrone and refreshed explanation.
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");
    const busIsoResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });

    const refreshedExplainReq = next("EXPLAIN_HEX");
    expect(refreshedExplainReq.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refreshedExplainReq.requestId,
      explanation: engine.explainHex(
        refreshedExplainReq.h3Index,
        refreshedExplainReq.mode,
        refreshedExplainReq.trip,
        refreshedExplainReq.pinA,
        refreshedExplainReq.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(comparisonCloseBtn);
    expect(document.activeElement).not.toBe(el(".inspector-card__close"));
  });

  it("defers absent bus-only ?cmp= hexes while buses are loading and explains them after BUSES_READY", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(null, "", `/?cmp=${secondH3Index}`);
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });

    // Initial rail-only isochrone omits the bus-only pinned hex while busesLoading is true.
    await route("wasm", [h3Index]);
    expect(requests).toHaveLength(0);
    expect(window.location.search).toBe(`?cmp=${secondH3Index}`);
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (1)");

    // BUSES_READY delivers the bus-enabled isochrone containing the bus-only pinned hex.
    await reply({ type: "BUSES_READY", available: true });
    await route("wasm", [h3Index, secondH3Index]);

    const busExplainReq = next("EXPLAIN_HEX");
    expect(busExplainReq.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busExplainReq.requestId,
      explanation: {
        ...engine.explainHex(
          busExplainReq.h3Index,
          busExplainReq.mode,
          busExplainReq.trip,
          busExplainReq.pinA,
          busExplainReq.pinB,
        ),
        bestStationName: "Dalston Junction (Bus)",
        legs: [
          {
            routeName: "Bus 38",
            mode: "bus",
            fromStop: "Dalston Junction (Bus)",
            toStop: "Angel (Bus)",
            durationMins: 14,
            cancelRatePct: 2.0,
            p90DelayMins: 6,
          },
        ],
      },
    });

    expect(window.location.search).toBe(`?cmp=${secondH3Index}`);
    el(".comparison-toggle").click();
    expect(el(".comparison-col__select").textContent).toBe("Stratford");
    expect(el('tr[data-metric="access"] .mode-tag--bus').textContent).toBe(
      "Bus",
    );
  });

  it("invalidates stale rail explanations during silent bus refresh so tray never mixes revisions", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(null, "", `/?cmp=${h3Index},${secondH3Index}`);
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });

    // Initial rail isochrone: area 1 = 55 min, area 2 = 49 min.
    const railIsoReq = next("COMPUTE_ISOCHRONE");
    const railIsoRes = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railIsoRes,
        requestId: railIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: railIsoRes.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map((cell) => ({
            ...cell,
            p90Mins: cell.h3Index === h3Index ? 55 : 49,
          })),
      },
    });

    // Resolve both rail explanations (55 min and 49 min).
    const railExp1 = next("EXPLAIN_HEX");
    expect(railExp1.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railExp1.requestId,
      explanation: {
        ...engine.explainHex(
          railExp1.h3Index,
          railExp1.mode,
          railExp1.trip,
          railExp1.pinA,
          railExp1.pinB,
        ),
        p90Mins: 55,
      },
    });
    const railExp2 = next("EXPLAIN_HEX");
    expect(railExp2.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railExp2.requestId,
      explanation: {
        ...engine.explainHex(
          railExp2.h3Index,
          railExp2.mode,
          railExp2.trip,
          railExp2.pinA,
          railExp2.pinB,
        ),
        p90Mins: 49,
      },
    });

    expect(el("#comparison-tray").hidden).toBe(false);

    // Silent bus refresh installs new cells with 43 min and 38 min.
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");
    const busIsoRes = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoRes,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoRes.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map((cell) => ({
            ...cell,
            p90Mins: cell.h3Index === h3Index ? 43 : 38,
          })),
      },
    });

    // Resolve ONLY the first area's new explanation (43 min) while the second is still pending.
    const busExp1 = next("EXPLAIN_HEX");
    expect(busExp1.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busExp1.requestId,
      explanation: {
        ...engine.explainHex(
          busExp1.h3Index,
          busExp1.mode,
          busExp1.trip,
          busExp1.pinA,
          busExp1.pinB,
        ),
        p90Mins: 43,
      },
    });

    // Second area's EXPLAIN_HEX is still pending; tray must use its new 38 min cell, not stale 49 min rail explanation.
    const busExp2 = next("EXPLAIN_HEX");
    expect(busExp2.h3Index).toBe(secondH3Index);

    const p90Cells = [...document.querySelectorAll('tr[data-metric="p90"] td')];
    expect(p90Cells.map((td) => td.textContent)).toEqual(["43 min", "38 min"]);
    expect(p90Cells[0]?.classList.contains("is-best")).toBe(false);
    expect(p90Cells[1]?.classList.contains("is-best")).toBe(true);
  });

  it("re-enables the open inspector Compare button when BUSES_READY(false) prunes a bus-only pin", async () => {
    const busOnlyHex = engine.getStationHex("brixton")!;
    const sixthHex = engine.getStationHex("richmond")!;
    const railHexes = [
      h3Index,
      secondH3Index,
      engine.getStationHex("clapham_junction")!,
      engine.getStationHex("canary_wharf")!,
    ];

    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${railHexes.join(",")},${busOnlyHex}`,
    );
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });

    // Rail isochrone omits busOnlyHex while busesLoading is true.
    await route("wasm", [...railHexes, sixthHex]);
    for (const expectedHex of railHexes) {
      const req = next("EXPLAIN_HEX");
      expect(req.h3Index).toBe(expectedHex);
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: req.requestId,
        explanation: engine.explainHex(
          req.h3Index,
          req.mode,
          req.trip,
          req.pinA,
          req.pinB,
        ),
      });
    }

    // Inspect the 6th hex while 5 pins are held (1 deferred bus-only pin).
    clickedH3Index = sixthHex;
    clickMap();
    const expSixth = next("EXPLAIN_HEX");
    expect(expSixth.h3Index).toBe(sixthHex);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: expSixth.requestId,
      explanation: engine.explainHex(
        expSixth.h3Index,
        expSixth.mode,
        expSixth.trip,
        expSixth.pinA,
        expSixth.pinB,
      ),
    });

    const compareBtnBefore = el(
      ".inspector-card__compare",
    ) as HTMLButtonElement;
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (5)");
    expect(compareBtnBefore.disabled).toBe(true);
    expect(compareBtnBefore.textContent).toBe("Compare is full");

    // BUSES_READY(false) prunes busOnlyHex and must re-enable the open inspector Compare button.
    await reply({ type: "BUSES_READY", available: false });
    const compareBtnAfter = el(
      ".inspector-card__compare",
    ) as HTMLButtonElement;
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (4)");
    expect(compareBtnAfter.disabled).toBe(false);
    expect(compareBtnAfter.textContent).toBe("+ Compare");
  });

  it("re-enables the open inspector Compare button when unchecking Include buses prunes a bus-only pin", async () => {
    const busOnlyHex = engine.getStationHex("brixton")!;
    const sixthHex = engine.getStationHex("richmond")!;
    const railHexes = [
      h3Index,
      secondH3Index,
      engine.getStationHex("clapham_junction")!,
      engine.getStationHex("canary_wharf")!,
    ];

    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${railHexes.join(",")},${busOnlyHex}`,
    );
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });

    // Rail isochrone omits busOnlyHex while busesLoading is true.
    await route("wasm", [...railHexes, sixthHex]);
    for (const expectedHex of railHexes) {
      const req = next("EXPLAIN_HEX");
      expect(req.h3Index).toBe(expectedHex);
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: req.requestId,
        explanation: engine.explainHex(
          req.h3Index,
          req.mode,
          req.trip,
          req.pinA,
          req.pinB,
        ),
      });
    }

    // Inspect the 6th hex while 5 pins are held (1 deferred bus-only pin).
    clickedH3Index = sixthHex;
    clickMap();
    const expSixth = next("EXPLAIN_HEX");
    expect(expSixth.h3Index).toBe(sixthHex);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: expSixth.requestId,
      explanation: engine.explainHex(
        expSixth.h3Index,
        expSixth.mode,
        expSixth.trip,
        expSixth.pinA,
        expSixth.pinB,
      ),
    });

    const compareBtnBefore = el(
      ".inspector-card__compare",
    ) as HTMLButtonElement;
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (5)");
    expect(compareBtnBefore.disabled).toBe(true);

    // Uncheck Include buses before BUSES_READY arrives: busOnlyHex is pruned and inspector re-enables.
    const busInput = el(".bus-toggle__input") as HTMLInputElement;
    busInput.click();

    const compareBtnAfter = el(
      ".inspector-card__compare",
    ) as HTMLButtonElement;
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (4)");
    expect(compareBtnAfter.disabled).toBe(false);
    expect(compareBtnAfter.textContent).toBe("+ Compare");
  });

  it("resumes an interrupted comparison refresh within the same revision after dismissing a pending selection with Escape", async () => {
    const thirdH3Index = engine.getStationHex("brixton")!;

    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(null, "", `/?cmp=${h3Index},${secondH3Index}`);
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
    });
    await route("demo", [h3Index, secondH3Index, thirdH3Index]);

    // Resolve only the first pinned area; leave the second pinned area's EXPLAIN_HEX outstanding.
    const cmp1 = next("EXPLAIN_HEX");
    expect(cmp1.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: cmp1.requestId,
      explanation: engine.explainHex(
        cmp1.h3Index,
        cmp1.mode,
        cmp1.trip,
        cmp1.pinA,
        cmp1.pinB,
      ),
    });
    const pendingCmp2 = next("EXPLAIN_HEX");
    expect(pendingCmp2.h3Index).toBe(secondH3Index);

    // Collapse tray first so Escape dismisses the pending selection rather than the tray.
    el(".comparison-toggle").click();
    expect(el("#comparison-tray").hidden).toBe(true);

    // Click third hex C (interrupting pendingCmp2) and press Escape before C's EXPLAIN_HEX resolves.
    clickedH3Index = thirdH3Index;
    clickMap();
    const pendingExplainC = next("EXPLAIN_HEX");
    expect(pendingExplainC.h3Index).toBe(thirdH3Index);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

    // Resolve C's late EXPLAIN_HEX: comparison refresh must resume immediately in the same revision.
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: pendingExplainC.requestId,
      explanation: engine.explainHex(
        pendingExplainC.h3Index,
        pendingExplainC.mode,
        pendingExplainC.trip,
        pendingExplainC.pinA,
        pendingExplainC.pinB,
      ),
    });

    const resumedCmp2 = next("EXPLAIN_HEX");
    expect(resumedCmp2.h3Index).toBe(secondH3Index);
    expect(resumedCmp2.mode).toBe("p90");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: resumedCmp2.requestId,
      explanation: engine.explainHex(
        resumedCmp2.h3Index,
        resumedCmp2.mode,
        resumedCmp2.trip,
        resumedCmp2.pinA,
        resumedCmp2.pinB,
      ),
    });
    expect(requests).toHaveLength(0);

    el(".comparison-toggle").click();
    expect(
      [...document.querySelectorAll(".comparison-col__select")].map(
        (btn) => btn.textContent,
      ),
    ).toEqual(["Hatfield", "Stratford"]);
    const accessCells = [
      ...document.querySelectorAll('tr[data-metric="access"] td'),
    ];
    expect(accessCells[1]?.querySelectorAll(".mode-tag").length).toBeGreaterThan(
      0,
    );
  });

  it("enables Reset on a comparison-only ?cmp= URL and clears ?cmp= when clicked", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(null, "", `/?cmp=${h3Index}`);
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
    });
    await route("demo", [h3Index]);
    const cmpReq = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: cmpReq.requestId,
      explanation: engine.explainHex(
        cmpReq.h3Index,
        cmpReq.mode,
        cmpReq.trip,
        cmpReq.pinA,
        cmpReq.pinB,
      ),
    });

    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);
    expect(window.location.search).toBe(`?cmp=${h3Index}`);

    resetBtn.click();
    expect(window.location.search).toBe("");
    expect(el("#comparison-panel").hidden).toBe(true);
    await route("demo", [h3Index]);
    expect(resetBtn.disabled).toBe(true);
  });

  it("wires tray unpin, Clear all, manual toggle, inspector unpin, and WASM couple-mode direct walk", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
    });
    await route("wasm", [h3Index, secondH3Index]);

    // Pin Hatfield via inspector, then unpin via inspector Pinned button.
    clickedH3Index = h3Index;
    clickMap();
    const exp1 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp1.requestId,
      explanation: engine.explainHex(
        exp1.h3Index,
        exp1.mode,
        exp1.trip,
        exp1.pinA,
        exp1.pinB,
      ),
    });
    el(".inspector-card__compare").click();
    expect(el(".inspector-card__compare").textContent).toBe("\u2713 Compare");
    expect(window.location.search).toContain(`cmp=${h3Index}`);

    // Pressing it again takes the area out of Compare.
    el(".inspector-card__compare").click();
    expect(el(".inspector-card__compare").textContent).toBe("+ Compare");
    expect(el("#comparison-panel").hidden).toBe(true);
    expect(window.location.search).toBe(`?hex=${h3Index}`);

    // Re-pin Hatfield and pin Stratford so tray opens with 2 columns.
    el(".inspector-card__compare").click();
    clickedH3Index = secondH3Index;
    clickMap();
    const exp2 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp2.requestId,
      explanation: engine.explainHex(
        exp2.h3Index,
        exp2.mode,
        exp2.trip,
        exp2.pinA,
        exp2.pinB,
      ),
    });
    el(".inspector-card__compare").click();
    expect(el("#comparison-tray").hidden).toBe(false);
    expect(el(".comparison-toggle").getAttribute("aria-expanded")).toBe("true");

    // Manual collapse and re-expand via the Compare (N/3) pill button.
    el(".comparison-toggle").click();
    expect(el("#comparison-tray").hidden).toBe(true);
    expect(el(".comparison-toggle").getAttribute("aria-expanded")).toBe("false");
    el(".comparison-toggle").click();
    expect(el("#comparison-tray").hidden).toBe(false);
    expect(el(".comparison-toggle").getAttribute("aria-expanded")).toBe("true");

    // Unpin Stratford via tray column x button: updates ?cmp= and open inspector Pin button.
    const removeBtns = [
      ...document.querySelectorAll<HTMLButtonElement>(".comparison-col__remove"),
    ];
    expect(removeBtns).toHaveLength(2);
    removeBtns[1]!.click();
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (1)");
    expect(window.location.search).toBe(`?hex=${secondH3Index}&cmp=${h3Index}`);
    expect(el(".inspector-card__compare").textContent).toBe("+ Compare");

    // Re-pin Stratford, then switch to couple mode with WASM-shaped cells (no pinAMins/pinBMins)
    // and Pin B direct walk to verify fallback sub-line and Access & Modes rendering.
    el(".inspector-card__compare").click();
    chooseOffice("Canary Wharf", "B");
    const coupleIsoReq = next("COMPUTE_ISOCHRONE");
    const coupleIsoRes = engine.computeIsochrone(coupleIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...coupleIsoRes,
        requestId: coupleIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: coupleIsoRes.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map(({ pinAMins: _a, pinBMins: _b, ...wasmCell }) => wasmCell),
      },
    });

    // Selected hex (secondH3Index) explains first, then compared hex (h3Index).
    const coupleExpSel = next("EXPLAIN_HEX");
    expect(coupleExpSel.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: coupleExpSel.requestId,
      explanation: {
        ...engine.explainHex(
          coupleExpSel.h3Index,
          coupleExpSel.mode,
          coupleExpSel.trip,
          coupleExpSel.pinA,
          coupleExpSel.pinB,
        ),
        bestStationName: "Bank",
        walkMins: 22,
        accessMode: "walk",
        pinAStationName: "Farringdon",
        pinAWalkMins: 4,
        pinAAccessMode: "walk",
        legs: [
          {
            routeName: "Metropolitan line",
            mode: "tube",
            fromStop: "Farringdon",
            toStop: "King's Cross St. Pancras",
            durationMins: 3,
            cancelRatePct: 2.0,
            p90DelayMins: 6,
          },
        ],
        pinBStationName: "Bank",
        pinBWalkMins: 22,
        pinBAccessMode: "walk",
        pinBDirectWalkMins: 22,
        pinBLegs: [],
      },
    });

    const coupleExpOther = next("EXPLAIN_HEX");
    expect(coupleExpOther.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: coupleExpOther.requestId,
      explanation: {
        ...engine.explainHex(
          coupleExpOther.h3Index,
          coupleExpOther.mode,
          coupleExpOther.trip,
          coupleExpOther.pinA,
          coupleExpOther.pinB,
        ),
        pinAStationName: "Hatfield",
        pinAWalkMins: 6,
        pinAAccessMode: "walk",
        pinBStationName: "Hatfield",
        pinBWalkMins: 6,
        pinBAccessMode: "walk",
        pinBLegs: [
          {
            routeName: "Great Northern",
            mode: "national_rail",
            fromStop: "Hatfield",
            toStop: "Moorgate",
            durationMins: 32,
            cancelRatePct: 5.0,
            p90DelayMins: 14,
          },
        ],
      },
    });

    const p90Cells = [...document.querySelectorAll('tr[data-metric="p90"] td')];
    expect(p90Cells[0]?.textContent).toContain("Pin A 6m / Pin B 6m access");
    expect(p90Cells[1]?.textContent).toContain(
      "Pin A 4m access / Pin B 22m direct walk",
    );
    const accessCells = [
      ...document.querySelectorAll('tr[data-metric="access"] td'),
    ];
    expect(
      accessCells[1]?.querySelector(".comparison-access-text")?.textContent,
    ).toBe("A: 4m walk \u00b7 B: 22m direct walk");

    // Clear all clears all pins, collapses tray, clears ?cmp=, and updates open inspector Pin button.
    el(".comparison-tray__clear").click();
    expect(el("#comparison-panel").hidden).toBe(true);
    expect(el("#comparison-tray").hidden).toBe(true);
    expect(window.location.search).not.toContain("cmp=");
    expect(el(".inspector-card__compare").textContent).toBe("+ Compare");
  });

  it("restores keyboard focus after inspector compare toggle, tray column select, and tray column remove", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
    });
    await route("demo", [h3Index, secondH3Index]);

    // 1. Inspector Pin/Compare toggle restores focus to .inspector-card__compare.
    clickedH3Index = h3Index;
    clickMap();
    const exp1 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp1.requestId,
      explanation: engine.explainHex(
        exp1.h3Index,
        exp1.mode,
        exp1.trip,
        exp1.pinA,
        exp1.pinB,
      ),
    });
    const compareBtn1 = el(".inspector-card__compare") as HTMLButtonElement;
    compareBtn1.focus();
    compareBtn1.click();
    expect(document.activeElement).toBe(el(".inspector-card__compare"));
    expect(document.activeElement).not.toBe(document.body);

    // Pin second hex so comparison tray opens with two columns.
    clickedH3Index = secondH3Index;
    clickMap();
    const exp2 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp2.requestId,
      explanation: engine.explainHex(
        exp2.h3Index,
        exp2.mode,
        exp2.trip,
        exp2.pinA,
        exp2.pinB,
      ),
    });
    const compareBtn2 = el(".inspector-card__compare") as HTMLButtonElement;
    compareBtn2.focus();
    compareBtn2.click();
    expect(document.activeElement).toBe(el(".inspector-card__compare"));
    expect(el("#comparison-tray").hidden).toBe(false);

    // 2. Activating a focused tray column select button moves focus to .inspector-card__close.
    const selectBtns = [
      ...document.querySelectorAll<HTMLButtonElement>(".comparison-col__select"),
    ];
    selectBtns[0]!.focus();
    selectBtns[0]!.click();
    expect(document.activeElement).toBe(el(".inspector-card__close"));
    expect(document.activeElement).not.toBe(document.body);

    // 3. Activating a focused tray column remove button focuses the next remaining remove button.
    const removeBtns = [
      ...document.querySelectorAll<HTMLButtonElement>(".comparison-col__remove"),
    ];
    removeBtns[0]!.focus();
    removeBtns[0]!.click();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.classList.contains("comparison-col__remove")).toBe(
      true,
    );

    // 4. Removing the final remaining column restores focus cleanly to the open inspector (not body).
    const lastRemove = el(".comparison-col__remove") as HTMLButtonElement;
    lastRemove.focus();
    lastRemove.click();
    expect(el("#comparison-panel").hidden).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    expect(el("#inspector-card").contains(document.activeElement)).toBe(true);
  });

  it("keeps the open rail inspector until its bus details replace it, after the tray", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(null, "", `/?cmp=${h3Index},${secondH3Index}`);
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });

    // Initial rail isochrone: Hatfield = 55 min, Stratford = 49 min.
    const railIsoReq = next("COMPUTE_ISOCHRONE");
    const railIsoRes = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railIsoRes,
        requestId: railIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: railIsoRes.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map((cell) => ({
            ...cell,
            p90Mins: cell.h3Index === h3Index ? 55 : 49,
          })),
      },
    });

    const railExp1 = next("EXPLAIN_HEX");
    expect(railExp1.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railExp1.requestId,
      explanation: {
        ...engine.explainHex(
          railExp1.h3Index,
          railExp1.mode,
          railExp1.trip,
          railExp1.pinA,
          railExp1.pinB,
        ),
        p90Mins: 55,
      },
    });
    const railExp2 = next("EXPLAIN_HEX");
    expect(railExp2.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railExp2.requestId,
      explanation: {
        ...engine.explainHex(
          railExp2.h3Index,
          railExp2.mode,
          railExp2.trip,
          railExp2.pinA,
          railExp2.pinB,
        ),
        p90Mins: 49,
      },
    });

    // Open Hatfield in the inspector using its cached 55 min rail explanation.
    clickedH3Index = h3Index;
    clickMap();
    expect(requests).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#inspector-card").textContent).toContain("55 min");

    // Silent bus refresh installs new 43 min / 38 min bus cells.
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");
    const busIsoRes = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoRes,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoRes.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map((cell) => ({
            ...cell,
            p90Mins: cell.h3Index === h3Index ? 43 : 38,
          })),
      },
    });

    // The tray changes first, a moment before the open details.
    const trayP90Cells = [
      ...document.querySelectorAll('tr[data-metric="p90"] td'),
    ];
    expect(trayP90Cells.map((td) => td.textContent)).toEqual([
      "43 min",
      "38 min",
    ]);
    expect(el("#inspector-card").hidden).toBe(false);

    // Resolve Hatfield's refreshed bus explanation (43 min): inspector and tray agree.
    const busExp1 = next("EXPLAIN_HEX");
    expect(busExp1.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busExp1.requestId,
      explanation: {
        ...engine.explainHex(
          busExp1.h3Index,
          busExp1.mode,
          busExp1.trip,
          busExp1.pinA,
          busExp1.pinB,
        ),
        p90Mins: 43,
      },
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#inspector-card").textContent).toContain("43 min");
    expect(el("#inspector-card").textContent).not.toContain("55 min");

    // Stratford's comparison explanation follows sequentially on the same revision.
    const busExp2 = next("EXPLAIN_HEX");
    expect(busExp2.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busExp2.requestId,
      explanation: {
        ...engine.explainHex(
          busExp2.h3Index,
          busExp2.mode,
          busExp2.trip,
          busExp2.pinA,
          busExp2.pinB,
        ),
        p90Mins: 38,
      },
    });
    expect(requests).toHaveLength(0);
    expect(
      [...document.querySelectorAll('tr[data-metric="p90"] td')].map(
        (td) => td.textContent,
      ),
    ).toEqual(["43 min", "38 min"]);
  });

  it("recomputes instead of mixing revisions when selecting a hex after a failed silent bus refresh", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(null, "", `/?cmp=${h3Index},${secondH3Index}`);
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });

    // Initial rail isochrone: Hatfield = 55 min, Stratford = 49 min.
    const railIsoReq = next("COMPUTE_ISOCHRONE");
    const railIsoRes = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railIsoRes,
        requestId: railIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: railIsoRes.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map((cell) => ({
            ...cell,
            p90Mins: cell.h3Index === h3Index ? 55 : 49,
          })),
      },
    });
    for (const [expectedHex, p90Mins] of [
      [h3Index, 55],
      [secondH3Index, 49],
    ] as const) {
      const req = next("EXPLAIN_HEX");
      expect(req.h3Index).toBe(expectedHex);
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: req.requestId,
        explanation: {
          ...engine.explainHex(
            req.h3Index,
            req.mode,
            req.trip,
            req.pinA,
            req.pinB,
          ),
          p90Mins,
        },
      });
    }

    // Silent bus refresh fails with an error.
    await reply({ type: "BUSES_READY", available: true });
    const failedBusIsoReq = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ERROR",
      requestId: failedBusIsoReq.payload.requestId,
      message: "Bus refresh failed",
    });
    expect(el('[role="alert"]').hidden).toBe(false);
    expect(el('[role="alert"]').textContent).toBe("Bus refresh failed");
    expect(el("#inspector-card").hidden).toBe(true);

    // Selecting Hatfield must trigger a fresh COMPUTE_ISOCHRONE, not an orphaned EXPLAIN_HEX against stale 55/49 cells.
    clickedH3Index = h3Index;
    clickMap();
    const retryIsoReq = next("COMPUTE_ISOCHRONE");
    const retryIsoRes = engine.computeIsochrone(retryIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...retryIsoRes,
        requestId: retryIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: retryIsoRes.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map((cell) => ({
            ...cell,
            p90Mins: cell.h3Index === h3Index ? 31 : 38,
          })),
      },
    });

    const retryExp1 = next("EXPLAIN_HEX");
    expect(retryExp1.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: retryExp1.requestId,
      explanation: {
        ...engine.explainHex(
          retryExp1.h3Index,
          retryExp1.mode,
          retryExp1.trip,
          retryExp1.pinA,
          retryExp1.pinB,
        ),
        p90Mins: 31,
      },
    });
    const retryExp2 = next("EXPLAIN_HEX");
    expect(retryExp2.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: retryExp2.requestId,
      explanation: {
        ...engine.explainHex(
          retryExp2.h3Index,
          retryExp2.mode,
          retryExp2.trip,
          retryExp2.pinA,
          retryExp2.pinB,
        ),
        p90Mins: 38,
      },
    });

    expect(requests).toHaveLength(0);
    expect(el('[role="alert"]').hidden).toBe(true);
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#inspector-card").textContent).toContain("31 min");
    const p90Cells = [...document.querySelectorAll('tr[data-metric="p90"] td')];
    expect(p90Cells.map((td) => td.textContent)).toEqual(["31 min", "38 min"]);
    expect(p90Cells[0]?.classList.contains("is-best")).toBe(true);
    expect(p90Cells[1]?.classList.contains("is-best")).toBe(false);
  });

  it("preserves comparison pins when unchecking Include buses after a failed workplace lookup and recovers on a valid workplace", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(null, "", `/?cmp=${h3Index},${secondH3Index}`);
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });

    // Initial rail isochrone succeeds while buses are still loading.
    await route("wasm", [h3Index, secondH3Index]);
    for (const expectedHex of [h3Index, secondH3Index]) {
      const req = next("EXPLAIN_HEX");
      expect(req.h3Index).toBe(expectedHex);
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: req.requestId,
        explanation: engine.explainHex(
          req.h3Index,
          req.mode,
          req.trip,
          req.pinA,
          req.pinB,
        ),
      });
    }
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (2)");

    // Drop an unsupported workplace pin while buses are loading; lookup fails with empty cells.
    pickOnMap();
    clickMap();
    const failedDropReq = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ERROR",
      requestId: failedDropReq.payload.requestId,
      message: "No station in the snapshot for Pinned location.",
    });
    expect(el('[role="alert"]').hidden).toBe(false);
    expect(features()).toHaveLength(0);

    // Unchecking Include buses must NOT prune ?cmp= pins against the failed lookup's empty cells.
    const busInput = el(".bus-toggle__input") as HTMLInputElement;
    busInput.click();
    expect(window.location.search).toContain(
      `cmp=${h3Index},${secondH3Index}`,
    );
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (2)");
    expect(el("#comparison-panel").hidden).toBe(false);

    // Selecting a valid workplace recovers both pins cleanly.
    chooseOffice("Liverpool Street");
    await route("wasm", [h3Index, secondH3Index]);
    for (const expectedHex of [h3Index, secondH3Index]) {
      const req = next("EXPLAIN_HEX");
      expect(req.h3Index).toBe(expectedHex);
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: req.requestId,
        explanation: engine.explainHex(
          req.h3Index,
          req.mode,
          req.trip,
          req.pinA,
          req.pinB,
        ),
      });
    }

    expect(requests).toHaveLength(0);
    expect(el('[role="alert"]').hidden).toBe(true);
    expect(window.location.search).toContain(
      `cmp=${h3Index},${secondH3Index}`,
    );
    expect(
      [...document.querySelectorAll(".comparison-col__select")].map(
        (btn) => btn.textContent,
      ),
    ).toEqual(["Hatfield", "Stratford"]);
  });

  it("mounts floating top search and quick chips on mobile (<= 768px) with mutual exclusion and Crime disabled when !hasCrime", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    let isMobile = true;
    const changeListeners: Array<() => void> = [];
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 768px)" ? isMobile : false,
      media: query,
      addEventListener: (_event: string, cb: () => void) => {
        if (query === "(max-width: 768px)") changeListeners.push(cb);
      },
      removeEventListener: vi.fn(),
    }));
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCrime: false,
    });
    await route("wasm", [h3Index, secondH3Index]);

    // 1. Search bar is mounted inside the floating mobile top chrome on <= 768px.
    const mobileTopChrome = el(".mobile-top-chrome");
    const mobileSearchSlot = el(".mobile-search-slot");
    expect(mobileTopChrome.hidden).toBe(false);
    expect(mobileSearchSlot.contains(el(".control-panel__search"))).toBe(true);
    expect(el("#control-panel").contains(el(".control-panel__search"))).toBe(
      false,
    );

    // 2. Quick chips reflect state: Crime is disabled when !hasCrime, Compare hidden when 0 pins.
    const filtersChip = el('[data-mobile-chip="filters"]') as HTMLButtonElement;
    const colour = (mode: string) =>
      el(`.map-key [data-overlay-mode="${mode}"]`) as HTMLButtonElement;
    const day = el('select[aria-label="Kind of day"]') as HTMLSelectElement;
    const shortlistChip = el(
      '[data-mobile-chip="shortlist"]',
    ) as HTMLButtonElement;
    const compareChip = el('[data-mobile-chip="compare"]') as HTMLButtonElement;
    expect(el('[data-mobile-chip="transit-lines"]').title).toBe(
      "Show or hide train and tube lines",
    );

    expect(
      [...el(".mobile-quick-chips").children].map((chip) => chip.textContent),
    ).toEqual(["Filters", "Top areas (2)", "Compare (0)", "Train & tube lines"]);
    expect(day.value).toBe("p90");
    expect(colour("commute").classList.contains("is-active")).toBe(true);
    expect(colour("crime").disabled).toBe(true);
    expect(colour("crime").title).toBe(
      "Crime data unavailable in this snapshot",
    );
    expect(compareChip.hidden).toBe(true);
    expect(shortlistChip.textContent).toBe("Top areas (2)");
    expect(
      [filtersChip, shortlistChip, compareChip].map((chip) =>
        chip.getAttribute("aria-controls"),
      ),
    ).toEqual(["control-panel", "shortlist-drawer", "comparison-tray"]);

    // Clicking disabled Crime is a no-op; clicking Rent changes the colours,
    // which are no longer among the filters.
    colour("crime").click();
    expect(colour("commute").classList.contains("is-active")).toBe(true);
    colour("rent").click();
    expect(colour("rent").classList.contains("is-active")).toBe(true);
    expect(colour("commute").classList.contains("is-active")).toBe(false);
    expect(
      filtersChip.querySelector<HTMLElement>(".mobile-chip__dot")?.hidden,
    ).toBe(true);
    colour("commute").click();

    // 3. The day menu switches P90 -> P50 and recomputes isochrone.
    day.value = "p50";
    day.dispatchEvent(new Event("change", { bubbles: true }));
    const { payload: p50Payload } = next("COMPUTE_ISOCHRONE");
    expect(p50Payload.mode).toBe("p50");
    const p50Result = engine.computeIsochrone(p50Payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...p50Result,
        engineSource: "wasm",
        cells: p50Result.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });
    expect(day.value).toBe("p50");
    expect([...day.options].map(({ value }) => value)).toEqual([
      "scheduled",
      "p50",
      "p90",
    ]);

    // 4. Search interaction works from the mobile top search slot and opens bottom Inspector sheet.
    const searchInput = mobileSearchSlot.querySelector<HTMLInputElement>(
      ".search-input",
    )!;
    searchInput.value = "Hatfield";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    mobileSearchSlot
      .querySelector<HTMLButtonElement>(".search-result__main")!
      .click();
    const expReq = next("EXPLAIN_HEX");
    expect(expReq.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: expReq.requestId,
      explanation: engine.explainHex(
        expReq.h3Index,
        expReq.mode,
        expReq.trip,
        expReq.pinA,
        expReq.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(
      document.body.classList.contains("app-shell--mobile-sheet-active"),
    ).toBe(true);

    // Add the open area, so Compare (1) appears cleanly in the top row.
    el(".inspector-card__compare").click();
    expect(compareChip.hidden).toBe(false);
    expect(compareChip.textContent).toBe("Compare (1)");

    // 5. Mutual exclusion: tapping Filters covers Inspector; tapping Top areas closes both; tapping Compare closes Top areas.
    filtersChip.click();
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(true);
    expect(el("#inspector-card").hidden).toBe(false);
    expect(await readStylesCss()).toMatch(
      /\.control-panel--expanded ~ \.inspector-card \{\s*visibility: hidden;/,
    );

    shortlistChip.click();
    expect(el("#inspector-card").hidden).toBe(true);
    expect(el("#shortlist-drawer").hidden).toBe(false);
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(false);
    expect(
      document.body.classList.contains("app-shell--mobile-sheet-active"),
    ).toBe(true);

    compareChip.click();
    expect(el("#comparison-tray").hidden).toBe(false);
    expect(el("#shortlist-drawer").hidden).toBe(true);
    expect(
      document.body.classList.contains("app-shell--mobile-sheet-active"),
    ).toBe(true);

    // Closing Comparison restores the default map view and bottom summary pill.
    compareChip.click();
    expect(el("#comparison-tray").hidden).toBe(true);
    expect(
      document.body.classList.contains("app-shell--mobile-sheet-active"),
    ).toBe(false);

    // 6. Resizing to desktop (> 768px) moves searchContainer cleanly back into #control-panel.
    isMobile = false;
    changeListeners.forEach((cb) => cb());
    expect(el("#control-panel").contains(el(".control-panel__search"))).toBe(
      true,
    );
    expect(mobileSearchSlot.contains(el(".control-panel__search"))).toBe(false);
  });

  it("reconciles simultaneously open desktop overlays to a single mobile sheet when resizing to <= 768px", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    let isMobile = false;
    const changeListeners: Array<() => void> = [];
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 768px)" ? isMobile : false,
      media: query,
      addEventListener: (_event: string, cb: () => void) => {
        if (query === "(max-width: 768px)") changeListeners.push(cb);
      },
      removeEventListener: vi.fn(),
    }));
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
    });
    await route("demo", [h3Index, secondH3Index]);

    // Open Inspector and pin two hexes on desktop so Inspector + Comparison are both open.
    clickedH3Index = h3Index;
    clickMap();
    const exp1 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp1.requestId,
      explanation: engine.explainHex(
        exp1.h3Index,
        exp1.mode,
        exp1.trip,
        exp1.pinA,
        exp1.pinB,
      ),
    });
    el(".inspector-card__compare").click();

    clickedH3Index = secondH3Index;
    clickMap();
    const exp2 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp2.requestId,
      explanation: engine.explainHex(
        exp2.h3Index,
        exp2.mode,
        exp2.trip,
        exp2.pinA,
        exp2.pinB,
      ),
    });
    el(".inspector-card__compare").click();

    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#comparison-tray").hidden).toBe(false);

    // Resize from desktop to mobile: only Comparison remains open; Inspector, Shortlist, and Filters are closed.
    isMobile = true;
    changeListeners.forEach((cb) => cb());

    expect(el("#comparison-tray").hidden).toBe(false);
    expect(el("#inspector-card").hidden).toBe(true);
    expect(el("#shortlist-drawer").hidden).toBe(true);
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(false);
    expect(el(".mobile-search-slot").contains(el(".control-panel__search"))).toBe(
      true,
    );

    // Resize back to desktop, reopen Inspector alongside Comparison, enter map-pick mode,
    // resize to mobile, and cancel map-pick: still only ONE sheet remains open.
    isMobile = false;
    changeListeners.forEach((cb) => cb());

    clickedH3Index = h3Index;
    clickMap();
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#comparison-tray").hidden).toBe(false);

    pickOnMap();
    expect(el(".map-pick-banner").hidden).toBe(false);

    isMobile = true;
    changeListeners.forEach((cb) => cb());
    // Picking hides the comparison for now, so its chip reads as closed.
    const compareChip = el('[data-mobile-chip="compare"]');
    expect(compareChip.getAttribute("aria-expanded")).toBe("false");

    el(".map-pick-banner__cancel").click();
    expect(el(".map-pick-banner").hidden).toBe(true);
    const openSheets = [
      !el("#comparison-tray").hidden,
      !el("#inspector-card").hidden,
      !el("#shortlist-drawer").hidden,
      el("#control-panel").classList.contains("control-panel--expanded"),
    ].filter(Boolean);
    expect(openSheets).toHaveLength(1);
    expect(el("#comparison-tray").hidden).toBe(false);
    expect(el("#inspector-card").hidden).toBe(true);
  });

  it("restores keyboard focus to mobile quick chips and inspector close across mobile sheet actions", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 768px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    port = new TestWorker();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
    });
    await route("demo", [h3Index, secondH3Index]);

    const filtersChip = el('[data-mobile-chip="filters"]') as HTMLButtonElement;
    const compareChip = el('[data-mobile-chip="compare"]') as HTMLButtonElement;
    const shortlistChip = el(
      '[data-mobile-chip="shortlist"]',
    ) as HTMLButtonElement;

    // 1. Closing Shortlist on mobile returns focus to the Top areas quick chip.
    shortlistChip.click();
    expect(el("#shortlist-drawer").hidden).toBe(false);
    const shortlistClose = el(".shortlist-drawer__close") as HTMLButtonElement;
    shortlistClose.focus();
    shortlistClose.click();
    expect(el("#shortlist-drawer").hidden).toBe(true);
    expect(document.activeElement).toBe(shortlistChip);

    // 2. Picking a Shortlist row on mobile moves focus to .inspector-card__close once rendered.
    shortlistChip.click();
    const row = el(".shortlist-row") as HTMLButtonElement;
    row.focus();
    row.click();
    const shortlistExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: shortlistExplain.requestId,
      explanation: engine.explainHex(
        shortlistExplain.h3Index,
        shortlistExplain.mode,
        shortlistExplain.trip,
        shortlistExplain.pinA,
        shortlistExplain.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));

    // Inspecting a hex and pinning it for comparison does NOT activate the Filters dot.
    expect(
      filtersChip.querySelector<HTMLElement>(".mobile-chip__dot")?.hidden,
    ).toBe(true);
    expect(filtersChip.getAttribute("aria-label")).toBe("Filters");

    // Pin the inspected area so Compare chip appears, then open Comparison sheet.
    el(".inspector-card__compare").click();
    expect(compareChip.hidden).toBe(false);
    expect(
      filtersChip.querySelector<HTMLElement>(".mobile-chip__dot")?.hidden,
    ).toBe(true);
    expect(filtersChip.getAttribute("aria-label")).toBe("Filters");
    compareChip.click();
    expect(el("#comparison-tray").hidden).toBe(false);

    // 3. Closing Comparison on mobile returns focus to the Compare quick chip.
    const comparisonClose = el(".comparison-tray__close") as HTMLButtonElement;
    comparisonClose.focus();
    comparisonClose.click();
    expect(el("#comparison-tray").hidden).toBe(true);
    expect(document.activeElement).toBe(compareChip);

    // 4. Clear All in Comparison on mobile hides Compare chip and returns focus to Filters quick chip.
    compareChip.click();
    const clearAllBtn = el(".comparison-tray__clear") as HTMLButtonElement;
    clearAllBtn.focus();
    clearAllBtn.click();
    expect(el("#comparison-panel").hidden).toBe(true);
    expect(compareChip.hidden).toBe(true);
    expect(document.activeElement).toBe(filtersChip);

    // 5. Closing Filters via header close button returns focus to Filters quick chip.
    filtersChip.click();
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(true);
    const filtersClose = el(
      "#control-panel .header-action-btn--close",
    ) as HTMLButtonElement;
    filtersClose.focus();
    filtersClose.click();
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(false);
    expect(document.activeElement).toBe(filtersChip);

    // 6. Closing Inspector via header close button returns focus to Top areas quick chip.
    shortlistChip.click();
    const firstRow = el(".shortlist-row") as HTMLButtonElement;
    firstRow.focus();
    firstRow.click();
    const inspectorCloseExplain = nextExplainIfAsked();
    if (inspectorCloseExplain) {
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: inspectorCloseExplain.requestId,
        explanation: engine.explainHex(
          inspectorCloseExplain.h3Index,
          inspectorCloseExplain.mode,
          inspectorCloseExplain.trip,
          inspectorCloseExplain.pinA,
          inspectorCloseExplain.pinB,
        ),
      });
    }
    expect(el("#inspector-card").hidden).toBe(false);
    const inspectorClose = el(".inspector-card__close") as HTMLButtonElement;
    inspectorClose.focus();
    inspectorClose.click();
    expect(el("#inspector-card").hidden).toBe(true);
    expect(document.activeElement).toBe(shortlistChip);

    // 7. Closing Inspector via Escape while focused inside returns focus to Top areas quick chip.
    shortlistChip.click();
    const secondRow = el(".shortlist-row") as HTMLButtonElement;
    secondRow.focus();
    secondRow.click();
    const inspectorEscapeExplain = nextExplainIfAsked();
    if (inspectorEscapeExplain) {
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: inspectorEscapeExplain.requestId,
        explanation: engine.explainHex(
          inspectorEscapeExplain.h3Index,
          inspectorEscapeExplain.mode,
          inspectorEscapeExplain.trip,
          inspectorEscapeExplain.pinA,
          inspectorEscapeExplain.pinB,
        ),
      });
    }
    expect(el("#inspector-card").hidden).toBe(false);
    const inspectorEscapeFocus = el(
      ".inspector-card__close",
    ) as HTMLButtonElement;
    inspectorEscapeFocus.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(el("#inspector-card").hidden).toBe(true);
    expect(document.activeElement).toBe(shortlistChip);
  });

  it("wires Tube & DLR line overlay and Fragility overlay end-to-end across URL state, map layers, mobile chips, and Reset", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    addLayer.mockClear();
    sourceSetData.clear();
    drawn.length = 0;
    setPaintProperty.mockClear();
    setLayoutProperty.mockClear();
    window.history.replaceState(null, "", "/?overlay=fragility&lines=1");

    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    port = new TestWorker();
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    const demoOverlay = engine.getTransitNetwork();
    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      transitNetwork: demoOverlay,
    });
    await route();
    listeners.get("style.load")?.({});

    // Transit network loaded once from INIT_READY and initially visible per ?lines=1.
    expect(addLayer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "transit-network-lines",
        layout: expect.objectContaining({
          visibility: "visible",
        }),
      }),
    );
    expect(
      sourceSetData.get("transit-network-lines")?.mock.calls.at(-1)?.[0],
    ).toEqual(demoOverlay.lines);
    expect(
      sourceSetData.get("transit-network-stations")?.mock.calls.at(-1)?.[0],
    ).toEqual(demoOverlay.stations);

    const linesInput = el(".transit-lines-toggle__input") as HTMLInputElement;
    const moreColours = el(".map-key__more");
    const mobileLinesChip = el(
      '[data-mobile-chip="transit-lines"]',
    ) as HTMLButtonElement;
    const filtersDot = el(
      '[data-mobile-chip="filters"] .mobile-chip__dot',
    );

    expect(linesInput.checked).toBe(true);
    expect(moreColours.classList.contains("is-active")).toBe(true);
    expect(mobileLinesChip.classList.contains("is-active")).toBe(true);
    expect(filtersDot.hidden).toBe(false);
    expect(el(".map-key__title").textContent).toBe(
      "Minutes a bad day adds",
    );

    // Toggling lines off via mobile chip updates URL, checkbox, and MapLibre visibility.
    setLayoutProperty.mockClear();
    mobileLinesChip.click();
    expect(linesInput.checked).toBe(false);
    expect(mobileLinesChip.classList.contains("is-active")).toBe(false);
    expect(window.location.search).toBe("?overlay=fragility");
    expect(setLayoutProperty).toHaveBeenCalledWith(
      "transit-network-lines",
      "visibility",
      "none",
    );

    // Toggling lines back on via the desktop checkbox updates URL, mobile chip, and MapLibre visibility.
    setLayoutProperty.mockClear();
    linesInput.click();
    expect(linesInput.checked).toBe(true);
    expect(mobileLinesChip.classList.contains("is-active")).toBe(true);
    expect(window.location.search).toBe("?overlay=fragility&lines=1");
    expect(setLayoutProperty).toHaveBeenCalledWith(
      "transit-network-lines",
      "visibility",
      "visible",
    );

    // Reset while showTransitLines is true restores both overlayMode and showTransitLines to defaults.
    setLayoutProperty.mockClear();
    el(".header-action-btn--reset").click();
    await route();
    expect(window.location.search).toBe("");
    expect(linesInput.checked).toBe(false);
    expect(mobileLinesChip.classList.contains("is-active")).toBe(false);
    expect(moreColours.classList.contains("is-active")).toBe(false);
    expect(filtersDot.hidden).toBe(true);
    expect(setLayoutProperty).toHaveBeenCalledWith(
      "transit-network-lines",
      "visibility",
      "none",
    );
  });

  it("renders neighbourhood details, quick trips, and live-updated listing links in the inspector", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    clickedH3Index = h3Index;
    window.history.replaceState(null, "", "/");

    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    port = new TestWorker();
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    const initReq = next("INIT");
    const areaFigures = {
      h3Indexes: [h3Index, "a", "b"],
      schoolWalkMins: { good_any: Uint8Array.of(3, 30, 30) },
    };
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      areaFigures,
    });
    await route("wasm");
    listeners.get("style.load")?.({});

    clickMap();
    const q = next("EXPLAIN_HEX");
    const explanation = engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation,
    });

    const { crime } = explanation;
    const sentence = describeArea(areaFigures, q.h3Index, "good_any", crime);
    expect(sentence).not.toBe("");
    expect(el(".area-answer__stands-out").textContent).toBe(`${sentence}.`);
    expect(el(".inspector-card__area").textContent).toContain("AL10");
    expect(el(".inspector-tax").textContent).toContain("Council Tax (Band D)");
    // Hatfield is outside the fare zones, but its trains take contactless.
    const cost = el('[data-section="cost"] > summary').textContent;
    expect(cost).toMatch(/^Monthly costRent .*Travel up to \u00a3476\.67$/);
    expect(el(".inspector-neighbourhood").textContent).toContain("Amenities");
    expect(el('[data-section="environment"]').textContent).toContain("Gigabit");
    expect(el(".inspector-quick-trips").textContent).toContain("Soho");
    expect(el(".inspector-quick-trips").textContent).toContain("Heathrow");

    // Pin the area and expand the comparison tray so both listing surfaces are live.
    el(".inspector-card__compare").click();
    el(".comparison-toggle").click();
    expect(el("#comparison-tray").hidden).toBe(false);

    const zooplaLink = () =>
      Array.from(
        document.querySelectorAll<HTMLAnchorElement>(".listing-pill"),
      ).find((a) => a.textContent === "Zoopla")!;
    const comparisonZooplaLink = () =>
      Array.from(
        document.querySelectorAll<HTMLAnchorElement>(".comparison-listing-link"),
      ).find((a) => a.textContent === "Zoopla")!;

    // Default maxRentGbp is 4000 (uncapped), so price_max is omitted.
    expect(zooplaLink().href).toBe(
      "https://www.zoopla.co.uk/to-rent/property/al10/?beds_min=1&beds_max=1",
    );
    expect(comparisonZooplaLink().href).toBe(
      "https://www.zoopla.co.uk/to-rent/property/al10/?beds_min=1&beds_max=1",
    );

    // Lowering the rent slider updates both the inspector and comparison tray Zoopla links live.
    const rentSlider = el("#rent-slider") as HTMLInputElement;
    moveSlider(rentSlider, 2100);
    expect(zooplaLink().href).toBe(
      "https://www.zoopla.co.uk/to-rent/property/al10/?beds_min=1&beds_max=1&price_max=2100",
    );
    expect(comparisonZooplaLink().href).toBe(
      "https://www.zoopla.co.uk/to-rent/property/al10/?beds_min=1&beds_max=1&price_max=2100",
    );
  });

  it("wires Cheapest sort and Max crime filter across URL state, hexagon properties, reachability summary, mobile Filters dot, and Reset", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    window.history.replaceState(null, "", "/?maxCrime=80&sort=rent");

    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    port = new TestWorker();
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      hasCrime: true,
    });
    const isoReq = next("COMPUTE_ISOCHRONE");
    const full = engine.computeIsochrone(isoReq.payload);
    const lowCrimeHex = full.cells[0]!;
    const highCrimeHex = full.cells[1]!;
    const customCells = [
      {
        ...lowCrimeHex,
        p90Mins: 28,
        scheduledMins: 24,
        medianRent1BedGbp: 1600,
        crimeRatePer1k: 45,
        bestStationId: "safe_station",
        bestStationName: "Safe Station",
      },
      {
        ...highCrimeHex,
        p90Mins: 20,
        scheduledMins: 18,
        medianRent1BedGbp: 1500,
        crimeRatePer1k: 120,
        bestStationId: "high_crime_station",
        bestStationName: "High Crime Station",
      },
    ];
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: { ...full, cells: customCells },
    });
    listeners.get("style.load")?.({});

    const cheapestBtn = el('[data-shortlist-sort="rent"]') as HTMLButtonElement;
    const crime80Btn = el('[data-max-crime="80"]') as HTMLButtonElement;
    const crimeAnyBtn = el('[data-max-crime="any"]') as HTMLButtonElement;
    const filtersDot = el(".mobile-chip__dot");
    const shortlistChip = el('[data-mobile-chip="shortlist"]');

    // Booted from ?maxCrime=80&sort=rent: active buttons, filtered map/summary/shortlist, and mobile Filters dot.
    expect(window.location.search).toBe("?maxCrime=80&sort=rent");
    expect(cheapestBtn.getAttribute("aria-pressed")).toBe("true");
    expect(crime80Btn.getAttribute("aria-pressed")).toBe("true");
    expect(filtersDot.hidden).toBe(false);
    expect(el('[data-mobile-chip="filters"]').getAttribute("aria-label")).toBe(
      "Filters (active)",
    );
    expect(shortlistChip.textContent).toBe("Top areas (1)");
    expect(el(".reach-stat__value").textContent).toBe("1");

    // Hexagon properties say that only the low-crime hex fits.
    expect(features().map((f) => f.fits)).toEqual([
      true,
      false,
    ]);

    // Clearing Max crime to Any updates URL, hexagon properties, reachability count, shortlist count, and mobile Filters dot.
    crimeAnyBtn.click();
    expect(window.location.search).toBe("?sort=rent");
    expect(filtersDot.hidden).toBe(true);
    expect(shortlistChip.textContent).toBe("Top areas (2)");
    expect(el(".reach-stat__value").textContent).toBe("2");
    expect(features().map((f) => f.fits)).toEqual([
      true,
      true,
    ]);

    // Re-applying <=80 and clicking Reset restores defaults for both maxCrime and sort.
    crime80Btn.click();
    expect(window.location.search).toBe("?maxCrime=80&sort=rent");
    expect(filtersDot.hidden).toBe(false);

    el(".header-action-btn--reset").click();
    const resetIso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: { ...full, requestId: resetIso.payload.requestId, cells: customCells },
    });
    expect(window.location.search).toBe("");
    expect(cheapestBtn.getAttribute("aria-pressed")).toBe("false");
    expect(el('[data-shortlist-sort="best"]').getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(crimeAnyBtn.getAttribute("aria-pressed")).toBe("true");
    expect(filtersDot.hidden).toBe(true);
    expect(el(".reach-stat__value").textContent).toBe("2");
  });

  it("ignores ?maxCrime and hides Max crime controls when INIT_READY reports hasCrime: false", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    window.history.replaceState(null, "", "/?maxCrime=80&sort=rent");

    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    port = new TestWorker();
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCrime: false,
    });
    const isoReq = next("COMPUTE_ISOCHRONE");
    const full = engine.computeIsochrone(isoReq.payload);
    const cellsNoCrime = full.cells.slice(0, 2).map((c, idx) => ({
      ...c,
      p90Mins: 25 + idx * 5,
      scheduledMins: 20 + idx * 5,
      crimeRatePer1k: 0,
      bestStationId: `st_${idx}`,
      bestStationName: `Station ${idx}`,
    }));
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: { ...full, engineSource: "wasm", cells: cellsNoCrime },
    });

    // maxCrime is dropped from URL while sort=rent persists; crime filter row is hidden and hexes remain visible.
    expect(window.location.search).toBe("?sort=rent");
    expect(el(".shortlist-crime-filter").hidden).toBe(true);
    expect(el(".mobile-chip__dot").hidden).toBe(true);
    expect(el(".reach-stat__value").textContent).toBe("2");
    expect(el('[data-mobile-chip="shortlist"]').textContent).toBe(
      "Top areas (2)",
    );
  });

  it("wires ShortlistPanel sort clicks to URL state, Reset, and survives subsequent filter updates", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    window.history.replaceState(null, "", "/");

    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    port = new TestWorker();
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );

    await import("../src/main");
    rememberNothing();
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
    });
    await route();
    listeners.get("style.load")?.({});

    const bestBtn = el('[data-shortlist-sort="best"]') as HTMLButtonElement;
    const cheapestBtn = el('[data-shortlist-sort="rent"]') as HTMLButtonElement;
    const fastestBtn = el(
      '[data-shortlist-sort="commute"]',
    ) as HTMLButtonElement;
    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    const cutoffSlider = el("#cutoff-slider") as HTMLInputElement;
    const rentSlider = el("#rent-slider") as HTMLInputElement;

    expect(window.location.search).toBe("?a=kings_cross");
    expect(resetBtn.disabled).toBe(true);
    expect(bestBtn.getAttribute("aria-pressed")).toBe("true");

    // Clicking Cheapest updates URL, enables Reset on a sort-only change, and survives a rent filter update.
    cheapestBtn.click();
    expect(window.location.search).toBe("?sort=rent");
    expect(resetBtn.disabled).toBe(false);
    expect(cheapestBtn.getAttribute("aria-pressed")).toBe("true");

    moveSlider(rentSlider, 2100);
    expect(window.location.search).toBe("?rent=2100&sort=rent");
    expect(cheapestBtn.getAttribute("aria-pressed")).toBe("true");

    moveSlider(rentSlider, 4000);
    expect(window.location.search).toBe("?sort=rent");
    expect(resetBtn.disabled).toBe(false);

    // Clicking Fastest updates URL, keeps Reset enabled on a sort-only change, and survives a cutoff filter update.
    fastestBtn.click();
    expect(window.location.search).toBe("?sort=commute");
    expect(resetBtn.disabled).toBe(false);
    expect(fastestBtn.getAttribute("aria-pressed")).toBe("true");

    moveSlider(cutoffSlider, 45);
    expect(window.location.search).toBe("?cutoff=45&sort=commute");
    expect(fastestBtn.getAttribute("aria-pressed")).toBe("true");

    moveSlider(cutoffSlider, 60);
    expect(window.location.search).toBe("?sort=commute");
    expect(resetBtn.disabled).toBe(false);

    // Clicking Best match omits sort from the URL and disables Reset once all state is back at defaults.
    bestBtn.click();
    expect(window.location.search).toBe("?a=kings_cross");
    expect(bestBtn.getAttribute("aria-pressed")).toBe("true");
    expect(resetBtn.disabled).toBe(true);
  });
});

describe("live TfL disruption status integration", () => {
  const sampleTflPayload = [
    {
      id: "northern",
      name: "Northern",
      modeName: "tube",
      lineStatuses: [
        {
          statusSeverity: 6,
          statusSeverityDescription: "Severe Delays",
          reason: "Northern Line: Signal failure at Camden Town.",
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
  ];

  const sampleTransitNetwork = {
    lines: {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          properties: {
            lineName: "Northern",
            mode: "tube" as const,
            color: "#000000",
          },
          geometry: {
            type: "LineString" as const,
            coordinates: [
              [-0.142, 51.539],
              [-0.133, 51.528],
            ] as const,
          },
        },
        {
          type: "Feature" as const,
          properties: {
            lineName: "DLR",
            mode: "dlr" as const,
            color: "#00A4A7",
          },
          geometry: {
            type: "LineString" as const,
            coordinates: [
              [-0.056, 51.511],
              [-0.088, 51.513],
            ] as const,
          },
        },
        {
          type: "Feature" as const,
          properties: {
            lineName: "Victoria",
            mode: "tube" as const,
            color: "#0098D4",
          },
          geometry: {
            type: "LineString" as const,
            coordinates: [
              [-0.1238, 51.5308],
              [-0.1415, 51.5152],
            ] as const,
          },
        },
      ],
    },
    stations: {
      type: "FeatureCollection" as const,
      features: [],
    },
  };

  async function flushMicrotasks(turns = 6): Promise<void> {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    clickedH3Index = h3Index;
    addLayer.mockClear();
    sourceSetData.clear();
    drawn.length = 0;
    setFilter.mockClear();
    setPaintProperty.mockClear();
    setLayoutProperty.mockClear();
    easeTo.mockClear();
    port = new TestWorker();
    vi.spyOn(window, "addEventListener");
    document.body.innerHTML =
      '<main class="app-shell"><div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside></main>';
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );
  });

  afterEach(() => {
    window.dispatchEvent(new Event("pagehide"));
    const target: EventTarget = window;
    for (const [type, listener] of vi.mocked(target.addEventListener).mock
      .calls) {
      if (type === "keydown" || type === "pagehide") {
        target.removeEventListener(type, listener);
      }
    }
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("skips live TfL status fetches completely in demo mode", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(sampleTflPayload)));
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
    });
    await route("demo");
    await flushMicrotasks();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(el(".tfl-status").hidden).toBe(true);
  });

  it("fetches on WASM INIT_READY, handles popover open/close/Escape focus restoration, and renders Inspector leg badges", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(sampleTflPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      transitNetwork: sampleTransitNetwork,
    });
    await route("wasm", [h3Index], ["Tube", "DLR"]);
    listeners.get("style.load")?.({});
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const statusRoot = el(".tfl-status");
    const toggleBtn = el(".tfl-status__toggle") as HTMLButtonElement;
    const popover = el(".tfl-status__popover");
    const covToggle = el(".coverage-badge__toggle") as HTMLButtonElement;
    const covPopover = el(".coverage-badge__popover");
    const shortlistToggle = el(".shortlist-toggle") as HTMLButtonElement;
    const shortlistDrawer = el("#shortlist-drawer");
    const mobileSheetToggle = el(
      ".control-panel__mobile-toggle",
    ) as HTMLButtonElement;
    expect(statusRoot.hidden).toBe(false);
    expect(toggleBtn.textContent).toBe("TfL Live: 2 disrupted");
    expect(el(".tfl-status__dot--severe")).not.toBeNull();
    expect(popover.hidden).toBe(true);

    // Map transit-network-lines GeoJSON source receives liveSeverity.
    const enrichedLines = sourceSetData
      .get("transit-network-lines")
      ?.mock.calls.at(-1)?.[0] as {
      features: Array<{ properties: Record<string, unknown> }>;
    };
    expect(enrichedLines.features[0]?.properties).toMatchObject({
      lineName: "Northern",
      liveSeverity: "severe",
    });
    expect(enrichedLines.features[0]?.properties.liveStatus).toBeUndefined();
    expect(enrichedLines.features[1]?.properties).toMatchObject({
      lineName: "DLR",
      liveSeverity: "minor",
    });
    expect(enrichedLines.features[1]?.properties.liveStatus).toBeUndefined();
    expect(enrichedLines.features[2]?.properties).toMatchObject({
      lineName: "Victoria",
      liveSeverity: "good",
    });
    expect(enrichedLines.features[2]?.properties.liveStatus).toBeUndefined();

    // Clicking opens popover and mutually dismisses CoverageBadge popover.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(popover.textContent).toContain("Northern");
    expect(popover.textContent).toContain("Severe Delays");
    expect(popover.textContent).toContain("Signal failure at Camden Town.");
    expect(popover.textContent).toContain("Updated ");

    covToggle.click();
    expect(popover.hidden).toBe(true);
    expect(covPopover.hidden).toBe(false);

    toggleBtn.click();
    expect(covPopover.hidden).toBe(true);
    expect(popover.hidden).toBe(false);

    // Opening TfL popover collapses an open shortlist drawer and mobile filters sheet.
    shortlistToggle.click();
    expect(shortlistDrawer.hidden).toBe(false);
    expect(popover.hidden).toBe(true);
    toggleBtn.click();
    expect(shortlistDrawer.hidden).toBe(true);
    expect(popover.hidden).toBe(false);

    mobileSheetToggle.click();
    expect(el("#control-panel").classList.contains("control-panel--expanded")).toBe(
      true,
    );
    expect(popover.hidden).toBe(true);
    toggleBtn.click();
    expect(el("#control-panel").classList.contains("control-panel--expanded")).toBe(
      false,
    );
    expect(popover.hidden).toBe(false);

    // Escape closes popover and restores focus to pill without bubbling.
    const refreshBtn = el(".tfl-status__refresh") as HTMLButtonElement;
    refreshBtn.focus();
    refreshBtn.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(popover.hidden).toBe(true);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggleBtn);

    // Outside click closes popover.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    document.body.click();
    expect(popover.hidden).toBe(true);

    vi.advanceTimersByTime(30_000);
    // Clicking Refresh triggers another TfL status fetch.
    toggleBtn.click();
    refreshBtn.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    document.body.click();

    // Selecting a hex renders live badges on disrupted legs and omits them on Good Service legs.
    clickMap();
    const explainReq = next("EXPLAIN_HEX");
    const baseExp = engine.explainHex(
      explainReq.h3Index,
      explainReq.mode,
      explainReq.trip,
      explainReq.pinA,
      explainReq.pinB,
    );
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: {
        ...baseExp,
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
            cancelRatePct: 1.5,
            p90DelayMins: 4,
          },
        ],
      },
    });

    const legBadges = Array.from(
      document.querySelectorAll<HTMLElement>(".leg-live-badge"),
    );
    expect(legBadges).toHaveLength(2);
    expect(legBadges[0]?.textContent).toBe("Severe Delays");
    expect(legBadges[0]?.classList.contains("leg-live-badge--severe")).toBe(
      true,
    );
    expect(legBadges[0]?.title).toBe(
      "Northern Line: Signal failure at Camden Town.",
    );
    expect(legBadges[1]?.textContent).toBe("Minor Delays");
    expect(legBadges[1]?.classList.contains("leg-live-badge--minor")).toBe(
      true,
    );
    expect(legBadges[1]?.title).toBe(
      "DLR: Minor delays between Bank and Lewisham.",
    );

    // Escape closes an open TfL popover first without closing the Inspector card.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    toggleBtn.focus();
    toggleBtn.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(popover.hidden).toBe(true);
    expect(document.activeElement).toBe(toggleBtn);
    expect(el("#inspector-card").hidden).toBe(false);
  });

  it("degrades silently on fetch network failure, HTTP 500, and malformed JSON", async () => {
    const failureCases: Array<() => Promise<Response>> = [
      async () => {
        throw new TypeError("Offline");
      },
      async () => new Response("Internal Server Error", { status: 500 }),
      async () => new Response("{bad-json", { status: 200 }),
      async () =>
        new Response(JSON.stringify({ not: "an array" }), { status: 200 }),
    ];

    for (const impl of failureCases) {
      vi.resetModules();
      requests.length = 0;
      listeners.clear();
      onceListeners.clear();
      document.body.innerHTML =
        '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
      port = new TestWorker();
      vi.stubGlobal(
        "Worker",
        class {
          constructor() {
            return port;
          }
        },
      );
      const fetchMock = vi.fn(impl);
      vi.stubGlobal("fetch", fetchMock);

      await import("../src/main");
      const initReq = next("INIT");
      await reply({
        type: "INIT_READY",
        requestId: initReq.requestId,
        engineSource: "wasm",
      });
      await route("wasm");
      await flushMicrotasks();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(el(".tfl-status").hidden).toBe(true);
      expect(el(".pill--status").hidden).toBe(true);
      expect(el(".reach-stat__value").textContent).toBe("1");

      window.dispatchEvent(new Event("pagehide"));
    }
  });

  it("clears stale pill, inspector badges, and map live statuses when a later refresh fails", async () => {
    let shouldFail = false;
    const fetchMock = vi.fn(async () => {
      if (shouldFail) {
        return new Response("Internal Server Error", { status: 500 });
      }
      return new Response(JSON.stringify(sampleTflPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      transitNetwork: sampleTransitNetwork,
    });
    await route("wasm", [h3Index], ["Tube", "DLR"]);
    listeners.get("style.load")?.({});
    await flushMicrotasks();

    // Open inspector with a disrupted leg and verify live status is active everywhere.
    clickMap();
    const explainReq = next("EXPLAIN_HEX");
    const baseExp = engine.explainHex(
      explainReq.h3Index,
      explainReq.mode,
      explainReq.trip,
      explainReq.pinA,
      explainReq.pinB,
    );
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: {
        ...baseExp,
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
        ],
      },
    });

    expect(el(".tfl-status").hidden).toBe(false);
    expect(document.querySelectorAll(".leg-live-badge")).toHaveLength(1);
    const beforeLines = sourceSetData
      .get("transit-network-lines")
      ?.mock.calls.at(-1)?.[0] as {
      features: Array<{ properties: Record<string, unknown> }>;
    };
    expect(beforeLines.features[0]?.properties.liveSeverity).toBe("severe");

    vi.advanceTimersByTime(30_000);
    // Failing refresh clears stale status across pill, open inspector, and map lines.
    shouldFail = true;
    (el(".tfl-status__toggle") as HTMLButtonElement).click();
    (el(".tfl-status__refresh") as HTMLButtonElement).click();
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(el(".tfl-status").hidden).toBe(true);
    expect(el(".tfl-status__popover").hidden).toBe(true);
    expect(document.querySelectorAll(".leg-live-badge")).toHaveLength(0);
    const clearedLines = sourceSetData
      .get("transit-network-lines")
      ?.mock.calls.at(-1)?.[0] as {
      features: Array<{ properties: Record<string, unknown> }>;
    };
    expect(clearedLines.features[0]?.properties.liveSeverity).toBeUndefined();
  });

  it("preserves TfL status poller across bfcache pagehide and disposes on true unload", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(sampleTflPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
    });
    await route("wasm");
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Persisted pagehide (bfcache) must not dispose the poller.
    const persistedPageHide = new Event("pagehide");
    Object.defineProperty(persistedPageHide, "persisted", { value: true });
    window.dispatchEvent(persistedPageHide);

    const toggleBtn = el(".tfl-status__toggle") as HTMLButtonElement;
    const refreshBtn = el(".tfl-status__refresh") as HTMLButtonElement;
    vi.advanceTimersByTime(30_000);
    toggleBtn.click();
    refreshBtn.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // A later non-persisted pagehide disposes cleanly.
    window.dispatchEvent(new Event("pagehide"));
    refreshBtn.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(document.querySelector(".tfl-status")).toBeNull();
  });

  it("updates open Inspector leg badges in place across background polls without resetting focus or scroll", async () => {
    vi.useFakeTimers();

    const allGoodPayload = [
      {
        id: "northern",
        name: "Northern",
        modeName: "tube",
        lineStatuses: [
          {
            statusSeverity: 10,
            statusSeverityDescription: "Good Service",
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
    ];
    const minorPayload = [
      {
        id: "northern",
        name: "Northern",
        modeName: "tube",
        lineStatuses: [
          {
            statusSeverity: 9,
            statusSeverityDescription: "Minor Delays",
            reason: "Northern Line: Minor delays on Bank branch.",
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
    ];

    let activeResponse: () => Response = () =>
      new Response(JSON.stringify(allGoodPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const fetchMock = vi.fn(async () => activeResponse());
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      transitNetwork: sampleTransitNetwork,
    });
    await route("wasm", [h3Index], ["Tube", "DLR"]);
    listeners.get("style.load")?.({});
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Open an area Inspector with Northern and DLR legs.
    clickMap();
    const explainReq = next("EXPLAIN_HEX");
    const baseExp = engine.explainHex(
      explainReq.h3Index,
      explainReq.mode,
      explainReq.trip,
      explainReq.pinA,
      explainReq.pinB,
    );
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: {
        ...baseExp,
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
            cancelRatePct: 1.5,
            p90DelayMins: 4,
          },
        ],
      },
    });

    const closeBtn = el(".inspector-card__close") as HTMLButtonElement;
    const inspectorBody = el(".inspector-card__body");
    closeBtn.focus();
    inspectorBody.scrollTop = 150;
    expect(document.activeElement).toBe(closeBtn);
    expect(document.querySelectorAll(".leg-live-badge")).toHaveLength(0);

    // 1. Background poll returning an unchanged Good Service payload keeps focus and scroll intact.
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(closeBtn);
    expect(el(".inspector-card__body")).toBe(inspectorBody);
    expect(inspectorBody.scrollTop).toBe(150);
    expect(document.querySelectorAll(".leg-live-badge")).toHaveLength(0);

    // 2. Background poll introducing a minor disruption inserts the badge in place.
    activeResponse = () =>
      new Response(JSON.stringify(minorPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(document.activeElement).toBe(closeBtn);
    expect(inspectorBody.scrollTop).toBe(150);
    const minorBadges = Array.from(
      document.querySelectorAll<HTMLElement>(".leg-live-badge"),
    );
    expect(minorBadges).toHaveLength(1);
    expect(minorBadges[0]?.textContent).toBe("Minor Delays");
    expect(minorBadges[0]?.classList.contains("leg-live-badge--minor")).toBe(
      true,
    );
    expect(minorBadges[0]?.title).toBe(
      "Northern Line: Minor delays on Bank branch.",
    );

    // 3. Background poll returning an unchanged disrupted payload keeps focus, scroll, and badge node.
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(document.activeElement).toBe(closeBtn);
    expect(inspectorBody.scrollTop).toBe(150);
    expect(document.querySelector(".leg-live-badge")).toBe(minorBadges[0]);

    // 4. Background poll escalating Northern and disrupting DLR updates/inserts badges in place.
    activeResponse = () =>
      new Response(JSON.stringify(sampleTflPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(document.activeElement).toBe(closeBtn);
    expect(inspectorBody.scrollTop).toBe(150);
    const escalatedBadges = Array.from(
      document.querySelectorAll<HTMLElement>(".leg-live-badge"),
    );
    expect(escalatedBadges).toHaveLength(2);
    expect(escalatedBadges[0]).toBe(minorBadges[0]);
    expect(escalatedBadges[0]?.textContent).toBe("Severe Delays");
    expect(
      escalatedBadges[0]?.classList.contains("leg-live-badge--severe"),
    ).toBe(true);
    expect(escalatedBadges[1]?.textContent).toBe("Minor Delays");
    expect(
      escalatedBadges[1]?.classList.contains("leg-live-badge--minor"),
    ).toBe(true);

    // 5. Background poll returning an error clears badges in place without touching focus or scroll.
    activeResponse = () => new Response("Internal Server Error", { status: 500 });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(document.activeElement).toBe(closeBtn);
    expect(inspectorBody.scrollTop).toBe(150);
    expect(document.querySelectorAll(".leg-live-badge")).toHaveLength(0);
  });

  it("preserves keyboard focus on the TfL status Refresh button while loading", async () => {
    let resolveSecondFetch: ((res: Response) => void) | null = null;
    let callCount = 0;
    const fetchMock = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve(
          new Response(JSON.stringify(sampleTflPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return new Promise<Response>((resolve) => {
        resolveSecondFetch = resolve;
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
    });
    await route("wasm");
    await flushMicrotasks();

    const toggleBtn = el(".tfl-status__toggle") as HTMLButtonElement;
    const refreshBtn = el(".tfl-status__refresh") as HTMLButtonElement;
    toggleBtn.click();
    refreshBtn.focus();
    expect(document.activeElement).toBe(refreshBtn);

    vi.advanceTimersByTime(30_000);
    refreshBtn.click();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(refreshBtn.disabled).toBe(false);
    expect(refreshBtn.getAttribute("aria-disabled")).toBe("true");
    expect(refreshBtn.textContent).toBe("Refreshing...");
    expect(document.activeElement).toBe(refreshBtn);

    // Clicking again while loading is ignored and keeps focus on Refresh.
    refreshBtn.click();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(refreshBtn);

    resolveSecondFetch!(
      new Response(JSON.stringify(sampleTflPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await flushMicrotasks();

    vi.advanceTimersByTime(30_000);
    expect(refreshBtn.disabled).toBe(false);
    expect(refreshBtn.getAttribute("aria-disabled")).toBe("false");
    expect(refreshBtn.textContent).toBe("Refresh");
    expect(document.activeElement).toBe(refreshBtn);
  });

  it("hides the TfL status pill during map-pick and toggles app-shell--inspector-open when selecting an area", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(sampleTflPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      transitNetwork: sampleTransitNetwork,
    });
    await route("wasm", [h3Index], ["Tube", "DLR"]);
    listeners.get("style.load")?.({});
    await flushMicrotasks();

    const appShell = el(".app-shell");
    const statusRoot = el(".tfl-status");
    expect(statusRoot.hidden).toBe(false);
    expect(appShell.classList.contains("app-shell--inspector-open")).toBe(
      false,
    );

    // Entering map-pick hides the TfL status pill.
    pickOnMap();
    expect(el(".map-pick-banner").hidden).toBe(false);
    expect(statusRoot.hidden).toBe(true);

    // Cancelling map-pick restores the TfL status pill.
    el(".map-pick-banner__cancel").click();
    expect(el(".map-pick-banner").hidden).toBe(true);
    expect(statusRoot.hidden).toBe(false);

    // Selecting an area adds app-shell--inspector-open to .app-shell.
    clickMap();
    const explainReq = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: engine.explainHex(
        explainReq.h3Index,
        explainReq.mode,
        explainReq.trip,
        explainReq.pinA,
        explainReq.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(appShell.classList.contains("app-shell--inspector-open")).toBe(true);
    expect(statusRoot.hidden).toBe(false);

    // Closing the inspector removes app-shell--inspector-open.
    el(".inspector-card__close").click();
    expect(el("#inspector-card").hidden).toBe(true);
    expect(appShell.classList.contains("app-shell--inspector-open")).toBe(
      false,
    );
  });

  it("dismisses an open Inspector sheet on mobile when opening the TfL status popover", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 768px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(sampleTflPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      transitNetwork: sampleTransitNetwork,
    });
    await route("wasm", [h3Index], ["Tube", "DLR"]);
    listeners.get("style.load")?.({});
    await flushMicrotasks();

    // Open the Inspector bottom sheet on mobile.
    clickMap();
    const explainReq = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: engine.explainHex(
        explainReq.h3Index,
        explainReq.mode,
        explainReq.trip,
        explainReq.pinA,
        explainReq.pinB,
      ),
    });

    const appShell = el(".app-shell");
    const inspectorCardEl = el("#inspector-card");
    const toggleBtn = el(".tfl-status__toggle") as HTMLButtonElement;
    const popover = el(".tfl-status__popover");
    expect(inspectorCardEl.hidden).toBe(false);
    expect(appShell.classList.contains("app-shell--inspector-open")).toBe(true);
    expect(appShell.classList.contains("app-shell--mobile-sheet-active")).toBe(
      true,
    );

    // Opening the TfL popover on mobile dismisses the Inspector bottom sheet cleanly.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(inspectorCardEl.hidden).toBe(true);
    expect(routeLines()?.features).toEqual([]);
    expect(appShell.classList.contains("app-shell--inspector-open")).toBe(
      false,
    );
    expect(appShell.classList.contains("app-shell--mobile-sheet-active")).toBe(
      false,
    );
  });
});

describe("Best match weights, export, and saved searches integration", () => {
  beforeEach(() => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    clickedH3Index = h3Index;
    addLayer.mockClear();
    sourceSetData.clear();
    drawn.length = 0;
    setFilter.mockClear();
    setPaintProperty.mockClear();
    setLayoutProperty.mockClear();
    easeTo.mockClear();
    port = new TestWorker();
    vi.spyOn(window, "addEventListener");
    window.localStorage.removeItem("lcm.savedSearches.v1");
    document.body.innerHTML =
      '<main class="app-shell"><div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside></main>';
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Offline in unit test");
      }),
    );
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          return port;
        }
      },
    );
  });

  afterEach(() => {
    window.dispatchEvent(new Event("pagehide"));
    const target: EventTarget = window;
    for (const [type, listener] of vi.mocked(target.addEventListener).mock
      .calls) {
      if (type === "keydown") target.removeEventListener(type, listener);
    }
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("gives nearby stations one row once the worker says which they are", async () => {
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId,
      engineSource: "wasm",
      extrasLoading: true,
    });
    const near = ["barking", "stratford", "ilford", "whitechapel"];
    const { payload } = next("COMPUTE_ISOCHRONE");
    const result = engine.computeIsochrone(payload);
    const cells = result.cells.filter(({ h3Index: id }) =>
      near.some((station) => engine.getStationHex(station) === id),
    );
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: { ...result, engineSource: "wasm", cells },
    });
    await reply({
      type: "EXTRAS_READY",
      extras: {
        nearStations: {
          byStation: new Map(near.map((station) => [station, new Set(near)])),
          southBank: new Set(),
        },
      },
      crimeRates: new Map(),
    });
    el(".shortlist-toggle").click();
    expect(document.querySelectorAll(".shortlist-row")).toHaveLength(1);
    expect(el(".shortlist-row__station").textContent).toBe("Ilford");
    const names = el(".shortlist-nearby").textContent;
    expect(names).toMatch(/^also .+ \+[12]$/);

    el("#shortlist-panel .expand-button").click();
    const headings = document.querySelectorAll("#shortlist-panel .comparison-col");
    expect(headings).toHaveLength(1);
    // The headings cover the figures as they scroll, so open the rest apart.
    const button = headings[0]!.querySelector<HTMLElement>(
      ".comparison-col__nearby",
    )!;
    expect(button.textContent).toBe(names);
    const { textContent } = headings[0]!;
    button.click();
    expect(el(".figure-tip").textContent).toMatch(
      /^(?=.*Stratford)(?=.*Barking)(?=.*Whitechapel).* are nearby\./,
    );
    expect(headings[0]!.textContent).toBe(textContent);
  });

  it("syncs Best match weight presets and custom Tune sliders to URL and restores Balanced on Reset", async () => {
    // Load with ?sort=best&w=60,30,10 in URL.
    window.history.replaceState(null, "", "/?sort=best&w=60,30,10");
    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      hasCrime: true,
    });
    await route("demo", [h3Index, secondH3Index]);

    const toggleBtn = el(".shortlist-toggle") as HTMLButtonElement;
    toggleBtn.click();

    const weightsSection = el(".shortlist-weights");
    expect(weightsSection.hidden).toBe(false);

    const tuneBtn = el(".shortlist-weights__tune") as HTMLButtonElement;
    expect(el(".shortlist-caption").textContent).toContain("Tuned");
    tuneBtn.click();
    const commuteSlider = el(
      '[data-weight-slider="commute"]',
    ) as HTMLInputElement;
    const rentSlider = el('[data-weight-slider="rent"]') as HTMLInputElement;
    const crimeSlider = el('[data-weight-slider="crime"]') as HTMLInputElement;
    expect(commuteSlider.value).toBe("60");
    expect(rentSlider.value).toBe("30");
    expect(crimeSlider.value).toBe("10");

    // Clicking a named preset updates the URL to ?w=budget.
    const budgetBtn = el(
      '[data-weight-preset="budget"]',
    ) as HTMLButtonElement;
    budgetBtn.click();
    expect(window.location.search).toBe("?w=budget");
    expect(el(".shortlist-caption").textContent).toContain("Budget");
    expect(budgetBtn.getAttribute("aria-pressed")).toBe("true");

    // Tuning a slider updates URL to a custom triple.
    moveSlider(commuteSlider, 50);
    expect(window.location.search).toBe("?w=50,60,15");

    // Reset restores Balanced and clears URL query string.
    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);
    resetBtn.click();
    await route("demo", [h3Index, secondH3Index]);
    expect(window.location.search).toBe("");
    expect(resetBtn.disabled).toBe(true);
    expect(el(".shortlist-weights").hidden).toBe(false);
  });

  it("keeps what matters in the link and in saved searches until Reset", async () => {
    window.history.replaceState(null, "", "/?matters=quiet,parks");
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route("demo", [h3Index, secondH3Index]);
    expect(window.location.search).toBe("?matters=quiet,parks");

    el(".header-action-btn--saved").click();
    el(".saved-searches-form").dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    el(".header-action-btn--reset").click();
    await route("demo", [h3Index, secondH3Index]);
    expect(window.location.search).toBe("");

    el(".header-action-btn--saved").click();
    el(".saved-searches-item__apply").click();
    await route("demo", [h3Index, secondH3Index]);
    expect(window.location.search).toBe("?matters=quiet,parks");
  });

  it("coerces w=safety to Balanced and hides Low crime when hasCrime is false", async () => {
    window.history.replaceState(null, "", "/?sort=best&w=safety");
    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      hasCrime: false,
    });
    await route("demo", [h3Index, secondH3Index]);

    expect(window.location.search).toBe("?a=kings_cross");
    el(".shortlist-toggle").click();
    const safetyBtn = el(
      '[data-weight-preset="safety"]',
    ) as HTMLButtonElement;
    const balancedBtn = el(
      '[data-weight-preset="balanced"]',
    ) as HTMLButtonElement;
    expect(safetyBtn.hidden).toBe(true);
    expect(safetyBtn.disabled).toBe(true);
    expect(balancedBtn.getAttribute("aria-pressed")).toBe("true");
  });

  it("exports Top areas to CSV and copies Markdown table with brief button feedback", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const createObjectURL = vi.fn(() => "blob:shortlist-csv");
    const revokeObjectURL = vi.fn();
    const originalCreateObjectURL = Object.getOwnPropertyDescriptor(
      URL,
      "createObjectURL",
    );
    const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(
      URL,
      "revokeObjectURL",
    );
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: revokeObjectURL,
    });
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    try {
      // Say how far each office is from its preset.
      window.history.replaceState(null, "", "/?aw=6&couple=1&bw=12");
      await import("../src/main");
      const initReq = next("INIT");
      await reply({
        type: "INIT_READY",
        requestId: initReq.requestId,
        engineSource: "wasm",
        hasCrime: true,
      });
      await route("wasm", [h3Index, secondH3Index]);

      el(".shortlist-toggle").click();
      const csvBtn = el('[data-shortlist-export="csv"]') as HTMLButtonElement;
      const mdBtn = el('[data-shortlist-export="markdown"]') as HTMLButtonElement;
      expect(csvBtn.disabled).toBe(false);
      expect(mdBtn.disabled).toBe(false);

      csvBtn.click();
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:shortlist-csv");

      mdBtn.click();
      await vi.waitFor(() => expect(mdBtn.textContent).toBe("Copied"));
      expect(writeText).toHaveBeenCalledTimes(1);
      const copiedMd = (writeText.mock.calls[0] as unknown as [string])[0];
      expect(copiedMd).toContain(
        "### Top areas (King's Cross (6 min walk) + Canary Wharf (12 min walk)",
      );
      expect(copiedMd).toContain("Bad day (P90)");
      expect(copiedMd).toContain(
        "| Rank | Area | Commute (min) | Rent (GBP/mo) | Crime (/1k/yr) |",
      );

      vi.advanceTimersByTime(2000);
      await vi.waitFor(() => expect(mdBtn.textContent).toBe("Copy list"));
    } finally {
      if (originalCreateObjectURL) {
        Object.defineProperty(URL, "createObjectURL", originalCreateObjectURL);
      } else {
        Reflect.deleteProperty(URL, "createObjectURL");
      }
      if (originalRevokeObjectURL) {
        Object.defineProperty(URL, "revokeObjectURL", originalRevokeObjectURL);
      } else {
        Reflect.deleteProperty(URL, "revokeObjectURL");
      }
    }
  });

  it("saves, applies, and deletes named searches in localStorage and restores focus on Escape", async () => {
    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      hasCrime: true,
    });
    await route("demo", [h3Index, secondH3Index]);

    // Configure non-default search: Bank, 45m cutoff, Best match + Budget preset.
    chooseOffice("Bank");
    await route("demo", [h3Index, secondH3Index]);

    const cutoffSlider = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoffSlider, 45);

    el(".shortlist-toggle").click();
    el('[data-weight-preset="budget"]').click();
    expect(window.location.search).toBe(
      "?cutoff=45&w=budget&a=bank_monument",
    );

    // Open Saved popover, save current search with custom name.
    const savedBtn = el(".header-action-btn--saved") as HTMLButtonElement;
    const popover = el("#saved-searches-popover");
    savedBtn.click();
    expect(savedBtn.getAttribute("aria-expanded")).toBe("true");
    expect(popover.hidden).toBe(false);

    const input = el(".saved-searches-form__input") as HTMLInputElement;
    input.value = "Bank Budget 45m";
    el(".saved-searches-form").dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    expect(
      [...document.querySelectorAll(".saved-searches-item__apply")].map(
        (n) => n.textContent,
      ),
    ).toEqual(["Bank Budget 45m"]);
    expect(window.localStorage.getItem("lcm.savedSearches.v1")).toContain(
      "Bank Budget 45m",
    );

    // Escape closes popover and restores focus to Saved button.
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
    );
    expect(popover.hidden).toBe(true);
    expect(savedBtn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(savedBtn);

    // Reset back to defaults.
    el(".header-action-btn--reset").click();
    await route("demo", [h3Index, secondH3Index]);
    expect(window.location.search).toBe("");

    // Re-open Saved popover and click saved item to restore URL state and recompute.
    savedBtn.click();
    el(".saved-searches-item__apply").click();
    await route("demo", [h3Index, secondH3Index]);
    expect(popover.hidden).toBe(true);
    expect(window.location.search).toBe(
      "?cutoff=45&w=budget&a=bank_monument",
    );

    // Re-open Saved popover and delete the saved search.
    savedBtn.click();
    el(".saved-searches-item__delete").click();
    expect(document.querySelectorAll(".saved-searches-item")).toHaveLength(0);
    expect(popover.hidden).toBe(false);
    expect(JSON.parse(window.localStorage.getItem("lcm.savedSearches.v1")!)).toEqual(
      [],
    );
  });

  const settle = () => new Promise((resolve) => setTimeout(resolve));
  const chooseBedrooms = (label: string) => {
    [...document.querySelectorAll<HTMLElement>("button")]
      .find(({ textContent }) => textContent === label)!
      .click();
    return settle();
  };

  let lastTrainRequests: Extract<WorkerRequest, { type: "LAST_TRAINS" }>[] = [];
  beforeEach(() => {
    lastTrainRequests = [];
  });

  /** Answer every request for area details, and return those for names. */
  async function answerDetails() {
    const asked: Extract<WorkerRequest, { type: "NEAREST_PLACES" }>[] = [];
    while (requests.length > 0) {
      if (requests[0]!.type === "LAST_TRAINS") {
        lastTrainRequests.push(next("LAST_TRAINS"));
        continue;
      }
      if (requests[0]!.type === "NEAREST_PLACES") {
        asked.push(next("NEAREST_PLACES"));
        continue;
      }
      const { requestId, h3Index: id, mode, trip, pinA, pinB } = next("EXPLAIN_HEX");
      const explanation = {
        ...engine.explainHex(id, mode, trip, pinA, pinB),
        neighbourhood: { parkWalkMins: 6 },
      };
      await reply({ type: "EXPLAIN_RESULT", requestId, explanation });
      await settle();
    }
    return asked;
  }

  /** Open one area and a comparison of two, then return requests for names. */
  async function openWithPlaces() {
    const hexes = [h3Index, secondH3Index];
    window.history.replaceState(null, "", `/?hex=${h3Index}&cmp=${hexes.join(",")}`);
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "wasm", hasPlaces: true });
    // The link opens the comparison, so it needs names straight away.
    const first = next("NEAREST_PLACES");
    await route("wasm", hexes);
    return [first, ...(await answerDetails())];
  }

  async function sendPlaces(requestId: number) {
    const place = (name: string) => ({ park: { name, lat: 51.5, lng: -0.16 } });
    await reply({
      type: "NEAREST_PLACES_RESULT",
      requestId,
      places: {
        [h3Index]: place("Hyde Park"),
        [secondH3Index]: place("Kew Gardens"),
      },
    });
    await settle();
  }

  /** Open an area with a link, up to the request for its last train home. */
  async function openWithLateTrains(query = "") {
    window.history.replaceState(null, "", `/?hex=${h3Index}${query}`);
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "wasm", hasLateTrains: true });
    await redrawLastTrains();
    // Look it up each time, as the details close while a new map loads.
    return () => el("#inspector-card .last-train");
  }

  /** Answer everything but last trains, which stay in `lastTrainRequests`. */
  async function redrawLastTrains() {
    while (requests.length > 0) {
      const { type } = requests[0]!;
      if (type === "SET_WALK_SPEED") requests.shift();
      else if (type === "LAST_TRAINS") lastTrainRequests.push(next(type));
      else if (type === "COMPUTE_ISOCHRONE") await route("wasm", [h3Index, secondH3Index]);
      else await answerDetails();
    }
  }

  async function sendLastTrain(leaveMins: number, asked = lastTrainRequests.at(-1)!) {
    const lastTrains = Object.fromEntries(asked.h3Indexes.map((id) => [id, { weeknight: { leaveMins } }]));
    await reply({ type: "LAST_TRAINS_RESULT", requestId: asked.requestId, lastTrains });
    await settle();
  }

  function choose(selector: string, value: string) {
    const menu = el(selector) as HTMLSelectElement;
    menu.value = value;
    menu.dispatchEvent(new Event("change", { bubbles: true }));
  }

  it("asks for last trains home once, and never shows one from old settings", async () => {
    const line = await openWithLateTrains();
    expect(line()).toBeNull();
    expect(lastTrainRequests.at(-1)).toMatchObject({
      h3Indexes: [h3Index],
      search: { maxAccessMins: 30 },
    });
    await sendLastTrain(1476);
    expect(line().textContent).toBe("Last weeknight train home: leave by about 00:35");

    // A redraw keeps the time without asking again.
    const count = lastTrainRequests.length;
    await chooseBedrooms("2-bed");
    expect(line()).not.toBeNull();
    expect(lastTrainRequests).toHaveLength(count);

    // A new limit on changes hides it until the new answer arrives.
    choose("#max-changes-select", "0");
    await redrawLastTrains();
    expect(line()).toBeNull();
    expect(lastTrainRequests.at(-1)!.search.maxChanges).toBe(0);
  });

  it("checks an open area again while the commute limit is dragged", async () => {
    await openWithLateTrains();
    const slider = el("#cutoff-slider") as HTMLInputElement;
    const drag = (mins: number) => {
      moveSlider(slider, mins);
      return el(".area-answer__limits").textContent;
    };
    const mins = parseInt(el('.horizon-stat[aria-pressed="true"] strong').textContent!);
    expect(drag(90)).toMatch(/^Within your 90 min limit on a /);
    expect(drag(15)).toMatch(new RegExp(`^${mins - 15} min over your 15 min limit on a `));
  });

  it("drops a last train if the walking speed changed while it downloaded", async () => {
    const line = await openWithLateTrains("&speed=slower");
    const first = lastTrainRequests.at(-1)!;
    choose("#walk-speed-select", "faster");
    await sendLastTrain(1481, first);
    expect(line()?.hidden ?? true).toBe(true);

    // Going back to the slower speed must ask again, not use that answer.
    choose("#walk-speed-select", "slower");
    await redrawLastTrains();
    expect(line()).toBeNull();
    expect(lastTrainRequests.at(-1)).not.toBe(first);
    await sendLastTrain(1471);
    expect(line().textContent).toContain("00:30");

    choose("#walk-speed-select", "faster");
    await redrawLastTrains();
    expect(line()).toBeNull();
  });

  it("sends the walking speed before a linked comparison asks for last trains", async () => {
    const hexes = `${h3Index},${secondH3Index}`;
    window.history.replaceState(null, "", `/?cmp=${hexes}&speed=slower`);
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "wasm", hasLateTrains: true });
    expect(requests.slice(0, 2)).toMatchObject([
      { type: "SET_WALK_SPEED", walkSpeed: "slower" },
      { type: "LAST_TRAINS" },
    ]);
  });

  it("asks for a last train again after a failure", async () => {
    const line = await openWithLateTrains();
    const { requestId } = lastTrainRequests.at(-1)!;
    await reply({ type: "ERROR", requestId, message: "Offline" });
    await settle();
    await chooseBedrooms("2-bed");
    await redrawLastTrains();
    await sendLastTrain(1476);
    expect(line()).not.toBeNull();
  });

  it("names the first workplace, and adds last trains to an open comparison", async () => {
    const line = await openWithLateTrains(
      `&a=bank&couple=1&b=victoria&cmp=${h3Index},${secondH3Index}`,
    );
    const row = () => document.querySelector('[data-metric="last-train"]');
    expect(row()).toBeNull();
    await sendLastTrain(1476);
    expect(line().textContent).toBe("Last weeknight train home from Bank: leave by about 00:35");
    expect(row()!.textContent).toContain("00:35");
  });

  it("asks for the names of places once, and adds them without a redraw", async () => {
    const last = (await openWithPlaces()).at(-1)!;
    expect([...new Set(last.h3Indexes)].sort()).toEqual([h3Index, secondH3Index].sort());
    expect(document.querySelector(".place-figure")).toBeNull();
    await sendPlaces(last.requestId);
    expect(el("#inspector-card .place-figure").dataset.name).toBe("Hyde Park");
    expect(
      [...document.querySelectorAll('[data-metric="amenities"] td')].map(
        (cell) => cell.querySelector<HTMLElement>(".place-figure")?.dataset.name,
      ),
    ).toEqual(["Hyde Park", "Kew Gardens"]);

    // Redraw both panels: the names stay, and nothing is asked again.
    await chooseBedrooms("2-bed");
    expect(requests).toHaveLength(0);
    expect(document.querySelectorAll(".place-figure")).toHaveLength(3);
  });

  it("adds who lives nearby to open details and an open comparison once it arrives", async () => {
    let arrive!: (lookup: PeopleLookup) => void;
    loadPeople = () => new Promise((resolve) => (arrive = resolve));
    onTestFinished(() => void (loadPeople = noPeople));
    await openWithPlaces();
    const details = () => document.querySelector('#inspector-card [data-section="people"]');
    const row = () => document.querySelector('[data-metric="people-adults"]');
    expect(el("#inspector-card").textContent).toContain("Park 6m");
    expect(document.querySelector('[data-metric="amenities"]')).not.toBeNull();
    expect([details(), row()]).toEqual([null, null]);

    arrive((id) => ({
      twenties: { value: id === h3Index ? 34 : 9, moreThanPct: 50 },
    }));
    await settle();
    expect(details()!.textContent).toContain("In their 20s34%");
    expect([...row()!.querySelectorAll("td")].map((cell) => cell.textContent)).toEqual([
      "34% / \u2014",
      "9% / \u2014",
    ]);

    // Another area shows its own figures, not the last one's.
    listeners.get("style.load")?.({});
    clickedH3Index = secondH3Index;
    clickMap();
    await answerDetails();
    expect(details()!.textContent).toContain("In their 20s9%");
  });

  it("asks for names again at the next redraw after a failed download", async () => {
    const last = (await openWithPlaces()).at(-1)!;
    await reply({ type: "ERROR", requestId: last.requestId, message: "HTTP 503" });
    await settle();
    // Keep the plain figures, and don't retry in a loop.
    expect(requests).toHaveLength(0);
    expect(document.querySelector(".place-figure")).toBeNull();
    expect(el("#inspector-card").textContent).toContain("Park 6m");

    await chooseBedrooms("2-bed");
    const retry = next("NEAREST_PLACES");
    expect([...new Set(retry.h3Indexes)].sort()).toEqual(
      [h3Index, secondH3Index].sort(),
    );
    // Both panels were redrawn, but one request covers them.
    expect(requests).toHaveLength(0);
    await sendPlaces(retry.requestId);
    expect(document.querySelectorAll(".place-figure")).toHaveLength(3);
  });

  it("asks for names once when a pinned area is opened with the comparison closed", async () => {
    const last = (await openWithPlaces()).at(-1)!;
    await reply({ type: "ERROR", requestId: last.requestId, message: "HTTP 503" });
    await settle();
    el(".comparison-tray__close").click();
    el(".inspector-card__close").click();
    await settle();
    requests.length = 0;

    listeners.get("style.load")?.({});
    clickedH3Index = secondH3Index;
    clickMap();
    await settle();
    const asked = await answerDetails();
    expect(asked.map(({ h3Indexes }) => h3Indexes)).toEqual([[secondH3Index]]);
    await sendPlaces(asked[0]!.requestId);
    expect(el("#inspector-card .place-figure").dataset.name).toBe("Kew Gardens");
    expect(requests).toHaveLength(0);
  });

  it("shares one school setting between area details, comparison, link, saved searches, and Reset", async () => {
    installPopovers();
    try {
      const hexes = [h3Index, secondH3Index];
      window.history.replaceState(
        null,
        "",
        `/?school=outstanding_any&hex=${h3Index}&cmp=${hexes.join(",")}`,
      );
      const answer = async () => {
        while (requests.length > 0) {
          const { requestId, h3Index: id, mode, trip, pinA, pinB } =
            next("EXPLAIN_HEX");
          const explanation = {
            ...engine.explainHex(id, mode, trip, pinA, pinB),
            neighbourhood: {
              schoolWalks: {
                good_any: 5,
                good_primary: 5,
                good_secondary: 8,
                outstanding_any: 14,
                outstanding_primary: 16,
                outstanding_secondary: id === h3Index ? null : 14,
              },
            },
          };
          await reply({ type: "EXPLAIN_RESULT", requestId, explanation });
          await new Promise((resolve) => setTimeout(resolve));
        }
      };
      const details = () => el(".school-figure").textContent;
      const comparison = () =>
        [...el('[data-metric="school-health"]').children].map(
          (cell) => cell.textContent,
        );
      const choose = (text: string) =>
        [...document.querySelectorAll<HTMLElement>(".school-options button")]
          .find(
            (button) =>
              button.textContent === text &&
              button.closest(".school-options")!.matches(":popover-open"),
          )!
          .click();

      await import("../src/main");
      const { requestId } = next("INIT");
      await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
      await route("demo", hexes);
      await answer();
      expect(details()).toBe("School (Outstanding) 14m");
      expect(comparison()[0]).toBe("School (Outstanding) / GP / Hospital");

      // Change it from area details without asking the worker for anything.
      el("#inspector-card .school-options-btn").click();
      choose("Secondary");
      expect(requests).toHaveLength(0);
      expect(details()).toBe("School (Outstanding, secondary) none within 5\u00a0km");
      expect(comparison()).toEqual([
        "School (Outstanding, secondary) / GP / Hospital",
        "none within 5\u00a0km / \u2014 / \u2014",
        "14m / \u2014 / \u2014",
      ]);
      expect(window.location.search).toContain("school=outstanding_secondary");
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      expect(el("#inspector-card").hidden).toBe(false);
      expect(el("#comparison-tray").hidden).toBe(false);

      // Then from the comparison, which redraws under the open pop-out.
      el("#comparison-panel .school-options-btn").click();
      choose("Good or better");
      choose("Primary");
      expect(details()).toBe("School (Good+, primary) 5m");
      expect(comparison()[1]).toBe("5m / \u2014 / \u2014");
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

      el(".header-action-btn--saved").click();
      el(".saved-searches-form").dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      const reset = el(".header-action-btn--reset") as HTMLButtonElement;
      reset.click();
      await route("demo", hexes);
      expect(window.location.search).toBe("");
      expect(reset.disabled).toBe(true);

      el(".header-action-btn--saved").click();
      el(".saved-searches-item__apply").click();
      expect(window.location.search).toContain("school=good_primary");
      await route("demo", hexes);
      await answer();
      expect(details()).toBe("School (Good+, primary) 5m");
      expect(comparison()[0]).toBe("School (Good+, primary) / GP / Hospital");
    } finally {
      removePopovers();
    }
  });

  it("shares the office days and railcard between area details, comparison, Copy list, link, saved searches, and Reset", async () => {
    const hexes = [h3Index, secondH3Index];
    window.history.replaceState(
      null,
      "",
      `/?days=3&hex=${h3Index}&cmp=${hexes.join(",")}`,
    );
    const answer = async () => {
      while (requests.length > 0) {
        const { requestId, h3Index: id, mode, trip, pinA, pinB } =
          next("EXPLAIN_HEX");
        const ride = {
          ...{ routeName: "Victoria", mode: "tube" as const, viaStops: [] },
          ...{ fromStop: "Brixton", toStop: "Victoria", durationMins: 10 },
          ...{ cancelRatePct: 1, p90DelayMins: 2 },
        };
        const explanation = {
          ...engine.explainHex(id, mode, trip, pinA, pinB),
          legs: [ride],
          medianRent1BedGbp: 2000,
          neighbourhood: { councilTaxBandDGbp: 1200 },
        };
        await reply({ type: "EXPLAIN_RESULT", requestId, explanation });
        await new Promise((resolve) => setTimeout(resolve));
      }
    };
    const menu = (panel: string, name = "Days in the office") =>
      el(
        `${panel} .label-menu select[aria-label="${name}"]`,
      ) as HTMLSelectElement;
    const choose = (panel: string, value: string, name?: string) => {
      menu(panel, name).focus();
      menu(panel, name).value = value;
      menu(panel, name).dispatchEvent(new Event("change", { bubbles: true }));
    };
    const shown = () => [
      el(".cost-assumptions .label-menu > span").textContent,
      el(".tax-metric--travel .tax-metric__value").textContent,
      el(".area-answer__cost strong").textContent!.replace(" a month", "/mo"),
      el('[data-metric="travel"] .label-menu > span').textContent,
      el('[data-metric="travel"] .comparison-cell__value').textContent,
      el('[data-metric="est-total"] .comparison-cell__value').textContent,
    ];
    const costs = (days: string, travel: string, total: string) => [
      ...[days, `\u00a3${travel}/mo`, `\u00a3${total}/mo`],
      ...[days, `\u00a3${travel}/mo`, `\u00a3${total}/mo`],
    ];

    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "wasm" });
    await route("wasm", hexes);
    await answer();
    expect(shown()).toEqual(costs("3 days a week", "93.60", "2,194"));

    // Change it in either place without asking the worker for anything, and
    // keep the focus on the menu that was used.
    choose("#inspector-card", "1");
    expect(requests).toHaveLength(0);
    expect(shown()).toEqual(costs("1 day a week", "31.20", "2,131"));
    // The closed section says so too, as the menu is hidden inside it.
    expect(el('[data-section="cost"] .fold__line').textContent).toMatch(
      /Travel \u00a331\.20, 1 day a week$/,
    );
    expect(window.location.search).toContain("days=1");
    expect(document.activeElement).toBe(menu("#inspector-card"));
    choose("#comparison-panel", "2");
    expect(requests).toHaveLength(0);
    expect(shown()).toEqual(costs("2 days a week", "62.40", "2,162"));
    expect(document.activeElement).toBe(menu("#comparison-panel"));
    // Describe the row without reading out every choice in the menu.
    expect(
      el('[data-metric="travel"] th').getAttribute("aria-label"),
    ).toBe("Travel (adult), 2 days a week, no railcard");

    // A railcard works the same way. The trip is at peak times, so only the
    // Disabled Persons Railcard cuts it: 3.60 becomes 2.35 each way.
    choose("#comparison-panel", "anytime", "Railcard");
    expect(shown()).toEqual(costs("2 days a week", "62.40", "2,162"));
    expect(el(".tax-metric--travel .tax-metric__meta").textContent).toBe(
      "Pay as you go, Zones 1-2 (no railcard saving)",
    );
    choose("#inspector-card", "disabled", "Railcard");
    expect(requests).toHaveLength(0);
    expect(shown()).toEqual(costs("2 days a week", "40.73", "2,141"));
    expect(menu("#comparison-panel", "Railcard").value).toBe("disabled");
    expect(document.activeElement).toBe(menu("#inspector-card", "Railcard"));
    expect(el('[data-section="cost"] .fold__line').textContent).toMatch(
      /, 2 days a week, with Disabled Persons Railcard$/,
    );
    expect(window.location.search).toContain("railcard=disabled");

    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    el('[data-shortlist-export="markdown"]').click();
    expect(writeText.mock.calls[0]![0].split("\n")[0]).toContain(
      "2 days a week",
    );

    el(".header-action-btn--saved").click();
    el(".saved-searches-form").dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    el(".header-action-btn--reset").click();
    await route("wasm", hexes);
    expect(window.location.search).toBe("");

    el(".header-action-btn--saved").click();
    el(".saved-searches-item__apply").click();
    expect(window.location.search).toContain("days=2");
    expect(window.location.search).toContain("railcard=disabled");
    await route("wasm", hexes);
    await answer();
    expect(shown()).toEqual(costs("2 days a week", "40.73", "2,141"));
  });

  it("uses the limit on changes in the comparison, Top areas and Copy list", async () => {
    const hexes = [h3Index, secondH3Index];
    window.history.replaceState(null, "", `/?changes=1&cmp=${hexes.join(",")}`);
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "wasm" });
    await route("wasm", hexes);
    for (const id of hexes) {
      const request = next("EXPLAIN_HEX");
      expect([request.h3Index, request.maxChanges]).toEqual([id, 1]);
      const { mode, trip, pinA, pinB } = request;
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: request.requestId,
        explanation: engine.explainHex(id, mode, trip, pinA, pinB),
      });
    }

    expect(el(".shortlist-drawer__subtitle").textContent).toContain(
      "up to 1 change",
    );
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    el('[data-shortlist-export="markdown"]').click();
    expect(writeText.mock.calls[0]![0].split("\n")[0]).toContain(
      "Up to 1 change",
    );
  });

  it("applies a saved late Saturday search as the default trip", async () => {
    localStorage.setItem(
      "lcm.savedSearches.v1",
      JSON.stringify([
        {
          id: "old",
          name: "Late Saturday",
          query: "?mode=sat_late&trip=evening&sat=0000&cutoff=45",
          savedAt: 1,
        },
      ]),
    );
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();
    chooseTrip("evening");
    await route();

    el(".header-action-btn--saved").click();
    el(".saved-searches-item__apply").click();
    expect(window.location.search).toBe("?cutoff=45");
    await route();
    expect((el('select[aria-label="Trip"]') as HTMLSelectElement).value).toBe(
      "morning",
    );
    expect(kindsOfDay()).toEqual(["Scheduled", "Typical day", "Bad day*"]);
  });

  it("keeps session-only searches through later saves and deletes when storage is full", async () => {
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("QuotaExceededError");
      });
    const names = () =>
      [...document.querySelectorAll(".saved-searches-item__apply")].map(
        (n) => n.textContent,
      );
    const save = (name: string) => {
      (el(".saved-searches-form__input") as HTMLInputElement).value = name;
      el(".saved-searches-form").dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    };

    el(".header-action-btn--saved").click();
    save("First");
    const note = el(".saved-searches-note");
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain("only last for this session");
    save("Second");
    expect(names()).toEqual(["Second", "First"]);

    el('[aria-label="Delete Second"]').click();
    expect(names()).toEqual(["First"]);
    expect(note.hidden).toBe(false);

    // A delete clears the warning once storage accepts changes again.
    save("Third");
    setItem.mockRestore();
    el('[aria-label="Delete Third"]').click();
    expect(note.hidden).toBe(true);
    expect(window.localStorage.getItem("lcm.savedSearches.v1")).toContain(
      "First",
    );
  });

  it("shows searches saved in another tab when Saved is reopened", async () => {
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();
    el(".header-action-btn--saved").click();
    expect(document.querySelector(".saved-searches-item__apply")).toBeNull();
    el(".header-action-btn--saved").click();

    window.localStorage.setItem(
      "lcm.savedSearches.v1",
      JSON.stringify([{ id: "s1", name: "Other tab", query: "", savedAt: 1 }]),
    );
    el(".header-action-btn--saved").click();
    expect(el(".saved-searches-item__apply").textContent).toBe("Other tab");
  });

  const storeSearch = (query: string) =>
    window.localStorage.setItem(
      "lcm.savedSearches.v1",
      JSON.stringify([{ id: "s1", name: "Stored", query, savedAt: 1 }]),
    );
  const applyStoredSearch = () => {
    el(".header-action-btn--saved").click();
    const applyBtn = el(".saved-searches-item__apply");
    applyBtn.focus();
    applyBtn.click();
  };

  it("collapses Top areas when an applied search opens the comparison", async () => {
    storeSearch(`?cmp=${h3Index},${secondH3Index}`);
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route("demo", [h3Index, secondH3Index]);
    el(".shortlist-toggle").click();
    expect(el("#shortlist-drawer").hidden).toBe(false);

    applyStoredSearch();
    await route("demo", [h3Index, secondH3Index]);
    expect(el("#comparison-panel").hidden).toBe(false);
    expect(el("#shortlist-drawer").hidden).toBe(true);
    expect(document.activeElement).toBe(el(".header-action-btn--saved"));
  });

  it("opens a search saved with the old Soho / Mayfair preset as Mayfair", async () => {
    storeSearch("?a=soho_mayfair");
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();

    applyStoredSearch();
    expect(next("COMPUTE_ISOCHRONE").payload.pinA.hubId).toBe("mayfair");
    expect(window.location.search).toBe("?a=mayfair");
    expect(workplaceBox()!.value).toBe("Mayfair");
  });

  it("falls back when an applied search needs crime or cycling data that is missing", async () => {
    storeSearch("?access=cycle&overlay=crime&maxCrime=50&sort=commute&w=safety");
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId,
      engineSource: "demo",
      hasCrime: false,
      hasCycles: false,
    });
    await route("demo", [h3Index, secondH3Index]);

    applyStoredSearch();
    expect(window.location.search).toBe("?sort=commute");
    expect(requests[0]).toMatchObject({
      type: "COMPUTE_ISOCHRONE",
      payload: { accessMode: "walk" },
    });
    await route("demo", [h3Index, secondH3Index]);
    expect(
      el('[data-weight-preset="balanced"]').getAttribute("aria-pressed"),
    ).toBe("true");
    expect(document.querySelectorAll(".shortlist-row")).toHaveLength(2);
  });

  it("moves focus to the Filters chip when a search is applied on mobile", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 768px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    storeSearch("?cutoff=45");
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();
    const filtersChip = el('[data-mobile-chip="filters"]');
    filtersChip.click();
    expect(filtersChip.getAttribute("aria-expanded")).toBe("true");

    applyStoredSearch();
    await route();
    expect(window.location.search).toBe("?cutoff=45");
    expect(filtersChip.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(filtersChip);
  });
});

describe("what the map lacks or makes up", () => {
  const ADDING = "Adding buses\u2026 times may change";
  const key = () => el(".legend-keys").lastChild!.textContent;
  const limits = () => el(".area-answer__limits").textContent;
  const notices = () =>
    [...document.querySelectorAll(".map-notice")].map((e) => e.textContent);
  /** Read what a screen reader hears, apart from live TfL status. */
  const news = () =>
    [...document.querySelectorAll(".map-top-pills [aria-live] p")].map(
      (e) => e.textContent,
    );
  const button = (name: string) =>
    [...document.querySelectorAll("button")].find(
      ({ textContent }) => textContent === name,
    )!;

  async function start(
    query: string,
    ack: Partial<Extract<WorkerResponse, { type: "INIT_READY" }>> = {},
  ): Promise<void> {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    drawn.length = 0;
    clickedH3Index = h3Index;
    window.localStorage.clear();
    // The plain address would ask for a workplace first.
    window.history.replaceState(null, "", `/${query || "?a=kings_cross"}`);
    document.body.innerHTML =
      '<main class="app-shell"><div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside></main>';
    port = new TestWorker();
    vi.stubGlobal("Worker", class { constructor() { return port; } });
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Offline"); }));
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({
      ...{ type: "INIT_READY", requestId, engineSource: "wasm" },
      ...ack,
    } as WorkerResponse);
    listeners.get("style.load")!({});
  }
  async function explain(p90Mins: number): Promise<void> {
    const q = next("EXPLAIN_HEX");
    const details = engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: { ...details, p90Mins },
    });
  }
  afterEach(() => {
    window.dispatchEvent(new Event("pagehide"));
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("says that times may change until the buses are in them", async () => {
    await start("?cutoff=60", { hasBuses: true });
    expect(key()).toBe("Updating\u2026");
    await route("wasm");
    expect([key(), news()]).toEqual([ADDING, [ADDING]]);
    expect(el(".reach-stat__label").textContent).toBe("area fits so far");
    // First, as a phone cuts the end off.
    expect(el(".shortlist-drawer__subtitle").textContent).toMatch(/^Buses loading/);

    clickMap();
    await explain(65);
    expect([limits(), key()]).toEqual([ADDING, "Updating\u2026"]);
    expect(el(".area-answer .is-missed")).toBeNull();
    // The file arriving isn't enough, as the times still have to be worked out.
    await reply({ type: "BUSES_READY", available: true });
    expect([limits(), key(), news()]).toEqual([ADDING, "Updating\u2026", [ADDING]]);
    await route("wasm");
    // Nor may the old time be checked before the new one replaces it.
    expect(limits()).toBe(ADDING);
    await explain(55);
    expect(limits()).toBe("Within your 60 min limit on a bad day.");
    expect(news()).toEqual([]);
    expect(el(".reach-stat__label").textContent).toBe("area fits");
    expect(el(".shortlist-drawer__subtitle").textContent).not.toContain("Buses");

    // Nothing waits for buses from now on.
    chooseTrip("evening");
    await route("wasm");
    expect(news()).toEqual([]);
  });

  it("waits for the buses before saying which limit to loosen", async () => {
    await start("?cutoff=15", { hasBuses: true });
    await route("wasm");
    expect(el(".reach-stat").textContent).toContain("0");
    expect(el(".looser-limits")).toBeNull();
    await reply({ type: "BUSES_READY", available: false });
    expect(el(".looser-limits")).not.toBeNull();
  });

  it("says nothing about buses that no one asked for", async () => {
    await start("?buses=0", { hasBuses: true });
    await route("wasm");
    expect([news(), key()]).toEqual([[], "No homes or station nearby"]);
    await reply({ type: "BUSES_READY", available: false });
    expect(notices()).toEqual([]);
  });

  it.each([
    ["the buses fail", () => reply({ type: "BUSES_READY", available: false })],
    ["they are turned off", async () => el(".bus-toggle__input").click()],
  ])("checks an open area again once %s", async (_, stop) => {
    await start("", { hasBuses: true });
    await route("wasm");
    clickMap();
    await explain(55);
    expect(limits()).toBe(ADDING);
    await stop();
    expect(limits()).toBe("Within your 60 min limit on a bad day.");
  });

  it.each(["the file", "the new times"])("offers another go when %s fails", async (what) => {
    await start("", { hasBuses: true });
    await route("wasm");
    await reply({ type: "BUSES_READY", available: what !== "the file" });
    if (what !== "the file") {
      const { requestId } = next("COMPUTE_ISOCHRONE").payload;
      await reply({ type: "ERROR", requestId, message: "Broken." });
    }
    expect(notices()).toEqual(["Buses didn't loadTry again"]);
    expect([news(), key()]).toEqual([
      ["Buses didn't load"],
      "No homes or station nearby",
    ]);
  });

  async function fail(message: string): Promise<void> {
    const { requestId } = next("COMPUTE_ISOCHRONE").payload;
    await reply({ type: "ERROR", requestId, message });
  }

  it("doesn't blame the buses when the map lacks a workplace", async () => {
    await start("?a=51.95,-0.75&al=Far", { hasBuses: true });
    await fail("The map doesn't cover Far.");
    // No times show, so none can change.
    expect(news()).toEqual([]);
    await reply({ type: "BUSES_READY", available: true });
    await fail("The map doesn't cover Far.");
    expect([notices(), news()]).toEqual([[], []]);
    expect(el("#control-panel").textContent).toContain("doesn't cover Far");
  });

  it("doesn't blame the buses when another kind of day fails", async () => {
    await start("", { hasBuses: true });
    await route("wasm");
    await reply({ type: "BUSES_READY", available: true });
    await route("wasm");
    requests.length = 0;
    document.querySelectorAll<HTMLElement>(".horizon-pill")[1]!.click();
    await fail("Broken.");
    expect([notices(), news()]).toEqual([[], []]);
  });

  it("stops waiting for buses when a changed search fails first", async () => {
    await start("", { hasBuses: true });
    await route("wasm");
    await reply({ type: "BUSES_READY", available: true });
    requests.length = 0;
    chooseTrip("evening");
    await fail("Broken.");
    expect([notices(), news()]).toEqual([[], []]);
    expect(el(".shortlist-drawer__subtitle").textContent).not.toContain("Buses");
  });

  it("offers to add walking where only driving is ticked", async () => {
    await start("?cutoff=45&access=drive-only", { hasDrives: true });
    expect(notices()).toEqual([]);
    await route("wasm");
    expect(notices()).toEqual(["No driving times in most of LondonAdd walking"]);
    // Read it out once, not again after every change.
    const [said] = document.querySelectorAll(".map-top-pills [aria-live] p");
    chooseTrip("evening");
    await route("wasm");
    expect(el(".map-top-pills [aria-live] p")).toBe(said);

    button("Add walking").click();
    expect(next("COMPUTE_ISOCHRONE").payload).toMatchObject({
      accessMode: "walk,drive",
      maxCutoffMins: 45,
      trip: "evening",
    });
    expect([notices(), news()]).toEqual([[], []]);
    expect(window.location.search).toBe("?trip=evening&cutoff=45&access=walk,drive");
  });

  it("replaces the map with a card when its data fails", async () => {
    const query = `?cutoff=45&hex=${h3Index}`;
    await start(query, { engineSource: "demo", failure: "data" });
    const card = el(".load-failed");
    const named = ["aria-labelledby", "aria-describedby"].map(
      (name) => el(`#${card.getAttribute(name)}`).textContent,
    );
    expect(named).toEqual([
      "The map didn't load",
      "Check your connection, then try again.",
    ]);
    expect(document.activeElement).toBe(card);
    expect(button("Try again")).toBeDefined();
    // Nothing is made up until someone asks, and the address stays.
    expect([requests, notices(), features()]).toEqual([[], [], []]);
    expect(window.location.search).toBe(query);

    button("See an example with made-up figures").click();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(el(".load-failed")).toBeNull();
    expect(el(".app-shell").className).not.toContain("load-failed");
    await route();
    expect(features()).toHaveLength(1);
    expect(notices()).toEqual(["Made-up figuresTry the real map"]);
    expect(news()).toEqual(["Made-up figures"]);
  });

  it.each([
    "?cutoff=45&access=walk,drive&speed=faster&parking=10",
    "?access=drive-only",
  ])("keeps %s for the real map while the example shows", async (query) => {
    await start(query, { engineSource: "demo", failure: "data" });
    button("See an example with made-up figures").click();
    await vi.waitFor(() => expect(requests).not.toHaveLength(0));
    chooseTrip("evening");
    button("Share").click();
    expect(window.location.search).toBe(query);
    // A saved search would lack the settings that the example dropped.
    expect(button("Save current").disabled).toBe(true);
  });

  it("marks the example's comparison, and won't export its areas", async () => {
    await start("", { engineSource: "demo" });
    await route();
    const exports = () =>
      [...document.querySelectorAll<HTMLButtonElement>("[data-shortlist-export]")];
    expect(exports()).toEqual([]);
    expect(el(".shortlist-drawer__footer").textContent).toContain(
      "Made-up figures can't be exported",
    );
    expect(el(".comparison-tray__subtitle").textContent).toContain("Made-up figures");
  });

  it("says when the browser is too old, where trying again can't help", async () => {
    await start("", { engineSource: "demo", failure: "browser" });
    expect(el(".load-failed").textContent).toBe(
      "Your browser is too oldUpdate it to see this map.See an example with made-up figures",
    );
    button("See an example with made-up figures").click();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(notices()).toEqual(["Made-up figures"]);
  });

  it("leaves out the example when its worker failed too", async () => {
    await start("?cutoff=45", { type: "ERROR", message: "Broken." } as never);
    await vi.waitFor(() => expect(el(".load-failed")).not.toBeNull());
    expect(button("Try again")).toBeDefined();
    expect(button("See an example with made-up figures")).toBeUndefined();
    expect(window.location.search).toBe("?cutoff=45");
  });
});
