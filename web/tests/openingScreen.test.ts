// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LAST_SEARCH_STORAGE_KEY } from "../src/state/lastSearch";
import {
  OFFICE_HUBS,
  type WorkerRequest,
  type WorkerResponse,
} from "../src/worker/types";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { moveSlider } from "./moveSlider";
import { readStylesCss } from "./readStylesCss";
import {
  chooseOffice,
  removeWorkplace,
  typeWorkplace,
  workplaceBox,
} from "./workplaceBoxes";

const flyTo = vi.hoisted(() => vi.fn());
vi.mock("../src/map/mapController", () => ({
  CommuteMapController: class {
    constructor() {
      return new Proxy(
        {},
        { get: (_, key) => (key === "flyTo" ? flyTo : () => undefined) },
      );
    }
  },
}));

const el = <T extends HTMLElement>(selector: string) =>
  document.querySelector<T>(selector)!;
const screen = () => el<HTMLDialogElement>(".opening-screen");
/** Find part of the screen, as the panel behind it has a search box too. */
const part = <T extends HTMLElement>(selector: string) =>
  screen().querySelector<T>(selector)!;
const button = (name: string) =>
  [...screen().querySelectorAll("button")].find(
    ({ textContent }) => textContent === name,
  )!;
const workplace = (slot: "A" | "B" = "A") => workplaceBox(slot)!.value;
const feedback = () => part(".search-feedback").textContent;
const type = (text: string) => {
  workplaceBox()!.focus();
  typeWorkplace(text);
};
const press = (key: string) => {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  });
  document.activeElement!.dispatchEvent(event);
  return event;
};
/** Send all that a browser does, as the presses move the focus as well. */
const doubleClick = (target: HTMLElement) => {
  for (const detail of [1, 2]) {
    const init = { bubbles: true, cancelable: true, detail };
    target.dispatchEvent(new PointerEvent("pointerdown", init));
    target.dispatchEvent(new MouseEvent("mousedown", init));
    target.focus();
    target.dispatchEvent(new PointerEvent("pointerup", init));
    target.dispatchEvent(new MouseEvent("mouseup", init));
    target.dispatchEvent(new MouseEvent("click", init));
  }
};
const slide = (id: string, value: number) =>
  moveSlider(el<HTMLInputElement>(id), value);
const answer = (body: unknown) =>
  vi.fn(async () => ({ ok: true, status: 200, json: async () => body }));

let requests: WorkerRequest[];
let port: EventTarget;
/** List the workplaces the engine was asked about, oldest first. */
const asked = () =>
  requests.flatMap((request) =>
    request.type === "COMPUTE_ISOCHRONE" ? [request.payload.pinA.label] : [],
  );
const reply = (data: WorkerResponse) =>
  port.dispatchEvent(new MessageEvent("message", { data }));
type Ready = Partial<Extract<WorkerResponse, { type: "INIT_READY" }>>;
const engine = new LondonDemoEngine();
/** Every file that a search can need. */
const allFiles: Ready = {
  engineSource: "wasm",
  hasBuses: true,
  hasCrime: true,
  hasCycles: true,
  hasDrives: true,
  areaFigures: engine.getAreaFigures(),
};
/** Say that the engine is ready, so that the first map is asked for. */
async function finishLoading(ready: Ready = {}): Promise<void> {
  const init = requests.find(({ type }) => type === "INIT")!;
  reply({
    type: "INIT_READY",
    requestId: (init as { requestId: number }).requestId,
    engineSource: "demo",
    ...ready,
  });
  await vi.waitFor(() => expect(asked()).not.toHaveLength(0));
}
/** Answer the latest search with a map of no areas or a few, or fail it. */
async function finishMap(
  engineSource: "demo" | "wasm",
  hasFailed = false,
  count = 0,
): Promise<void> {
  const request = requests
    .filter(({ type }) => type === "COMPUTE_ISOCHRONE")
    .at(-1) as Extract<WorkerRequest, { type: "COMPUTE_ISOCHRONE" }>;
  const { requestId, mode, pinA } = request.payload;
  const cells = engine.computeIsochrone(request.payload).cells.slice(0, count);
  const payload = { requestId, mode, cells, computeMs: 1, pinB: null };
  reply(
    hasFailed
      ? { type: "ERROR", requestId, message: "HTTP 503" }
      : {
          type: "ISOCHRONE_RESULT",
          payload: { ...payload, pinA: pinA as never, engineSource },
        },
  );
  await new Promise((resolve) => setTimeout(resolve));
}

/** Say that the map's data didn't load. */
async function failLoading(): Promise<void> {
  const init = requests.find(({ type }) => type === "INIT")!;
  const data: WorkerResponse = {
    type: "INIT_READY",
    requestId: (init as { requestId: number }).requestId,
    engineSource: "demo",
    failure: "data",
  };
  port.dispatchEvent(new MessageEvent("message", { data }));
  await vi.waitFor(() => expect(el(".load-failed")).not.toBeNull());
}

/** Draw the map last asked for, which brings the stations. */
async function drawMap(): Promise<void> {
  const payload = requests
    .flatMap((r) => (r.type === "COMPUTE_ISOCHRONE" ? [r.payload] : []))
    .at(-1)!;
  const data: WorkerResponse = {
    type: "ISOCHRONE_RESULT",
    payload: {
      ...engine.computeIsochrone(payload),
      engineSource: "demo",
    },
  };
  port.dispatchEvent(new MessageEvent("message", { data }));
  await Promise.resolve();
}

/** Open the page afresh, or reload it, which keeps the entry's own state. */
async function startApp(url = "/", isReload = false): Promise<void> {
  vi.resetModules();
  const entry = isReload ? window.history.state : null;
  window.history.replaceState(entry, "", url);
  document.body.innerHTML =
    '<main class="app-shell"><div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside></main>';
  await import("../src/main");
}

/** Keep a search as an earlier visit would have. */
const keep = (query: string) =>
  window.localStorage.setItem(
    LAST_SEARCH_STORAGE_KEY,
    JSON.stringify({ query }),
  );
const kept = () =>
  JSON.parse(window.localStorage.getItem(LAST_SEARCH_STORAGE_KEY) ?? "null")
    ?.query;

beforeEach(() => {
  window.localStorage.removeItem(LAST_SEARCH_STORAGE_KEY);
  requests = [];
  flyTo.mockClear();
  vi.stubGlobal(
    "Worker",
    class extends EventTarget {
      constructor() {
        super();
        port = this;
      }
      postMessage(message: WorkerRequest) {
        requests.push(message);
      }
    },
  );
  // Add the modal methods that jsdom leaves out of <dialog>.
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
      this.dispatchEvent(new Event("close"));
    },
  });
});

afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
});

describe("opening screen", () => {
  it("asks one question in plain words, with the panel's own controls", async () => {
    await startApp();
    const names = screen().getAttribute("aria-labelledby")!.split(" ");
    expect(names.map((id) => el(`#${id}`).textContent)).toEqual([
      "London Commute Map",
      "Where do you work?",
    ]);
    expect(el("#opening-title").hasAttribute("autofocus")).toBe(true);
    // A stray press beside the screen would lose the questions.
    expect(screen().hasAttribute("closedby")).toBe(false);
    expect(el(`#${screen().getAttribute("aria-describedby")}`)).not.toBeNull();
    expect(
      [...screen().querySelectorAll(".hub-chip")].map((b) => b.textContent),
    ).toEqual(OFFICE_HUBS.map((hub) => hub.shortName));
    for (const only of [
      ".work-field",
      "#cutoff-slider",
      "#rent-slider",
      ".budget__tick input",
    ]) {
      expect(document.querySelectorAll(only)).toHaveLength(1);
      expect(screen().contains(el(only))).toBe(true);
    }
    expect(screen().textContent).not.toMatch(/P50|P90|fragility/i);
  });

  it("shares three sizes and weights of text with the filters and the key", async () => {
    await startApp();
    await finishLoading();
    await drawMap();
    const css = (await readStylesCss()).replace(/\/\*.*?\*\//gs, "");
    const wrong: string[] = [];
    let checked = 0;
    for (const [, selector, body] of css.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
      const styles = body!.match(/font(-size|-weight|-family)?: [^;]+/g);
      // Styles draw icons too, which are not text.
      const isIcon = selector!.includes("::") && !/attr\(|::placeholder/.test(selector! + body);
      if (!styles || isIcon) continue;
      const plain = selector!.replace(/::[\w-]+/g, "").trim();
      const drawn = [...document.querySelectorAll<HTMLElement>(plain)].filter((e) =>
        e.closest(".control-panel, .map-key, .opening-screen"),
      );
      if (!drawn.length) continue;
      checked++;
      // Phones zoom in on a field or menu with smaller text than this.
      const isField = drawn.every((e) => e.matches("select, input"));
      for (const style of styles) {
        const [name, value] = style.split(": ") as [string, string];
        const isRight = {
          "font-size":
            /var\(--text-(note|body|title)\b|^inherit$/.test(value) ||
            (isField && value === "1rem"),
          "font-weight": /^([467]00|inherit)$/.test(value),
          "font-family":
            /^(inherit|var\(--font-sans\))$/.test(value) ||
            drawn.every((e) => e.matches(".control-panel__title, [class$=title], h2")),
          font: value === "inherit",
        }[name];
        if (!isRight) wrong.push(`${plain} { ${style} }`);
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(40);
    // The sizes themselves, for computers and then phones.
    const sizes = [...css.matchAll(/--text-(?:note|body|title): ([\d.]+)rem/g)];
    expect(sizes.map(([, rem]) => Number(rem) * 16)).toEqual([
      12, 13, 16, 13, 14, 17,
    ]);
  });

  it.each(["/?mode=p90", "/?a=bank_monument"])(
    "stays away from the link %s",
    async (url) => {
      await startApp(url);
      expect(screen()).toBeNull();
      expect(kept()).toBeUndefined();
    },
  );

  it("opens when the URL holds only unrelated parameters", async () => {
    await startApp("/?utm_source=newsletter");
    expect(screen().open).toBe(true);
  });

  it("keeps the usual map and puts every control back when skipped", async () => {
    await startApp("/?a=kings_cross");
    const usual = el("#control-panel").innerHTML;
    window.dispatchEvent(new Event("pagehide"));
    await startApp();
    button("Just show me the map").click();
    expect(screen()).toBeNull();
    expect(el("#control-panel").innerHTML).toBe(usual);
    expect(window.location.search).toBe("");
    await finishLoading();
    expect(asked()).toEqual(["King's Cross"]);
  });

  it("takes a budget for the whole month, and the days it is for", async () => {
    await startApp();
    slide("#rent-slider", 1500);
    el(".budget__tick input").click();
    expect(el(".budget").textContent).toContain("5 days a week");
    const days = el<HTMLSelectElement>('.budget [aria-label="Days in the office"]');
    days.value = "2";
    days.dispatchEvent(new Event("change", { bubbles: true }));
    expect(window.location.search).toBe(
      "?maxTotal=1500&days=2",
    );
  });

  it("makes way for the card if the map fails, and comes back next time", async () => {
    await startApp();
    await failLoading();
    expect(screen()).toBeNull();
    expect(kept()).toBeUndefined();
    expect(document.activeElement).toBe(el(".load-failed"));
    // The filters have their controls back, ready for the example.
    expect(el("#control-panel").contains(el("#cutoff-slider"))).toBe(true);
  });

  it.each(["A", "B"] as const)(
    "doesn't search online for Workplace %s when the stations fail to load",
    async (slot) => {
      const fetchMock = answer([]);
      vi.stubGlobal("fetch", fetchMock);
      // Report the closing later, as browsers do.
      HTMLDialogElement.prototype.close = function () {
        this.open = false;
        setTimeout(() => this.dispatchEvent(new Event("close")));
      };
      await startApp();
      if (slot === "B") chooseOffice("Bank");
      typeWorkplace("Farringdon station", slot);
      button("Show the map").click();
      expect(screen().textContent).toContain("Loading stations...");
      await failLoading();
      await vi.waitFor(() => expect(screen()).toBeNull());
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("asks for a workplace before showing the map", async () => {
    await startApp();
    expect(workplace()).toBe("");
    button("Show the map").click();
    expect(screen().open).toBe(true);
    expect(feedback()).toBe("Choose where you work first.");
    expect(document.activeElement).toBe(workplaceBox());
    button("King's Cross").click();
    expect(feedback()).toBe("");
    expect(workplace()).toBe("King's Cross");
    // Going to the search box would bring up a phone's keyboard.
    const onFocus = vi.fn();
    workplaceBox()!.blur();
    workplaceBox()!.addEventListener("focus", onFocus);
    button("Show the map").click();
    expect(screen()).toBeNull();
    expect(onFocus).not.toHaveBeenCalled();
  });

  it("never asks for King's Cross when another choice comes first", async () => {
    await startApp();
    button("Canary Wharf").click();
    slide("#cutoff-slider", 45);
    slide("#rent-slider", 1800);
    button("2-bed").click();
    await finishLoading();
    button("Show the map").click();
    expect(asked()).toEqual(["Canary Wharf"]);
    expect(window.location.search).toBe(
      "?cutoff=45&beds=2&rent=1800&a=canary_wharf",
    );
  });

  it("does not search again for King's Cross, by button or by name", async () => {
    await startApp();
    await finishLoading();
    button("King's Cross").click();
    type("king's cross");
    part(".search-result__main").click();
    expect(workplace()).toBe("King's Cross");
    expect(asked()).toEqual(["King's Cross"]);
    button("Bank").click();
    button("King's Cross").click();
    expect(asked()).toEqual(["King's Cross", "Bank", "King's Cross"]);
  });

  it("takes a searched place, then focuses Show the map when options are collapsed", async () => {
    const fetchMock = answer({
      result: { postcode: "SE1 9SG", longitude: -0.0865, latitude: 51.5045 },
    });
    vi.stubGlobal("fetch", fetchMock);
    await startApp();
    await finishLoading();
    type("SE1 9SG");
    await vi.waitFor(() => expect(part(".search-result__main")).not.toBeNull());
    part(".search-result__main").click();
    expect(workplace()).toBe("SE1 9SG");
    // Keep the whole map in view behind the screen.
    expect(flyTo).toHaveBeenCalledExactlyOnceWith(-0.0865, 51.5045, undefined);
    expect(document.activeElement).toBe(button("Show the map"));
    expect(asked()).toEqual(["King's Cross", "SE1 9SG"]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("folds station access and limits behind an optional disclosure", async () => {
    await startApp();
    await finishLoading(allFiles);
    const more = part<HTMLDetailsElement>(".opening-screen__more");
    expect(more.open).toBe(false);
    expect(part(".opening-screen__more-summary").textContent).toBe(
      "Walk \u00b7 up to 60 min \u00b7 1-bed",
    );

    // Opening the disclosure exposes station access and limit controls live.
    more.open = true;
    const ways = [...screen().querySelectorAll<HTMLInputElement>(".access-way input")];
    expect(ways.map((input) => input.closest(".access-way")!.textContent)).toEqual([
      "Walk",
      "Cycle",
      "Drive",
    ]);
    ways[1]!.click();
    slide("#cutoff-slider", 45);
    button("2-bed").click();
    slide("#rent-slider", 1800);
    expect(part(".opening-screen__more-summary").textContent).toBe(
      "Walk or cycle \u00b7 up to 45 min \u00b7 2-bed \u00b7 up to \u00a31,800/mo",
    );
    expect(more.open).toBe(true);

    // With the disclosure open, choosing a searched place moves focus into it.
    const fetchMock = answer({
      result: { postcode: "SE1 9SG", longitude: -0.0865, latitude: 51.5045 },
    });
    vi.stubGlobal("fetch", fetchMock);
    type("SE1 9SG");
    await vi.waitFor(() => expect(part(".search-result__main")).not.toBeNull());
    part(".search-result__main").click();
    expect(document.activeElement).toBe(part(".access-ways input"));
  });

  it("refuses a place that is off the map", async () => {
    vi.stubGlobal(
      "fetch",
      answer({
        result: { postcode: "M1 1AE", longitude: -2.23, latitude: 53.48 },
      }),
    );
    await startApp();
    await finishLoading();
    type("M1 1AE");
    await vi.waitFor(() => expect(part(".search-result__main")).not.toBeNull());
    part(".search-result__main").click();
    expect(feedback()).toBe("M1 1AE is too far from London for this map.");
    expect(workplace()).toBe("");
    expect(asked()).toEqual(["King's Cross"]);
  });

  it("looks up typed text before closing, even after a choice", async () => {
    const fetchMock = answer([]);
    vi.stubGlobal("fetch", fetchMock);
    await startApp();
    await finishLoading();
    button("Bank").click();
    await drawMap();
    type("Somewhere new");
    expect(part(".search-remote-action").textContent).toContain(
      'Search all places for "Somewhere new"',
    );
    button("Show the map").click();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(screen().open).toBe(true);
  });

  it("shows the map in one press for a station's name", async () => {
    await startApp();
    await finishLoading();
    await drawMap();
    type("Farringdon station");
    const taken = el('.search-results [aria-selected="true"]');
    expect(taken.textContent).toMatch(/^Farringdon.*Enter$/);
    button("Show the map").click();
    expect(screen()).toBeNull();
    expect(asked().at(-1)).toBe("Farringdon");
  });

  it("asks for a second workplace in a box of its own", async () => {
    await startApp();
    await finishLoading();
    await drawMap();
    type("Farringdon");
    button("+ Add a second workplace").click();
    // Moving on keeps what was typed, and an empty box changes nothing.
    expect(workplace()).toBe("Farringdon");
    expect(workplace("B")).toBe("");
    expect(window.location.search).toBe("");
    typeWorkplace("Paddington", "B");
    // One press takes both.
    button("Show the map").click();
    expect(screen()).toBeNull();
    const params = new URLSearchParams(window.location.search);
    expect(params.get("couple")).toBe("1");
    expect(asked().at(-1)).toBe("Farringdon");
    expect(workplaceBox("B")!.value).toBe("Paddington");
  });

  it("shows the map with an empty second box left out", async () => {
    await startApp();
    button("+ Add a second workplace").click();
    chooseOffice("Bank");
    button("Show the map").click();
    expect(screen()).toBeNull();
    expect(workplaceBox("B")).toBeNull();
    expect(window.location.search).toBe("?a=bank_monument");
  });

  it("waits for the stations rather than ignoring an early press", async () => {
    const fetchMock = answer([]);
    vi.stubGlobal("fetch", fetchMock);
    await startApp();
    type("Farringdon");
    button("Show the map").click();
    expect(part(".search-results").textContent).toContain("Loading stations...");
    expect(screen().open).toBe(true);
    await finishLoading();
    await drawMap();
    expect(screen()).toBeNull();
    expect(asked().at(-1)).toBe("Farringdon");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks which station was meant, then shows the map", async () => {
    await startApp();
    await finishLoading();
    await drawMap();
    type("Clapham");
    doubleClick(button("Show the map"));
    expect(part(".search-results").hidden).toBe(false);
    expect(feedback()).toBe("Which one?");
    // The list would cover a message that came after it.
    expect(part(".search-feedback + .search-results")).not.toBeNull();
    expect(screen().open).toBe(true);
    part(".search-result__main").click();
    expect(screen()).toBeNull();
    expect(asked().at(-1)).toMatch(/^Clapham/);
  });

  it("keeps searching when the button is double-clicked", async () => {
    let reply = (_: unknown) => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise((resolve) => (reply = resolve))),
    );
    await startApp();
    await finishLoading();
    await drawMap();
    type("25 Shoe Lane");
    doubleClick(button("Show the map"));
    expect(part(".search-results").textContent).toContain("Searching places...");
    const place = { place_id: 1, lat: "51.5155", lon: "-0.1066" };
    reply({
      ok: true,
      status: 200,
      json: async () => [
        { ...place, name: "25 Shoe Lane", address: { city: "London" } },
      ],
    });
    await vi.waitFor(() => expect(screen()).toBeNull());
  });

  it.each([
    ["is too far away", "M1 1AE"],
    ["isn't found", "Nowhere at all"],
    ["is cleared", "Clapham"],
  ])("stays open for the next choice once a place %s", async (_, text) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => ({
        ok: true,
        status: 200,
        json: async () =>
          String(url).includes("postcodes")
            ? { result: { postcode: text, longitude: -2.23, latitude: 53.48 } }
            : [],
      })),
    );
    await startApp();
    await finishLoading();
    await drawMap();
    type(text);
    button("Show the map").click();
    if (text === "Clapham") {
      part(".search-clear").click();
    } else {
      await vi.waitFor(() =>
        expect(screen().textContent).toMatch(/too far|No matching/),
      );
    }
    button("Bank").click();
    expect(workplace()).toBe("Bank");
    expect(screen().open).toBe(true);
  });

  it("shows the map once an address is found, but not after an edit", async () => {
    const place = {
      place_id: 1,
      lat: "51.5155",
      lon: "-0.1066",
      name: "25 Shoe Lane",
      address: { city: "London" },
    };
    vi.stubGlobal("fetch", answer([place]));
    await startApp();
    type("25 Shoe");
    button("Show the map").click();
    type("25 Shoe Lane");
    await finishLoading();
    await drawMap();
    press("Enter");
    await vi.waitFor(() => expect(asked().at(-1)).toContain("25 Shoe Lane"));
    expect(screen().open).toBe(true);
    type("25 Shoe Lane");
    button("Show the map").click();
    expect(screen()).toBeNull();
  });

  it("says again that nothing matched, rather than doing nothing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })),
    );
    await startApp();
    button("Bank").click();
    type("E1 1ZZ");
    const results = part(".search-results");
    await vi.waitFor(() =>
      expect(results.textContent).toContain("No matching places found."),
    );
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(results.hidden).toBe(true);
    button("Show the map").click();
    expect(results.hidden).toBe(false);
    expect(results.textContent).toContain("No matching places found.");
    expect(screen().open).toBe(true);
  });

  it("explains a failed search without naming the service", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", fetchMock);
    await startApp();
    await finishLoading();
    await drawMap();
    type("Acme Widgets Ltd");
    button("Show the map").click();
    await vi.waitFor(() =>
      expect(feedback()).toBe(
        "Search isn't working right now. Try a station or postcode.",
      ),
    );
  });

  it("closes the results on Escape or Tab, and keeps asking for a workplace", async () => {
    await startApp();
    type("vic");
    expect(press("Escape").defaultPrevented).toBe(true);
    expect(part(".search-results").hidden).toBe(true);
    // The browser closes the screen itself if nothing cancels the key.
    expect(press("Escape").defaultPrevented).toBe(false);
    type("vic");
    button("Bank").focus();
    expect(part(".search-results").hidden).toBe(true);
    type("vic");
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(part(".search-results").hidden).toBe(true);
    expect(workplace()).toBe("vic");
  });
});

describe("last search", () => {
  const line = () => el(".last-search");
  const press = (name: string) =>
    [...line().querySelectorAll("button")]
      .find((b) => b.textContent === name)!
      .click();

  it("comes back without planning any other workplace first", async () => {
    await startApp();
    button("Bank").click();
    slide("#cutoff-slider", 45);
    button("Show the map").click();
    requests = [];
    await startApp();
    expect(screen()).toBeNull();
    expect(line().textContent).toContain("Your last search");
    expect(window.location.search).toBe("?cutoff=45&a=bank_monument");
    await finishLoading();
    expect(asked()).toEqual(["Bank"]);
    // Any press means that the line has been read.
    el("#map").click();
    expect(line()).toBeNull();
  });

  it("brings back the compared areas, but opens nothing over the map", async () => {
    const areas = "89194ad998fffff,89194e69a0fffff";
    keep(`?a=victoria&cmp=${areas}`);
    await startApp(`/?a=victoria&hex=89194ad2ecfffff&cmp=${areas}`);
    slide("#cutoff-slider", 45);
    await startApp();
    expect(window.location.search).toBe(`?cutoff=45&a=victoria&cmp=${areas}`);
    expect(el("#inspector-card").textContent).toBe("");
    expect(el(".comparison-toggle").getAttribute("aria-expanded")).toBe("false");
  });

  it("remembers King's Cross only once it is chosen", async () => {
    await startApp();
    button("Just show me the map").click();
    slide("#cutoff-slider", 45);
    expect(kept()).toBeUndefined();
    await startApp();
    button("King's Cross").click();
    button("Show the map").click();
    expect(window.location.search).toBe("?a=kings_cross");
    await startApp();
    expect(screen()).toBeNull();
    expect(line()).not.toBeNull();
  });

  it.each([
    ["with another workplace", "/?cutoff=30", "King's Cross"],
    ["with the same workplace", "/?cutoff=30&a=bank_monument", "Bank"],
  ])("is kept when a link %s is opened", async (_, url, workplace) => {
    keep("?rent=1500&a=bank_monument");
    await startApp(url);
    expect(line()).toBeNull();
    await finishLoading(allFiles);
    expect(asked()).toEqual([workplace]);
    slide("#cutoff-slider", 40);
    expect(kept()).toBe("?rent=1500&a=bank_monument");
    chooseOffice("Canary Wharf");
    expect(kept()).toBe("?cutoff=40&a=canary_wharf");
  });

  it("follows the workplaces' boxes, but not an empty second one", async () => {
    await startApp("/?a=bank_monument&cutoff=45");
    el(".work-add").click();
    expect(workplaceBox("B")).not.toBeNull();
    typeWorkplace("Farringdon", "B");
    typeWorkplace("", "B");
    expect(kept()).toBeUndefined();
    chooseOffice("Victoria", "B");
    expect(kept()).toBe("?cutoff=45&a=bank_monument&couple=1&b=victoria");
    removeWorkplace("A");
    expect(kept()).toBe("?cutoff=45&a=victoria");
    chooseOffice("Soho");
    expect(kept()).toBe("?cutoff=45&a=soho");
  });

  it("leaves the address of an old link without a workplace alone", async () => {
    await startApp("/?cutoff=30");
    await finishLoading(allFiles);
    await finishMap("wasm");
    expect(window.location.search).toBe("?cutoff=30");
    // With nothing else set, only the workplace tells it from the last search.
    slide("#cutoff-slider", 60);
    expect(window.location.search).toBe("?a=kings_cross");
  });

  it("is a friend's search once its workplace is chosen again", async () => {
    await startApp("/?a=kings_cross&cutoff=45");
    await finishLoading(allFiles);
    chooseOffice("King's Cross");
    expect(asked()).toEqual(["King's Cross"]);
    expect(kept()).toBe("?a=kings_cross&cutoff=45");
  });

  const areas = "89194ad998fffff,89194e69a0fffff";
  it.each<[string, string, Ready, boolean?]>([
    ["the crime file", "?maxCrime=60&a=victoria", { hasCrime: false }],
    ["the cycling file", "?access=cycle&a=victoria", { hasCycles: false }],
    ["any driving", "?access=walk,drive&a=victoria", { hasDrives: false }],
    ["the driving times", "?access=walk,drive&a=victoria", {}, true],
    ["costs to rank by", "?sort=total&a=victoria", { areaFigures: undefined }],
    ["costs to map", "?overlay=total&a=victoria", { areaFigures: undefined }],
    ["buses to an area", `?a=victoria&cmp=${areas}`, { hasBuses: false }],
    ["all but the demo", `?a=victoria&cmp=${areas}`, { engineSource: "demo" }],
  ])("is kept whole on a visit without %s", async (_, query, lost, fails) => {
    keep(query);
    await startApp();
    const ready = { ...allFiles, ...lost };
    await finishLoading(ready);
    if (ready.hasBuses) reply({ type: "BUSES_READY", available: true });
    await finishMap(ready.engineSource!, fails);
    expect(window.location.search).toBe("?a=victoria");
    slide("#cutoff-slider", 45);
    chooseOffice("Bank");
    expect(kept()).toBe(query);
    // A reload carries on with what was shown, but still keeps the rest.
    await startApp(window.location.href, true);
    slide("#cutoff-slider", 50);
    expect(kept()).toBe(query);
    await startApp();
    await finishLoading(allFiles);
    expect(window.location.search).toBe(query);
    slide("#cutoff-slider", 45);
    expect(kept()).toBe(query.replace("?", "?cutoff=45&"));
  });

  it("is kept whole when the areas' costs can't be worked out", async () => {
    keep("?sort=total&a=victoria");
    await startApp();
    await finishLoading(allFiles);
    await finishMap("wasm", false, 3);
    const { requestId } = requests.find(
      ({ type }) => type === "AREA_TRAVEL",
    ) as { requestId: number };
    reply({ type: "ERROR", requestId, message: "Old engine" });
    await vi.waitFor(() => expect(window.location.search).toBe("?a=victoria"));
    slide("#cutoff-slider", 45);
    expect(kept()).toBe("?sort=total&a=victoria");
  });

  it("is kept whole when a saved search needs a missing file", async () => {
    keep("?a=victoria");
    window.localStorage.setItem(
      "lcm.savedSearches.v1",
      JSON.stringify([
        { id: "1", name: "Quiet", query: "?maxCrime=60&a=soho", savedAt: 1 },
      ]),
    );
    await startApp();
    await finishLoading({ ...allFiles, hasCrime: false });
    el(".saved-searches-item__apply").click();
    expect(window.location.search).toBe("?a=soho");
    expect(kept()).toBe("?a=victoria");
  });

  it("remembers a choice made after Start again without a file", async () => {
    keep("?maxCrime=60&a=victoria");
    await startApp();
    await finishLoading({ ...allFiles, hasCrime: false });
    press("Start again");
    button("Bank").click();
    expect(kept()).toBe("?a=bank_monument");
  });

  it("still follows changes after a reload, whatever another tab keeps", async () => {
    keep("?cutoff=45&a=bank_monument");
    await startApp();
    keep("?a=victoria");
    await startApp(window.location.href, true);
    slide("#cutoff-slider", 50);
    expect(kept()).toBe("?cutoff=50&a=bank_monument");
  });

  it.each([
    ["keeps another tab's newer search", "?cutoff=45&a=victoria"],
    ["stays forgotten after another tab's Reset", undefined],
  ])("%s when an old tab is reloaded", async (_, newer) => {
    keep("?a=bank_monument");
    await startApp();
    if (newer) keep(newer);
    else window.localStorage.removeItem(LAST_SEARCH_STORAGE_KEY);
    await startApp(window.location.href, true);
    await finishLoading(allFiles);
    await finishMap("wasm");
    expect(asked()).toContain("Bank");
    expect(kept()).toBe(newer);
    slide("#cutoff-slider", 50);
    expect(kept()).toBe("?cutoff=50&a=bank_monument");
  });

  const pressOver = (name: string) =>
    [...document.querySelectorAll<HTMLElement>(".load-failed button, .map-notice button")]
      .find(({ textContent }) => textContent === name)!
      .click();
  const showExample = async () => {
    pressOver("See an example with made-up figures");
    await vi.waitFor(() => expect(asked()).not.toHaveLength(0));
  };

  it.each<[string, string, string | undefined]>([
    ["the last search", "/", "?access=walk,drive&a=victoria"],
    ["a link", "/?cutoff=30&a=soho", "?cutoff=45&a=victoria"],
    ["a first visit", "/", undefined],
  ])("is kept when the map fails on %s, whatever is tried next", async (_, url, query) => {
    if (query) keep(query);
    await startApp(url);
    const address = window.location.search;
    const unchanged = () =>
      expect([kept(), window.location.search]).toEqual([query, address]);
    await failLoading();
    // Nothing behind the card may change them either.
    slide("#cutoff-slider", 55);
    unchanged();
    // Reloading does nothing in these tests, so this checks what it would read.
    pressOver("Try again");
    unchanged();
    await showExample();
    await finishMap("demo");
    unchanged();
    slide("#cutoff-slider", 50);
    chooseOffice("Bank");
    unchanged();
    el(".header-action-btn--reset").click();
    chooseOffice("Canary Wharf");
    unchanged();
    pressOver("Try the real map");
    unchanged();

    requests = [];
    await startApp(window.location.href, true);
    await finishLoading(allFiles);
    if (!query) return expect(screen().open).toBe(true);
    expect(window.location.search).toBe(address);
    if (url !== "/") return;
    slide("#cutoff-slider", 45);
    expect(kept()).toBe(query.replace("?", "?cutoff=45&"));
  });

  it("shows beside what the map lacks", async () => {
    keep("?a=victoria");
    await startApp();
    await finishLoading(allFiles);
    await finishMap("wasm");
    reply({ type: "BUSES_READY", available: false });
    const shown = [...el(".map-top-pills").querySelectorAll(".map-notice, .last-search")];
    expect(shown.map(({ textContent }) => textContent)).toEqual([
      "Buses didn't loadTry again",
      "Your last searchStart again\u00d7",
    ]);
  });

  it("is kept when an example is opened, until its workplace changes", async () => {
    keep("?rent=1500&a=soho");
    await startApp();
    el(".about-btn").click();
    el(".welcome-guide__example").click();
    expect(window.location.search).toBe("?cutoff=45&a=bank_monument");
    slide("#cutoff-slider", 50);
    expect(kept()).toBe("?rent=1500&a=soho");
    chooseOffice("Victoria");
    expect(kept()).toBe("?cutoff=50&a=victoria");
  });

  it("can be forgotten when every setting is at its default", async () => {
    const reset = () => el<HTMLButtonElement>(".header-action-btn--reset");
    await startApp();
    button("King's Cross").click();
    button("Show the map").click();
    expect(reset().disabled).toBe(false);
    reset().click();
    expect(reset().disabled).toBe(true);
    expect(kept()).toBeUndefined();

    keep("?cutoff=45&a=bank_monument");
    await startApp();
    press("Start again");
    button("Just show me the map").click();
    expect(reset().disabled).toBe(false);
    reset().click();
    expect(reset().disabled).toBe(true);
    expect(kept()).toBeUndefined();
  });

  it.each(["farringdon", "bank", "soho_mayfair"])("still opens the old preset %s", async (id) => {
    keep(`?cutoff=45&a=${id}`);
    await startApp();
    expect(screen()).toBeNull();
    expect(line()).not.toBeNull();
  });

  it("still follows changes after a reload", async () => {
    keep("?cutoff=45&a=bank_monument");
    await startApp();
    await startApp(window.location.href);
    expect(line()).toBeNull();
    slide("#cutoff-slider", 50);
    expect(kept()).toBe("?cutoff=50&a=bank_monument");
  });

  it("is kept after Start again until a workplace is chosen", async () => {
    keep("?cutoff=45&a=bank_monument");
    await startApp();
    press("Start again");
    expect(line()).toBeNull();
    expect(screen().open).toBe(true);
    expect(el<HTMLInputElement>("#cutoff-slider").value).toBe("60");
    slide("#cutoff-slider", 50);
    expect(kept()).toBe("?cutoff=45&a=bank_monument");
    button("Canary Wharf").click();
    expect(kept()).toBe("?cutoff=50&a=canary_wharf");
  });

  it("is forgotten by Reset", async () => {
    keep("?cutoff=45&a=bank_monument");
    await startApp();
    el(".header-action-btn--reset").click();
    expect(window.location.search).toBe("");
    await startApp();
    expect(screen().open).toBe(true);
  });

  it.each([
    "{",
    "null",
    '"?a=bank_monument"',
    '{"query":5}',
    '{"query":"?cutoff=45"}',
    '{"query":"?a=closed_station"}',
    '{"query":"?a=bank_monument&couple=1&b=closed_station"}',
  ])("asks again when the browser holds %s", async (stored) => {
    window.localStorage.setItem(LAST_SEARCH_STORAGE_KEY, stored);
    await startApp();
    expect(screen().open).toBe(true);
    expect(window.location.search).toBe("");
  });

  it("asks each time when storage is blocked", async () => {
    const fail = () => {
      throw new DOMException("Blocked", "SecurityError");
    };
    vi.stubGlobal("localStorage", {
      getItem: fail,
      setItem: fail,
      removeItem: fail,
    });
    await startApp();
    button("Bank").click();
    button("Show the map").click();
    expect(window.location.search).toBe("?a=bank_monument");
    el(".header-action-btn--reset").click();
    expect(window.location.search).toBe("");
  });
});
