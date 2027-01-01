// @vitest-environment jsdom
import { cellToLatLng, latLngToCell } from "h3-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMapView } from "../src/app/mapView";
import { setState, state } from "../src/app/store";
import type { HexExplanation } from "../src/worker/types";
import { matchWidth } from "./setup";

type Point = [x: number, y: number];

/** A map that moves at once, unless a test holds it part-way. */
const fake = vi.hoisted(() => ({
  size: [390, 844] as [number, number],
  center: [-0.118, 51.515] as [number, number],
  zoom: 10.1,
  moving: false,
  moves: 0,
  on: new Map<string, (event: object) => void>(),
}));
const world = () => 512 * 2 ** fake.zoom;
const toWorld = ([lng, lat]: Point): Point => [
  ((lng + 180) / 360) * world(),
  (0.5 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / (2 * Math.PI)) * world(),
];
const fromWorld = ([x, y]: Point): Point => [
  (x / world()) * 360 - 180,
  (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / world()))) * 180) / Math.PI,
];
/** Say where a place is on the screen. */
function project(place: Point): Point {
  const [x, y] = toWorld(place);
  const [centerX, centerY] = toWorld(fake.center);
  const [width, height] = fake.size;
  return [x - centerX + width / 2, y - centerY + height / 2];
}

vi.mock("maplibre-gl", () => ({
  default: {
    addProtocol: () => {},
    NavigationControl: class {},
    AttributionControl: class {},
    ScaleControl: class {},
    Map: class {
      on = (name: string, handler: (event: object) => void) =>
        fake.on.set(name, handler);
      once() {}
      addControl() {}
      isMoving = () => fake.moving;
      getZoom = () => fake.zoom;
      getCenter = () => ({ lng: fake.center[0], lat: fake.center[1] });
      getContainer = () => ({
        clientWidth: fake.size[0],
        clientHeight: fake.size[1],
      });
      project(place: Point) {
        const [x, y] = project(place);
        return { x, y };
      }
      easeTo(move: { center: Point; zoom: number; offset?: Point }) {
        const [x, y] = move.offset ?? [0, 0];
        fake.zoom = move.zoom;
        const [worldX, worldY] = toWorld(move.center);
        fake.center = fromWorld([worldX - x, worldY - y]);
        fake.moves += 1;
      }
      panBy([x, y]: Point) {
        const [worldX, worldY] = toWorld(fake.center);
        fake.center = fromWorld([worldX + x, worldY + y]);
        fake.moves += 1;
      }
      cameraForBounds(
        [southWest, northEast]: [Point, Point],
        { padding, maxZoom }: {
          padding: Record<"top" | "bottom" | "left" | "right", number>;
          maxZoom: number;
        },
      ) {
        const { top, bottom, left, right } = padding;
        const [width, height] = fake.size;
        const [west, south] = toWorld(southWest);
        const [east, north] = toWorld(northEast);
        const zoomIn = Math.min(
          (width - left - right) / (east - west),
          (height - top - bottom) / (south - north),
        );
        const zoom = Math.min(maxZoom, fake.zoom + Math.log2(zoomIn));
        const scale = 2 ** (zoom - fake.zoom);
        const center = fromWorld([
          (west + east + (right - left) / scale) / 2,
          (north + south + (bottom - top) / scale) / 2,
        ]);
        return { center, zoom };
      }
      fitBounds(bounds: [Point, Point], options: never) {
        Object.assign(fake, this.cameraForBounds(bounds, options));
        fake.moves += 1;
      }
      queryRenderedFeatures() {}
    },
  },
}));

const EAST_DULWICH = latLngToCell(51.462, -0.078, 9);
const EAST_CROYDON = latLngToCell(51.3755, -0.0925, 9);
const OPENING_VIEW = { center: [-0.118, 51.515], zoom: 10.1 };

let windowWidth: number;
let sheetHeight: number;
let details: HexExplanation | null;
let resizeSheet: () => void;
let view: ReturnType<typeof createMapView>;

const sheet = () => document.querySelector<HTMLElement>("#sheet")!;
const at = (h3Index: string) => {
  const [lat, lng] = cellToLatLng(h3Index);
  return project([lng, lat]);
};
const getView = () => ({
  center: fake.center.map((value) => Number(value.toFixed(6))),
  zoom: fake.zoom,
});

/** Choose an area, whose details can arrive in two steps. */
function choose(h3Index: string, patch: Partial<HexExplanation> = {}): void {
  setState({ selectedHexId: h3Index });
  sheet().hidden = false;
  // Only these matter to the map.
  details = { h3Index, legs: [], ...patch } as unknown as HexExplanation;
  view.keepPlacesInView();
}

function tap(h3Index: string, patch?: Partial<HexExplanation>): void {
  const { callbacks } = view.mapController as unknown as {
    callbacks: { onHexClick: (h3Index: string) => void };
  };
  callbacks.onHexClick(h3Index);
  choose(h3Index, patch);
}

function close(): void {
  setState({ selectedHexId: null });
  sheet().hidden = true;
  details = null;
  view.keepPlacesInView();
}

/** Move the map by hand. */
function drag(center: Point): void {
  fake.on.get("movestart")!({ originalEvent: new Event("touchmove") });
  fake.center = center;
}

function setSheetHeight(height: number): void {
  sheetHeight = height;
  resizeSheet();
  vi.runOnlyPendingTimers();
}

beforeEach(() => {
  vi.useFakeTimers();
  windowWidth = 390;
  sheetHeight = 506;
  details = null;
  Object.assign(fake, {
    ...{ size: [390, 844], center: [-0.118, 51.515], zoom: 10.1 },
    ...{ moving: false, moves: 0 },
  });
  window.matchMedia = (query) => matchWidth(query, windowWidth);
  window.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) {
      resizeSheet = () => callback([], this);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  document.body.innerHTML =
    '<main style="--sheet-top: 108px"><div id="map"></div><aside id="filters"></aside><aside id="sheet" hidden></aside><aside id="list"></aside><aside id="comparison"><div class="comparison-tray"></div></aside><div id="key"></div></main>';
  const el = (id: string) => document.getElementById(id)!;
  Object.defineProperty(el("map"), "clientHeight", { get: () => fake.size[1] });
  Object.defineProperty(sheet(), "offsetHeight", { get: () => sheetHeight });
  setState({
    ...{ selectedHexId: null, loading: false, coupleMode: false },
    ...{ comparisonOpen: false, mobileSheetExpanded: false },
    pinA: { lat: 51.4952, lng: -0.1441, label: "Victoria" },
    pinB: { lat: 51.5035, lng: -0.0187, label: "Canary Wharf" },
  });
  view = createMapView({
    mapEl: el("map"),
    panelEl: el("filters"),
    inspectorEl: sheet(),
    shortlistEl: el("list"),
    comparisonEl: el("comparison"),
    mapKeyEl: el("key"),
    makeWayForDetails: () => {},
    selectHex: async () => {},
    getShownDetails: () => details,
    onPinDropped: () => {},
  });
});

describe("the map above a phone's details", () => {
  it("zooms in on a tapped area, without waiting for its route", () => {
    tap(EAST_DULWICH, { loading: true });
    expect(fake.zoom).toBe(11.75);
    const [x, y] = at(EAST_DULWICH);
    // In the middle third of the map between the top bar and the sheet, but
    // to the lower right, as work is up and to the left.
    expect(x).toBeCloseTo(195 + 390 / 6);
    expect(y).toBeCloseTo(223 + 230 / 6);
    // The rest of the details must not move it again.
    choose(EAST_DULWICH);
    expect(fake.moves).toBe(1);
  });

  it("never zooms out for a tap", () => {
    fake.zoom = 13.4;
    tap(EAST_DULWICH);
    expect(fake.zoom).toBe(13.4);
  });

  it("zooms in on a tapped area that was open with its whole route", () => {
    choose(EAST_CROYDON);
    expect(fake.zoom).toBeLessThan(11);
    tap(EAST_CROYDON);
    expect(fake.zoom).toBe(11.75);
    close();
    expect(getView()).toEqual(OPENING_VIEW);
  });

  it("fits an area from a list, its route and both workplaces", () => {
    const reading = { lat: 51.4588, lng: -0.9719, label: "Reading" };
    setState({ coupleMode: true, pinB: reading });
    choose(EAST_CROYDON, { loading: true });
    expect(fake.moves).toBe(0);
    // A detour through Ealing makes the route wider than its ends.
    const ealing = [51.515, -0.3018] as const;
    choose(EAST_CROYDON, {
      legs: [
        {
          ...{ mode: "tube", routeName: "Line", fromStop: "A", toStop: "B" },
          ...{ fromCoords: [-0.0925, 51.3755], toCoords: [ealing[1], ealing[0]] },
        },
      ] as unknown as HexExplanation["legs"],
    });
    for (const [lng, lat] of [
      [-0.0925, 51.3755],
      [ealing[1], ealing[0]],
      [state.pinA.lng, state.pinA.lat],
      [state.pinB.lng, state.pinB.lat],
    ] as Point[]) {
      const [x, y] = project([lng, lat]);
      expect(x).toBeGreaterThan(50);
      expect(x).toBeLessThan(340);
      expect(y).toBeGreaterThan(108 + 49);
      expect(y).toBeLessThan(338 - 29);
    }
  });

  it("goes back to the view from before the first area", () => {
    tap(EAST_DULWICH);
    choose(EAST_CROYDON);
    close();
    expect(getView()).toEqual(OPENING_VIEW);
    // A tap can stop the map on its way back.
    fake.center = [-0.1, 51.48];
    tap(EAST_DULWICH);
    close();
    expect(getView()).toEqual(OPENING_VIEW);
  });

  it("stays where the user moves the map, and goes back there later", () => {
    tap(EAST_DULWICH);
    drag([-0.2, 51.4]);
    close();
    expect(getView().center).toEqual([-0.2, 51.4]);
    tap(EAST_DULWICH);
    drag([-0.3, 51.45]);
    tap(EAST_CROYDON);
    expect(getView().center).not.toEqual([-0.3, 51.45]);
    close();
    expect(getView().center).toEqual([-0.3, 51.45]);
  });

  it("slides an area up for a taller sheet only while map is left", () => {
    choose(EAST_CROYDON);
    const { moves, zoom } = fake;
    setSheetHeight(700);
    expect(fake.moves).toBe(moves);
    setSheetHeight(600);
    expect(at(EAST_CROYDON)[1]).toBeCloseTo(244 - 28);
    expect(fake.zoom).toBe(zoom);
    // Shorter again, the area is still in sight.
    setSheetHeight(506);
    expect(fake.moves).toBe(moves + 1);
  });

  it("waits for a move to end before it slides", () => {
    choose(EAST_CROYDON);
    const { moves } = fake;
    fake.moving = true;
    setSheetHeight(600);
    expect(fake.moves).toBe(moves);
    fake.moving = false;
    vi.runOnlyPendingTimers();
    expect(fake.moves).toBe(moves + 1);
  });

  it("keeps the area in sight when the window changes size", () => {
    choose(EAST_CROYDON);
    // Browser bars take some of the map, as MapLibre keeps its centre.
    fake.size = [390, 760];
    fake.on.get("resize")!({});
    vi.runOnlyPendingTimers();
    expect(at(EAST_CROYDON)[1]).toBeCloseTo(254 - 28);
  });

  it("leaves a map that the user moved alone when the sheet grows", () => {
    choose(EAST_CROYDON);
    drag([-0.2, 51.5]);
    const { moves } = fake;
    setSheetHeight(600);
    expect(fake.moves).toBe(moves);
  });

  it("stays on the open area when its workplace or times change", async () => {
    tap(EAST_DULWICH);
    const before = getView();
    view.flyTo(-0.0187, 51.5035, 12);
    await Promise.resolve();
    setState({ pinA: state.pinB, loading: true });
    view.keepPlacesInView();
    setState({ loading: false });
    choose(EAST_DULWICH, { loading: true });
    choose(EAST_DULWICH);
    expect(getView()).toEqual(before);
  });

  it("flies to a workplace with no area open, and stays there", async () => {
    tap(EAST_DULWICH);
    close();
    view.flyTo(-0.0187, 51.5035, 12);
    await Promise.resolve();
    expect(getView()).toEqual({ center: [-0.0187, 51.5035], zoom: 12 });
    tap(EAST_DULWICH);
    close();
    expect(getView()).toEqual({ center: [-0.0187, 51.5035], zoom: 12 });
  });

  it.each([
    ["shows both workplaces, and stays there", false],
    ["stays on an open area when a second workplace is added", true],
  ])("%s", (_, isOpen) => {
    tap(EAST_DULWICH);
    if (!isOpen) close();
    const before = getView();
    setState({ coupleMode: true });
    view.showWorkplaces();
    const after = getView();
    if (isOpen) return expect(after).toEqual(before);
    for (const { lat, lng } of [state.pinA, state.pinB]) {
      const [x, y] = project([lng, lat]);
      expect(x).toBe(Math.min(Math.max(x, 0), 390));
      expect(y).toBe(Math.min(Math.max(y, 120), 844 - 190));
    }
    tap(EAST_DULWICH);
    close();
    expect(getView()).toEqual(after);
  });

  it("goes back to the first view after a search opens an area", async () => {
    view.flyTo(-0.0925, 51.3755, 12);
    choose(EAST_CROYDON);
    await Promise.resolve();
    close();
    expect(getView()).toEqual(OPENING_VIEW);
  });

  it("forgets the view when an area closes in a wide window", () => {
    tap(EAST_DULWICH);
    windowWidth = 1920;
    close();
    windowWidth = 390;
    fake.center = [-0.2, 51.4];
    tap(EAST_DULWICH);
    close();
    expect(getView().center).toEqual([-0.2, 51.4]);
  });

  it("fits the route of an area that was tapped and closed too soon", () => {
    view.mapController["callbacks"].onHexClick!(EAST_CROYDON);
    setState({ selectedHexId: EAST_CROYDON });
    close();
    choose(EAST_CROYDON);
    expect(fake.zoom).toBeLessThan(11);
  });

  it("flies straight to an area on wide windows, and not back", () => {
    windowWidth = 1920;
    fake.size = [1920, 1080];
    tap(EAST_DULWICH);
    expect(fake.moves).toBe(0);
    view.flyTo(-0.0925, 51.3755, 12);
    choose(EAST_CROYDON);
    const { moves } = fake;
    setSheetHeight(900);
    close();
    expect(fake.moves).toBe(moves);
    expect(getView()).toEqual({ center: [-0.0925, 51.3755], zoom: 12 });
  });

  it("shows both workplaces between the list and the details on a computer", () => {
    windowWidth = 1640;
    fake.size = [1640, 1000];
    window.innerWidth = 1640;
    const place = (element: Element, left: number, right: number) =>
      (element.getBoundingClientRect = () => new DOMRect(left, 16, right - left, 600));
    const list = document.querySelector("#list")!;
    list.innerHTML =
      '<div class="shortlist-panel--expanded"><div class="shortlist-drawer"></div></div>';
    place(document.querySelector("#filters")!, 16, 388);
    place(list.querySelector(".shortlist-drawer")!, 404, 748);
    place(sheet(), 1194, 1586);
    choose(EAST_DULWICH);
    // Richmond would otherwise be under the list, or Canary Wharf the details.
    setState({ coupleMode: true, pinA: { lat: 51.463, lng: -0.3014, label: "Richmond" } });
    view.showWorkplaces();
    for (const { lat, lng } of [state.pinA, state.pinB]) {
      const [x] = project([lng, lat]);
      expect(x).toBe(Math.min(Math.max(x, 748), 1194));
    }
  });
});
