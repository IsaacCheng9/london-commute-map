// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommuteMapController } from "../src/map/mapController";

const mockState = vi.hoisted(() => {
  const attributionCalls: Array<{ compact?: boolean } | undefined> = [];
  const scaleCalls: Array<{ maxWidth?: number; unit?: string } | undefined> =
    [];
  const onceListeners = new Map<string, Array<(event: unknown) => void>>();
  let mountAttributionMode: "immediate" | "deferred" = "immediate";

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
    attributionCalls,
    scaleCalls,
    onceListeners,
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

      on() {}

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
        if (
          control instanceof mockState.MockAttributionControl &&
          control.element
        ) {
          control.element.remove();
          control.element = null;
        }
      }

      addSource() {}
      addLayer() {}
      getSource() {
        return undefined;
      }
      setFilter() {}
      setPaintProperty() {}
      queryRenderedFeatures() {
        return [];
      }
      getCanvas() {
        return document.body;
      }
      getZoom() {
        return 10;
      }
      easeTo() {}
      remove() {}
    },
    Marker: class {
      setLngLat() {
        return this;
      }
      addTo() {
        return this;
      }
      remove() {}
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

describe("CommuteMapController attribution and scale controls", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    mockState.attributionCalls.length = 0;
    mockState.scaleCalls.length = 0;
    mockState.onceListeners.clear();
    mockState.setMountAttributionMode("immediate");
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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

    expect(mockState.attributionCalls).toEqual([{ compact: true }]);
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

    expect(mockState.attributionCalls).toEqual([{ compact: false }]);
    expect(mockState.scaleCalls).toEqual([{ maxWidth: 110, unit: "metric" }]);

    const attrib = container.querySelector<HTMLElement>(
      ".maplibregl-ctrl-attrib",
    )!;
    expect(attrib.hasAttribute("open")).toBe(true);

    controller.dispose();
  });
});
