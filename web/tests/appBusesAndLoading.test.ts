// @vitest-environment jsdom
import {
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
  reply,
  requests,
  resetAppHarness,
  route,
  routeLines,
  routeStops,
  secondH3Index,
  selectedHexOnMap,
  setClickedH3Index,
  setFilter,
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
import type { WorkerResponse, SnapshotExtras } from "../src/worker/types";

describe("progressive loading and BUSES_READY refresh", () => {
  beforeEach(() => resetAppHarness());
  afterEach(() => cleanupAppHarness());

  describe("while the cycling, crime and neighbourhood files load", () => {
    /** Open the page, and return a way to answer its search if it is held. */
    const start = async (query: string, hold = false, change = {}, only = [h3Index]) => {
      vi.resetModules();
      requests.length = 0;
      listeners.clear();
      sourceSetData.clear();
      document.body.innerHTML =
        '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
      stubTestWorker();
      window.history.replaceState(null, "", `/${query}`);
      await import("../src/main");
      const { requestId } = next("INIT");
      await reply({
        type: "INIT_READY",
        requestId,
        engineSource: "wasm",
        extrasLoading: true,
      });
      const { payload } = next("COMPUTE_ISOCHRONE");
      const answer = () => {
        const result = engine.computeIsochrone(payload);
        return reply({
          type: "ISOCHRONE_RESULT",
          payload: {
            ...result,
            engineSource: "wasm",
            cells: result.cells
              .filter((cell) => only.includes(cell.h3Index))
              .map(({ crimeRatePer1k: _, ...cell }) => ({ ...cell, ...change })),
          },
        });
      };
      if (!hold) await answer();
      listeners.get("style.load")?.({});
      return answer;
    };
    const figures = engine.getAreaFigures();
    const arrive = (crime: number | null, late: SnapshotExtras = {}) =>
      reply({
        type: "EXTRAS_READY",
        extras: {
          ...late,
          hasCycles: true,
          hasCrime: crime !== null,
          areaFigures: figures,
        },
        crimeRates: new Map(crime === null ? [] : [[h3Index, crime]]),
      });
    const updating = () =>
      el(".control-panel").textContent!.includes("Updating...");
    const exportButtons = () =>
      [
        ...document.querySelectorAll<HTMLButtonElement>(
          "[data-shortlist-export]",
        ),
      ].map((button) => button.disabled);
    afterEach(() => window.history.replaceState(null, "", "/"));

    it("draws a map that needs none of them, then adds crime without a new search", async () => {
      await start("");
      expect(features()).toHaveLength(1);
      expect(updating()).toBe(false);
      expect(exportButtons()).toEqual([true, true]);

      await arrive(42);
      expect(features()[0]!.crimeRatePer1k).toBe(42);
      expect(exportButtons()).toEqual([false, false]);
      expect(requests).toEqual([]);
    });

    /** Draw two areas in one place, and compare them with one open. */
    const openTwo = async () => {
      const ids = [secondH3Index, engine.getStationHex("canary_wharf")!];
      await start(`?cmp=${ids.join()}`, false, {}, ids);
      const texts = (selector: string) =>
        [...document.querySelectorAll(selector)].map((found) => found.textContent);
      const label = () => {
        hover({ x: 200, y: 300 }, { h3Index: ids[1]!, bestStationName: "Canary Wharf", walkMins: 4, accessMode: "walk" });
        return el(".map-tooltip").textContent!.split("\n").slice(0, 2);
      };
      return { texts, label };
    };

    it("gives an area one name everywhere, once the places are known", async () => {
      const { texts, label } = await openTwo();
      expect(label()[0]).toBe("\u2026");
      expect(texts(".comparison-col__select span")).toEqual(["\u2026", "\u2026"]);
      const places = new Uint16Array(figures.h3Indexes.length).fill(1);
      await arrive(42, { areaPlaces: { names: ["Elsewhere", "Stratford"], places } });
      expect(label()).toEqual(["Stratford", "Canary Wharf: 4 min walk"]);
      // The station or stop tells apart two areas in one place.
      const both = ["Stratford", "Stratfordnear Canary Wharf"];
      expect(texts(".comparison-col__select")).toEqual(both);
      const removes = document.querySelectorAll(".comparison-col__remove");
      expect([...removes].map((button) => button.getAttribute("aria-label"))).toEqual([
        "Remove Stratford from Compare",
        "Remove Stratford near Canary Wharf from Compare",
      ]);
      el(".shortlist-toggle").click();
      expect(texts(".shortlist-row__station").sort()).toEqual([
        "Stratford",
        "Stratford near Canary Wharf",
      ]);
    });

    it("names areas after their stations without the list of places", async () => {
      const { texts, label } = await openTwo();
      await arrive(42);
      expect(label()).toEqual(["Canary Wharf", "Station: 4 min walk"]);
      expect(texts(".comparison-col__select")).toEqual(["Stratford", "Canary Wharf"]);
    });

    it.each([
      "?overlay=crime",
      "?overlay=parks",
      "?maxCrime=80",
      "?maxPark=30",
      "?maxPrimary=30",
      "?maxNo2=22",
      "?maxTotal=3500",
      "?overlay=total",
    ])("waits before it draws %s", async (query) => {
      await start(query);
      expect(features()).toEqual([]);
      expect(updating()).toBe(true);
      expect(el(".legend-keys").textContent).toContain("Updating\u2026");
      await arrive(42);
      expect(features()).toHaveLength(1);
      // The total, as a limit or as the colours, still waits for prices.
      expect(el(".legend-keys").textContent!.includes("Updating")).toBe(
        /total/i.test(query),
      );
    });

    it("clears the map for an overlay chosen early, and drops it if its file failed", async () => {
      await start("");
      el('[data-overlay-mode="crime"]').click();
      expect(features()).toEqual([]);
      expect(updating()).toBe(true);
      await arrive(null);
      expect(features()).toHaveLength(1);
      expect(updating()).toBe(false);
      expect(window.location.search).toBe("?a=kings_cross");
    });

    it("draws one aspect at a time, each when it is chosen", async () => {
      await start("");
      await arrive(42);
      expect(features()[0]!.aspect).toBeUndefined();
      const menu = el(".map-key__more select") as HTMLSelectElement;
      const row = figures.h3Indexes.indexOf(h3Index);
      for (const [key, values] of [
        ["air", figures.no2Ugm3X10],
        ["parks", figures.parkWalkMins],
        ["schools", figures.schoolWalkMins.good_any],
      ] as const) {
        menu.value = key;
        menu.dispatchEvent(new Event("change", { bubbles: true }));
        expect(features()[0]!.aspect).toBe(values![row]);
        expect(window.location.search).toBe(`?overlay=${key}`);
      }
      expect(requests).toEqual([]);
    });

    it.each([
      ["outstanding_secondary", "outstanding_secondary"],
      ["expected_primary", "good_any"],
    ])("draws schools for %s as %s, the kind its figures have", async (wanted, kind) => {
      const { good_any, outstanding_secondary } = figures.schoolWalkMins;
      await start(`?overlay=schools&school=${wanted}`);
      await reply({
        type: "EXTRAS_READY",
        extras: {
          areaFigures: {
            ...figures,
            schoolWalkMins: { good_any, outstanding_secondary },
          },
        },
        crimeRates: new Map(),
      });
      expect(features()[0]!.schoolKey).toBe(kind);
    });

    it("names areas without a figure only while the map shows one", async () => {
      const row = figures.h3Indexes.indexOf(h3Index);
      expect(figures.noiseDb![row]).toBe(255);
      await start("?overlay=quiet");
      const keys = () => el(".legend-keys").textContent;
      expect(keys()).not.toContain("not known");
      await arrive(42);
      expect(keys()).toContain("Noise not known");
      const menu = el(".map-key__more select") as HTMLSelectElement;
      menu.value = "parks";
      menu.dispatchEvent(new Event("change", { bubbles: true }));
      expect(keys()).not.toContain("not known");
    });

    it("names areas without a figure only if they have a route", async () => {
      await start("?overlay=quiet&rent=800");
      await arrive(42);
      expect(features()[0]!).toMatchObject({ aspect: -1, fits: false });
      expect(el(".legend-keys").textContent).toContain("Noise not known");
      await start("?overlay=quiet", false, {
        scheduledMins: null,
        p50Mins: null,
        p90Mins: null,
      });
      await arrive(42);
      expect(features()[0]!.aspect).toBe(-1);
      expect(el(".legend-keys").textContent).not.toContain("not known");
    });

    it("draws walking times once if the cycling file failed", async () => {
      const answer = await start("?access=cycle", true);
      await reply({
        type: "EXTRAS_READY",
        extras: { hasCycles: false, hasCrime: true, areaFigures: figures },
        crimeRates: new Map(),
      });
      // The worker answers the search it held with walking times.
      expect(requests).toEqual([]);
      await answer();
      expect(features()).toHaveLength(1);
      expect(updating()).toBe(false);
      expect(window.location.search).toBe("?a=kings_cross");
    });

    it("offers the example if the engine failed partway through a visit", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json([
            {
              id: "victoria",
              name: "Victoria",
              modeName: "tube",
              lineStatuses: [
                {
                  statusSeverity: 6,
                  statusSeverityDescription: "Severe Delays",
                },
              ],
            },
          ]),
        ),
      );
      await start("");
      await vi.waitFor(() => expect(el(".tfl-status").hidden).toBe(false));
      await reply({ type: "EXTRAS_READY", crimeRates: new Map() });
      expect(el(".tfl-status").hidden).toBe(true);
      await reply({
        type: "INIT_READY",
        requestId: next("INIT").requestId,
        engineSource: "demo",
        failure: "data",
        hasCycles: true,
        hasCrime: true,
        areaFigures: figures,
        notice: "Running the demo.",
      });
      // Take the real figures off the map, and wait for someone to ask.
      expect(features()).toEqual([]);
      chooseTrip("evening");
      expect(requests).toEqual([]);
      el(".load-failed .home-link").click();
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      const { payload } = next("COMPUTE_ISOCHRONE");
      await reply({
        type: "ISOCHRONE_RESULT",
        payload: engine.computeIsochrone(payload),
      });
      expect(features().length).toBeGreaterThan(1);
      expect(exportButtons()).toEqual([]);
      expect(document.body.textContent).toContain("Running the demo.");
    });

    it("keeps an area that was opened early, with the focus inside it", async () => {
      await start("");
      clickMap();
      const request = next("EXPLAIN_HEX");
      await vi.waitFor(() =>
        expect(el("#inspector-card").textContent).toContain("Loading"),
      );
      expect(el("#inspector-card").textContent).not.toMatch(/not available/i);
      el(".inspector-card__close").focus();

      await arrive(42);
      expect(el("#inspector-card").hidden).toBe(false);
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: request.requestId,
        explanation: engine.explainHex(
          request.h3Index,
          request.mode,
          request.trip,
          request.pinA,
          request.pinB,
        ),
      });
      expect(document.activeElement?.className).toBe("inspector-card__close");
      expect(
        el('#inspector-card [data-section="crime"]').textContent,
      ).not.toContain("Loading");
    });
  });

  it("silently refreshes hexes and an open inspector card when BUSES_READY arrives and supports Include buses toggle + Reset", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
      hasHighSpeed: true,
      notice: "Live snapshot (2026-12-29): Rail + buses.",
    });

    // Include buses toggle is visible with Loading... while background bus load runs.
    const busRow = el(".bus-toggle");
    const busInput = el(".bus-toggle__input") as HTMLInputElement;
    const busHint = el(".bus-toggle__hint");
    expect(busRow.hidden).toBe(false);
    expect(busInput.checked).toBe(true);
    expect(busHint.hidden).toBe(false);
    expect(busHint.textContent).toContain("Loading...");

    // Rail-only first paint completes immediately.
    const railIsoReq = next("COMPUTE_ISOCHRONE");
    expect(railIsoReq.payload.includeBuses).toBe(true);
    const railResult = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        engineSource: "wasm",
        cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    listeners.get("style.load")?.({});

    // User opens the inspector card on the rail-only hex before buses arrive.
    clickMap();
    const railExplainReq = next("EXPLAIN_HEX");
    expect(railExplainReq.includeBuses).toBe(true);
    const railExplanation = engine.explainHex(
      railExplainReq.h3Index,
      railExplainReq.mode,
      railExplainReq.trip,
      railExplainReq.pinA,
      railExplainReq.pinB,
    );
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railExplainReq.requestId,
      explanation: railExplanation,
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#inspector-card").querySelector(".mode-tag--bus")).toBeNull();

    // BUSES_READY(true) arrives: clears Loading..., silently recomputes WITHOUT closing inspector.
    await reply({ type: "BUSES_READY", available: true });
    expect(busHint.hidden).toBe(true);
    expect(el("#inspector-card").hidden).toBe(false);

    const busIsoReq = next("COMPUTE_ISOCHRONE");
    expect(busIsoReq.payload.includeBuses).toBe(true);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: railResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });
    // The rail details stay until the bus ones replace them in place.
    expect(el("#inspector-card").hidden).toBe(false);

    const busExplainReq = next("EXPLAIN_HEX");
    expect(busExplainReq.h3Index).toBe(h3Index);
    expect(busExplainReq.includeBuses).toBe(true);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busExplainReq.requestId,
      explanation: {
        ...railExplanation,
        bestStationName: "Dalston Junction (Bus)",
        legs: [
          {
            routeName: "Bus 38",
            mode: "bus",
            fromStop: "Dalston Junction (Bus)",
            toStop: "King's Cross St. Pancras",
            durationMins: 14,
            cancelRatePct: 2,
            p90DelayMins: 6,
          },
        ],
      },
    });
    expect(el("#inspector-card").hidden).toBe(false);
    // The area keeps its name, and says where the new route starts.
    expect(el("#inspector-card .inspector-card__title").textContent).toBe(
      railExplanation.bestStationName,
    );
    expect(el("#inspector-card .inspector-card__meta").textContent).toContain(
      "to Dalston Junction",
    );
    expect(el("#inspector-card .mode-tag--bus").textContent).toBe("Bus38");

    // Unchecking Include buses writes ?buses=0, enables Reset, and recomputes with includeBuses: false.
    busInput.click();
    expect(window.location.search).toContain("buses=0");
    expect(
      (el(".header-action-btn--reset") as HTMLButtonElement).disabled,
    ).toBe(false);

    const noBusIsoReq = next("COMPUTE_ISOCHRONE");
    expect(noBusIsoReq.payload.includeBuses).toBe(false);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        requestId: noBusIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    const noBusExplainReq = next("EXPLAIN_HEX");
    expect(noBusExplainReq.includeBuses).toBe(false);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: noBusExplainReq.requestId,
      explanation: railExplanation,
    });

    // Limiting changes routes the map and the open area again, and is shared.
    const changesMenu = el("#max-changes-select") as HTMLSelectElement;
    changesMenu.value = "1";
    changesMenu.dispatchEvent(new Event("change", { bubbles: true }));
    expect(window.location.search).toContain("changes=1");
    const limitedIsoReq = next("COMPUTE_ISOCHRONE");
    expect(limitedIsoReq.payload.maxChanges).toBe(1);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        requestId: limitedIsoReq.payload.requestId,
        engineSource: "wasm",
      },
    });
    expect(next("EXPLAIN_HEX").maxChanges).toBe(1);

    // So does leaving out high-speed trains.
    const highSpeedInput = document.querySelectorAll<HTMLInputElement>(
      ".bus-toggle__input",
    )[1]!;
    highSpeedInput.click();
    expect(window.location.search).toContain("highspeed=0");
    const normalIsoReq = next("COMPUTE_ISOCHRONE");
    expect(normalIsoReq.payload.includeHighSpeed).toBe(false);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        requestId: normalIsoReq.payload.requestId,
        engineSource: "wasm",
      },
    });
    expect(next("EXPLAIN_HEX").includeHighSpeed).toBe(false);

    // Clicking Reset restores every setting and removes them from the URL.
    el(".header-action-btn--reset").click();
    expect(busInput.checked).toBe(true);
    expect(changesMenu.value).toBe("");
    expect(highSpeedInput.checked).toBe(true);
    expect(window.location.search).toBe("");
    const resetIsoReq = next("COMPUTE_ISOCHRONE");
    expect(resetIsoReq.payload.includeBuses).toBe(true);
    expect(resetIsoReq.payload.maxChanges).toBeNull();
    expect(resetIsoReq.payload.includeHighSpeed).toBe(true);
  });

  it("hides Include buses without recomputing on BUSES_READY(false) and respects ?buses=0 on startup", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    window.history.replaceState(null, "", "/?buses=0");
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
    });
    const isoReq = next("COMPUTE_ISOCHRONE");
    expect(isoReq.payload.includeBuses).toBe(false);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(isoReq.payload),
        engineSource: "wasm",
        cells: [],
      },
    });

    // When includeBuses is false (?buses=0), BUSES_READY(true) does not trigger a bus recompute.
    await reply({ type: "BUSES_READY", available: true });
    expect(el(".bus-toggle__hint").hidden).toBe(true);
    expect(requests).toHaveLength(0);

    // If BUSES_READY(false) arrives, the toggle hides cleanly without recomputing.
    await reply({ type: "BUSES_READY", available: false });
    expect(el(".bus-toggle").hidden).toBe(true);
    expect(requests).toHaveLength(0);
  });

  it("preserves a bus-only ?hex URL selection while buses are loading and opens it once BUSES_READY arrives", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    window.history.replaceState(null, "", `/?hex=${secondH3Index}`);
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
    });

    // Rail-only response does not include secondH3Index yet, so ?hex must stay intact.
    const railIsoReq = next("COMPUTE_ISOCHRONE");
    const railResult = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        engineSource: "wasm",
        cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    listeners.get("style.load")?.({});
    expect(window.location.search).toBe(`?hex=${secondH3Index}`);

    // Once BUSES_READY arrives and includes secondH3Index, the inspector opens automatically
    // and the selected-hex map outline is restored even during silent refresh.
    setFilter.mockClear();
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: railResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });
    expect(selectedHexOnMap()).toBe(secondH3Index);
    const explainReq = next("EXPLAIN_HEX");
    expect(explainReq.h3Index).toBe(secondH3Index);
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
  });

  it("preserves a valid rail ?hex deep link when BUSES_READY(false) arrives while initial isochrone is loading", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    window.history.replaceState(null, "", `/?hex=${h3Index}`);
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
    });

    // Initial rail isochrone is in flight (state.loading === true) when BUSES_READY(false) arrives.
    const railIsoReq = next("COMPUTE_ISOCHRONE");
    await reply({ type: "BUSES_READY", available: false });
    expect(window.location.search).toBe(`?hex=${h3Index}`);
    expect(el(".bus-toggle").hidden).toBe(true);

    // Once the initial rail isochrone resolves, EXPLAIN_HEX still runs for the preserved ?hex=.
    const railResult = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        requestId: railIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    const explainReq = next("EXPLAIN_HEX");
    expect(explainReq.h3Index).toBe(h3Index);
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
    expect(window.location.search).toBe(`?hex=${h3Index}`);
  });

  it("hides a stale open inspector card when a silent bus refresh fails", async () => {
    const emptyCollection = { type: "FeatureCollection", features: [] };

    for (const failStage of ["isochrone", "explain"] as const) {
      vi.resetModules();
      requests.length = 0;
      listeners.clear();
      sourceSetData.clear();
      drawn.length = 0;
      setFilter.mockClear();
      window.history.replaceState(null, "", "/");
      document.body.innerHTML =
        '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
      stubTestWorker();

      await import("../src/main");
      const initReq = next("INIT");
      await reply({
        type: "INIT_READY",
        requestId: initReq.requestId,
        engineSource: "wasm",
        hasCycles: true,
        hasBuses: true,
      });

      const railIsoReq = next("COMPUTE_ISOCHRONE");
      const railResult = engine.computeIsochrone(railIsoReq.payload);
      await reply({
        type: "ISOCHRONE_RESULT",
        payload: {
          ...railResult,
          engineSource: "wasm",
          cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
        },
      });
      listeners.get("style.load")?.({});

      // Open the inspector on the rail hex before buses arrive.
      clickMap();
      const railExplainReq = next("EXPLAIN_HEX");
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: railExplainReq.requestId,
        explanation: engine.explainHex(
          railExplainReq.h3Index,
          railExplainReq.mode,
          railExplainReq.trip,
          railExplainReq.pinA,
          railExplainReq.pinB,
        ),
      });
      expect(el("#inspector-card").hidden).toBe(false);

      // Trigger silent bus refresh and fail either COMPUTE_ISOCHRONE or EXPLAIN_HEX.
      await reply({ type: "BUSES_READY", available: true });
      const busIsoReq = next("COMPUTE_ISOCHRONE");
      if (failStage === "isochrone") {
        await reply({
          type: "ERROR",
          requestId: busIsoReq.payload.requestId,
          message: "Silent bus isochrone failed",
        });
        expect(el('[role="alert"]').textContent).toBe(
          "Silent bus isochrone failed",
        );
      } else {
        await reply({
          type: "ISOCHRONE_RESULT",
          payload: {
            ...railResult,
            requestId: busIsoReq.payload.requestId,
            engineSource: "wasm",
            cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
          },
        });
        const busExplainReq = next("EXPLAIN_HEX");
        await reply({
          type: "ERROR",
          requestId: busExplainReq.requestId,
          message: "Silent bus explain failed",
        });
        expect(el('[role="alert"]').textContent).toBe(
          "Silent bus explain failed",
        );
      }

      expect(el("#inspector-card").hidden).toBe(true);
      expect(routeLines()).toEqual(emptyCollection);
      expect(routeStops()).toEqual(emptyCollection);
      expect(selectedHexOnMap()).toBe("");
      expect(window.location.search).toBe("?a=kings_cross");
    }
  });

  it("clears an unmatched bus-only ?hex when unchecking Include buses while buses are loading", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    setFilter.mockClear();
    window.history.replaceState(null, "", `/?hex=${secondH3Index}`);
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
    });

    const railIsoReq = next("COMPUTE_ISOCHRONE");
    const railResult = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        engineSource: "wasm",
        cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    listeners.get("style.load")?.({});
    expect(window.location.search).toBe(`?hex=${secondH3Index}`);

    // Uncheck Include buses before BUSES_READY arrives.
    const busInput = el(".bus-toggle__input") as HTMLInputElement;
    busInput.click();

    expect(window.location.search).toBe("?buses=0");
    expect(el("#inspector-card").hidden).toBe(true);
    expect(selectedHexOnMap()).toBe("");
    expect(requests).toHaveLength(0);
  });

  it("clears an unmatched bus-only ?hex when BUSES_READY(false) arrives after rail isochrone resolves", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    setFilter.mockClear();
    window.history.replaceState(null, "", `/?hex=${secondH3Index}`);
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
    });

    const railIsoReq = next("COMPUTE_ISOCHRONE");
    const railResult = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railResult,
        engineSource: "wasm",
        cells: railResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    listeners.get("style.load")?.({});
    expect(window.location.search).toBe(`?hex=${secondH3Index}`);

    await reply({ type: "BUSES_READY", available: false });
    expect(window.location.search).toBe("?a=kings_cross");
    expect(el(".bus-toggle").hidden).toBe(true);
    expect(el("#inspector-card").hidden).toBe(true);
    expect(selectedHexOnMap()).toBe("");
  });

  it("clears prior rail routingError and restores bus-only ?hex when silent bus refresh succeeds", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    setFilter.mockClear();
    window.history.replaceState(null, "", `/?hex=${secondH3Index}`);
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
    });

    // Rail-only lookup fails for a bus-only workplace while buses are still loading.
    const railIsoReq = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ERROR",
      requestId: railIsoReq.payload.requestId,
      message: "No station in the snapshot for Bus Office.",
    });
    listeners.get("style.load")?.({});

    expect(el('[role="alert"]').hidden).toBe(false);
    expect(el('[role="alert"]').textContent).toBe(
      "No station in the snapshot for Bus Office.",
    );
    expect(window.location.search).toBe(`?hex=${secondH3Index}`);
    expect(features()).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(true);

    // BUSES_READY(true) triggers a silent refresh that succeeds and recovers cleanly.
    setFilter.mockClear();
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");
    const busResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });

    expect(el('[role="alert"]').hidden).toBe(true);
    expect(el('[role="alert"]').textContent).toBe("");
    expect(el(".pill--status").hidden).toBe(true);
    expect(features().map((f) => f.h3Index)).toEqual(
      expect.arrayContaining([h3Index, secondH3Index]),
    );
    expect(window.location.search).toBe(`?hex=${secondH3Index}`);
    expect(selectedHexOnMap()).toBe(secondH3Index);

    const explainReq = next("EXPLAIN_HEX");
    expect(explainReq.h3Index).toBe(secondH3Index);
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
    expect(el('[role="alert"]').hidden).toBe(true);
    expect(el('[role="alert"]').textContent).toBe("");
    expect(window.location.search).toBe(`?hex=${secondH3Index}`);
  });

  it("clears a preserved ?hex after rail ERROR when BUSES_READY(false) arrives", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    sourceSetData.clear();
    drawn.length = 0;
    setFilter.mockClear();
    window.history.replaceState(null, "", `/?hex=${secondH3Index}`);
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
      hasBuses: true,
    });

    const railIsoReq = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ERROR",
      requestId: railIsoReq.payload.requestId,
      message: "No station in the snapshot for Bus Office.",
    });
    listeners.get("style.load")?.({});
    expect(window.location.search).toBe(`?hex=${secondH3Index}`);

    await reply({ type: "BUSES_READY", available: false });
    expect(window.location.search).toBe("?a=kings_cross");
    expect(el(".bus-toggle").hidden).toBe(true);
    expect(el("#inspector-card").hidden).toBe(true);
    expect(selectedHexOnMap()).toBe("");
  });
});

describe("what the map lacks or makes up", () => {
  const ADDING = "Adding buses\u2026 times may change";
  const key = () => el(".legend-keys").lastChild!.textContent;
  const limits = () =>
    (
      document.querySelector(".area-answer__limits") ??
      document.querySelector(".verdict-badge .sr-only")
    )?.textContent;
  const notices = () =>
    [...document.querySelectorAll(".map-notice")].map((e) => e.textContent);
  /** Read what a screen reader hears, apart from live TfL status. */
  const news = () =>
    [...document.querySelectorAll(".map-top-pills [aria-live] p")].map(
      (e) => e.textContent,
    );
  const button = (name: string) =>
    [...document.querySelectorAll("button")].find(
      ({ textContent }) => textContent === name,
    )!;

  async function start(
    query: string,
    ack: Partial<Extract<WorkerResponse, { type: "INIT_READY" }>> = {},
  ): Promise<void> {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    drawn.length = 0;
    setClickedH3Index(h3Index);
    window.localStorage.clear();
    // The plain address would ask for a workplace first.
    window.history.replaceState(null, "", `/${query || "?a=kings_cross"}`);
    document.body.innerHTML =
      '<main class="app-shell"><div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside></main>';
    stubTestWorker();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Offline"); }));
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({
      ...{ type: "INIT_READY", requestId, engineSource: "wasm" },
      ...ack,
    } as WorkerResponse);
    listeners.get("style.load")!({});
  }
  async function explain(p90Mins: number): Promise<void> {
    const q = next("EXPLAIN_HEX");
    const details = engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation: { ...details, p90Mins },
    });
  }
  afterEach(() => cleanupAppHarness());

  it("says that times may change until the buses are in them", async () => {
    await start("?cutoff=60", { hasBuses: true });
    expect(key()).toBe("Updating\u2026");
    await route("wasm");
    expect([key(), news()]).toEqual([ADDING, [ADDING]]);
    expect(el(".reach-stat__label").textContent).toBe("area fits so far");
    // First, as a phone cuts the end off.
    expect(el(".shortlist-drawer__subtitle").textContent).toMatch(/^Buses loading/);

    clickMap();
    await explain(65);
    expect([limits(), key()]).toEqual([ADDING, "Updating\u2026"]);
    expect(el(".area-answer .is-missed")).toBeNull();
    // The file arriving isn't enough, as the times still have to be worked out.
    await reply({ type: "BUSES_READY", available: true });
    expect([limits(), key(), news()]).toEqual([ADDING, "Updating\u2026", [ADDING]]);
    await route("wasm");
    // Nor may the old time be checked before the new one replaces it.
    expect(limits()).toBe(ADDING);
    await explain(55);
    expect(limits()).toBe("Within your 60 min limit on a bad day.");
    expect(news()).toEqual([]);
    expect(el(".reach-stat__label").textContent).toBe("area fits");
    expect(el(".shortlist-drawer__subtitle").textContent).not.toContain("Buses");

    // Nothing waits for buses from now on.
    chooseTrip("evening");
    await route("wasm");
    expect(news()).toEqual([]);
  });

  it("waits for the buses before saying which limit to loosen", async () => {
    await start("?cutoff=15", { hasBuses: true });
    await route("wasm");
    expect(el(".reach-stat").textContent).toContain("0");
    expect(el(".looser-limits")).toBeNull();
    await reply({ type: "BUSES_READY", available: false });
    expect(el(".looser-limits")).not.toBeNull();
  });

  it("says nothing about buses that no one asked for", async () => {
    await start("?buses=0", { hasBuses: true });
    await route("wasm");
    expect([news(), key()]).toEqual([[], "No homes or station nearby"]);
    await reply({ type: "BUSES_READY", available: false });
    expect(notices()).toEqual([]);
  });

  it.each([
    ["the buses fail", () => reply({ type: "BUSES_READY", available: false })],
    ["they are turned off", async () => el(".bus-toggle__input").click()],
  ])("checks an open area again once %s", async (_, stop) => {
    await start("", { hasBuses: true });
    await route("wasm");
    clickMap();
    await explain(55);
    expect(limits()).toBe(ADDING);
    await stop();
    expect(limits()).toBe("Within your 60 min limit on a bad day.");
  });

  it.each(["the file", "the new times"])("offers another go when %s fails", async (what) => {
    await start("", { hasBuses: true });
    await route("wasm");
    await reply({ type: "BUSES_READY", available: what !== "the file" });
    if (what !== "the file") {
      const { requestId } = next("COMPUTE_ISOCHRONE").payload;
      await reply({ type: "ERROR", requestId, message: "Broken." });
    }
    expect(notices()).toEqual(["Buses didn't loadTry again"]);
    expect([news(), key()]).toEqual([
      ["Buses didn't load"],
      "No homes or station nearby",
    ]);
  });

  async function fail(message: string): Promise<void> {
    const { requestId } = next("COMPUTE_ISOCHRONE").payload;
    await reply({ type: "ERROR", requestId, message });
  }

  it("doesn't blame the buses when the map lacks a workplace", async () => {
    await start("?a=51.95,-0.75&al=Far", { hasBuses: true });
    await fail("The map doesn't cover Far.");
    // No times show, so none can change.
    expect(news()).toEqual([]);
    await reply({ type: "BUSES_READY", available: true });
    await fail("The map doesn't cover Far.");
    expect([notices(), news()]).toEqual([[], []]);
    expect(el("#control-panel").textContent).toContain("doesn't cover Far");
  });

  it("doesn't blame the buses when another kind of day fails", async () => {
    await start("", { hasBuses: true });
    await route("wasm");
    await reply({ type: "BUSES_READY", available: true });
    await route("wasm");
    requests.length = 0;
    document.querySelectorAll<HTMLElement>(".horizon-pill")[1]!.click();
    await fail("Broken.");
    expect([notices(), news()]).toEqual([[], []]);
  });

  it("stops waiting for buses when a changed search fails first", async () => {
    await start("", { hasBuses: true });
    await route("wasm");
    await reply({ type: "BUSES_READY", available: true });
    requests.length = 0;
    chooseTrip("evening");
    await fail("Broken.");
    expect([notices(), news()]).toEqual([[], []]);
    expect(el(".shortlist-drawer__subtitle").textContent).not.toContain("Buses");
  });

  it("offers to add walking where only driving is ticked", async () => {
    await start("?cutoff=45&access=drive-only", { hasDrives: true });
    expect(notices()).toEqual([]);
    await route("wasm");
    expect(notices()).toEqual(["No driving times in most of LondonAdd walking"]);
    // Read it out once, not again after every change.
    const [said] = document.querySelectorAll(".map-top-pills [aria-live] p");
    chooseTrip("evening");
    await route("wasm");
    expect(el(".map-top-pills [aria-live] p")).toBe(said);

    button("Add walking").click();
    expect(next("COMPUTE_ISOCHRONE").payload).toMatchObject({
      accessMode: "walk,drive",
      maxCutoffMins: 45,
      trip: "evening",
    });
    expect([notices(), news()]).toEqual([[], []]);
    expect(window.location.search).toBe("?trip=evening&cutoff=45&access=walk,drive");
  });

  it("replaces the map with a card when its data fails", async () => {
    const query = `?cutoff=45&hex=${h3Index}`;
    await start(query, { engineSource: "demo", failure: "data" });
    const card = el(".load-failed");
    const named = ["aria-labelledby", "aria-describedby"].map(
      (name) => el(`#${card.getAttribute(name)}`).textContent,
    );
    expect(named).toEqual([
      "The map didn't load",
      "Check your connection, then try again.",
    ]);
    expect(document.activeElement).toBe(card);
    expect(button("Try again")).toBeDefined();
    // Nothing is made up until someone asks, and the address stays.
    expect([requests, notices(), features()]).toEqual([[], [], []]);
    expect(window.location.search).toBe(query);

    button("See an example with made-up figures").click();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(el(".load-failed")).toBeNull();
    expect(el(".app-shell").className).not.toContain("load-failed");
    await route();
    expect(features()).toHaveLength(1);
    expect(notices()).toEqual(["Made-up figuresTry the real map"]);
    expect(news()).toEqual(["Made-up figures"]);
  });

  it.each([
    "?cutoff=45&access=walk,drive&speed=faster&parking=10",
    "?access=drive-only",
  ])("keeps %s for the real map while the example shows", async (query) => {
    await start(query, { engineSource: "demo", failure: "data" });
    button("See an example with made-up figures").click();
    await vi.waitFor(() => expect(requests).not.toHaveLength(0));
    chooseTrip("evening");
    button("Share").click();
    expect(window.location.search).toBe(query);
    // A saved search would lack the settings that the example dropped.
    expect(button("Save current").disabled).toBe(true);
  });

  it("marks the example's comparison, and won't export its areas", async () => {
    await start("", { engineSource: "demo" });
    await route();
    const exports = () =>
      [...document.querySelectorAll<HTMLButtonElement>("[data-shortlist-export]")];
    expect(exports()).toEqual([]);
    expect(el(".shortlist-drawer__footer").textContent).toContain(
      "Made-up figures can't be exported",
    );
    expect(el(".comparison-tray__subtitle").textContent).toContain("Made-up figures");
  });

  it("says when the browser is too old, where trying again can't help", async () => {
    await start("", { engineSource: "demo", failure: "browser" });
    expect(el(".load-failed").textContent).toBe(
      "Your browser is too oldUpdate it to see this map.See an example with made-up figures",
    );
    button("See an example with made-up figures").click();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(notices()).toEqual(["Made-up figures"]);
  });

  it("leaves out the example when its worker failed too", async () => {
    await start("?cutoff=45", { type: "ERROR", message: "Broken." } as never);
    await vi.waitFor(() => expect(el(".load-failed")).not.toBeNull());
    expect(button("Try again")).toBeDefined();
    expect(button("See an example with made-up figures")).toBeUndefined();
    expect(window.location.search).toBe("?cutoff=45");
  });
});
