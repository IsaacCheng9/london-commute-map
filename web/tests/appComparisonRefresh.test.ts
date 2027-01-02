// @vitest-environment jsdom
import {
  cleanupAppHarness,
  clickMap,
  el,
  engine,
  h3Index,
  listeners,
  next,
  onceListeners,
  reply,
  requests,
  resetAppHarness,
  route,
  secondH3Index,
  setClickedH3Index,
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

describe("comparison BUSES_READY refresh and focus intent", () => {
  beforeEach(() => resetAppHarness());
  afterEach(() => cleanupAppHarness());

  it("refreshes pinned comparison explanations when BUSES_READY arrives", async () => {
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
    await route("wasm", [h3Index, secondH3Index]);

    // Initial explanations for both pinned hexes.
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

    // Desktop auto-opened tray with 2 pinned areas.
    expect(el("#comparison-tray").hidden).toBe(false);

    // BUSES_READY triggers silent recompute and refreshes both pinned explanations.
    await reply({ type: "BUSES_READY", available: true });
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
    expect(el("#comparison-tray").hidden).toBe(false);
  });

  it("refreshes a pinned hex with bus-enabled P90 when pinned mid-BUSES_READY silent recomputation", async () => {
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
      hasBuses: true,
    });
    await route("wasm", [h3Index]);

    // Select Hatfield on rail-only and resolve rail explanation (P90 = 44 min).
    setClickedH3Index(h3Index);
    clickMap();
    const railExplainReq = next("EXPLAIN_HEX");
    const railExplanation = {
      ...engine.explainHex(
        railExplainReq.h3Index,
        railExplainReq.mode,
        railExplainReq.trip,
        railExplainReq.pinA,
        railExplainReq.pinB,
      ),
      p90Mins: 44,
    };
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railExplainReq.requestId,
      explanation: railExplanation,
    });
    expect(el("#inspector-card").hidden).toBe(false);

    // BUSES_READY starts silent recomputation (revision advances while old rail explanation stays shown).
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");

    // Pin Hatfield before the bus isochrone resolves: must NOT cache stale rail P90 or fire premature EXPLAIN_HEX.
    el(".inspector-card__compare").click();
    expect(window.location.search).toContain(`cmp=${h3Index}`);
    expect(requests).toHaveLength(0);

    // Resolve the bus isochrone with a faster bus-enabled P90 (31 min).
    const busIsoResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoResult.cells
          .filter((cell) => cell.h3Index === h3Index)
          .map((cell) => ({ ...cell, p90Mins: 31 })),
      },
    });

    // Hatfield must be re-explained for the new bus revision instead of reusing stale rail explanation.
    const busExplainReq = next("EXPLAIN_HEX");
    expect(busExplainReq.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busExplainReq.requestId,
      explanation: {
        ...railExplanation,
        p90Mins: 31,
      },
    });

    // Open comparison tray and verify Hatfield displays the new bus-enabled P90 (31 min).
    el(".comparison-toggle").click();
    expect(el("#comparison-tray").hidden).toBe(false);
    expect(el('tr[data-metric="p90"] td').textContent).toBe("31 min");
  });

  it("defers comparison column selection during in-flight BUSES_READY refresh, preserves keyboard focus intent, and syncs refreshed values", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${h3Index},${secondH3Index}`,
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
    await route("wasm", [h3Index, secondH3Index]);

    // Resolve initial rail-only comparison explanations for both pinned hexes.
    const railCompReqA = next("EXPLAIN_HEX");
    const railExpA = {
      ...engine.explainHex(
        railCompReqA.h3Index,
        railCompReqA.mode,
        railCompReqA.trip,
        railCompReqA.pinA,
        railCompReqA.pinB,
      ),
      p90Mins: 48,
    };
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railCompReqA.requestId,
      explanation: railExpA,
    });
    const railCompReqB = next("EXPLAIN_HEX");
    const railExpB = {
      ...engine.explainHex(
        railCompReqB.h3Index,
        railCompReqB.mode,
        railCompReqB.trip,
        railCompReqB.pinA,
        railCompReqB.pinB,
      ),
      p90Mins: 52,
    };
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railCompReqB.requestId,
      explanation: railExpB,
    });
    expect(el("#comparison-tray").hidden).toBe(false);

    // Open the inspector on the first pinned hex so we can verify stale inspector hides on deferred switch.
    const firstHeaderBtn = document.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    )[0]!;
    firstHeaderBtn.click();
    expect(el("#inspector-card").hidden).toBe(false);

    // BUSES_READY triggers a single silent COMPUTE_ISOCHRONE (in flight while stale rail cells remain).
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");

    // Focus and activate the second pinned column while the bus refresh is still in flight.
    const secondHeaderBtn = document.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    )[1]!;
    secondHeaderBtn.focus();
    secondHeaderBtn.click();

    // Must NOT fire a duplicate COMPUTE_ISOCHRONE or premature EXPLAIN_HEX, and must hide stale inspector.
    expect(requests).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(true);

    // Resolve the single in-flight bus isochrone with refreshed P90 values (43 min and 38 min).
    const busIsoResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoResult.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map((cell) => ({
            ...cell,
            p90Mins: cell.h3Index === h3Index ? 43 : 38,
          })),
      },
    });

    // Selected second hex is explained first, then the remaining pinned comparison hex refreshes.
    const busSelectedExplain = next("EXPLAIN_HEX");
    expect(busSelectedExplain.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busSelectedExplain.requestId,
      explanation: {
        ...railExpB,
        p90Mins: 38,
      },
    });

    // Inspector opens with refreshed P90 and receives the deferred keyboard focus transfer.
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#inspector-card").textContent).toContain("38 min");
    expect(document.activeElement).toBe(
      document.querySelector(".inspector-card__close"),
    );

    const busFirstExplain = next("EXPLAIN_HEX");
    expect(busFirstExplain.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busFirstExplain.requestId,
      explanation: {
        ...railExpA,
        p90Mins: 43,
      },
    });

    // Comparison tray and inspector show consistent refreshed bus-enabled values.
    const p90Cells = Array.from(
      document.querySelectorAll<HTMLElement>(
        'tr[data-metric="p90"] td .comparison-cell__value',
      ),
    ).map((el) => el.textContent);
    expect(p90Cells).toEqual(["43 min", "38 min"]);
  });

  it("does not steal focus when a user moves focus elsewhere during a deferred comparison selection", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${h3Index},${secondH3Index}`,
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
    await route("wasm", [h3Index, secondH3Index]);

    // Resolve initial comparison explanations.
    for (const _ of [0, 1]) {
      const req = next("EXPLAIN_HEX");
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

    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");

    const secondHeaderBtn = document.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    )[1]!;
    secondHeaderBtn.focus();
    secondHeaderBtn.click();

    // User moves focus into the control panel before the silent refresh finishes.
    const controlBtn = el(
      "#control-panel button:not([disabled])",
    ) as HTMLButtonElement;
    controlBtn.focus();
    expect(document.activeElement).toBe(controlBtn);

    const busIsoResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });

    const busSelectedExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busSelectedExplain.requestId,
      explanation: engine.explainHex(
        busSelectedExplain.h3Index,
        busSelectedExplain.mode,
        busSelectedExplain.trip,
        busSelectedExplain.pinA,
        busSelectedExplain.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(controlBtn);
  });

  it("preserves keyboard focus intent across recovery recomputation after a failed silent BUSES_READY refresh", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${h3Index},${secondH3Index}`,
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
    await route("wasm", [h3Index, secondH3Index]);

    // Resolve initial rail-only comparison explanations for both pinned hexes.
    for (const _ of [0, 1]) {
      const req = next("EXPLAIN_HEX");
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
    expect(el("#comparison-tray").hidden).toBe(false);

    // Trigger silent BUSES_READY refresh and fail it so isochroneRevision !== revision with isochroneInFlight === false.
    await reply({ type: "BUSES_READY", available: true });
    const failedBusIsoReq = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ERROR",
      requestId: failedBusIsoReq.payload.requestId,
      message: "Bus refresh failed",
    });

    // Focus and activate the second comparison column to trigger recovery recomputation.
    const secondHeaderBtn = document.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    )[1]!;
    secondHeaderBtn.focus();
    secondHeaderBtn.click();

    const recoveryIsoReq = next("COMPUTE_ISOCHRONE");
    expect(requests).toHaveLength(0);

    // Resolve the recovery isochrone and the resulting explanation for secondH3Index.
    const recoveryIsoResult = engine.computeIsochrone(recoveryIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...recoveryIsoResult,
        requestId: recoveryIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: recoveryIsoResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });

    const recoveryExplain = next("EXPLAIN_HEX");
    expect(recoveryExplain.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: recoveryExplain.requestId,
      explanation: engine.explainHex(
        recoveryExplain.h3Index,
        recoveryExplain.mode,
        recoveryExplain.trip,
        recoveryExplain.pinA,
        recoveryExplain.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));
  });

  it("preserves narrow/mobile shortlist deferred focus intent during an in-flight BUSES_READY refresh", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    vi.stubGlobal("innerWidth", 390);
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
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasBuses: true,
    });
    await route("wasm", [h3Index, secondH3Index]);

    // Open the mobile shortlist sheet before delivering BUSES_READY.
    const shortlistChip = el(
      '[data-mobile-chip="shortlist"]',
    ) as HTMLButtonElement;
    shortlistChip.click();
    expect(el("#shortlist-drawer").hidden).toBe(false);

    // Deliver BUSES_READY(true) so a silent COMPUTE_ISOCHRONE is in flight.
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");

    // Focus and activate a shortlist row while the silent refresh is in flight.
    const row = el(".shortlist-row") as HTMLButtonElement;
    row.focus();
    row.click();

    // Must not send a premature EXPLAIN_HEX or duplicate COMPUTE_ISOCHRONE.
    expect(requests).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(true);

    // Resolve the in-flight bus isochrone and the resulting EXPLAIN_HEX.
    const busIsoResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });

    const busExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busExplain.requestId,
      explanation: engine.explainHex(
        busExplain.h3Index,
        busExplain.mode,
        busExplain.trip,
        busExplain.pinA,
        busExplain.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));
  });

  it("preserves keyboard focus intent when BUSES_READY interrupts an in-flight EXPLAIN_HEX from Compare selection", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${h3Index},${secondH3Index}`,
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
    await route("wasm", [h3Index, secondH3Index]);

    // Leave the second comparison column uncached so selecting it sends EXPLAIN_HEX immediately.
    const initialCompReqA = next("EXPLAIN_HEX");
    expect(initialCompReqA.h3Index).toBe(h3Index);
    expect(el("#comparison-tray").hidden).toBe(false);

    // Focus and click the second comparison column while isochroneRevision === revision.
    const secondHeaderBtn = document.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    )[1]!;
    secondHeaderBtn.focus();
    secondHeaderBtn.click();

    const staleExplainReq = next("EXPLAIN_HEX");
    expect(staleExplainReq.h3Index).toBe(secondH3Index);

    // Deliver BUSES_READY(true) while that EXPLAIN_HEX is still in flight.
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");

    // Resolve the now-stale EXPLAIN_HEX; inspector stays hidden and focus intent survives.
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: staleExplainReq.requestId,
      explanation: engine.explainHex(
        staleExplainReq.h3Index,
        staleExplainReq.mode,
        staleExplainReq.trip,
        staleExplainReq.pinA,
        staleExplainReq.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(true);

    // Resolve the bus COMPUTE_ISOCHRONE and the refreshed EXPLAIN_HEX.
    const busIsoResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });

    const refreshedExplainReq = next("EXPLAIN_HEX");
    expect(refreshedExplainReq.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refreshedExplainReq.requestId,
      explanation: engine.explainHex(
        refreshedExplainReq.h3Index,
        refreshedExplainReq.mode,
        refreshedExplainReq.trip,
        refreshedExplainReq.pinA,
        refreshedExplainReq.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));
  });

  it("clears pending selection focus after a cached comparison selection completes before BUSES_READY", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${h3Index},${secondH3Index}`,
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
    await route("wasm", [h3Index, secondH3Index]);

    // Populate comparedExplanations for both pinned hexes so selecting the second column uses the cached path.
    for (const _ of [0, 1]) {
      const req = next("EXPLAIN_HEX");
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
    expect(el("#comparison-tray").hidden).toBe(false);

    // Select the second comparison column; cached path opens the inspector and moves focus immediately.
    const secondHeaderBtn = document.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    )[1]!;
    secondHeaderBtn.focus();
    secondHeaderBtn.click();
    expect(requests).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));

    // Move focus back onto a button inside #comparison-panel so isFocusEligible(comparisonEl) is true.
    const comparisonCloseBtn = el(
      ".comparison-tray__close",
    ) as HTMLButtonElement;
    comparisonCloseBtn.focus();
    expect(document.activeElement).toBe(comparisonCloseBtn);

    // Deliver BUSES_READY(true) and resolve the silent bus isochrone and refreshed explanation.
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");
    const busIsoResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });

    const refreshedExplainReq = next("EXPLAIN_HEX");
    expect(refreshedExplainReq.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refreshedExplainReq.requestId,
      explanation: engine.explainHex(
        refreshedExplainReq.h3Index,
        refreshedExplainReq.mode,
        refreshedExplainReq.trip,
        refreshedExplainReq.pinA,
        refreshedExplainReq.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(comparisonCloseBtn);
    expect(document.activeElement).not.toBe(el(".inspector-card__close"));
  });

  it("clears pending selection focus after a fetched comparison selection completes before BUSES_READY", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    window.history.replaceState(
      null,
      "",
      `/?cmp=${h3Index},${secondH3Index}`,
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
    await route("wasm", [h3Index, secondH3Index]);

    // Leave the second comparison column uncached so selecting it fetches via EXPLAIN_HEX.
    const initialCompReqA = next("EXPLAIN_HEX");
    expect(initialCompReqA.h3Index).toBe(h3Index);
    expect(requests).toHaveLength(0);
    expect(el("#comparison-tray").hidden).toBe(false);

    // Select the second comparison column and resolve its EXPLAIN_HEX to complete the selection.
    const secondHeaderBtn = document.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    )[1]!;
    secondHeaderBtn.focus();
    secondHeaderBtn.click();

    const selectExplainReq = next("EXPLAIN_HEX");
    expect(selectExplainReq.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: selectExplainReq.requestId,
      explanation: engine.explainHex(
        selectExplainReq.h3Index,
        selectExplainReq.mode,
        selectExplainReq.trip,
        selectExplainReq.pinA,
        selectExplainReq.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));

    // Consume the follow-up comparison explanation queued for the first pinned hex.
    const followUpCompReqA = next("EXPLAIN_HEX");
    expect(followUpCompReqA.h3Index).toBe(h3Index);

    // Move focus back onto a button inside #comparison-panel so isFocusEligible(comparisonEl) is true.
    const comparisonCloseBtn = el(
      ".comparison-tray__close",
    ) as HTMLButtonElement;
    comparisonCloseBtn.focus();
    expect(document.activeElement).toBe(comparisonCloseBtn);

    // Deliver BUSES_READY(true) and resolve the silent bus isochrone and refreshed explanation.
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");
    const busIsoResult = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoResult,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoResult.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });

    const refreshedExplainReq = next("EXPLAIN_HEX");
    expect(refreshedExplainReq.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refreshedExplainReq.requestId,
      explanation: engine.explainHex(
        refreshedExplainReq.h3Index,
        refreshedExplainReq.mode,
        refreshedExplainReq.trip,
        refreshedExplainReq.pinA,
        refreshedExplainReq.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(comparisonCloseBtn);
    expect(document.activeElement).not.toBe(el(".inspector-card__close"));
  });

  it("defers absent bus-only ?cmp= hexes while buses are loading and explains them after BUSES_READY", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    window.history.replaceState(null, "", `/?cmp=${secondH3Index}`);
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

    // Initial rail-only isochrone omits the bus-only pinned hex while busesLoading is true.
    await route("wasm", [h3Index]);
    expect(requests).toHaveLength(0);
    expect(window.location.search).toBe(`?cmp=${secondH3Index}`);
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (1)");

    // BUSES_READY delivers the bus-enabled isochrone containing the bus-only pinned hex.
    await reply({ type: "BUSES_READY", available: true });
    await route("wasm", [h3Index, secondH3Index]);

    const busExplainReq = next("EXPLAIN_HEX");
    expect(busExplainReq.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busExplainReq.requestId,
      explanation: {
        ...engine.explainHex(
          busExplainReq.h3Index,
          busExplainReq.mode,
          busExplainReq.trip,
          busExplainReq.pinA,
          busExplainReq.pinB,
        ),
        bestStationName: "Dalston Junction (Bus)",
        legs: [
          {
            routeName: "Bus 38",
            mode: "bus",
            fromStop: "Dalston Junction (Bus)",
            toStop: "Angel (Bus)",
            durationMins: 14,
            cancelRatePct: 2.0,
            p90DelayMins: 6,
          },
        ],
      },
    });

    expect(window.location.search).toBe(`?cmp=${secondH3Index}`);
    el(".comparison-toggle").click();
    expect(el(".comparison-col__select").textContent).toBe("Stratford");
    expect(el('tr[data-metric="access"] .mode-tag--bus').textContent).toBe(
      "Bus",
    );
  });

  it("invalidates stale rail explanations during silent bus refresh so tray never mixes revisions", async () => {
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

    // Initial rail isochrone: area 1 = 55 min, area 2 = 49 min.
    const railIsoReq = next("COMPUTE_ISOCHRONE");
    const railIsoRes = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railIsoRes,
        requestId: railIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: railIsoRes.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map((cell) => ({
            ...cell,
            p90Mins: cell.h3Index === h3Index ? 55 : 49,
          })),
      },
    });

    // Resolve both rail explanations (55 min and 49 min).
    const railExp1 = next("EXPLAIN_HEX");
    expect(railExp1.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railExp1.requestId,
      explanation: {
        ...engine.explainHex(
          railExp1.h3Index,
          railExp1.mode,
          railExp1.trip,
          railExp1.pinA,
          railExp1.pinB,
        ),
        p90Mins: 55,
      },
    });
    const railExp2 = next("EXPLAIN_HEX");
    expect(railExp2.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railExp2.requestId,
      explanation: {
        ...engine.explainHex(
          railExp2.h3Index,
          railExp2.mode,
          railExp2.trip,
          railExp2.pinA,
          railExp2.pinB,
        ),
        p90Mins: 49,
      },
    });

    expect(el("#comparison-tray").hidden).toBe(false);

    // Silent bus refresh installs new cells with 43 min and 38 min.
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");
    const busIsoRes = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoRes,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoRes.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map((cell) => ({
            ...cell,
            p90Mins: cell.h3Index === h3Index ? 43 : 38,
          })),
      },
    });

    // Resolve ONLY the first area's new explanation (43 min) while the second is still pending.
    const busExp1 = next("EXPLAIN_HEX");
    expect(busExp1.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busExp1.requestId,
      explanation: {
        ...engine.explainHex(
          busExp1.h3Index,
          busExp1.mode,
          busExp1.trip,
          busExp1.pinA,
          busExp1.pinB,
        ),
        p90Mins: 43,
      },
    });

    // Second area's EXPLAIN_HEX is still pending; tray must use its new 38 min cell, not stale 49 min rail explanation.
    const busExp2 = next("EXPLAIN_HEX");
    expect(busExp2.h3Index).toBe(secondH3Index);

    const p90Cells = [...document.querySelectorAll('tr[data-metric="p90"] td')];
    expect(
      p90Cells.map((td) => td.querySelector(".comparison-cell__value")?.textContent),
    ).toEqual(["43 min", "38 min"]);
    expect(p90Cells[0]?.classList.contains("is-best")).toBe(false);
    expect(p90Cells[1]?.classList.contains("is-best")).toBe(true);
  });

  it("resumes an interrupted comparison refresh within the same revision after dismissing a pending selection with Escape", async () => {
    const thirdH3Index = engine.getStationHex("brixton")!;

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
      engineSource: "demo",
    });
    await route("demo", [h3Index, secondH3Index, thirdH3Index]);

    // Resolve only the first pinned area; leave the second pinned area's EXPLAIN_HEX outstanding.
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
    const pendingCmp2 = next("EXPLAIN_HEX");
    expect(pendingCmp2.h3Index).toBe(secondH3Index);

    // Collapse tray first so Escape dismisses the pending selection rather than the tray.
    el(".comparison-toggle").click();
    expect(el("#comparison-tray").hidden).toBe(true);

    // Click third hex C (interrupting pendingCmp2) and press Escape before C's EXPLAIN_HEX resolves.
    setClickedH3Index(thirdH3Index);
    clickMap();
    const pendingExplainC = next("EXPLAIN_HEX");
    expect(pendingExplainC.h3Index).toBe(thirdH3Index);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

    // Resolve C's late EXPLAIN_HEX: comparison refresh must resume immediately in the same revision.
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: pendingExplainC.requestId,
      explanation: engine.explainHex(
        pendingExplainC.h3Index,
        pendingExplainC.mode,
        pendingExplainC.trip,
        pendingExplainC.pinA,
        pendingExplainC.pinB,
      ),
    });

    const resumedCmp2 = next("EXPLAIN_HEX");
    expect(resumedCmp2.h3Index).toBe(secondH3Index);
    expect(resumedCmp2.mode).toBe("p90");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: resumedCmp2.requestId,
      explanation: engine.explainHex(
        resumedCmp2.h3Index,
        resumedCmp2.mode,
        resumedCmp2.trip,
        resumedCmp2.pinA,
        resumedCmp2.pinB,
      ),
    });
    expect(requests).toHaveLength(0);

    el(".comparison-toggle").click();
    expect(
      [...document.querySelectorAll(".comparison-col__select")].map(
        (btn) => btn.textContent,
      ),
    ).toEqual(["Hatfield", "Stratford"]);
    const accessCells = [
      ...document.querySelectorAll('tr[data-metric="access"] td'),
    ];
    expect(accessCells[1]?.querySelectorAll(".mode-tag").length).toBeGreaterThan(
      0,
    );
  });

  it("keeps the open rail inspector until its bus details replace it, after the tray", async () => {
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

    // Initial rail isochrone: Hatfield = 55 min, Stratford = 49 min.
    const railIsoReq = next("COMPUTE_ISOCHRONE");
    const railIsoRes = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railIsoRes,
        requestId: railIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: railIsoRes.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map((cell) => ({
            ...cell,
            p90Mins: cell.h3Index === h3Index ? 55 : 49,
          })),
      },
    });

    const railExp1 = next("EXPLAIN_HEX");
    expect(railExp1.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railExp1.requestId,
      explanation: {
        ...engine.explainHex(
          railExp1.h3Index,
          railExp1.mode,
          railExp1.trip,
          railExp1.pinA,
          railExp1.pinB,
        ),
        p90Mins: 55,
      },
    });
    const railExp2 = next("EXPLAIN_HEX");
    expect(railExp2.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: railExp2.requestId,
      explanation: {
        ...engine.explainHex(
          railExp2.h3Index,
          railExp2.mode,
          railExp2.trip,
          railExp2.pinA,
          railExp2.pinB,
        ),
        p90Mins: 49,
      },
    });

    // Open Hatfield in the inspector using its cached 55 min rail explanation.
    setClickedH3Index(h3Index);
    clickMap();
    expect(requests).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#inspector-card").textContent).toContain("55 min");

    // Silent bus refresh installs new 43 min / 38 min bus cells.
    await reply({ type: "BUSES_READY", available: true });
    const busIsoReq = next("COMPUTE_ISOCHRONE");
    const busIsoRes = engine.computeIsochrone(busIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...busIsoRes,
        requestId: busIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: busIsoRes.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map((cell) => ({
            ...cell,
            p90Mins: cell.h3Index === h3Index ? 43 : 38,
          })),
      },
    });

    // The tray changes first, a moment before the open details.
    const trayP90Cells = [
      ...document.querySelectorAll('tr[data-metric="p90"] td .comparison-cell__value'),
    ];
    expect(trayP90Cells.map((el) => el.textContent)).toEqual([
      "43 min",
      "38 min",
    ]);
    expect(el("#inspector-card").hidden).toBe(false);

    // Resolve Hatfield's refreshed bus explanation (43 min): inspector and tray agree.
    const busExp1 = next("EXPLAIN_HEX");
    expect(busExp1.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busExp1.requestId,
      explanation: {
        ...engine.explainHex(
          busExp1.h3Index,
          busExp1.mode,
          busExp1.trip,
          busExp1.pinA,
          busExp1.pinB,
        ),
        p90Mins: 43,
      },
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#inspector-card").textContent).toContain("43 min");
    expect(el("#inspector-card").textContent).not.toContain("55 min");

    // Stratford's comparison explanation follows sequentially on the same revision.
    const busExp2 = next("EXPLAIN_HEX");
    expect(busExp2.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: busExp2.requestId,
      explanation: {
        ...engine.explainHex(
          busExp2.h3Index,
          busExp2.mode,
          busExp2.trip,
          busExp2.pinA,
          busExp2.pinB,
        ),
        p90Mins: 38,
      },
    });
    expect(requests).toHaveLength(0);
    expect(
      [...document.querySelectorAll('tr[data-metric="p90"] td .comparison-cell__value')].map(
        (el) => el.textContent,
      ),
    ).toEqual(["43 min", "38 min"]);
  });

  it("recomputes instead of mixing revisions when selecting a hex after a failed silent bus refresh", async () => {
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

    // Initial rail isochrone: Hatfield = 55 min, Stratford = 49 min.
    const railIsoReq = next("COMPUTE_ISOCHRONE");
    const railIsoRes = engine.computeIsochrone(railIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...railIsoRes,
        requestId: railIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: railIsoRes.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map((cell) => ({
            ...cell,
            p90Mins: cell.h3Index === h3Index ? 55 : 49,
          })),
      },
    });
    for (const [expectedHex, p90Mins] of [
      [h3Index, 55],
      [secondH3Index, 49],
    ] as const) {
      const req = next("EXPLAIN_HEX");
      expect(req.h3Index).toBe(expectedHex);
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: req.requestId,
        explanation: {
          ...engine.explainHex(
            req.h3Index,
            req.mode,
            req.trip,
            req.pinA,
            req.pinB,
          ),
          p90Mins,
        },
      });
    }

    // Silent bus refresh fails with an error.
    await reply({ type: "BUSES_READY", available: true });
    const failedBusIsoReq = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ERROR",
      requestId: failedBusIsoReq.payload.requestId,
      message: "Bus refresh failed",
    });
    expect(el('[role="alert"]').hidden).toBe(false);
    expect(el('[role="alert"]').textContent).toBe("Bus refresh failed");
    expect(el("#inspector-card").hidden).toBe(true);

    // Selecting Hatfield must trigger a fresh COMPUTE_ISOCHRONE, not an orphaned EXPLAIN_HEX against stale 55/49 cells.
    setClickedH3Index(h3Index);
    clickMap();
    const retryIsoReq = next("COMPUTE_ISOCHRONE");
    const retryIsoRes = engine.computeIsochrone(retryIsoReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...retryIsoRes,
        requestId: retryIsoReq.payload.requestId,
        engineSource: "wasm",
        cells: retryIsoRes.cells
          .filter(
            (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
          )
          .map((cell) => ({
            ...cell,
            p90Mins: cell.h3Index === h3Index ? 31 : 38,
          })),
      },
    });

    const retryExp1 = next("EXPLAIN_HEX");
    expect(retryExp1.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: retryExp1.requestId,
      explanation: {
        ...engine.explainHex(
          retryExp1.h3Index,
          retryExp1.mode,
          retryExp1.trip,
          retryExp1.pinA,
          retryExp1.pinB,
        ),
        p90Mins: 31,
      },
    });
    const retryExp2 = next("EXPLAIN_HEX");
    expect(retryExp2.h3Index).toBe(secondH3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: retryExp2.requestId,
      explanation: {
        ...engine.explainHex(
          retryExp2.h3Index,
          retryExp2.mode,
          retryExp2.trip,
          retryExp2.pinA,
          retryExp2.pinB,
        ),
        p90Mins: 38,
      },
    });

    expect(requests).toHaveLength(0);
    expect(el('[role="alert"]').hidden).toBe(true);
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#inspector-card").textContent).toContain("31 min");
    const p90Cells = [...document.querySelectorAll('tr[data-metric="p90"] td')];
    expect(
      p90Cells.map((td) => td.querySelector(".comparison-cell__value")?.textContent),
    ).toEqual(["31 min", "38 min"]);
    expect(p90Cells[0]?.classList.contains("is-best")).toBe(true);
    expect(p90Cells[1]?.classList.contains("is-best")).toBe(false);
  });
});
