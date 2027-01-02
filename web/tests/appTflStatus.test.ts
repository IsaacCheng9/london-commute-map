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
  routeLines,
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
import { pickOnMap } from "./workplaceBoxes";

describe("live TfL disruption status integration", () => {
  const sampleTflPayload = [
    {
      id: "northern",
      name: "Northern",
      modeName: "tube",
      lineStatuses: [
        {
          statusSeverity: 6,
          statusSeverityDescription: "Severe Delays",
          reason: "Northern Line: Signal failure at Camden Town.",
        },
      ],
    },
    {
      id: "dlr",
      name: "DLR",
      modeName: "dlr",
      lineStatuses: [
        {
          statusSeverity: 9,
          statusSeverityDescription: "Minor Delays",
          reason: "DLR: Minor delays between Bank and Lewisham.",
        },
      ],
    },
    {
      id: "victoria",
      name: "Victoria",
      modeName: "tube",
      lineStatuses: [
        {
          statusSeverity: 10,
          statusSeverityDescription: "Good Service",
        },
      ],
    },
  ];

  const sampleTransitNetwork = {
    lines: {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          properties: {
            lineName: "Northern",
            mode: "tube" as const,
            color: "#000000",
          },
          geometry: {
            type: "LineString" as const,
            coordinates: [
              [-0.142, 51.539],
              [-0.133, 51.528],
            ] as const,
          },
        },
        {
          type: "Feature" as const,
          properties: {
            lineName: "DLR",
            mode: "dlr" as const,
            color: "#00A4A7",
          },
          geometry: {
            type: "LineString" as const,
            coordinates: [
              [-0.056, 51.511],
              [-0.088, 51.513],
            ] as const,
          },
        },
        {
          type: "Feature" as const,
          properties: {
            lineName: "Victoria",
            mode: "tube" as const,
            color: "#0098D4",
          },
          geometry: {
            type: "LineString" as const,
            coordinates: [
              [-0.1238, 51.5308],
              [-0.1415, 51.5152],
            ] as const,
          },
        },
      ],
    },
    stations: {
      type: "FeatureCollection" as const,
      features: [],
    },
  };

  async function flushMicrotasks(turns = 6): Promise<void> {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  }

  beforeEach(() =>
    resetAppHarness({ appShell: true, offlineFetch: false, fakeTimers: true }),
  );
  afterEach(() => cleanupAppHarness());

  it("skips live TfL status fetches completely in demo mode", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(sampleTflPayload)));
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
    });
    await route("demo");
    await flushMicrotasks();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(el(".tfl-status").hidden).toBe(true);
  });

  it("fetches on WASM INIT_READY, handles popover open/close/Escape focus restoration, and renders Inspector leg badges", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(sampleTflPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      transitNetwork: sampleTransitNetwork,
    });
    await route("wasm", [h3Index], ["Tube", "DLR"]);
    listeners.get("style.load")?.({});
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const statusRoot = el(".tfl-status");
    const toggleBtn = el(".tfl-status__toggle") as HTMLButtonElement;
    const popover = el(".tfl-status__popover");
    const covToggle = el(".coverage-badge__toggle") as HTMLButtonElement;
    const covPopover = el(".coverage-badge__popover");
    const shortlistToggle = el(".shortlist-toggle") as HTMLButtonElement;
    const shortlistDrawer = el("#shortlist-drawer");
    const mobileSheetToggle = el(
      ".control-panel__mobile-toggle",
    ) as HTMLButtonElement;
    expect(statusRoot.hidden).toBe(false);
    expect(toggleBtn.textContent).toBe("TfL Live: 2 disrupted");
    expect(el(".tfl-status__dot--severe")).not.toBeNull();
    expect(popover.hidden).toBe(true);

    // Map transit-network-lines GeoJSON source receives liveSeverity.
    const enrichedLines = sourceSetData
      .get("transit-network-lines")
      ?.mock.calls.at(-1)?.[0] as {
      features: Array<{ properties: Record<string, unknown> }>;
    };
    expect(enrichedLines.features[0]?.properties).toMatchObject({
      lineName: "Northern",
      liveSeverity: "severe",
    });
    expect(enrichedLines.features[0]?.properties.liveStatus).toBeUndefined();
    expect(enrichedLines.features[1]?.properties).toMatchObject({
      lineName: "DLR",
      liveSeverity: "minor",
    });
    expect(enrichedLines.features[1]?.properties.liveStatus).toBeUndefined();
    expect(enrichedLines.features[2]?.properties).toMatchObject({
      lineName: "Victoria",
      liveSeverity: "good",
    });
    expect(enrichedLines.features[2]?.properties.liveStatus).toBeUndefined();

    // Clicking opens popover and mutually dismisses CoverageBadge popover.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(popover.textContent).toContain("Northern");
    expect(popover.textContent).toContain("Severe Delays");
    expect(popover.textContent).toContain("Signal failure at Camden Town.");
    expect(popover.textContent).toContain("Updated ");

    covToggle.click();
    expect(popover.hidden).toBe(true);
    expect(covPopover.hidden).toBe(false);

    toggleBtn.click();
    expect(covPopover.hidden).toBe(true);
    expect(popover.hidden).toBe(false);

    // Opening TfL popover collapses an open shortlist drawer and mobile filters sheet.
    shortlistToggle.click();
    expect(shortlistDrawer.hidden).toBe(false);
    expect(popover.hidden).toBe(true);
    toggleBtn.click();
    expect(shortlistDrawer.hidden).toBe(true);
    expect(popover.hidden).toBe(false);

    mobileSheetToggle.click();
    expect(el("#control-panel").classList.contains("control-panel--expanded")).toBe(
      true,
    );
    expect(popover.hidden).toBe(true);
    toggleBtn.click();
    expect(el("#control-panel").classList.contains("control-panel--expanded")).toBe(
      false,
    );
    expect(popover.hidden).toBe(false);

    // Escape closes popover and restores focus to pill without bubbling.
    const refreshBtn = el(".tfl-status__refresh") as HTMLButtonElement;
    refreshBtn.focus();
    refreshBtn.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(popover.hidden).toBe(true);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggleBtn);

    // Outside click closes popover.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    document.body.click();
    expect(popover.hidden).toBe(true);

    vi.advanceTimersByTime(30_000);
    // Clicking Refresh triggers another TfL status fetch.
    toggleBtn.click();
    refreshBtn.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    document.body.click();

    // Selecting a hex renders live badges on disrupted legs and omits them on Good Service legs.
    clickMap();
    const explainReq = next("EXPLAIN_HEX");
    const baseExp = engine.explainHex(
      explainReq.h3Index,
      explainReq.mode,
      explainReq.trip,
      explainReq.pinA,
      explainReq.pinB,
    );
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: {
        ...baseExp,
        legs: [
          {
            routeName: "Northern line to Golders Green",
            mode: "tube",
            fromStop: "Camden Town",
            toStop: "Euston",
            durationMins: 5,
            cancelRatePct: 2.0,
            p90DelayMins: 6,
          },
          {
            routeName: "Victoria line to Brixton",
            mode: "tube",
            fromStop: "Euston",
            toStop: "King's Cross St. Pancras",
            durationMins: 3,
            cancelRatePct: 1.0,
            p90DelayMins: 3,
          },
          {
            routeName: "DLR to Bank",
            mode: "dlr",
            fromStop: "Shadwell",
            toStop: "Bank",
            durationMins: 6,
            cancelRatePct: 1.5,
            p90DelayMins: 4,
          },
        ],
      },
    });

    const legBadges = Array.from(
      document.querySelectorAll<HTMLElement>(".leg-live-badge"),
    );
    expect(legBadges).toHaveLength(2);
    expect(legBadges[0]?.textContent).toBe("Severe Delays");
    expect(legBadges[0]?.classList.contains("leg-live-badge--severe")).toBe(
      true,
    );
    expect(legBadges[0]?.title).toBe(
      "Northern Line: Signal failure at Camden Town.",
    );
    expect(legBadges[1]?.textContent).toBe("Minor Delays");
    expect(legBadges[1]?.classList.contains("leg-live-badge--minor")).toBe(
      true,
    );
    expect(legBadges[1]?.title).toBe(
      "DLR: Minor delays between Bank and Lewisham.",
    );

    // Escape closes an open TfL popover first without closing the Inspector card.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    toggleBtn.focus();
    toggleBtn.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(popover.hidden).toBe(true);
    expect(document.activeElement).toBe(toggleBtn);
    expect(el("#inspector-card").hidden).toBe(false);
  });

  it("degrades silently on fetch network failure, HTTP 500, and malformed JSON", async () => {
    const failureCases: Array<() => Promise<Response>> = [
      async () => {
        throw new TypeError("Offline");
      },
      async () => new Response("Internal Server Error", { status: 500 }),
      async () => new Response("{bad-json", { status: 200 }),
      async () =>
        new Response(JSON.stringify({ not: "an array" }), { status: 200 }),
    ];

    for (const impl of failureCases) {
      vi.resetModules();
      requests.length = 0;
      listeners.clear();
      onceListeners.clear();
      document.body.innerHTML =
        '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
      stubTestWorker();
      const fetchMock = vi.fn(impl);
      vi.stubGlobal("fetch", fetchMock);

      await import("../src/main");
      const initReq = next("INIT");
      await reply({
        type: "INIT_READY",
        requestId: initReq.requestId,
        engineSource: "wasm",
      });
      await route("wasm");
      await flushMicrotasks();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(el(".tfl-status").hidden).toBe(true);
      expect(el(".pill--status").hidden).toBe(true);
      expect(el(".reach-stat__value").textContent).toBe("1");

      window.dispatchEvent(new Event("pagehide"));
    }
  });

  it("clears stale pill, inspector badges, and map live statuses when a later refresh fails", async () => {
    let shouldFail = false;
    const fetchMock = vi.fn(async () => {
      if (shouldFail) {
        return new Response("Internal Server Error", { status: 500 });
      }
      return new Response(JSON.stringify(sampleTflPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      transitNetwork: sampleTransitNetwork,
    });
    await route("wasm", [h3Index], ["Tube", "DLR"]);
    listeners.get("style.load")?.({});
    await flushMicrotasks();

    // Open inspector with a disrupted leg and verify live status is active everywhere.
    clickMap();
    const explainReq = next("EXPLAIN_HEX");
    const baseExp = engine.explainHex(
      explainReq.h3Index,
      explainReq.mode,
      explainReq.trip,
      explainReq.pinA,
      explainReq.pinB,
    );
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: {
        ...baseExp,
        legs: [
          {
            routeName: "Northern line to Golders Green",
            mode: "tube",
            fromStop: "Camden Town",
            toStop: "Euston",
            durationMins: 5,
            cancelRatePct: 2.0,
            p90DelayMins: 6,
          },
        ],
      },
    });

    expect(el(".tfl-status").hidden).toBe(false);
    expect(document.querySelectorAll(".leg-live-badge")).toHaveLength(1);
    const beforeLines = sourceSetData
      .get("transit-network-lines")
      ?.mock.calls.at(-1)?.[0] as {
      features: Array<{ properties: Record<string, unknown> }>;
    };
    expect(beforeLines.features[0]?.properties.liveSeverity).toBe("severe");

    vi.advanceTimersByTime(30_000);
    // Failing refresh clears stale status across pill, open inspector, and map lines.
    shouldFail = true;
    (el(".tfl-status__toggle") as HTMLButtonElement).click();
    (el(".tfl-status__refresh") as HTMLButtonElement).click();
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(el(".tfl-status").hidden).toBe(true);
    expect(el(".tfl-status__popover").hidden).toBe(true);
    expect(document.querySelectorAll(".leg-live-badge")).toHaveLength(0);
    const clearedLines = sourceSetData
      .get("transit-network-lines")
      ?.mock.calls.at(-1)?.[0] as {
      features: Array<{ properties: Record<string, unknown> }>;
    };
    expect(clearedLines.features[0]?.properties.liveSeverity).toBeUndefined();
  });

  it("preserves TfL status poller across bfcache pagehide and disposes on true unload", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(sampleTflPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
    });
    await route("wasm");
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Persisted pagehide (bfcache) must not dispose the poller.
    const persistedPageHide = new Event("pagehide");
    Object.defineProperty(persistedPageHide, "persisted", { value: true });
    window.dispatchEvent(persistedPageHide);

    const toggleBtn = el(".tfl-status__toggle") as HTMLButtonElement;
    const refreshBtn = el(".tfl-status__refresh") as HTMLButtonElement;
    vi.advanceTimersByTime(30_000);
    toggleBtn.click();
    refreshBtn.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // A later non-persisted pagehide disposes cleanly.
    window.dispatchEvent(new Event("pagehide"));
    refreshBtn.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(document.querySelector(".tfl-status")).toBeNull();
  });

  it("updates open Inspector leg badges in place across background polls without resetting focus or scroll", async () => {
    vi.useFakeTimers();

    const allGoodPayload = [
      {
        id: "northern",
        name: "Northern",
        modeName: "tube",
        lineStatuses: [
          {
            statusSeverity: 10,
            statusSeverityDescription: "Good Service",
          },
        ],
      },
      {
        id: "dlr",
        name: "DLR",
        modeName: "dlr",
        lineStatuses: [
          {
            statusSeverity: 10,
            statusSeverityDescription: "Good Service",
          },
        ],
      },
    ];
    const minorPayload = [
      {
        id: "northern",
        name: "Northern",
        modeName: "tube",
        lineStatuses: [
          {
            statusSeverity: 9,
            statusSeverityDescription: "Minor Delays",
            reason: "Northern Line: Minor delays on Bank branch.",
          },
        ],
      },
      {
        id: "dlr",
        name: "DLR",
        modeName: "dlr",
        lineStatuses: [
          {
            statusSeverity: 10,
            statusSeverityDescription: "Good Service",
          },
        ],
      },
    ];

    let activeResponse: () => Response = () =>
      new Response(JSON.stringify(allGoodPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const fetchMock = vi.fn(async () => activeResponse());
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      transitNetwork: sampleTransitNetwork,
    });
    await route("wasm", [h3Index], ["Tube", "DLR"]);
    listeners.get("style.load")?.({});
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Open an area Inspector with Northern and DLR legs.
    clickMap();
    const explainReq = next("EXPLAIN_HEX");
    const baseExp = engine.explainHex(
      explainReq.h3Index,
      explainReq.mode,
      explainReq.trip,
      explainReq.pinA,
      explainReq.pinB,
    );
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: {
        ...baseExp,
        legs: [
          {
            routeName: "Northern line to Golders Green",
            mode: "tube",
            fromStop: "Camden Town",
            toStop: "Euston",
            durationMins: 5,
            cancelRatePct: 2.0,
            p90DelayMins: 6,
          },
          {
            routeName: "DLR to Bank",
            mode: "dlr",
            fromStop: "Shadwell",
            toStop: "Bank",
            durationMins: 6,
            cancelRatePct: 1.5,
            p90DelayMins: 4,
          },
        ],
      },
    });

    const closeBtn = el(".inspector-card__close") as HTMLButtonElement;
    const inspectorBody = el(".inspector-card__body");
    closeBtn.focus();
    inspectorBody.scrollTop = 150;
    expect(document.activeElement).toBe(closeBtn);
    expect(document.querySelectorAll(".leg-live-badge")).toHaveLength(0);

    // 1. Background poll returning an unchanged Good Service payload keeps focus and scroll intact.
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(closeBtn);
    expect(el(".inspector-card__body")).toBe(inspectorBody);
    expect(inspectorBody.scrollTop).toBe(150);
    expect(document.querySelectorAll(".leg-live-badge")).toHaveLength(0);

    // 2. Background poll introducing a minor disruption inserts the badge in place.
    activeResponse = () =>
      new Response(JSON.stringify(minorPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(document.activeElement).toBe(closeBtn);
    expect(inspectorBody.scrollTop).toBe(150);
    const minorBadges = Array.from(
      document.querySelectorAll<HTMLElement>(".leg-live-badge"),
    );
    expect(minorBadges).toHaveLength(1);
    expect(minorBadges[0]?.textContent).toBe("Minor Delays");
    expect(minorBadges[0]?.classList.contains("leg-live-badge--minor")).toBe(
      true,
    );
    expect(minorBadges[0]?.title).toBe(
      "Northern Line: Minor delays on Bank branch.",
    );

    // 3. Background poll returning an unchanged disrupted payload keeps focus, scroll, and badge node.
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(document.activeElement).toBe(closeBtn);
    expect(inspectorBody.scrollTop).toBe(150);
    expect(document.querySelector(".leg-live-badge")).toBe(minorBadges[0]);

    // 4. Background poll escalating Northern and disrupting DLR updates/inserts badges in place.
    activeResponse = () =>
      new Response(JSON.stringify(sampleTflPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(document.activeElement).toBe(closeBtn);
    expect(inspectorBody.scrollTop).toBe(150);
    const escalatedBadges = Array.from(
      document.querySelectorAll<HTMLElement>(".leg-live-badge"),
    );
    expect(escalatedBadges).toHaveLength(2);
    expect(escalatedBadges[0]).toBe(minorBadges[0]);
    expect(escalatedBadges[0]?.textContent).toBe("Severe Delays");
    expect(
      escalatedBadges[0]?.classList.contains("leg-live-badge--severe"),
    ).toBe(true);
    expect(escalatedBadges[1]?.textContent).toBe("Minor Delays");
    expect(
      escalatedBadges[1]?.classList.contains("leg-live-badge--minor"),
    ).toBe(true);

    // 5. Background poll returning an error clears badges in place without touching focus or scroll.
    activeResponse = () => new Response("Internal Server Error", { status: 500 });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(document.activeElement).toBe(closeBtn);
    expect(inspectorBody.scrollTop).toBe(150);
    expect(document.querySelectorAll(".leg-live-badge")).toHaveLength(0);
  });

  it("preserves keyboard focus on the TfL status Refresh button while loading", async () => {
    let resolveSecondFetch: ((res: Response) => void) | null = null;
    let callCount = 0;
    const fetchMock = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve(
          new Response(JSON.stringify(sampleTflPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return new Promise<Response>((resolve) => {
        resolveSecondFetch = resolve;
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
    });
    await route("wasm");
    await flushMicrotasks();

    const toggleBtn = el(".tfl-status__toggle") as HTMLButtonElement;
    const refreshBtn = el(".tfl-status__refresh") as HTMLButtonElement;
    toggleBtn.click();
    refreshBtn.focus();
    expect(document.activeElement).toBe(refreshBtn);

    vi.advanceTimersByTime(30_000);
    refreshBtn.click();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(refreshBtn.disabled).toBe(false);
    expect(refreshBtn.getAttribute("aria-disabled")).toBe("true");
    expect(refreshBtn.textContent).toBe("Refreshing...");
    expect(document.activeElement).toBe(refreshBtn);

    // Clicking again while loading is ignored and keeps focus on Refresh.
    refreshBtn.click();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(refreshBtn);

    resolveSecondFetch!(
      new Response(JSON.stringify(sampleTflPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await flushMicrotasks();

    vi.advanceTimersByTime(30_000);
    expect(refreshBtn.disabled).toBe(false);
    expect(refreshBtn.getAttribute("aria-disabled")).toBe("false");
    expect(refreshBtn.textContent).toBe("Refresh");
    expect(document.activeElement).toBe(refreshBtn);
  });

  it("hides the TfL status pill during map-pick and toggles app-shell--inspector-open when selecting an area", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(sampleTflPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      transitNetwork: sampleTransitNetwork,
    });
    await route("wasm", [h3Index], ["Tube", "DLR"]);
    listeners.get("style.load")?.({});
    await flushMicrotasks();

    const appShell = el(".app-shell");
    const statusRoot = el(".tfl-status");
    expect(statusRoot.hidden).toBe(false);
    expect(appShell.classList.contains("app-shell--inspector-open")).toBe(
      false,
    );

    // Entering map-pick hides the TfL status pill.
    pickOnMap();
    expect(el(".map-pick-banner").hidden).toBe(false);
    expect(statusRoot.hidden).toBe(true);

    // Cancelling map-pick restores the TfL status pill.
    el(".map-pick-banner__cancel").click();
    expect(el(".map-pick-banner").hidden).toBe(true);
    expect(statusRoot.hidden).toBe(false);

    // Selecting an area adds app-shell--inspector-open to .app-shell.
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
    expect(appShell.classList.contains("app-shell--inspector-open")).toBe(true);
    expect(statusRoot.hidden).toBe(false);

    // Closing the inspector removes app-shell--inspector-open.
    el(".inspector-card__close").click();
    expect(el("#inspector-card").hidden).toBe(true);
    expect(appShell.classList.contains("app-shell--inspector-open")).toBe(
      false,
    );
  });

  it("dismisses an open Inspector sheet on mobile when opening the TfL status popover", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 768px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(sampleTflPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      transitNetwork: sampleTransitNetwork,
    });
    await route("wasm", [h3Index], ["Tube", "DLR"]);
    listeners.get("style.load")?.({});
    await flushMicrotasks();

    // Open the Inspector bottom sheet on mobile.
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

    const appShell = el(".app-shell");
    const inspectorCardEl = el("#inspector-card");
    const toggleBtn = el(".tfl-status__toggle") as HTMLButtonElement;
    const popover = el(".tfl-status__popover");
    expect(inspectorCardEl.hidden).toBe(false);
    expect(appShell.classList.contains("app-shell--inspector-open")).toBe(true);
    expect(appShell.classList.contains("app-shell--mobile-sheet-active")).toBe(
      true,
    );

    // Opening the TfL popover on mobile dismisses the Inspector bottom sheet cleanly.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(inspectorCardEl.hidden).toBe(true);
    expect(routeLines()?.features).toEqual([]);
    expect(appShell.classList.contains("app-shell--inspector-open")).toBe(
      false,
    );
    expect(appShell.classList.contains("app-shell--mobile-sheet-active")).toBe(
      false,
    );
  });
});
