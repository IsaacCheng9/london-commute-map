// @vitest-environment jsdom
import {
  cleanupAppHarness,
  clickMap,
  easeTo,
  el,
  engine,
  features,
  h3Index,
  listeners,
  next,
  reply,
  requests,
  resetAppHarness,
  route,
  secondH3Index,
  setClickedH3Index,
  stubTestWorker,
} from "./appTestHarness";
import { cellToLatLng, latLngToCell } from "h3-js";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { chooseOffice, pickOnMap } from "./workplaceBoxes";

describe("area comparison pinning and tray controls", () => {
  beforeEach(() => resetAppHarness());
  afterEach(() => cleanupAppHarness());

  it("pins areas from the inspector, auto-opens on desktop on 2nd pin, syncs ?cmp=, and clears on Reset", async () => {
    const thirdH3Index = engine.getStationHex("brixton")!;
    const fourthH3Index = engine.getStationHex("richmond")!;

    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
    });
    // Load 4 cells so we can pin 3 and verify that the 4th can still join them.
    await route("demo", [h3Index, secondH3Index, thirdH3Index, fourthH3Index]);

    const comparisonPanel = el("#comparison-panel");
    const comparisonTray = el("#comparison-tray");
    expect(comparisonPanel.hidden).toBe(true);

    // 1. Inspect and pin 1st hex (Hatfield): pill appears, tray stays collapsed.
    setClickedH3Index(h3Index);
    clickMap();
    const exp1 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp1.requestId,
      explanation: engine.explainHex(
        exp1.h3Index,
        exp1.mode,
        exp1.trip,
        exp1.pinA,
        exp1.pinB,
      ),
    });

    const compareBtn1 = el(".inspector-card__compare") as HTMLButtonElement;
    expect(compareBtn1.textContent).toBe("+ Compare");
    compareBtn1.click();
    expect(el(".inspector-card__compare").textContent).toBe("\u2713 Compare");
    expect(comparisonPanel.hidden).toBe(false);
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (1)");
    expect(comparisonTray.hidden).toBe(true);
    expect(window.location.search).toContain(`cmp=${h3Index}`);
    // Reused active explanation: zero extra worker calls.
    expect(requests).toHaveLength(0);

    // 2. Inspect and pin 2nd hex (Stratford): tray auto-opens on desktop.
    setClickedH3Index(secondH3Index);
    clickMap();
    const exp2 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp2.requestId,
      explanation: engine.explainHex(
        exp2.h3Index,
        exp2.mode,
        exp2.trip,
        exp2.pinA,
        exp2.pinB,
      ),
    });
    el(".inspector-card__compare").click();
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (2)");
    expect(comparisonTray.hidden).toBe(false);
    expect(window.location.search).toContain(`cmp=${h3Index},${secondH3Index}`);

    // 3. Pin 3rd hex (Brixton), then inspect 4th (Richmond), which still has room.
    setClickedH3Index(thirdH3Index);
    clickMap();
    const exp3 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp3.requestId,
      explanation: engine.explainHex(
        exp3.h3Index,
        exp3.mode,
        exp3.trip,
        exp3.pinA,
        exp3.pinB,
      ),
    });
    el(".inspector-card__compare").click();
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (3)");

    setClickedH3Index(fourthH3Index);
    clickMap();
    const exp4 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp4.requestId,
      explanation: engine.explainHex(
        exp4.h3Index,
        exp4.mode,
        exp4.trip,
        exp4.pinA,
        exp4.pinB,
      ),
    });
    const compareBtn4 = el(".inspector-card__compare") as HTMLButtonElement;
    expect(compareBtn4.textContent).toBe("+ Compare");
    expect(compareBtn4.disabled).toBe(false);

    // Clicking a pinned column header flies to and inspects that hex using cached explanation.
    const colSelects = [
      ...document.querySelectorAll<HTMLButtonElement>(".comparison-col__select"),
    ];
    expect(colSelects.map((btn) => btn.textContent)).toEqual([
      "Hatfield",
      "Stratford",
      "Brixton",
    ]);
    colSelects[0]!.click();
    const [expectedLat, expectedLon] = cellToLatLng(h3Index);
    expect(easeTo).toHaveBeenLastCalledWith(
      expect.objectContaining({
        center: [expectedLon, expectedLat],
        zoom: 12,
      }),
    );
    expect(el(".inspector-card__title").textContent).toBe("Hatfield");
    expect(requests).toHaveLength(0);

    // Switching horizon recomputes and sequentially refreshes pinned explanations.
    const p50Pill = [
      ...document.querySelectorAll<HTMLButtonElement>(".horizon-pill"),
    ][1]!;
    p50Pill.click();
    await route("demo", [h3Index, secondH3Index, thirdH3Index, fourthH3Index]);

    // First EXPLAIN_HEX is for the selected hex (h3Index), then second & third sequentially.
    const refresh1 = next("EXPLAIN_HEX");
    expect(refresh1.h3Index).toBe(h3Index);
    expect(refresh1.mode).toBe("p50");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refresh1.requestId,
      explanation: engine.explainHex(
        refresh1.h3Index,
        refresh1.mode,
        refresh1.trip,
        refresh1.pinA,
        refresh1.pinB,
      ),
    });

    const refresh2 = next("EXPLAIN_HEX");
    expect(refresh2.h3Index).toBe(secondH3Index);
    expect(refresh2.mode).toBe("p50");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refresh2.requestId,
      explanation: engine.explainHex(
        refresh2.h3Index,
        refresh2.mode,
        refresh2.trip,
        refresh2.pinA,
        refresh2.pinB,
      ),
    });

    const refresh3 = next("EXPLAIN_HEX");
    expect(refresh3.h3Index).toBe(thirdH3Index);
    expect(refresh3.mode).toBe("p50");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refresh3.requestId,
      explanation: engine.explainHex(
        refresh3.h3Index,
        refresh3.mode,
        refresh3.trip,
        refresh3.pinA,
        refresh3.pinB,
      ),
    });
    expect(requests).toHaveLength(0);

    // Reset clears pinned hexes, closes tray, and drops ?cmp= from URL.
    el(".header-action-btn--reset").click();
    expect(comparisonPanel.hidden).toBe(true);
    expect(comparisonTray.hidden).toBe(true);
    expect(window.location.search).toBe("");
    await route();
  });

  it("restores ?cmp= from URL, removes unexplorable hexes cleanly, and never auto-opens on mobile", async () => {
    const thirdH3Index = engine.getStationHex("brixton")!;
    const unmappedHex = latLngToCell(51.1, -0.9, 9);

    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${h3Index},${unmappedHex},${secondH3Index},${thirdH3Index}`,
    );
    // Simulate a mobile viewport (<= 768px) to verify no auto-open.
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 768px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({ type: "INIT_READY", requestId: initReq.requestId, engineSource: "demo" });
    // Note: the link has more areas than a phone can add, and keeps them all.
    // Return only [h3Index, secondH3Index] so that the others are pruned.
    await route("demo", [h3Index, secondH3Index]);

    // Mobile viewport keeps comparison tray closed even with 2 pinned areas.
    expect(el("#comparison-panel").hidden).toBe(false);
    expect(el("#comparison-tray").hidden).toBe(true);
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (2)");
    expect(window.location.search).toBe(`?cmp=${h3Index},${secondH3Index}`);

    // First pinned hex resolves; second throws an error and is removed cleanly.
    const cmp1 = next("EXPLAIN_HEX");
    expect(cmp1.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: cmp1.requestId,
      explanation: engine.explainHex(
        cmp1.h3Index,
        cmp1.mode,
        cmp1.trip,
        cmp1.pinA,
        cmp1.pinB,
      ),
    });

    const cmp2 = next("EXPLAIN_HEX");
    expect(cmp2.h3Index).toBe(secondH3Index);
    await reply({
      type: "ERROR",
      requestId: cmp2.requestId,
      message: "Hex not found",
    });

    expect(el(".comparison-toggle__label").textContent).toBe("Compare (1)");
    expect(window.location.search).toBe(`?cmp=${h3Index}`);
  });

  it("re-enables the open inspector Compare button when BUSES_READY(false) prunes a bus-only pin", async () => {
    const busOnlyHex = engine.getStationHex("brixton")!;
    const sixthHex = engine.getStationHex("richmond")!;
    const railHexes = [
      h3Index,
      secondH3Index,
      engine.getStationHex("clapham_junction")!,
      engine.getStationHex("canary_wharf")!,
    ];

    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${railHexes.join(",")},${busOnlyHex}`,
    );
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
      hasBuses: true,
    });

    // Rail isochrone omits busOnlyHex while busesLoading is true.
    await route("wasm", [...railHexes, sixthHex]);
    for (const expectedHex of railHexes) {
      const req = next("EXPLAIN_HEX");
      expect(req.h3Index).toBe(expectedHex);
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: req.requestId,
        explanation: engine.explainHex(
          req.h3Index,
          req.mode,
          req.trip,
          req.pinA,
          req.pinB,
        ),
      });
    }

    // Inspect the 6th hex while 5 pins are held (1 deferred bus-only pin).
    setClickedH3Index(sixthHex);
    clickMap();
    const expSixth = next("EXPLAIN_HEX");
    expect(expSixth.h3Index).toBe(sixthHex);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: expSixth.requestId,
      explanation: engine.explainHex(
        expSixth.h3Index,
        expSixth.mode,
        expSixth.trip,
        expSixth.pinA,
        expSixth.pinB,
      ),
    });

    const compareBtnBefore = el(
      ".inspector-card__compare",
    ) as HTMLButtonElement;
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (5)");
    expect(compareBtnBefore.disabled).toBe(true);
    expect(compareBtnBefore.textContent).toBe("Compare is full");

    // BUSES_READY(false) prunes busOnlyHex and must re-enable the open inspector Compare button.
    await reply({ type: "BUSES_READY", available: false });
    const compareBtnAfter = el(
      ".inspector-card__compare",
    ) as HTMLButtonElement;
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (4)");
    expect(compareBtnAfter.disabled).toBe(false);
    expect(compareBtnAfter.textContent).toBe("+ Compare");
  });

  it("re-enables the open inspector Compare button when unchecking Include buses prunes a bus-only pin", async () => {
    const busOnlyHex = engine.getStationHex("brixton")!;
    const sixthHex = engine.getStationHex("richmond")!;
    const railHexes = [
      h3Index,
      secondH3Index,
      engine.getStationHex("clapham_junction")!,
      engine.getStationHex("canary_wharf")!,
    ];

    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${railHexes.join(",")},${busOnlyHex}`,
    );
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
      hasBuses: true,
    });

    // Rail isochrone omits busOnlyHex while busesLoading is true.
    await route("wasm", [...railHexes, sixthHex]);
    for (const expectedHex of railHexes) {
      const req = next("EXPLAIN_HEX");
      expect(req.h3Index).toBe(expectedHex);
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: req.requestId,
        explanation: engine.explainHex(
          req.h3Index,
          req.mode,
          req.trip,
          req.pinA,
          req.pinB,
        ),
      });
    }

    // Inspect the 6th hex while 5 pins are held (1 deferred bus-only pin).
    setClickedH3Index(sixthHex);
    clickMap();
    const expSixth = next("EXPLAIN_HEX");
    expect(expSixth.h3Index).toBe(sixthHex);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: expSixth.requestId,
      explanation: engine.explainHex(
        expSixth.h3Index,
        expSixth.mode,
        expSixth.trip,
        expSixth.pinA,
        expSixth.pinB,
      ),
    });

    const compareBtnBefore = el(
      ".inspector-card__compare",
    ) as HTMLButtonElement;
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (5)");
    expect(compareBtnBefore.disabled).toBe(true);

    // Uncheck Include buses before BUSES_READY arrives: busOnlyHex is pruned and inspector re-enables.
    const busInput = el(".bus-toggle__input") as HTMLInputElement;
    busInput.click();

    const compareBtnAfter = el(
      ".inspector-card__compare",
    ) as HTMLButtonElement;
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (4)");
    expect(compareBtnAfter.disabled).toBe(false);
    expect(compareBtnAfter.textContent).toBe("+ Compare");
  });

  it("enables Reset on a comparison-only ?cmp= URL and clears ?cmp= when clicked", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(null, "", `/?cmp=${h3Index}`);
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
    });
    await route("demo", [h3Index]);
    const cmpReq = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: cmpReq.requestId,
      explanation: engine.explainHex(
        cmpReq.h3Index,
        cmpReq.mode,
        cmpReq.trip,
        cmpReq.pinA,
        cmpReq.pinB,
      ),
    });

    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);
    expect(window.location.search).toBe(`?cmp=${h3Index}`);

    resetBtn.click();
    expect(window.location.search).toBe("");
    expect(el("#comparison-panel").hidden).toBe(true);
    await route("demo", [h3Index]);
    expect(resetBtn.disabled).toBe(true);
  });

  it("wires tray unpin, Clear all, manual toggle, inspector unpin, and WASM couple-mode direct walk", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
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
    });
    await route("wasm", [h3Index, secondH3Index]);

    // Pin Hatfield via inspector, then unpin via inspector Pinned button.
    setClickedH3Index(h3Index);
    clickMap();
    const exp1 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp1.requestId,
      explanation: engine.explainHex(
        exp1.h3Index,
        exp1.mode,
        exp1.trip,
        exp1.pinA,
        exp1.pinB,
      ),
    });
    el(".inspector-card__compare").click();
    expect(el(".inspector-card__compare").textContent).toBe("\u2713 Compare");
    expect(window.location.search).toContain(`cmp=${h3Index}`);

    // Pressing it again takes the area out of Compare.
    el(".inspector-card__compare").click();
    expect(el(".inspector-card__compare").textContent).toBe("+ Compare");
    expect(el("#comparison-panel").hidden).toBe(true);
    expect(window.location.search).toBe(`?hex=${h3Index}`);

    // Re-pin Hatfield and pin Stratford so tray opens with 2 columns.
    el(".inspector-card__compare").click();
    setClickedH3Index(secondH3Index);
    clickMap();
    const exp2 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp2.requestId,
      explanation: engine.explainHex(
        exp2.h3Index,
        exp2.mode,
        exp2.trip,
        exp2.pinA,
        exp2.pinB,
      ),
    });
    el(".inspector-card__compare").click();
    expect(el("#comparison-tray").hidden).toBe(false);
    expect(el(".comparison-toggle").getAttribute("aria-expanded")).toBe("true");

    // Manual collapse and re-expand via the Compare (N/3) pill button.
    el(".comparison-toggle").click();
    expect(el("#comparison-tray").hidden).toBe(true);
    expect(el(".comparison-toggle").getAttribute("aria-expanded")).toBe("false");
    el(".comparison-toggle").click();
    expect(el("#comparison-tray").hidden).toBe(false);
    expect(el(".comparison-toggle").getAttribute("aria-expanded")).toBe("true");

    // Unpin Stratford via tray column x button: updates ?cmp= and open inspector Pin button.
    const removeBtns = [
      ...document.querySelectorAll<HTMLButtonElement>(".comparison-col__remove"),
    ];
    expect(removeBtns).toHaveLength(2);
    removeBtns[1]!.click();
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (1)");
    expect(window.location.search).toBe(`?hex=${secondH3Index}&cmp=${h3Index}`);
    expect(el(".inspector-card__compare").textContent).toBe("+ Compare");

    // Re-pin Stratford, then switch to couple mode with WASM-shaped cells (no pinAMins/pinBMins)
    // and Pin B direct walk to verify fallback sub-line and Access & Modes rendering.
    el(".inspector-card__compare").click();
    chooseOffice("Canary Wharf", "B");
    const coupleIsoReq = next("COMPUTE_ISOCHRONE");
    const coupleIsoRes = engine.computeIsochrone(coupleIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...coupleIsoRes,
        requestId: coupleIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: coupleIsoRes.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map(({ pinAMins: _a, pinBMins: _b, ...wasmCell }) => wasmCell),
      },
    });

    // Selected hex (secondH3Index) explains first, then compared hex (h3Index).
    const coupleExpSel = next("EXPLAIN_HEX");
    expect(coupleExpSel.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: coupleExpSel.requestId,
      explanation: {
        ...engine.explainHex(
          coupleExpSel.h3Index,
          coupleExpSel.mode,
          coupleExpSel.trip,
          coupleExpSel.pinA,
          coupleExpSel.pinB,
        ),
        bestStationName: "Bank",
        walkMins: 22,
        accessMode: "walk",
        pinAStationName: "Farringdon",
        pinAWalkMins: 4,
        pinAAccessMode: "walk",
        legs: [
          {
            routeName: "Metropolitan line",
            mode: "tube",
            fromStop: "Farringdon",
            toStop: "King's Cross St. Pancras",
            durationMins: 3,
            cancelRatePct: 2.0,
            p90DelayMins: 6,
          },
        ],
        pinBStationName: "Bank",
        pinBWalkMins: 22,
        pinBAccessMode: "walk",
        pinBDirectWalkMins: 22,
        pinBLegs: [],
      },
    });

    const coupleExpOther = next("EXPLAIN_HEX");
    expect(coupleExpOther.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: coupleExpOther.requestId,
      explanation: {
        ...engine.explainHex(
          coupleExpOther.h3Index,
          coupleExpOther.mode,
          coupleExpOther.trip,
          coupleExpOther.pinA,
          coupleExpOther.pinB,
        ),
        pinAStationName: "Hatfield",
        pinAWalkMins: 6,
        pinAAccessMode: "walk",
        pinBStationName: "Hatfield",
        pinBWalkMins: 6,
        pinBAccessMode: "walk",
        pinBLegs: [
          {
            routeName: "Great Northern",
            mode: "national_rail",
            fromStop: "Hatfield",
            toStop: "Moorgate",
            durationMins: 32,
            cancelRatePct: 5.0,
            p90DelayMins: 14,
          },
        ],
      },
    });

    const p90Cells = [...document.querySelectorAll('tr[data-metric="p90"] td')];
    expect(p90Cells[0]?.textContent).toContain("Pin A 6m / Pin B 6m access");
    expect(p90Cells[1]?.textContent).toContain(
      "Pin A 4m access / Pin B 22m direct walk",
    );
    const accessCells = [
      ...document.querySelectorAll('tr[data-metric="access"] td'),
    ];
    expect(
      accessCells[1]?.querySelector(".comparison-access-text")?.textContent,
    ).toBe("A: 4m walk \u00b7 B: 22m direct walk");

    // Clear all clears all pins, collapses tray, clears ?cmp=, and updates open inspector Pin button.
    el(".comparison-tray__clear").click();
    expect(el("#comparison-panel").hidden).toBe(true);
    expect(el("#comparison-tray").hidden).toBe(true);
    expect(window.location.search).not.toContain("cmp=");
    expect(el(".inspector-card__compare").textContent).toBe("+ Compare");
  });

  it("restores keyboard focus after inspector compare toggle, tray column select, and tray column remove", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    listeners.get("style.load")?.({});
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
    });
    await route("demo", [h3Index, secondH3Index]);

    // 1. Inspector Pin/Compare toggle restores focus to .inspector-card__compare.
    setClickedH3Index(h3Index);
    clickMap();
    const exp1 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp1.requestId,
      explanation: engine.explainHex(
        exp1.h3Index,
        exp1.mode,
        exp1.trip,
        exp1.pinA,
        exp1.pinB,
      ),
    });
    const compareBtn1 = el(".inspector-card__compare") as HTMLButtonElement;
    compareBtn1.focus();
    compareBtn1.click();
    expect(document.activeElement).toBe(el(".inspector-card__compare"));
    expect(document.activeElement).not.toBe(document.body);

    // Pin second hex so comparison tray opens with two columns.
    setClickedH3Index(secondH3Index);
    clickMap();
    const exp2 = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: exp2.requestId,
      explanation: engine.explainHex(
        exp2.h3Index,
        exp2.mode,
        exp2.trip,
        exp2.pinA,
        exp2.pinB,
      ),
    });
    const compareBtn2 = el(".inspector-card__compare") as HTMLButtonElement;
    compareBtn2.focus();
    compareBtn2.click();
    expect(document.activeElement).toBe(el(".inspector-card__compare"));
    expect(el("#comparison-tray").hidden).toBe(false);

    // 2. Activating a focused tray column select button moves focus to .inspector-card__close.
    const selectBtns = [
      ...document.querySelectorAll<HTMLButtonElement>(".comparison-col__select"),
    ];
    selectBtns[0]!.focus();
    selectBtns[0]!.click();
    expect(document.activeElement).toBe(el(".inspector-card__close"));
    expect(document.activeElement).not.toBe(document.body);

    // 3. Activating a focused tray column remove button focuses the next remaining remove button.
    const removeBtns = [
      ...document.querySelectorAll<HTMLButtonElement>(".comparison-col__remove"),
    ];
    removeBtns[0]!.focus();
    removeBtns[0]!.click();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.classList.contains("comparison-col__remove")).toBe(
      true,
    );

    // 4. Removing the final remaining column restores focus cleanly to the open inspector (not body).
    const lastRemove = el(".comparison-col__remove") as HTMLButtonElement;
    lastRemove.focus();
    lastRemove.click();
    expect(el("#comparison-panel").hidden).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    expect(el("#inspector-card").contains(document.activeElement)).toBe(true);
  });

  it("preserves comparison pins when unchecking Include buses after a failed workplace lookup and recovers on a valid workplace", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(null, "", `/?cmp=${h3Index},${secondH3Index}`);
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
      hasBuses: true,
    });

    // Initial rail isochrone succeeds while buses are still loading.
    await route("wasm", [h3Index, secondH3Index]);
    for (const expectedHex of [h3Index, secondH3Index]) {
      const req = next("EXPLAIN_HEX");
      expect(req.h3Index).toBe(expectedHex);
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: req.requestId,
        explanation: engine.explainHex(
          req.h3Index,
          req.mode,
          req.trip,
          req.pinA,
          req.pinB,
        ),
      });
    }
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (2)");

    // Drop an unsupported workplace pin while buses are loading; lookup fails with empty cells.
    pickOnMap();
    clickMap();
    const failedDropReq = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ERROR",
      requestId: failedDropReq.payload.requestId,
      message: "No station in the snapshot for Pinned location.",
    });
    expect(el('[role="alert"]').hidden).toBe(false);
    expect(features()).toHaveLength(0);

    // Unchecking Include buses must NOT prune ?cmp= pins against the failed lookup's empty cells.
    const busInput = el(".bus-toggle__input") as HTMLInputElement;
    busInput.click();
    expect(window.location.search).toContain(
      `cmp=${h3Index},${secondH3Index}`,
    );
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (2)");
    expect(el("#comparison-panel").hidden).toBe(false);

    // Selecting a valid workplace recovers both pins cleanly.
    chooseOffice("Liverpool Street");
    await route("wasm", [h3Index, secondH3Index]);
    for (const expectedHex of [h3Index, secondH3Index]) {
      const req = next("EXPLAIN_HEX");
      expect(req.h3Index).toBe(expectedHex);
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: req.requestId,
        explanation: engine.explainHex(
          req.h3Index,
          req.mode,
          req.trip,
          req.pinA,
          req.pinB,
        ),
      });
    }

    expect(requests).toHaveLength(0);
    expect(el('[role="alert"]').hidden).toBe(true);
    expect(window.location.search).toContain(
      `cmp=${h3Index},${secondH3Index}`,
    );
    expect(
      [...document.querySelectorAll(".comparison-col__select")].map(
        (btn) => btn.textContent,
      ),
    ).toEqual(["Hatfield", "Stratford"]);
  });
});
