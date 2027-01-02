// @vitest-environment jsdom
import {
  addLayer,
  bootstrapDemoApp,
  cleanupAppHarness,
  clickMap,
  el,
  engine,
  features,
  h3Index,
  hover,
  kindsOfDay,
  listeners,
  next,
  nextExplainIfAsked,
  rememberNothing,
  reply,
  requests,
  resetPort,
  route,
  routeLines,
  routeStops,
  setPaintProperty,
} from "./appTestHarness";
import { latLngToCell } from "h3-js";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { getHexFillColorExpression, getHexFillOpacityExpression } from "../src/map/hexLayer";
import { createInitialAppState, type AppState } from "../src/state/appState";
import { createControlPanel } from "../src/ui/controlPanel";
import { hasNonDefaultState } from "../src/ui/filters/changed";
import type { ControlPanelHandlers } from "../src/ui/filters/view";
import { getOfficeHub, hubToPinInput } from "../src/worker/types";
import { moveSlider } from "./moveSlider";
import { finishGoingBack } from "./setup";
import {
  chooseOffice,
  pickOnMap,
  removeWorkplace,
  workplaceBox,
} from "./workplaceBoxes";

describe("URL state, time selector, rent bands, Share, and Reset", () => {
  beforeEach(bootstrapDemoApp);
  afterEach(() => cleanupAppHarness());

  it("hydrates search state from URL query parameters on startup", async () => {
    vi.resetModules();
    requests.length = 0;
    addLayer.mockClear();
    resetPort();
    window.history.replaceState(
      null,
      "",
      `/?mode=scheduled&trip=evening&a=bank&couple=1&b=victoria&cutoff=45&overlay=rent&hex=${h3Index}`,
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';

    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });

    const computeReq = next("COMPUTE_ISOCHRONE");
    expect(computeReq.payload).toMatchObject({
      mode: "scheduled",
      trip: "evening",
      maxCutoffMins: 45,
      pinA: { hubId: "bank_monument", label: "Bank" },
      pinB: { hubId: "victoria", label: "Victoria" },
    });

    const result = engine.computeIsochrone(computeReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...result,
        engineSource: "demo",
        cells: result.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    listeners.get("style.load")?.({});

    expect(addLayer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "commute-hexes-fill",
        paint: expect.objectContaining({
          "fill-color": getHexFillColorExpression("rent"),
          "fill-opacity": getHexFillOpacityExpression("rent"),
        }),
      }),
    );

    expect(el(".horizon-pill:first-child").getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(
      (el('select[aria-label="Trip"]') as HTMLSelectElement).value,
    ).toBe("evening");
    expect(workplaceBox("B")!.value).toBe("Victoria");
    expect((el("#cutoff-slider") as HTMLInputElement).value).toBe("45");
    expect(
      el('.map-key__colours button[data-overlay-mode="rent"]').classList.contains(
        "is-active",
      ),
    ).toBe(true);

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
  });

  it("hydrates legacy hub URL slugs into custom pins without activating any of the 7 preset buttons", async () => {
    vi.resetModules();
    requests.length = 0;
    resetPort();
    window.history.replaceState(
      null,
      "",
      "/?a=farringdon&couple=1&b=london_bridge",
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';

    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });

    const computeReq = next("COMPUTE_ISOCHRONE");
    expect(computeReq.payload.pinA).toEqual({
      lat: 51.5203,
      lng: -0.1053,
      label: "Farringdon",
    });
    expect(computeReq.payload.pinA.hubId).toBeUndefined();
    expect(computeReq.payload.pinB).toEqual({
      lat: 51.5052,
      lng: -0.0864,
      label: "London Bridge",
    });
    expect(computeReq.payload.pinB?.hubId).toBeUndefined();

    // The second workplace is in view, so More options does not count it.
    const more = el("#control-panel .fold--group");
    expect(more.hasAttribute("open")).toBe(false);
    expect(more.contains(workplaceBox("B"))).toBe(false);
    expect(more.querySelector(".fold__value")!.textContent).toBe("");
    for (const slot of ["A", "B"] as const) {
      workplaceBox(slot)!.click();
      const offices = workplaceBox(slot)!.closest(".work-field")!;
      expect(offices.querySelectorAll(".hub-chip")).toHaveLength(7);
      expect(offices.querySelector(".hub-chip.is-active")).toBeNull();
    }
  });

  it("syncs control changes to window.location.search via replaceState", async () => {
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    expect(window.location.search).toBe("?a=kings_cross");

    el(".horizon-pill:first-child").click();
    await route();
    expect(window.location.search).toBe("?mode=scheduled");

    const cutoff = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoff, 45);
    expect(window.location.search).toBe("?mode=scheduled&cutoff=45");

    chooseOffice("Canary Wharf", "B");
    await route();
    expect(window.location.search).toBe("?mode=scheduled&cutoff=45&couple=1");
    expect(replaceSpy).toHaveBeenCalled();
  });

  it("switches between Scheduled, P50 and P90 in area details, in place", async () => {
    const explain = async () => {
      const request = next("EXPLAIN_HEX");
      const { h3Index, mode, trip, pinA, pinB, requestId } = request;
      const explanation = engine.explainHex(h3Index, mode, trip, pinA, pinB);
      await reply({ type: "EXPLAIN_RESULT", requestId, explanation });
      return mode;
    };
    const time = (mode: string) => el(`.horizon-stat[data-mode="${mode}"]`);
    const pressed = () =>
      [...document.querySelectorAll<HTMLElement>(".horizon-stat")]
        .filter((stat) => stat.getAttribute("aria-pressed") === "true")
        .map((stat) => stat.dataset.mode);
    clickMap();
    await explain();
    expect(pressed()).toEqual(["p90"]);
    el(".inspector-card__body").scrollTop = 40;

    for (const mode of ["p50", "scheduled"]) {
      time(mode).focus();
      time(mode).click();
      // Show the choice at once, and keep details open while routes load.
      const check = () => {
        expect(el("#inspector-card").hidden).toBe(false);
        expect(pressed()).toEqual([mode]);
        expect(document.activeElement).toBe(time(mode));
        expect(el(".inspector-card__body").scrollTop).toBe(40);
      };
      check();
      expect(window.location.search).toContain(`mode=${mode}`);
      expect(kindsOfDay()).toContain(mode === "p50" ? "Typical day*" : "Scheduled*");
      await route();
      check();
      expect(await explain()).toBe(mode);
      check();
    }

    time("scheduled").click();
    expect(requests).toHaveLength(0);

    // Press again while the last choice is still loading its route. A redraw
    // must also leave the boxes in place, or it would lose a click under way.
    const p90 = time("p90");
    time("p50").click();
    await route();
    p90.click();
    expect(el("#inspector-card").hidden).toBe(false);
    expect(pressed()).toEqual(["p90"]);
    requests.length = 0;
    time("p50").click();
    await route();
    await explain();
    expect(time("p90")).toBe(p90);
  });

  it("colours the map for the chosen view even if its search fails", async () => {
    el(".horizon-pill:first-child").click();
    const { payload } = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ERROR",
      requestId: payload.requestId,
      message: "Routing failed",
    });
    const { activeMins, scheduledMins, p90Mins } = features()[0]!;
    expect(scheduledMins).not.toBe(p90Mins);
    expect(activeMins).toBe(scheduledMins);

    // Those areas are out of date, so the next change is not silent and clears
    // the map if it fails too.
    el(".horizon-pill:nth-child(2)").click();
    const retry = next("COMPUTE_ISOCHRONE");
    expect(el("#control-panel").textContent).toContain("Updating");
    expect(el(".reach-stat__value").textContent).toBe("\u2014");
    await reply({
      type: "ERROR",
      requestId: retry.payload.requestId,
      message: "Routing failed",
    });
    expect(features()).toHaveLength(0);
  });

  it("clears an unmapped URL hex after routing so it is not re-serialized", async () => {
    vi.resetModules();
    requests.length = 0;
    resetPort();
    const unmappedHex = latLngToCell(51.5007, -0.1246, 9);
    expect(unmappedHex).not.toBe(h3Index);
    window.history.replaceState(null, "", `/?mode=scheduled&hex=${unmappedHex}`);
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';

    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();
    listeners.get("style.load")?.({});

    expect(requests).toHaveLength(0);
    expect(window.location.search).toBe("?mode=scheduled");

    const cutoff = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoff, 45);
    expect(window.location.search).toBe("?mode=scheduled&cutoff=45");
  });

  it("switches the inline time selector between morning and evening, syncs URL, and refreshes open inspector", async () => {
    const tripSelect = () =>
      el('select[aria-label="Trip"]') as HTMLSelectElement;
    const timeSelect = () => el("#commute-time-select") as HTMLSelectElement;
    const timeLabel = () => timeSelect().labels![0]!.textContent;
    const optionLabels = () =>
      [...timeSelect().options].map((opt) => opt.textContent);

    // Default morning state: Arrive by 09:00, 11 options from 07:30 to 10:00.
    expect(timeLabel()).toBe("Arrive by");
    expect(tripSelect().value).toBe("morning");
    expect(timeSelect().value).toBe("540");
    expect(optionLabels()[0]).toBe("07:30");
    expect(optionLabels().at(-1)).toBe("10:00");
    expect(optionLabels()).toHaveLength(11);
    expect(el(".trip-note").hidden).toBe(true);

    // Open inspector card on Hatfield first so we verify time changes refresh it.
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

    // Change morning arrival to 08:30 (510).
    timeSelect().value = "510";
    timeSelect().dispatchEvent(new Event("change", { bubbles: true }));
    expect(window.location.search).toBe(`?am=0830&hex=${h3Index}`);
    expect(requests[0]).toMatchObject({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        morningArriveMins: 510,
        eveningDepartMins: 1050,
      },
    });
    await route("demo");
    expect(timeSelect().value).toBe("510");
    expect(el(".trip-note").hidden).toBe(false);
    expect(el(".trip-note").textContent).toContain("as long at any time");

    // Open inspector refreshes automatically with the new morning time.
    const refreshedAmExplain = next("EXPLAIN_HEX");
    expect(refreshedAmExplain.morningArriveMins).toBe(510);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refreshedAmExplain.requestId,
      explanation: engine.explainHex(
        refreshedAmExplain.h3Index,
        refreshedAmExplain.mode,
        refreshedAmExplain.trip,
        refreshedAmExplain.pinA,
        refreshedAmExplain.pinB,
        {
          morningArriveMins: refreshedAmExplain.morningArriveMins,
          eveningDepartMins: refreshedAmExplain.eveningDepartMins,
        },
      ),
    });
    expect(el(".inspector-card .inspector-section > h4").textContent).toBe(
      "Times (Weekday Morning \u00b7 by 08:30)",
    );

    // Switch to evening: Leave at 17:30, 13 options from 16:30 to 19:30.
    tripSelect().value = "evening";
    tripSelect().dispatchEvent(new Event("change", { bubbles: true }));
    await route("wasm");
    const eveningExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: eveningExplain.requestId,
      explanation: engine.explainHex(
        eveningExplain.h3Index,
        eveningExplain.mode,
        eveningExplain.trip,
        eveningExplain.pinA,
        eveningExplain.pinB,
      ),
    });
    expect(timeLabel()).toBe("Leave at");
    expect(timeSelect().value).toBe("1050");
    expect(optionLabels()[0]).toBe("16:30");
    expect(optionLabels().at(-1)).toBe("19:30");
    expect(optionLabels()).toHaveLength(13);

    // Change evening departure to 18:00 (1080) on WASM: demo caveat stays hidden.
    timeSelect().value = "1080";
    timeSelect().dispatchEvent(new Event("change", { bubbles: true }));
    expect(window.location.search).toBe(
      `?trip=evening&am=0830&pm=1800&hex=${h3Index}`,
    );
    expect(requests[0]).toMatchObject({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        trip: "evening",
        morningArriveMins: 510,
        eveningDepartMins: 1080,
      },
    });
    await route("wasm");
    expect(timeSelect().value).toBe("1080");
    expect(el(".trip-note").hidden).toBe(true);
    const refreshedPmExplain = next("EXPLAIN_HEX");
    expect(refreshedPmExplain.eveningDepartMins).toBe(1080);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: refreshedPmExplain.requestId,
      explanation: engine.explainHex(
        refreshedPmExplain.h3Index,
        refreshedPmExplain.mode,
        refreshedPmExplain.trip,
        refreshedPmExplain.pinA,
        refreshedPmExplain.pinB,
      ),
    });
    expect(el(".inspector-card .inspector-section > h4").textContent).toBe(
      "Times (Weekday Evening \u00b7 from 18:00)",
    );
  });

  it("opens old late Saturday links as the default trip and tidies the URL", async () => {
    vi.resetModules();
    requests.length = 0;
    resetPort();
    window.history.replaceState(
      null,
      "",
      "/?mode=sat_late&trip=evening&am=08:30&pm=1800&sat=00:00",
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';

    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });

    const computeReq = next("COMPUTE_ISOCHRONE");
    expect(computeReq.payload).toMatchObject({
      mode: "p90",
      trip: "morning",
      morningArriveMins: 510,
      eveningDepartMins: 1080,
    });
    const result = engine.computeIsochrone(computeReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...result,
        engineSource: "demo",
        cells: result.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });

    const tripSelect = el(
      'select[aria-label="Trip"]',
    ) as HTMLSelectElement;
    expect(tripSelect.value).toBe("morning");
    expect(kindsOfDay()).toEqual(["Scheduled", "Typical day", "Bad day*"]);
    expect((el("#commute-time-select") as HTMLSelectElement).value).toBe("510");
    expect(el('[role="alert"]').hidden).toBe(true);
    expect(window.location.search).toBe("?am=0830&pm=1800");
  });

  it("switches bedroom rent bands instantly without worker recompute and updates map, legend, tooltip, inspector, and URL", async () => {
    const bedButtons = () => [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Property size for monthly rent"] button',
      ),
    ];
    const rentSliderLabel = () =>
      document.querySelector<HTMLLabelElement>('label[for="rent-slider"]')!
        .textContent;
    const legendTitle = () =>
      el(".map-key__title").textContent;
    const overlayRentBtn = el(
      '.map-key__colours button[data-overlay-mode="rent"]',
    );

    // Default state: 1-bed selected, no beds= param in URL.
    expect(bedButtons().map((btn) => btn.textContent)).toEqual([
      "1-bed",
      "2-bed",
      "3-bed",
      "All",
    ]);
    expect(bedButtons()[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(rentSliderLabel()).toBe("Max 1-Bed Monthly Rent");
    expect(window.location.search).toBe("?a=kings_cross");

    // Switch overlay to Rent Band and open inspector on Hatfield.
    overlayRentBtn.click();
    expect(legendTitle()).toBe("1-bed rent a month");

    clickMap();
    const explainReq = next("EXPLAIN_HEX");
    const hatfieldExp = engine.explainHex(
      explainReq.h3Index,
      explainReq.mode,
      explainReq.trip,
      explainReq.pinA,
      explainReq.pinB,
    );
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: hatfieldExp,
    });
    expect(el("#inspector-card").hidden).toBe(false);
    expect(requests).toHaveLength(0);

    const expectedByBand = [
      {
        index: 1,
        band: "2bed" as const,
        query: `?beds=2&overlay=rent&hex=${h3Index}`,
        sliderLabel: "Max 2-Bed Monthly Rent",
        legend: "2-bed rent a month",
        inspectorLabel: "Illustrative 2-Bed Rent",
        rent: hatfieldExp.medianRent2BedGbp!,
        tooltipBand: "2-bed",
      },
      {
        index: 2,
        band: "3bed" as const,
        query: `?beds=3&overlay=rent&hex=${h3Index}`,
        sliderLabel: "Max 3-Bed Monthly Rent",
        legend: "3-bed rent a month",
        inspectorLabel: "Illustrative 3-Bed Rent",
        rent: hatfieldExp.medianRent3BedGbp!,
        tooltipBand: "3-bed",
      },
      {
        index: 3,
        band: "all" as const,
        query: `?beds=all&overlay=rent&hex=${h3Index}`,
        sliderLabel: "Max All-Sizes Monthly Rent",
        legend: "All-sizes rent a month",
        inspectorLabel: "Illustrative All-Sizes Rent",
        rent: hatfieldExp.medianRentGbp,
        tooltipBand: "All",
      },
      {
        index: 0,
        band: "1bed" as const,
        query: `?overlay=rent&hex=${h3Index}`,
        sliderLabel: "Max 1-Bed Monthly Rent",
        legend: "1-bed rent a month",
        inspectorLabel: "Illustrative 1-Bed Rent",
        rent: hatfieldExp.medianRent1BedGbp!,
        tooltipBand: "1-bed",
      },
    ];

    for (const step of expectedByBand) {
      bedButtons()[step.index]!.click();

      // Zero worker calls on bedroom switch.
      expect(requests).toHaveLength(0);
      expect(window.location.search).toBe(step.query);
      expect(bedButtons()[step.index]!.getAttribute("aria-pressed")).toBe(
        "true",
      );
      expect(rentSliderLabel()).toBe(step.sliderLabel);
      expect(legendTitle()).toBe(step.legend);

      const featureProps = features()[0]!;
      expect(featureProps.medianRentGbp).toBe(step.rent);
      expect(featureProps.rentBedrooms).toBe(step.band);

      expect(el(".housing-metric:first-child .housing-metric__label").textContent).toBe(
        step.inspectorLabel,
      );
      expect(el(".housing-metric:first-child .housing-metric__value").textContent).toBe(
        `\u00a3${step.rent.toLocaleString("en-GB")}/mo`,
      );
      expect(el(".housing-metric:last-child .housing-metric__label").textContent).toBe(
        "Illustrative Sold Price (all types)",
      );

      hover({ x: 200, y: 300 }, featureProps);
      expect(el(".map-tooltip").textContent).toContain(
        `Rent (${step.tooltipBand}) \u00a3${step.rent.toLocaleString("en-GB")}/mo`,
      );
    }

    // Tight rent cap excludes higher bedroom bands immediately in reachability summary.
    const rentSlider = el("#rent-slider") as HTMLInputElement;
    const capBetween1And2 = Math.floor(
      ((hatfieldExp.medianRent1BedGbp! + hatfieldExp.medianRent2BedGbp!) / 2) /
        100,
    ) * 100;
    moveSlider(rentSlider, capBetween1And2);
    expect(el(".reach-stat__value").textContent).toBe("1");

    bedButtons()[1]!.click();
    expect(requests).toHaveLength(0);
    expect(el(".reach-stat__value").textContent).toBe("0");
  });

  it("hydrates bedroom rent band from URL query parameter on startup", async () => {
    vi.resetModules();
    requests.length = 0;
    resetPort();
    window.history.replaceState(null, "", "/?beds=2bed&overlay=rent");
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';

    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();
    listeners.get("style.load")?.({});

    const bedButtons = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Property size for monthly rent"] button',
      ),
    ];
    expect(bedButtons[1]!.getAttribute("aria-pressed")).toBe("true");
    expect(
      document.querySelector<HTMLLabelElement>('label[for="rent-slider"]')!
        .textContent,
    ).toBe("Max 2-Bed Monthly Rent");
    expect(
      el(".map-key__title").textContent,
    ).toBe("2-bed rent a month");
    expect(features()[0]!.rentBedrooms).toBe("2bed");

    // Switching band canonicalizes the URL param without re-querying the worker.
    bedButtons[2]!.click();
    expect(requests).toHaveLength(0);
    expect(window.location.search).toBe("?beds=3&overlay=rent");
    bedButtons[1]!.click();
    expect(window.location.search).toBe("?beds=2&overlay=rent");
  });

  it("copies the synced URL via Share, shows timed feedback, and handles clipboard errors", async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const originalExecCommand = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );
    vi.useFakeTimers();
    try {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });

      const shareBtn = el(".share-button") as HTMLButtonElement;
      const statusEl = el(".header-actions .sr-only");
      expect(shareBtn.textContent).toBe("Share");
      expect(statusEl.getAttribute("aria-live")).toBe("polite");

      // Mutate state so the shared URL includes active parameters.
      const cutoff = el("#cutoff-slider") as HTMLInputElement;
      moveSlider(cutoff, 45);

      shareBtn.click();
      await vi.advanceTimersByTimeAsync(0);

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining("?a=kings_cross&cutoff=45"),
      );
      expect(shareBtn.textContent).toBe("Link copied");
      expect(shareBtn.classList.contains("is-copied")).toBe(true);
      expect(statusEl.textContent).toBe("Link copied to clipboard.");

      // A second click resets the 2000ms timer cleanly.
      vi.advanceTimersByTime(1500);
      shareBtn.click();
      await vi.advanceTimersByTimeAsync(0);
      vi.advanceTimersByTime(1000);
      expect(shareBtn.textContent).toBe("Link copied");
      vi.advanceTimersByTime(1000);
      expect(shareBtn.textContent).toBe("Share");
      expect(shareBtn.classList.contains("is-copied")).toBe(false);
      expect(statusEl.textContent).toBe("");

      // Falls back to execCommand when Clipboard API rejects.
      const execCommandMock = vi.fn().mockReturnValue(true);
      Object.defineProperty(document, "execCommand", {
        value: execCommandMock,
        configurable: true,
      });
      writeText.mockRejectedValueOnce(new Error("Permission denied"));
      shareBtn.focus();
      shareBtn.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(execCommandMock).toHaveBeenCalledWith("copy");
      expect(shareBtn.textContent).toBe("Link copied");
      expect(document.activeElement).toBe(shareBtn);
      vi.advanceTimersByTime(2000);
      expect(shareBtn.textContent).toBe("Share");

      // When both Clipboard API and execCommand fail, show clean error feedback.
      writeText.mockRejectedValueOnce(new Error("Permission denied"));
      execCommandMock.mockReturnValueOnce(false);
      shareBtn.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(shareBtn.textContent).toBe("Copy failed");
      expect(shareBtn.classList.contains("is-error")).toBe(true);
      expect(statusEl.textContent).toBe("Could not copy link to clipboard.");

      vi.advanceTimersByTime(2000);
      expect(shareBtn.textContent).toBe("Share");
      expect(shareBtn.classList.contains("is-error")).toBe(false);
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
      if (originalExecCommand) {
        Object.defineProperty(document, "execCommand", originalExecCommand);
      } else {
        delete (document as { execCommand?: unknown }).execCommand;
      }
      vi.useRealTimers();
    }
  });

  it("enables Reset when settings diverge from defaults and restores defaults while preserving engine metadata", async () => {
    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    rememberNothing();

    // Switch to WASM with a custom snapshot notice to verify Reset preserves them.
    chooseOffice("Liverpool Street");
    const hubReq = next("COMPUTE_ISOCHRONE");
    const hubResult = engine.computeIsochrone(hubReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...hubResult,
        engineSource: "wasm",
        snapshotNotice: "Snapshot 2026-12-28 loaded.",
        cells: hubResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    expect(resetBtn.disabled).toBe(false);

    // Change filters, bedroom band, overlay, couple mode, search query, map-pick, and selected hex.
    const cutoff = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoff, 45);

    const rent = el("#rent-slider") as HTMLInputElement;
    moveSlider(rent, 2200);

    document
      .querySelectorAll<HTMLButtonElement>(
        '[aria-label="Property size for monthly rent"] button',
      )[2]!
      .click();
    el('.map-key__colours button[data-overlay-mode="rent"]').click();
    chooseOffice("Canary Wharf", "B");
    await route("wasm");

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

    pickOnMap();
    expect(el(".map-pick-banner").hidden).toBe(false);

    const searchInput = el(
      'input[aria-label="Search location"]',
    ) as HTMLInputElement;
    searchInput.value = "Hatfield";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(el(".search-results").hidden).toBe(false);

    // Click Reset and verify every setting, overlay, inspector, search, and URL resets.
    resetBtn.click();

    expect(window.location.search).toBe("");
    expect(resetBtn.disabled).toBe(true);
    expect(el("#inspector-card").hidden).toBe(true);
    expect(el(".map-pick-banner").hidden).toBe(true);
    expect(workplaceBox("B")).toBeNull();
    expect(searchInput.value).toBe("");
    expect(el(".search-results").hidden).toBe(true);
    expect(routeLines()).toEqual({ type: "FeatureCollection", features: [] });
    expect(routeStops()).toEqual({ type: "FeatureCollection", features: [] });
    expect(setPaintProperty).toHaveBeenCalledWith(
      "commute-hexes-fill",
      "fill-color",
      getHexFillColorExpression("commute"),
    );

    const resetCompute = next("COMPUTE_ISOCHRONE");
    expect(resetCompute.payload).toMatchObject({
      mode: "p90",
      trip: "morning",
      morningArriveMins: 540,
      eveningDepartMins: 1050,
      maxCutoffMins: 60,
      pinA: { hubId: "kings_cross" },
      pinB: null,
    });
    expect(document.querySelector(".control-panel__subtitle")).toBeNull();
    expect(el(".header-meta-row").hidden).toBe(false);
    expect(el(".map-notice")).toBeNull();
    expect(el(".pill--status").hidden).toBe(false);
    expect(el(".pill--status").textContent).toBe("Updating...");
    expect(el(".panel-footnote").textContent).toBe(
      "Snapshot 2026-12-28 loaded.",
    );

    const resetResult = engine.computeIsochrone(resetCompute.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...resetResult,
        engineSource: "wasm",
        cells: resetResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    expect(resetBtn.disabled).toBe(true);
    expect((el("#cutoff-slider") as HTMLInputElement).value).toBe("60");
    expect((el("#rent-slider") as HTMLInputElement).value).toBe("4000");
    expect(
      document
        .querySelectorAll<HTMLButtonElement>(
          '[aria-label="Property size for monthly rent"] button',
        )[0]!
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(el(".header-meta-row").hidden).toBe(true);
    expect(el(".status-pills").hidden).toBe(true);
    expect(el(".map-notice")).toBeNull();
    expect(el(".pill--status").hidden).toBe(true);
    expect(el("#control-panel").textContent).not.toContain("WASM Engine");
    expect(el("#control-panel").textContent).not.toMatch(/\bms\b/);
    expect(el(".panel-footnote").textContent).toBe(
      "Snapshot 2026-12-28 loaded.",
    );
  });

  it("re-disables Reset after clearing selectedHexId via inspector close, Escape, or unmapped URL hex", async () => {
    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    rememberNothing();

    // 1. Inspector close button from default state.
    clickMap();
    expect(resetBtn.disabled).toBe(false);
    const closeExplain = next("EXPLAIN_HEX");
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: closeExplain.requestId,
      explanation: engine.explainHex(
        closeExplain.h3Index,
        closeExplain.mode,
        closeExplain.trip,
        closeExplain.pinA,
        closeExplain.pinB,
      ),
    });
    el(".inspector-card__close").click();
    expect(resetBtn.disabled).toBe(true);

    // 2. Window Escape keydown from default state.
    clickMap();
    expect(resetBtn.disabled).toBe(false);
    const escapeExplain = nextExplainIfAsked();
    if (escapeExplain) {
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: escapeExplain.requestId,
        explanation: engine.explainHex(
          escapeExplain.h3Index,
          escapeExplain.mode,
          escapeExplain.trip,
          escapeExplain.pinA,
          escapeExplain.pinB,
        ),
      });
    }
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(resetBtn.disabled).toBe(true);

    // 3. Dropping an unmapped ?hex= after recomputeIsochrone from default state.
    await finishGoingBack();
    vi.resetModules();
    requests.length = 0;
    resetPort();
    const unmappedHex = latLngToCell(51.5007, -0.1246, 9);
    expect(unmappedHex).not.toBe(h3Index);
    window.history.replaceState(null, "", `/?hex=${unmappedHex}`);
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';

    await import("../src/main");
    const startupResetBtn = el(
      ".header-action-btn--reset",
    ) as HTMLButtonElement;
    expect(startupResetBtn.disabled).toBe(false);

    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();

    expect(window.location.search).toBe("?a=kings_cross");
    expect(startupResetBtn.disabled).toBe(true);
  });

  it("re-disables Reset when couple mode is toggled off after picking a non-default Workplace B", async () => {
    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    rememberNothing();

    // Enable couple mode and pick a non-default Workplace B (Bank / Monument).
    chooseOffice("Victoria", "B");
    await route();
    expect(resetBtn.disabled).toBe(false);

    chooseOffice("Bank", "B");
    await route();
    expect(window.location.search).toBe("?couple=1&b=bank_monument");
    expect(resetBtn.disabled).toBe(false);

    // Turning couple mode back off hides Workplace B and returns URL/visible controls to defaults.
    removeWorkplace("B");
    await route();
    expect(window.location.search).toBe("?a=kings_cross");
    expect(resetBtn.disabled).toBe(true);
  });

  it("handles Reset clicked on a non-default URL before INIT_READY without throwing or duplicating COMPUTE_ISOCHRONE", async () => {
    vi.resetModules();
    requests.length = 0;
    resetPort();
    window.history.replaceState(
      null,
      "",
      "/?mode=scheduled&cutoff=45&overlay=rent&couple=1",
    );
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';

    await import("../src/main");
    const initReq = next("INIT");
    expect(requests).toHaveLength(0);

    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);

    // Click Reset before INIT_READY resolves; routingReady is false so no worker compute fires yet.
    expect(() => resetBtn.click()).not.toThrow();
    expect(requests).toHaveLength(0);
    expect(window.location.search).toBe("");
    expect(resetBtn.disabled).toBe(true);
    expect((el("#cutoff-slider") as HTMLInputElement).value).toBe("60");
    expect(workplaceBox("B")).toBeNull();

    // Once INIT_READY resolves, a single default COMPUTE_ISOCHRONE is issued.
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
    });
    expect(requests).toHaveLength(1);
    const computeReq = next("COMPUTE_ISOCHRONE");
    expect(computeReq.payload).toMatchObject({
      mode: "p90",
      trip: "morning",
      maxCutoffMins: 60,
      pinA: { hubId: "kings_cross" },
      pinB: null,
    });
    const result = engine.computeIsochrone(computeReq.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...result,
        engineSource: "demo",
        cells: result.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    expect(requests).toHaveLength(0);
    expect(resetBtn.disabled).toBe(true);
  });

  it("throws when #shortlist-panel mount node is missing", async () => {
    vi.resetModules();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="comparison-panel"></aside>';
    await expect(import("../src/main")).rejects.toThrow(
      "Required application mount nodes are missing.",
    );
  });

  it("throws when #comparison-panel mount node is missing", async () => {
    vi.resetModules();
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside>';
    await expect(import("../src/main")).rejects.toThrow(
      "Required application mount nodes are missing.",
    );
  });
});

function createControlPanelHandlers(
  overrides: Partial<ControlPanelHandlers> = {},
): ControlPanelHandlers {
  return {
    onModeChange: vi.fn(),
    onTripChange: vi.fn(),
    onMorningArriveChange: vi.fn(),
    onEveningDepartChange: vi.fn(),
    onCutoffChange: vi.fn(),
    onAccessModeChange: vi.fn(),
    onMaxAccessMinsChange: vi.fn(),
    onToggleIncludeBuses: vi.fn(),
    onToggleTransitLines: vi.fn(),
    onMaxRentChange: vi.fn(),
    onRentBedroomsChange: vi.fn(),
    onChooseWorkplace: vi.fn(),
    onRemoveWorkplace: vi.fn(),
    onToggleDropPin: vi.fn(),
    onToggleMobileSheet: vi.fn(),
    onShare: vi.fn(async () => "copied" as const),
    onReset: vi.fn(),
    onResetFilters: vi.fn(),
    ...overrides,
  };
}


describe("ControlPanel.dispose()", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  it("ignores pending share resolution and cancels the revert timer after dispose", async () => {
    vi.useFakeTimers();

    // Case 1: Dispose while onShare is still pending.
    let resolvePendingShare: ((result: "copied") => void) | undefined;
    const pendingContainer = document.createElement("aside");
    document.body.appendChild(pendingContainer);
    const pendingPanel = createControlPanel(
      pendingContainer,
      createControlPanelHandlers({
        onShare: () =>
          new Promise<"copied">((resolve) => {
            resolvePendingShare = resolve;
          }),
      }),
    );
    expect(pendingContainer.isConnected).toBe(true);

    const pendingBtn = pendingContainer.querySelector<HTMLButtonElement>(
      ".share-button",
    )!;
    const pendingStatus = pendingContainer.querySelector<HTMLSpanElement>(
      ".header-actions .sr-only",
    )!;
    pendingBtn.click();
    pendingPanel.dispose();
    resolvePendingShare?.("copied");
    await vi.advanceTimersByTimeAsync(0);

    expect(pendingBtn.textContent).toBe("Share");
    expect(pendingBtn.classList.contains("is-copied")).toBe(false);
    expect(pendingBtn.classList.contains("is-error")).toBe(false);
    expect(pendingStatus.textContent).toBe("");
    pendingContainer.remove();

    // Case 2: Dispose while the 2000ms revert timer is active.
    const timerContainer = document.createElement("aside");
    document.body.appendChild(timerContainer);
    const timerPanel = createControlPanel(
      timerContainer,
      createControlPanelHandlers({
        onShare: async () => "copied",
      }),
    );
    expect(timerContainer.isConnected).toBe(true);

    const timerBtn = timerContainer.querySelector<HTMLButtonElement>(
      ".share-button",
    )!;
    const timerStatus = timerContainer.querySelector<HTMLSpanElement>(
      ".header-actions .sr-only",
    )!;
    timerBtn.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(timerBtn.textContent).toBe("Link copied");
    expect(timerBtn.classList.contains("is-copied")).toBe(true);
    expect(timerStatus.textContent).toBe("Link copied to clipboard.");

    timerPanel.dispose();
    vi.advanceTimersByTime(2500);

    expect(timerBtn.textContent).toBe("Link copied");
    expect(timerBtn.classList.contains("is-copied")).toBe(true);
    expect(timerBtn.classList.contains("is-error")).toBe(false);
    expect(timerStatus.textContent).toBe("Link copied to clipboard.");
  });
});

describe("hasNonDefaultState", () => {
  it("returns false for createInitialAppState()", () => {
    expect(hasNonDefaultState(createInitialAppState())).toBe(false);
  });

  const nonDefaultCases: ReadonlyArray<
    readonly [string, Partial<AppState>]
  > = [
    ["mode", { mode: "scheduled" }],
    ["trip", { trip: "evening" }],
    ["morningArriveMins", { morningArriveMins: 510 }],
    ["eveningDepartMins", { eveningDepartMins: 1080 }],
    ["maxCutoffMins", { maxCutoffMins: 45 }],
    ["accessMode", { accessMode: "cycle" }],
    ["maxAccessMins", { maxAccessMins: 15 }],
    ["maxRentGbp", { maxRentGbp: 2200 }],
    ["rentBedrooms", { rentBedrooms: "2bed" }],
    ["overlayMode", { overlayMode: "rent" }],
    ["coupleMode", { coupleMode: true }],
    ["pinA (different hub)", { pinA: hubToPinInput(getOfficeHub("bank_monument")) }],
    ["pinA (custom pin)", { pinA: { lng: -0.12, lat: 51.53, label: "Custom A" } }],
    ["selectedHexId", { selectedHexId: h3Index }],
  ];

  it.each(nonDefaultCases)(
    "returns true when %s differs from initial defaults",
    (_label, patch) => {
      const mutated: AppState = { ...createInitialAppState(), ...patch };
      expect(hasNonDefaultState(mutated)).toBe(true);
    },
  );

  it("ignores a non-default remembered pinB when coupleMode is false", () => {
    expect(
      hasNonDefaultState({
        ...createInitialAppState(),
        coupleMode: false,
        pinB: hubToPinInput(getOfficeHub("victoria")),
      }),
    ).toBe(false);
    expect(
      hasNonDefaultState({
        ...createInitialAppState(),
        coupleMode: false,
        pinB: { lng: -0.02, lat: 51.5, label: "Custom B" },
      }),
    ).toBe(false);
    expect(
      hasNonDefaultState({
        ...createInitialAppState(),
        hasCycles: false,
      }),
    ).toBe(false);
  });
});
