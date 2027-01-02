// @vitest-environment jsdom
import { cellToLatLng } from "h3-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CURRENT_HOME_STORAGE_KEY } from "../src/state/currentHome";
import { COUNCIL_TAX_BANDS, getCouncilTaxGbp } from "../src/state/councilTax";
import {
  FLATS_STORAGE_KEY,
  FLAT_BANDS_STORAGE_KEY,
  FlatStore,
  MAX_COMPARED_FLATS,
  MAX_FLATS,
  OLD_RENTS_STORAGE_KEY,
  createFlat,
  parseLink,
  parseRent,
  parseSize,
  type Flat,
} from "../src/state/flats";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import type { WorkerRequest, WorkerResponse } from "../src/worker/types";
import { moveSlider } from "./moveSlider";

const mapListeners = new Map<string, (event: unknown) => void>();
const mapData: string[] = [];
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
      getSource = () => ({
        setData: (data: unknown) => mapData.push(JSON.stringify(data)),
      });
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
const hexC = engine.getStationHex("canary_wharf")!;

afterEach(() => localStorage.clear());

/** Build a flat in the middle of an area. */
function flatIn(h3Index: string, changes: Partial<Flat> = {}): Flat {
  const [lat, lng] = cellToLatLng(h3Index);
  return {
    ...createFlat({ lat, lng, label: "Flat" }, 1),
    rentGbp: 1650,
    ...changes,
  };
}

const store = (flats: readonly unknown[]) =>
  localStorage.setItem(FLATS_STORAGE_KEY, JSON.stringify({ flats }));
const stored = (): Flat[] =>
  JSON.parse(localStorage.getItem(FLATS_STORAGE_KEY) ?? '{"flats":[]}').flats;

/** Write flats as a page opened before council tax bands would. */
const storeWithoutBands = (flats: readonly Flat[]) =>
  store(flats.map(({ councilTaxBand: _, ...flat }) => flat));

function blockStorage(...methods: ("getItem" | "setItem" | "removeItem")[]) {
  for (const method of methods) {
    vi.spyOn(Storage.prototype, method).mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
  }
}

describe("flat storage", () => {
  afterEach(() => vi.restoreAllMocks());

  it("removes a flat even when the browser has no space left", () => {
    storeWithoutBands(["a", "b", "c"].map((id) => flatIn(hexA, { id })));
    const used = () =>
      Object.values({ ...localStorage }).reduce((n, v) => n + v.length, 0);
    const limit = used();
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(
      function (this: Storage, key, value) {
        const size = used() - (this.getItem(key)?.length ?? 0) + value.length;
        if (size > limit) throw new DOMException("Full", "QuotaExceededError");
        setItem.call(this, key, value);
      },
    );
    const flats = new FlatStore();
    flats.remove("a");
    expect(flats.saved).toBe(true);
    expect(stored().map(({ id }) => id)).toEqual(["b", "c"]);
  });

  it("reads rents strictly", () => {
    for (const [text, gbp] of [
      ["", null],
      ["\u00a31,650", 1650],
      ["1650.50", 1650.5],
      ["100", 100],
      ["20,000", 20000],
      ["99.99", undefined],
      ["0", undefined],
      ["1.65", undefined],
      ["20001", undefined],
      ["1650 pcm", undefined],
      ["-1650", undefined],
    ] as const) {
      expect(parseRent(text), text).toBe(gbp);
    }
  });

  it("refuses sizes that must be in the other unit", () => {
    expect(parseSize("", "sqm")).toBeNull();
    expect(parseSize("45.5", "sqm")).toBe(45.5);
    expect(parseSize("490", "sqft")).toBe(490);
    expect(parseSize("490", "sqm")).toBeUndefined();
    expect(parseSize("45", "sqft")).toBeUndefined();
    expect(parseSize("big", "sqm")).toBeUndefined();
  });

  it("accepts web links only", () => {
    for (const [text, link] of [
      ["", null],
      [" https://a.co.uk/x?y=1#z ", "https://a.co.uk/x?y=1#z"],
      ["http://a.co.uk", "http://a.co.uk/"],
      ["www.a.co.uk/p/1", "https://www.a.co.uk/p/1"],
      ["javascript:alert(1)", undefined],
      ["JaVaScRiPt:alert(1)//a.co.uk", undefined],
      ["data:text/html,hi", undefined],
      ["file:///etc/passwd", undefined],
      ["a nice flat", undefined],
      [`https://a.co.uk/${"x".repeat(2000)}`, undefined],
    ] as const) {
      expect(parseLink(text), text).toBe(link);
    }
  });

  it("ignores malformed flats and drops malformed extras", () => {
    const good = flatIn(hexA, { notes: "Line 1\nLine 2", size: 45 });
    store([
      good,
      null,
      7,
      { ...good, id: "" },
      { ...good, id: "x", rentGbp: "1650" },
      { ...good, id: "y", lat: null },
      { ...good, id: "z", name: " \u202e " },
      {
        ...good,
        id: "extras",
        link: "javascript:alert(1)",
        bedrooms: 9,
        size: 4500,
        sizeUnit: "acres",
        councilTaxBand: "d",
        notes: "a\u0000b\u202ec",
        savedAt: "now",
      },
    ]);
    expect(new FlatStore().flats).toEqual([
      good,
      {
        ...good,
        id: "extras",
        link: null,
        bedrooms: null,
        size: null,
        notes: "a b c",
        savedAt: 0,
      },
    ]);
    for (const bad of ["{", "null", "7", "[1]", '{"flats":7}']) {
      localStorage.setItem(FLATS_STORAGE_KEY, bad);
      expect(new FlatStore().flats, bad).toEqual([]);
    }
  });

  it("moves every old rent over once, and keeps them if it can't", () => {
    const old = JSON.stringify({ [hexA]: 1650, [hexB]: 1700.5, bad: 1, [hexC]: 5 });
    localStorage.setItem(OLD_RENTS_STORAGE_KEY, old);
    blockStorage("setItem");
    expect(new FlatStore().flats).toHaveLength(2);
    expect(localStorage.getItem(OLD_RENTS_STORAGE_KEY)).toBe(old);
    vi.restoreAllMocks();

    const { flats } = new FlatStore();
    expect(
      flats.map(({ name, rentGbp, bedrooms, compared }) => [
        name,
        rentGbp,
        bedrooms,
        compared,
      ]),
    ).toEqual([
      ["Listing 1", 1650, null, true],
      ["Listing 2", 1700.5, null, true],
    ]);
    expect(localStorage.getItem(OLD_RENTS_STORAGE_KEY)).toBeNull();

    // A tab still running the old page can write them again.
    const edited = new FlatStore();
    edited.put({ ...flats[0]!, name: "Mine", rentGbp: 1600 });
    localStorage.setItem(OLD_RENTS_STORAGE_KEY, old);
    expect(new FlatStore().flats.map(({ name }) => name)).toEqual([
      "Mine",
      "Listing 2",
    ]);
  });

  it("doesn't bring back a moved rent that was removed", () => {
    const old = JSON.stringify({ [hexA]: 1650, [hexB]: 1700 });
    localStorage.setItem(OLD_RENTS_STORAGE_KEY, old);
    blockStorage("setItem");
    const flats = new FlatStore();
    vi.restoreAllMocks();
    flats.remove(flats.flats[0]!.id);
    expect(localStorage.getItem(OLD_RENTS_STORAGE_KEY)).toBeNull();
    expect(new FlatStore().flats.map(({ name }) => name)).toEqual(["Listing 2"]);
  });

  it("keeps the newest flats in a full comparison", () => {
    const flats = new FlatStore();
    for (let i = 0; i <= MAX_COMPARED_FLATS; i += 1) {
      flats.put(flatIn(hexA, { id: `${i}` }));
    }
    expect(flats.compared.map(({ id }) => id)).toEqual(["1", "2", "3", "4", "5"]);
    // Choosing the oldest again makes room for it.
    flats.compare(["0"], true);
    expect(flats.compared.map(({ id }) => id)).toEqual(["0", "2", "3", "4", "5"]);
    expect(stored()).toHaveLength(6);
  });

  it("adds to what another tab saved", () => {
    const [one, two] = [new FlatStore(), new FlatStore()];
    one.put(flatIn(hexA, { id: "a" }));
    two.put(flatIn(hexB, { id: "b" }));
    expect(stored().map(({ id }) => id)).toEqual(["a", "b"]);
    one.remove("a");
    expect(stored().map(({ id }) => id)).toEqual(["b"]);
  });

  it("changes only the fields that were edited", () => {
    const opened = flatIn(hexA, { id: "a", size: 50, notes: "Old" });
    const one = new FlatStore();
    one.put(opened);
    const two = new FlatStore();
    one.put({ ...opened, rentGbp: 1700, notes: "One", size: 60 }, opened);
    one.compare(["a"], false);
    two.put(
      { ...opened, name: "Two", notes: "Two", size: 500, sizeUnit: "sqft" },
      opened,
    );
    const both = {
      name: "Two",
      rentGbp: 1700,
      notes: "Two",
      size: 500,
      sizeUnit: "sqft",
      compared: false,
    };
    expect(stored()).toMatchObject([both]);
    // A size typed in one unit never joins a unit chosen in the other tab.
    one.put({ ...opened, size: 70 }, opened);
    expect(stored()).toMatchObject([{ ...both, size: 70, sizeUnit: "sqm" }]);
    // Nor does a latitude join the longitude of another tab's move.
    one.put({ ...opened, lat: 51.5, lng: -0.2 }, opened);
    two.put({ ...opened, lat: 51.6 }, opened);
    expect(stored()).toMatchObject([{ lat: 51.6, lng: opened.lng }]);
  });

  it("overwrites another tab's h3Index when moving within the original hex", () => {
    const [latA, lngA] = cellToLatLng(hexA);
    const [latB, lngB] = cellToLatLng(hexB);
    const opened = flatIn(hexA, { id: "a", h3Index: hexA });
    const tab1 = new FlatStore();
    tab1.put(opened);
    const tab2 = new FlatStore();

    // Tab 2 moves the flat to hexB.
    tab2.put({ ...opened, lat: latB, lng: lngB, h3Index: hexB }, opened);
    expect(stored()).toMatchObject([{ lat: latB, lng: lngB, h3Index: hexB }]);

    // Tab 1 moves to a different point still inside hexA; h3Index must not stay hexB.
    tab1.put(
      { ...opened, lat: latA + 0.0001, lng: lngA + 0.0001, h3Index: hexA },
      opened,
    );
    expect(stored()).toMatchObject([
      { lat: latA + 0.0001, lng: lngA + 0.0001, h3Index: hexA },
    ]);

    // Moving without a resolved h3Index clears any h3Index saved by another tab.
    const { h3Index: _, ...withoutHex } = opened;
    tab2.put({ ...opened, lat: latB, lng: lngB, h3Index: hexB }, opened);
    tab1.put({ ...withoutHex, lat: latA + 0.0002, lng: lngA }, opened);
    expect(stored()[0]!.h3Index).toBeUndefined();

    // Editing non-location fields preserves another tab's move and h3Index.
    tab2.put({ ...opened, lat: latB, lng: lngB, h3Index: hexB }, opened);
    tab1.put({ ...opened, notes: "Updated notes" }, opened);
    expect(stored()).toMatchObject([
      { lat: latB, lng: lngB, h3Index: hexB, notes: "Updated notes" },
    ]);
  });

  it("keeps the latest edit when the clock goes back", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const flats = new FlatStore();
    const flat = flatIn(hexA, { id: "a", notes: "Old" });
    flats.put(flat);
    const file = flats.toFile();
    clock.mockReturnValue(5_000);
    flats.put({ ...flat, notes: "New" }, flat);
    flats.addFile(file);
    expect(stored()).toMatchObject([{ notes: "New" }]);
  });

  it("says when storage is full and loses nothing until a reload", () => {
    const flats = new FlatStore();
    flats.put(flatIn(hexA, { id: "a" }));
    blockStorage("setItem");
    expect(flats.put(flatIn(hexB, { id: "b" }))).toBe(false);
    expect(flats.saved).toBe(false);
    flats.refresh();
    expect(flats.flats.map(({ id }) => id)).toEqual(["a", "b"]);
    vi.restoreAllMocks();
    expect(flats.put(flatIn(hexB, { id: "c" }))).toBe(true);
    expect(stored().map(({ id }) => id)).toEqual(["a", "b", "c"]);
  });

  it("loads a file back, keeping the newest copy of each flat", () => {
    const flats = new FlatStore();
    flats.put(flatIn(hexA, { id: "a", notes: "Old" }));
    flats.put(flatIn(hexB, { id: "b" }));
    const file = flats.toFile();
    localStorage.clear();
    const empty = new FlatStore();
    expect(empty.addFile(file)).toBe("Loaded 2 flats, 2 of them new.");
    expect(empty.flats).toEqual(flats.flats);

    const later = { ...empty.flats[0]!, notes: "New", savedAt: Date.now() + 9 };
    store([later]);
    const newer = new FlatStore();
    expect(newer.addFile(file)).toBe("Loaded 2 flats, 1 of them new.");
    expect(newer.flats[0]!.notes).toBe("New");

    for (const bad of ["", "{", "[]", '{"flats":[{}]}']) {
      expect(newer.addFile(bad)).toContain("No saved flats");
    }
    const many = Array.from({ length: MAX_FLATS }, (_, i) =>
      flatIn(hexA, { id: `many-${i}` }),
    );
    expect(newer.addFile(JSON.stringify({ flats: many }))).toContain(
      "more than 50 flats",
    );
    expect(newer.flats).toHaveLength(2);
  });

  it("takes back a file from a list that went over the limit", () => {
    const many = Array.from({ length: MAX_FLATS + 1 }, (_, i) =>
      flatIn(hexA, { id: `many-${i}` }),
    );
    const file = JSON.stringify({ flats: many });
    const flats = new FlatStore();
    expect(flats.addFile(file)).toBe("Loaded 51 flats, 51 of them new.");
    expect(flats.addFile(file)).toBe("Loaded 51 flats, 0 of them new.");
    expect(stored()).toHaveLength(51);
  });

  it("works out each band's bill from the council's Band D bill", () => {
    const neighbourhood = { councilTaxBandDGbp: 1800 };
    const bills = COUNCIL_TAX_BANDS.map((flatTaxBand) =>
      getCouncilTaxGbp({ flatTaxBand, neighbourhood }),
    );
    expect(COUNCIL_TAX_BANDS.join("")).toBe("ABCDEFGH");
    expect(bills).toEqual([1200, 1400, 1600, 1800, 2200, 2600, 3000, 3600]);
    // Without a band it is the typical bill, and without a bill it is nothing.
    expect(getCouncilTaxGbp({ flatTaxBand: null, neighbourhood })).toBe(1800);
    expect(getCouncilTaxGbp({ neighbourhood })).toBe(1800);
    expect(getCouncilTaxGbp({ flatTaxBand: "C", neighbourhood: {} })).toBe(
      undefined,
    );
  });

  it("reads flats and files from before council tax bands", () => {
    const old = flatIn(hexA, { id: "a", savedAt: 5 });
    storeWithoutBands([old]);
    const file = localStorage.getItem(FLATS_STORAGE_KEY)!;
    const flats = new FlatStore();
    expect(flats.flats).toEqual([old]);
    flats.put({ ...old, councilTaxBand: "C" }, flats.flats[0]);
    flats.addFile(file);
    expect(new FlatStore().flats[0]!.councilTaxBand).toBe("C");
  });

  it("keeps bands when an older page saves the flats without them", () => {
    const flats = new FlatStore();
    flats.put(flatIn(hexA, { id: "a", councilTaxBand: "B" }));
    flats.put(flatIn(hexB, { id: "b" }));
    const [a, b] = stored();
    const edited = { ...a!, notes: "Older page", savedAt: a!.savedAt + 9 };
    storeWithoutBands([edited, b!]);
    flats.refresh();
    expect(flats.flats).toEqual([edited, b]);
    expect(new FlatStore().flats).toEqual([edited, b]);

    // Its files leave them out too, even when they are the newest copy.
    storeWithoutBands([{ ...edited, savedAt: edited.savedAt + 9 }]);
    flats.addFile(localStorage.getItem(FLATS_STORAGE_KEY)!);
    expect(stored()[0]!.councilTaxBand).toBe("B");

    // Clearing a band is a change like any other, so don't bring it back.
    const known = flats.flats[0]!;
    const file = flats.toFile();
    const cleared = { ...known, councilTaxBand: null };
    const other = new FlatStore();
    other.addFile(
      JSON.stringify({ flats: [{ ...cleared, savedAt: known.savedAt + 1 }] }),
    );
    expect(stored()[0]!.councilTaxBand).toBeNull();
    other.addFile(JSON.stringify({ flats: [{ ...known, savedAt: 1e15 }] }));
    expect(stored()[0]!.councilTaxBand).toBe("B");
    flats.put(cleared, known);
    storeWithoutBands(stored());
    expect(new FlatStore().flats[0]!.councilTaxBand).toBeNull();
    localStorage.clear();
    const empty = new FlatStore();
    empty.addFile(file);
    expect(empty.flats[0]!.councilTaxBand).toBe("B");
    empty.remove("a");
    empty.remove("b");
    expect(localStorage.getItem(FLAT_BANDS_STORAGE_KEY)).toBeNull();
  });

  it("keeps a band and another tab's change to the same flat", () => {
    const flat = flatIn(hexA, { id: "a" });
    store([flat]);
    const [one, two] = [new FlatStore(), new FlatStore()];
    one.put({ ...flat, councilTaxBand: "E" }, flat);
    two.put({ ...flat, rentGbp: 1700 }, flat);
    expect(stored()).toMatchObject([{ councilTaxBand: "E", rentGbp: 1700 }]);
  });

  it("says what a file couldn't give, or the browser couldn't store", () => {
    const mixed = [flatIn(hexA, { id: "a" }), flatIn(hexB, { id: "b" }), {}, 7];
    const file = JSON.stringify({ flats: mixed });
    const flats = new FlatStore();
    expect(flats.addFile(file)).toBe(
      "Loaded 2 flats, 2 of them new. Entries that couldn't be read: 2.",
    );
    localStorage.clear();
    blockStorage("setItem");
    expect(new FlatStore().addFile(file)).toContain("couldn't store");
  });
});

describe("flats in the app", () => {
  const requests: WorkerRequest[] = [];
  const added: [string, EventListenerOrEventListenerObject][] = [];
  let port: EventTarget;
  let editReply: (reply: WorkerResponse) => WorkerResponse;

  const el = <T extends HTMLElement = HTMLElement>(selector: string) =>
    document.querySelector<T>(selector)!;
  const text = (selector: string) => el(selector).textContent!;
  const table = () => text(".comparison-table");
  const row = (metric: string) =>
    [
      ...document.querySelectorAll<HTMLElement>(`[data-metric="${metric}"] td`),
    ].map((cell) => cell.textContent!);
  const group = (tr: HTMLElement) =>
    tr.closest("tbody")!.rows[0]!.dataset.metric;
  const columns = () =>
    [...document.querySelectorAll(".comparison-col__select")].map(
      ({ textContent }) => textContent,
    );
  const dialog = () => el<HTMLDialogElement>(".flat-dialog");
  const dialogButton = (name: string) =>
    [...dialog().querySelectorAll("button")].find(
      ({ textContent }) => textContent === name,
    )!;
  const field = (name: string) =>
    dialog().querySelector<HTMLInputElement>(`[name="${name}"]`)!;
  const saveHere = () => el(".flats-here .home-link");
  const editButton = () => el(".comparison-col__flat button");
  const trayOpen = () => !el(".comparison-tray").hidden;
  const pounds = (cell: string) =>
    Number(/\u00a3([\d,]+)/.exec(cell)![1]!.replace(",", ""));

  /** Type into the open form, then press Save. */
  function fill(values: Record<string, string>) {
    for (const [name, value] of Object.entries(values)) {
      field(name).value = value;
      field(name).dispatchEvent(new Event("input", { bubbles: true }));
    }
    el(".flat-dialog__save").click();
  }

  async function answerAll(): Promise<WorkerRequest[]> {
    const seen: WorkerRequest[] = [];
    const handle = createRouterWorkerHandler({
      postMessage: (data) =>
        port.dispatchEvent(
          new MessageEvent("message", { data: editReply(data) }),
        ),
      demoEngine: engine,
    });
    while (requests.length > 0) {
      const request = requests.shift()!;
      seen.push(request);
      await handle(request);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      if (requests.length === 0) await vi.advanceTimersByTimeAsync(300);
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

  function setHome(h3Index: string, housingGbp: number | null) {
    const [lat, lng] = cellToLatLng(h3Index);
    localStorage.setItem(
      CURRENT_HOME_STORAGE_KEY,
      JSON.stringify({ lat, lng, label: "Mum's flat", housingGbp }),
    );
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.resetModules();
    requests.length = 0;
    mapData.length = 0;
    editReply = (data) => data;
    Object.assign(HTMLDialogElement.prototype, {
      showModal(this: HTMLDialogElement) {
        this.open = true;
      },
      close(this: HTMLDialogElement) {
        if (!this.open) return;
        this.open = false;
        this.dispatchEvent(new Event("close"));
      },
    });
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
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Offline")));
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
    window.history.replaceState(null, "", "/");
  });

  it("names a new flat after its area, as the details do", async () => {
    // Areas around a bus stop have a longer name in the data.
    editReply = (data) =>
      data.type === "ISOCHRONE_RESULT"
        ? {
            ...data,
            payload: {
              ...data.payload,
              cells: data.payload.cells.map((cell) => ({
                ...cell,
                bestStationName: "Goodge Street Station (Bus)",
              })),
            },
          }
        : data;
    await start(`?hex=${hexA}`);
    expect(el(".inspector-card__title").textContent).toBe("Goodge Street");
    saveHere().click();
    expect(field("name").value).toBe("Goodge Street");
    dialog().close();
  });

  it("saves a flat from an area's details straight into the comparison", async () => {
    setHome(hexB, 0);
    await start(`?hex=${hexA}`);
    const typical = text(".area-answer__cost");
    const search = window.location.search;
    saveHere().click();
    expect(dialog().open).toBe(true);
    // The rent is the only thing left to enter.
    expect(field("bedrooms").value).toBe("1");
    expect(field("name").value).not.toBe("");
    fill({ rent: "1,650" });
    expect(dialog()).toBeNull();
    await answerAll();
    expect(trayOpen()).toBe(true);
    expect(columns()).toEqual([stored()[0]!.name]);
    expect(row("rent")[0]).toMatch(/^\u00a31,650\/mo1 bed \u00b7 typically \u00a3/);
    expect(row("est-total")[0]).toContain(
      "Rent + council tax (Band\u00a0D) + travel",
    );
    expect(row("home")[0]).toContain("more");
    expect(text(".comparison-toggle")).toContain("Compare (1)");

    // Details keep the typical rent, and the flat stays out of the link.
    expect(text(".area-answer__cost")).toBe(typical);
    expect(text(".flats-here")).toContain("\u00a31,650/mo");
    expect(window.location.search).toBe(search);

    // The difference from home follows the flat's own rent.
    const gap = pounds(row("home")[0]!);
    el(".comparison-col__flat button").click();
    fill({ rent: "2,650" });
    expect(pounds(row("home")[0]!)).toBe(gap + 1000);
  });

  it("uses a flat's own council tax band and names it", async () => {
    setHome(hexB, 0);
    store([flatIn(hexA, { name: "Mine" }), flatIn(hexA, { name: "Other" })]);
    await start(`?cmp=${hexA}`);
    el(".comparison-toggle").click();
    await answerAll();
    const label = () => text('[data-metric="council-tax"] th');
    expect(label()).toBe("Council tax");
    const before = row("council-tax");
    expect(before.map((cell) => cell.split("/mo")[1])).toEqual([
      "Band not set, so Band D",
      "Band not set, so Band D",
      "Band D",
    ]);
    const [total, , area] = row("est-total");
    const gap = pounds(row("home")[0]!);

    editButton().click();
    expect(field("band").value).toBe("");
    fill({ band: "H" });
    const [own, ...others] = row("council-tax");
    expect(own).toContain("/moBand H");
    expect(others).toEqual(before.slice(1));
    // Band H is twice Band D, before rounding each to a pound.
    const extra = pounds(own!) - pounds(before[0]!);
    expect(Math.abs(extra - pounds(before[0]!))).toBeLessThanOrEqual(1);
    expect(pounds(row("est-total")[0]!)).toBe(pounds(total!) + extra);
    expect(row("est-total")[0]).toContain("council tax (Band\u00a0H)");
    expect(pounds(row("home")[0]!)).toBe(gap + extra);
    // The area itself keeps its typical bill, with no band to name.
    const areaCell = document.querySelectorAll('[data-metric="est-total"] td')[2]!;
    expect(row("est-total")[2]).toBe(area);
    expect(areaCell.querySelector(".comparison-cell__value")!.textContent).toMatch(
      /^\u00a3[\d,]+\/mo$/,
    );
    expect(areaCell.querySelector(".comparison-cell__sub")).toBeNull();

    editButton().click();
    expect(field("band").value).toBe("H");
    fill({ band: "" });
    expect(row("council-tax")).toEqual(before);
    for (const name of ["Mine", "Other"]) {
      el(`[aria-label="Remove ${name} from Compare"]`).click();
    }
    expect(label()).toBe("Council tax (Band D)");
    expect(row("council-tax")).toEqual([before[2]!.replace("Band D", "")]);
  });

  it("adds another flat from the comparison, once it holds one", async () => {
    const add = () =>
      [...document.querySelectorAll<HTMLElement>(".comparison-tray button")].find(
        ({ textContent }) => textContent === "Add a flat",
      );
    store([flatIn(hexA, { name: "Mine" })]);
    await start(`?cmp=${hexB}`);
    el(".comparison-toggle").click();
    await answerAll();
    add()!.click();
    // The search box is behind a comparison that fills the window.
    expect(trayOpen()).toBe(false);
    expect(document.activeElement).toBe(el(".search-input"));
    expect(el<HTMLInputElement>(".search-input").placeholder).toContain("flat");

    el(".comparison-toggle").click();
    el('[aria-label="Remove Mine from Compare"]').click();
    expect(columns()).toHaveLength(1);
    expect(add()).toBeUndefined();
  });

  it.each([
    ["the list is full", 50, 1],
    ["five are compared", 5, 5],
  ])("offers no more flats once %s", async (_, saved, compared) => {
    store(
      Array.from({ length: saved }, (_, index) =>
        flatIn(hexA, { id: `${index}`, compared: index < compared }),
      ),
    );
    await start();
    el(".comparison-toggle").click();
    expect(columns()).toHaveLength(compared);
    expect(text(".comparison-tray__actions")).not.toContain("Add a flat");
  });

  it("shows several flats in one area beside a plain one", async () => {
    store([
      flatIn(hexA, { name: "Low", rentGbp: 500, size: 50, bedrooms: 2 }),
      flatIn(hexA, {
        name: "High",
        rentGbp: 9000,
        size: 1000,
        sizeUnit: "sqft",
        bedrooms: 0,
        link: "https://www.example.com/p/1",
        notes: "Top floor\nNo lift",
      }),
    ]);
    // Leave the areas behind flats alone until the comparison opens.
    const before = await start(`?cmp=${hexB}`);
    const explained = (seen: WorkerRequest[]) =>
      seen.flatMap((request) =>
        request.type === "EXPLAIN_HEX" ? request.h3Index : [],
      );
    expect(new Set(explained(before))).toEqual(new Set([hexB]));
    el(".comparison-toggle").click();
    expect(new Set(explained(await answerAll()))).toEqual(new Set([hexA]));

    expect(columns()).toHaveLength(3);
    expect(columns().slice(0, 2)).toEqual(["Low", "High"]);
    expect(row("p90")[0]).toBe(row("p90")[1]);
    const [low, high, area] = row("est-total").map(pounds);
    expect(high! - low!).toBe(8500);
    expect(area).toBeGreaterThan(low!);
    expect(row("flat-size")).toEqual([
      "\u00a310.0050 m\u00b2 \u00b7 538 sq ft",
      "\u00a396.8892.9 m\u00b2 \u00b7 1,000 sq ft",
      "\u2014",
    ]);
    const highRent = document.querySelectorAll('[data-metric="rent"] td')[1]!;
    expect(highRent.querySelector(".comparison-cell__value")!.textContent).toBe(
      "\u00a39,000/mo",
    );
    expect(highRent.querySelector(".comparison-cell__delta")!.textContent).toBe(
      "+\u00a38,500",
    );
    expect(highRent.querySelector(".comparison-cell__sub")!.textContent).toBe(
      "Studio",
    );
    expect(row("flat-notes")).toEqual(["", "Top floor\nNo lift", ""]);
    // Show a flat's notes even in a closed group.
    const flatNotes = el('[data-metric="flat-notes"]');
    expect(flatNotes.closest("tbody")!.matches(".is-closed")).toBe(true);
    expect(flatNotes.matches(".comparison-row--extra")).toBe(false);
    expect(group(flatNotes)).toBe("group-Monthly cost");
    expect(group(el('[data-metric="listings"]'))).toBe("group-Monthly cost");
    const link = el<HTMLAnchorElement>('[data-metric="listings"] a');
    expect([link.textContent, link.href, link.target, link.rel]).toEqual([
      "example.com",
      "https://www.example.com/p/1",
      "_blank",
      "noopener noreferrer",
    ]);

    // Take one off, which keeps it saved.
    el('[aria-label="Remove Low from Compare"]').click();
    expect(columns()).toHaveLength(2);
    expect(stored().map(({ compared }) => compared)).toEqual([false, true]);
    el(".comparison-tray__clear").click();
    expect(trayOpen()).toBe(false);
    expect(stored()).toHaveLength(2);
  });

  it("keeps the area's details when one of the two leaves", async () => {
    store([flatIn(hexA, { name: "Mine" })]);
    await start(`?cmp=${hexA},${hexB}`);
    const time = row("p90")[0];
    document
      .querySelectorAll<HTMLElement>(".comparison-col__remove")[1]!
      .click();
    expect(requests).toEqual([]);
    expect(columns()[0]).toBe("Mine");
    expect(row("p90")[0]).toBe(time);
    expect(row("est-total")[0]).toContain("travel");
  });

  it("asks again for a flat's details after unpinning another area", async () => {
    store([flatIn(hexA)]);
    await start(`?hex=${hexB}&cmp=${hexB}`);
    el(".comparison-toggle").click();
    await answerAll();
    const totalCell = () => {
      const cell = el('[data-metric="est-total"] td');
      return `${cell.querySelector(".comparison-cell__value")!.textContent}${cell.querySelector(".comparison-cell__sub")?.textContent ?? ""}`;
    };
    const before = totalCell();
    expect(before).toContain("travel");
    el(".comparison-toggle").click();
    // Unpin it from its details, while the comparison is closed.
    el(".inspector-card__compare").click();
    el(".comparison-toggle").click();
    await answerAll();
    expect(row("est-total")).toEqual([before]);
  });

  it("adds a flat by searching for its place", async () => {
    await start();
    el(".flats-section .pin-drop-btn").click();
    const search = el<HTMLInputElement>(".search-input");
    expect(document.activeElement).toBe(search);
    search.value = "Stratford";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    el(".search-result__main").click();
    expect(field("name").value).toBe("Stratford");
    fill({ rent: "1,800", link: "www.example.com/1", size: "45" });
    await answerAll();
    expect(columns()).toEqual(["Stratford"]);
    expect(stored()[0]).toMatchObject({
      rentGbp: 1800,
      link: "https://www.example.com/1",
      size: 45,
    });
  });

  it("refuses what it can't use, and keeps what was typed", async () => {
    await start(`?hex=${hexA}`);
    saveHere().click();
    for (const [name, bad] of [
      ["rent", "1650 pcm"],
      ["rent", ""],
      ["name", " "],
      ["bedrooms", ""],
      ["link", "javascript:alert(1)"],
      ["size", "490"],
    ] as const) {
      const good = field(name).value;
      fill({ rent: "1650", [name]: bad });
      expect(dialog().open, name).toBe(true);
      expect(field(name).validationMessage, name).not.toBe("");
      expect(field(name).value).toBe(bad);
      field(name).value = good;
    }
    expect(stored()).toEqual([]);
    fill({ rent: "1650" });
    expect(stored()).toHaveLength(1);
  });

  it("edits and removes a flat, keeping the reader's place", async () => {
    store([flatIn(hexA, { id: "a", name: "Mine", bedrooms: null })]);
    await start();
    el(".comparison-toggle").click();
    await answerAll();
    expect(row("rent")[0]).toContain("Bedrooms not set");
    editButton().focus();
    editButton().click();
    expect(field("rent").value).toBe("1,650");
    // Bedrooms have to be chosen for a rent from before flats.
    fill({ rent: "1,700" });
    expect(dialog().open).toBe(true);
    fill({ bedrooms: "2", name: "Renamed" });
    expect(stored()).toMatchObject([{ name: "Renamed", rentGbp: 1700 }]);
    expect(columns()).toEqual(["Renamed"]);
    expect(requests).toEqual([]);

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    editButton().click();
    dialogButton("Remove").click();
    expect(stored()).toHaveLength(1);
    confirm.mockReturnValue(true);
    dialogButton("Remove").click();
    expect(stored()).toEqual([]);
    expect(trayOpen()).toBe(false);
  });

  it("keeps another tab's edit, and saves one it removed", async () => {
    const flat = flatIn(hexA, { id: "a", name: "Mine" });
    store([flat]);
    await start();
    el(".comparison-toggle").click();
    await answerAll();
    const change = (flats: Flat[]) => {
      store(flats);
      const key = FLATS_STORAGE_KEY;
      window.dispatchEvent(new StorageEvent("storage", { key }));
    };
    editButton().click();
    change([{ ...flat, rentGbp: 1700, lat: 51.54, lng: -0.003 }]);
    fill({ notes: "Typed here" });
    const both = { rentGbp: 1700, lat: 51.54, notes: "Typed here" };
    expect(stored()).toMatchObject([both]);

    editButton().click();
    change([]);
    fill({ notes: "Still here" });
    expect(stored()).toMatchObject([{ ...both, notes: "Still here" }]);
  });

  it("saves everything typed on a second try, beside another tab's edit", async () => {
    const flat = flatIn(hexA, { id: "a", name: "Mine" });
    store([flat]);
    await start();
    el(".comparison-toggle").click();
    await answerAll();
    editButton().click();
    const full = vi.spyOn(Storage.prototype, "setItem");
    full.mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    fill({ notes: "Typed here" });
    expect(dialog().open).toBe(true);
    full.mockRestore();
    store([{ ...flat, rentGbp: 1700, savedAt: Date.now() + 1000 }]);
    window.dispatchEvent(new StorageEvent("storage", { key: FLATS_STORAGE_KEY }));
    el(".flat-dialog__save").click();
    expect(dialog()).toBeNull();
    expect(stored()).toMatchObject([{ rentGbp: 1700, notes: "Typed here" }]);
  });

  it("tells columns with the same name apart", async () => {
    const twins = ["a", "b"].map((id) => flatIn(hexA, { id, name: "Same" }));
    store(twins);
    await start();
    el(".comparison-toggle").click();
    await answerAll();
    const buttons = (type: string) => [
      ...document.querySelectorAll<HTMLElement>(`.comparison-col ${type}`),
    ];
    for (const [type, label] of [
      [".comparison-col__select", "Same (2 of 2)"],
      [".comparison-col__remove", "Remove Same (2 of 2) from Compare"],
      [".home-link", "Edit Same (2 of 2)"],
    ] as const) {
      expect(buttons(type)[1]!.getAttribute("aria-label")).toBe(label);
      buttons(type)[1]!.focus();
      store(twins.map((flat) => ({ ...flat, rentGbp: 1700 + label.length })));
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
      expect(document.activeElement).toBe(buttons(type)[1]);
    }
  });

  it("moves a flat to another place", async () => {
    store([flatIn(hexA, { id: "a", name: "Mine" })]);
    await start();
    el(".comparison-toggle").click();
    await answerAll();
    const old = row("p90")[0];
    editButton().click();
    field("notes").value = "Typed first";
    el('.flat-dialog [value="move"]').click();
    expect(trayOpen()).toBe(false);
    const search = el<HTMLInputElement>(".search-input");
    search.value = "Stratford";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    el(".search-result__main").click();
    expect(field("notes").value).toBe("Typed first");
    fill({});
    await answerAll();
    expect(stored()).toHaveLength(1);
    expect(columns()).toEqual(["Mine"]);
    expect(row("p90")[0]).not.toBe(old);
  });

  it("doesn't open a comparison for a moved flat without a column", async () => {
    store([
      flatIn(hexA, { id: "a", name: "Mine", compared: false }),
      flatIn(hexC, { id: "b", name: "Other" }),
    ]);
    await start(`?hex=${hexA}`);
    const buttons = document.querySelectorAll<HTMLElement>(".flats-here button");
    [...buttons].find(({ textContent }) => textContent!.includes("Mine"))!.click();
    el('.flat-dialog [value="move"]').click();
    const search = el<HTMLInputElement>(".search-input");
    search.value = "Stratford";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    el(".search-result__main").click();
    fill({});
    await answerAll();
    expect(stored()[0]!.lat).toBeCloseTo(cellToLatLng(hexB)[0], 1);
    expect(trayOpen()).toBe(false);
  });

  it("closes only the form on Escape", async () => {
    store([flatIn(hexA)]);
    await start(`?hex=${hexA}`);
    el(".comparison-toggle").click();
    saveHere().click();
    field("rent").value = "16";
    field("rent").dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(dialog()).toBeNull();
    expect(trayOpen()).toBe(true);
    expect(el("#inspector-card").hidden).toBe(false);
    expect(stored()).toHaveLength(1);
  });

  it("lets someone keep typing when everything redraws", async () => {
    editReply = (data) =>
      data.type === "INIT_READY" ? { ...data, hasBuses: true } : data;
    await start(`?hex=${hexA}`);
    saveHere().click();
    field("rent").focus();
    field("rent").value = "165";
    const data = { type: "BUSES_READY", available: true };
    port.dispatchEvent(new MessageEvent("message", { data }));
    await answerAll();
    // Save another flat in a second tab, which shows that the card was redrawn.
    store([flatIn(hexA, { name: "Other" })]);
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(el(".flats-here").textContent).toContain("Other");
    expect(field("rent").value).toBe("165");
    expect(document.activeElement).toBe(field("rent"));
  });

  it("leaves the map, Top areas, links and searches alone", async () => {
    await start(`?hex=${hexA}`);
    const list = () => text("#shortlist-panel");
    // Any change to the rent limit redraws the map, which counts areas by it.
    const redraw = () => {
      const slider = el<HTMLInputElement>("#rent-slider");
      moveSlider(slider, 1000);
      return mapData.at(-1);
    };
    const before = [redraw(), list()];
    const search = window.location.search;
    saveHere().click();
    fill({ rent: "987.65", name: "Secret flat", notes: "Secret note" });
    const seen = JSON.stringify(await answerAll());
    expect([redraw(), list()]).toEqual(before);
    expect(window.location.search).toBe(search);
    el<HTMLFormElement>(".saved-searches-form").dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    // Leave out its ID and time, which can contain any digits.
    const saved = localStorage
      .getItem("lcm.savedSearches.v1")!
      .replace(/"id":"[^"]*"|"savedAt":\d+/g, "");
    expect(saved).toContain(hexA);
    expect(saved).not.toMatch(/987|Secret/);
    expect(seen).not.toMatch(/987|Secret/);
  });

  it("shows hostile text as text", async () => {
    const hostile = "<img src=x onerror=alert(1)>";
    store([flatIn(hexA, { id: hostile, name: hostile, notes: hostile })]);
    await start(`?hex=${hexA}`);
    el(".comparison-toggle").click();
    await answerAll();
    editButton().click();
    expect(field("notes").value).toBe(hostile);
    expect(table()).toContain(hostile);
    expect(text(".flats-here")).toContain(hostile);
    expect(text(".flats-section")).toContain(hostile);
    expect(document.querySelector("img")).toBeNull();
  });

  it("still shows what is known about a flat off the map", async () => {
    store([
      flatIn(hexA, {
        lat: 51,
        lng: -1,
        size: 50,
        link: "https://example.com/",
        notes: "Far out",
      }),
    ]);
    await start();
    el(".comparison-toggle").click();
    expect(await answerAll()).toEqual([]);
    expect(row("p90")).toEqual(["Unavailable"]);
    expect(text(".comparison-col__flat")).toContain("Commute not known");
    expect(row("rent")[0]).toBe("\u00a31,650/mo1 bed");
    expect(row("listings")).toEqual(["example.com"]);
    expect(row("flat-notes")).toEqual(["Far out"]);
  });

  it("stops waiting when an area's details fail", async () => {
    store([flatIn(hexA)]);
    await start();
    editReply = (data) =>
      data.type === "EXPLAIN_RESULT"
        ? { type: "ERROR", requestId: data.requestId, message: "Broken" }
        : data;
    el(".comparison-toggle").click();
    await answerAll();
    expect(row("p90")).toEqual(["Unavailable"]);
    expect(row("rent")[0]).toContain("\u00a31,650");
  });

  it("says so when the browser can't store a flat", async () => {
    blockStorage("getItem", "setItem", "removeItem");
    await start(`?hex=${hexA}`);
    saveHere().click();
    fill({ rent: "1650" });
    expect(dialog().open).toBe(true);
    await vi.waitFor(() =>
      expect(text('.flat-dialog [role="status"]')).toContain("couldn't store"),
    );
    expect(text('.flats-section [role="status"]')).toContain("couldn't store");
    dialogButton("Cancel").click();
    await answerAll();
    // It works until the page closes.
    expect(row("rent")[0]).toContain("\u00a31,650");
  });

  it("follows another tab, and moves old rents over", async () => {
    localStorage.setItem(
      OLD_RENTS_STORAGE_KEY,
      JSON.stringify({ [hexA]: 1650 }),
    );
    await start(`?hex=${hexA}`);
    expect(text(".flats-here")).toContain("Listing 1, \u00a31,650/mo");
    el(".comparison-toggle").click();
    await answerAll();
    editButton().focus();
    store([{ ...stored()[0], rentGbp: 1700 }]);
    window.dispatchEvent(new StorageEvent("storage", { key: FLATS_STORAGE_KEY }));
    expect(row("rent")[0]).toContain("\u00a31,700");
    expect(document.activeElement).toBe(editButton());
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(trayOpen()).toBe(false);
    expect(text(".flats-here")).toBe("Save a flat here");
  });

  it("compares the flats that are ticked, keeping the reader's place", async () => {
    const ids = Array.from({ length: MAX_COMPARED_FLATS + 1 }, (_, i) => `${i}`);
    store(ids.map((id) => flatIn(hexA, { id, compared: false })));
    await start();
    const ticks = () => [
      ...document.querySelectorAll<HTMLInputElement>(
        '.flats-section [type="checkbox"]',
      ),
    ];
    ids.forEach((_, index) => {
      ticks()[index]!.focus();
      ticks()[index]!.click();
      expect(document.activeElement).toBe(ticks()[index]);
    });
    // One more than fits takes another off, and the ticks say which.
    const compared = stored().map((flat) => flat.compared);
    expect(compared.filter(Boolean)).toHaveLength(MAX_COMPARED_FLATS);
    expect(ticks().map(({ checked }) => checked)).toEqual(compared);
    ticks().at(-1)!.click();
    expect(stored().at(-1)!.compared).toBe(false);
    expect(ticks().at(-1)!.checked).toBe(false);
  });

  it("saves flats to a file and loads them again", async () => {
    store([flatIn(hexA, { name: "Mine", notes: "Kept" })]);
    const files: Blob[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockReturnValue();
    vi.stubGlobal(
      "URL",
      Object.assign(URL, {
        createObjectURL: (file: Blob) => `blob:${files.push(file)}`,
        revokeObjectURL: () => {},
      }),
    );
    await start();
    const buttons = [
      ...document.querySelectorAll<HTMLElement>(".flats-section .home-link"),
    ].slice(-2);
    buttons[0]!.click();
    const file = new Blob([
      await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.readAsText(files[0]!);
      }),
    ]);
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(buttons[0]!.hidden).toBe(true);
    const group = el(".flats-section").closest(".fold")!;
    const line = () => group.querySelector(".fold__line")!.textContent;
    expect(line()).toBe("No home set");
    const input = el<HTMLInputElement>('.flats-section [type="file"]');
    Object.defineProperty(input, "files", { value: [file] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() =>
      expect(text('.flats-section [role="status"]')).toBe(
        "Loaded 1 flat, 1 of them new.",
      ),
    );
    expect(stored()).toMatchObject([{ name: "Mine", notes: "Kept" }]);
    expect(line()).toBe("No home set, 1 flat");
    // Say how flats are kept again once they next change.
    el('.flats-section [type="checkbox"]').click();
    expect(text('.flats-section [role="status"]')).toContain("Tick up to");
  });

  it("stops adding flats once the list is full, and says why", async () => {
    store(
      Array.from({ length: MAX_FLATS - 1 }, (_, i) =>
        flatIn(hexA, { id: `${i}`, compared: false }),
      ),
    );
    await start(`?hex=${hexA}`);
    const add = el<HTMLButtonElement>(".flats-section .pin-drop-btn");
    expect(add.disabled).toBe(false);
    expect(add.title).toBe("Search for a flat's postcode");
    saveHere().click();
    fill({ rent: "1500" });
    expect(stored()).toHaveLength(MAX_FLATS);
    expect(add.disabled).toBe(true);
    expect(add.title).toBe(
      "50 flats are saved, which is the most the map keeps. Remove one to add another.",
    );
  });

  it("names each tick box by what it does", async () => {
    store([flatIn(hexA, { name: "Mine" })]);
    await start();
    expect(
      el('.flats-section [type="checkbox"]').getAttribute("aria-label"),
    ).toBe("Compare Mine");
  });

  it("picks a file, even the same one twice, and allows for none", async () => {
    await start();
    const input = el<HTMLInputElement>('.flats-section [type="file"]');
    const pick = vi.spyOn(input, "click").mockReturnValue();
    [...document.querySelectorAll<HTMLElement>(".flats-section .home-link")]
      .find(({ textContent }) => textContent === "Load from a file")!
      .click();
    expect(pick).toHaveBeenCalledOnce();

    const empty = vi.spyOn(input, "value", "set");
    const note = () => text('.flats-section [role="status"]');
    const choose = (...files: Blob[]) => {
      Object.defineProperty(input, "files", {
        value: files,
        configurable: true,
      });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    };
    // Browsers only report a new choice, so forget the last one each time.
    for (const times of [1, 2]) {
      choose(new Blob(["Not flats"]));
      await vi.waitFor(() => expect(empty).toHaveBeenCalledTimes(times));
      expect(empty).toHaveBeenLastCalledWith("");
    }
    await vi.waitFor(() => expect(note()).toContain("No saved flats"));

    const [flat] = [flatIn(hexA, { name: "Mine" })];
    choose(new Blob([JSON.stringify({ flats: [flat] })]));
    await vi.waitFor(() => expect(note()).toContain("Loaded 1 flat"));
    choose();
    await vi.waitFor(() => expect(empty).toHaveBeenCalledTimes(4));
    await Promise.resolve();
    expect(note()).toContain("Loaded 1 flat");
  });
});
