// @vitest-environment jsdom
import { cellToLatLng } from "h3-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CURRENT_HOME_STORAGE_KEY } from "../src/state/currentHome";
import {
  LISTING_RENTS_STORAGE_KEY,
  parseListingRent,
  readListingRents,
  saveListingRents,
  setListingRent,
} from "../src/state/listingRents";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import type { WorkerRequest, WorkerResponse } from "../src/worker/types";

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

afterEach(() => localStorage.clear());

describe("listing rent storage", () => {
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
      expect(parseListingRent(text), text).toBe(gbp);
    }
  });

  it("keeps the good rents and ignores anything malformed", () => {
    const save = (text: string) =>
      localStorage.setItem(LISTING_RENTS_STORAGE_KEY, text);
    save(
      JSON.stringify({
        [hexA]: 1650,
        [hexB]: "1700",
        elsewhere: 1800,
        "89194ad139bffff": 5,
      }),
    );
    expect(readListingRents()).toEqual({ [hexA]: 1650 });
    for (const bad of ["{", "null", "7", '"text"', "[1650]"]) {
      save(bad);
      expect(readListingRents(), bad).toEqual({});
    }
  });

  it("holds one rent for each area and leaves nothing behind", () => {
    let rents = setListingRent({}, hexA, 1650);
    rents = setListingRent(setListingRent(rents, hexB, 1700), hexA, 1500);
    expect(rents).toEqual({ [hexA]: 1500, [hexB]: 1700 });
    saveListingRents(rents);
    expect(readListingRents()).toEqual(rents);
    saveListingRents(setListingRent({ [hexA]: 1500 }, hexA, null));
    expect(localStorage.getItem(LISTING_RENTS_STORAGE_KEY)).toBeNull();
  });
});

describe("a listing's rent in the app", () => {
  const requests: WorkerRequest[] = [];
  const added: [string, EventListenerOrEventListenerObject][] = [];
  let port: EventTarget;
  let editReply: (reply: WorkerResponse) => WorkerResponse;

  const el = <T extends HTMLElement = HTMLElement>(selector: string) =>
    document.querySelector<T>(selector)!;
  const text = (selector: string) => el(selector).textContent!;
  const input = () => el<HTMLInputElement>("#listing-rent");
  const note = () => text("#listing-rent-note");
  const addButton = () => el(".listing-rent > .home-link");
  const useTypical = () => el(".listing-rent__row .home-link");
  const summary = () => text('[data-section="cost"] .fold__line');
  const total = () =>
    Number(text('[data-section="cost"] .fold__value').replace(/[^\d]/g, ""));
  const home = () => text(".home-line > strong");
  const row = (metric: string) => [
    ...document.querySelectorAll<HTMLElement>(`[data-metric="${metric}"] td`),
  ];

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

  async function openArea(h3Index: string) {
    clickedHex = h3Index;
    mapListeners.get("click")!({
      point: { x: 1, y: 1 },
      lngLat: { lat: 51.5, lng: -0.1 },
    });
    return answerAll();
  }

  function typeRent(value: string) {
    if (input().parentElement!.hidden) addButton().click();
    input().focus();
    input().value = value;
    input().blur();
  }

  /** Press a control as a mouse does, taking the focus before the click. */
  function press(control: HTMLElement) {
    control.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    input().dispatchEvent(new Event("change", { bubbles: true }));
    input().blur();
    expect(readListingRents()).toEqual({});
    expect(control.isConnected).toBe(true);
    control.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    control.click();
  }

  /** Report a change when a focused element is removed, as Chrome does. */
  function removeLikeChrome() {
    for (const method of ["remove", "replaceChildren"] as const) {
      const real: (...nodes: (Node | string)[]) => void =
        Element.prototype[method];
      vi.spyOn(Element.prototype, method).mockImplementation(function (
        this: Element,
        ...nodes: (Node | string)[]
      ) {
        const focused = document.activeElement!;
        real.apply(this, nodes);
        if (focused.isConnected) return;
        focused.dispatchEvent(new Event("change", { bubbles: true }));
        focused.dispatchEvent(new FocusEvent("blur"));
      });
    }
  }

  function setHome(h3Index: string, housingGbp: number | null) {
    const [lat, lng] = cellToLatLng(h3Index);
    localStorage.setItem(
      CURRENT_HOME_STORAGE_KEY,
      JSON.stringify({ lat, lng, label: "Mum's flat", housingGbp }),
    );
  }

  function chooseTwoBeds() {
    [...document.querySelectorAll<HTMLElement>(".segmented-control--bedrooms button")]
      .find(({ textContent }) => textContent!.startsWith("2"))!
      .click();
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.resetModules();
    requests.length = 0;
    mapData.length = 0;
    editReply = (data) => data;
    removeLikeChrome();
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

  it("changes the total and home's difference by the same amount", async () => {
    setHome(hexB, 0);
    await start(`?hex=${hexA}`);
    const typical = Number(/Rent \u00a3([\d,]+)/.exec(summary())![1]!.replace(",", ""));
    const before = total();
    const homeBefore = Number(/\u00a3([\d,]+)/.exec(home())![1]!.replace(",", ""));
    expect(input().parentElement!.hidden).toBe(true);
    addButton().click();
    expect(document.activeElement).toBe(input());
    typeRent(`${typical + 300}`);
    expect(total()).toBe(before + 300);
    expect(home()).toContain(
      `\u00a3${(homeBefore + 300).toLocaleString("en-GB")} a month more`,
    );
    expect(summary()).toMatch(/^Listing's rent .* Typical council tax /);
    expect(note()).toContain("not the exact door");

    useTypical().click();
    expect(total()).toBe(before);
    expect(summary()).toMatch(/^Rent /);
    expect(document.activeElement).toBe(addButton());
    // A rent never needs a new route.
    expect(requests).toEqual([]);
  });

  it("saves a rent pasted from the right-click menu", async () => {
    await start(`?hex=${hexA}`);
    addButton().click();
    // Chrome on a Mac opens the menu without reporting the button's release.
    for (const type of ["mousedown", "contextmenu"]) {
      input().dispatchEvent(new MouseEvent(type, { bubbles: true, button: 2 }));
    }
    input().value = "1650";
    input().dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await answerAll();
    expect(readListingRents()).toEqual({ [hexA]: 1650 });
  });

  it("puts the last rent back on Escape before closing anything", async () => {
    await start(`?cmp=${hexA},${hexB}&hex=${hexA}`);
    const escape = () =>
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    const open = () => [
      !el("#inspector-card").hidden,
      !el(".comparison-tray").hidden,
    ];
    addButton().click();
    input().value = "165";
    escape();
    expect(input().parentElement!.hidden).toBe(true);
    expect(document.activeElement).toBe(addButton());
    expect(readListingRents()).toEqual({});
    expect(open()).toEqual([true, true]);

    typeRent("1,650");
    for (const typed of ["1,6", "lots", ""]) {
      input().focus();
      input().value = typed;
      escape();
      expect(input().value).toBe("1,650");
      expect(document.activeElement).toBe(input());
      expect(open()).toEqual([true, true]);
    }

    // Then it closes the panels in turn, as it does elsewhere.
    escape();
    expect(open()).toEqual([true, false]);
    escape();
    expect(open()).toEqual([false, false]);
    expect(readListingRents()).toEqual({ [hexA]: 1650 });
  });

  it("says why a rent was refused and keeps using the last one", async () => {
    await start(`?hex=${hexA}`);
    typeRent("1,650 pcm");
    expect(note()).toMatch(/\u00a3100 to \u00a320,000.*Still using the typical rent/);
    expect(input().value).toBe("1,650 pcm");
    expect(input().getAttribute("aria-invalid")).toBe("true");
    expect(readListingRents()).toEqual({});
    typeRent("1,650");
    expect(input().hasAttribute("aria-invalid")).toBe(false);
    const known = total();
    typeRent("0");
    expect(note()).toContain("Still using \u00a31,650");
    expect(total()).toBe(known);
    typeRent("");
    expect(readListingRents()).toEqual({});
    expect(input().parentElement!.hidden).toBe(true);
  });

  it("marks and ranks the rent in the comparison", async () => {
    setHome(hexB, null);
    await start(`?cmp=${hexA},${hexB}&hex=${hexA}`);
    const best = () =>
      ["rent", "est-total"].map((metric) =>
        row(metric).map((cell) => cell.classList.contains("is-best")),
      );
    typeRent("100");
    expect(best()).toEqual([[true, false], [true, false]]);
    expect(row("rent").map((cell) => cell.textContent)).toEqual([
      "\u00a3100/moListing's rent",
      expect.not.stringContaining("Listing"),
    ]);
    expect(row("est-total")[0]!.textContent).toContain("Listing's rent + ");
    expect(row("home").map((cell) => cell.textContent)).toEqual([
      expect.stringMatching(/\u00a3[\d,]+ a month less \u00b7 Listing's rent$/),
      "Your home",
    ]);
    // Only home's own costs are typical here.
    expect(text('[data-metric="home"] th')).toBe(
      "Compared with home (its typical costs)",
    );
    typeRent("20,000");
    expect(best()).toEqual([[false, true], [false, true]]);
    useTypical().click();
    expect(text("#comparison-panel")).not.toContain("Listing's");
  });

  it("leaves the map, Top areas and links on typical rents", async () => {
    await start(`?hex=${hexA}`);
    const list = () => text("#shortlist-panel");
    // Any change to the rent limit redraws the map, which counts areas by it.
    const redraw = () => {
      const slider = el<HTMLInputElement>("#rent-slider");
      slider.value = "1000";
      slider.dispatchEvent(new Event("input"));
      return mapData.at(-1);
    };
    const before = [redraw(), list()];
    const search = window.location.search;
    typeRent("987.65");
    expect([redraw(), list()]).toEqual(before);
    expect(window.location.search).toBe(search);
    el<HTMLFormElement>(".saved-searches-form").dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    const saved = localStorage.getItem("lcm.savedSearches.v1");
    expect(saved).toContain(hexA);
    expect(saved).not.toContain("987");
    expect(JSON.stringify(await openArea(hexB))).not.toContain("987");
  });

  it("keeps the rent when the bedrooms change", async () => {
    await start(`?hex=${hexA}`);
    typeRent("1,650.50");
    expect(text(".housing-metric__value")).toBe("\u00a31,650.50/mo");
    expect(input().value).toBe("1,650.50");
    const before = total();
    const label = () => text(".housing-metric__label");
    const oneBed = label();
    chooseTwoBeds();
    expect(label()).not.toBe(oneBed);
    expect(label()).toMatch(/^Listing's Rent \(Illustrative 2-Bed Rent: /);
    expect(total()).toBe(before);
  });

  it("shows each area's own rent and drops one that was refused", async () => {
    await start(`?hex=${hexA}`);
    typeRent("1,650");
    await openArea(hexB);
    expect(summary()).toMatch(/^Rent /);
    expect(input().parentElement!.hidden).toBe(true);
    typeRent("lots");
    await openArea(hexA);
    expect(input().value).toBe("1,650");
    expect(note()).not.toContain("Enter");
  });

  it("keeps the focus and a half-typed rent when the card redraws", async () => {
    await start(`?hex=${hexA}`);
    addButton().click();
    input().value = "165";
    chooseTwoBeds();
    expect(input().value).toBe("165");
    expect(document.activeElement).toBe(input());
    expect(readListingRents()).toEqual({});
  });

  it("lets someone keep typing when buses arrive", async () => {
    editReply = (data) =>
      data.type === "INIT_READY" ? { ...data, hasBuses: true } : data;
    await start(`?hex=${hexA}`);
    addButton().click();
    input().value = "165";
    // Keys pressed while the field is off the page would be lost.
    const card = el("#inspector-card");
    let kept = true;
    const watch = new MutationObserver((changes) => {
      const gone = changes.flatMap((change) => [...change.removedNodes]);
      if (card.hidden || gone.some((node) => node.contains(input()))) {
        kept = false;
      }
    });
    watch.observe(card, { attributes: true, childList: true, subtree: true });
    const title = el(".inspector-card__title");
    const data = { type: "BUSES_READY", available: true };
    port.dispatchEvent(new MessageEvent("message", { data }));
    await answerAll();
    expect(title.isConnected).toBe(false);
    expect(kept).toBe(true);
    expect(readListingRents()).toEqual({});
    expect(input().value).toBe("165");
    expect(document.activeElement).toBe(input());
    // Leaving still saves it, though the browser reported it once already.
    input().blur();
    expect(readListingRents()).toEqual({ [hexA]: 165 });
  });

  it("does not take the focus back from another control", async () => {
    await start(`?hex=${hexA}`);
    addButton().click();
    input().value = "165";
    const slider = el("#max-access-slider") as HTMLInputElement;
    slider.value = "15";
    slider.dispatchEvent(new Event("input"));
    slider.focus();
    await answerAll();
    expect(document.activeElement).toBe(slider);
    expect(input().value).toBe("165");
    expect(readListingRents()).toEqual({});
  });

  it("lands the click that leaves the field, then saves", async () => {
    const search = `?cmp=${hexA},${hexB}&hex=${hexA}`;
    await start(search);
    const type = () => {
      addButton().click();
      input().value = "1650";
    };
    type();
    press(el('[data-section="cost"] > summary'));
    await vi.advanceTimersByTimeAsync(0);
    expect(readListingRents()).toEqual({ [hexA]: 1650 });
    expect(el<HTMLDetailsElement>('[data-section="cost"]').open).toBe(true);

    useTypical().click();
    type();
    const travel = el("#comparison-panel select");
    press(travel);
    await vi.advanceTimersByTimeAsync(0);
    expect(travel.isConnected).toBe(true);
    expect(row("rent")[0]!.textContent).toContain("Listing's rent");

    // Choosing another area must not lose the rent or move it there.
    useTypical().click();
    type();
    press(document.querySelectorAll<HTMLElement>(".comparison-col__select")[1]!);
    await answerAll();
    expect(readListingRents()).toEqual({ [hexA]: 1650 });
    expect(input().value).toBe("");
    expect(summary()).toMatch(/^Rent /);
  });

  it("drops a press on Use typical and saves one on the close button", async () => {
    await start(`?hex=${hexA}`);
    addButton().click();
    input().value = "1650";
    press(useTypical());
    await vi.advanceTimersByTimeAsync(0);
    expect(readListingRents()).toEqual({});
    expect(input().parentElement!.hidden).toBe(true);
    addButton().click();
    input().value = "1650";
    press(el(".inspector-card__close"));
    expect(readListingRents()).toEqual({ [hexA]: 1650 });
  });

  it("forgets a refused rent once its details are closed", async () => {
    await start(`?hex=${hexA}`);
    typeRent("lots");
    chooseTwoBeds();
    expect(input().value).toBe("lots");
    el(".inspector-card__close").click();
    await openArea(hexA);
    expect(input().value).toBe("");
    expect(input().parentElement!.hidden).toBe(true);
  });

  it("keeps the focus when another tab changes the rent", async () => {
    await start(`?cmp=${hexA},${hexB}&hex=${hexA}`);
    let gbp = 1500;
    for (const selector of [
      '[data-section="cost"] > summary',
      '[data-section="cost"] select',
      '[data-section="cost"] .fold__info',
      ".comparison-col__remove",
    ]) {
      el(selector).focus();
      const focused = document.activeElement;
      saveListingRents({ [hexA]: (gbp += 100) });
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
      expect(summary()).toContain(gbp.toLocaleString("en-GB"));
      expect(document.activeElement, selector).toBe(focused);
      expect(focused).toBe(el(selector));
    }
  });

  it("waits while only the window has lost the focus", async () => {
    await start(`?hex=${hexA}`);
    addButton().click();
    input().value = "165";
    input().dispatchEvent(new FocusEvent("blur"));
    expect(readListingRents()).toEqual({});
    expect(input().value).toBe("165");
  });

  it("works until a reload when storage is blocked", async () => {
    for (const method of ["getItem", "setItem", "removeItem"] as const) {
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new DOMException("Blocked", "SecurityError");
      });
    }
    await start(`?hex=${hexA}`);
    const typical = total();
    typeRent("1,650");
    expect(summary()).toMatch(/^Listing's rent \u00a31,650 /);
    useTypical().click();
    expect(total()).toBe(typical);
  });

  it("compares a listing in home's own area by cost", async () => {
    setHome(hexA, 100);
    await start(`?hex=${hexA}`);
    expect(home()).toBe("Your current home is in this area");
    typeRent("1,650");
    expect(home()).toMatch(
      /^About the same commute as home, \u00a3[\d,]+ a month more$/,
    );
  });

  it("follows another tab and survives a reload", async () => {
    saveListingRents({ [hexA]: 1650 });
    await start(`?hex=${hexA}`);
    expect(input().value).toBe("1,650");
    for (const key of [LISTING_RENTS_STORAGE_KEY, null]) {
      saveListingRents({ [hexA]: 1700, [hexB]: 1800 });
      window.dispatchEvent(
        new StorageEvent("storage", { key: LISTING_RENTS_STORAGE_KEY }),
      );
      expect(input().value).toBe("1,700");
      localStorage.removeItem(LISTING_RENTS_STORAGE_KEY);
      window.dispatchEvent(new StorageEvent("storage", { key }));
      expect(summary()).toMatch(/^Rent /);
    }
    // A rent added here must not bring back the ones that tab removed.
    typeRent("1,500");
    expect(readListingRents()).toEqual({ [hexA]: 1500 });
  });
});
