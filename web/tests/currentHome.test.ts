// @vitest-environment jsdom
import { cellToLatLng } from "h3-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CURRENT_HOME_STORAGE_KEY,
  getHomeHex,
  parseHousingGbp,
  readCurrentHome,
  type CurrentHome,
} from "../src/state/currentHome";
import {
  describeHome,
  describeHomeGaps,
  getHomeGaps,
  type HomeSettings,
} from "../src/ui/homeComparison";
import { getMonthlyTotal, getTravelCost } from "../src/ui/monthlyCost";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  getOfficeHub,
  hubToPinInput,
  type HexExplanation,
  type WorkerRequest,
  type WorkerResponse,
} from "../src/worker/types";
import { matchWidth } from "./setup";

const mapListeners = new Map<string, (event: unknown) => void>();
let clickedHex = "";

vi.mock("maplibre-gl", () => ({
  default: {
    addProtocol: vi.fn(),
    NavigationControl: class {},
    AttributionControl: class {},
    ScaleControl: class {},
    Map: class {
      on(name: string, ...args: ((event: unknown) => void)[]) {
        mapListeners.set(name, args.at(-1)!);
      }
      once = this.on;
      addLayer() {}
      addControl() {}
      removeControl() {}
      addSource() {}
      getSource = () => ({ setData() {} });
      setFilter() {}
      setPaintProperty() {}
      setLayoutProperty() {}
      queryRenderedFeatures = () => [{ properties: { h3Index: clickedHex } }];
      getCanvas = () => document.body;
      getZoom = () => 10;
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

const engine = new LondonDemoEngine();
const hexA = engine.getStationHex("clapham_junction")!;
const hexB = engine.getStationHex("stratford")!;
const kingsCross = hubToPinInput(getOfficeHub("kings_cross"));
const canaryWharf = hubToPinInput(getOfficeHub("canary_wharf"));

const homeAt = (h3Index: string, housingGbp: number | null = null): CurrentHome => {
  const [lat, lng] = cellToLatLng(h3Index);
  return { lat, lng, label: "Mum's flat", housingGbp };
};
const hatfield: CurrentHome = {
  lat: 51.7639,
  lng: -0.2153,
  label: "Hatfield",
  housingGbp: 0,
};
const store = (home: unknown) =>
  localStorage.setItem(CURRENT_HOME_STORAGE_KEY, JSON.stringify(home));

afterEach(() => localStorage.removeItem(CURRENT_HOME_STORAGE_KEY));

describe("current home storage", () => {
  it("reads amounts strictly and allows zero", () => {
    for (const [text, gbp] of [
      ["", null],
      ["  ", null],
      ["0", 0],
      ["\u00a31,250", 1250],
      ["1250.55", 1250.55],
      ["20000", 20000],
      ["20001", undefined],
      ["-5", undefined],
      ["1e3", undefined],
      ["1200pcm", undefined],
    ] as const) {
      expect(parseHousingGbp(text), text).toBe(gbp);
    }
  });

  it("reads back a saved home and ignores anything malformed", () => {
    store(hatfield);
    expect(readCurrentHome()).toEqual(hatfield);
    store({ ...hatfield, housingGbp: "650" });
    expect(readCurrentHome()?.housingGbp).toBeNull();
    store({ ...hatfield, housingGbp: -1 });
    expect(readCurrentHome()?.housingGbp).toBeNull();
    for (const bad of [
      null,
      7,
      [],
      { ...hatfield, lat: "51.7" },
      { ...hatfield, lat: 53.4 },
      { ...hatfield, label: " \u0000 " },
    ]) {
      store(bad);
      expect(readCurrentHome(), JSON.stringify(bad)).toBeNull();
    }
    localStorage.setItem(CURRENT_HOME_STORAGE_KEY, "{");
    expect(readCurrentHome()).toBeNull();
  });
});

describe("describeHomeGaps", () => {
  it.each([
    [-25, 900, "25 min quicker and \u00a3900 a month more than home"],
    [3, -1250, "3 min slower and \u00a31,250 a month less than home"],
    [2, 900, "About the same commute as home, \u00a3900 a month more"],
    [-2, -50, "About the same commute as home, \u00a350 a month less"],
    [-3, 49, "3 min quicker than home, about the same cost"],
    [0, -49, "About the same commute as home, about the same cost"],
    [
      -25,
      "no rent for home",
      "25 min quicker than home. Cost not compared: no rent for home",
    ],
    [
      1,
      "no rent for home",
      "About the same commute as home. Cost not compared: no rent for home",
    ],
    [
      "no commute time for home",
      900,
      "\u00a3900 a month more than home. Commute not compared: no commute time for home",
    ],
    [
      "no commute time for home",
      "no travel cost for home",
      "Can't compare with home: no commute time for home",
    ],
  ])("puts %s min and %s pounds into words", (mins, gbp, line) => {
    expect(describeHomeGaps({ mins, gbp }).line).toBe(line);
  });
});

describe("getHomeGaps", () => {
  const settings: HomeSettings = {
    mode: "p90",
    rentBedrooms: "1bed",
    twoWorkplaces: false,
    travel: { officeDays: 5, railcard: "none" },
  };
  // Give both areas the same council tax, so the expected totals are simple.
  const explain = (h3Index: string, two = false): HexExplanation => {
    const exp = engine.explainHex(
      h3Index,
      "p90",
      "morning",
      kingsCross,
      two ? canaryWharf : null,
    );
    return {
      ...exp,
      neighbourhood: { ...exp.neighbourhood, councilTaxBandDGbp: 1800 },
    };
  };
  const area = explain(hexA);
  const home = explain(hexB);
  const total = (exp: HexExplanation, options = settings) =>
    getMonthlyTotal(
      exp.medianRent1BedGbp!,
      1800,
      getTravelCost(exp, options.twoWorkplaces, options.travel).gbp,
    )!.gbp;

  it("subtracts the totals that each area's details show", () => {
    expect(getHomeGaps(area, home, null, settings)).toEqual({
      mins: area.p90Mins! - home.p90Mins!,
      gbp: total(area) - total(home),
    });
    // Travel follows the office days on both sides.
    const oneDay = { ...settings, travel: { officeDays: 1 } };
    expect(getHomeGaps(area, home, null, oneDay).gbp).toBe(
      total(area, oneDay) - total(home, oneDay),
    );
  });

  it("adds travel to what the user pays, even when that is nothing", () => {
    const travel = getTravelCost(home, false, settings.travel).gbp!;
    expect(travel).toBeGreaterThan(0);
    for (const housing of [0, 650]) {
      expect(getHomeGaps(area, home, housing, settings).gbp).toBe(
        total(area) - Math.round(housing + travel),
      );
    }
  });

  it("uses the longer commute and both people's travel", () => {
    const two = { ...settings, twoWorkplaces: true };
    const [a, b] = [explain(hexA, true), explain(hexB, true)];
    expect(getHomeGaps(a, b, null, two)).toEqual({
      mins: a.p90Mins! - b.p90Mins!,
      gbp: total(a, two) - total(b, two),
    });
  });

  it("names each missing part and never guesses", () => {
    const noTax = { ...home, neighbourhood: undefined };
    const noRent = { ...area, medianRent1BedGbp: 0 };
    expect(getHomeGaps(noRent, noTax, null, settings).gbp).toBe(
      "no rent for this area and no council tax for home",
    );
    // An entered cost replaces home's rent and council tax, but not the area's.
    expect(getHomeGaps(area, noTax, 650, settings).gbp).toBeTypeOf("number");
    const noRoute = { ...home, p90Mins: null, walkMins: undefined, legs: [] };
    expect(getHomeGaps(area, noRoute, 650, settings)).toEqual({
      mins: "no commute time for home",
      gbp: "no travel cost for home",
    });
  });

  it("says when home is this area, still loading or off the map", () => {
    const line = (at: CurrentHome, homeDetails?: "off-map" | "failed") =>
      describeHome(area, { home: at, homeDetails }, settings)?.line;
    expect(describeHome(area, { home: null }, settings)).toBeNull();
    expect(line(homeAt(hexA))).toBe("Your current home is in this area");
    expect(line(hatfield)).toBe("Comparing with home\u2026");
    expect(line(hatfield, "off-map")).toBe(
      "Can't compare with home: the map has no station near Hatfield",
    );
    expect(line(hatfield, "failed")).toContain("didn't load");
  });

  it("says when home's costs are only typical", () => {
    const typical = (at: CurrentHome) =>
      describeHome(area, { home: at, homeDetails: home }, settings)?.typical;
    expect(typical(homeAt(hexB))).toBe(
      "Home uses typical 1-bed costs near Mum's flat",
    );
    expect(typical(homeAt(hexB, 0))).toBeUndefined();
  });
});

describe("current home in the app", () => {
  const requests: WorkerRequest[] = [];
  const added: [string, EventListenerOrEventListenerObject][] = [];
  const fetchMock = vi.fn<() => Promise<Response>>();
  let port: EventTarget;

  const el = <T extends HTMLElement = HTMLElement>(selector: string) =>
    document.querySelector<T>(selector)!;
  const line = () => el(".home-line > strong").textContent;
  const cost = () => el<HTMLInputElement>(".current-home input");
  const types = (seen: readonly WorkerRequest[]) => seen.map(({ type }) => type);

  /** Answer everything the app asks for, and return the requests. */
  async function answerAll(): Promise<WorkerRequest[]> {
    const seen: WorkerRequest[] = [];
    const handle = createRouterWorkerHandler({
      postMessage: (data: WorkerResponse) =>
        void port.dispatchEvent(new MessageEvent("message", { data })),
      demoEngine: engine,
    });
    while (requests.length > 0) {
      const request = requests.shift()!;
      seen.push(request);
      await handle(request);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    }
    return seen;
  }

  async function start(search = "") {
    window.history.replaceState(null, "", `/${search}`);
    await import("../src/main");
    const seen = await answerAll();
    mapListeners.get("style.load")?.({});
    return seen;
  }

  async function openArea(h3Index: string) {
    clickedHex = h3Index;
    mapListeners.get("click")!({
      point: { x: 1, y: 1 },
      lngLat: { lat: 51.5, lng: -0.1 },
    });
    return answerAll();
  }

  function typeCost(text: string) {
    cost().value = text;
    cost().dispatchEvent(new Event("change"));
  }

  beforeEach(() => {
    vi.resetModules();
    requests.length = 0;
    fetchMock.mockReset().mockRejectedValue(new TypeError("Offline"));
    port = Object.assign(new EventTarget(), {
      postMessage: (message: WorkerRequest) => requests.push(message),
    });
    const target: EventTarget = window;
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, "addEventListener").mockImplementation(
      (type, listener, options) => {
        added.push([type, listener!]);
        add(type, listener, options);
      },
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal("fetch", fetchMock);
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const [type, listener] of added.splice(0)) {
      window.removeEventListener(type, listener);
    }
    localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("sets home from an area's details, then compares other areas", async () => {
    await start();
    await openArea(hexB);
    expect(el(".home-line").hidden).toBe(true);
    const button = el(".home-link--set");
    expect(button.hidden).toBe(false);
    button.focus();
    button.click();
    expect(line()).toBe("Your current home is in this area");
    expect(button.hidden).toBe(true);
    expect(document.activeElement).toBe(el(".home-line .home-link"));
    expect(getHomeHex(readCurrentHome()!)).toBe(hexB);
    expect(types(await answerAll())).toEqual(["EXPLAIN_HEX"]);

    // Opening another area asks for that area only.
    expect(await openArea(hexA)).toHaveLength(1);
    expect(line()).toMatch(/than home|as home/);
  });

  it("sets home by search without adding a quick trip", async () => {
    await start();
    el(".current-home .pin-drop-btn").click();
    const input = el<HTMLInputElement>(".search-input");
    expect(input.placeholder).toBe("Search for your current home...");
    input.value = "Victoria";
    input.dispatchEvent(new Event("input"));
    expect(el(".search-result__meta").textContent).toContain(
      "Set as current home",
    );
    el(".search-result__main").click();
    expect(el(".current-home strong").textContent).toBe("Victoria");
    expect(document.activeElement).toBe(cost());
    expect(window.location.search).toBe("");
    // Adding a place afterwards is a quick trip again.
    el(".quick-trips .pin-drop-btn").click();
    expect(input.placeholder).toBe("Search for a place to add...");
  });

  it("keeps home and its cost out of links and saved searches", async () => {
    store(homeAt(hexB, 654.32));
    const seen = await start(`?hex=${hexA}`);
    typeCost("987.65");
    el<HTMLFormElement>(".saved-searches-form").dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    typeCost("876.54");
    const [lat] = cellToLatLng(hexB);
    const saved = localStorage.getItem("lcm.savedSearches.v1");
    expect(saved).toContain(hexA);
    for (const text of [window.location.href, saved]) {
      expect(text).not.toMatch(/876|987|654|Mum/);
      expect(text).not.toContain(hexB);
      expect(text).not.toContain(String(lat).slice(0, 7));
    }
    // Even the site's own worker never needs what the user pays.
    seen.push(...(await answerAll()));
    expect(JSON.stringify(seen)).toContain(hexB);
    expect(JSON.stringify(seen)).not.toMatch(/876|987|654|Mum/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readCurrentHome()?.housingGbp).toBe(876.54);
  });

  it("keeps home after Reset and does not count it as a change", async () => {
    store(homeAt(hexB, 0));
    await start("?days=3");
    const reset = [...document.querySelectorAll("button")].find(
      ({ textContent }) => textContent === "Reset",
    )!;
    expect(reset.disabled).toBe(false);
    reset.click();
    await answerAll();
    expect(reset.disabled).toBe(true);
    expect(cost().value).toBe("0");
    expect(readCurrentHome()).toEqual(homeAt(hexB, 0));
    expect(el(".control-panel .fold__value").textContent).toBe("");
  });

  it("goes back to the last amount when a new one is not valid", async () => {
    store(homeAt(hexB, 1200));
    await start();
    expect(cost().value).toBe("1,200");
    typeCost("lots");
    expect(cost().value).toBe("1,200");
    typeCost("");
    expect(readCurrentHome()?.housingGbp).toBeNull();
    // A cost never needs a new route.
    expect(requests).toEqual([]);
  });

  it("follows new settings with one request for home and no second map", async () => {
    store(homeAt(hexB));
    await start(`?hex=${hexA}`);
    expect(line()).toMatch(/than home|as home/);
    const trip = [
      ...document.querySelectorAll<HTMLSelectElement>(".control-panel select"),
    ].find((select) => [...select.options].some((o) => o.value === "evening"))!;
    trip.value = "evening";
    trip.dispatchEvent(new Event("change"));
    const seen = await answerAll();
    expect(types(seen)).toEqual([
      "COMPUTE_ISOCHRONE",
      "EXPLAIN_HEX",
      "EXPLAIN_HEX",
    ]);
    // The open area goes first, and home uses the same settings.
    const { quickTripPlaces, requestId, ...area } = seen[1] as Extract<
      WorkerRequest,
      { type: "EXPLAIN_HEX" }
    >;
    expect(area).toMatchObject({ h3Index: hexA, trip: "evening" });
    expect(seen[2]).toMatchObject({ ...area, h3Index: hexB });
    expect(line()).toMatch(/than home|as home/);
  });

  it("ignores details of a home that was removed while loading", async () => {
    await start(`?hex=${hexB}`);
    el(".home-link--set").click();
    expect(requests).toHaveLength(1);
    el(".current-home .saved-searches-item__delete").click();
    await answerAll();
    expect(el(".home-line").hidden).toBe(true);
    expect(el(".home-link--set").hidden).toBe(false);
    expect(localStorage.getItem(CURRENT_HOME_STORAGE_KEY)).toBeNull();
  });

  it("never shows the last home's figures for a new home", async () => {
    await start(`?hex=${hexA}`);
    fetchMock.mockImplementation(async () =>
      Response.json({
        status: 200,
        result: { postcode: "AL2 1AA", latitude: 51.72, longitude: -0.33 },
      }),
    );
    el(".home-link--set").click();
    // Move home off the map while the first home is still loading.
    el(".current-home .pin-drop-btn").click();
    const input = el<HTMLInputElement>(".search-input");
    input.value = "AL2 1AA";
    input.dispatchEvent(new Event("input"));
    await vi.waitFor(() => expect(el(".search-result__main")).not.toBeNull());
    el(".search-result__main").click();
    const message =
      "Can't compare with home: the map has no station near AL2 1AA";
    expect(line()).toBe(message);
    expect(types(await answerAll())).toEqual(["EXPLAIN_HEX"]);
    expect(line()).toBe(message);
  });

  it("explains a home the map does not cover", async () => {
    // The demo maps Hatfield, so use countryside with no station.
    store({ ...hatfield, lat: 51.72, lng: -0.33, label: "Farm" });
    await start(`?hex=${hexA}`);
    expect(line()).toBe(
      "Can't compare with home: the map has no station near Farm",
    );
    expect(el(".current-home .snap-caption").textContent).toContain(
      "no station near here",
    );
  });

  it("adds one row to the comparison only while home is set", async () => {
    await start(`?cmp=${hexA},${hexB}`);
    const row = () => el('tr[data-metric="home"]');
    expect(row()).toBeNull();
    el(".comparison-col__select").click();
    await answerAll();
    el(".home-link--set").click();
    await answerAll();
    expect(document.querySelectorAll('tr[data-metric="home"]')).toHaveLength(1);
    expect(row().children[1]!.textContent).toBe("Your home");
    expect(row().children[2]!.textContent).toMatch(/commute|min/);
    expect(row().querySelector(".is-best")).toBeNull();
  });

  it("opens the cost field from Edit on phones", async () => {
    window.matchMedia = (query) => matchWidth(query, 390);
    store(homeAt(hexB));
    await start(`?hex=${hexA}`);
    el(".home-line .home-link").click();
    expect(el(".control-panel--expanded")).not.toBeNull();
    expect(document.activeElement).toBe(cost());
  });
});
