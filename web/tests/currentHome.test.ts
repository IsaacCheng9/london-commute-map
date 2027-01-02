// @vitest-environment jsdom
import { cellToLatLng } from "h3-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetHexRegistryForTests,
  setH3TestFallbackForTests,
} from "../src/shared/h3";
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
import { buildHexGeometryBatch } from "../src/worker/hexGeometry";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  getOfficeHub,
  hubToPinInput,
  type HexExplanation,
  type WorkerRequest,
  type WorkerResponse,
} from "../src/worker/types";
import { matchWidth, restoreH3TestFallbackForTests } from "./setup";
import { moveSlider } from "./moveSlider";
import { chooseOffice } from "./workplaceBoxes";

const mapListeners = new Map<string, (event: unknown) => void>();
let clickedHex = "";

// Leave out who lives where, as some tests count downloads.
vi.mock("../src/app/people", () => ({ loadPeople: async () => () => ({}) }));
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
      isSourceLoaded = () => true;
      refreshTiles() {}
      triggerRepaint() {}
      setFeatureState() {}
      setFilter() {}
      setPaintProperty() {}
      setLayoutProperty() {}
      queryRenderedFeatures = () => [{ properties: { h3Index: clickedHex } }];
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
      ["10,000.50", 10000.5],
      ["100,00", undefined],
      ["12,50", undefined],
      ["1250,", undefined],
    ] as const) {
      expect(parseHousingGbp(text), text).toBe(gbp);
    }
  });

  it("reads back a saved home and ignores anything malformed", () => {
    store(hatfield);
    expect(readCurrentHome()).toEqual(hatfield);
    // Homes saved under a bus stop's full name keep it.
    const stop = { ...hatfield, label: "Goodge Street Station (Bus)" };
    store(stop);
    expect(readCurrentHome()).toEqual(stop);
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

describe("describeHomeGaps with a price that may be less", () => {
  // The marked side may cost less than its figure, which moves the gap.
  it.each([
    [900, "area", "Up to \u00a3900 a month more"],
    [-900, "area", "At least \u00a3900 a month less"],
    [20, "area", "About the same cost or less"],
    [900, "home", "At least \u00a3900 a month more"],
    [-900, "home", "Up to \u00a3900 a month less"],
    [20, "home", "About the same cost or more"],
  ] as const)("describes a gap of %s with the %s marked", (gbp, upTo, sub) => {
    expect(describeHomeGaps({ mins: 5, gbp, upTo })).toMatchObject({ sub });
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

  it("compares driving with walking when both take the same train", () => {
    // The fare alone could be lower with a season ticket, so it says 'up to'.
    const legs = [
      {
        mode: "national_rail" as const,
        routeName: "Thameslink to Brighton",
        ...{ fromStop: "St Albans City", toStop: "St Pancras", viaStops: [] },
        ...{ durationMins: 20, cancelRatePct: 1, p90DelayMins: 2 },
      },
    ];
    const near = { ...home, legs, accessMode: "walk" as const };
    const far = { ...near, accessMode: "drive" as const };
    const travel = { ...settings.travel, parkingGbp: 7.5 };
    const gap = (a: typeof near | typeof far, b: typeof near | typeof far) =>
      getHomeGaps(a, b, 900, { ...settings, travel });
    expect(gap(far, near).upTo).toBeUndefined();
    expect(Number(gap(far, near).gbp) - Number(gap(near, near).gbp)).toBe(163);
    expect(Number(gap(near, far).gbp) - Number(gap(near, near).gbp)).toBe(-163);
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

  it("marks the side that may cost less, unless both use the same travel", () => {
    const outer = {
      ...area,
      legs: [
        {
          mode: "national_rail" as const,
          routeName: "Thameslink to Brighton",
          fromStop: "St Albans City",
          toStop: "St Pancras",
          viaStops: [],
          durationMins: 20,
          cancelRatePct: 1,
          p90DelayMins: 2,
        },
      ],
    };
    expect(getHomeGaps(outer, home, null, settings).upTo).toBe("area");
    expect(getHomeGaps(home, outer, null, settings).upTo).toBe("home");
    const other = {
      ...outer,
      legs: [{ ...outer.legs[0]!, fromStop: "Luton" }],
    };
    expect(getHomeGaps(outer, other, null, settings).gbp).toBe(
      "both may cost less than shown",
    );
    // Both reach Reading's weekly cap, but a season ticket to the Tube differs.
    const reading = {
      ...outer,
      legs: [
        {
          ...outer.legs[0]!,
          routeName: "Great Western Railway to Paddington",
          fromStop: "Reading",
          toStop: "Paddington",
        },
      ],
    };
    const onTube = {
      ...reading,
      legs: [
        ...reading.legs,
        {
          ...reading.legs[0]!,
          mode: "tube" as const,
          routeName: "Bakerloo to Elephant & Castle",
          fromStop: "Paddington",
          toStop: "Oxford Circus",
        },
      ],
    };
    expect(getHomeGaps(reading, onTube, null, settings).gbp).toBe(
      "both may cost less than shown",
    );
    // Notes don't say how many buses are charged, so the prices must match too.
    const bus = { ...outer.legs[0]!, mode: "bus" as const, routeName: "SB1" };
    // The train takes over an hour, so the second bus costs a new fare.
    const train = { ...outer.legs[0]!, durationMins: 70 };
    const oneBus = { ...outer, legs: [bus, train] };
    const twoBuses = { ...outer, legs: [bus, train, bus] };
    expect(getTravelCost(oneBus, false, settings.travel).note).toBe(
      getTravelCost(twoBuses, false, settings.travel).note,
    );
    expect(getHomeGaps(oneBus, twoBuses, null, settings).gbp).toBe(
      "both may cost less than shown",
    );
    // Two areas on one station save the same, so only their housing differs.
    const dearer = {
      ...outer,
      medianRent1BedGbp: outer.medianRent1BedGbp! + 200,
    };
    const gaps = getHomeGaps(dearer, outer, null, settings);
    expect(gaps).toEqual({ mins: 0, gbp: 200 });
    expect(describeHomeGaps(gaps).sub).toBe("\u00a3200 a month more");
  });

  it("says when home is this area, still loading or off the map", () => {
    const line = (at: CurrentHome, homeDetails?: "off-map" | "failed") =>
      describeHome(area, { home: at, homeDetails }, settings)?.line;
    expect(describeHome(area, { home: null }, settings)).toBeNull();
    expect(line(homeAt(hexA))).toBe("Your current home is in this area");
    expect(line(hatfield)).toBe("Comparing with home\u2026");
    expect(line(hatfield, "off-map")).toBe(
      "Can't compare with home: the map doesn't cover it",
    );
    expect(line(hatfield, "failed")).toContain("didn't load");
  });

  it("says when home's costs are only typical", () => {
    const typical = (at: CurrentHome) =>
      describeHome(area, { home: at, homeDetails: home }, settings)?.typical;
    expect(typical(homeAt(hexB))).toBe(
      "Home uses typical 1-bed costs for its area",
    );
    expect(typical(homeAt(hexB, 0))).toBeUndefined();
  });
});

describe("current home in the app", () => {
  const requests: WorkerRequest[] = [];
  const added: [string, EventListenerOrEventListenerObject][] = [];
  const fetchMock = vi.fn<() => Promise<Response>>();
  let port: EventTarget;
  let editReply: (reply: WorkerResponse) => WorkerResponse | null;

  const el = <T extends HTMLElement = HTMLElement>(selector: string) =>
    document.querySelector<T>(selector)!;
  const line = () => el(".home-line > strong").textContent;
  const cost = () => el<HTMLInputElement>(".current-home input");
  const types = (seen: readonly WorkerRequest[]) => seen.map(({ type }) => type);

  /** Send a reply to the app, unless a test holds it back. */
  function reply(answer: WorkerResponse): void {
    const data = editReply(answer);
    if (data) port.dispatchEvent(new MessageEvent("message", { data }));
  }

  /** Answer everything the app asks for, and return the requests. */
  async function answerAll(): Promise<WorkerRequest[]> {
    const seen: WorkerRequest[] = [];
    const handle = createRouterWorkerHandler({
      postMessage: reply,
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

  /** Hold back home's details, and return a way to send them. */
  function holdHome(): () => void {
    const edit = editReply;
    let held: WorkerResponse | undefined;
    editReply = (data) => {
      const isHome =
        data.type === "EXPLAIN_RESULT" && data.explanation.h3Index === hexB;
      if (isHome) held = data;
      return isHome ? null : edit(data);
    };
    return () => {
      editReply = edit;
      reply(held!);
    };
  }

  async function start(search = "") {
    window.history.replaceState(null, "", `/${search}`);
    await import("../src/main");
    const seen = await answerAll();
    mapListeners.get("style.load")?.({});
    return seen;
  }

  function clickArea(h3Index: string) {
    clickedHex = h3Index;
    mapListeners.get("click")!({
      point: { x: 1, y: 1 },
      lngLat: { lat: 51.5, lng: -0.1 },
    });
  }

  async function openArea(h3Index: string) {
    clickArea(h3Index);
    return answerAll();
  }

  /** Change a setting that needs a new map. */
  function setAccess(mins: number) {
    const slider = el<HTMLInputElement>("#max-access-slider");
    moveSlider(slider, mins);
  }

  async function searchFor(text: string) {
    el(".current-home .pin-drop-btn").click();
    const input = el<HTMLInputElement>('[aria-label="Search location"]');
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(el(".search-result__main")).not.toBeNull());
    el(".search-result__main").click();
  }

  function typeCost(text: string, box = cost()) {
    box.value = text;
    box.dispatchEvent(new Event("change", { bubbles: true }));
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    setH3TestFallbackForTests(null);
    resetHexRegistryForTests();
    vi.resetModules();
    requests.length = 0;
    editReply = (data) => data;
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
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const [type, listener] of added.splice(0)) {
      window.removeEventListener(type, listener);
    }
    localStorage.clear();
    window.history.replaceState(null, "", "/");
    resetHexRegistryForTests();
    restoreH3TestFallbackForTests();
  });

  it("sets home from an area's details, then compares other areas", async () => {
    await start();
    await openArea(hexB);
    expect(el(".home-line")).toBeNull();
    const button = el(".home-link--set");
    button.focus();
    button.click();
    expect(line()).toBe("Your current home is in this area");
    expect(button.isConnected).toBe(false);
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
    const input = el<HTMLInputElement>('[aria-label="Search location"]');
    expect(input.placeholder).toBe("Search for your current home...");
    input.value = "Victoria";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(el(".search-result__meta").textContent).toContain(
      "Set as current home",
    );
    el(".search-result__main").click();
    expect(el(".current-home strong").textContent).toBe("Victoria");
    expect(document.activeElement).toBe(cost());
    // Only an open section can show it.
    expect(cost().closest("details:not([open])")).toBeNull();
    expect(window.location.search).toBe("?a=kings_cross");
    // Adding a place afterwards is a quick trip again.
    el(".quick-trips .pin-drop-btn").click();
    expect(input.placeholder).toBe("Search for a place to add...");
  });

  it("keeps home and its cost out of links and saved searches", async () => {
    store(homeAt(hexB, 654.32));
    const seen = await start(`?hex=${hexA}`);
    typeCost("987.65");
    el<HTMLFormElement>(".saved-searches-form").dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    typeCost("876.54");
    const [lat] = cellToLatLng(hexB);
    // Leave out its id and time, which can contain any digits or letters.
    const saved = localStorage
      .getItem("lcm.savedSearches.v1")!
      .replace(/"id":"[^"]*"|"savedAt":\d+/g, "");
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

  it("leaves a half-typed amount alone when the section redraws", async () => {
    // Nowhere near London, which the section says once that is known.
    store({ ...homeAt(hexB, 1200), lat: 51, lng: -1 });
    await start(`?hex=${hexA}`);
    const box = cost();
    box.focus();
    box.value = "13";
    box.setSelectionRange(1, 1);
    const note = () => el(".current-home .snap-caption").textContent;
    const isOffMap = () => note()!.includes("doesn't cover this place");
    expect(isOffMap()).toBe(true);
    // Asking for new times forgets this until they arrive.
    chooseOffice("Bank");
    expect(isOffMap()).toBe(false);
    await answerAll();
    expect(isOffMap()).toBe(true);
    expect(document.activeElement).toBe(box);
    expect([box.value, box.selectionStart]).toEqual(["13", 1]);
    expect(readCurrentHome()?.housingGbp).toBe(1200);
    // Enter leaves the box, which puts the amount in use.
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(document.activeElement).not.toBe(box);
  });

  it("follows new settings with one request for home and no second map", async () => {
    store(homeAt(hexB));
    await start(`?hex=${hexA}`);
    expect(line()).toMatch(/than home|as home/);
    const trip = [
      ...document.querySelectorAll<HTMLSelectElement>(".control-panel select"),
    ].find((select) => [...select.options].some((o) => o.value === "evening"))!;
    trip.value = "evening";
    trip.dispatchEvent(new Event("change", { bubbles: true }));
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
    // Its button has gone, so move a keyboard to the one that sets a home.
    expect(document.activeElement).toBe(el(".current-home .pin-drop-btn"));
    await answerAll();
    expect(el(".home-line")).toBeNull();
    expect(el(".home-link--set")).not.toBeNull();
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
    await searchFor("AL2 1AA");
    const message =
      "Can't compare with home: the map doesn't cover it";
    expect(line()).toBe(message);
    expect(types(await answerAll())).toEqual(["EXPLAIN_HEX"]);
    expect(line()).toBe(message);
  });

  it("explains a home the map does not cover", async () => {
    // The demo maps Hatfield, so use countryside with no station.
    store({ ...hatfield, lat: 51.72, lng: -0.33, label: "Farm" });
    await start(`?hex=${hexA}`);
    expect(line()).toBe(
      "Can't compare with home: the map doesn't cover it",
    );
    expect(el(".current-home .snap-caption").textContent).toContain(
      "doesn't cover this place",
    );
  });

  it("waits for an area's costs before comparing it with home", async () => {
    store(homeAt(hexB));
    await start(`?hex=${hexA}`);
    expect(line()).toMatch(/than home|as home/);
    clickArea(engine.getStationHex("victoria")!);
    await vi.advanceTimersByTimeAsync(60);
    expect(el("#inspector-card").getAttribute("aria-busy")).toBe("true");
    expect(line()).toBe("Comparing with home\u2026");
    await answerAll();
    expect(line()).toMatch(/than home|as home/);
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

  it("brings the cost of a new home into view on phones", async () => {
    window.matchMedia = (query) => matchWidth(query, 390);
    // Stand in for the method, which jsdom leaves out.
    const shown: [Element, unknown][] = [];
    Element.prototype.scrollIntoView = function (options) {
      if (this === cost()) shown.push([this, options]);
    };
    try {
      await start();
      el(".current-home .pin-drop-btn").click();
      const input = el<HTMLInputElement>('[aria-label="Search location"]');
      input.value = "Victoria";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      el(".search-result__main").click();
      expect(document.activeElement).toBe(cost());
      expect(shown).toEqual([[cost(), { block: "center" }]]);
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });

  it("opens the cost field from Edit on phones, with the amount selected", async () => {
    window.matchMedia = (query) => matchWidth(query, 390);
    store(homeAt(hexB, 1200));
    await start(`?hex=${hexA}`);
    el(".home-line .home-link").click();
    expect(el(".control-panel--expanded")).not.toBeNull();
    expect(document.activeElement).toBe(cost());
    // Select the amount, ready to type over.
    expect(cost().value).toBe("1,200");
    expect([cost().selectionStart, cost().selectionEnd]).toEqual([0, 5]);
  });

  it("asks for home only while an area or the comparison is open", async () => {
    store(homeAt(hexB));
    expect(types(await start())).toEqual(["INIT", "COMPUTE_ISOCHRONE"]);
    setAccess(20);
    expect(types(await answerAll())).toEqual(["COMPUTE_ISOCHRONE"]);
    const seen = await openArea(hexA);
    expect(seen.map((r) => "h3Index" in r && r.h3Index)).toEqual([hexA, hexB]);
    expect(line()).toMatch(/than home|as home/);
  });

  it("asks for home once when its cost changes while it loads", async () => {
    store(homeAt(hexB));
    await start();
    const sendHome = holdHome();
    await openArea(hexA);
    typeCost("900");
    expect(requests).toEqual([]);
    expect(line()).toBe("Comparing with home\u2026");
    sendHome();
    await vi.advanceTimersByTimeAsync(0);
    expect(line()).toMatch(/than home|as home/);
  });

  it("forgets about home when its area closes before the next map", async () => {
    store(homeAt(hexB));
    await start();
    holdHome();
    await openArea(hexA);
    el(".inspector-card__close").click();
    setAccess(20);
    expect(types(await answerAll())).toEqual(["COMPUTE_ISOCHRONE"]);
  });

  it("asks for home when the comparison opens", async () => {
    window.matchMedia = (query) => matchWidth(query, 390);
    store(homeAt(hexB));
    const before = await start(`?cmp=${hexA}`);
    expect(JSON.stringify(before)).not.toContain(hexB);
    el("[data-mobile-chip=compare]").click();
    expect(types(await answerAll())).toEqual(["EXPLAIN_HEX"]);
    expect(el('tr[data-metric="home"]').textContent).toMatch(/commute|min/);
  });

  it("compares with home on every step of a slider", async () => {
    store(homeAt(hexB));
    await start(`?hex=${hexA}`);
    for (const mins of [20, 25, 30]) {
      setAccess(mins);
      const seen = await answerAll();
      expect(seen).toMatchObject([
        { type: "COMPUTE_ISOCHRONE" },
        { h3Index: hexA, maxAccessMins: mins },
        { h3Index: hexB, maxAccessMins: mins },
      ]);
      expect(line()).toMatch(/than home|as home/);
    }
  });

  it("compares with home before an open area's quick trips", async () => {
    store(homeAt(hexB));
    await start();
    editReply = (data) => {
      if (data.type === "QUICK_TRIPS_RESULT") return null;
      if (data.type !== "EXPLAIN_RESULT") return data;
      const { quickTrips: _, ...explanation } = data.explanation;
      return {
        ...data,
        explanation: { ...explanation, quickTripsStatus: "timing" },
      };
    };
    // Home reuses the map's search, but quick trips can take seconds.
    const seen = await openArea(hexA);
    expect(types(seen)).toEqual(["EXPLAIN_HEX", "EXPLAIN_HEX", "QUICK_TRIPS"]);
    expect(line()).toMatch(/than home|as home/);
  });

  it("refuses a home that is too far away", async () => {
    store(homeAt(hexB, 700));
    await start();
    fetchMock.mockImplementation(async () =>
      Response.json({
        status: 200,
        result: { postcode: "M1 1AE", latitude: 53.48, longitude: -2.23 },
      }),
    );
    await searchFor("M1 1AE");
    expect(el(".search-feedback").textContent).toBe(
      "M1 1AE is too far from London to compare.",
    );
    expect(readCurrentHome()).toEqual(homeAt(hexB, 700));
    expect(el(".current-home strong").textContent).toBe("Mum's flat");
  });

  it("says when home's details fail, then tries again", async () => {
    store(homeAt(hexB));
    let failing = true;
    let asked = 0;
    editReply = (data) => {
      if (data.type !== "EXPLAIN_RESULT" || data.explanation.h3Index !== hexB) {
        return data;
      }
      asked += 1;
      const { requestId } = data;
      return failing ? { type: "ERROR", requestId, message: "Broken" } : data;
    };
    await start(`?hex=${hexA}`);
    const failed = "Can't compare with home: its details didn't load";
    expect(line()).toBe(failed);
    expect(asked).toBe(1);

    // Editing home tries again, and so does opening another area.
    typeCost("900");
    await answerAll();
    expect(asked).toBe(2);
    expect(line()).toBe(failed);
    failing = false;
    await openArea(engine.getStationHex("victoria")!);
    expect(asked).toBe(3);
    expect(line()).toMatch(/than home|as home/);
  });

  it.each([
    [true, /than home|as home/],
    [false, /doesn't cover it/],
  ])("waits for buses (available: %s) to place home", async (ok, expected) => {
    store(homeAt(hexB));
    let ready = false;
    editReply = (data) => {
      if (data.type === "INIT_READY") return { ...data, hasBuses: true };
      if (data.type !== "ISOCHRONE_RESULT" || ready) return data;
      const cells = data.payload.cells.filter((c) => c.h3Index !== hexB);
      return {
        ...data,
        payload: {
          ...data.payload,
          cells,
          hexGeometry: buildHexGeometryBatch(cells.map((c) => c.h3Index)),
        },
      };
    };
    const seen = await start(`?hex=${hexA}`);
    const note = () => el(".current-home .snap-caption").textContent;
    expect(line()).toBe("Comparing with home\u2026");
    expect(note()).not.toContain("no station");
    expect(JSON.stringify(seen)).not.toContain(hexB);

    ready = ok;
    reply({ type: "BUSES_READY", available: ok });
    await answerAll();
    expect(line()).toMatch(expected);
    expect(note()?.includes("doesn't cover")).toBe(!ok);
  });

  it("says that the map doesn't cover home once area details load without buses", async () => {
    store({ ...hatfield, lat: 51.72, lng: -0.33, label: "Farm" });
    editReply = (data) =>
      data.type === "INIT_READY"
        ? { ...data, extrasLoading: true, hasBuses: true }
        : data;
    await start(`?hex=${hexA}&buses=0`);
    reply({
      type: "EXTRAS_READY",
      extras: { hasCycles: true, hasCrime: true },
      crimeRates: new Map(),
    });
    // Buses that are turned off never draw the map again.
    reply({ type: "BUSES_READY", available: true });
    expect(await answerAll()).toEqual([]);
    expect(line()).toBe("Can't compare with home: the map doesn't cover it");
    expect(el(".current-home .snap-caption").textContent).toContain(
      "doesn't cover this place",
    );
  });

  it("keeps the focus in the comparison when home's details arrive", async () => {
    store(homeAt(hexB));
    await start(`?cmp=${hexA},${engine.getStationHex("victoria")!}`);
    const sendHome = holdHome();
    setAccess(20);
    await answerAll();
    const row = () => el('tr[data-metric="home"]').textContent;
    expect(row()).toContain("\u2026");
    const menu = el(".comparison-table select");
    menu.focus();
    sendHome();
    await vi.advanceTimersByTimeAsync(0);
    expect(row()).toMatch(/commute|min/);
    expect(document.activeElement).toBe(menu);
  });

  it("waits again when buses are turned back on while they load", async () => {
    store({ ...hatfield, lat: 51.72, lng: -0.33, label: "Farm" });
    editReply = (data) =>
      data.type === "INIT_READY" ? { ...data, hasBuses: true } : data;
    await start(`?hex=${hexA}`);
    const buses = el<HTMLInputElement>(".bus-toggle input");
    for (const expected of [/doesn't cover it/, /Comparing with home/]) {
      buses.click();
      expect(line()).toMatch(expected);
    }
  });

  it("stops waiting for home when the map fails after buses load", async () => {
    store(homeAt(hexB));
    editReply = (data) =>
      data.type === "INIT_READY" ? { ...data, hasBuses: true } : data;
    await start(`?cmp=${hexA},${engine.getStationHex("victoria")!}`);
    holdHome();
    setAccess(20);
    await answerAll();
    const row = () => el('tr[data-metric="home"]').textContent;
    expect(row()).toContain("\u2026");
    editReply = (data) =>
      data.type === "ISOCHRONE_RESULT"
        ? { type: "ERROR", requestId: data.payload.requestId, message: "Broken" }
        : data;
    reply({ type: "BUSES_READY", available: true });
    await answerAll();
    expect(row()).not.toContain("\u2026");
  });

  it("follows new office days and railcards at once", async () => {
    store(homeAt(hexB, 0));
    await start(`?hex=${hexA}`);
    const choose = async (index: number, value: string) => {
      const before = line();
      const menu = document.querySelectorAll<HTMLSelectElement>(
        "#inspector-card select",
      )[index]!;
      menu.value = value;
      menu.dispatchEvent(new Event("change", { bubbles: true }));
      expect(line(), value).toMatch(/a month (more|less)/);
      expect(line(), value).not.toBe(before);
    };
    await choose(0, "1");
    await choose(0, "5");
    await choose(1, "disabled");
    expect(requests).toEqual([]);
  });

  it("still sets home after the search box is cleared", async () => {
    await start();
    el(".current-home .pin-drop-btn").click();
    const input = el<HTMLInputElement>('[aria-label="Search location"]');
    input.value = "Strat";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    el(".search-clear").click();
    expect(input.placeholder).toBe("Search for your current home...");
    input.value = "Victoria";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    el(".search-result__main").click();
    expect(readCurrentHome()?.label).toBe("Victoria");
    expect(window.location.search).toBe("?a=kings_cross");
  });

  it("follows another tab that changes or removes home", async () => {
    store(homeAt(hexB, 700));
    await start(`?hex=${hexA}`);
    const changeElsewhere = (home: CurrentHome | null, key: string | null) => {
      if (home) store(home);
      else localStorage.removeItem(CURRENT_HOME_STORAGE_KEY);
      window.dispatchEvent(new StorageEvent("storage", { key }));
    };
    const before = line();
    changeElsewhere(homeAt(hexB, 1700), CURRENT_HOME_STORAGE_KEY);
    expect(cost().value).toBe("1,700");
    expect(line()).not.toBe(before);

    for (const key of [CURRENT_HOME_STORAGE_KEY, null]) {
      changeElsewhere(homeAt(hexB, 700), CURRENT_HOME_STORAGE_KEY);
      expect(el(".home-line")).not.toBeNull();
      const box = cost();
      changeElsewhere(null, key);
      expect(el(".home-line")).toBeNull();
      expect(cost()).toBeNull();
      // Editing the cost here must not bring the removed home back.
      typeCost("650", box);
      expect(localStorage.getItem(CURRENT_HOME_STORAGE_KEY)).toBeNull();
    }
  });

  it("names home as its details do, even when the route is a walk", async () => {
    const office = engine.getStationHex("kings_cross")!;
    await start(`?hex=${office}`);
    expect(el(".inspector-card__meta").textContent).toContain("direct walk");
    const station = el(".inspector-card__title").textContent;
    el(".home-link--set").click();
    expect(readCurrentHome()?.label).toBe(station);
  });
});
