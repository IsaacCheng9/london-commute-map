// @vitest-environment jsdom
import {
  bootstrapDemoApp,
  cleanupAppHarness,
  clickMap,
  easeTo,
  el,
  engine,
  features,
  h3Index,
  listeners,
  next,
  nextExplainIfAsked,
  onceListeners,
  rememberNothing,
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
import { describeArea } from "../src/map/areaDescription";
import { moveSlider } from "./moveSlider";
import { matchWidth } from "./setup";
import { chooseOffice, pickOnMap } from "./workplaceBoxes";
import { readStylesCss } from "./readStylesCss";

describe("coverage badge and shortlist drawer", () => {
  beforeEach(bootstrapDemoApp);
  afterEach(() => cleanupAppHarness());

  it("shows the coverage badge for partial WASM snapshots and preserves snapshotModes across Reset", async () => {
    const badge = el(".coverage-badge");
    expect(badge.hidden).toBe(true);

    // Reply with a partial WASM snapshot to surface the badge.
    chooseOffice("Liverpool Street");
    await route("wasm", [h3Index], ["Tube", "DLR"]);
    expect(badge.hidden).toBe(false);
    expect(el(".coverage-badge__label").textContent).toBe("Tube & DLR only");

    // Resetting clears suppression and preserves snapshotModes even if the follow-up result omits them.
    pickOnMap();
    expect(badge.hidden).toBe(true);

    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);
    resetBtn.click();
    expect(badge.hidden).toBe(false);

    await route("wasm");
    expect(badge.hidden).toBe(false);
    expect(el(".coverage-badge__label").textContent).toBe("Tube & DLR only");
  });

  it("suppresses the coverage badge during map-pick and hex inspection and restores it on exit unless dismissed", async () => {
    chooseOffice("Bank");
    await route("wasm", [h3Index], ["Tube", "DLR"]);

    const badge = el(".coverage-badge");
    const toggleBtn = el(".coverage-badge__toggle") as HTMLButtonElement;
    const popover = el(".coverage-badge__popover");
    expect(badge.hidden).toBe(false);

    // Open the popover, then enter Pick on map: badge and popover both hide.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);

    pickOnMap();
    expect(el(".map-pick-banner").hidden).toBe(false);
    expect(badge.hidden).toBe(true);
    expect(popover.hidden).toBe(true);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

    // Cancelling map-pick restores the badge automatically with popover closed.
    el(".map-pick-banner__cancel").click();
    expect(el(".map-pick-banner").hidden).toBe(true);
    expect(badge.hidden).toBe(false);
    expect(popover.hidden).toBe(true);

    // Opening the inspector suppresses the badge and closes any open popover.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    clickMap();
    expect(badge.hidden).toBe(true);
    expect(popover.hidden).toBe(true);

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
    expect(badge.hidden).toBe(true);

    // Closing the inspector via close button restores the badge.
    el(".inspector-card__close").click();
    expect(el("#inspector-card").hidden).toBe(true);
    expect(badge.hidden).toBe(false);

    // Opening the inspector and closing via Escape also restores the badge.
    clickMap();
    const secondExplain = nextExplainIfAsked();
    if (secondExplain) {
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: secondExplain.requestId,
        explanation: engine.explainHex(
          secondExplain.h3Index,
          secondExplain.mode,
          secondExplain.trip,
          secondExplain.pinA,
          secondExplain.pinB,
        ),
      });
    }
    expect(badge.hidden).toBe(true);

    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(el("#inspector-card").hidden).toBe(true);
    expect(badge.hidden).toBe(false);

    // Explicitly dismissing the badge keeps it hidden across future suppression cycles.
    el(".coverage-badge__dismiss").click();
    expect(badge.hidden).toBe(true);
    pickOnMap();
    el(".map-pick-banner__cancel").click();
    expect(badge.hidden).toBe(true);
  });

  it("closes the coverage popover on Escape without propagating to window handlers or disturbing app state", async () => {
    chooseOffice("Bank");
    await route("wasm", [h3Index], ["Tube", "DLR"]);

    const cutoff = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoff, 45);
    const searchBeforeEscape = window.location.search;

    const badge = el(".coverage-badge");
    const toggleBtn = el(".coverage-badge__toggle") as HTMLButtonElement;
    const popover = el(".coverage-badge__popover");

    const windowEscape = vi.fn();
    window.addEventListener("keydown", windowEscape);
    try {
      toggleBtn.focus();
      toggleBtn.click();
      expect(popover.hidden).toBe(false);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

      toggleBtn.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );

      expect(popover.hidden).toBe(true);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
      expect(badge.hidden).toBe(false);
      expect(document.activeElement).toBe(toggleBtn);
      expect(windowEscape).not.toHaveBeenCalled();
      expect(cutoff.value).toBe("45");
      expect(window.location.search).toBe(searchBeforeEscape);

      // Once the popover is closed, Escape reaches window map-pick cancellation normally.
      pickOnMap();
      expect(el(".map-pick-banner").hidden).toBe(false);
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(el(".map-pick-banner").hidden).toBe(true);
      expect(badge.hidden).toBe(false);
      expect(windowEscape).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", windowEscape);
    }
  });

  it("expands #shortlist-panel, explains a row beside the open list, and updates inspector-open state", async () => {
    const shortlistPanel = el("#shortlist-panel");
    const toggle = el(".shortlist-toggle");
    const drawer = el("#shortlist-drawer");

    expect(shortlistPanel.hidden).toBe(false);
    expect(drawer.hidden).toBe(true);
    expect(toggle.textContent).toContain("Top areas (1)");

    toggle.click();
    expect(drawer.hidden).toBe(false);
    expect(el(".shortlist-drawer__title").textContent).toBe("Top areas");
    expect(drawer.getAttribute("aria-label")).toBe("Top areas");
    expect(
      el(".shortlist-drawer__close").getAttribute("aria-label"),
    ).toBe("Close top areas");
    const row = el(".shortlist-row");
    expect(row.textContent).toContain("Hatfield");

    easeTo.mockClear();
    row.click();
    // The map only moves if a number is hidden, and the list stays.
    expect(easeTo).not.toHaveBeenCalled();
    expect(drawer.hidden).toBe(false);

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
    expect(
      shortlistPanel.classList.contains("shortlist-panel--inspector-open"),
    ).toBe(true);

    el(".inspector-card__close").click();
    expect(el("#inspector-card").hidden).toBe(true);
    expect(
      shortlistPanel.classList.contains("shortlist-panel--inspector-open"),
    ).toBe(false);
  });

  it("converts uncapped rent (4000) to null for the shortlist while filtering when rent is capped", async () => {
    // Load two distinct stations: one affordable (GBP 1,650) and one above the GBP 4,000 slider ceiling (GBP 4,200).
    chooseOffice("Bank");
    const { payload } = next("COMPUTE_ISOCHRONE");
    const computed = engine.computeIsochrone(payload);
    const hatfieldCell = computed.cells.find((c) => c.h3Index === h3Index)!;
    const stratfordCell = computed.cells.find(
      (c) => c.h3Index === secondH3Index,
    )!;
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...computed,
        engineSource: "demo",
        cells: [
          { ...hatfieldCell, p90Mins: 35, medianRent1BedGbp: 1650 },
          { ...stratfordCell, p90Mins: 22, medianRent1BedGbp: 4200 },
        ],
      },
    });

    const toggle = el(".shortlist-toggle");
    const rentSlider = el("#rent-slider") as HTMLInputElement;
    expect(rentSlider.value).toBe("4000");

    // Uncapped rent (4000) converts to null, so even >GBP 4,000 priced cells stay included.
    expect(toggle.textContent).toContain("Top areas (2)");
    toggle.click();
    expect(
      [...document.querySelectorAll(".shortlist-row__station")].map(
        (node) => node.textContent,
      ),
    ).toEqual(["Hatfield", "Stratford"]);
    expect(el(".shortlist-drawer__subtitle").textContent).not.toContain("rent");

    // Capping rent at GBP 2,000 filters out Stratford (GBP 4,200) and leaves Hatfield (GBP 1,650).
    moveSlider(rentSlider, 2000);
    expect(toggle.textContent).toContain("Top areas (1)");
    expect(
      [...document.querySelectorAll(".shortlist-row__station")].map(
        (node) => node.textContent,
      ),
    ).toEqual(["Hatfield"]);
    expect(el(".shortlist-drawer__subtitle").textContent).toContain(
      "rent up to \u00a32,000",
    );

    // Tightening cap below GBP 1,650 leaves 0 matching areas.
    moveSlider(rentSlider, 1200);
    expect(toggle.textContent).toContain("Top areas (0)");
    expect(el(".shortlist-empty").hidden).toBe(false);

    // Returning slider to 4000 restores uncapped null behaviour.
    moveSlider(rentSlider, 4000);
    expect(toggle.textContent).toContain("Top areas (2)");
  });

  it("collapses, hides, and resets the shortlist on Pick on map, mobile sheet expand, and Reset", async () => {
    const shortlistPanel = el("#shortlist-panel");
    const toggle = el(".shortlist-toggle");
    const drawer = el("#shortlist-drawer");

    // Pin Hatfield so the comparison tray can be opened alongside mutual-exclusion checks.
    clickMap();
    const pinExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: pinExplain.requestId,
      explanation: engine.explainHex(
        pinExplain.h3Index,
        pinExplain.mode,
        pinExplain.trip,
        pinExplain.pinA,
        pinExplain.pinB,
      ),
    });
    el(".inspector-card__compare").click();
    el(".inspector-card__close").click();

    // 1. Pick on map collapses and hides the shortlist while the banner is shown.
    toggle.click();
    expect(drawer.hidden).toBe(false);
    pickOnMap();
    expect(drawer.hidden).toBe(true);
    expect(shortlistPanel.hidden).toBe(true);
    expect(el(".map-pick-banner").hidden).toBe(false);

    // Cancelling map pick restores visibility (staying collapsed).
    el(".map-pick-banner__cancel").click();
    expect(shortlistPanel.hidden).toBe(false);
    expect(drawer.hidden).toBe(true);

    // 2. Expanding the mobile control sheet collapses an open shortlist and open comparison tray, and vice versa.
    el(".comparison-toggle").click();
    expect(el("#comparison-tray").hidden).toBe(false);
    const mobileToggle = el(".control-panel__mobile-toggle");
    mobileToggle.click();
    expect(el("#comparison-tray").hidden).toBe(true);
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(true);

    toggle.click();
    expect(drawer.hidden).toBe(false);
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(false);
    mobileToggle.click();
    expect(drawer.hidden).toBe(true);
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(true);

    toggle.click();
    expect(drawer.hidden).toBe(false);
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(false);

    // 3. Reset collapses the shortlist and restores default Best match sorting.
    const [bestBtn, cheapestBtn, fastestBtn] = [
      ...document.querySelectorAll<HTMLButtonElement>(".shortlist-sort__btn"),
    ];
    fastestBtn!.click();
    expect(bestBtn!.getAttribute("aria-pressed")).toBe("false");
    expect(fastestBtn!.getAttribute("aria-pressed")).toBe("true");
    expect(cheapestBtn!.getAttribute("aria-pressed")).toBe("false");

    const cutoff = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoff, 45);

    el(".header-action-btn--reset").click();
    expect(drawer.hidden).toBe(true);
    expect(shortlistPanel.hidden).toBe(false);
    expect(bestBtn!.getAttribute("aria-pressed")).toBe("true");
    expect(cheapestBtn!.getAttribute("aria-pressed")).toBe("false");
    expect(fastestBtn!.getAttribute("aria-pressed")).toBe("false");
    await route();
  });

  it("moves focus to the inspector close button when a shortlist row opens the inspector on narrow viewports", async () => {
    let narrowViewport = true;
    window.matchMedia = (query) =>
      matchWidth(query, narrowViewport ? 1100 : 1920);
    const originalGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation(
      (element: Element, pseudoElt?: string | null) => {
        if (element === el("#shortlist-panel")) {
          const hiddenByMedia =
            narrowViewport &&
            element.classList.contains("shortlist-panel--inspector-open");
          return {
            display: hiddenByMedia ? "none" : "flex",
          } as CSSStyleDeclaration;
        }
        return originalGetComputedStyle(element, pseudoElt);
      },
    );

    const toggle = el(".shortlist-toggle");

    // 1. Narrow viewport: selecting a shortlist row moves focus to inspector close once rendered.
    toggle.click();
    const row = el(".shortlist-row");
    row.focus();
    row.click();
    expect(document.activeElement).toBe(toggle);

    const narrowExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: narrowExplain.requestId,
      explanation: engine.explainHex(
        narrowExplain.h3Index,
        narrowExplain.mode,
        narrowExplain.trip,
        narrowExplain.pinA,
        narrowExplain.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));

    // 2. Narrow viewport: do not steal focus if user moved focus elsewhere while loading.
    el(".inspector-card__close").click();
    // Switch day-kind so the shortlist row asks the worker again instead of replaying from cache.
    document.querySelectorAll<HTMLElement>(".horizon-pill")[1]!.click();
    await route();
    toggle.click();
    el(".shortlist-row").click();
    const searchInput = el('input[aria-label="Search location"]');
    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);

    const movedFocusExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: movedFocusExplain.requestId,
      explanation: engine.explainHex(
        movedFocusExplain.h3Index,
        movedFocusExplain.mode,
        movedFocusExplain.trip,
        movedFocusExplain.pinA,
        movedFocusExplain.pinB,
      ),
    });
    expect(document.activeElement).toBe(searchInput);

    // 3. Wide viewport: the list stays open and keeps the focus.
    narrowViewport = false;
    el(".inspector-card__close").click();
    toggle.click();
    const wideRow = el(".shortlist-row");
    wideRow.focus();
    wideRow.click();
    expect(document.activeElement).toBe(wideRow);

    const wideExplain = nextExplainIfAsked();
    if (wideExplain) {
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: wideExplain.requestId,
        explanation: engine.explainHex(
          wideExplain.h3Index,
          wideExplain.mode,
          wideExplain.trip,
          wideExplain.pinA,
          wideExplain.pinB,
        ),
      });
    }
    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(wideRow);

    // 4. Narrow viewport cached selection: pin Hatfield, close inspector, re-select from Top areas.
    narrowViewport = true;
    el(".shortlist-drawer__close").click();
    el(".inspector-card__compare").click();
    el(".inspector-card__close").click();
    toggle.click();
    const cachedRow = el(".shortlist-row");
    cachedRow.focus();
    cachedRow.click();
    expect(requests).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));
  });

  it("keeps coverage popover and shortlist drawer mutually exclusive while keeping both pills visible", async () => {
    chooseOffice("Bank");
    await route("wasm", [h3Index], ["Tube", "DLR"]);

    // Pin Hatfield and close inspector so the comparison tray can be opened alongside both pills.
    clickMap();
    const pinExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: pinExplain.requestId,
      explanation: engine.explainHex(
        pinExplain.h3Index,
        pinExplain.mode,
        pinExplain.trip,
        pinExplain.pinA,
        pinExplain.pinB,
      ),
    });
    el(".inspector-card__compare").click();
    el(".inspector-card__close").click();

    const badge = el(".coverage-badge");
    const covToggle = el(".coverage-badge__toggle") as HTMLButtonElement;
    const covPopover = el(".coverage-badge__popover");
    const shortlistToggle = el(".shortlist-toggle") as HTMLButtonElement;
    const shortlistDrawer = el("#shortlist-drawer");
    const comparisonToggle = el(".comparison-toggle") as HTMLButtonElement;
    const comparisonTray = el("#comparison-tray");

    // Both pills are visible together by default.
    expect(badge.hidden).toBe(false);
    expect(el("#shortlist-panel").hidden).toBe(false);
    expect(covPopover.hidden).toBe(true);
    expect(shortlistDrawer.hidden).toBe(true);

    // Expanding the shortlist closes an open comparison tray while keeping the coverage pill visible.
    comparisonToggle.click();
    expect(comparisonTray.hidden).toBe(false);
    shortlistToggle.click();
    expect(shortlistDrawer.hidden).toBe(false);
    expect(comparisonTray.hidden).toBe(true);
    expect(badge.hidden).toBe(false);
    expect(covPopover.hidden).toBe(true);

    // Opening the coverage popover collapses the shortlist drawer cleanly.
    covToggle.click();
    expect(covPopover.hidden).toBe(false);
    expect(shortlistDrawer.hidden).toBe(true);

    // Re-expanding the shortlist closes the coverage popover cleanly.
    shortlistToggle.click();
    expect(shortlistDrawer.hidden).toBe(false);
    expect(covPopover.hidden).toBe(true);

    // Expanding the mobile control sheet closes an open coverage popover too.
    covToggle.click();
    expect(covPopover.hidden).toBe(false);
    el(".control-panel__mobile-toggle").click();
    expect(covPopover.hidden).toBe(true);

    // Escape closes an expanded shortlist without hiding the coverage badge.
    shortlistToggle.click();
    expect(shortlistDrawer.hidden).toBe(false);
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(shortlistDrawer.hidden).toBe(true);
    expect(badge.hidden).toBe(false);
  });

  it("collapses an expanded mobile control sheet when opening the coverage popover", async () => {
    chooseOffice("Bank");
    await route("wasm", [h3Index], ["Tube", "DLR"]);

    // Pin Hatfield and close inspector so the comparison tray can be opened.
    clickMap();
    const pinExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: pinExplain.requestId,
      explanation: engine.explainHex(
        pinExplain.h3Index,
        pinExplain.mode,
        pinExplain.trip,
        pinExplain.pinA,
        pinExplain.pinB,
      ),
    });
    el(".inspector-card__compare").click();
    el(".inspector-card__close").click();

    const mobileToggle = el(
      ".control-panel__mobile-toggle",
    ) as HTMLButtonElement;
    const controlPanel = el("#control-panel");
    const covToggle = el(".coverage-badge__toggle") as HTMLButtonElement;
    const covPopover = el(".coverage-badge__popover");
    const comparisonToggle = el(".comparison-toggle") as HTMLButtonElement;
    const comparisonTray = el("#comparison-tray");

    // Opening the coverage popover closes an open comparison tray.
    comparisonToggle.click();
    expect(comparisonTray.hidden).toBe(false);
    covToggle.click();
    expect(covPopover.hidden).toBe(false);
    expect(comparisonTray.hidden).toBe(true);
    covToggle.click();
    expect(covPopover.hidden).toBe(true);

    mobileToggle.click();
    expect(controlPanel.classList.contains("control-panel--expanded")).toBe(
      true,
    );
    expect(mobileToggle.getAttribute("aria-expanded")).toBe("true");
    expect(covPopover.hidden).toBe(true);

    covToggle.click();
    expect(covPopover.hidden).toBe(false);
    expect(controlPanel.classList.contains("control-panel--expanded")).toBe(
      false,
    );
    expect(mobileToggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("collapses an open shortlist drawer when selecting a hex directly on a narrow window's map", async () => {
    window.matchMedia = (query) => matchWidth(query, 1100);
    const toggle = el(".shortlist-toggle");
    const drawer = el("#shortlist-drawer");

    toggle.click();
    expect(drawer.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    clickMap();
    expect(drawer.hidden).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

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
    expect(drawer.hidden).toBe(true);

    // On mobile viewports, clicking a hex on the map also closes an open comparison tray.
    el(".inspector-card__compare").click();
    el(".inspector-card__close").click();
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 768px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    el(".comparison-toggle").click();
    expect(el("#comparison-tray").hidden).toBe(false);
    clickMap();
    expect(el("#comparison-tray").hidden).toBe(true);
    expect(el("#inspector-card").hidden).toBe(false);
  });

  it("collapses an open shortlist drawer when inspecting a place via search", async () => {
    const toggle = el(".shortlist-toggle");
    const drawer = el("#shortlist-drawer");

    toggle.click();
    expect(drawer.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const searchInput = el('[aria-label="Search location"]') as HTMLInputElement;
    searchInput.value = "Hatfield";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    const mainBtn = el(".search-result__main");
    expect(mainBtn.textContent).toContain("Hatfield");
    mainBtn.click();

    expect(drawer.hidden).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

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
    expect(drawer.hidden).toBe(true);
  });

  it("keeps an expanded shortlist drawer open across filter recomputes when a hex is selected", async () => {
    const toggle = el(".shortlist-toggle");
    const drawer = el("#shortlist-drawer");

    // Select a hex so the inspector is open.
    clickMap();
    const initialExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: initialExplain.requestId,
      explanation: engine.explainHex(
        initialExplain.h3Index,
        initialExplain.mode,
        initialExplain.trip,
        initialExplain.pinA,
        initialExplain.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);

    // Expand the shortlist drawer alongside the inspector (wide desktop > 1220px).
    toggle.click();
    expect(drawer.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    // Switch reliability mode from P90 to P50, triggering recomputeIsochrone()
    // and re-selecting the active hex.
    const p50Pill = [
      ...document.querySelectorAll<HTMLButtonElement>(".horizon-pill"),
    ][1]!;
    p50Pill.click();

    expect(drawer.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    await route();
    expect(drawer.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const refreshedExplain = next("EXPLAIN_HEX");
    expect(refreshedExplain.h3Index).toBe(h3Index);
    expect(refreshedExplain.mode).toBe("p50");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refreshedExplain.requestId,
      explanation: engine.explainHex(
        refreshedExplain.h3Index,
        refreshedExplain.mode,
        refreshedExplain.trip,
        refreshedExplain.pinA,
        refreshedExplain.pinB,
      ),
    });

    expect(el("#inspector-card").hidden).toBe(false);
    expect(drawer.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });
});

describe("mobile shell, shortlist sorting, and area filters", () => {
  beforeEach(() => resetAppHarness());
  afterEach(() => cleanupAppHarness());

  it("mounts floating top search and quick chips on mobile (<= 768px) with mutual exclusion and Crime disabled when !hasCrime", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    let isMobile = true;
    const changeListeners: Array<() => void> = [];
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 768px)" ? isMobile : false,
      media: query,
      addEventListener: (_event: string, cb: () => void) => {
        if (query === "(max-width: 768px)") changeListeners.push(cb);
      },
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
      hasCrime: false,
    });
    await route("wasm", [h3Index, secondH3Index]);

    // 1. Search bar is mounted inside the floating mobile top chrome on <= 768px.
    const mobileTopChrome = el(".mobile-top-chrome");
    const mobileSearchSlot = el(".mobile-search-slot");
    expect(mobileTopChrome.hidden).toBe(false);
    expect(mobileSearchSlot.contains(el(".control-panel__search"))).toBe(true);
    expect(el("#control-panel").contains(el(".control-panel__search"))).toBe(
      false,
    );

    // 2. Quick chips reflect state: Crime is disabled when !hasCrime, Compare hidden when 0 pins.
    const filtersChip = el('[data-mobile-chip="filters"]') as HTMLButtonElement;
    const colour = (mode: string) =>
      el(`.map-key [data-overlay-mode="${mode}"]`) as HTMLButtonElement;
    const day = el('select[aria-label="Kind of day"]') as HTMLSelectElement;
    const shortlistChip = el(
      '[data-mobile-chip="shortlist"]',
    ) as HTMLButtonElement;
    const compareChip = el('[data-mobile-chip="compare"]') as HTMLButtonElement;
    expect(el('[data-mobile-chip="transit-lines"]').title).toBe(
      "Show or hide train and tube lines",
    );

    expect(
      [...el(".mobile-quick-chips").children].map((chip) => chip.textContent),
    ).toEqual(["Filters", "Top areas (2)", "Compare (0)", "Train & tube lines"]);
    expect(day.value).toBe("p90");
    expect(colour("commute").classList.contains("is-active")).toBe(true);
    expect(colour("crime").disabled).toBe(true);
    expect(colour("crime").title).toBe(
      "Crime data unavailable in this snapshot",
    );
    expect(compareChip.hidden).toBe(true);
    expect(shortlistChip.textContent).toBe("Top areas (2)");
    expect(
      [filtersChip, shortlistChip, compareChip].map((chip) =>
        chip.getAttribute("aria-controls"),
      ),
    ).toEqual(["control-panel", "shortlist-drawer", "comparison-tray"]);

    // Clicking disabled Crime is a no-op; clicking Rent changes the colours,
    // which are no longer among the filters.
    colour("crime").click();
    expect(colour("commute").classList.contains("is-active")).toBe(true);
    colour("rent").click();
    expect(colour("rent").classList.contains("is-active")).toBe(true);
    expect(colour("commute").classList.contains("is-active")).toBe(false);
    expect(
      filtersChip.querySelector<HTMLElement>(".mobile-chip__dot")?.hidden,
    ).toBe(true);
    colour("commute").click();

    // 3. The day menu switches P90 -> P50 and recomputes isochrone.
    day.value = "p50";
    day.dispatchEvent(new Event("change", { bubbles: true }));
    const { payload: p50Payload } = next("COMPUTE_ISOCHRONE");
    expect(p50Payload.mode).toBe("p50");
    const p50Result = engine.computeIsochrone(p50Payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...p50Result,
        engineSource: "wasm",
        cells: p50Result.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });
    expect(day.value).toBe("p50");
    expect([...day.options].map(({ value }) => value)).toEqual([
      "scheduled",
      "p50",
      "p90",
    ]);

    // 4. Search interaction works from the mobile top search slot and opens bottom Inspector sheet.
    const searchInput = mobileSearchSlot.querySelector<HTMLInputElement>(
      ".search-input",
    )!;
    searchInput.value = "Hatfield";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    mobileSearchSlot
      .querySelector<HTMLButtonElement>(".search-result__main")!
      .click();
    const expReq = next("EXPLAIN_HEX");
    expect(expReq.h3Index).toBe(h3Index);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: expReq.requestId,
      explanation: engine.explainHex(
        expReq.h3Index,
        expReq.mode,
        expReq.trip,
        expReq.pinA,
        expReq.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(
      document.body.classList.contains("app-shell--mobile-sheet-active"),
    ).toBe(true);

    // Add the open area, so Compare (1) appears cleanly in the top row.
    el(".inspector-card__compare").click();
    expect(compareChip.hidden).toBe(false);
    expect(compareChip.textContent).toBe("Compare (1)");

    // 5. Mutual exclusion: tapping Filters covers Inspector; tapping Top areas closes both; tapping Compare closes Top areas.
    filtersChip.click();
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(true);
    expect(el("#inspector-card").hidden).toBe(false);
    expect(await readStylesCss()).toMatch(
      /\.control-panel--expanded ~ \.inspector-card \{\s*visibility: hidden;/,
    );

    shortlistChip.click();
    expect(el("#inspector-card").hidden).toBe(true);
    expect(el("#shortlist-drawer").hidden).toBe(false);
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(false);
    expect(
      document.body.classList.contains("app-shell--mobile-sheet-active"),
    ).toBe(true);

    compareChip.click();
    expect(el("#comparison-tray").hidden).toBe(false);
    expect(el("#shortlist-drawer").hidden).toBe(true);
    expect(
      document.body.classList.contains("app-shell--mobile-sheet-active"),
    ).toBe(true);

    // Closing Comparison restores the default map view and bottom summary pill.
    compareChip.click();
    expect(el("#comparison-tray").hidden).toBe(true);
    expect(
      document.body.classList.contains("app-shell--mobile-sheet-active"),
    ).toBe(false);

    // 6. Resizing to desktop (> 768px) moves searchContainer cleanly back into #control-panel.
    isMobile = false;
    changeListeners.forEach((cb) => cb());
    expect(el("#control-panel").contains(el(".control-panel__search"))).toBe(
      true,
    );
    expect(mobileSearchSlot.contains(el(".control-panel__search"))).toBe(false);
  });

  it("reconciles simultaneously open desktop overlays to a single mobile sheet when resizing to <= 768px", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    let isMobile = false;
    const changeListeners: Array<() => void> = [];
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 768px)" ? isMobile : false,
      media: query,
      addEventListener: (_event: string, cb: () => void) => {
        if (query === "(max-width: 768px)") changeListeners.push(cb);
      },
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
      engineSource: "demo",
    });
    await route("demo", [h3Index, secondH3Index]);

    // Open Inspector and pin two hexes on desktop so Inspector + Comparison are both open.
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

    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#comparison-tray").hidden).toBe(false);

    // Resize from desktop to mobile: only Comparison remains open; Inspector, Shortlist, and Filters are closed.
    isMobile = true;
    changeListeners.forEach((cb) => cb());

    expect(el("#comparison-tray").hidden).toBe(false);
    expect(el("#inspector-card").hidden).toBe(true);
    expect(el("#shortlist-drawer").hidden).toBe(true);
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(false);
    expect(el(".mobile-search-slot").contains(el(".control-panel__search"))).toBe(
      true,
    );

    // Resize back to desktop, reopen Inspector alongside Comparison, enter map-pick mode,
    // resize to mobile, and cancel map-pick: still only ONE sheet remains open.
    isMobile = false;
    changeListeners.forEach((cb) => cb());

    setClickedH3Index(h3Index);
    clickMap();
    expect(el("#inspector-card").hidden).toBe(false);
    expect(el("#comparison-tray").hidden).toBe(false);

    pickOnMap();
    expect(el(".map-pick-banner").hidden).toBe(false);

    isMobile = true;
    changeListeners.forEach((cb) => cb());
    // Picking hides the comparison for now, so its chip reads as closed.
    const compareChip = el('[data-mobile-chip="compare"]');
    expect(compareChip.getAttribute("aria-expanded")).toBe("false");

    el(".map-pick-banner__cancel").click();
    expect(el(".map-pick-banner").hidden).toBe(true);
    const openSheets = [
      !el("#comparison-tray").hidden,
      !el("#inspector-card").hidden,
      !el("#shortlist-drawer").hidden,
      el("#control-panel").classList.contains("control-panel--expanded"),
    ].filter(Boolean);
    expect(openSheets).toHaveLength(1);
    expect(el("#comparison-tray").hidden).toBe(false);
    expect(el("#inspector-card").hidden).toBe(true);
  });

  it("restores keyboard focus to mobile quick chips and inspector close across mobile sheet actions", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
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
      engineSource: "demo",
    });
    await route("demo", [h3Index, secondH3Index]);

    const filtersChip = el('[data-mobile-chip="filters"]') as HTMLButtonElement;
    const compareChip = el('[data-mobile-chip="compare"]') as HTMLButtonElement;
    const shortlistChip = el(
      '[data-mobile-chip="shortlist"]',
    ) as HTMLButtonElement;

    // 1. Closing Shortlist on mobile returns focus to the Top areas quick chip.
    shortlistChip.click();
    expect(el("#shortlist-drawer").hidden).toBe(false);
    const shortlistClose = el(".shortlist-drawer__close") as HTMLButtonElement;
    shortlistClose.focus();
    shortlistClose.click();
    expect(el("#shortlist-drawer").hidden).toBe(true);
    expect(document.activeElement).toBe(shortlistChip);

    // 2. Picking a Shortlist row on mobile moves focus to .inspector-card__close once rendered.
    shortlistChip.click();
    const row = el(".shortlist-row") as HTMLButtonElement;
    row.focus();
    row.click();
    const shortlistExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: shortlistExplain.requestId,
      explanation: engine.explainHex(
        shortlistExplain.h3Index,
        shortlistExplain.mode,
        shortlistExplain.trip,
        shortlistExplain.pinA,
        shortlistExplain.pinB,
      ),
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(document.activeElement).toBe(el(".inspector-card__close"));

    // Inspecting a hex and pinning it for comparison does NOT activate the Filters dot.
    expect(
      filtersChip.querySelector<HTMLElement>(".mobile-chip__dot")?.hidden,
    ).toBe(true);
    expect(filtersChip.getAttribute("aria-label")).toBe("Filters");

    // Pin the inspected area so Compare chip appears, then open Comparison sheet.
    el(".inspector-card__compare").click();
    expect(compareChip.hidden).toBe(false);
    expect(
      filtersChip.querySelector<HTMLElement>(".mobile-chip__dot")?.hidden,
    ).toBe(true);
    expect(filtersChip.getAttribute("aria-label")).toBe("Filters");
    compareChip.click();
    expect(el("#comparison-tray").hidden).toBe(false);

    // 3. Closing Comparison on mobile returns focus to the Compare quick chip.
    const comparisonClose = el(".comparison-tray__close") as HTMLButtonElement;
    comparisonClose.focus();
    comparisonClose.click();
    expect(el("#comparison-tray").hidden).toBe(true);
    expect(document.activeElement).toBe(compareChip);

    // 4. Clear All in Comparison on mobile hides Compare chip and returns focus to Filters quick chip.
    compareChip.click();
    const clearAllBtn = el(".comparison-tray__clear") as HTMLButtonElement;
    clearAllBtn.focus();
    clearAllBtn.click();
    expect(el("#comparison-panel").hidden).toBe(true);
    expect(compareChip.hidden).toBe(true);
    expect(document.activeElement).toBe(filtersChip);

    // 5. Closing Filters via header close button returns focus to Filters quick chip.
    filtersChip.click();
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(true);
    const filtersClose = el(
      "#control-panel .header-action-btn--close",
    ) as HTMLButtonElement;
    filtersClose.focus();
    filtersClose.click();
    expect(
      el("#control-panel").classList.contains("control-panel--expanded"),
    ).toBe(false);
    expect(document.activeElement).toBe(filtersChip);

    // 6. Closing Inspector via header close button returns focus to Top areas quick chip.
    shortlistChip.click();
    const firstRow = el(".shortlist-row") as HTMLButtonElement;
    firstRow.focus();
    firstRow.click();
    const inspectorCloseExplain = nextExplainIfAsked();
    if (inspectorCloseExplain) {
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: inspectorCloseExplain.requestId,
        explanation: engine.explainHex(
          inspectorCloseExplain.h3Index,
          inspectorCloseExplain.mode,
          inspectorCloseExplain.trip,
          inspectorCloseExplain.pinA,
          inspectorCloseExplain.pinB,
        ),
      });
    }
    expect(el("#inspector-card").hidden).toBe(false);
    const inspectorClose = el(".inspector-card__close") as HTMLButtonElement;
    inspectorClose.focus();
    inspectorClose.click();
    expect(el("#inspector-card").hidden).toBe(true);
    expect(document.activeElement).toBe(shortlistChip);

    // 7. Closing Inspector via Escape while focused inside returns focus to Top areas quick chip.
    shortlistChip.click();
    const secondRow = el(".shortlist-row") as HTMLButtonElement;
    secondRow.focus();
    secondRow.click();
    const inspectorEscapeExplain = nextExplainIfAsked();
    if (inspectorEscapeExplain) {
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: inspectorEscapeExplain.requestId,
        explanation: engine.explainHex(
          inspectorEscapeExplain.h3Index,
          inspectorEscapeExplain.mode,
          inspectorEscapeExplain.trip,
          inspectorEscapeExplain.pinA,
          inspectorEscapeExplain.pinB,
        ),
      });
    }
    expect(el("#inspector-card").hidden).toBe(false);
    const inspectorEscapeFocus = el(
      ".inspector-card__close",
    ) as HTMLButtonElement;
    inspectorEscapeFocus.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(el("#inspector-card").hidden).toBe(true);
    expect(document.activeElement).toBe(shortlistChip);
  });

  it("renders neighbourhood details, quick trips, and live-updated listing links in the inspector", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    setClickedH3Index(h3Index);
    window.history.replaceState(null, "", "/");

    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    const initReq = next("INIT");
    const areaFigures = {
      h3Indexes: [h3Index, "a", "b"],
      schoolWalkMins: { good_any: Uint8Array.of(3, 30, 30) },
    };
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      areaFigures,
    });
    await route("wasm");
    listeners.get("style.load")?.({});

    clickMap();
    const q = next("EXPLAIN_HEX");
    const explanation = engine.explainHex(q.h3Index, q.mode, q.trip, q.pinA, q.pinB);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: q.requestId,
      explanation,
    });

    const { crime } = explanation;
    const sentence = describeArea(areaFigures, q.h3Index, "good_any", crime);
    expect(sentence).not.toBe("");
    expect(el(".area-answer__stands-out").textContent).toBe(`${sentence}.`);
    expect(el(".inspector-card__area").textContent).toContain("AL10");
    expect(el(".inspector-tax").textContent).toContain("Council Tax (Band D)");
    // Hatfield is outside the fare zones, but its trains take contactless.
    const cost = el('[data-section="cost"] > summary').textContent;
    expect(cost).toMatch(/^Monthly costUp to \u00a3[\d,]+\/moRent .*Travel up to \u00a3476\.67$/);
    expect(el(".inspector-neighbourhood").textContent).toContain("Amenities");
    expect(el('[data-section="environment"]').textContent).toContain("Gigabit");
    expect(el(".inspector-quick-trips").textContent).toContain("Soho");
    expect(el(".inspector-quick-trips").textContent).toContain("Heathrow");

    // Pin the area and expand the comparison tray so both listing surfaces are live.
    el(".inspector-card__compare").click();
    el(".comparison-toggle").click();
    expect(el("#comparison-tray").hidden).toBe(false);

    const zooplaLink = () =>
      Array.from(
        document.querySelectorAll<HTMLAnchorElement>(".listing-pill"),
      ).find((a) => a.textContent === "Zoopla")!;
    const comparisonZooplaLink = () =>
      Array.from(
        document.querySelectorAll<HTMLAnchorElement>(".comparison-listing-link"),
      ).find((a) => a.textContent === "Zoopla")!;

    // Default maxRentGbp is 4000 (uncapped), so price_max is omitted.
    expect(zooplaLink().href).toBe(
      "https://www.zoopla.co.uk/to-rent/property/al10/?beds_min=1&beds_max=1",
    );
    expect(comparisonZooplaLink().href).toBe(
      "https://www.zoopla.co.uk/to-rent/property/al10/?beds_min=1&beds_max=1",
    );

    // Lowering the rent slider updates both the inspector and comparison tray Zoopla links live.
    const rentSlider = el("#rent-slider") as HTMLInputElement;
    moveSlider(rentSlider, 2100);
    expect(zooplaLink().href).toBe(
      "https://www.zoopla.co.uk/to-rent/property/al10/?beds_min=1&beds_max=1&price_max=2100",
    );
    expect(comparisonZooplaLink().href).toBe(
      "https://www.zoopla.co.uk/to-rent/property/al10/?beds_min=1&beds_max=1&price_max=2100",
    );
  });

  it("wires Cheapest sort and Max crime filter across URL state, hexagon properties, reachability summary, mobile Filters dot, and Reset", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    window.history.replaceState(null, "", "/?maxCrime=80&sort=rent");

    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      hasCrime: true,
    });
    const isoReq = next("COMPUTE_ISOCHRONE");
    const full = engine.computeIsochrone(isoReq.payload);
    const lowCrimeHex = full.cells[0]!;
    const highCrimeHex = full.cells[1]!;
    const customCells = [
      {
        ...lowCrimeHex,
        p90Mins: 28,
        scheduledMins: 24,
        medianRent1BedGbp: 1600,
        crimeRatePer1k: 45,
        bestStationId: "safe_station",
        bestStationName: "Safe Station",
      },
      {
        ...highCrimeHex,
        p90Mins: 20,
        scheduledMins: 18,
        medianRent1BedGbp: 1500,
        crimeRatePer1k: 120,
        bestStationId: "high_crime_station",
        bestStationName: "High Crime Station",
      },
    ];
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: { ...full, cells: customCells },
    });
    listeners.get("style.load")?.({});

    const cheapestBtn = el('[data-shortlist-sort="rent"]') as HTMLButtonElement;
    const crime80Btn = el('[data-max-crime="80"]') as HTMLButtonElement;
    const crimeAnyBtn = el('[data-max-crime="any"]') as HTMLButtonElement;
    const filtersDot = el(".mobile-chip__dot");
    const shortlistChip = el('[data-mobile-chip="shortlist"]');

    // Booted from ?maxCrime=80&sort=rent: active buttons, filtered map/summary/shortlist, and mobile Filters dot.
    expect(window.location.search).toBe("?maxCrime=80&sort=rent");
    expect(cheapestBtn.getAttribute("aria-pressed")).toBe("true");
    expect(crime80Btn.getAttribute("aria-pressed")).toBe("true");
    expect(filtersDot.hidden).toBe(false);
    expect(el('[data-mobile-chip="filters"]').getAttribute("aria-label")).toBe(
      "Filters (active)",
    );
    expect(shortlistChip.textContent).toBe("Top areas (1)");
    expect(el(".reach-stat__value").textContent).toBe("1");

    // Hexagon properties say that only the low-crime hex fits.
    expect(features().map((f) => f.fits)).toEqual([
      true,
      false,
    ]);

    // Clearing Max crime to Any updates URL, hexagon properties, reachability count, shortlist count, and mobile Filters dot.
    crimeAnyBtn.click();
    expect(window.location.search).toBe("?sort=rent");
    expect(filtersDot.hidden).toBe(true);
    expect(shortlistChip.textContent).toBe("Top areas (2)");
    expect(el(".reach-stat__value").textContent).toBe("2");
    expect(features().map((f) => f.fits)).toEqual([
      true,
      true,
    ]);

    // Re-applying <=80 and clicking Reset restores defaults for both maxCrime and sort.
    crime80Btn.click();
    expect(window.location.search).toBe("?maxCrime=80&sort=rent");
    expect(filtersDot.hidden).toBe(false);

    el(".header-action-btn--reset").click();
    const resetIso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: { ...full, requestId: resetIso.payload.requestId, cells: customCells },
    });
    expect(window.location.search).toBe("");
    expect(cheapestBtn.getAttribute("aria-pressed")).toBe("false");
    expect(el('[data-shortlist-sort="best"]').getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(crimeAnyBtn.getAttribute("aria-pressed")).toBe("true");
    expect(filtersDot.hidden).toBe(true);
    expect(el(".reach-stat__value").textContent).toBe("2");
  });

  it("ignores ?maxCrime and hides Max crime controls when INIT_READY reports hasCrime: false", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    window.history.replaceState(null, "", "/?maxCrime=80&sort=rent");

    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCrime: false,
    });
    const isoReq = next("COMPUTE_ISOCHRONE");
    const full = engine.computeIsochrone(isoReq.payload);
    const cellsNoCrime = full.cells.slice(0, 2).map((c, idx) => ({
      ...c,
      p90Mins: 25 + idx * 5,
      scheduledMins: 20 + idx * 5,
      crimeRatePer1k: 0,
      bestStationId: `st_${idx}`,
      bestStationName: `Station ${idx}`,
    }));
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: { ...full, engineSource: "wasm", cells: cellsNoCrime },
    });

    // maxCrime is dropped from URL while sort=rent persists; crime filter row is hidden and hexes remain visible.
    expect(window.location.search).toBe("?sort=rent");
    expect(el(".shortlist-crime-filter").hidden).toBe(true);
    expect(el(".mobile-chip__dot").hidden).toBe(true);
    expect(el(".reach-stat__value").textContent).toBe("2");
    expect(el('[data-mobile-chip="shortlist"]').textContent).toBe(
      "Top areas (2)",
    );
  });

  it("wires ShortlistPanel sort clicks to URL state, Reset, and survives subsequent filter updates", async () => {
    vi.resetModules();
    requests.length = 0;
    listeners.clear();
    onceListeners.clear();
    window.history.replaceState(null, "", "/");

    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    stubTestWorker();

    await import("../src/main");
    rememberNothing();
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
    });
    await route();
    listeners.get("style.load")?.({});

    const bestBtn = el('[data-shortlist-sort="best"]') as HTMLButtonElement;
    const cheapestBtn = el('[data-shortlist-sort="rent"]') as HTMLButtonElement;
    const fastestBtn = el(
      '[data-shortlist-sort="commute"]',
    ) as HTMLButtonElement;
    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    const cutoffSlider = el("#cutoff-slider") as HTMLInputElement;
    const rentSlider = el("#rent-slider") as HTMLInputElement;

    expect(window.location.search).toBe("?a=kings_cross");
    expect(resetBtn.disabled).toBe(true);
    expect(bestBtn.getAttribute("aria-pressed")).toBe("true");

    // Clicking Cheapest updates URL, enables Reset on a sort-only change, and survives a rent filter update.
    cheapestBtn.click();
    expect(window.location.search).toBe("?sort=rent");
    expect(resetBtn.disabled).toBe(false);
    expect(cheapestBtn.getAttribute("aria-pressed")).toBe("true");

    moveSlider(rentSlider, 2100);
    expect(window.location.search).toBe("?rent=2100&sort=rent");
    expect(cheapestBtn.getAttribute("aria-pressed")).toBe("true");

    moveSlider(rentSlider, 4000);
    expect(window.location.search).toBe("?sort=rent");
    expect(resetBtn.disabled).toBe(false);

    // Clicking Fastest updates URL, keeps Reset enabled on a sort-only change, and survives a cutoff filter update.
    fastestBtn.click();
    expect(window.location.search).toBe("?sort=commute");
    expect(resetBtn.disabled).toBe(false);
    expect(fastestBtn.getAttribute("aria-pressed")).toBe("true");

    moveSlider(cutoffSlider, 45);
    expect(window.location.search).toBe("?cutoff=45&sort=commute");
    expect(fastestBtn.getAttribute("aria-pressed")).toBe("true");

    moveSlider(cutoffSlider, 60);
    expect(window.location.search).toBe("?sort=commute");
    expect(resetBtn.disabled).toBe(false);

    // Clicking Best match omits sort from the URL and disables Reset once all state is back at defaults.
    bestBtn.click();
    expect(window.location.search).toBe("?a=kings_cross");
    expect(bestBtn.getAttribute("aria-pressed")).toBe("true");
    expect(resetBtn.disabled).toBe(true);
  });
});
