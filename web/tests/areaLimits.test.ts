// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  describeAreaLimits,
  findAllowedAreas,
  type AreaLimits,
} from "../src/map/areaLimits";
import {
  buildHexProperties,
  computeReachabilitySummary,
  type HexFeatureProperties,
} from "../src/map/hexLayer";
import { createInitialAppState } from "../src/state/appState";
import {
  hasUrlState,
  parseUrlState,
  serializeUrlState,
} from "../src/state/urlState";
import { formatShortlistCsv, formatShortlistMarkdown } from "../src/ui/exportData";
import { getAreaTotals, getAreaTravel } from "../src/ui/monthlyCost";
import { SAVED_SEARCHES_STORAGE_KEY } from "../src/ui/savedSearches";
import { buildTopAreasShortlist } from "../src/ui/topAreas/ranking";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  getOfficeHub,
  hubToPinInput,
  type AreaFigures,
  type MaxChanges,
  type SchoolKey,
  type WorkerRequest,
  type WorkerResponse,
} from "../src/worker/types";
import { installPopovers, removePopovers } from "./popovers";
import { moveSlider } from "./moveSlider";

const drawn: (readonly HexFeatureProperties[])[] = [];
const outlined: (boolean | undefined)[] = [];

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
        outlined.push(isOutlined);
        super.update(hexes, isOutlined);
      }
    },
  };
});

vi.mock("maplibre-gl", () => ({
  default: {
    addProtocol: vi.fn(),
    NavigationControl: class {},
    AttributionControl: class {},
    ScaleControl: class {},
    Map: class {
      on() {}
      once(name: string, listener: (event: unknown) => void) {
        if (name === "style.load") queueMicrotask(() => listener({}));
      }
      addLayer() {}
      addControl() {}
      removeControl() {}
      addSource() {}
      getSource = () => ({ setData() {} });
      isSourceLoaded = () => true;
      refreshTiles() {}
      triggerRepaint() {}
      setFeatureState() {}
      setFilter() {}
      setPaintProperty() {}
      setLayoutProperty() {}
      queryRenderedFeatures = () => [];
      getCanvas = () => document.body;
      getZoom = () => 10;
      easeTo() {}
      getContainer = () => document.body;
      project = () => ({ x: 0, y: 0 });
      isMoving = () => false;
      fitBounds() {}
      remove() {}
    },
    Marker: class {
      setLngLat() {
        return this;
      }
      getElement() {
        return document.createElement("div");
      }
      addTo() {
        return this;
      }
      remove() {}
    },
  },
}));

// Areas: all good, no secondary in range, nothing known, on the doorstep.
const FIGURES: AreaFigures = {
  h3Indexes: ["good", "noSecondary", "unknown", "doorstep"],
  parkWalkMins: Uint8Array.of(8, 10, 255, 0),
  no2Ugm3X10: Uint16Array.of(150, 181, 0, 220),
  schoolWalkMins: {
    good_any: Uint8Array.of(5, 5, 255, 0),
    good_primary: Uint8Array.of(5, 9, 255, 0),
    good_secondary: Uint8Array.of(15, 255, 255, 0),
    outstanding_any: Uint8Array.of(16, 5, 255, 0),
    outstanding_primary: Uint8Array.of(16, 5, 255, 0),
    outstanding_secondary: Uint8Array.of(30, 255, 255, 0),
  },
};
const allowed = (
  limits: AreaLimits,
  schoolKey: SchoolKey = "good_any",
  figures: AreaFigures | null = FIGURES,
) => {
  const areas = findAllowedAreas(figures, limits, schoolKey);
  return areas && [...areas];
};

describe("findAllowedAreas", () => {
  it("applies each limit, counting the limit itself and leaving out unknowns", () => {
    expect(allowed({})).toBeNull();
    expect(allowed({ maxPark: 10 })).toEqual(["good", "noSecondary", "doorstep"]);
    expect(allowed({ maxPark: 5 })).toEqual(["doorstep"]);
    expect(allowed({ maxNo2: 15 })).toEqual(["good"]);
    expect(allowed({ maxNo2: 18 })).toEqual(["good"]);
    expect(allowed({ maxNo2: 22 })).toEqual(["good", "noSecondary", "doorstep"]);
    expect(allowed({ maxSecondary: 30 })).toEqual(["good", "doorstep"]);
    expect(allowed({ maxPrimary: 10, maxPark: 10, maxNo2: 20 })).toEqual([
      "good",
      "noSecondary",
    ]);
  });

  it("follows the chosen minimum rating whatever the chosen type", () => {
    for (const type of ["any", "primary", "secondary"] as const) {
      expect(allowed({ maxPrimary: 10 }, `outstanding_${type}`)).toEqual([
        "noSecondary",
        "doorstep",
      ]);
    }
    // Fall back to Good or better, as area details do.
    expect(allowed({ maxPrimary: 5 }, "expected_any")).toEqual([
      "good",
      "doorstep",
    ]);
  });

  it("applies a total cost limit once the totals are known", () => {
    const figures = { ...FIGURES, councilTaxBandDGbp: Uint16Array.of(1, 1, 1, 1) };
    const totals = new Map([["good", 2000], ["doorstep", 2001]]);
    const find = (limits: AreaLimits, known: typeof totals | null) => {
      const areas = findAllowedAreas(figures, limits, "good_any", known);
      return areas && [...areas];
    };
    expect(find({ maxTotal: 2000 }, null)).toBeNull();
    expect(find({ maxTotal: 2000, maxPark: 5 }, null)).toEqual(["doorstep"]);
    expect(find({ maxTotal: 2000 }, totals)).toEqual(["good"]);
    expect(find({ maxTotal: 2250 }, totals)).toEqual(["good", "doorstep"]);
    expect(find({ maxTotal: 2250, maxPark: 5 }, totals)).toEqual(["doorstep"]);
    expect(find({}, totals)).toBeNull();
    expect(describeAreaLimits(figures, { maxTotal: 2000 }, "good_any")).toBe(
      "\u2264\u00a32,000 total",
    );
    expect(describeAreaLimits(FIGURES, { maxTotal: 2000 }, "good_any")).toBe(
      "Total limit not available",
    );
  });

  it("applies nothing, and says so, when the data cannot answer", () => {
    const old = { h3Indexes: FIGURES.h3Indexes, schoolWalkMins: {} };
    const limits = { maxPrimary: 15, maxPark: 10 };
    expect(allowed(limits, "good_any", old)).toBeNull();
    expect(allowed(limits, "good_any", null)).toBeNull();
    for (const figures of [old, null]) {
      expect(describeAreaLimits(figures, limits, "good_any")).toBe(
        "Primary school limit not available, park limit not available",
      );
    }
    // Do not call them missing while they are still loading.
    expect(describeAreaLimits(undefined, { maxPark: 10 }, "good_any")).toBe(
      "Park within 10 min",
    );
  });
});

describe("area limits on the map, count and shortlist", () => {
  const engine = new LondonDemoEngine();
  const { cells } = engine.computeIsochrone({
    requestId: 1,
    maxCutoffMins: 60,
    mode: "p90",
    trip: "morning",
    pinA: hubToPinInput(getOfficeHub("kings_cross")),
    pinB: hubToPinInput(getOfficeHub("canary_wharf")),
  });
  const cell = { ...cells.find((c) => c.p90Mins !== null)!, p90Mins: 20, scheduledMins: 15 };
  const three = [
    { ...cell, h3Index: "89194ad14d3ffff", medianRent1BedGbp: 1500 },
    { ...cell, h3Index: "89194e699c3ffff", medianRent1BedGbp: 3000 },
    { ...cell, h3Index: "89194ad32c7ffff", medianRent1BedGbp: 1500 },
  ];
  const allowedAreas = new Set(["89194ad14d3ffff", "89194e699c3ffff"]);
  const options = { mode: "p90", maxCutoffMins: 60, maxRentGbp: 2000, allowedAreas } as const;

  it.each([
    ["one workplace", null],
    ["two workplaces", hubToPinInput(getOfficeHub("canary_wharf"))],
  ])("marks exactly the areas that the count has, with %s", (_, pinB) => {
    const { cells } = engine.computeIsochrone({
      requestId: 1,
      maxCutoffMins: 60,
      mode: "p90",
      trip: "morning",
      pinA: hubToPinInput(getOfficeHub("kings_cross")),
      pinB,
    });
    const crimeLimit = { maxCrimePer1k: 80, hasCrime: true };
    const limits = { mode: "p90", maxCutoffMins: 45, maxRentGbp: 2000 } as const;
    const marked = buildHexProperties(cells, { ...limits, ...crimeLimit });
    // Count each area alone, as the count itself doesn't say which they are.
    const counted = cells.filter(
      (cell) =>
        computeReachabilitySummary([cell], "p90", 45, 2000, "1bed", 80, true)
          .reachableHexes === 1,
    );
    expect(counted.length).toBeGreaterThan(5);
    expect(
      marked.filter(({ fits }) => fits).map(({ h3Index }) => h3Index),
    ).toEqual(counted.map(({ h3Index }) => h3Index));
  });

  it("fades an area over either limit in the same way", () => {
    const features = buildHexProperties(three, options);
    expect(features.map((f) => f.fits)).toEqual([true, false, false]);
  });

  it("combines with rent in the count and Top areas, and labels the export", () => {
    const summary = computeReachabilitySummary(three, "p90", 60, 2000, "1bed", null, true, allowedAreas);
    expect(summary.reachableHexes).toBe(1);
    const areas = buildTopAreasShortlist(three, options);
    expect(areas.map((a) => a.hexId)).toEqual(["89194ad14d3ffff"]);
    expect(
      formatShortlistMarkdown(areas, { areaLimitsLabel: "Park within 10 min" }),
    ).toContain("### Top areas (Park within 10 min)");
  });
});

describe("total cost in Top areas and exports", () => {
  const engine = new LondonDemoEngine();
  const { cells } = engine.computeIsochrone({
    requestId: 1,
    maxCutoffMins: 60,
    mode: "p90",
    trip: "morning",
    pinA: hubToPinInput(getOfficeHub("kings_cross")),
    pinB: null,
  });
  const [first, second, third] = cells.filter((c) => c.nearestStationId);
  const make = (cell: typeof first, h3Index: string, station: string, rent: number) => ({
    ...cell!,
    h3Index,
    p90Mins: 20,
    bestStationId: station,
    bestStationName: station,
    medianRent1BedGbp: rent,
  });
  const areas = [
    make(first, "89194ad14d3ffff", "Dear Travel", 1400),
    make(second, "89194e699c3ffff", "Cheap Travel", 1500),
    make(third, "89194ad32c7ffff", "Not Known", 1300),
  ];
  const areaTotals = new Map([
    ["89194ad14d3ffff", 2000],
    ["89194e699c3ffff", 1850],
  ]);
  const build = (sortBy: "rent" | "total", totals: typeof areaTotals | null) =>
    buildTopAreasShortlist(areas, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy,
      areaTotals: totals,
      upTo: new Set(["89194ad14d3ffff"]),
    });

  it("ranks by total, leaves out unknown totals, and keeps Cheapest on rent", () => {
    expect(build("total", areaTotals).map((a) => [a.stationName, a.totalGbp])).toEqual([
      ["Cheap Travel", 1850],
      ["Dear Travel", 2000],
    ]);
    expect(build("rent", areaTotals).map((a) => [a.stationName, a.totalGbp])).toEqual([
      ["Not Known", undefined],
      ["Dear Travel", 2000],
      ["Cheap Travel", 1850],
    ]);
  });

  it("adds a total column only when a total is known", () => {
    const listed = build("rent", areaTotals);
    const context = { hasCrime: false, railcard: "anytime" } as const;
    expect(formatShortlistCsv(listed, context).split("\r\n")).toEqual([
      "Rank,Area,Commute (min),Rent (GBP/mo),Total cost (GBP/mo)",
      "1,Not Known,20,1300,",
      "2,Dear Travel,20,1400,Up to 2000",
      "3,Cheap Travel,20,1500,1850",
    ]);
    expect(formatShortlistMarkdown(listed, context).split("\n")).toEqual([
      "### Top areas (with railcard)",
      "",
      "| Rank | Area | Commute (min) | Rent (GBP/mo) | Total cost (GBP/mo) |",
      "| ---: | --- | ---: | ---: | ---: |",
      "| 1 | Not Known | 20 | 1,300 | - |",
      "| 2 | Dear Travel | 20 | 1,400 | Up to 2,000 |",
      "| 3 | Cheap Travel | 20 | 1,500 | 1,850 |",
    ]);
    const drive = { hasCrime: false, parkingGbp: 7.5 };
    const parking = "### Top areas (Station parking \u00a37.50 a day)";
    expect(formatShortlistMarkdown(listed, drive).split("\n")[0]).toBe(parking);
    const without = build("rent", null);
    expect(formatShortlistMarkdown(without, drive)).not.toContain("parking");
    expect(formatShortlistCsv(without, context)).not.toContain("Total");
    expect(formatShortlistMarkdown(without, context)).not.toContain("railcard");
  });
});

describe("area limits in links", () => {
  const read = (search: string) =>
    parseUrlState(search, createInitialAppState()).areaLimits;

  it("round-trips limits, leaves out defaults and ignores invalid values", () => {
    const areaLimits = {
      maxTotal: 2250,
      maxPrimary: 15,
      maxSecondary: 20,
      maxPark: 10,
      maxNo2: 18,
    };
    const search = serializeUrlState({ ...createInitialAppState(), areaLimits });
    expect(search).toBe("?maxTotal=2250&maxPrimary=15&maxSecondary=20&maxPark=10&maxNo2=18");
    expect(read(search)).toEqual(areaLimits);
    expect(hasUrlState("?maxPark=10")).toBe(true);
    expect(serializeUrlState(createInitialAppState())).toBe("");
    // The slider can set an amount that the old menu did not offer.
    expect(read("?maxTotal=1650")).toEqual({ maxTotal: 1650 });
    for (const bad of ["950", "4000", "1e3", "1650.5"]) {
      expect(read(`?maxTotal=${bad}`), bad).toEqual({});
    }
    for (const bad of ["", "0", "-5", "12", "10.0", "1e1", "abc", "999"]) {
      expect(read(`?maxTotal=${bad}&maxPark=${bad}&maxNo2=${bad}`), bad).toEqual({});
    }
  });

  it.each([
    ["?rent=1500", false, {}, 1500],
    ["?maxTotal=any", true, {}, 4000],
    ["?maxTotal=1750", true, { maxTotal: 1750 }, 4000],
    ["?rent=1300&maxTotal=1750", true, { maxTotal: 1750 }, 1300],
  ])("keeps what the budget covers through %s", (search, isTotal, limits, rent) => {
    const state = parseUrlState(search, createInitialAppState());
    expect(state.isTotalBudget).toBe(isTotal);
    expect(state.areaLimits).toEqual(limits);
    expect(state.maxRentGbp).toBe(rent);
    expect(serializeUrlState(state)).toBe(search);
  });
});

describe("area limits in the app", () => {
  const engine = new LondonDemoEngine();
  const figures = engine.getAreaFigures();
  const listeners: [string, EventListenerOrEventListenerObject][] = [];
  const el = <T extends HTMLElement = HTMLElement>(selector: string) =>
    document.querySelector<T>(selector)!;
  const select = (key: string) => el<HTMLSelectElement>(`#area-limit-${key}`);
  const placeholder = (key: string) => select(key).options[0]!.text;
  const count = () => el(".reach-stat__value").textContent;
  const marker = () => el(".mobile-toggle-row .mobile-toggle-limits").textContent;
  const pick = (menu: HTMLSelectElement, value: string) => {
    menu.value = value;
    menu.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const choose = (key: string, value: string) => pick(select(key), value);
  const rating = () => el<HTMLSelectElement>("#school-rating");
  const tick = () => el<HTMLInputElement>("#control-panel .budget__tick input");
  const limitTotal = (gbp: number) => {
    if (!tick().checked) tick().click();
    moveSlider(el<HTMLInputElement>("#rent-slider"), gbp);
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve));
  const isInTime = ({ activeMins }: HexFeatureProperties) =>
    activeMins >= 0 && activeMins <= 60;
  const withLimits = (limits: AreaLimits, key: SchoolKey = "good_any") =>
    findAllowedAreas(figures, limits, key)!;
  /** Check that every drawing with areas in it already applied the limits. */
  const expectOnlyDrew = (areas: ReadonlySet<string>) => {
    const draws = drawn.filter((data) => data.length > 0);
    expect(draws.length).toBeGreaterThan(0);
    for (const hexes of draws) {
      for (const properties of hexes) {
        expect(properties.fits).toBe(
          isInTime(properties) && areas.has(properties.h3Index),
        );
      }
    }
  };

  let sent: WorkerRequest[] = [];
  let receive: (data: WorkerResponse) => void;
  /** Set to a list to hold back travel costs, as a slow worker would. */
  let held: WorkerResponse[] | null = null;
  async function start(
    search: string,
    served: AreaFigures | null = figures,
    canPrice = true,
  ) {
    // An area left open by an earlier test may still ask for prices.
    const own: WorkerRequest[] = [];
    sent = own;
    held = null;
    window.history.replaceState(null, "", `/${search}`);
    drawn.length = 0;
    const port = new EventTarget() as EventTarget & Record<string, unknown>;
    receive = (data) =>
      port.dispatchEvent(new MessageEvent("message", { data }));
    const handle = createRouterWorkerHandler({
      postMessage: (message) => {
        // Made-up figures are never checked, so pass these off as real.
        if (message.type === "ISOCHRONE_RESULT") {
          const payload = { ...message.payload, engineSource: "wasm" as const };
          return receive({ ...message, payload });
        }
        if (held && message.type === "AREA_TRAVEL_RESULT") held.push(message);
        else receive(message);
      },
      demoEngine: {
        computeIsochrone: (request) => engine.computeIsochrone(request),
        explainHex: (...args) => engine.explainHex(...args),
        quickCheckTrips: (...args) => engine.quickCheckTrips(...args),
        ...(served ? { getAreaFigures: () => served } : {}),
        ...(canPrice ? { areaRoutes: (request) => engine.areaRoutes(request) } : {}),
      },
    });
    port.postMessage = (request: WorkerRequest) => {
      own.push(request);
      void handle(request);
    };
    port.terminate = () => {};
    vi.stubGlobal("Worker", class { constructor() { return port; } });
    await import("../src/main");
    await settle();
    await settle();
  }

  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Offline"); }));
    const add = window.addEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation(
      (type: string, listener: EventListenerOrEventListenerObject, options?: unknown) => {
        listeners.push([type, listener]);
        add(type, listener, options as AddEventListenerOptions);
      },
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
  });

  afterEach(() => {
    vi.useRealTimers();
    removePopovers();
    Reflect.deleteProperty(navigator, "clipboard");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const [type, listener] of listeners.splice(0)) {
      window.removeEventListener(type, listener);
    }
    window.history.replaceState(null, "", "/");
  });

  it("filters at once, counts, and clears with Reset", async () => {
    await start("");
    // Leave one section to open, not a closed one inside another.
    expect(el(".area-limits").closest("details")!.open).toBe(false);
    expect(el(".area-limits").matches("details")).toBe(false);
    expect(placeholder("maxPark")).toBe("Any");
    const before = count();

    drawn.length = 0;
    choose("maxPrimary", "10");
    choose("maxPrimary", "");
    expect(marker()).toBe("");
    choose("maxNo2", "18");
    expect(marker()).toBe("Limits on");
    expect(window.location.search).toBe("?maxNo2=18");
    expect(count()).not.toBe(before);
    expect(el(".legend-keys").textContent).toContain("Outside your limits");
    const areas = withLimits({ maxNo2: 18 });
    for (const properties of drawn.at(-1)!) {
      expect(properties.fits).toBe(
        isInTime(properties) && areas.has(properties.h3Index),
      );
    }

    el(".header-action-btn--reset").click();
    await settle();
    expect(window.location.search).toBe("");
    expect(marker()).toBe("");
    expect(select("maxNo2").value).toBe("");
    expect(count()).toBe(before);
  });

  it("removes areas over a limit from Top areas and its exports", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const compute = vi.spyOn(engine, "computeIsochrone");
    await start("");
    const { cells } = compute.mock.results.at(-1)!.value as ReturnType<
      typeof engine.computeIsochrone
    >;
    const state = createInitialAppState();
    const listed = (allowedAreas: ReadonlySet<string> | null) =>
      buildTopAreasShortlist(cells, {
        ...state,
        maxRentGbp: null,
        sortBy: state.shortlistSort,
        weights: state.shortlistWeights,
        whatMatters: null,
        allowedAreas,
      }).map((area) => area.stationName);
    const rows = () =>
      [...document.querySelectorAll(".shortlist-row__station")].map(
        (row) => row.textContent,
      );
    el(".shortlist-toggle").click();
    const before = rows();
    expect(before).toEqual(listed(null));

    choose("maxNo2", "18");
    const after = listed(withLimits({ maxNo2: 18 }));
    const removed = before.filter((name) => !after.includes(name!));
    expect(after.length).toBeGreaterThan(0);
    expect(removed.length).toBeGreaterThan(0);
    expect(rows()).toEqual(after);
    const label = "NO\u2082 up to 18 \u00b5g/m\u00b3";
    expect(el(".shortlist-drawer__subtitle").textContent).toContain(label);

    el('[data-shortlist-export="markdown"]').click();
    await settle();
    const lines = writeText.mock.lastCall![0].trim().split("\n");
    expect(lines[0]).toContain(label);
    expect(
      lines.filter((line) => /^\| \d/.test(line)).map((line) => line.split(" | ")[1]),
    ).toEqual(after);
  });

  it("never draws unfiltered areas when opening a shared link", async () => {
    await start("?maxPrimary=10&maxPark=5&school=outstanding_any");
    expect(select("maxPrimary").value).toBe("10");
    expect(select("maxPark").value).toBe("5");
    expect(rating().value).toBe("outstanding");
    expectOnlyDrew(withLimits({ maxPrimary: 10, maxPark: 5 }, "outstanding_any"));
  });

  it("redraws the map when the minimum school rating changes", async () => {
    installPopovers();
    const hex = engine.getStationHex("clapham_junction")!;
    await start(`?maxPrimary=10&hex=${hex}`);
    drawn.length = 0;
    const button = el(".inspector-card .school-options-btn");
    button.click();
    const options = document.getElementById(button.getAttribute("popovertarget")!)!;
    const rating = [...options.querySelectorAll("button")]
      .find((option) => option.textContent === "Outstanding only")!;
    rating.click();
    expect(window.location.search).toContain("school=outstanding_any");
    const areas = withLimits({ maxPrimary: 10 }, "outstanding_any");
    expect(areas).not.toEqual(withLimits({ maxPrimary: 10 }));
    expectOnlyDrew(areas);
  });

  it("keeps every school menu in step", async () => {
    installPopovers();
    const hex = engine.getStationHex("clapham_junction")!;
    await start(`?overlay=schools&maxPrimary=10&hex=${hex}`);
    const inKey = (name: string) =>
      el<HTMLSelectElement>(`.map-key [aria-label="${name}"]`);
    const figure = () => el(".inspector-card").textContent;
    drawn.length = 0;
    pick(rating(), "outstanding");
    await settle();
    expect(inKey("Minimum rating").value).toBe("outstanding");
    expect(figure()).toContain("School (Outstanding)");
    expectOnlyDrew(withLimits({ maxPrimary: 10 }, "outstanding_any"));

    pick(inKey("Type of school"), "primary");
    pick(inKey("Minimum rating"), "expected");
    await settle();
    expect(rating().value).toBe("expected");
    expect(figure()).toContain("School (Expected+, primary)");
    expect(window.location.search).toContain("school=expected_primary");
  });

  it("restores the limits from a saved search", async () => {
    await start("?maxSecondary=15");
    el(".header-action-btn--saved").click();
    el(".saved-searches-form__submit").click();
    el(".header-action-btn--reset").click();
    await settle();
    expect(select("maxSecondary").value).toBe("");
    if (el(".saved-searches-popover").hidden) {
      el(".header-action-btn--saved").click();
    }
    drawn.length = 0;
    el(".saved-searches-item__apply").click();
    await settle();
    expect(window.location.search).toBe("?maxSecondary=15");
    expectOnlyDrew(withLimits({ maxSecondary: 15 }));
    window.localStorage.clear();
  });

  it("keeps a ticked budget through Reset and a saved search", async () => {
    await start("?maxTotal=any");
    expect(tick().checked).toBe(true);
    // Nothing needs a total until there is an amount.
    expect(sentTypes()).not.toContain("AREA_TRAVEL");
    el(".header-action-btn--saved").click();
    el(".saved-searches-form__submit").click();
    el(".header-action-btn--reset").click();
    await settle();
    expect([tick().checked, window.location.search]).toEqual([false, ""]);
    if (el(".saved-searches-popover").hidden) {
      el(".header-action-btn--saved").click();
    }
    el(".saved-searches-item__apply").click();
    await settle();
    expect([tick().checked, window.location.search]).toEqual([true, "?maxTotal=any"]);
    window.localStorage.clear();
  });

  it("counts again for the days chosen beside a total limit", async () => {
    await start("?maxTotal=1750");
    const within = (officeDays: number) => {
      const totals = totalsFor(officeDays, "1bed");
      return drawn
        .at(-1)!
        .filter((hex) => isInTime(hex) && totals.get(hex.h3Index)! <= 1750).length;
    };
    expect(count()).toBe(`${within(5)}`);
    const days = el<HTMLSelectElement>('.budget [aria-label="Days in the office"]');
    days.value = "2";
    days.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    await settle();
    expect(within(2)).toBeGreaterThan(within(5));
    expect(count()).toBe(`${within(2)}`);
    expect(window.location.search).toContain("days=2");
  });

  it("says areas are excluded only for a limit the data can answer", async () => {
    // Older data files have parks and air quality but no school types.
    await start("?maxPrimary=15", { ...figures, schoolWalkMins: {} });
    const note = () => el(".area-limits .snap-caption").textContent;
    expect(placeholder("maxPrimary")).toBe("Limit not available");
    expect(placeholder("maxSecondary")).toBe("Not available");
    expect(el(".legend-keys").textContent).not.toContain("Fits");
    expect(marker()).toBe("");
    expect(el("#school-rating")).toBeNull();
    expect(note()).toBe("Areas without a figure are left out.");

    choose("maxPark", "10");
    expect(el(".legend-keys").textContent).toContain("Fits");
    expect(marker()).toBe("Limits on");
  });

  it.each([
    "?cutoff=45",
    "?rent=1500",
    "?maxTotal=1750",
    "?maxCrime=80",
    "?changes=1",
    "?walk=10",
    "?a=bank&couple=1&b=victoria&cutoff=45&rent=1500",
  ])("outlines the areas it counts when a link has %s", async (search) => {
    await start(search);
    expect(outlined.at(-1)).toBe(true);
    const fitting = drawn.at(-1)!.filter(({ fits }) => fits);
    expect(fitting.length).toBeGreaterThan(0);
    expect(count()).toBe(fitting.length.toLocaleString("en-GB"));
    expect(el(".legend-keys").textContent).toContain("FitsOutside your limits");
  });

  it("outlines nothing until a limit changes, nor once it is back", async () => {
    await start("?a=bank");
    const keys = () => el(".legend-keys").textContent;
    expect(outlined.at(-1)).toBe(false);
    expect(keys()).not.toContain("Fits");
    expect(keys()).toContain("Outside your limits");
    const slider = el<HTMLInputElement>("#cutoff-slider");
    moveSlider(slider, 45);
    await settle();
    expect(outlined.at(-1)).toBe(true);
    moveSlider(slider, 60);
    await settle();
    expect(outlined.at(-1)).toBe(false);
    expect(keys()).not.toContain("Fits");
  });

  it("keeps the school rating while one school limit is available", async () => {
    const { good_secondary } = figures.schoolWalkMins;
    await start("", { ...figures, schoolWalkMins: { good_secondary } });
    expect(select("maxPrimary").disabled).toBe(true);
    expect(select("maxSecondary").disabled).toBe(false);
    expect(rating().selectedOptions[0]!.text).toBe("Good or better");
  });

  it("leaves out the park warning when no park limit is available", async () => {
    const { parkWalkMins: _, ...withoutParks } = figures;
    await start("", withoutParks);
    expect(select("maxPark").disabled).toBe(true);
    const note = el(".area-limits .snap-caption").textContent;
    expect(note).toContain("Areas without a figure are left out.");
    expect(note).not.toContain("parks");
  });

  it.each([
    ["the data", null],
    [
      "a figure to limit",
      { h3Indexes: [], schoolWalkMins: {}, noiseDb: new Uint8Array() },
    ],
  ])("offers no choices, and says why, without %s", async (_, figures) => {
    await start("?maxPark=10", figures);
    expect(el(".area-limits .snap-caption").textContent).toBe(
      "Not available in this map's data",
    );
    expect(document.querySelector(".area-limits select")).toBeNull();
    // Keep the limit in the link, since a later visit may have the data.
    expect(window.location.search).toBe("?maxPark=10");
    expect(el(".legend-keys").textContent).not.toContain("Fits");
  });

  /** Work out totals apart from the app, for the default workplace. */
  const totalsFor = (
    officeDays: number,
    rentBedrooms: "1bed" | "2bed",
    maxChanges: MaxChanges = null,
  ): ReadonlyMap<string, number> => {
    const { pinA, mode, trip } = createInitialAppState();
    const request = { pinA, mode, trip, pinB: null, maxChanges };
    const { cells } = engine.computeIsochrone({
      ...request,
      requestId: 1,
      maxCutoffMins: 60,
    });
    const travel = getAreaTravel(engine.areaRoutes(request), {
      officeDays,
      railcard: "none",
    });
    return getAreaTotals(cells, travel, figures, rentBedrooms);
  };
  const sentTypes = () => sent.map(({ type }) => type);
  const overlayBtn = (mode: string) =>
    el<HTMLButtonElement>(`[data-overlay-mode="${mode}"]`);
  const legend = () => el(".map-key").textContent!;

  it("marks totals that may be less on the map and in the list", async () => {
    await start("?maxTotal=3500&sort=rent");
    const features = drawn.at(-1)!;
    const marked = features.filter((p) => p.totalUpTo);
    const hex = engine.getStationHex("st_albans")!;
    expect(marked.map((p) => p.h3Index)).toContain(hex);
    expect(marked.length).toBeLessThan(features.length / 2);
    el(".shortlist-toggle").click();
    const totals = [...document.querySelectorAll(".shortlist-row__total")].map(
      (row) => row.textContent!,
    );
    expect(totals.some((text) => text.startsWith("Up to \u00a3"))).toBe(true);
    expect(totals.some((text) => text.startsWith("\u00a3"))).toBe(true);
  });

  it("draws the map before limiting areas by total cost", async () => {
    await start("?maxTotal=1750");
    const draws = drawn.filter((data) => data.length > 0);
    expect(draws[0]!.every((f) => f.totalGbp === -1)).toBe(true);
    const totals = totalsFor(5, "1bed");
    const features = draws.at(-1)!;
    for (const properties of features) {
      const total = totals.get(properties.h3Index);
      expect(properties.totalGbp).toBe(total ?? 0);
      expect(properties.fits).toBe(
        isInTime(properties) && (total ?? Infinity) <= 1750,
      );
    }
    const reachable = features.filter(({ fits }) => fits);
    expect(count()).toBe(`${reachable.length}`);
    expect(reachable.length).toBeGreaterThan(0);
    expect(marker()).toBe("Limits on");
    expect(sentTypes().filter((type) => type === "AREA_TRAVEL")).toHaveLength(1);
  });

  it("charts the map's own figures, priced only once Top areas opens", async () => {
    await start("");
    expect(sentTypes()).not.toContain("AREA_TRAVEL");
    el(".shortlist-toggle").click();
    el(".cost-chart-toggle").click();
    expect(el(".cost-chart__summary").textContent).toContain("Working out");
    await settle();
    expect(sentTypes().filter((type) => type === "AREA_TRAVEL")).toHaveLength(1);

    const totals = totalsFor(5, "1bed");
    const counts = () => {
      const shown = drawn.at(-1)!.filter(({ fits }) => fits);
      const priced = shown.filter((hex) => totals.has(hex.h3Index)).length;
      return `${priced.toLocaleString("en-GB")} areas shown. ${shown.length - priced} left out`;
    };
    expect(el(".cost-chart__count").textContent).toContain(counts());
    const before = counts();
    moveSlider(el<HTMLInputElement>("#cutoff-slider"), 30);
    expect(counts()).not.toBe(before);
    expect(el(".cost-chart__count").textContent).toContain(counts());

    // Open a deal, which must show the same time and cost as its row.
    const row = el(".cost-chart li button");
    const station = row.querySelector(".shortlist-row__station")!.textContent!;
    const [, mins] = /^(\d+) min/.exec(row.querySelector(".shortlist-row__meta")!.textContent!)!;
    const [, gbp] = /\u00a3([\d,]+)/.exec(row.querySelector(".shortlist-row__total")!.textContent!)!;
    row.click();
    await settle();
    expect(el(".shortlist-drawer").hidden).toBe(false);
    const hex = new URLSearchParams(window.location.search).get("hex")!;
    const opened = drawn.at(-1)!.find((area) => area.h3Index === hex)!;
    expect(opened.activeMins).toBe(Number(mins));
    expect(totals.get(hex)).toBe(Number(gbp!.replace(",", "")));
    expect(el(".inspector-card__title").textContent).toBe(station);
    expect(el("#inspector-card").textContent).toContain(`\u00a3${gbp}`);

    // Price new settings again only while Top areas is open.
    el(".shortlist-drawer__close").click();
    sent.length = 0;
    el(".inspector-card__close").click();
    document.querySelectorAll<HTMLElement>(".horizon-pill")[1]!.click();
    await settle();
    expect(sentTypes()).not.toContain("AREA_TRAVEL");
    el(".shortlist-toggle").click();
    await settle();
    expect(sentTypes()).toContain("AREA_TRAVEL");
    expect(el(".cost-chart__x").textContent).toContain("Typical Day");
  });

  it("works out totals only when needed, without routing again", async () => {
    const hex = engine.getStationHex("clapham_junction")!;
    await start(`?hex=${hex}`);
    expect(sentTypes()).not.toContain("AREA_TRAVEL");

    sent.length = 0;
    overlayBtn("total").click();
    // Match the map, which still shows commutes until the totals arrive.
    expect(legend()).toContain("Time to King's Cross");
    await settle();
    expect(window.location.search).toContain("overlay=total");
    expect(legend()).toContain("1-bed rent, council tax and travel a month");
    expect(legend()).toContain("Total not known");
    const drawnTotal = () =>
      drawn.at(-1)!.find((f) => f.h3Index === hex)!.totalGbp;
    const shownTotal = () =>
      Number(
        el(".verdict-tile__total")
          .textContent!.match(/\u00a3([\d,]+) total/)![1]!
          .replace(",", ""),
      );
    expect(drawnTotal()).toBe(totalsFor(5, "1bed").get(hex));
    expect(shownTotal()).toBe(drawnTotal());

    const days = el<HTMLSelectElement>('[aria-label="Days in the office"]');
    for (const value of ["4", "1"]) {
      days.value = value;
      days.dispatchEvent(new Event("change", { bubbles: true }));
    }
    await settle();
    expect(drawnTotal()).toBe(totalsFor(1, "1bed").get(hex));
    expect(shownTotal()).toBe(drawnTotal());
    expect(sentTypes()).not.toContain("COMPUTE_ISOCHRONE");

    sent.length = 0;
    [...document.querySelectorAll<HTMLElement>(".segmented-control--bedrooms button")]
      .find((button) => button.textContent === "2-bed")!
      .click();
    expect(drawnTotal()).toBe(totalsFor(1, "2bed").get(hex));
    expect(shownTotal()).toBe(drawnTotal());
    expect(sentTypes()).toEqual([]);
  });

  it("drops a late answer for earlier office days", async () => {
    const hex = engine.getStationHex("clapham_junction")!;
    await start(`?hex=${hex}`);
    const late: WorkerResponse[] = [];
    held = late;
    overlayBtn("total").click();
    await settle();
    overlayBtn("commute").click();
    const days = el<HTMLSelectElement>('[aria-label="Days in the office"]');
    days.value = "1";
    days.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    held = null;
    expect(late).toHaveLength(1);
    late.forEach(receive);
    await settle();
    overlayBtn("total").click();
    await settle();
    expect(
      drawn.at(-1)!.find((f) => f.h3Index === hex)!.totalGbp,
    ).toBe(totalsFor(1, "1bed").get(hex));
  });

  it("clears the old totals if a slow worker is still pricing new days", async () => {
    const hex = engine.getStationHex("clapham_junction")!;
    await start(`?hex=${hex}&overlay=total&maxTotal=1750`);
    const properties = () => drawn.at(-1)!;
    expect(properties().some(({ totalGbp }) => totalGbp > 0)).toBe(true);
    expect(properties().some((hex) => isInTime(hex) && !hex.fits)).toBe(true);

    vi.useFakeTimers();
    const late: WorkerResponse[] = [];
    held = late;
    drawn.length = 0;
    const days = el<HTMLSelectElement>('[aria-label="Days in the office"]');
    const pick = (value: string) => {
      days.value = value;
      days.dispatchEvent(new Event("change", { bubbles: true }));
    };
    pick("4");
    await vi.advanceTimersByTimeAsync(200);
    // A second change must not give the old totals longer.
    pick("1");
    await vi.advanceTimersByTimeAsync(49);
    expect(drawn).toHaveLength(0);
    expect(legend()).toContain("council tax and travel a month");
    await vi.advanceTimersByTimeAsync(1);
    expect(late).toHaveLength(2);
    expect(properties().every(({ totalGbp }) => totalGbp === -1)).toBe(true);
    expect(properties().every((hex) => hex.fits === isInTime(hex))).toBe(true);
    expect(legend()).toContain("Time to King's Cross");

    held = null;
    late.forEach(receive);
    await vi.advanceTimersByTimeAsync(0);
    expect(
      drawn.at(-1)!.find((f) => f.h3Index === hex)!.totalGbp,
    ).toBe(totalsFor(1, "1bed").get(hex));

    // Clear them again after a later change, with a timer of its own.
    held = [];
    pick("3");
    await vi.advanceTimersByTimeAsync(250);
    expect(properties().every(({ totalGbp }) => totalGbp === -1)).toBe(true);
  });

  it("goes straight from the old totals to the new ones", async () => {
    const hex = engine.getStationHex("clapham_junction")!;
    await start(`?hex=${hex}&overlay=total&maxTotal=1750`);
    vi.useFakeTimers();
    for (const value of ["4", "1"]) {
      const late: WorkerResponse[] = [];
      held = late;
      drawn.length = 0;
      const days = el<HTMLSelectElement>('[aria-label="Days in the office"]');
      days.value = value;
      days.dispatchEvent(new Event("change", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(200);
      held = null;
      late.forEach(receive);
      await vi.advanceTimersByTimeAsync(1000);
      // One drawing, with no flash before it and none left to come.
      expect(drawn).toHaveLength(1);
      const totals = totalsFor(Number(value), "1bed");
      for (const properties of drawn[0]!) {
        const total = totals.get(properties.h3Index);
        expect(properties.totalGbp).toBe(total ?? 0);
        expect(properties.fits).toBe(
        isInTime(properties) && (total ?? Infinity) <= 1750,
      );
      }
    }
  });

  it("keeps an open comparison menu while the new totals arrive", async () => {
    const hexes = ["clapham_junction", "st_albans"].map(
      (id) => engine.getStationHex(id)!,
    );
    await start(`?cmp=${hexes.join(",")}&compare=1&overlay=total&maxTotal=1750`);
    vi.useFakeTimers();
    const late: WorkerResponse[] = [];
    held = late;
    drawn.length = 0;
    const menu = (name: string) =>
      el<HTMLSelectElement>(`#comparison-panel select[aria-label="${name}"]`);
    menu("Days in the office").value = "1";
    menu("Days in the office").dispatchEvent(new Event("change", { bubbles: true }));

    // Moving a menu to a new row closes its list of choices.
    const railcardRow = () => menu("Railcard").closest("tr");
    const row = railcardRow();
    expect(row).not.toBeNull();
    await vi.advanceTimersByTimeAsync(250);
    expect(drawn).toHaveLength(1);
    expect(railcardRow()).toBe(row);
    held = null;
    late.forEach(receive);
    await vi.advanceTimersByTimeAsync(0);
    expect(drawn).toHaveLength(2);
    expect(railcardRow()).toBe(row);
  });

  it("prices travel again for a new railcard", async () => {
    const hex = engine.getStationHex("clapham_junction")!;
    await start(`?hex=${hex}&overlay=total`);
    sent.length = 0;
    const railcard = el<HTMLSelectElement>('select[aria-label*="ailcard"]');
    railcard.value = "disabled";
    railcard.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(sentTypes()).toContain("AREA_TRAVEL");
  });

  it.each([
    ["?access=drive&parking=7.5&overlay=total", true],
    ["?overlay=total", false],
  ])("names the parking price in the export of %s", async (query, isNamed) => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    await start(query);
    el(".shortlist-toggle").click();
    el('[data-shortlist-export="markdown"]').click();
    await settle();
    const [heading, , columns] = writeText.mock.lastCall![0].split("\n");
    expect(columns).toContain("Total cost");
    expect(heading!.includes("Station parking \u00a37.50 a day")).toBe(isNamed);
  });

  it("prices travel again for a new parking price", async () => {
    await start("?access=drive&overlay=total");
    const totals = () =>
      drawn.at(-1)!.map((hex) => hex.totalGbp);
    const before = totals();
    sent.length = 0;
    const box = [...document.querySelectorAll(".current-home__row")]
      .find((row) => row.textContent.startsWith("Station parking"))!
      .querySelector("input")!;
    box.value = "0";
    box.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(sentTypes()).toEqual(["AREA_TRAVEL"]);
    // Five days at 8 pounds is 173.33 a month, and other areas don't change.
    const saved = totals().map((total, i) => before[i]! - total);
    expect(new Set(saved.map((gbp) => Math.round(gbp / 10)))).toEqual(
      new Set([0, 17]),
    );
    expect(window.location.search).toBe("?access=walk,drive&parking=0&overlay=total");
  });

  it("uses the entered price in details and the comparison until Reset", async () => {
    const { pinA, mode, trip } = createInitialAppState();
    const driven = engine
      .computeIsochrone({
        ...{ requestId: 1, mode, trip, maxCutoffMins: 60 },
        ...{ pinA, pinB: null, accessMode: "walk,drive", maxAccessMins: 20 },
      })
      .cells.find((cell) => cell.accessMode === "drive")!.h3Index;
    await start(`?access=drive&hex=${driven}&cmp=${driven}`);
    el("#comparison-panel button").click();
    await settle();
    const shown = () =>
      ["#inspector-card", "#comparison-panel"].map(
        (id) => /Includes (\S+) parking/.exec(el(id).textContent!)?.[1],
      );
    expect(shown()).toEqual(["\u00a3173.33", "\u00a3173.33"]);
    const box = [...document.querySelectorAll(".current-home__row")]
      .find((row) => row.textContent.startsWith("Station parking"))!
      .querySelector("input")!;
    box.value = "6";
    box.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(shown()).toEqual(["\u00a3130", "\u00a3130"]);

    el(".header-action-btn--reset").click();
    el('.access-ways [value="drive"]').click();
    await settle();
    expect(box.value).toBe("8");
    expect(window.location.search).toBe("?access=walk,drive");
  });

  it("prices the routes that the limit on changes allows", async () => {
    await start("?overlay=total");
    const drawnTotals = () =>
      drawn.at(-1)!.map((hex) => hex.totalGbp);
    const expected = (maxChanges: MaxChanges) => {
      const totals = totalsFor(5, "1bed", maxChanges);
      return drawn
        .at(-1)!
        .map((hex) => totals.get(hex.h3Index) ?? 0);
    };
    const anyRoute = drawnTotals();
    expect(anyRoute).toEqual(expected(null));

    const changes = el<HTMLSelectElement>("#max-changes-select");
    changes.value = "0";
    changes.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    await settle();
    expect(drawnTotals()).toEqual(expected(0));
    expect(drawnTotals()).not.toEqual(anyRoute);

    // Going back must not reuse the totals of direct routes.
    changes.value = "";
    changes.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    await settle();
    expect(drawnTotals()).toEqual(anyRoute);
  });

  it("ranks Top areas by total cost, and empties them while prices update", async () => {
    await start("");
    el(".shortlist-toggle").click();
    const totalsShown = () =>
      [...document.querySelectorAll(".shortlist-row__total")].map((row) =>
        Number(row.textContent!.replace(/\D/g, "")),
      );
    el('[data-shortlist-sort="total"]').click();
    expect(document.querySelectorAll(".shortlist-row")).toHaveLength(0);
    expect(el(".shortlist-empty").textContent).toContain("Updating");
    expect(el("#control-panel").textContent).toContain("Updating");
    await settle();
    expect(window.location.search).toBe("?sort=total");
    const shown = totalsShown();
    expect(shown.length).toBeGreaterThan(3);
    expect(shown).toEqual([...shown].sort((a, b) => a - b));
    expect(shown[0]).toBe(
      Math.min(...drawn.at(-1)!
        .filter((p) => p.fits && p.totalGbp > 0)
        .map((p) => p.totalGbp)),
    );
  });

  it("keeps the reader's place in the expanded table while prices update", async () => {
    await start("?sort=total");
    el(".shortlist-toggle").click();
    el("#shortlist-panel .expand-button").click();
    await settle();
    await settle();
    const wrap = el("#shortlist-panel .comparison-table-wrap");
    const names = () =>
      [...wrap.querySelectorAll(".comparison-col__select")].map(
        (name) => name.textContent,
      );
    const totals = () =>
      [...wrap.querySelectorAll('[data-metric="est-total"] > td .comparison-cell__value')].map(
        (total) => Number(total.textContent!.replace(/\D/g, "")),
      );
    const before = { names: names(), totals: totals() };
    expect(before.names).toHaveLength(5);
    wrap.scrollTop = 345;
    wrap.querySelector<HTMLElement>(".comparison-group__toggle")!.click();
    const days = wrap.querySelector<HTMLSelectElement>(
      '[aria-label="Days in the office"]',
    )!;
    days.focus();
    held = [];
    days.value = "1";
    days.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();

    // The table prices its own areas, so only which are best is out of date.
    expect(held).toHaveLength(1);
    const isKept = () => [
      wrap.isConnected,
      wrap.scrollTop,
      wrap.querySelectorAll("tbody.is-closed").length,
      document.activeElement === days,
    ];
    expect(isKept()).toEqual([true, 345, 1, true]);
    expect(names()).toEqual(before.names);
    expect(wrap.getAttribute("aria-busy")).toBe("true");
    const priced = new Map(names().map((name, i) => [name, totals()[i]]));
    totals().forEach((total, i) => expect(total).toBeLessThan(before.totals[i]!));
    expect(document.querySelectorAll(".shortlist-row")).toHaveLength(0);

    held.splice(0).forEach(receive);
    held = null;
    await settle();
    await settle();
    expect(isKept()).toEqual([true, 345, 1, true]);
    expect(wrap.getAttribute("aria-busy")).toBe("false");
    expect(totals()).toEqual([...totals()].sort((a, b) => a - b));
    names().forEach((name, i) => {
      if (priced.has(name)) expect(totals()[i]).toBe(priced.get(name));
    });
  });

  it("lists no area that a new total cost limit may still remove", async () => {
    await start("");
    el(".shortlist-toggle").click();
    expect(document.querySelectorAll(".shortlist-row").length).toBeGreaterThan(0);
    limitTotal(1750);
    expect(document.querySelectorAll(".shortlist-row")).toHaveLength(0);
    await settle();
    const rows = [...document.querySelectorAll(".shortlist-row__total")];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(Number(row.textContent!.replace(/\D/g, ""))).toBeLessThanOrEqual(1750);
    }
  });

  it("prices a quiet refresh before it replaces the map", async () => {
    await start("?maxTotal=1750&overlay=total");
    const before = count();
    drawn.length = 0;
    sent.length = 0;
    receive({ type: "BUSES_READY", available: true });
    await settle();
    await settle();
    expect(sentTypes()).toEqual(["COMPUTE_ISOCHRONE", "AREA_TRAVEL"]);
    expect(drawn.length).toBeGreaterThan(0);
    const totals = totalsFor(5, "1bed");
    for (const hexes of drawn) {
      expect(hexes.length).toBeGreaterThan(0);
      for (const properties of hexes) {
        const total = totals.get(properties.h3Index);
        expect(properties.totalGbp).toBe(total ?? 0);
        expect(properties.fits).toBe(
        isInTime(properties) && (total ?? Infinity) <= 1750,
      );
      }
    }
    expect(count()).toBe(before);
  });

  it("opens a saved search that used totals when the data has no council tax", async () => {
    window.localStorage.setItem(
      SAVED_SEARCHES_STORAGE_KEY,
      JSON.stringify([
        {
          id: "totals",
          name: "Totals",
          query: "?maxTotal=2000&days=3&overlay=total&sort=total",
          savedAt: 1,
        },
      ]),
    );
    await start("", { ...figures, councilTaxBandDGbp: undefined });
    el(".header-action-btn--saved").click();
    el(".saved-searches-item__apply").click();
    await settle();
    const query = new URLSearchParams(window.location.search);
    expect(Object.fromEntries(query)).toEqual({ maxTotal: "2000", days: "3" });
    expect(overlayBtn("total").classList).not.toContain("is-active");
    expect(overlayBtn("commute").classList).toContain("is-active");
    expect(
      el('[data-shortlist-sort="best"]').getAttribute("aria-pressed"),
    ).toBe("true");
    expect(document.querySelectorAll(".shortlist-row").length).toBeGreaterThan(0);
    expect(sentTypes()).not.toContain("AREA_TRAVEL");
    window.localStorage.clear();
  });

  // Vary council tax, since an area has no total without it.
  const taxOf = (tax: (parkWalkMins: number) => number): AreaFigures => ({
    ...figures,
    councilTaxBandDGbp: Uint16Array.from(figures.parkWalkMins!, tax),
  });
  const notKnown =
    "Total cost isn't known for any area that matches your filters.";
  const noMatch = "No areas fit your limits.Loosen one limit to see some:";
  it.each([
    ["ranking by total", "?sort=total", taxOf(() => 0), notKnown],
    [
      "a total limit",
      "?maxTotal=3500",
      taxOf(() => 0),
      /^No areas fit.*Any total: [\d,]+ areas with no known total$/,
    ],
    [
      "both with another limit",
      "?maxTotal=3500&maxPark=5&sort=total",
      // Know totals only where the park limit removes the area.
      taxOf((parkWalkMins) => (parkWalkMins <= 5 ? 0 : 1200)),
      / with no known total/,
    ],
    [
      "totals that are known but over the limit",
      "?maxTotal=3500",
      taxOf(() => 60000),
      /^No areas fit your limits\.The cheapest total is \u00a3[\d,]+\. Loosen one limit:/,
    ],
    [
      "another limit that removes every area",
      "?maxNo2=15&sort=total",
      { ...taxOf(() => 0), no2Ugm3X10: figures.no2Ugm3X10!.map(() => 400) },
      noMatch,
    ],
  ])("explains an empty Top areas with %s", async (_, search, served, reason) => {
    await start(search, served);
    expect(document.querySelectorAll(".shortlist-row")).toHaveLength(0);
    expect(el(".shortlist-empty").hidden).toBe(false);
    expect(el(".shortlist-empty").textContent).toMatch(reason);
  });

  describe("when nothing fits", () => {
    const offered = (panel: string) => [
      ...document.querySelectorAll<HTMLButtonElement>(`${panel} .looser-limits button`),
    ];
    const settleAll = async () => {
      for (let i = 0; i < 6; i += 1) await settle();
    };

    it.each([
      "?cutoff=15&rent=1300",
      "?cutoff=20&rent=1500&maxCrime=50&maxNo2=15",
      "?cutoff=20&rent=1500&maxPark=5&maxPrimary=5",
      "?cutoff=20&maxTotal=1750",
      "?a=canary_wharf&cutoff=20&changes=0&rent=1500",
      "?a=canary_wharf&cutoff=20&changes=0&maxTotal=1750",
    ])("promises the count that each button then gives, for %s", async (search) => {
      await start(search);
      await settleAll();
      expect(count()).toBe("0");
      const labels = offered("#control-panel").map((button) => button.textContent);
      expect(labels.length).toBeGreaterThan(0);
      expect(offered("#shortlist-panel").map((b) => b.textContent)).toEqual(labels);
      // Come back to these limits after each one.
      el(".header-action-btn--saved").click();
      el(".saved-searches-form__submit").click();
      const before = window.location.search;
      for (const [i, label] of labels.entries()) {
        offered("#control-panel")[i]!.click();
        expect(document.activeElement).toBe(el(".reach-stat"));
        await settleAll();
        expect(count()).toBe(label!.match(/: ([\d,]+) area/)![1]);
        expect(window.location.search).not.toBe(before);
        expect(offered("#control-panel")).toHaveLength(0);
        el(".saved-searches-item__apply").click();
        await settleAll();
      }
      window.localStorage.clear();
    });

    it("moves the focus to the first area, once the engine has found it", async () => {
      await start("?cutoff=15&rent=1300");
      el(".shortlist-toggle").click();
      offered("#shortlist-panel")[0]!.click();
      expect(document.activeElement).toBe(el(".shortlist-row"));
    });

    it("asks the engine about changes once, however far a slider moves", async () => {
      await start("?a=canary_wharf&cutoff=20&changes=0&rent=1500");
      await settleAll();
      const trials = () =>
        sent.filter((m) => m.type === "COMPUTE_ISOCHRONE" && m.payload.isTrial);
      expect(trials()).toHaveLength(1);
      expect(trials()[0]).toMatchObject({ payload: { maxChanges: 1 } });
      moveSlider(el<HTMLInputElement>("#cutoff-slider"), 15);
      await settleAll();
      expect(count()).toBe("0");
      expect(trials()).toHaveLength(1);
    });

    it("asks the engine nothing while areas fit, or without that limit", async () => {
      await start("?cutoff=15&rent=1300");
      await settleAll();
      choose("maxPark", "10");
      expect(sentTypes().filter((type) => type === "COMPUTE_ISOCHRONE")).toHaveLength(1);
    });
  });

  it.each([
    ["the data has no council tax", { ...figures, councilTaxBandDGbp: undefined }, true],
    ["the engine cannot price areas", figures, false],
  ])("turns total costs off when %s", async (_, served, canPrice) => {
    await start("?maxTotal=2000&overlay=total&sort=total", served, canPrice);
    expect(tick().disabled).toBe(true);
    expect(overlayBtn("total").disabled).toBe(true);
    expect(overlayBtn("total").title).toBe("Total cost unavailable in this snapshot");
    expect(overlayBtn("commute").classList).toContain("is-active");
    expect(el<HTMLButtonElement>('[data-shortlist-sort="total"]').disabled).toBe(true);
    expect(document.querySelectorAll(".shortlist-row").length).toBeGreaterThan(0);
    expect(count()).not.toContain("Updating");
    expect(marker()).toBe("");
    expect(window.location.search).toBe("?maxTotal=2000");
  });

  it("checks an open area against a total cost limit once it is priced", async () => {
    const hex = engine.getStationHex("clapham_junction")!;
    await start(`?hex=${hex}`);
    const limits = () =>
      (
        document.querySelector(".area-answer__limits") ??
        document.querySelector(".verdict-badge .sr-only")
      )?.textContent;
    expect(limits()).toMatch(/^Within your /);
    const late: WorkerResponse[] = [];
    held = late;
    limitTotal(1750);
    await settle();
    expect(limits()).toBeUndefined();
    held = null;
    late.forEach(receive);
    await settle();
    const over = Math.round(totalsFor(5, "1bed").get(hex)! - 1750);
    expect(over).toBeGreaterThan(0);
    expect(limits()).toBe(
      `\u00a3${over.toLocaleString("en-GB")} over your \u00a31,750 total limit.`,
    );
  });

  it.each([
    ["the data has no council tax", { ...figures, councilTaxBandDGbp: undefined }, true],
    ["the data has no figures", null, true],
    ["the engine cannot price areas", figures, false],
  ])("still checks an area's other limits when %s", async (_, served, canPrice) => {
    const hex = engine.getStationHex("clapham_junction")!;
    await start(`?maxTotal=2000&sort=total&hex=${hex}`, served, canPrice);
    expect(
      (
        document.querySelector(".area-answer__limits") ??
        document.querySelector(".verdict-badge .sr-only")
      )?.textContent,
    ).toMatch(/^Within your /);
  });
});
