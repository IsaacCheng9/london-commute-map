// @vitest-environment jsdom
import { cellToLatLng } from "h3-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASPECT_KEYS } from "../src/map/areaAspects";
import { createInitialAppState, type AppState } from "../src/state/appState";
import { QUICK_TRIPS_STORAGE_KEY } from "../src/state/quickTripPlaces";
import {
  URL_STATE_PARAMS,
  parseUrlState,
  serializeUrlState,
} from "../src/state/urlState";
import { describeTrips } from "../src/ui/figureInfo";
import { createLocationSearch } from "../src/ui/search/locationSearch";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  getOfficeHub,
  hubToPinInput,
  type HexExplanation,
  type PinInput,
  type WorkerRequest,
  type WorkerResponse,
} from "../src/worker/types";

const mapListeners = new Map<string, (event: unknown) => void>();
const sourceUpdates: string[] = [];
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
      getSource = (id: string) => ({
        setData: () => sourceUpdates.push(id),
      });
      isSourceLoaded = () => true;
      refreshTiles = (id: string) => sourceUpdates.push(id);
      triggerRepaint = () => mapListeners.get("render")?.({});
      setFeatureState() {}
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
const hexC = engine.getStationHex("victoria")!;
const kingsCross = hubToPinInput(getOfficeHub("kings_cross"));

const mum: PinInput = { lat: 51.4641, lng: -0.1703, label: "Mum's, SW11" };
const gym: PinInput = { lat: 51.5427, lng: -0.0013, label: "Gym \u{1f3cb}" };
// Inside London bounds, but far from every demo station.
const remote: PinInput = { lat: 51.9, lng: 0.6, label: "Remote farm" };

const parse = (search: string) =>
  parseUrlState(search, createInitialAppState()).quickTripPlaces;
const withPlaces = (...quickTripPlaces: PinInput[]): AppState => ({
  ...createInitialAppState(),
  quickTripPlaces,
});

/** Write a link as they were while they still held the places. */
const oldLink = (...places: PinInput[]): string =>
  `?${places.map(({ lat, lng, label }) => `qt=${lat},${lng},${encodeURIComponent(label)}`).join("&")}`;

describe("quick trips in the URL", () => {
  it("reads the places in an older link, but writes none", () => {
    expect(parse(oldLink(mum, gym))).toEqual([mum, gym]);
    expect(serializeUrlState(withPlaces(mum, gym))).toBe("");
  });

  it("ignores malformed and out-of-London entries but keeps valid ones", () => {
    const bad = [
      "",
      ",,",
      "soho",
      "soho,,Hub",
      "51.5",
      "51.5,-0.1",
      "51.5,-0.1,",
      "51.5,-0.1,%20%00%20",
      "NaN,-0.1,Name",
      "1e2,-0.1,Name",
      "51.5,Infinity,Name",
      "53.48,-2.24,Manchester",
      "-51.5,-0.1,South",
      "%E0%A4%A",
    ];
    for (const entry of bad) {
      expect(parse(`?qt=${entry}`), entry).toEqual([]);
    }
    const all = bad.map((entry) => `qt=${entry}`).join("&");
    expect(parse(`?${all}&qt=51.5,-0.1,Good`)).toEqual([
      { lat: 51.5, lng: -0.1, label: "Good" },
    ]);
  });

  it("limits the count, the name length and hidden characters", () => {
    const many = Array.from({ length: 50 }, (_, i) => `qt=51.5,-0.1,P${i}`);
    expect(parse(`?${many.join("&")}`).map(({ label }) => label)).toEqual([
      "P0",
      "P1",
      "P2",
    ]);
    const [long] = parse(`?qt=51.5,-0.1,${"%F0%9F%8F%8B".repeat(500)}`);
    expect(long!.label).toBe("\u{1f3cb}".repeat(30));
    const [hidden] = parse("?qt=51.5,-0.1,a%E2%80%AEb%0A%09c");
    expect(hidden!.label).toBe("a b c");
  });
});

describe("quick trips in the demo engine", () => {
  const explain = (places?: PinInput[], maxAccessMins?: number) =>
    engine.explainHex(
      hexB,
      "scheduled",
      "evening",
      kingsCross,
      null,
      undefined,
      "walk",
      maxAccessMins,
      places,
    );

  it("times each place as a morning trip in every weekday view", () => {
    const { scheduledMins, p50Mins, p90Mins } = engine.explainHex(
      hexB,
      "p90",
      "morning",
      mum,
      null,
    );
    const { quickTrips, ...rest } = explain([mum, remote]);
    expect(scheduledMins).toBeGreaterThan(0);
    expect(p90Mins).toBeGreaterThan(scheduledMins!);
    expect(quickTrips?.places).toEqual([
      { ...mum, times: { scheduledMins, p50Mins, p90Mins } },
      {
        ...remote,
        times: { scheduledMins: null, p50Mins: null, p90Mins: null },
      },
    ]);
    const { quickTrips: base, ...baseRest } = explain();
    expect(base).not.toHaveProperty("places");
    expect(rest).toEqual(baseRest);
    expect(quickTrips?.presets).toEqual(base?.presets);
  });

  it("walks to a place with no station nearby", () => {
    const hex = engine.getStationHex("slough")!;
    const [lat, lng] = cellToLatLng(hex);
    const walkTo = (metresNorth: number, maxAccessMins: number) => {
      const place = { lat: lat + metresNorth / 111_195, lng, label: "Gym" };
      expect(() => engine.explainHex(hex, "p90", "morning", place, null)).toThrow();
      const trips = engine.quickCheckTrips(hex, "walk", maxAccessMins, [place]);
      return trips.places?.[0]?.times.p90Mins;
    };
    expect(walkTo(1750, 15)).toBe(29);
    expect(walkTo(2500, 30)).toBeNull();
    expect(walkTo(2500, 45)).toBe(41);
  });

  it("receives the places through the worker", async () => {
    const replies: WorkerResponse[] = [];
    const handle = createRouterWorkerHandler({
      postMessage: (message) => replies.push(message),
    });
    await handle({
      type: "EXPLAIN_HEX",
      requestId: 1,
      h3Index: hexB,
      mode: "p90",
      trip: "morning",
      pinA: kingsCross,
      pinB: null,
      quickTripPlaces: [mum],
    });
    expect(replies[0]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: { quickTrips: { places: [mum] } },
    });
  });
});

describe("adding a place from the search", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  function mountSearch() {
    const host = document.createElement("div");
    document.body.append(host);
    const fetchImpl = vi.fn(
      async () => ({ ok: false, status: 404 }) as Response,
    );
    const handlers = {
      onInspectPlace: vi.fn(),
      onSetWorkplace: vi.fn(),
      onAddPlace: vi.fn(),
    };
    const search = createLocationSearch(host, handlers, { fetchImpl });
    const input = host.querySelector("input")!;
    const type = (value: string) => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    return { host, search, handlers, input, type, fetchImpl };
  }

  it("adds the chosen result once, then returns to normal searching", () => {
    const { host, search, handlers, input, type } = mountSearch();
    search.startAddingPlace();
    expect(document.activeElement).toBe(input);
    expect(input.placeholder).toBe("Search for a place to add...");
    type("Wrong place");
    host.querySelector<HTMLButtonElement>(".search-clear")!.click();
    type("Victoria");
    expect(host.querySelector(".search-result__action")).toBeNull();
    expect(host.querySelector(".search-result__meta")?.textContent).toContain(
      "Add to quick trips",
    );
    host.querySelector<HTMLButtonElement>(".search-result__main")!.click();
    expect(handlers.onAddPlace).toHaveBeenCalledOnce();
    expect(handlers.onInspectPlace).not.toHaveBeenCalled();
    expect(input.value).toBe("");

    type("Victoria");
    host.querySelector<HTMLButtonElement>(".search-result__main")!.click();
    expect(handlers.onAddPlace).toHaveBeenCalledOnce();
    expect(handlers.onInspectPlace).toHaveBeenCalledOnce();
    search.dispose();
  });

  it("stops adding on Escape or a press elsewhere", () => {
    const { search, input } = mountSearch();
    const cancels = [
      () =>
        input.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        ),
      () =>
        document.body.dispatchEvent(
          new Event("pointerdown", { bubbles: true }),
        ),
    ];
    for (const cancel of cancels) {
      search.startAddingPlace();
      cancel();
      expect(input.placeholder).toBe("Look up an area to live in");
    }
    search.dispose();
  });

  it("keeps the one-request-a-second limit while adding", async () => {
    vi.useFakeTimers();
    const { search, type, fetchImpl } = mountSearch();
    search.startAddingPlace();
    type("SW11 1AA");
    await vi.advanceTimersByTimeAsync(300);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    search.startAddingPlace();
    type("SW11 1AB");
    await vi.advanceTimersByTimeAsync(300);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    search.dispose();
  });
});

describe("quick trips in the app", () => {
  const requests: WorkerRequest[] = [];
  const addedListeners: [string, EventListenerOrEventListenerObject][] = [];
  const fetchMock = vi.fn(async () => {
    throw new TypeError("Offline in unit test");
  });
  let port: EventTarget;
  // Leave quick trips out of the details, as real data does on a first open.
  let tripsAreSlow = false;

  const el = <T extends HTMLElement = HTMLElement>(selector: string) =>
    document.querySelector<T>(selector)!;
  const all = (selector: string) => [
    ...document.querySelectorAll<HTMLElement>(selector),
  ];
  const addButton = () => el<HTMLButtonElement>(".quick-trips .pin-drop-btn");
  const rows = () =>
    all(".quick-trips__row").filter((row) => !row.hidden);
  const names = () => rows().map((row) => row.querySelector("input")!.value);
  const tableRows = () =>
    all('tr[data-metric="quick-trip-place"]').map((row) =>
      [...row.children].map((cell) => cell.textContent),
    );

  async function reply(data: WorkerResponse) {
    port.dispatchEvent(new MessageEvent("message", { data }));
    await Promise.resolve();
    await Promise.resolve();
  }

  /** Answer waiting requests up to a given type, returning the types seen. */
  async function answerAll(stopAt?: WorkerRequest["type"]): Promise<string[]> {
    const seen: string[] = [];
    while (requests.length > 0 && requests[0]!.type !== stopAt) {
      const request = requests.shift()!;
      seen.push(request.type);
      if (request.type === "INIT") {
        const { requestId } = request;
        await reply({
          type: "INIT_READY",
          requestId,
          engineSource: "demo",
          hasDrives: true,
        });
      } else if (request.type === "COMPUTE_ISOCHRONE") {
        const result = engine.computeIsochrone(request.payload);
        const cells = result.cells.filter(({ h3Index }) =>
          [hexA, hexB, hexC].includes(h3Index),
        );
        await reply({ type: "ISOCHRONE_RESULT", payload: { ...result, cells } });
      } else if (
        request.type === "QUICK_TRIPS" ||
        request.type === "NEAREST_PLACES" ||
        request.type === "RIDE_TIMING" ||
        request.type === "AREA_TRAVEL"
      ) {
        const handle = createRouterWorkerHandler({
          postMessage: (message) => void reply(message),
          demoEngine: engine,
        });
        await handle(request);
        await Promise.resolve();
      } else if (request.type === "EXPLAIN_HEX") {
        const { requestId } = request;
        const { quickTrips, ...details } = engine.explainHex(
          request.h3Index,
          request.mode,
          request.trip,
          request.pinA,
          request.pinB,
          request,
          request.accessMode,
          request.maxAccessMins,
          request.quickTripPlaces,
        );
        const explanation: HexExplanation = tripsAreSlow
          ? { ...details, quickTripsStatus: "timing" }
          : { ...details, quickTrips };
        await reply({ type: "EXPLAIN_RESULT", requestId, explanation });
      }
    }
    return seen;
  }

  async function start(search = "") {
    window.history.replaceState(null, "", `/${search}`);
    await import("../src/main");
    const seen = await answerAll();
    mapListeners.get("style.load")?.({});
    sourceUpdates.length = 0;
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

  function addPlace(query: string) {
    addButton().click();
    const input = el<HTMLInputElement>('[aria-label="Search location"]');
    input.value = query;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    el<HTMLButtonElement>(".search-result__main").click();
  }

  function rename(index: number, name: string) {
    const input = rows()[index]!.querySelector("input")!;
    input.value = name;
    input.dispatchEvent(new Event("change"));
  }

  beforeEach(() => {
    vi.resetModules();
    requests.length = 0;
    tripsAreSlow = false;
    fetchMock.mockClear();
    port = Object.assign(new EventTarget(), {
      postMessage: (message: WorkerRequest) => requests.push(message),
    });
    const target: EventTarget = window;
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, "addEventListener").mockImplementation(
      (type, listener, options) => {
        addedListeners.push([type, listener!]);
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
    for (const [type, listener] of addedListeners.splice(0)) {
      window.removeEventListener(type, listener);
    }
    window.localStorage.removeItem("lcm.savedSearches.v1");
    window.history.replaceState(null, "", "/");
  });

  it("adds, renames and removes a place without recomputing commutes", async () => {
    await start();
    addPlace("Victoria");
    expect(requests).toEqual([]);
    await openArea(hexB);
    const card = el("#inspector-card");
    expect(el(".inspector-quick-trips__place").textContent).toMatch(
      /^Victoria\d+m$/,
    );
    sourceUpdates.length = 0;

    addPlace("Bank");
    // The open details stay on screen while the new time is worked out.
    expect(card.hidden).toBe(false);
    expect(names()).toEqual(["Victoria", "Bank"]);
    expect(await answerAll()).toEqual(["QUICK_TRIPS"]);
    expect(all(".inspector-quick-trips__place")).toHaveLength(2);

    rename(1, "  Partner's   flat ");
    expect(await answerAll()).toEqual([]);
    expect(all(".inspector-quick-trips__place")[1]!.textContent).toMatch(
      /^Partner's flat\d+m$/,
    );
    // The closed section names the place too.
    expect(el('[data-section="quick-trips"] .fold__line').textContent).toContain(
      "Partner's flat",
    );
    rename(1, "   ");
    expect(names()[1]).toBe("Partner's flat");
    expect(await answerAll()).toEqual([]);

    rows()[0]!.querySelector("button")!.click();
    expect(await answerAll()).toEqual([]);
    expect(names()).toEqual(["Partner's flat"]);
    expect(all(".inspector-quick-trips__place")).toHaveLength(1);
    expect(sourceUpdates).not.toContain("commute-hexes");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("follows the view without timing the places again", async () => {
    const search = oldLink(mum);
    await start(`${search}&hex=${hexB}&cmp=${hexB},${hexA}`);
    const { times } = engine.quickCheckTrips(hexB, "walk", 30, [mum]).places![0]!;
    expect(new Set(Object.values(times)).size).toBe(3);
    for (const [label, mins] of [
      ["Typical day", times.p50Mins],
      ["Scheduled", times.scheduledMins],
      ["Bad day", times.p90Mins],
    ] as const) {
      all(".horizon-pill")
        .find((pill) => pill.textContent === label)!
        .click();
      expect(await answerAll()).not.toContain("QUICK_TRIPS");
      expect(el('[data-section="quick-trips"] h3').textContent).toBe(
        label === "Scheduled" ? "Quick Trips" : `Quick Trips (${label})`,
      );
      expect(el(".inspector-quick-trips__place").textContent).toBe(
        `${mum.label}${mins}m`,
      );
      expect(tableRows()[0]!.slice(0, 2)).toEqual([
        `${mum.label} (${label})`,
        `${mins}m`,
      ]);
      // A rename redraws the times on their own, so check it keeps the view.
      rename(0, "Home");
      expect(el(".inspector-quick-trips__place").textContent).toBe(
        `Home${mins}m`,
      );
      rename(0, mum.label);
    }
  });

  it("stops at three places and allows another after a removal", async () => {
    await start();
    for (const query of ["Victoria", "Bank", "Mayfair"]) addPlace(query);
    expect(rows()).toHaveLength(3);
    expect(addButton().disabled).toBe(true);
    rows()[0]!.querySelector("button")!.click();
    expect(addButton().disabled).toBe(false);
    expect(names()).toEqual(["Bank", "Mayfair"]);
  });

  const stored = () => window.localStorage.getItem(QUICK_TRIPS_STORAGE_KEY);
  /** Open the page again, as a reload or a later visit does. */
  async function startAgain(search = ""): Promise<void> {
    window.dispatchEvent(new Event("pagehide"));
    vi.resetModules();
    requests.length = 0;
    await start(search);
  }

  it("keeps places for the next visit, but never in the address", async () => {
    await start();
    addPlace("Victoria");
    rename(0, "Mum's, 50% + more");
    expect(window.location.search).toBe("?a=kings_cross");
    expect(el(".quick-trips .snap-caption").textContent).toBe(
      "Each area's details say which day and time these are for. Kept only in this browser, never in links or saved searches. Reset doesn't remove them.",
    );
    await startAgain();
    expect(names()).toEqual(["Mum's, 50% + more"]);
    const reset = el<HTMLButtonElement>(".header-action-btn--reset");
    reset.click();
    expect(reset.disabled).toBe(true);
    expect(names()).toEqual(["Mum's, 50% + more"]);
    rows()[0]!.querySelector("button")!.click();
    await startAgain("?a=bank_monument");
    expect(names()).toEqual([]);
  });

  it("takes an older link's places only if there are none yet", async () => {
    // Clear them from the address at once, in case the engine never starts.
    window.history.replaceState(null, "", `/${oldLink(mum, gym)}&a=soho`);
    await import("../src/main");
    expect(window.location.search).toBe("?a=soho");
    await answerAll();
    expect(names()).toEqual([mum.label, gym.label]);
    await startAgain(`${oldLink(remote)}&a=bank_monument`);
    expect(names()).toEqual([mum.label, gym.label]);
    expect(window.location.search).toBe("?a=bank_monument");
  });

  it("adds an older saved search's places while there is room", async () => {
    const save = (id: string, ...places: PinInput[]) => ({
      ...{ id, name: id, savedAt: 1 },
      query: `${oldLink(...places)}&a=bank_monument`,
    });
    window.localStorage.setItem(
      "lcm.savedSearches.v1",
      JSON.stringify([save("one", mum, gym), save("two", remote, gym)]),
    );
    await start(oldLink(gym));
    const [one, two] = all(".saved-searches-item__apply");
    one!.click();
    expect(names()).toEqual([gym.label, mum.label]);
    addPlace("Victoria");
    two!.click();
    expect(names()).toEqual([gym.label, mum.label, "Victoria"]);
  });

  it("doesn't bring back a removed place with an older saved search", async () => {
    const query = `${oldLink(mum, gym, remote)}&a=bank_monument`;
    window.localStorage.setItem(
      "lcm.savedSearches.v1",
      JSON.stringify([{ id: "one", name: "one", savedAt: 1, query }]),
    );
    await start(oldLink(gym));
    const apply = () => {
      el<HTMLButtonElement>(".header-action-btn--saved").click();
      el(".saved-searches-item__apply").click();
    };
    const remove = () => rows()[0]!.querySelector("button")!.click();
    addPlace("Victoria");
    apply();
    expect(names()).toEqual([gym.label, "Victoria", mum.label]);
    remove();
    remove();
    remove();
    // Only the place that didn't fit is still to come.
    apply();
    expect(names()).toEqual([remote.label]);
    remove();
    apply();
    expect(names()).toEqual([]);
  });

  const keepSearch = (...places: PinInput[]) => {
    const query = `${oldLink(...places)}&a=bank_monument`;
    window.localStorage.setItem(
      "lcm.savedSearches.v1",
      JSON.stringify([{ id: "one", name: "one", savedAt: 1, query }]),
    );
  };

  it("doesn't bring back a place held since before this visit", async () => {
    keepSearch(mum);
    await start(oldLink(mum));
    rows()[0]!.querySelector("button")!.click();
    el<HTMLButtonElement>(".header-action-btn--saved").click();
    el(".saved-searches-item__apply").click();
    expect(names()).toEqual([]);
  });

  it("leaves a place in its saved search if the browser is full", async () => {
    keepSearch(mum);
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key === QUICK_TRIPS_STORAGE_KEY) throw new DOMException("Full");
      setItem.call(this, key, value);
    });
    await start(oldLink(mum));
    expect(names()).toEqual([mum.label]);
    expect(stored()).toBeNull();
    expect(window.localStorage.getItem("lcm.savedSearches.v1")).toContain("qt=");
  });

  it("follows places changed in another tab", async () => {
    await start(oldLink(mum));
    const query = oldLink(mum, gym);
    window.localStorage.setItem(
      QUICK_TRIPS_STORAGE_KEY,
      JSON.stringify({ query }),
    );
    window.dispatchEvent(
      new StorageEvent("storage", { key: QUICK_TRIPS_STORAGE_KEY }),
    );
    expect(names()).toEqual([mum.label, gym.label]);
  });

  it.each(["{", "5", '{"query":5}', '{"query":"?qt=soho"}'])(
    "starts with no places when the browser holds %s",
    async (nonsense) => {
      window.localStorage.setItem(QUICK_TRIPS_STORAGE_KEY, nonsense);
      await start();
      expect(names()).toEqual([]);
      addPlace("Victoria");
      expect(stored()).toContain("Victoria");
    },
  );

  it("saves and restores the longest valid search in full", async () => {
    // Use four-byte characters, which take 12 characters each once encoded.
    const label = "\u{1f3cb}".repeat(80);
    const place = { lat: 51.51234, lng: -0.12345, label };
    const full = serializeUrlState({
      ...createInitialAppState(),
      mode: "scheduled",
      trip: "evening",
      morningArriveMins: 450,
      eveningDepartMins: 1170,
      maxCutoffMins: 75,
      accessMode: "drive",
      maxAccessMins: 15,
      parkingGbp: 17.25,
      walkSpeed: "slower",
      maxChanges: 1,
      includeBuses: false,
      includeHighSpeed: false,
      rentBedrooms: "3bed",
      maxRentGbp: 2350,
      maxCrimePer1k: 110,
      areaLimits: {
        maxTotal: 1750,
        maxPrimary: 15,
        maxSecondary: 15,
        maxPark: 15,
        maxNo2: 15,
      },
      schoolKey: "outstanding_secondary",
      railcard: "anytime",
      officeDays: 3,
      shortlistSort: "commute",
      shortlistWeights: { commute: 33, rent: 33, crime: 34 },
      whatMatters: ASPECT_KEYS,
      overlayMode: "fragility",
      showTransitLines: true,
      coupleMode: true,
      pinA: place,
      pinB: place,
      selectedHexId: hexA,
      comparedHexIds: [hexA, hexB, hexC],
    });
    // Cover every parameter, so that a new one has to be counted here too.
    const used = new Set(new URLSearchParams(full).keys());
    // Only presets have aw and bw, and their links are far shorter. Only older
    // searches have qt.
    expect(URL_STATE_PARAMS.filter((name) => !used.has(name))).toEqual([
      "aw",
      "bw",
      "qt",
    ]);
    const trips = [51.5, 51.51, 51.52].map((lat) => ({
      ...{ lat, lng: -0.12345, label: "\u{1f3cb}".repeat(30) },
    }));

    window.localStorage.setItem(
      "lcm.savedSearches.v1",
      JSON.stringify([
        {
          ...{ id: "1", name: "Longest", savedAt: 1 },
          query: `${full}&${oldLink(...trips).slice(1)}`,
        },
      ]),
    );
    await start();
    el(".saved-searches-item__apply").click();
    expect(names()).toEqual(trips.map(({ label }) => label));
    expect(window.location.search).toBe(full);
  });

  it("refreshes every compared area and says when there is no route", async () => {
    const search = oldLink(remote);
    await start(`${search}&hex=${hexA}&cmp=${hexA},${hexB}`);
    expect(el(".inspector-quick-trips__place").textContent).toBe(
      "Remote farmNo route",
    );
    expect(tableRows()).toEqual([
      ["Remote farm (Bad day)", "No route", "No route"],
    ]);

    addPlace("Victoria");
    // Keep the main commute times on screen while the areas refresh.
    expect(el(".comparison-row--p90").textContent).toMatch(/\d/);
    expect(await answerAll()).toEqual(["QUICK_TRIPS"]);
    expect(tableRows()[1]).toEqual([
      "Victoria (Bad day)",
      expect.stringMatching(/^\d+m$/),
      expect.stringMatching(/^\d+m$/),
    ]);
    // Reopening a compared area reuses the refreshed details.
    expect(await openArea(hexB)).toEqual([]);
    expect(all(".inspector-quick-trips__place")).toHaveLength(2);
  });

  it("never reruns workplace routing for a quick trip edit", async () => {
    const explain = vi.spyOn(engine, "explainHex");
    const isochrone = vi.spyOn(engine, "computeIsochrone");
    await start(`?hex=${hexA}&cmp=${hexA},${hexB}`);
    expect(explain).toHaveBeenCalledTimes(2);
    expect(isochrone).toHaveBeenCalledTimes(1);

    addPlace("Victoria");
    await answerAll();
    addPlace("Bank");
    await answerAll();
    expect(tableRows().map(([label]) => label)).toEqual([
      "Victoria (Bad day)",
      "Bank (Bad day)",
    ]);
    expect(explain).toHaveBeenCalledTimes(2);
    expect(isochrone).toHaveBeenCalledTimes(1);
    // Renaming and removing need no worker at all.
    const compare = el(".inspector-card__compare");
    const info = el('[data-section="quick-trips"] .figure-info');
    expect(info.getAttribute("aria-description")).toContain(describeTrips("p90", true).note);
    rename(1, "Office");
    expect(el('[data-section="quick-trips"] .figure-info')).toBe(info);
    expect(all('[data-section="quick-trips"] .figure-info')).toHaveLength(1);
    expect(
      el('tr[data-metric="quick-trips"] .figure-info').getAttribute("aria-description"),
    ).toContain(describeTrips("p90", true).note);
    // Keep the button in place, as pressing it can be what commits the name.
    expect(el(".inspector-card__compare")).toBe(compare);
    rows()[0]!.querySelector("button")!.click();
    const time = expect.stringMatching(/^\d+m$/);
    expect(await answerAll()).toEqual([]);
    expect(tableRows()).toEqual([["Office (Bad day)", time, time]]);
  });

  it("keeps the buttons that a click can press to commit a rename", async () => {
    const search = oldLink(mum);
    await start(`${search}&cmp=${hexA},${hexB}`);
    const buttons = () =>
      all(".comparison-table button, .comparison-table a, .shortlist-row");
    const before = buttons();
    // Two for each column, and one for each group.
    expect(all(".comparison-table button:not(.figure-info)")).toHaveLength(8);
    expect(all(".shortlist-row").length).toBeGreaterThan(0);
    const metrics = () =>
      all(".comparison-table tr").map((row) => row.dataset.metric);
    const order = metrics();

    rename(0, "Home");
    const after = buttons();
    expect(after).toHaveLength(before.length);
    after.forEach((button, i) => expect(button).toBe(before[i]));
    expect(tableRows().map(([label]) => label)).toEqual(["Home (Bad day)"]);
    expect(metrics()).toEqual(order);

    // Adding a place and receiving its time leaves them alone too.
    addPlace("Victoria");
    expect(await answerAll()).toEqual(["QUICK_TRIPS"]);
    expect(tableRows()[1]![1]).toMatch(/^\d+m$/);
    buttons().forEach((button, i) => expect(button).toBe(before[i]));
  });

  it("keeps the commute details when timing a place fails", async () => {
    await start(`?hex=${hexA}&cmp=${hexA},${hexB}`);
    const commutes = el(".comparison-row--p90").textContent;
    const fixedTimes = () =>
      ["quick-trips", "saturday-home"].map(
        (metric) => el(`tr[data-metric="${metric}"]`).textContent,
      );
    const times = fixedTimes();
    addPlace("Victoria");
    const [failed] = requests.splice(0);
    // An error the app does not catch also fails the whole Vitest run.
    await reply({
      type: "ERROR",
      requestId: (failed as { requestId: number }).requestId,
      message: "Routing failed",
    });
    expect(el(".comparison-row--p90").textContent).toBe(commutes);
    expect(fixedTimes()).toEqual(times);
    expect(el("#inspector-card").textContent).not.toContain("Could not time");
    expect(tableRows()[0]!.slice(1)).toEqual(["Not timed", "Not timed"]);
    // The next edit tries again.
    addPlace("Bank");
    expect(await answerAll()).toEqual(["QUICK_TRIPS"]);
    expect(tableRows()).toHaveLength(2);
  });

  it("times a place added while a compared area was loading", async () => {
    await start(`?cmp=${hexA}`);
    el(".comparison-toggle").click();
    el('.access-ways [value="cycle"]').click();
    await answerAll("EXPLAIN_HEX");
    addPlace("Victoria");
    expect(await answerAll()).toEqual(["EXPLAIN_HEX", "QUICK_TRIPS"]);
    expect(tableRows()).toEqual([
      ["Victoria (Bad day)", expect.stringMatching(/^\d+m$/)],
    ]);
  });

  it("refuses to add a place too far from London", async () => {
    await start();
    const result = { postcode: "M1 1AE", latitude: 53.48, longitude: -2.24 };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: 200, result })),
    );
    addButton().click();
    const input = el<HTMLInputElement>('[aria-label="Search location"]');
    input.value = "M1 1AE";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => el(".search-result__main").click());
    expect(names()).toEqual([]);
    expect(el(".search-feedback").textContent).toBe(
      "M1 1AE is too far from London to add.",
    );
  });

  it.each(["rename", "remove"])(
    "drops the old place after a %s when the area is pinned mid-edit",
    async (edit) => {
      await start(oldLink({ ...mum, label: "Old" }));
      await openArea(hexA);
      if (edit === "rename") rename(0, "New");
      else rows()[0]!.querySelector("button")!.click();
      el(".inspector-card__compare").click();
      // Opening another area here used to discard the pending refresh.
      await openArea(hexB);
      await openArea(hexA);
      const shown = all(".inspector-quick-trips__place, .comparison-table");
      expect(shown.map((node) => node.textContent).join()).not.toContain("Old");
      expect(names()).toEqual(edit === "rename" ? ["New"] : []);
    },
  );

  it("fills in every held area when edits overlap and replies arrive late", async () => {
    await start(`?cmp=${hexB}`);
    clickedHex = hexA;
    mapListeners.get("click")!({
      point: { x: 1, y: 1 },
      lngLat: { lat: 51.5, lng: -0.1 },
    });
    // Leave the area opening while two places are added.
    const opening = requests.splice(0);
    addPlace("Victoria");
    const [older] = requests.splice(0);
    addPlace("Bank");
    await answerAll();
    requests.push(older!, ...opening);
    await answerAll();
    el(".inspector-card__compare").click();
    expect(await answerAll()).toEqual([]);
    expect(all(".inspector-quick-trips__place")).toHaveLength(2);
    const time = expect.stringMatching(/^\d+m$/);
    expect(tableRows()).toEqual([
      ["Victoria (Bad day)", time, time],
      ["Bank (Bad day)", time, time],
    ]);
  });

  it("ignores a quick trip reply from before a commute change", async () => {
    await start(`?hex=${hexA}`);
    addPlace("Victoria");
    const [stale] = requests.splice(0);
    el('.access-ways [value="cycle"]').click();
    await answerAll();
    const row = () => el(".inspector-quick-trips__place").textContent;
    const shown = row();
    const late = { scheduledMins: 999, p50Mins: 999, p90Mins: 999 };
    await reply({
      type: "QUICK_TRIPS_RESULT",
      requestId: (stale as { requestId: number }).requestId,
      quickTrips: {
        [hexA]: {
          presets: [],
          places: [{ lat: 51.4965, lng: -0.1448, label: "Late", times: late }],
        },
      },
    });
    rename(0, "Station");
    expect(row()).toBe(shown?.replace("Victoria", "Station"));
  });

  describe("while quick trips are being timed", () => {
    const section = () => el('[data-section="quick-trips"]');
    const line = () => section().querySelector(".fold__line")!.textContent;
    const metrics = () =>
      all(".comparison-table tr").map((row) => row.dataset.metric);
    const cells = (metric: string) =>
      [...el(`tr[data-metric="${metric}"]`).querySelectorAll("td")].map(
        (cell) => cell.textContent,
      );
    const minutes = expect.stringMatching(/^\d+m$/);
    const timing = "Timing trips\u2026";

    /** Press an area on the map, leaving the worker's requests unanswered. */
    const press = (h3Index: string) => {
      clickedHex = h3Index;
      mapListeners.get("click")!({
        point: { x: 1, y: 1 },
        lngLat: { lat: 51.5, lng: -0.1 },
      });
    };
    const failNext = () => {
      const request = requests.shift() as Exclude<
        WorkerRequest,
        { type: "SET_WALK_SPEED" | "DROP_BACKUPS" }
      >;
      const { requestId } =
        request.type === "COMPUTE_ISOCHRONE" ? request.payload : request;
      return reply({ type: "ERROR", requestId, message: "Routing failed" });
    };

    beforeEach(() => {
      window.localStorage.removeItem("lcm.openSections.v1");
      tripsAreSlow = true;
    });

    it("shows the details first, then fills in the trips in place", async () => {
      await start(oldLink(mum));
      press(hexA);
      expect(await answerAll("QUICK_TRIPS")).toEqual(["EXPLAIN_HEX"]);
      const card = el("#inspector-card");
      expect(card.hidden).toBe(false);
      expect(card.querySelector(".horizon-grid")!.textContent).toMatch(/\d/);
      expect(line()).toBe(timing);
      expect(el(".inspector-quick-trips").textContent).toBe(timing);

      const before = section();
      const summary = before.querySelector<HTMLElement>("summary")!;
      summary.click();
      summary.focus();
      expect(section().closest("details")!.open).toBe(true);
      expect(await answerAll()).toEqual(["QUICK_TRIPS"]);
      expect(section()).toBe(before);
      expect(section().closest("details")!.open).toBe(true);
      expect(document.activeElement).toBe(summary);
      expect(line()).toMatch(/^Soho\u00a0\d+m/);
      expect(el(".inspector-quick-trips__place").textContent).toMatch(
        /^Mum's, SW11\d+m$/,
      );
      expect(card.textContent).not.toContain(timing);
      // Only sharing is read aloud, so that the trips don't interrupt.
      expect(
        document.querySelector("#inspector-card [aria-live]")!.textContent,
      ).toBe("");
    });

    it("explains every compared area before timing any trips", async () => {
      const search = oldLink(mum);
      await start(`${search}&cmp=${hexA},${hexB}`);
      el('.access-ways [value="cycle"]').click();
      expect(await answerAll("QUICK_TRIPS")).toEqual([
        "COMPUTE_ISOCHRONE",
        "EXPLAIN_HEX",
        "EXPLAIN_HEX",
      ]);
      expect(requests).toMatchObject([{ h3Indexes: [hexA, hexB] }]);
      expect(cells("quick-trips")).toEqual([timing, timing]);
      expect(cells("quick-trip-place")).toEqual(["\u2026", "\u2026"]);
      expect(cells("saturday-home")).toEqual(["\u2026", "\u2026"]);

      const order = metrics();
      const labels = all(".comparison-table th").map((th) => th.textContent);
      const info = el('tr[data-metric="quick-trips"] .figure-info');
      info.focus();
      expect(await answerAll()).toEqual(["QUICK_TRIPS"]);
      const fourTimes = expect.stringMatching(/^\d+m( \/ (\d+m|\u2014)){3}$/);
      expect(cells("quick-trips")).toEqual([fourTimes, fourTimes]);
      expect(cells("quick-trip-place")).toEqual([minutes, minutes]);
      expect(cells("saturday-home")).toEqual([minutes, minutes]);
      // Nothing moves, and an explanation that was being read stays put.
      expect(metrics()).toEqual(order);
      expect(all(".comparison-table th").map((th) => th.textContent)).toEqual(
        labels,
      );
      expect(document.activeElement).toBe(info);
    });

    it("never shows another area's trips after fast clicks", async () => {
      await start();
      press(hexA);
      await answerAll("QUICK_TRIPS");
      const waiting = requests.splice(0);
      const first = el("#inspector-card").textContent;
      press(hexB);
      // The worker finishes timing the first area before it sees the second.
      requests.unshift(...waiting);
      await answerAll("EXPLAIN_HEX");
      // Until then, the first area keeps its own name and figures.
      expect(el("#inspector-card").textContent).toBe(first);
      await answerAll("QUICK_TRIPS");
      expect(line()).toBe(timing);
      await answerAll();
      const trips = engine.quickCheckTrips(hexB, "walk", 30, []);
      expect(line()).toContain(`Soho\u00a0${trips.presets[0]!.times.p90Mins}m`);
    });

    it("keeps the trips a finger rests on until it lifts", async () => {
      await start();
      press(hexB);
      await answerAll("QUICK_TRIPS");
      const row = el(".inspector-quick-trips").firstElementChild!;
      const touch = (type: string) =>
        (row.isConnected ? row : window).dispatchEvent(
          new PointerEvent(type, { bubbles: true }),
        );
      touch("pointerdown");
      await answerAll();
      expect(row.isConnected).toBe(true);
      expect(line()).toBe(timing);
      touch("pointerup");
      const trips = engine.quickCheckTrips(hexB, "walk", 30, []);
      expect(line()).toContain(`Soho\u00a0${trips.presets[0]!.times.p90Mins}m`);
    });

    it("keeps another area's trips out of the one a finger holds", async () => {
      await start();
      await openArea(hexA);
      const shown = el("#inspector-card").textContent;
      const touch = (type: string) =>
        el(".inspector-card__title").dispatchEvent(
          new PointerEvent(type, { bubbles: true }),
        );
      touch("pointerdown");
      press(hexB);
      await answerAll();
      expect(el("#inspector-card").textContent).toBe(shown);
      touch("pointerup");
      const trips = engine.quickCheckTrips(hexB, "walk", 30, []);
      expect(line()).toContain(`Soho\u00a0${trips.presets[0]!.times.p90Mins}m`);
    });

    it.each([
      ["station access", '.access-ways [value="cycle"]', true],
      ["view", ".horizon-pill:not(.is-active)", false],
    ])("drops trips timed before a change of %s", async (_name, change, isBusy) => {
      await start();
      press(hexB);
      await answerAll("QUICK_TRIPS");
      const stale = requests.splice(0);
      el(change).click();
      // The worker finishes the old trips before it sees the change.
      requests.unshift(...stale);
      await answerAll("COMPUTE_ISOCHRONE");
      expect(el("#inspector-card").hidden).toBe(false);
      expect(el("#inspector-card").ariaBusy).toBe(String(isBusy));
      await answerAll("QUICK_TRIPS");
      expect(line()).toBe(timing);
      await answerAll();
      expect(line()).toMatch(/^Soho/);
    });

    it("times an area once buses have loaded, not with the rail-only times", async () => {
      await start(`?hex=${hexA}`);
      press(hexB);
      await answerAll("QUICK_TRIPS");
      const railOnly = requests.splice(0);
      await reply({ type: "BUSES_READY", available: true });
      const withBuses = requests.splice(0);
      requests.push(...railOnly);
      await answerAll();
      expect(line()).toBe(timing);
      requests.push(...withBuses);
      expect(await answerAll()).toEqual([
        "COMPUTE_ISOCHRONE",
        "EXPLAIN_HEX",
        "QUICK_TRIPS",
      ]);
      expect(line()).toMatch(/^Soho/);
    });

    it("leaves buses out of the question until they have loaded", async () => {
      await start(`?hex=${hexA}`);
      press(hexB);
      await answerAll("QUICK_TRIPS");
      // Otherwise, switching buses off now would still show times by bus.
      expect(requests).toMatchObject([{ includeBuses: false }]);
      await reply({ type: "BUSES_READY", available: true });
      await answerAll("COMPUTE_ISOCHRONE");
      requests.push(requests.shift()!);
      await answerAll("QUICK_TRIPS");
      expect(requests).toMatchObject([{ includeBuses: true }]);
    });

    it("stops pinned areas waiting when buses load but the refresh fails", async () => {
      await start(`?cmp=${hexA}`);
      el(".comparison-toggle").click();
      el('.access-ways [value="cycle"]').click();
      await answerAll("QUICK_TRIPS");
      const stale = requests.splice(0);
      await reply({ type: "BUSES_READY", available: true });
      requests.splice(0, 0, ...stale);
      await answerAll("COMPUTE_ISOCHRONE");
      expect(cells("quick-trips")).toEqual([timing]);
      await failNext();
      expect(cells("quick-trips")).toEqual(["Could not time trips"]);

      el('.access-ways [value="walk"]').click();
      await answerAll();
      expect(cells("saturday-home")).toEqual([minutes]);
    });

    it("keeps the row, and focus in it, when no fixed place has a route", async () => {
      const time = engine.quickCheckTrips.bind(engine);
      vi.spyOn(engine, "quickCheckTrips").mockImplementation((...args) => {
        const { presets, ...trips } = time(...args);
        const times = { scheduledMins: null, p50Mins: null, p90Mins: null };
        return { ...trips, presets: presets.map((p) => ({ ...p, times })) };
      });
      await start(`?cmp=${hexA}`);
      el(".comparison-toggle").click();
      el('.access-ways [value="cycle"]').click();
      await answerAll("QUICK_TRIPS");
      const info = el('tr[data-metric="quick-trips"] .figure-info');
      info.focus();
      await answerAll();
      expect(cells("quick-trips")).toEqual(["No route"]);
      expect(document.activeElement).toBe(info);

      // It is still known after timing only an added place fails.
      addPlace("Victoria");
      await failNext();
      expect(cells("quick-trips")).toEqual(["No route"]);
      expect(cells("quick-trip-place")).toEqual(["Not timed"]);
    });

    it("keeps waiting, then finishes, when places change meanwhile", async () => {
      await start();
      press(hexA);
      await answerAll("QUICK_TRIPS");
      addPlace("Victoria");
      expect(requests).toHaveLength(2);
      rename(0, "Office");
      await vi.waitFor(() => expect(requests).toHaveLength(3));
      await new Promise((resolve) => setTimeout(resolve));
      // A newer request replaced the first, which is not a failure.
      expect(line()).toBe(timing);
      await answerAll();
      expect(el(".inspector-quick-trips__place").textContent).toMatch(
        /^Office\d+m$/,
      );
    });

    it("fills in an area pinned while it waited, after the pins are cleared", async () => {
      await start(`?cmp=${hexB}`);
      press(hexA);
      await answerAll("QUICK_TRIPS");
      el(".inspector-card__compare").click();
      expect(cells("quick-trips")).toContain(timing);
      el(".comparison-tray__clear").click();
      await answerAll();
      expect(line()).toMatch(/^Soho/);
    });

    it("says when timing failed, and tries again with the next area", async () => {
      await start(`${oldLink(mum)}&cmp=${hexA}`);
      el(".comparison-toggle").click();
      el('.access-ways [value="cycle"]').click();
      await answerAll("EXPLAIN_HEX");
      press(hexA);
      await answerAll("QUICK_TRIPS");
      const commute = el(".horizon-grid").textContent;
      await failNext();
      expect(line()).toBe("Could not time trips");
      expect(cells("quick-trips")).toEqual(["Could not time trips"]);
      expect(cells("quick-trip-place")).toEqual(["Not timed"]);
      expect(cells("saturday-home")).toEqual(["Not timed"]);
      expect(el(".horizon-grid").textContent).toBe(commute);
      expect(requests).toEqual([]);

      expect(await openArea(hexB)).toEqual(["EXPLAIN_HEX", "QUICK_TRIPS"]);
      expect(cells("saturday-home")).toEqual([minutes]);
      expect(line()).toMatch(/^Soho/);
    });
  });

  describe("while the worker is busy", () => {
    const card = () => el("#inspector-card");
    const title = () => el(".inspector-card__title").textContent;
    const minutes = () =>
      all(".horizon-stat__value").map((stat) => stat.textContent);
    const rent = () => el(".housing-metric__value").textContent;
    const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    const press = (h3Index: string) => {
      clickedHex = h3Index;
      mapListeners.get("click")!({
        point: { x: 1, y: 1 },
        lngLat: { lat: 51.5, lng: -0.1 },
      });
    };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => vi.useRealTimers());

    it("opens an area with the map's figures, then adds the rest", async () => {
      await start();
      press(hexA);
      await wait(60);
      expect(card().hidden).toBe(false);
      expect(card().getAttribute("aria-busy")).toBe("true");
      expect(title()).toBe("Loading\u2026");
      // Say nothing about what is not known, rather than that it is missing.
      expect(card().textContent).not.toMatch(/No |not available|Unavailable/);
      const early = [minutes(), rent()];
      const lineOf = (key: string) =>
        el(`[data-section="${key}"] .fold__line`).textContent!;
      const known = lineOf("cost").replace(" \u00b7 Loading\u2026", "");
      expect(known).toMatch(/^Rent \u00a3[\d,]+$/);
      const reliability = lineOf("reliability").replace(" \u00b7 Loading\u2026", "");
      expect(reliability).toMatch(/^\+\d+ min bad day$/);
      const sections = () => all("[data-section]").map((s) => s.dataset.section);
      const order = sections();
      el(".inspector-card__close").focus();

      await answerAll();
      expect(card().getAttribute("aria-busy")).toBe("false");
      expect(card().textContent).not.toContain("Loading");
      expect([minutes(), rent()]).toEqual(early);
      expect(lineOf("cost").startsWith(known)).toBe(true);
      expect(lineOf("reliability").endsWith(reliability)).toBe(true);
      expect(sections()).toEqual(order);
      expect(document.activeElement).toBe(el(".inspector-card__close"));
    });

    it("draws an area once when its details arrive quickly", async () => {
      await start();
      press(hexA);
      await wait(40);
      expect(card().hidden).toBe(true);
      await answerAll();
      const drawn = el(".inspector-card__title");
      expect(card().getAttribute("aria-busy")).toBe("false");
      await wait(500);
      expect(el(".inspector-card__title")).toBe(drawn);
    });

    it("never mixes areas after quick clicks", async () => {
      await start();
      await openArea(hexA);
      const [a, aTitle] = [minutes(), title()];
      press(hexB);
      const [late] = requests.splice(0);
      expect([minutes(), title()]).toEqual([a, aTitle]);
      await wait(60);
      const b = minutes();
      expect(b).not.toEqual(a);
      expect(title()).toBe("Loading\u2026");
      press(hexC);
      const last = requests.splice(0);
      // The area before last answers after the last one was pressed.
      requests.push(late!);
      await answerAll();
      expect(minutes()).toEqual(b);
      requests.push(...last);
      await answerAll();
      expect(minutes()).not.toEqual(b);
      const shown = card().textContent;
      await wait(500);
      expect(card().textContent).toBe(shown);
    });

    it("keeps its scroll place between areas, but opens at the top", async () => {
      await start();
      await openArea(hexA);
      const body = el(".inspector-card__body");
      card().scrollTop = body.scrollTop = 40;
      press(hexB);
      await wait(60);
      await answerAll();
      expect([card().scrollTop, body.scrollTop]).toEqual([40, 40]);
      el(".inspector-card__close").click();
      await openArea(hexA);
      const reopened = el(".inspector-card__body");
      expect([card().scrollTop, reopened.scrollTop]).toEqual([0, 0]);
    });

    describe.each([
      ["handle", ".inspector-card__handle"],
      ["title", ".inspector-card__title"],
      ["body", '[data-section="reliability"] .fold__line'],
    ])("while a finger drags the %s", (_name, selector) => {
      let touched: HTMLElement;
      const drag = (type: string, clientY: number) =>
        (touched.isConnected ? touched : window).dispatchEvent(
          new PointerEvent(type, { bubbles: true, pointerId: 1, clientY }),
        );
      const isDragging = () => card().classList.contains("is-dragging");

      beforeEach(async () => {
        await start();
        press(hexA);
        await wait(60);
        touched = el(selector);
        drag("pointerdown", 100);
        drag("pointermove", 110);
        expect(isDragging()).toBe(true);
      });

      it.each(["pointerup", "pointercancel"])(
        "adds the details after its %s",
        async (end) => {
          await answerAll();
          expect(touched.isConnected).toBe(true);
          drag("pointermove", 115);
          expect(isDragging()).toBe(true);
          expect(title()).toBe("Loading\u2026");
          drag(end, 115);
          expect(isDragging()).toBe(false);
          expect(title()).not.toContain("Loading");
          expect(card().textContent).not.toMatch(/Loading|Timing/);
        },
      );

      it("shows only the last area opened meanwhile", async () => {
        const [a, shown] = [minutes(), card().textContent];
        await answerAll();
        press(hexB);
        await wait(60);
        await answerAll();
        expect(card().textContent).toBe(shown);
        drag("pointerup", 110);
        expect(minutes()).not.toEqual(a);
        const b = card().textContent;
        await openArea(hexC);
        await openArea(hexB);
        expect(card().textContent).toBe(b);
      });

      it("stays closed when the drag closes it", async () => {
        await answerAll();
        drag("pointermove", 200);
        drag("pointerup", 200);
        expect(card().hidden).toBe(true);
        await wait(500);
        expect(card().hidden).toBe(true);
        await openArea(hexB);
        expect(card().getAttribute("aria-busy")).toBe("false");
      });
    });

    it("stays closed when closed before the details arrive", async () => {
      await start();
      press(hexA);
      await wait(60);
      el(".inspector-card__close").click();
      await answerAll();
      await wait(500);
      expect(card().hidden).toBe(true);
      press(hexA);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      await wait(500);
      expect(card().hidden).toBe(true);
    });

    it("follows a change of bedrooms and pins while loading", async () => {
      await start();
      press(hexA);
      await wait(60);
      const before = rent();
      all(".control-panel button")
        .find((button) => button.textContent === "3-bed")!
        .click();
      expect(rent()).not.toBe(before);
      expect(title()).toBe("Loading\u2026");
      const early = rent();
      el(".inspector-card__compare").click();
      expect(el(".inspector-card__compare").textContent).toBe("\u2713 Compare");
      await answerAll();
      expect(rent()).toBe(early);
      expect(el(".inspector-card__compare").textContent).toBe("\u2713 Compare");
    });

    it("hides an unfinished area when buses change the map", async () => {
      await start(`?hex=${hexA}`);
      const first = title();
      press(hexB);
      await reply({ type: "BUSES_READY", available: true });
      // The first area must not stay up while the second is selected.
      expect(card().hidden).toBe(true);
      await wait(500);
      expect(card().hidden).toBe(true);
      await answerAll();
      expect(title()).not.toBe(first);
      expect(card().getAttribute("aria-busy")).toBe("false");

      // Keep the selected area, so that keys pressed in it are not lost.
      press(hexC);
      await wait(60);
      const [late] = requests.splice(0);
      const button = el(".flats-here .home-link");
      await reply({ type: "BUSES_READY", available: true });
      requests.unshift(late!);
      await answerAll("EXPLAIN_HEX");
      expect(card().hidden).toBe(false);
      await answerAll();
      expect(card().hidden).toBe(false);
      expect(title()).not.toBe("Loading\u2026");
      expect(el(".flats-here .home-link")).toBe(button);
    });
  });

  it("shows hostile names as text only", async () => {
    const name = "<img src=x onerror=alert(1)>";
    await start(
      `?qt=51.5,-0.1,${encodeURIComponent(name)}&hex=${hexA}&cmp=${hexA},${hexB}`,
    );
    expect(names()).toEqual([name]);
    expect(el(".inspector-quick-trips__place").textContent).toContain(name);
    expect(tableRows()[0]![0]).toBe(`${name} (Bad day)`);
    expect(document.querySelector("img")).toBeNull();
  });

  it("uses the 16px touch-screen rule for the name fields", async () => {
    await start(oldLink(mum));
    const input = rows()[0]!.querySelector("input")!;
    // The touch rule is for boxes directly inside this one.
    expect(input.parentElement!.className).toBe("typed-box");
  });
});
