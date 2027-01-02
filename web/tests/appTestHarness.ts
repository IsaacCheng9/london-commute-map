import { expect, vi } from "vitest";
import type { PeopleLookup } from "../src/app/people";
import type { HexFeatureProperties } from "../src/map/hexLayer";
import type {
  RouteLineFeatureCollection,
  RouteStopFeatureCollection,
} from "../src/map/mapController";
import {
  resetHexRegistryForTests,
  setH3TestFallbackForTests,
} from "../src/shared/h3";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { buildHexGeometryBatch } from "../src/worker/hexGeometry";
import type { WorkerRequest, WorkerResponse } from "../src/worker/types";
import { restoreH3TestFallbackForTests } from "./setup";

export const engine = new LondonDemoEngine();
export const h3Index = engine.getStationHex("hatfield")!;
export const secondH3Index = engine.getStationHex("stratford")!;

let clickedH3Index = h3Index;
export function setClickedH3Index(id: string): void {
  clickedH3Index = id;
}

export const requests: WorkerRequest[] = [];
export const listeners = new Map<string, (event: unknown) => void>();
export const onceListeners = new Map<string, Array<(event: unknown) => void>>();
export const sourceSetData = new Map<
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

export const selectedHexOnMap = (): string => {
  const data = getSourceSetData("commute-hexes-selected").mock.lastCall?.[0] as
    | { features?: Array<{ properties?: { h3Index?: string } }> }
    | undefined;
  return data?.features?.[0]?.properties?.h3Index ?? "";
};

/** Show Reset as if no search is remembered, as it could forget one. */
export const rememberNothing = () =>
  vi.spyOn(Storage.prototype, "getItem").mockReturnValue(null);

/** Every set of areas sent to the map, with the newest last. */
export const drawn: (readonly HexFeatureProperties[])[] = [];

/** Figures for an area that replace its own, for the hover text. */
const invented = new Map<unknown, HexFeatureProperties>();

export const setFilter = vi.fn();
export const setPaintProperty = vi.fn();
export const setLayoutProperty = vi.fn();
export const addLayer = vi.fn();
export const easeTo = vi.fn();
export const fitBounds = vi.fn();

function mockHexShapes(): void {
  vi.doMock("../src/map/hexShapes", async () => {
    const { HexShapes } = await vi.importActual<
      typeof import("../src/map/hexShapes")
    >("../src/map/hexShapes");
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
}

// Leave out who lives where unless a test adds it, as some count downloads.
export const noPeople = async (): Promise<PeopleLookup> => () => ({});
let loadPeople = noPeople;
export function setLoadPeople(loader: () => Promise<PeopleLookup>): void {
  loadPeople = loader;
}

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

export const byTimeRequests: Extract<
  WorkerRequest,
  { type: "COMMUTE_BY_TIME" }
>[] = [];

export const backupRequests: Extract<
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

/** Create and activate a fresh mock worker port. */
export function resetPort(): TestWorker {
  port = new TestWorker();
  return port;
}

/** Create a fresh mock worker port and stub global Worker to return it. */
export function stubTestWorker(): TestWorker {
  const nextPort = resetPort();
  vi.stubGlobal(
    "Worker",
    class {
      constructor() {
        return port;
      }
    },
  );
  return nextPort;
}

export async function reply(data: WorkerResponse) {
  const message: WorkerResponse =
    data.type === "ISOCHRONE_RESULT" && !data.payload.hexGeometry
      ? {
          ...data,
          payload: {
            ...data.payload,
            hexGeometry: buildHexGeometryBatch(
              data.payload.cells.map((cell) => cell.h3Index),
            ),
          },
        }
      : data;
  port.dispatchEvent(new MessageEvent("message", { data: message }));
  await Promise.resolve();
}

export function next<T extends WorkerRequest["type"]>(type: T) {
  const request = requests.shift();
  expect(request?.type).toBe(type);
  return request as Extract<WorkerRequest, { type: T }>;
}

/**
 * Take the next explanation request, unless reopening the area replayed its
 * details from cache, which asks nothing.
 */
export function nextExplainIfAsked() {
  return requests[0]?.type === "EXPLAIN_HEX"
    ? next("EXPLAIN_HEX")
    : undefined;
}

export async function route(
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

export const el = (selector: string) =>
  document.querySelector<HTMLElement>(selector)!;

export const chooseTrip = (trip: "morning" | "evening") => {
  const select = el('select[aria-label="Trip"]') as HTMLSelectElement;
  select.value = trip;
  select.dispatchEvent(new Event("change", { bubbles: true }));
};

/** Read each kind of day as its name, with '*' if selected. */
export const kindsOfDay = () =>
  [...document.querySelectorAll<HTMLButtonElement>(".horizon-pill")].map(
    (pill) =>
      pill.textContent +
      (pill.getAttribute("aria-pressed") === "true" ? "*" : ""),
  );

export const clickMap = () =>
  listeners.get("click")!({
    point: { x: 10, y: 10 },
    lngLat: { lat: 51.47, lng: -0.454 },
  });

export const features = () => drawn.at(-1) ?? [];

/** Hover at a point over an area that has these figures. */
export const hover = (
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

export const routeLineCalls = () =>
  (sourceSetData.get("route-overlay-lines")?.mock.calls ?? []).map(
    ([data]) => data as RouteLineFeatureCollection,
  );

export const routeStopCalls = () =>
  (sourceSetData.get("route-overlay-stops")?.mock.calls ?? []).map(
    ([data]) => data as RouteStopFeatureCollection,
  );

export const routeLines = () => routeLineCalls().at(-1);
export const routeStops = () => routeStopCalls().at(-1);

export interface ResetAppHarnessOptions {
  readonly appShell?: boolean;
  readonly offlineFetch?: boolean;
  readonly clearSavedSearches?: boolean;
  readonly fakeTimers?: boolean;
}

const APP_PANELS_HTML =
  '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';

/** Reset mock map, worker, DOM containers, and globals before an app test. */
export function resetAppHarness(options: ResetAppHarnessOptions = {}): void {
  const {
    appShell = false,
    offlineFetch = true,
    clearSavedSearches = false,
    fakeTimers = false,
  } = options;
  if (fakeTimers) vi.useFakeTimers();
  setH3TestFallbackForTests(null);
  resetHexRegistryForTests();
  vi.resetModules();
  mockHexShapes();
  requests.length = 0;
  byTimeRequests.length = 0;
  backupRequests.length = 0;
  listeners.clear();
  onceListeners.clear();
  invented.clear();
  clickedH3Index = h3Index;
  loadPeople = noPeople;
  addLayer.mockClear();
  sourceSetData.clear();
  drawn.length = 0;
  setFilter.mockClear();
  setPaintProperty.mockClear();
  setLayoutProperty.mockClear();
  easeTo.mockClear();
  fitBounds.mockClear();
  vi.spyOn(window, "addEventListener");
  if (clearSavedSearches) {
    window.localStorage.removeItem("lcm.savedSearches.v1");
  }
  document.body.innerHTML = appShell
    ? `<main class="app-shell">${APP_PANELS_HTML}</main>`
    : APP_PANELS_HTML;
  if (offlineFetch) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Offline in unit test");
      }),
    );
  }
  stubTestWorker();
}

/** Tear down window listeners, URL state, timers, and mocks after an app test. */
export function cleanupAppHarness(
  options: { readonly clearLocalStorage?: boolean } = {},
): void {
  window.dispatchEvent(new Event("pagehide"));
  const target: EventTarget = window;
  if (vi.isMockFunction(target.addEventListener)) {
    for (const [type, listener] of vi.mocked(target.addEventListener).mock
      .calls) {
      if (type === "keydown" || type === "pagehide") {
        target.removeEventListener(type, listener);
      }
    }
  }
  if (options.clearLocalStorage) {
    window.localStorage.clear();
  }
  window.history.replaceState(null, "", "/");
  resetHexRegistryForTests();
  restoreH3TestFallbackForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}

/** Reset the harness and boot the app in demo mode with initial hexes routed. */
export async function bootstrapDemoApp(): Promise<void> {
  resetAppHarness();
  await import("../src/main");
  const { requestId } = next("INIT");
  await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
  await route();
  // Leave "load" unfired, as when a basemap tile never responds.
  listeners.get("style.load")?.({});
}
