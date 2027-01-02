// @vitest-environment jsdom
import {
  bootstrapDemoApp,
  cleanupAppHarness,
  clickMap,
  easeTo,
  el,
  engine,
  fitBounds,
  h3Index,
  next,
  nextExplainIfAsked,
  reply,
  requests,
  route,
  routeLines,
  routeStops,
} from "./appTestHarness";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { matchWidth } from "./setup";
import {
  chooseOffice,
  pickOnMap,
  removeWorkplace,
  typeWorkplace,
  workplaceBox,
} from "./workplaceBoxes";

describe("workplace selection, search, and walking speed", () => {
  beforeEach(bootstrapDemoApp);
  afterEach(() => cleanupAppHarness());

  it("uses plain-English workplace labels and toggles the map-pick banner", async () => {
    const sectionTitles = [
      ...document.querySelectorAll(".panel-section__title"),
    ].map((node) => node.textContent);
    expect(sectionTitles.slice(0, 4)).toEqual([
      "Where you work",
      "When you travel",
      "Your limits",
      "Current Home",
    ]);
    expect(el(".what-matters h2").textContent).toBe("What matters to you?");
    expect(sectionTitles).not.toContain("Office Hub & Pins");
    expect(workplaceBox()!.value).toBe("King's Cross");
    // Ways to change it wait until the box is in use.
    const choices = () => el(".work-field__choices")?.textContent;
    expect(choices()).toBeUndefined();
    workplaceBox()!.click();
    expect(choices()).toMatch(/^BankLiverpool Street.*Pick on map$/);

    const banner = el(".map-pick-banner");
    const topBar = el(".mobile-top-chrome");
    expect(banner.hidden).toBe(true);
    // Read out what to do, as the focus stays where it was.
    expect(banner.getAttribute("role")).toBe("status");
    expect(banner.getAttribute("aria-live")).toBe("polite");

    // Arm map pick in single-office mode and cancel with Escape.
    pickOnMap();
    workplaceBox()!.click();
    expect(choices()).toContain("Cancel map pick");
    expect(banner.hidden).toBe(false);
    expect(banner.classList.contains("map-pick-banner--b")).toBe(false);
    expect(topBar.hidden).toBe(true);
    expect(el(".map-pick-banner__text").textContent).toBe(
      "Click anywhere on the map to set your workplace \u00b7 Esc to cancel",
    );

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(banner.hidden).toBe(true);
    expect(topBar.hidden).toBe(false);
    expect(choices()).toContain("Pick on map");

    // Touchscreens have no Escape key, but the Cancel button stays.
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(pointer: coarse)",
    }));
    pickOnMap();
    expect(el(".map-pick-banner__text").textContent).toBe(
      "Tap anywhere on the map to set your workplace",
    );
    el(".map-pick-banner__cancel").click();
    expect(banner.hidden).toBe(true);
    vi.stubGlobal("matchMedia", (query: string) => matchWidth(query, 1920));

    // Name the second workplace, even before it is chosen.
    pickOnMap("B");
    expect(workplaceBox("B")).toBeNull();
    expect(banner.hidden).toBe(false);
    expect(banner.classList.contains("map-pick-banner--b")).toBe(true);
    expect(el(".map-pick-banner__text").textContent).toBe(
      "Click anywhere on the map to set Workplace B \u00b7 Esc to cancel",
    );
    el(".map-pick-banner__cancel").click();
    expect(banner.hidden).toBe(true);
  });

  it("inspects a mapped location, flags an unmapped area, and sets workplace from search", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("SE15%204QN")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 200,
            result: {
              postcode: "SE15 4QN",
              longitude: -0.0688,
              latitude: 51.4712,
              admin_ward: "Peckham",
              admin_district: "Southwark",
            },
          }),
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ type: "FeatureCollection", features: [] }),
      } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    const searchInput = el(
      'input[aria-label="Search location"]',
    ) as HTMLInputElement;

    // 1. Selecting a mapped station from instant local suggestions cancels map pick and opens the inspector.
    pickOnMap();
    expect(el(".map-pick-banner").hidden).toBe(false);
    expect(document.body.style.cursor).toBe("crosshair");
    searchInput.value = "Hatfield";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    const mainBtn = el(".search-result__main");
    expect(mainBtn.textContent).toContain("Hatfield");
    mainBtn.click();

    expect(el(".map-pick-banner").hidden).toBe(true);
    expect(document.body.style.cursor).toBe("");
    expect(easeTo).toHaveBeenLastCalledWith(
      expect.objectContaining({ zoom: 12 }),
    );
    const explain = next("EXPLAIN_HEX");
    expect(explain.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explain.requestId,
      explanation: engine.explainHex(
        explain.h3Index,
        explain.mode,
        explain.trip,
        explain.pinA,
        explain.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el(".search-feedback").hidden).toBe(true);
    expect(routeLines()?.features.length).toBeGreaterThan(0);
    expect(routeStops()?.features.length).toBeGreaterThan(0);
    expect(window.location.search).toBe(`?hex=${h3Index}`);

    // Escape cancels armed map pick first without closing the inspector or route overlay,
    // then closes the inspector, clears the route overlay, and removes hex from the URL.
    pickOnMap();
    expect(el(".map-pick-banner").hidden).toBe(false);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(el(".map-pick-banner").hidden).toBe(true);
    expect(el("#inspector-card").hidden).toBe(false);
    expect(routeLines()?.features.length).toBeGreaterThan(0);
    expect(window.location.search).toBe(`?hex=${h3Index}`);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(el("#inspector-card").hidden).toBe(true);
    expect(routeLines()?.features).toEqual([]);
    expect(routeStops()?.features).toEqual([]);
    expect(window.location.search).toBe("?a=kings_cross");

    // 2. Selecting a postcode outside the loaded hex grid shows an inline note.
    searchInput.value = "SE15 4QN";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);

    el(".search-result__main").click();
    expect(el(".search-feedback").hidden).toBe(false);
    expect(el(".search-feedback").textContent).toBe(
      "SE15 4QN is outside the example's areas.",
    );

    // 3. Choosing a workplace clears any active route overlay, updates pinA, syncs URL, and recomputes.
    clickMap();
    const explainBeforeWorkplace = nextExplainIfAsked();
    if (explainBeforeWorkplace) {
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: explainBeforeWorkplace.requestId,
        explanation: engine.explainHex(
          explainBeforeWorkplace.h3Index,
          explainBeforeWorkplace.mode,
          explainBeforeWorkplace.trip,
          explainBeforeWorkplace.pinA,
          explainBeforeWorkplace.pinB,
        ),
      });
    }
    expect(routeLines()?.features.length).toBeGreaterThan(0);
    expect(routeStops()?.features.length).toBeGreaterThan(0);

    typeWorkplace("SE15 4QN");
    await vi.advanceTimersByTimeAsync(1000);
    el(".work-field .search-result__main").click();

    const { payload } = next("COMPUTE_ISOCHRONE");
    expect(payload.pinA).toMatchObject({
      label: "SE15 4QN",
      lng: -0.0688,
      lat: 51.4712,
    });
    expect(window.location.search).toBe(
      `?a=51.4712,-0.0688&al=SE15%204QN&hex=${h3Index}`,
    );
    expect(routeLines()?.features).toEqual([]);
    expect(routeStops()?.features).toEqual([]);
    expect(easeTo).toHaveBeenLastCalledWith(
      expect.objectContaining({ center: [-0.0688, 51.4712] }),
    );
    vi.useRealTimers();
  });

  it("names an office area's station only if it has another name", () => {
    const caption = () =>
      el(".work-field").parentElement!.querySelector(".snap-caption")
        ?.textContent;
    expect(caption()).toBeUndefined();
    chooseOffice("Soho");
    // Say it before the times arrive, so that nothing below moves.
    expect(caption()).toBe("Via Tottenham Court Road");
    chooseOffice("Bank");
    expect(caption()).toBeUndefined();
  });

  it("sets Workplace B from its own box and keeps both in view", async () => {
    vi.useFakeTimers();
    typeWorkplace("Soho", "B");
    // An empty or unfinished box changes nothing.
    expect(requests).toHaveLength(0);
    expect(window.location.search).toBe("?a=kings_cross");
    el(".work-field--b .search-result__main").click();

    const { payload } = next("COMPUTE_ISOCHRONE");
    expect(payload.pinB).toMatchObject({ label: "Soho", hubId: "soho" });
    expect(window.location.search).toBe("?couple=1&b=soho");
    expect(fitBounds).toHaveBeenCalledOnce();
    expect(workplaceBox("B")!.value).toBe("Soho");

    // While that is still in flight, inspecting a place shows loading feedback.
    const searchInput = el(
      'input[aria-label="Search location"]',
    ) as HTMLInputElement;
    searchInput.value = "Bank";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    el(".control-panel__search .search-result__main").click();
    expect(el(".control-panel__search .search-feedback").textContent).toBe(
      "Still updating commute times. Try again in a moment.",
    );
    expect(requests).toHaveLength(0);
    vi.useRealTimers();
  });

  it("changes a workplace from the keyboard, as often as asked", () => {
    const press = (key: string) =>
      workplaceBox()!.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    workplaceBox()!.focus();
    expect(el(".work-field__choices")).toBeNull();
    press("ArrowDown");
    expect(el(".work-field__choices")).not.toBeNull();
    for (const name of ["Soho", "Bank"]) {
      typeWorkplace(name);
      press("ArrowDown");
      press("ArrowUp");
      press("Enter");
      expect(workplaceBox()!.value).toBe(name);
      expect(el(".work-field .sr-only").textContent).toBe(name);
      expect(next("COMPUTE_ISOCHRONE").payload.pinA.label).toBe(name);
    }
  });

  it("goes back to the workplace in use when its box is left", () => {
    typeWorkplace("moorg");
    expect(workplaceBox()!.value).toBe("moorg");
    workplaceBox()!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(workplaceBox()!.value).toBe("King's Cross");

    typeWorkplace("moorg");
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(workplaceBox()!.value).toBe("King's Cross");

    // An empty second box goes, as nothing was added.
    typeWorkplace("", "B");
    expect(document.activeElement).toBe(workplaceBox("B"));
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(workplaceBox("B")).toBeNull();
    expect(requests).toHaveLength(0);
  });

  it("returns to the workplace's box before its suggestions go", () => {
    const pick = (name: string) => {
      typeWorkplace(name);
      const suggestion = el(".work-field .search-result__main");
      suggestion.focus();
      suggestion.click();
      expect(workplaceBox()!.value).toBe(name);
    };
    pick("Soho");
    expect(document.activeElement).toBe(workplaceBox());
    // A touch screen would open its keyboard over the map.
    Element.prototype.scrollIntoView = () => {};
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) => ({ matches: query === "(pointer: coarse)" }) as MediaQueryList,
    );
    const focus = vi.spyOn(workplaceBox()!, "focus");
    pick("Bank");
    expect(focus).not.toHaveBeenCalled();
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  });

  it("keeps the keyboard's place as the second workplace comes and goes", async () => {
    typeWorkplace("moorg", "B");
    const escape = { key: "Escape", bubbles: true };
    workplaceBox("B")!.dispatchEvent(new KeyboardEvent("keydown", escape));
    expect(workplaceBox("B")).toBeNull();
    expect(document.activeElement).toBe(el(".work-add"));

    typeWorkplace("Soho", "B");
    const box = workplaceBox("B")!;
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await route();
    expect(box.value).toBe("Soho");
    expect(document.activeElement).toBe(box);

    removeWorkplace("B");
    expect(document.activeElement).toBe(el(".work-add"));
  });

  it("scrolls to all of a workplace's suggestions", () => {
    const shown: Element[] = [];
    Element.prototype.scrollIntoView = function () {
      shown.push(this);
    };
    try {
      typeWorkplace("", "B");
      expect(shown.at(-1)).toBe(el(".work-field--b .work-field__choices"));
      typeWorkplace("Clapham", "B");
      expect(shown.at(-1)).toBe(el(".work-field--b .search-results"));
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });

  it("keeps the second workplace when the first is removed", async () => {
    chooseOffice("Bank", "B");
    await route();
    removeWorkplace("A");
    const { payload } = next("COMPUTE_ISOCHRONE");
    expect(payload).toMatchObject({ pinA: { hubId: "bank_monument" }, pinB: null });
    expect(window.location.search).toBe("?a=bank_monument");
    expect(workplaceBox()!.value).toBe("Bank");
    expect(workplaceBox("B")).toBeNull();
  });

  it("closes the search dropdown on Escape from a focused result button without dismissing an open inspector", async () => {
    clickMap();
    const explainReq = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: engine.explainHex(
        explainReq.h3Index,
        explainReq.mode,
        explainReq.trip,
        explainReq.pinA,
        explainReq.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(routeLines()?.features.length).toBeGreaterThan(0);

    const searchInput = el(
      'input[aria-label="Search location"]',
    ) as HTMLInputElement;
    const resultsList = el(".search-results");

    for (const selector of [".search-result__main", ".search-remote-action"]) {
      searchInput.value = "Hatfield";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      expect(resultsList.hidden).toBe(false);

      const resultBtn = el(selector) as HTMLButtonElement;
      resultBtn.focus();
      expect(document.activeElement).toBe(resultBtn);

      resultBtn.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );

      expect(resultsList.hidden).toBe(true);
      expect(document.activeElement).toBe(searchInput);
      expect(el("#inspector-card").hidden).toBe(false);
      expect(routeLines()?.features.length).toBeGreaterThan(0);
    }

    // A follow-up Escape once the dropdown is closed dismisses the inspector.
    searchInput.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(el("#inspector-card").hidden).toBe(true);
    expect(routeLines()?.features).toEqual([]);
  });

  it("sets the walking speed before each search that needs it", async () => {
    const menu = el("#walk-speed-select") as HTMLSelectElement;
    const changed = () => el(".fold--group .fold__value").textContent;
    expect(menu.disabled).toBe(true);
    chooseOffice("Bank");
    await route("wasm");
    expect(menu.disabled).toBe(false);
    expect([...menu.options].map(({ text }) => text)).toEqual([
      "Slower (4.2 km/h)",
      "Normal (4.8 km/h)",
      "Faster (5.5 km/h)",
    ]);

    menu.value = "slower";
    menu.dispatchEvent(new Event("change", { bubbles: true }));
    expect(requests).toMatchObject([
      { type: "SET_WALK_SPEED", walkSpeed: "slower" },
      { type: "COMPUTE_ISOCHRONE" },
    ]);
    requests.shift();
    await route("wasm");
    expect(window.location.search).toContain("speed=slower");
    expect(changed()).toBe("1 changed");

    // Say it once, as the worker keeps it.
    chooseOffice("Liverpool Street");
    await route("wasm");
    el(".header-action-btn--reset").click();
    expect(requests[0]).toEqual({
      type: "SET_WALK_SPEED",
      walkSpeed: "normal",
    });
    requests.shift();
    await route("wasm");
    expect(menu.value).toBe("normal");
    expect(window.location.search).toBe("");
    expect(changed()).toBe("");
  });

  it("adds the walk to an office to each preset, and to no other workplace", async () => {
    const walks = () => [
      ...document.querySelectorAll<HTMLSelectElement>('[id^="office-walk-"]'),
    ];
    const walkLinks = () => [
      ...document.querySelectorAll<HTMLButtonElement>(".office-walk-add"),
    ];
    const choose = (index: number, mins: string) => {
      walks()[index]!.value = mins;
      walks()[index]!.dispatchEvent(new Event("change", { bubbles: true }));
    };
    expect(walks()).toHaveLength(0);
    expect(walkLinks()).toHaveLength(1);
    walkLinks()[0]!.click();
    expect(walks()).toHaveLength(1);
    expect(document.activeElement).toBe(walks()[0]);
    // Start each choice with its number, so typing one finds it.
    expect([...walks()[0]!.options].slice(0, 3).map(({ text }) => text)).toEqual([
      "Not added",
      "1 min",
      "2 min",
    ]);
    expect(walks()[0]!.labels![0]!.textContent).toBe("Walk from station to office");
    expect(walks()[0]!.title).toContain("Times stop at the station");

    choose(0, "6");
    expect(requests[0]).toMatchObject({
      payload: { pinA: { hubId: "kings_cross", officeWalkMins: 6 } },
    });
    await route();
    expect(window.location.search).toBe("?aw=6");
    expect(walks()[0]!.title).toBe("");
    const reset = el(".header-action-btn--reset") as HTMLButtonElement;
    expect(reset.disabled).toBe(false);

    // Choosing the same preset again keeps the walk.
    chooseOffice("King's Cross");
    expect(requests).toHaveLength(0);
    expect(window.location.search).toBe("?aw=6");

    chooseOffice("Canary Wharf", "B");
    await route();
    expect(walkLinks()).toHaveLength(1);
    walkLinks()[0]!.click();
    choose(1, "12");
    await route();
    expect(window.location.search).toBe("?aw=6&couple=1&bw=12");
    expect(walks().map((menu) => menu.getAttribute("aria-label"))).toEqual([
      "Walk from station to office (King's Cross)",
      "Walk from station to office (Canary Wharf)",
    ]);

    // Another preset starts without one, and leaves the other workplace alone.
    chooseOffice("Bank");
    await route();
    expect(window.location.search).toBe("?a=bank_monument&couple=1&bw=12");
    expect(walks().map(({ id, value }) => [id, value])).toEqual([
      ["office-walk-B", "12"],
    ]);
    expect(walkLinks()).toHaveLength(1);

    // A place on the map has its own walk, so it needs no menu or link.
    walkLinks()[0]!.click();
    choose(0, "6");
    await route();
    pickOnMap();
    clickMap();
    expect(next("COMPUTE_ISOCHRONE").payload.pinA).not.toHaveProperty(
      "officeWalkMins",
    );
    expect(walks().map(({ id }) => id)).toEqual(["office-walk-B"]);
    expect(walkLinks()).toHaveLength(0);
    expect(window.location.search).not.toContain("aw=");

    el(".header-action-btn--reset").click();
    await route();
    expect(window.location.search).toBe("");
    expect(walks()).toHaveLength(0);
    expect(walkLinks()).toHaveLength(1);

    // Returning a non-zero walk back to 0 collapses cleanly.
    walkLinks()[0]!.click();
    choose(0, "6");
    await route();
    expect(walks()).toHaveLength(1);
    choose(0, "0");
    await route();
    expect(walks()).toHaveLength(0);
    expect(walkLinks()).toHaveLength(1);

    // Opening at 0 then clicking Reset collapses the walk menu back behind the link.
    chooseOffice("Canary Wharf", "B");
    await route();
    walkLinks()[0]!.click();
    expect(walks().map(({ id, value }) => [id, value])).toEqual([
      ["office-walk-A", "0"],
    ]);
    el(".header-action-btn--reset").click();
    await route();
    expect(walks()).toHaveLength(0);
    expect(walkLinks()).toHaveLength(1);

    // Switching Workplace A from King's Cross to Bank and back keeps walk tucked away.
    walkLinks()[0]!.click();
    expect(walks()).toHaveLength(1);
    chooseOffice("Bank");
    await route();
    expect(walks()).toHaveLength(0);
    chooseOffice("King's Cross");
    await route();
    expect(walks()).toHaveLength(0);
    expect(walkLinks()).toHaveLength(1);
  });
});
