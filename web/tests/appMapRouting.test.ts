// @vitest-environment jsdom
import {
  addLayer,
  bootstrapDemoApp,
  chooseTrip,
  cleanupAppHarness,
  clickMap,
  drawn,
  el,
  engine,
  features,
  h3Index,
  hover,
  listeners,
  next,
  nextExplainIfAsked,
  onceListeners,
  reply,
  requests,
  resetAppHarness,
  route,
  routeLineCalls,
  routeLines,
  routeStopCalls,
  routeStops,
  secondH3Index,
  selectedHexOnMap,
  setClickedH3Index,
  setFilter,
  setLayoutProperty,
  setPaintProperty,
  sourceSetData,
  stubTestWorker,
} from "./appTestHarness";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { getHexFillColorExpression, getHexFillOpacityExpression, UNREACHABLE_FILL } from "../src/map/hexLayer";
import { CommuteMapController, buildRouteOverlayGeoJson } from "../src/map/mapController";
import { getOfficeHub, hubToPinInput } from "../src/worker/types";
import { moveSlider } from "./moveSlider";
import { matchWidth } from "./setup";
import {
  chooseOffice,
  pickOnMap,
  removeWorkplace,
  workplaceBox,
} from "./workplaceBoxes";

describe("application routing and map interactions", () => {
  beforeEach(bootstrapDemoApp);
  afterEach(() => cleanupAppHarness());

  it("says what the colours mean, and which kind of day they allow for", async () => {
    const day = el('select[aria-label="Kind of day"]') as HTMLSelectElement;
    const keys = el(".map-key .legend-keys");
    const info = () => el(".map-key .figure-info").getAttribute("aria-description");
    const count = el(".reach-stat__value");
    expect(el(".map-key__title").textContent).toBe("Time to King's Cross");
    expect(day.selectedOptions[0]!.textContent).toBe("Bad day");
    expect(info()).toContain("9 in 10 journeys are quicker.");
    expect(keys.textContent).not.toContain("9 in 10 journeys are quicker.");
    // The area takes 34 minutes with no delays, and 55 on a bad day.
    const cutoff = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoff, 45);
    expect(count.textContent).toBe("0");
    const days = [...document.querySelectorAll<HTMLElement>(".horizon-pill")];
    expect(
      days.map((day) => day.closest<HTMLElement>("[data-hint]")!.dataset.hint),
    ).toEqual(["no delays", "P50", "P90"]);
    days[0]!.click();
    expect(count.textContent).toBe("0");
    expect(day.selectedOptions[0]!.textContent).toBe("Scheduled (no delays)");
    // The map keeps its old colours until the new times arrive.
    expect(keys.textContent).toMatch(/Updating\u2026$/);
    expect(info()).not.toContain("timetable");
    await route();
    expect(count.textContent).toBe("1");
    expect(info()).toContain("Times come from the timetable.");
    expect(keys.textContent).not.toContain("Updating");
    day.value = "p50";
    day.dispatchEvent(new Event("change", { bubbles: true }));
    expect(window.location.search).toBe("?mode=p50&cutoff=45");
    await route();
    expect(info()).toContain("Half of journeys are quicker.");
    chooseTrip("evening");
    expect(keys.textContent).toMatch(/Updating\u2026$/);
    await route();
    // The day is about times, so leave it out when the colours are not.
    el('[data-overlay-mode="rent"]').click();
    expect(day.hidden).toBe(true);
    expect(info()).not.toContain("journeys");
  });

  it("says how to see an area's details until someone has", async () => {
    const line = el(".map-key__line");
    const hint = "Choose any area on the map to see its details.";
    expect(line.textContent).toBe(hint);
    // Tapping the map sets the workplace now, so the hint would be wrong.
    pickOnMap();
    expect(line.hidden).toBe(true);
    pickOnMap();
    expect(line.hidden).toBe(false);

    clickMap();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(line.hidden).toBe(true);
    expect(window.localStorage.getItem("lcm.areaOpened.v1")).not.toBeNull();
  });

  it("keeps saying that figures are made up, whatever the map is doing", async () => {
    const notice = () => el(".map-notice")?.textContent;
    expect(notice()).toBe("Made-up figures");
    chooseTrip("evening");
    expect(notice()).toBe("Made-up figures");
    await route();
    expect(notice()).toBe("Made-up figures");
    chooseTrip("morning");
    await route("wasm");
    expect(notice()).toBeUndefined();
  });

  it("neither checks an example's figures nor links them to real homes", async () => {
    clickMap();
    const q = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB),
    });
    expect(el(".area-answer__commute").textContent).toContain("min");
    expect(el(".verdict-badge")).toBeNull();
    expect(el(".area-answer__limits")).toBeNull();
    expect(el(".inspector-listings")).toBeNull();
    el(".inspector-card__compare").click();
    el(".comparison-toggle").click();
    expect(el(".comparison-tray").textContent).not.toContain("Rightmove");
  });

  it("draws the hexes once when the basemap never finishes loading", () => {
    expect(addLayer).toHaveBeenCalledTimes(12);
    expect(features()[0]?.h3Index).toBe(h3Index);
    listeners.get("load")?.({});
    expect(addLayer).toHaveBeenCalledTimes(12);
  });

  it("hovers hexes without filter updates, caches tooltip layout, and keeps click selection", () => {
    const addedLayerIds = addLayer.mock.calls.map(
      ([layer]) => (layer as { id?: string }).id,
    );
    expect(addedLayerIds).not.toContain("commute-hexes-hover");
    expect(addedLayerIds).toContain("commute-hexes-selected");

    setFilter.mockClear();

    const mapEl = el("#map");
    Object.defineProperty(mapEl, "clientWidth", {
      configurable: true,
      value: 800,
    });

    const tooltip = el(".map-tooltip");
    const offsetWidthSpy = vi.fn(() => 180);
    const offsetHeightSpy = vi.fn(() => 28);
    Object.defineProperty(tooltip, "offsetWidth", {
      configurable: true,
      get: offsetWidthSpy,
    });
    Object.defineProperty(tooltip, "offsetHeight", {
      configurable: true,
      get: offsetHeightSpy,
    });

    const firstProps = {
      h3Index,
      bestStationName: "Barking",
      walkMins: 6,
      accessMode: "walk" as const,
      activeMins: 28,
      medianRentGbp: 1850,
      medianPriceKGbp: 450,
    };
    const secondProps = {
      h3Index: secondH3Index,
      bestStationName: "Stratford Bus Station (Bus)",
      walkMins: 4,
      accessMode: "walk" as const,
      activeMins: 19,
      medianRentGbp: 2200,
      medianPriceKGbp: 520,
    };

    hover({ x: 100, y: 200 }, firstProps);
    expect(tooltip.hidden).toBe(false);
    expect(document.body.style.cursor).toBe("pointer");
    expect(tooltip.textContent).toBe(
      "Barking\nStation: 6 min walk\n28 min \u00b7 Rent (1-bed) \u00a31,850/mo \u00b7 Sale \u00a3450k",
    );
    expect(tooltip.style.transform).toMatch(/^translate3d\(114px, 164px, 0(px)?\)$/);
    expect(offsetWidthSpy).toHaveBeenCalledTimes(1);
    expect(offsetHeightSpy).toHaveBeenCalledTimes(1);

    // Moving within the same hex updates position without re-measuring layout.
    hover({ x: 112, y: 215 }, firstProps);
    expect(tooltip.style.transform).toMatch(/^translate3d\(126px, 179px, 0(px)?\)$/);
    expect(offsetWidthSpy).toHaveBeenCalledTimes(1);
    expect(offsetHeightSpy).toHaveBeenCalledTimes(1);

    // Moving onto a different hex updates the tooltip text and refreshes cached size.
    hover({ x: 140, y: 240 }, secondProps);
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toBe(
      "Stratford Bus Station\nBus stop: 4 min walk\n19 min \u00b7 Rent (1-bed) \u00a32,200/mo \u00b7 Sale \u00a3520k",
    );
    expect(offsetWidthSpy).toHaveBeenCalledTimes(2);
    expect(offsetHeightSpy).toHaveBeenCalledTimes(2);
    expect(setFilter).not.toHaveBeenCalled();

    // Leaving the hex layer hides the tooltip and resets cached text.
    listeners.get("mouseleave")!({});
    expect(tooltip.hidden).toBe(true);
    expect(document.body.style.cursor).toBe("");

    // Re-entering the last hovered hex re-displays and re-measures cleanly.
    hover({ x: 150, y: 250 }, secondProps);
    expect(tooltip.hidden).toBe(false);
    expect(document.body.style.cursor).toBe("pointer");
    expect(offsetWidthSpy).toHaveBeenCalledTimes(3);
    expect(offsetHeightSpy).toHaveBeenCalledTimes(3);

    // Updating hex data while hovering hides the tooltip and resets the cursor.
    const cutoff = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoff, 45);
    expect(tooltip.hidden).toBe(true);
    expect(document.body.style.cursor).toBe("");

    // Hovering again then entering pin-drop mode hides the tooltip and shows crosshair.
    hover({ x: 150, y: 250 }, secondProps);
    expect(tooltip.hidden).toBe(false);
    expect(document.body.style.cursor).toBe("pointer");
    pickOnMap();
    expect(tooltip.hidden).toBe(true);
    expect(document.body.style.cursor).toBe("crosshair");

    // Exit pin-drop mode so click selection runs in inspect mode and cursor resets.
    pickOnMap();
    expect(document.body.style.cursor).toBe("");

    // Clicking a hex updates the 1-feature selected polygon source without setFilter.
    clickMap();
    expect(selectedHexOnMap()).toBe(h3Index);
    expect(setFilter).not.toHaveBeenCalled();
  });

  it("applies pending data on style load and wires the overlay and mobile sheet", () => {
    expect(addLayer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "commute-hexes-fill",
        source: "commute-hexes",
      }),
    );
    expect(features()[0]?.h3Index).toBe(h3Index);
    expect(document.querySelector(".control-panel__subtitle")).toBeNull();
    expect(el(".header-meta-row").hidden).toBe(true);
    expect(el(".map-pin__label").textContent).toBe("King's Cross");
    expect(workplaceBox("B")).toBeNull();
    expect(el(".legend-keys").textContent).toBe("No route in time");
    const expected = document.createElement("span");
    expected.style.backgroundColor = UNREACHABLE_FILL.color;
    expected.style.opacity = String(UNREACHABLE_FILL.opacity);
    const swatch = el(".legend-key__swatch").style;
    expect(swatch.backgroundColor).toBe(expected.style.backgroundColor);
    expect(swatch.opacity).toBe(expected.style.opacity);
    const rent = el("#rent-slider") as HTMLInputElement;
    for (const [value, legend] of [
      [1900, "No route in timeFits"],
      [4000, "No route in time"],
    ] as const) {
      moveSlider(rent, value);
      expect(el(".legend-keys").textContent).toBe(legend);
    }
    const toggle = el(".control-panel__mobile-toggle");
    toggle.click();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(true);
    el('.map-key__colours button[data-overlay-mode="rent"]').click();
    expect(setPaintProperty).toHaveBeenCalledWith(
      "commute-hexes-fill",
      "fill-color",
      expect.any(Array),
    );
    expect(el(".legend-keys").textContent).toBe("No route in timeNo rent figure");
    toggle.click();
  });

  it("dismisses the inspector by button or Escape and ignores late explanations", async () => {
    for (const [asked, action] of ["button", "escape", "late"].entries()) {
      if (asked > 0) {
        // A fresh kind of day makes the area a fresh question again, so that
        // every round still has an explanation on its way.
        document
          .querySelectorAll<HTMLElement>(".horizon-pill")
          [asked === 1 ? 1 : 2]!.click();
        await route();
      }
      clickMap();
      const q = next("EXPLAIN_HEX");
      const escape = () =>
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      if (action === "late") escape();
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: q.requestId,
        explanation: engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB),
      });
      if (action !== "late") {
        expect(el("#inspector-card").hidden).toBe(false);
        if (action === "button") el(".inspector-card__close").click();
        else escape();
      }
      expect(el("#inspector-card").hidden).toBe(true);
      expect(selectedHexOnMap()).toBe("");
    }
  });

  it("invalidates old results, reports a failed drop and recovers with the latest pin", async () => {
    clickMap();
    const q = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB),
    });
    pickOnMap();
    clickMap();
    const { payload } = next("COMPUTE_ISOCHRONE");
    expect(payload.pinA).toMatchObject({ lat: 51.47, lng: -0.454 });
    // Keep old areas drawn while loading rather than blanking in an extra pass.
    expect(features()).toHaveLength(1);
    expect(workplaceBox()!.value).toBe("Pinned location (51.470, -0.454)");
    // The old details wait, marked as out of date, and go if it fails.
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#inspector-card").getAttribute("aria-busy")).toBe("true");
    await reply({
      type: "ERROR",
      requestId: payload.requestId,
      message: "Outside coverage",
    });
    expect(features()).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(true);
    expect(el('[role="alert"]').textContent).toBe("Outside coverage");
    expect(el(".reach-stat__value").textContent).toBe("\u2014");
    expect(el(".pill--status").hidden).toBe(false);
    expect(el(".pill--status").textContent).toBe("Routing failed");
    expect(el("#control-panel").textContent).not.toMatch(/\bms\b/);
    clickMap();
    expect(requests).toHaveLength(0);
    chooseOffice("Bank");
    const stale = next("COMPUTE_ISOCHRONE");
    chooseOffice("Liverpool Street");
    await route();
    await reply({
      type: "ERROR",
      requestId: stale.payload.requestId,
      message: "Stale failure",
    });
    expect(features()).toHaveLength(1);
    expect(el('[role="alert"]').hidden).toBe(true);
    expect(el(".pill--status").hidden).toBe(true);
    expect(el(".pill--status").textContent).toBe("");
    expect(workplaceBox()!.value).toBe("Liverpool Street");
  });

  it("updates areas once on workplace change without a blanking pass", async () => {
    expect(features()).toHaveLength(1);
    drawn.length = 0;

    chooseOffice("Bank");
    // Keep old areas drawn while the new isochrone computes, but ignore clicks.
    expect(drawn).toHaveLength(0);
    clickMap();
    expect(requests.filter(({ type }) => type === "EXPLAIN_HEX")).toHaveLength(
      0,
    );

    await route();
    expect(drawn).toHaveLength(1);
    expect(features()).toHaveLength(1);
  });

  it("ignores stale hex clicks while loading without collapsing Top areas or sheets", async () => {
    vi.stubGlobal("matchMedia", (query: string) => matchWidth(query, 1100));
    const shortlistToggle = el(".shortlist-toggle");
    const shortlistDrawer = el("#shortlist-drawer");

    shortlistToggle.click();
    expect(shortlistDrawer.hidden).toBe(false);
    expect(shortlistToggle.getAttribute("aria-expanded")).toBe("true");

    chooseOffice("Bank");
    expect(features()).toHaveLength(1);

    // Clicking a stale hex while loading must not trigger makeWayForDetails.
    clickMap();
    expect(shortlistDrawer.hidden).toBe(false);
    expect(shortlistToggle.getAttribute("aria-expanded")).toBe("true");
    expect(requests.filter(({ type }) => type === "EXPLAIN_HEX")).toHaveLength(
      0,
    );

    // Open the mobile filter sheet while loading and verify stale clicks leave it open.
    const mobileToggle = el(".control-panel__mobile-toggle");
    mobileToggle.click();
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(true);
    clickMap();
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(true);

    // Once the search finishes, clicking a hex closes the sheet and explains the area.
    await route();
    clickMap();
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(false);
    expect(requests.filter(({ type }) => type === "EXPLAIN_HEX")).toHaveLength(
      1,
    );
  });

  it("hides hover tooltips on new search and ignores stale hex hover while loading", async () => {
    const tooltip = el(".map-tooltip");
    const props = {
      h3Index,
      bestStationName: "Barking",
      walkMins: 6,
      accessMode: "walk" as const,
      activeMins: 28,
      medianRentGbp: 1850,
      medianPriceKGbp: 450,
    };

    hover({ x: 100, y: 200 }, props);
    expect(tooltip.hidden).toBe(false);
    expect(document.body.style.cursor).toBe("pointer");

    // Starting a new search hides the open tooltip and resets the cursor.
    chooseOffice("Bank");
    expect(tooltip.hidden).toBe(true);
    expect(document.body.style.cursor).toBe("");

    // Moving over stale hexes while loading must not show a stale tooltip or pointer.
    hover({ x: 120, y: 220 }, props);
    expect(tooltip.hidden).toBe(true);
    expect(document.body.style.cursor).toBe("");

    // Hover resumes once the new areas finish loading.
    await route();
    hover({ x: 120, y: 220 }, props);
    expect(tooltip.hidden).toBe(false);
    expect(document.body.style.cursor).toBe("pointer");
  });

  it("clears stale areas when a workplace search fails or finds no areas", async () => {
    expect(features()).toHaveLength(1);
    drawn.length = 0;

    chooseOffice("Bank");
    const failed = next("COMPUTE_ISOCHRONE");
    expect(drawn).toHaveLength(0);
    await reply({
      type: "ERROR",
      requestId: failed.payload.requestId,
      message: "Worker error",
    });
    expect(drawn).toHaveLength(1);
    expect(features()).toHaveLength(0);

    // Recover with valid areas, then clear when a search returns empty cells.
    chooseOffice("Liverpool Street");
    await route();
    expect(features()).toHaveLength(1);
    drawn.length = 0;

    chooseOffice("Victoria");
    const empty = next("COMPUTE_ISOCHRONE");
    expect(drawn).toHaveLength(0);
    const result = engine.computeIsochrone(empty.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: { ...result, cells: [] },
    });
    expect(drawn).toHaveLength(1);
    expect(features()).toHaveLength(0);
  });

  it("shows weekday trips home and offers no Saturday trip", async () => {
    const tripSelect = () =>
      el('select[aria-label="Trip"]') as HTMLSelectElement;
    expect(tripSelect().value).toBe("morning");
    expect([...tripSelect().options].map(({ value }) => value)).toEqual([
      "morning",
      "evening",
    ]);
    expect(el(".trip-note").hidden).toBe(true);
    tripSelect().value = "evening";
    tripSelect().dispatchEvent(new Event("change", { bubbles: true }));
    expect(requests[0]).toMatchObject({ payload: { trip: "evening" } });
    await route();
    expect(tripSelect().value).toBe("evening");
    expect(el(".trip-note").textContent).toContain("In the example");
    clickMap();
    const q = next("EXPLAIN_HEX");
    expect(q.trip).toBe("evening");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB),
    });
    expect(el("#inspector-card").textContent).toContain("Weekday Evening");
    expect(el(".leg-item:last-child").textContent).toContain(
      "Walk home from Hatfield",
    );
    expect(
      el(`#${tripSelect().getAttribute("aria-describedby")}`).textContent,
    ).toBe(el(".trip-note").textContent);
    expect(el("#inspector-card").textContent).not.toContain("Sat ");
  });

  it("hides the evening trip note for the WASM engine", async () => {
    const tripSelect = () =>
      el('select[aria-label="Trip"]') as HTMLSelectElement;
    chooseOffice("Bank");
    await route("wasm");
    expect(el(".trip-note").hidden).toBe(true);

    tripSelect().value = "evening";
    tripSelect().dispatchEvent(new Event("change", { bubbles: true }));
    expect(el(".trip-note").hidden).toBe(true);
    await route("wasm");
    expect(tripSelect().value).toBe("evening");
    expect(el(".trip-note").hidden).toBe(true);
    expect(el(".trip-note").textContent).toBe("");
  });

  it("places evening office and home walks on the correct ends of the timeline", async () => {
    chooseTrip("evening");
    await route();
    clickMap();
    const q = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB),
    });
    expect(el(".leg-item:first-child").textContent).toContain(
      "Walk to King's Cross",
    );
    expect(el(".leg-item:last-child").textContent).toContain(
      "Walk home from Hatfield",
    );
    expect(el(".inspector-card__meta").textContent).toContain("walk home");
    expect(el(".inspector-housing").textContent).toContain(
      "Illustrative 1-Bed Rent",
    );
    expect(el(".inspector-housing").textContent).toContain(
      "Illustrative Sold Price (all types)",
    );
    const card = el("#inspector-card").textContent!;
    expect(
      el('[data-section="reliability"] .fold__info').getAttribute(
        "aria-description",
      ),
    ).toContain(
      "Delay, housing and crime figures are made up for this example.",
    );
    expect(card).not.toMatch(
      /empirical|historical|observed|measured|HSP|EJT|service-level|line-level/i,
    );
  });

  it("omits unknown station metadata and displays missing rent and price independently", async () => {
    const housing = {
      medianRentGbp: 0,
      medianRent1BedGbp: 0,
      medianRent2BedGbp: 0,
      medianRent3BedGbp: 0,
      medianPriceKGbp: 0,
    };
    hover({ x: 200, y: 300 }, { h3Index, activeMins: 25, ...housing });
    expect(el(".map-tooltip").textContent).toBe(
      "25 min \u00b7 Rent (1-bed) No data \u00b7 Sale No data",
    );
    clickMap();
    const q = next("EXPLAIN_HEX");
    const explanation = engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: { ...explanation, ...housing, medianPriceKGbp: 453 },
    });
    expect(el(".housing-metric:first-child strong").textContent).toBe(
      "No data",
    );
    expect(el(".housing-metric:last-child strong").textContent).toBe(
      "\u00a3453k",
    );
  });

  it("formats sold prices of GBP 1M or more in millions in the tooltip and inspector", async () => {
    const housing = {
      medianRentGbp: 2400,
      medianRent1BedGbp: 2400,
      medianRent2BedGbp: 3100,
      medianRent3BedGbp: 4200,
      medianPriceKGbp: 1050,
    };
    hover({ x: 200, y: 300 }, { h3Index, activeMins: 25, ...housing });
    expect(el(".map-tooltip").textContent).toBe(
      "25 min \u00b7 Rent (1-bed) \u00a32,400/mo \u00b7 Sale \u00a31.05M",
    );
    clickMap();
    const q = next("EXPLAIN_HEX");
    const explanation = engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: { ...explanation, ...housing },
    });
    expect(el(".housing-metric:first-child strong").textContent).toBe(
      "\u00a32,400/mo",
    );
    expect(el(".housing-metric:last-child strong").textContent).toBe(
      "\u00a31.05M",
    );
  });

  it("rounds the P90 tail to at most one decimal place", async () => {
    clickMap();
    const q = next("EXPLAIN_HEX");
    const explanation = engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB);
    const leg = explanation.legs[0]!;
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: {
        ...explanation,
        legs: [170, 120].map((s) => ({ ...leg, p90DelayMins: s / 60 })),
      },
    });
    const tails = [...document.querySelectorAll(".leg-item__metrics")].map(
      (metrics) => metrics.textContent?.split(" \u00b7 ")[1],
    );
    expect(tails).toEqual(["2.8 min late on a bad day (P90)", "2 min late on a bad day (P90)"]);
  });

  it("shows partner controls and marker only in couple mode", async () => {
    for (const enabled of [true, false]) {
      if (enabled) chooseOffice("Canary Wharf", "B");
      else removeWorkplace("B");
      expect(workplaceBox("B") === null).toBe(!enabled);
      expect(Boolean(el(".map-pin--b"))).toBe(enabled);
      await route();
      expect(features()[0]?.pinBMins === -1).toBe(!enabled);
    }
  });

  it("updates and clears route overlay sources across inspection lifecycle", async () => {
    const emptyCollection = { type: "FeatureCollection", features: [] };

    const inspectActiveHex = async () => {
      clickMap();
      const q = nextExplainIfAsked();
      if (q) {
        await reply({
          type: "EXPLAIN_RESULT",
          requestId: q.requestId,
          explanation: engine.explainHex(
            q.h3Index,
            q.mode,
            q.trip,
            q.pinA,
            q.pinB,
          ),
        });
      }
      expect(routeLines()?.features.length).toBeGreaterThan(0);
      expect(routeStops()?.features.length).toBeGreaterThan(0);
    };

    // EXPLAIN_RESULT populates both route sources independently of commute-hexes.
    await inspectActiveHex();
    expect(features()).toHaveLength(1);
    expect(features()[0]?.h3Index).toBe(h3Index);

    // Inspector close clears both route sources.
    let lineCount = routeLineCalls().length;
    let stopCount = routeStopCalls().length;
    el(".inspector-card__close").click();
    expect(routeLineCalls()).toHaveLength(lineCount + 1);
    expect(routeStopCalls()).toHaveLength(stopCount + 1);
    expect(routeLines()).toEqual(emptyCollection);
    expect(routeStops()).toEqual(emptyCollection);

    // Escape clears both route sources.
    await inspectActiveHex();
    lineCount = routeLineCalls().length;
    stopCount = routeStopCalls().length;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(routeLineCalls()).toHaveLength(lineCount + 1);
    expect(routeStopCalls()).toHaveLength(stopCount + 1);
    expect(routeLines()).toEqual(emptyCollection);
    expect(routeStops()).toEqual(emptyCollection);

    // Recompute start clears both route sources before ISOCHRONE_RESULT arrives.
    await inspectActiveHex();
    lineCount = routeLineCalls().length;
    stopCount = routeStopCalls().length;
    chooseOffice("Liverpool Street");
    expect(routeLineCalls()).toHaveLength(lineCount + 1);
    expect(routeStopCalls()).toHaveLength(stopCount + 1);
    expect(routeLines()).toEqual(emptyCollection);
    expect(routeStops()).toEqual(emptyCollection);

    // Finish recompute with two available hexes and re-explain the selected hex.
    await route("demo", [h3Index, secondH3Index]);
    const refreshed = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refreshed.requestId,
      explanation: engine.explainHex(
        refreshed.h3Index,
        refreshed.mode,
        refreshed.trip,
        refreshed.pinA,
        refreshed.pinB,
      ),
    });
    expect(routeLines()?.features.length).toBeGreaterThan(0);
    expect(routeStops()?.features.length).toBeGreaterThan(0);

    // New hex click clears both route sources immediately while EXPLAIN_HEX is in flight.
    lineCount = routeLineCalls().length;
    stopCount = routeStopCalls().length;
    setClickedH3Index(secondH3Index);
    clickMap();
    expect(routeLineCalls()).toHaveLength(lineCount + 1);
    expect(routeStopCalls()).toHaveLength(stopCount + 1);
    expect(routeLines()).toEqual(emptyCollection);
    expect(routeStops()).toEqual(emptyCollection);

    // EXPLAIN_HEX ERROR pushes empty FeatureCollections to both route sources.
    const failedExplain = next("EXPLAIN_HEX");
    expect(failedExplain.h3Index).toBe(secondH3Index);
    lineCount = routeLineCalls().length;
    stopCount = routeStopCalls().length;
    await reply({
      type: "ERROR",
      requestId: failedExplain.requestId,
      message: "Route details unavailable",
    });
    expect(routeLineCalls()).toHaveLength(lineCount + 1);
    expect(routeStopCalls()).toHaveLength(stopCount + 1);
    expect(routeLines()).toEqual(emptyCollection);
    expect(routeStops()).toEqual(emptyCollection);
    expect(el('[role="alert"]').textContent).toBe("Route details unavailable");
    expect(selectedHexOnMap()).toBe("");
  });
});

describe("CommuteMapController route overlay queuing", () => {
  beforeEach(() => {
    listeners.clear();
    addLayer.mockClear();
    sourceSetData.clear();
    drawn.length = 0;
    setFilter.mockClear();
    setPaintProperty.mockClear();
    document.body.innerHTML = '<div id="map"></div>';
  });

  it("replays a queued route overlay to both route sources when style.load fires", () => {
    const controller = new CommuteMapController(el("#map"), undefined, {
      onHexClick: vi.fn(),
      onPinDropped: vi.fn(),
    });
    const explanation = engine.explainHex(
      h3Index,
      "p50",
      "morning",
      hubToPinInput(getOfficeHub("kings_cross")),
      null,
    );

    // Queue before style.load; neither route source should be updated yet.
    controller.setRouteOverlay(explanation);
    expect(routeLineCalls()).toHaveLength(0);
    expect(routeStopCalls()).toHaveLength(0);

    // Once style.load runs, both route sources receive the queued overlay.
    listeners.get("style.load")!({});
    const expected = buildRouteOverlayGeoJson(explanation);
    expect(expected.lines.features.length).toBeGreaterThan(0);
    expect(expected.stops.features.length).toBeGreaterThan(0);
    expect(routeLineCalls()).toHaveLength(1);
    expect(routeStopCalls()).toHaveLength(1);
    expect(routeLines()).toEqual(expected.lines);
    expect(routeStops()).toEqual(expected.stops);

    controller.dispose();
  });
});

describe("map overlays integration", () => {
  beforeEach(() => resetAppHarness());
  afterEach(() => cleanupAppHarness());

  it("switches to Crime overlay, updates map paint and hover tooltip, and syncs ?overlay=crime", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    setPaintProperty.mockClear();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      hasCycles: true,
      hasBuses: false,
      hasCrime: true,
    });
    await route();
    listeners.get("style.load")?.({});

    const crimeBtn = el(
      '.map-key__colours button[data-overlay-mode="crime"]',
    ) as HTMLButtonElement;
    expect(crimeBtn.disabled).toBe(false);

    crimeBtn.click();
    expect(window.location.search).toBe("?overlay=crime");
    expect(setPaintProperty).toHaveBeenCalledWith(
      "commute-hexes-fill",
      "fill-color",
      getHexFillColorExpression("crime"),
    );
    expect(setPaintProperty).toHaveBeenCalledWith(
      "commute-hexes-fill",
      "fill-opacity",
      getHexFillOpacityExpression("crime"),
    );
    expect(el(".legend-keys").textContent).toBe("No route in timeNo crime figure");

    const tooltip = el(".map-tooltip");
    hover({ x: 100, y: 200 }, {
      h3Index,
      bestStationName: "Barking",
      walkMins: 6,
      accessMode: "walk" as const,
      activeMins: 28,
      medianRentGbp: 1850,
      medianPriceKGbp: 450,
      crimeRatePer1k: 54.2,
    });
    expect(tooltip.textContent).toBe(
      "Barking\nStation: 6 min walk\nCrime 54.2/1k \u00b7 28 min \u00b7 Rent (1-bed) \u00a31,850/mo \u00b7 Sale \u00a3450k",
    );

    hover({ x: 120, y: 210 }, {
      h3Index,
      bestStationName: "Barking",
      walkMins: 6,
      accessMode: "walk" as const,
      activeMins: 28,
      medianRentGbp: 1850,
      medianPriceKGbp: 450,
      crimeRatePer1k: 0,
    });
    expect(tooltip.textContent).toBe(
      "Barking\nStation: 6 min walk\nCrime No data \u00b7 28 min \u00b7 Rent (1-bed) \u00a31,850/mo \u00b7 Sale \u00a3450k",
    );
  });

  it("falls back overlayMode from crime to commute and disables Crime button when INIT_READY reports hasCrime: false", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    setPaintProperty.mockClear();
    window.history.replaceState(null, "", "/?overlay=crime");
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: false,
      hasCrime: false,
    });

    expect(window.location.search).toBe("?a=kings_cross");
    const crimeBtn = el(
      '.map-key__colours button[data-overlay-mode="crime"]',
    ) as HTMLButtonElement;
    const commuteBtn = el(
      '.map-key__colours button[data-overlay-mode="commute"]',
    ) as HTMLButtonElement;
    expect(crimeBtn.disabled).toBe(true);
    expect(crimeBtn.title).toBe("Crime data unavailable in this snapshot");
    expect(commuteBtn.classList.contains("is-active")).toBe(true);
    expect(setPaintProperty).toHaveBeenCalledWith(
      "commute-hexes-fill",
      "fill-color",
      getHexFillColorExpression("commute"),
    );
  });

  it("wires Tube & DLR line overlay and Fragility overlay end-to-end across URL state, map layers, mobile chips, and Reset", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    addLayer.mockClear();
    sourceSetData.clear();
    drawn.length = 0;
    setPaintProperty.mockClear();
    setLayoutProperty.mockClear();
    window.history.replaceState(null, "", "/?overlay=fragility&lines=1");

    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    const demoOverlay = engine.getTransitNetwork();
    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      transitNetwork: demoOverlay,
    });
    await route();
    listeners.get("style.load")?.({});

    // Transit network loaded once from INIT_READY and initially visible per ?lines=1.
    expect(addLayer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "transit-network-lines",
        layout: expect.objectContaining({
          visibility: "visible",
        }),
      }),
    );
    expect(
      sourceSetData.get("transit-network-lines")?.mock.calls.at(-1)?.[0],
    ).toEqual(demoOverlay.lines);
    expect(
      sourceSetData.get("transit-network-stations")?.mock.calls.at(-1)?.[0],
    ).toEqual(demoOverlay.stations);

    const linesInput = el(".transit-lines-toggle__input") as HTMLInputElement;
    const moreColours = el(".map-key__more");
    const mobileLinesChip = el(
      '[data-mobile-chip="transit-lines"]',
    ) as HTMLButtonElement;
    const filtersDot = el(
      '[data-mobile-chip="filters"] .mobile-chip__dot',
    );

    expect(linesInput.checked).toBe(true);
    expect(moreColours.classList.contains("is-active")).toBe(true);
    expect(mobileLinesChip.classList.contains("is-active")).toBe(true);
    expect(filtersDot.hidden).toBe(false);
    expect(el(".map-key__title").textContent).toBe(
      "Minutes a bad day adds",
    );

    // Toggling lines off via mobile chip updates URL, checkbox, and MapLibre visibility.
    setLayoutProperty.mockClear();
    mobileLinesChip.click();
    expect(linesInput.checked).toBe(false);
    expect(mobileLinesChip.classList.contains("is-active")).toBe(false);
    expect(window.location.search).toBe("?overlay=fragility");
    expect(setLayoutProperty).toHaveBeenCalledWith(
      "transit-network-lines",
      "visibility",
      "none",
    );

    // Toggling lines back on via the desktop checkbox updates URL, mobile chip, and MapLibre visibility.
    setLayoutProperty.mockClear();
    linesInput.click();
    expect(linesInput.checked).toBe(true);
    expect(mobileLinesChip.classList.contains("is-active")).toBe(true);
    expect(window.location.search).toBe("?overlay=fragility&lines=1");
    expect(setLayoutProperty).toHaveBeenCalledWith(
      "transit-network-lines",
      "visibility",
      "visible",
    );

    // Reset while showTransitLines is true restores both overlayMode and showTransitLines to defaults.
    setLayoutProperty.mockClear();
    el(".header-action-btn--reset").click();
    await route();
    expect(window.location.search).toBe("");
    expect(linesInput.checked).toBe(false);
    expect(mobileLinesChip.classList.contains("is-active")).toBe(false);
    expect(moreColours.classList.contains("is-active")).toBe(false);
    expect(filtersDot.hidden).toBe(true);
    expect(setLayoutProperty).toHaveBeenCalledWith(
      "transit-network-lines",
      "visibility",
      "none",
    );
  });
});
