// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AspectKey } from "../src/map/areaAspects";
import { CommuteMapController } from "../src/map/mapController";
import { MADE_BY_HTML } from "../src/ui/madeBy";
import {
  buildTflStatusSnapshot,
  parseTflStatusResponse,
} from "../src/ui/tflStatus";
import type { HexFeatureProperties, MapOverlayMode } from "../src/map/hexLayer";
import { HexShapes } from "../src/map/hexShapes";
import type { SchoolKey, TransitMode } from "../src/worker/types";

const mockState = vi.hoisted(() => {
  const attributionCalls: unknown[] = [];
  const scaleCalls: Array<{ maxWidth?: number; unit?: string } | undefined> =
    [];
  const removedControls: unknown[] = [];
  const onceListeners = new Map<string, Array<(event: unknown) => void>>();
  const onListeners = new Map<string, (event: unknown) => void>();
  const layerListeners = new Map<string, (event: unknown) => void>();
  const addedSources = new Map<string, Record<string, unknown>>();
  const addedLayers: Array<Record<string, unknown>> = [];
  const layersAbove = new Map<unknown, string>();
  const sourceData = new Map<string, unknown[]>();
  const featureStates: unknown[] = [];
  const paintProps: Array<readonly [string, string, unknown]> = [];
  const filters = new Map<string, unknown>();
  const layoutProps: Array<readonly [string, string, unknown]> = [];
  const setFeatureState = vi.fn((_target: unknown, state: unknown) => {
    featureStates.push(state);
  });
  const setPaintProperty = vi.fn(
    (layerId: string, name: string, value: unknown) => {
      paintProps.push([layerId, name, value]);
    },
  );
  let renderedFeaturesByLayer = new Map<string, Array<Record<string, unknown>>>();
  let mountAttributionMode: "immediate" | "deferred" = "immediate";
  const resize = vi.fn();

  class MockAttributionControl {
    public readonly options: { compact?: boolean } | undefined;
    public element: HTMLElement | null = null;

    constructor(options?: { compact?: boolean }) {
      this.options = options;
      attributionCalls.push(options);
    }
  }

  class MockScaleControl {
    public readonly options: { maxWidth?: number; unit?: string } | undefined;

    constructor(options?: { maxWidth?: number; unit?: string }) {
      this.options = options;
      scaleCalls.push(options);
    }
  }

  return {
    resize,
    attributionCalls,
    scaleCalls,
    removedControls,
    onceListeners,
    onListeners,
    layerListeners,
    addedSources,
    addedLayers,
    layersAbove,
    sourceData,
    layoutProps,
    featureStates,
    paintProps,
    setFeatureState,
    setPaintProperty,
    filters,
    getRenderedFeatures: (layers?: readonly string[]) => {
      if (!layers) return [];
      const out: Array<Record<string, unknown>> = [];
      for (const layer of layers) {
        out.push(...(renderedFeaturesByLayer.get(layer) ?? []));
      }
      return out;
    },
    setRenderedFeatures: (
      layer: string,
      features: Array<Record<string, unknown>>,
    ) => {
      renderedFeaturesByLayer.set(layer, features);
    },
    clearRenderedFeatures: () => {
      renderedFeaturesByLayer = new Map();
    },
    getMountAttributionMode: () => mountAttributionMode,
    setMountAttributionMode: (mode: "immediate" | "deferred") => {
      mountAttributionMode = mode;
    },
    MockAttributionControl,
    MockScaleControl,
  };
});

vi.mock("maplibre-gl", () => ({
  default: {
    addProtocol: vi.fn(),
    NavigationControl: class {},
    AttributionControl: mockState.MockAttributionControl,
    ScaleControl: mockState.MockScaleControl,
    Map: class {
      private readonly container: HTMLElement;

      constructor(options: { container: HTMLElement }) {
        this.container = options.container;
      }

      on(name: string, ...args: unknown[]) {
        const handler = args.at(-1) as (event: unknown) => void;
        mockState.onListeners.set(name, handler);
        if (typeof args[0] === "string") {
          mockState.layerListeners.set(`${name}:${args[0]}`, handler);
        }
      }

      once(name: string, listener: (event: unknown) => void) {
        const list = mockState.onceListeners.get(name) ?? [];
        list.push(listener);
        mockState.onceListeners.set(name, list);
      }

      addControl(control: unknown) {
        if (control instanceof mockState.MockAttributionControl) {
          const details = document.createElement("details");
          details.className = "maplibregl-ctrl maplibregl-ctrl-attrib";
          if (
            control.options?.compact &&
            mockState.getMountAttributionMode() === "immediate"
          ) {
            details.classList.add(
              "maplibregl-compact",
              "maplibregl-compact-show",
            );
            details.setAttribute("open", "");
          } else if (!control.options?.compact) {
            details.setAttribute("open", "");
          }
          control.element = details;
          this.container.appendChild(details);
        }
      }

      removeControl(control: unknown) {
        mockState.removedControls.push(control);
        if (
          control instanceof mockState.MockAttributionControl &&
          control.element
        ) {
          control.element.remove();
          control.element = null;
        }
      }

      addSource(id: string, spec: Record<string, unknown> = {}) {
        mockState.addedSources.set(id, spec);
      }
      addLayer(layer: Record<string, unknown>, beforeId?: string) {
        mockState.addedLayers.push(layer);
        if (beforeId) mockState.layersAbove.set(layer.id, beforeId);
      }
      getSource(id: string) {
        if (!mockState.addedSources.has(id)) return undefined;
        return {
          setData: (data: unknown) => {
            const list = mockState.sourceData.get(id) ?? [];
            list.push(data);
            mockState.sourceData.set(id, list);
          },
        };
      }
      isSourceLoaded = () => true;
      refreshTiles() {}
      triggerRepaint() {}
      setFeatureState = mockState.setFeatureState;
      setFilter(layerId: string, filter: unknown) {
        mockState.filters.set(layerId, filter);
      }
      setPaintProperty = mockState.setPaintProperty;
      setLayoutProperty(layerId: string, name: string, value: unknown) {
        mockState.layoutProps.push([layerId, name, value]);
      }
      queryRenderedFeatures(_point: unknown, options?: { layers?: string[] }) {
        return mockState.getRenderedFeatures(options?.layers);
      }
      getCanvas() {
        return document.body;
      }
      getZoom() {
        return 10;
      }
      easeTo() {}
      resize = mockState.resize;
      remove() {}
    },
    Marker: class {
      constructor(private options: { element: HTMLElement }) {}
      setLngLat() {
        return this;
      }
      getElement() {
        return this.options.element;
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

function fireOnce(eventName: string): void {
  const handlers = mockState.onceListeners.get(eventName) ?? [];
  mockState.onceListeners.delete(eventName);
  for (const handler of handlers) {
    handler({});
  }
}

const HEX_ID = "89195da49b7ffff";

/** Show one area on the map, and return it as MapLibre finds it. */
function showHex(
  controller: CommuteMapController,
  figures: Partial<HexFeatureProperties>,
) {
  const hex: HexFeatureProperties = {
    h3Index: HEX_ID,
    activeMins: 42,
    fits: true,
    scheduledMins: 30,
    p50Mins: 35,
    p90Mins: 42,
    fragilityMins: 12,
    medianRentGbp: 1500,
    rentBedrooms: "1bed",
    totalGbp: -1,
    totalUpTo: false,
    medianPriceKGbp: 365,
    crimeRatePer1k: 0,
    ...figures,
  };
  controller.setHexData([hex]);
  return { id: 0, properties: {} };
}

describe("CommuteMapController attribution and scale controls", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    mockState.attributionCalls.length = 0;
    mockState.scaleCalls.length = 0;
    mockState.removedControls.length = 0;
    mockState.onceListeners.clear();
    mockState.onListeners.clear();
    mockState.layerListeners.clear();
    mockState.clearRenderedFeatures();
    mockState.addedSources.clear();
    mockState.addedLayers.length = 0;
    mockState.layersAbove.clear();
    mockState.sourceData.clear();
    mockState.featureStates.length = 0;
    mockState.paintProps.length = 0;
    mockState.setFeatureState.mockClear();
    mockState.setPaintProperty.mockClear();
    mockState.layoutProps.length = 0;
    mockState.setMountAttributionMode("immediate");
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    [undefined, []],
    [
      "https://tiles.example.test/london.pmtiles",
      [
        "commute-hexes-fill",
        "fit-line",
        "transit-network-lines-casing",
        "transit-network-lines",
        "transit-network-stations",
      ],
    ],
  ])("draws place names over the colours and lines of %s", (url, under) => {
    const controller = new CommuteMapController(container, url, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });
    fireOnce("style.load");
    // The demo's pictures have no layer of names, and MapLibre would refuse to
    // add a layer under one that doesn't exist.
    expect(Object.fromEntries(mockState.layersAbove)).toEqual(
      Object.fromEntries(under.map((id) => [id, "places-labels"])),
    );
    expect(mockState.addedLayers.length).toBe(12);
    controller.dispose();
  });

  it("outlines areas that arrive before the map is ready", () => {
    const update = vi.spyOn(HexShapes.prototype, "update");
    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });
    controller.setHexData([], true);
    expect(update).not.toHaveBeenCalled();
    fireOnce("style.load");
    expect(update.mock.calls).toEqual([[[], true]]);
    controller.dispose();
  });

  it("uses compact attribution and 72px scale on mobile and collapses expanded details immediately", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("max-width: 768px"),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });

    expect(mockState.attributionCalls).toMatchObject([
      {
        compact: true,
        customAttribution: expect.stringContaining("Developed by"),
      },
    ]);
    // MapLibre takes any <svg> out of this line without a word.
    expect(JSON.stringify(mockState.attributionCalls)).not.toContain("<svg");
    expect(mockState.scaleCalls).toEqual([{ maxWidth: 72, unit: "metric" }]);

    const attrib = container.querySelector<HTMLElement>(
      ".maplibregl-ctrl-attrib",
    )!;
    expect(attrib.classList.contains("maplibregl-compact")).toBe(true);
    expect(attrib.classList.contains("maplibregl-compact-show")).toBe(false);
    expect(attrib.hasAttribute("open")).toBe(false);

    // User manually expanding attribution later stays open across style.load / load.
    attrib.classList.add("maplibregl-compact-show");
    attrib.setAttribute("open", "");
    fireOnce("style.load");
    fireOnce("load");
    expect(attrib.classList.contains("maplibregl-compact-show")).toBe(true);
    expect(attrib.hasAttribute("open")).toBe(true);

    controller.dispose();
  });

  it("collapses compact attribution immediately via MutationObserver when MapLibre expands it after style metadata arrives", async () => {
    mockState.setMountAttributionMode("deferred");
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("max-width: 768px"),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });

    const attrib = container.querySelector<HTMLElement>(
      ".maplibregl-ctrl-attrib",
    )!;
    // Simulate MapLibre sourcedata adding compact + compact-show + open before load fires.
    attrib.classList.add("maplibregl-compact", "maplibregl-compact-show");
    attrib.setAttribute("open", "");

    // MutationObserver runs as a microtask without waiting for map load.
    await Promise.resolve();
    expect(attrib.classList.contains("maplibregl-compact-show")).toBe(false);
    expect(attrib.hasAttribute("open")).toBe(false);

    // Subsequent manual user toggle stays open.
    attrib.classList.add("maplibregl-compact-show");
    attrib.setAttribute("open", "");
    await Promise.resolve();
    expect(attrib.classList.contains("maplibregl-compact-show")).toBe(true);
    expect(attrib.hasAttribute("open")).toBe(true);

    controller.dispose();
  });

  it("uses non-compact attribution and 110px scale on desktop viewports", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });

    expect(mockState.attributionCalls).toMatchObject([{ compact: false }]);
    expect(mockState.scaleCalls).toEqual([{ maxWidth: 110, unit: "metric" }]);

    const attrib = container.querySelector<HTMLElement>(
      ".maplibregl-ctrl-attrib",
    )!;
    expect(attrib.hasAttribute("open")).toBe(true);

    controller.dispose();
  });

  it.each([
    { width: 769, credit: undefined },
    { width: 1099, credit: undefined },
    { width: 1100, credit: MADE_BY_HTML },
  ])("credits the developer beside the map's sources only where the line fits: $width px", ({
    width,
    credit,
  }) => {
    vi.stubGlobal("innerWidth", width);
    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });

    expect(mockState.attributionCalls).toEqual([
      { compact: false, customAttribution: credit },
    ]);
    controller.dispose();
  });

  it("matches coarse-pointer viewports and dynamically swaps compact attribution on media query changes", () => {
    let matchesCompact = false;
    const changeListeners = new Set<(event: MediaQueryListEvent) => void>();
    const queriedMedia: string[] = [];
    const removeEventListener = vi.fn(
      (_event: string, cb: (event: MediaQueryListEvent) => void) => {
        changeListeners.delete(cb);
      },
    );

    vi.stubGlobal("matchMedia", (query: string) => {
      queriedMedia.push(query);
      return {
        get matches() {
          return matchesCompact;
        },
        media: query,
        addEventListener: (
          _event: string,
          cb: (event: MediaQueryListEvent) => void,
        ) => {
          changeListeners.add(cb);
        },
        removeEventListener,
      };
    });

    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });

    expect(queriedMedia).toContain(
      "(max-width: 768px), (hover: none) and (pointer: coarse)",
    );
    expect(mockState.attributionCalls).toMatchObject([{ compact: false }]);
    expect(mockState.scaleCalls).toEqual([{ maxWidth: 110, unit: "metric" }]);

    // Rotating to portrait / matching compact query swaps to compact attribution and collapses immediately.
    matchesCompact = true;
    for (const cb of changeListeners) {
      cb({ matches: true } as MediaQueryListEvent);
    }
    expect(mockState.removedControls).toHaveLength(2);
    expect(mockState.attributionCalls).toMatchObject([
      { compact: false },
      { compact: true },
    ]);
    expect(mockState.scaleCalls).toEqual([
      { maxWidth: 110, unit: "metric" },
      { maxWidth: 72, unit: "metric" },
    ]);
    const compactAttrib = container.querySelector<HTMLElement>(
      ".maplibregl-ctrl-attrib",
    )!;
    expect(compactAttrib.classList.contains("maplibregl-compact")).toBe(true);
    expect(compactAttrib.classList.contains("maplibregl-compact-show")).toBe(
      false,
    );
    expect(compactAttrib.hasAttribute("open")).toBe(false);

    // Switching back to desktop swaps back to non-compact attribution.
    matchesCompact = false;
    for (const cb of changeListeners) {
      cb({ matches: false } as MediaQueryListEvent);
    }
    expect(mockState.attributionCalls).toMatchObject([
      { compact: false },
      { compact: true },
      { compact: false },
    ]);
    const desktopAttrib = container.querySelector<HTMLElement>(
      ".maplibregl-ctrl-attrib",
    )!;
    expect(desktopAttrib.classList.contains("maplibregl-compact")).toBe(false);
    expect(desktopAttrib.hasAttribute("open")).toBe(true);

    controller.dispose();
    expect(removeEventListener).toHaveBeenCalledTimes(1);
    expect(changeListeners.size).toBe(0);
  });

  it("layers transit network above hex fill and below selected hex and routes, handles pre-load calls, and formats fragility tooltips", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });

    const sampleOverlay = {
      lines: {
        type: "FeatureCollection" as const,
        features: [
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
        features: [
          {
            type: "Feature" as const,
            properties: { name: "King's Cross St. Pancras", color: "#0098D4" },
            geometry: {
              type: "Point" as const,
              coordinates: [-0.1238, 51.5308] as const,
            },
          },
        ],
      },
    };

    // Calls before style.load are queued and applied cleanly on style.load.
    controller.setTransitLinesVisible(true);
    controller.setTransitNetwork(sampleOverlay);
    expect(mockState.sourceData.size).toBe(0);
    expect(mockState.layoutProps).toHaveLength(0);

    fireOnce("style.load");

    const layerIds = mockState.addedLayers.map((l) => String(l.id));
    const fillIdx = layerIds.indexOf("commute-hexes-fill");
    const casingIdx = layerIds.indexOf("transit-network-lines-casing");
    const linesIdx = layerIds.indexOf("transit-network-lines");
    const stationsIdx = layerIds.indexOf("transit-network-stations");
    const selectedIdx = layerIds.indexOf("commute-hexes-selected");
    const routeIdx = layerIds.indexOf("route-overlay-lines");

    expect(fillIdx).toBeGreaterThanOrEqual(0);
    // Vector layers need their source-layer; selected hex uses a 1-feature GeoJSON source.
    expect(mockState.addedLayers[fillIdx]!["source-layer"]).toBe("hexes");
    const fitLineIdx = layerIds.indexOf("fit-line");
    expect(mockState.addedSources.get("fit-line")).toEqual({
      type: "vector",
      tiles: ["fit-line://{z}/{x}/{y}"],
    });
    expect(mockState.addedLayers[fitLineIdx]!["source-layer"]).toBe("fit-line");
    expect(mockState.addedSources.get("commute-hexes-selected")).toEqual({
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
    expect(mockState.addedLayers[selectedIdx]!.source).toBe(
      "commute-hexes-selected",
    );
    expect(mockState.addedLayers[selectedIdx]!["source-layer"]).toBeUndefined();
    expect(fitLineIdx).toBeGreaterThan(fillIdx);
    expect(casingIdx).toBeGreaterThan(fitLineIdx);
    expect(linesIdx).toBeGreaterThan(casingIdx);
    expect(stationsIdx).toBeGreaterThan(linesIdx);
    expect(selectedIdx).toBeGreaterThan(stationsIdx);
    expect(routeIdx).toBeGreaterThan(selectedIdx);

    const stationsLayer = mockState.addedLayers[stationsIdx]!;
    expect(stationsLayer.minzoom).toBe(11);
    expect(
      (mockState.addedLayers[linesIdx]!.layout as { visibility?: string })
        ?.visibility,
    ).toBe("visible");

    expect(mockState.sourceData.get("transit-network-lines")?.at(-1)).toEqual(
      sampleOverlay.lines,
    );
    expect(
      mockState.sourceData.get("transit-network-stations")?.at(-1),
    ).toEqual(sampleOverlay.stations);

    // Toggling visibility after load updates all 3 transit network layers.
    controller.setTransitLinesVisible(false);
    expect(mockState.layoutProps).toEqual([
      ["transit-network-lines-casing", "visibility", "none"],
      ["transit-network-lines", "visibility", "none"],
      ["transit-network-stations", "visibility", "none"],
    ]);

    // Fragility overlay tooltip displays delay spread alongside active commute time.
    controller.setOverlayMode("fragility");
    const tooltip = container.querySelector<HTMLElement>(".map-tooltip")!;
    mockState.onListeners.get("mousemove")?.({
      point: { x: 100, y: 120 },
      features: [
        showHex(controller, {
          bestStationName: "Hatfield",
          walkMins: 5,
          accessMode: "walk",
          activeMins: 42,
          fragilityMins: 14,
          medianRentGbp: 1500,
          medianPriceKGbp: 365,
          rentBedrooms: "1bed",
        }),
      ],
    });
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toContain("42 min");
    expect(tooltip.textContent).toContain("Delay risk: +14m on a bad day");

    mockState.onListeners.get("mousemove")?.({
      point: { x: 100, y: 120 },
      features: [
        showHex(controller, {
          activeMins: 42,
          fragilityMins: -1,
          medianRentGbp: 1500,
          medianPriceKGbp: 365,
        }),
      ],
    });
    expect(tooltip.textContent).toContain("Delay risk: No data");

    controller.dispose();
  });

  it("answers no hover or click on an area that is not shown", () => {
    const onHexClick = vi.fn();
    const controller = new CommuteMapController(container, undefined, {
      onHexClick,
      onPinDropped: vi.fn(),
    });
    fireOnce("style.load");
    const shape = showHex(controller, {});
    const other = { properties: { h3Index: "89194ad14d3ffff" } };
    const tooltip = container.querySelector<HTMLElement>(".map-tooltip")!;
    const hover = (features: unknown[]) =>
      mockState.layerListeners.get("mousemove:commute-hexes-fill")!({
        point: { x: 100, y: 120 },
        features,
      });
    const click = (features: Record<string, unknown>[]) => {
      mockState.setRenderedFeatures("commute-hexes-fill", features);
      mockState.onListeners.get("click")!({ point: { x: 100, y: 120 } });
    };

    // A point on an edge touches both areas, so answer for the one shown.
    hover([other, shape]);
    expect(tooltip.textContent).toContain("42 min");
    click([other, shape]);
    expect(onHexClick).toHaveBeenCalledExactlyOnceWith(HEX_ID);

    // MapLibre reports no leaving here, as there is still a shape below.
    hover([other]);
    expect(tooltip.hidden).toBe(true);
    expect(document.body.style.cursor).toBe("");
    click([other]);

    controller.setHexData([]);
    hover([shape]);
    expect(tooltip.hidden).toBe(true);
    click([shape]);
    expect(onHexClick).toHaveBeenCalledOnce();
    controller.dispose();
  });

  it("outlines the selected area via a 1-feature GeoJSON polygon only while it is shown", () => {
    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });
    fireOnce("style.load");
    const selectedData = () =>
      mockState.sourceData.get("commute-hexes-selected")?.at(-1) as
        | {
            type: string;
            features: Array<{
              properties: { h3Index: string };
              geometry: { type: string; coordinates: number[][][] };
            }>;
          }
        | undefined;
    showHex(controller, {});
    // No setFilter call is ever made on the vector tile source.
    expect(mockState.filters.has("commute-hexes-selected")).toBe(false);

    controller.setSelectedHex(HEX_ID);
    expect(selectedData()?.features).toHaveLength(1);
    expect(selectedData()?.features[0]?.properties.h3Index).toBe(HEX_ID);
    expect(selectedData()?.features[0]?.geometry.type).toBe("Polygon");
    expect(selectedData()?.features[0]?.geometry.coordinates[0]).toHaveLength(7);

    // Repeating the same selected hex does not trigger redundant setData calls.
    const countBefore =
      mockState.sourceData.get("commute-hexes-selected")?.length ?? 0;
    controller.setSelectedHex(HEX_ID);
    expect(mockState.sourceData.get("commute-hexes-selected")?.length).toBe(
      countBefore,
    );

    controller.setHexData([]);
    expect(selectedData()?.features).toEqual([]);
    showHex(controller, {});
    expect(selectedData()?.features).toHaveLength(1);
    expect(selectedData()?.features[0]?.properties.h3Index).toBe(HEX_ID);

    controller.setSelectedHex(null);
    expect(selectedData()?.features).toEqual([]);
    expect(mockState.filters.has("commute-hexes-selected")).toBe(false);
    controller.dispose();
  });

  it("labels a transport line above an area that is not shown", () => {
    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });
    controller.setTransitLinesVisible(true);
    fireOnce("style.load");
    const tooltip = container.querySelector<HTMLElement>(".map-tooltip")!;
    const shape = showHex(controller, {});
    mockState.setRenderedFeatures("commute-hexes-fill", [shape]);
    const hover = () =>
      mockState.layerListeners.get("mousemove:transit-network-lines")!({
        point: { x: 100, y: 120 },
        features: [{ properties: { lineName: "Victoria", mode: "tube" } }],
      });
    hover();
    expect(tooltip.hidden).toBe(true);
    controller.setHexData([]);
    hover();
    expect(tooltip.textContent).toContain("Victoria");
    controller.dispose();
  });

  it("labels an area with its latest figures while the map still has old ones", () => {
    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });
    fireOnce("style.load");
    controller.setOverlayMode("total");
    const tooltip = container.querySelector<HTMLElement>(".map-tooltip")!;
    const hover = () => {
      mockState.layerListeners.get("mousemove:commute-hexes-fill")!({
        point: { x: 100, y: 120 },
        // Carry old figures, as a drawn area may until MapLibre catches up.
        features: [
          { properties: { h3Index: HEX_ID, activeMins: 42, totalGbp: 2960 } },
        ],
      });
      return tooltip.textContent;
    };
    showHex(controller, { totalGbp: 2960 });
    expect(hover()).toContain("Total \u00a32,960/mo");

    // Show no total while new ones are worked out.
    showHex(controller, { totalGbp: -1 });
    expect(tooltip.hidden).toBe(true);
    expect(hover()).not.toContain("Total");

    showHex(controller, { totalGbp: 2853, activeMins: 40 });
    expect(tooltip.hidden).toBe(true);
    expect(hover()).toMatch(/^Total \u00a32,853\/mo \u00b7 40 min /);
    controller.dispose();
  });

  it("keeps the label beside the pointer clear of an area's details and caches clear width", async () => {
    const resizeCallbacks: Array<() => void> = [];
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          resizeCallbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect = disconnect;
      },
    );
    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });
    fireOnce("style.load");
    showHex(controller, {});
    Object.defineProperty(container, "clientWidth", {
      configurable: true,
      value: 1000,
    });
    const details = document.createElement("aside");
    details.id = "inspector-card";
    document.body.append(details);
    const edge = vi.spyOn(details, "getBoundingClientRect");
    const containerRect = vi
      .spyOn(container, "getBoundingClientRect")
      .mockReturnValue({ left: 0 } as DOMRect);
    const tooltip = container.querySelector<HTMLElement>(".map-tooltip")!;
    Object.defineProperty(tooltip, "offsetWidth", { value: 200 });
    const hover = () => {
      mockState.layerListeners.get("mousemove:commute-hexes-fill")!({
        point: { x: 690, y: 120 },
        features: [{ id: 0, properties: {} }],
      });
      return parseFloat(tooltip.style.transform.split("(")[1]!);
    };

    edge.mockReturnValue({ left: 700 } as DOMRect);
    expect(hover()).toBe(700 - 200 - 14);
    expect(edge).toHaveBeenCalledTimes(1);
    expect(containerRect).toHaveBeenCalledTimes(1);

    // Repeated mousemove uses cached clear width without calling getBoundingClientRect.
    expect(hover()).toBe(700 - 200 - 14);
    expect(hover()).toBe(700 - 200 - 14);
    expect(edge).toHaveBeenCalledTimes(1);
    expect(containerRect).toHaveBeenCalledTimes(1);

    // Map resize invalidates the cache (e.g. phone layout where card covers width).
    edge.mockReturnValue({ left: 0 } as DOMRect);
    mockState.onListeners.get("resize")!({});
    expect(hover()).toBe(704);
    expect(edge).toHaveBeenCalledTimes(2);

    // ResizeObserver invalidates the cache too.
    edge.mockReturnValue({ left: 650 } as DOMRect);
    resizeCallbacks.forEach((cb) => cb());
    expect(hover()).toBe(650 - 200 - 14);
    expect(edge).toHaveBeenCalledTimes(3);

    // Class change (e.g. expanding inspector card) invalidates via MutationObserver.
    edge.mockReturnValue({ left: 600 } as DOMRect);
    details.classList.add("expanded-panel");
    await Promise.resolve();
    expect(hover()).toBe(600 - 200 - 14);
    expect(edge).toHaveBeenCalledTimes(4);

    // Hiding the details panel invalidates synchronously without waiting for observers.
    details.hidden = true;
    expect(hover()).toBe(704);
    expect(edge).toHaveBeenCalledTimes(4);

    details.remove();
    controller.dispose();
    expect(disconnect).toHaveBeenCalled();
  });

  it("colours the areas again after the drawing context is restored", () => {
    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });
    fireOnce("style.load");
    showHex(controller, {});
    mockState.featureStates.length = 0;
    mockState.onListeners.get("webglcontextrestored")!({});
    // MapLibre accepts no values until it has loaded the style again.
    expect(mockState.featureStates).toHaveLength(0);
    fireOnce("style.load");
    expect(mockState.featureStates).toEqual([
      expect.objectContaining({ activeMins: 42 }),
    ]);
    controller.dispose();
  });

  it("sends the new overlay figure before changing the layer paint properties", () => {
    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });
    fireOnce("style.load");
    showHex(controller, { crimeRatePer1k: 42 });
    mockState.featureStates.length = 0;
    mockState.paintProps.length = 0;
    mockState.setFeatureState.mockClear();
    mockState.setPaintProperty.mockClear();

    controller.setOverlayMode("crime");

    expect(mockState.featureStates).toEqual([{ crimeRatePer1k: 42 }]);
    expect(mockState.paintProps.map(([layer, prop]) => [layer, prop])).toEqual([
      ["commute-hexes-fill", "fill-color"],
      ["commute-hexes-fill", "fill-opacity"],
    ]);
    expect(
      mockState.setFeatureState.mock.invocationCallOrder[0],
    ).toBeLessThan(mockState.setPaintProperty.mock.invocationCallOrder[0]!);
    controller.dispose();
  });

  it("defers sending overlay figures set before style.load until setHexData after style.load", () => {
    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });
    controller.setOverlayMode("crime");
    expect(mockState.featureStates).toEqual([]);
    expect(mockState.setPaintProperty).not.toHaveBeenCalled();

    fireOnce("style.load");
    expect(mockState.featureStates).toEqual([]);
    expect(mockState.setPaintProperty).not.toHaveBeenCalled();

    showHex(controller, { crimeRatePer1k: 42 });
    expect(mockState.featureStates).toEqual([
      { activeMins: 42, fits: true, crimeRatePer1k: 42 },
    ]);
    controller.dispose();
  });

  it("shows a known total cost on hover, says when it is not known, and waits for it", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });
    fireOnce("style.load");
    const hoverAspect = (
      key: AspectKey,
      aspect: number,
      schoolKey?: SchoolKey,
    ) => {
      controller.setOverlayMode(key);
      mockState.onListeners.get("mousemove")?.({
        point: { x: 100, y: 120 },
        features: [showHex(controller, { activeMins: 42, aspect, schoolKey })],
      });
      // The figure that the map is coloured by comes first, in bold.
      return container.querySelector(".map-tooltip strong:last-of-type")!
        .textContent;
    };
    expect(hoverAspect("quiet", 56)).toBe("Noise 56 dB");
    expect(hoverAspect("quiet", 0)).toBe("Noise <40 dB");
    expect(hoverAspect("quiet", -1)).toBe("Noise not known");
    expect(hoverAspect("air", 142)).toBe("NO\u2082 14.2 \u00b5g/m\u00b3");
    expect(hoverAspect("air", -1)).toBe("NO\u2082 not known");
    expect(hoverAspect("green", 0)).toBe("Green space 0% of nearby land");
    expect(hoverAspect("green", -1)).toBe("Green space not known");
    expect(hoverAspect("gym", 12)).toBe("Gym 12m walk");
    expect(hoverAspect("gym", 0)).toBe("Gym <1m walk");
    expect(hoverAspect("gym", 255)).toBe("No gym within 5 km");
    expect(hoverAspect("gym", -1)).toBe("Gym not known");
    expect(hoverAspect("parks", -1)).toBe("Park not known");
    expect(hoverAspect("supermarket", -1)).toBe("Supermarket not known");
    // Another kind of school can be nearer, so name the one that is meant.
    expect(hoverAspect("schools", 43, "outstanding_secondary")).toBe(
      "School (Outstanding, secondary) 43m walk",
    );
    expect(hoverAspect("schools", 255, "outstanding_secondary")).toBe(
      "No school (Outstanding, secondary) within 5 km",
    );
    expect(hoverAspect("schools", -1, "good_any")).toBe(
      "School (Good+) not known",
    );

    const firstFigure = (mode: MapOverlayMode) => {
      controller.setOverlayMode(mode);
      mockState.onListeners.get("mousemove")?.({
        point: { x: 100, y: 120 },
        features: [showHex(controller, { activeMins: 42, medianRentGbp: 1500, fragilityMins: 7 })],
      });
      return container.querySelector(".map-tooltip")!.textContent!.split(" \u00b7 ")[0];
    };
    expect(firstFigure("commute")).toBe("42 min");
    expect(firstFigure("rent")).toBe("Rent (1-bed) \u00a31,500/mo");
    expect(firstFigure("fragility")).toBe("Delay risk: +7m on a bad day");

    controller.setOverlayMode("total");
    const hover = (totalGbp: number, totalUpTo = false) => {
      mockState.onListeners.get("mousemove")?.({
        point: { x: 100, y: 120 },
        features: [
          showHex(controller, {
            activeMins: 42,
            medianRentGbp: 1500,
            medianPriceKGbp: 365,
            totalGbp,
            totalUpTo,
          }),
        ],
      });
      return container.querySelector(".map-tooltip")!.textContent;
    };
    const usual = "42 min \u00b7 Rent (1-bed) \u00a31,500/mo \u00b7 Sale \u00a3365k";
    expect(hover(1756)).toBe(`Total \u00a31,756/mo \u00b7 ${usual}`);
    expect(hover(1756, true)).toBe(
      `Total up to \u00a31,756/mo \u00b7 ${usual}`,
    );
    expect(hover(0)).toBe(`Total not known \u00b7 ${usual}`);
    expect(hover(-1)).toBe(usual);

    // Say why a time is missing, as the card does.
    const hoverMissing = (scheduledMins: number) => {
      mockState.onListeners.get("mousemove")?.({
        point: { x: 100, y: 120 },
        features: [showHex(controller, { activeMins: -1, scheduledMins })],
      });
      return container.querySelector(".map-tooltip")!.textContent;
    };
    expect(hoverMissing(48)).toMatch(/^Too late to time/);
    expect(hoverMissing(-1)).toMatch(/^No route/);
    controller.dispose();
  });

  it("enriches transit line overlay features with live TfL status and surfaces disruptions on hover", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });

    const sampleOverlay = {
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

    const statuses = buildTflStatusSnapshot(
      parseTflStatusResponse([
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
          id: "victoria",
          name: "Victoria",
          modeName: "tube",
          lineStatuses: [
            { statusSeverity: 10, statusSeverityDescription: "Good Service" },
          ],
        },
      ]),
    ).byLine;

    controller.setTransitNetwork(sampleOverlay);
    controller.setTransitLinesVisible(true);
    fireOnce("style.load");

    const casingLayer = mockState.addedLayers.find(
      (layer) => layer.id === "transit-network-lines-casing",
    );
    expect(
      (casingLayer?.paint as Record<string, unknown>)?.["line-color"],
    ).toEqual([
      "match",
      ["get", "liveSeverity"],
      "severe",
      "#fca5a5",
      "minor",
      "#fcd34d",
      "#ffffff",
    ]);

    // Keep National Rail thinner than TfL lines at every zoom.
    for (const id of ["transit-network-lines-casing", "transit-network-lines"]) {
      const layer = mockState.addedLayers.find((added) => added.id === id);
      const width = (layer?.paint as Record<string, unknown>)["line-width"];
      const stops = (width as unknown[]).filter(Array.isArray).slice(2);
      expect(stops).toHaveLength(3);
      for (const [test, isRail, rail, tfl] of stops) {
        expect([test, isRail]).toEqual([
          "case",
          ["==", ["get", "mode"], "national_rail"],
        ]);
        expect(rail).toBeLessThan(tfl);
      }
    }

    controller.setLiveStatuses(statuses);
    const enriched = mockState.sourceData.get("transit-network-lines")?.at(-1) as {
      features: Array<{ properties: Record<string, unknown> }>;
    };
    expect(enriched.features[0]?.properties).toMatchObject({
      lineName: "Northern",
      liveSeverity: "severe",
    });
    expect(enriched.features[0]?.properties.liveStatus).toBeUndefined();
    expect(enriched.features[0]?.properties.liveReason).toBeUndefined();
    expect(enriched.features[1]?.properties).toMatchObject({
      lineName: "Victoria",
      liveSeverity: "good",
    });
    expect(enriched.features[1]?.properties.liveStatus).toBeUndefined();

    const tooltip = container.querySelector<HTMLElement>(".map-tooltip")!;

    // Hovering a hex over a disrupted visible transit line appends its live status.
    mockState.setRenderedFeatures("transit-network-lines", [
      { properties: { lineName: "Northern", mode: "tube" } },
    ]);
    mockState.layerListeners.get("mousemove:commute-hexes-fill")?.({
      point: { x: 100, y: 120 },
      features: [
        showHex(controller, {
          bestStationName: "Camden Town",
          walkMins: 4,
          accessMode: "walk",
          activeMins: 18,
          medianRentGbp: 1800,
          medianPriceKGbp: 550,
          rentBedrooms: "1bed",
        }),
      ],
    });
    expect(tooltip.textContent).toContain("Northern: Severe Delays");

    // Hiding transit lines omits the line disruption suffix on hex hover.
    controller.setTransitLinesVisible(false);
    mockState.layerListeners.get("mousemove:commute-hexes-fill")?.({
      point: { x: 100, y: 120 },
      features: [
        showHex(controller, {
          bestStationName: "Camden Town",
          walkMins: 4,
          accessMode: "walk",
          activeMins: 18,
          medianRentGbp: 1800,
          medianPriceKGbp: 550,
          rentBedrooms: "1bed",
        }),
      ],
    });
    expect(tooltip.textContent).not.toContain("Northern: Severe Delays");

    // Hovering a visible transit line directly (outside any hex) shows line + live status.
    controller.setTransitLinesVisible(true);
    mockState.clearRenderedFeatures();
    mockState.layerListeners.get("mousemove:transit-network-lines")?.({
      point: { x: 120, y: 140 },
      features: [
        {
          properties: {
            lineName: "Northern",
            mode: "tube",
          },
        },
      ],
    });
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toBe("Northern line \u00b7 Severe Delays");

    // These are whole modes, so their names take no "line" suffix.
    for (const [lineName, mode] of [
      ["Tram", "tram"],
      ["River Bus", "river_bus"],
      ["National Rail", "national_rail"],
    ]) {
      mockState.layerListeners.get("mousemove:transit-network-lines")?.({
        point: { x: 120, y: 140 },
        features: [{ properties: { lineName, mode } }],
      });
      expect(tooltip.textContent).toBe(lineName);
    }

    // Transitioning from hex directly onto a visible transit line does not wipe the line tooltip.
    mockState.layerListeners.get("mousemove:commute-hexes-fill")?.({
      point: { x: 100, y: 120 },
      features: [
        showHex(controller, {
          bestStationName: "Camden Town",
          walkMins: 4,
          accessMode: "walk",
          activeMins: 18,
          medianRentGbp: 1800,
          medianPriceKGbp: 550,
          rentBedrooms: "1bed",
        }),
      ],
    });
    mockState.layerListeners.get("mousemove:transit-network-lines")?.({
      point: { x: 120, y: 140 },
      features: [
        {
          properties: {
            lineName: "Northern",
            mode: "tube",
          },
        },
      ],
    });
    mockState.layerListeners.get("mouseleave:commute-hexes-fill")?.({});
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toBe("Northern line \u00b7 Severe Delays");
    expect(document.body.style.cursor).toBe("pointer");

    // Transitioning from transit line back onto a hex preserves the hex tooltip across line mouseleave.
    mockState.layerListeners.get("mousemove:commute-hexes-fill")?.({
      point: { x: 100, y: 120 },
      features: [
        showHex(controller, {
          bestStationName: "Camden Town",
          walkMins: 4,
          accessMode: "walk",
          activeMins: 18,
          medianRentGbp: 1800,
          medianPriceKGbp: 550,
          rentBedrooms: "1bed",
        }),
      ],
    });
    mockState.layerListeners.get("mouseleave:transit-network-lines")?.({});
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toContain("Camden Town");
    expect(document.body.style.cursor).toBe("pointer");

    // Leaving the remaining hovered hex hides the tooltip and clears the cursor.
    mockState.layerListeners.get("mouseleave:commute-hexes-fill")?.({});
    expect(tooltip.hidden).toBe(true);
    expect(document.body.style.cursor).toBe("");

    // Mousemove on transit-network-lines over a rendered hex hit leaves the hex tooltip in charge.
    mockState.setRenderedFeatures("commute-hexes-fill", [
      { properties: { h3Index: HEX_ID } },
    ]);
    mockState.layerListeners.get("mousemove:commute-hexes-fill")?.({
      point: { x: 100, y: 120 },
      features: [
        showHex(controller, {
          bestStationName: "Camden Town",
          walkMins: 4,
          accessMode: "walk",
          activeMins: 18,
          medianRentGbp: 1800,
          medianPriceKGbp: 550,
          rentBedrooms: "1bed",
        }),
      ],
    });
    mockState.layerListeners.get("mousemove:transit-network-lines")?.({
      point: { x: 100, y: 120 },
      features: [
        {
          properties: {
            lineName: "Northern",
            mode: "tube",
          },
        },
      ],
    });
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toContain("Camden Town");
    expect(tooltip.textContent).not.toBe("Northern line \u00b7 Severe Delays");
    mockState.layerListeners.get("mouseleave:commute-hexes-fill")?.({});
    expect(tooltip.hidden).toBe(true);
    expect(document.body.style.cursor).toBe("");

    // Hiding transit lines while a transit line is hovered clears the active line tooltip and cursor.
    mockState.clearRenderedFeatures();
    mockState.layerListeners.get("mousemove:transit-network-lines")?.({
      point: { x: 120, y: 140 },
      features: [
        {
          properties: {
            lineName: "Northern",
            mode: "tube",
          },
        },
      ],
    });
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toBe("Northern line \u00b7 Severe Delays");
    expect(document.body.style.cursor).toBe("pointer");

    controller.setTransitLinesVisible(false);
    expect(tooltip.hidden).toBe(true);
    expect(document.body.style.cursor).toBe("");

    controller.dispose();
  });

  it("applies live TfL severity to transit-network-lines when statuses arrive before style.load", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });

    const sampleOverlay = {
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

    const statuses = buildTflStatusSnapshot(
      parseTflStatusResponse([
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
          id: "victoria",
          name: "Victoria",
          modeName: "tube",
          lineStatuses: [
            { statusSeverity: 10, statusSeverityDescription: "Good Service" },
          ],
        },
      ]),
    ).byLine;

    controller.setTransitNetwork(sampleOverlay);
    controller.setLiveStatuses(statuses);
    expect(mockState.sourceData.size).toBe(0);

    fireOnce("style.load");

    const enriched = mockState.sourceData.get("transit-network-lines")?.at(-1) as {
      features: Array<{ properties: Record<string, unknown> }>;
    };
    expect(enriched.features[0]?.properties).toMatchObject({
      lineName: "Northern",
      liveSeverity: "severe",
    });
    expect(enriched.features[0]?.properties.liveStatus).toBeUndefined();
    expect(enriched.features[1]?.properties).toMatchObject({
      lineName: "Victoria",
      liveSeverity: "good",
    });
    expect(enriched.features[1]?.properties.liveStatus).toBeUndefined();

    controller.dispose();
  });

  it("gives every transit mode its own route line colour", () => {
    // Fail typechecking when a new TransitMode is missing from this list.
    const allModes: Record<TransitMode, true> = {
      national_rail: true,
      tube: true,
      elizabeth: true,
      overground: true,
      dlr: true,
      bus: true,
      tram: true,
      river_bus: true,
    };
    const container = document.createElement("div");
    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });
    fireOnce("style.load");

    const routeLayer = mockState.addedLayers.find(
      (layer) => layer.id === "route-overlay-lines",
    );
    const expression = (routeLayer?.paint as Record<string, unknown>)[
      "line-color"
    ] as unknown[];
    const pairs = expression.slice(2, -1);
    const colours = new Map<unknown, unknown>();
    for (let i = 0; i < pairs.length; i += 2) {
      colours.set(pairs[i], pairs[i + 1]);
    }
    expect([...colours.keys()].sort()).toEqual(Object.keys(allModes).sort());
    expect(new Set(colours.values()).size).toBe(colours.size);
    expect(colours.values()).not.toContain(expression.at(-1));

    controller.dispose();
  });

  it("measures the map again when it was created before the styles loaded", () => {
    const readyState = vi.spyOn(document, "readyState", "get");
    readyState.mockReturnValue("interactive");
    const callbacks = { onHexClick: vi.fn(), onPinDropped: vi.fn() };
    const controller = new CommuteMapController(
      document.createElement("div"),
      undefined,
      callbacks,
    );
    expect(mockState.resize).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("load"));
    expect(mockState.resize).toHaveBeenCalledOnce();

    controller.dispose();
    readyState.mockRestore();
  });

  it("numbers areas in order, with the open one filled in and the best on top", () => {
    const controller = new CommuteMapController(container, undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });
    const onPick = vi.fn();
    const ids = [HEX_ID, "89195da49a3ffff", "89195da49afffff"];
    const numbers = () =>
      [...document.querySelectorAll<HTMLElement>(".map-number")];
    controller.setNumbers(ids, onPick);
    expect(numbers().map((el) => el.textContent)).toEqual(["1", "2", "3"]);
    const layers = numbers().map((el) => Number(el.style.zIndex));
    expect(layers[0]).toBeGreaterThan(layers[1]!);
    expect(layers[1]).toBeGreaterThan(layers[2]!);

    // The map under the number must not open another area.
    const onMap = vi.fn();
    document.body.addEventListener("click", onMap);
    numbers()[1]!.click();
    document.body.removeEventListener("click", onMap);
    expect(onPick).toHaveBeenCalledExactlyOnceWith(ids[1]);
    expect(onMap).not.toHaveBeenCalled();

    // Keep the same numbers while the list stays the same.
    const before = numbers();
    controller.setSelectedHex(ids[1]!);
    controller.setNumbers([...ids], onPick);
    expect(numbers()).toEqual(before);
    expect(numbers().map((el) => el.classList.contains("is-selected"))).toEqual(
      [false, true, false],
    );
    controller.setNumbers([ids[2]!, ids[0]!], onPick);
    expect(numbers().map((el) => el.textContent)).toEqual(["1", "2"]);
    controller.setNumbers([], onPick);
    expect(numbers()).toEqual([]);
    controller.dispose();
  });
});
