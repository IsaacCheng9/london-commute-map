// @vitest-environment jsdom
import {
  backupRequests,
  byTimeRequests,
  chooseTrip,
  cleanupAppHarness,
  clickMap,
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
  secondH3Index,
  setClickedH3Index,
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
import type { WorkerResponse } from "../src/worker/types";
import { moveSlider } from "./moveSlider";
import { chooseOffice, removeWorkplace, workplaceBox } from "./workplaceBoxes";

describe("station access mode and max access time app wiring", () => {
  beforeEach(() => resetAppHarness());
  afterEach(() => cleanupAppHarness());

  it("wires access mode toggle, max access slider, URL sync, EXPLAIN_HEX forwarding, dynamic search feedback, and Reset", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            status: 200,
            result: {
              postcode: "SE15 4QN",
              latitude: 51.466,
              longitude: -0.068,
              admin_district: "Southwark",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
    });
    await route("wasm");
    listeners.get("style.load")?.({});

    // Default Walk mode tooltip labels station access in walk minutes.
    const walkFeatureProps = features()[0]!;
    expect(walkFeatureProps.accessMode).toBe("walk");
    hover({ x: 200, y: 300 }, walkFeatureProps);
    expect(el(".map-tooltip").textContent).toContain(
      `: ${walkFeatureProps.walkMins} min walk\n`,
    );

    // Search feedback in WASM walk mode quotes the walk limit for an unmapped cell.
    const searchInput = el('[aria-label="Search location"]') as HTMLInputElement;
    searchInput.value = "SE15 4QN";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);
    el(".search-result__main").click();
    expect(el(".search-feedback").textContent).toBe(
      "No mapped station within a 30-minute walk of SE15 4QN.",
    );

    // Tick Cycle, then clear Walk.
    el('.access-ways [value="cycle"]').click();
    expect(next("COMPUTE_ISOCHRONE").payload.accessMode).toBe("walk,cycle");
    requests.length = 0;
    el('.access-ways [value="walk"]').click();
    const cycleIso = next("COMPUTE_ISOCHRONE");
    expect(cycleIso.payload.accessMode).toBe("cycle");
    expect(cycleIso.payload.maxAccessMins).toBe(30);
    expect(window.location.search).toBe("?access=cycle");
    const cycleResult = engine.computeIsochrone(cycleIso.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...cycleResult,
        engineSource: "wasm",
        cells: cycleResult.cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    const cycleFeatureProps = features()[0]!;
    expect(cycleFeatureProps.accessMode).toBe("cycle");
    hover({ x: 200, y: 300 }, cycleFeatureProps);
    expect(el(".map-tooltip").textContent).toContain(
      `: ${cycleFeatureProps.walkMins} min cycle\n`,
    );

    // Scrub max access slider to 15 min.
    const slider = el("#max-access-slider") as HTMLInputElement;
    moveSlider(slider, 15);
    const walk15Iso = next("COMPUTE_ISOCHRONE");
    expect(walk15Iso.payload.accessMode).toBe("cycle");
    expect(walk15Iso.payload.maxAccessMins).toBe(15);
    expect(window.location.search).toBe("?access=cycle&walk=15");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(walk15Iso.payload),
        engineSource: "wasm",
        cells: engine
          .computeIsochrone(walk15Iso.payload)
          .cells.filter((cell) => cell.h3Index === h3Index),
      },
    });

    // Inspecting a hex forwards accessMode and maxAccessMins to EXPLAIN_HEX.
    clickMap();
    const explainReq = next("EXPLAIN_HEX");
    expect(explainReq.accessMode).toBe("cycle");
    expect(explainReq.maxAccessMins).toBe(15);
    await reply({
      type: "EXPLAIN_RESULT",
      requestId: explainReq.requestId,
      explanation: engine.explainHex(
        explainReq.h3Index,
        explainReq.mode,
        explainReq.trip,
        explainReq.pinA,
        explainReq.pinB,
        undefined,
        explainReq.accessMode,
        explainReq.maxAccessMins,
      ),
    });
    expect(el("#inspector-card").textContent).toContain("min cycle to station");

    // Search feedback reflects cycle mode and 15 min cutoff.
    searchInput.value = "SE15 4QN";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);
    el(".search-result__main").click();
    expect(el(".search-feedback").textContent).toBe(
      "No mapped station within a 15-minute cycle of SE15 4QN.",
    );

    // Tick Walk again and verify combined search feedback phrasing.
    el('.access-ways [value="walk"]').click();
    const bothIso = next("COMPUTE_ISOCHRONE");
    expect(bothIso.payload.accessMode).toBe("walk,cycle");
    expect(window.location.search).toBe(
      `?access=walk,cycle&walk=15&hex=${h3Index}`,
    );
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(bothIso.payload),
        engineSource: "wasm",
        cells: engine
          .computeIsochrone(bothIso.payload)
          .cells.filter((cell) => cell.h3Index === h3Index),
      },
    });
    const reExplain = next("EXPLAIN_HEX");
    expect(reExplain.accessMode).toBe("walk,cycle");

    searchInput.value = "SE15 4QN";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);
    el(".search-result__main").click();
    expect(el(".search-feedback").textContent).toBe(
      "No mapped station within a 15-minute walk or cycle of SE15 4QN.",
    );

    // Clicking Reset restores walk mode and 30 min max access.
    el(".header-action-btn--reset").click();
    const resetIso = next("COMPUTE_ISOCHRONE");
    expect(resetIso.payload.accessMode).toBe("walk");
    expect(resetIso.payload.maxAccessMins).toBe(30);
    expect(window.location.search).toBe("");
  });

  /** Start on real data and open an area, which loads its times last. */
  async function openForTimes(engineSource: "demo" | "wasm" = "wasm") {
    byTimeRequests.length = 0;
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource });
    await route(engineSource, [h3Index, secondH3Index]);
    listeners.get("style.load")?.({});
    clickMap();
  }
  async function answerDetails() {
    const asked = next("EXPLAIN_HEX");
    const { h3Index: id, mode, trip, pinA, pinB } = asked;
    await reply({
      ...{ type: "EXPLAIN_RESULT", requestId: asked.requestId },
      explanation: engine.explainHex(id, mode, trip, pinA, pinB),
    });
  }
  const byTimeSection = () =>
    document.querySelector<HTMLElement>('[data-section="by-time"]');
  const sendTimes = (mins: number, requestId = byTimeRequests.at(-1)!.requestId) =>
    reply({
      ...{ type: "COMMUTE_BY_TIME_RESULT", requestId },
      ...{ times: Array<number>(11).fill(mins), edgeMins: 360 },
    });


  it("charts other times once an area's details show, and once for each area", async () => {
    await openForTimes();
    const waitForLoading = () =>
      vi.waitFor(() =>
        expect(byTimeSection()?.textContent).toContain("Loading"),
      );
    await waitForLoading();
    expect(byTimeRequests).toHaveLength(0);
    await answerDetails();
    expect(byTimeRequests).toMatchObject([
      { h3Index, request: { trip: "morning" } },
    ]);
    expect(byTimeSection()?.textContent).toContain("Loading");
    await sendTimes(41);
    expect(byTimeSection()?.textContent).toContain("Other arrival times");
    expect(byTimeSection()?.textContent).toContain(
      "About the same whenever you travel: 41 min",
    );
    expect(byTimeSection()?.querySelector('[aria-current="true"]')?.textContent)
      .toContain("09:00: 41 min");

    // Keep the chart for another kind of day, as it is always Scheduled.
    el(".horizon-pill").click();
    expect(byTimeSection()?.textContent).toContain("41 min");
    await route("wasm", [h3Index, secondH3Index]);
    await answerDetails();
    expect(byTimeRequests).toHaveLength(1);
    expect(byTimeSection()?.textContent).toContain("41 min");

    // Never show one area's times for another.
    setClickedH3Index(secondH3Index);
    clickMap();
    await waitForLoading();
    await answerDetails();
    expect(byTimeSection()?.textContent).toContain("Loading");
    expect(byTimeRequests.map((asked) => asked.h3Index)).toEqual([
      h3Index,
      secondH3Index,
    ]);
    setClickedH3Index(h3Index);
  });

  it("asks for the times again at a new walking speed, and when buses arrive", async () => {
    await openForTimes();
    await answerDetails();
    await sendTimes(41);
    const menu = el("#walk-speed-select") as HTMLSelectElement;
    menu.value = "slower";
    menu.dispatchEvent(new Event("change", { bubbles: true }));
    expect(requests.shift()).toMatchObject({ type: "SET_WALK_SPEED" });
    await route("wasm", [h3Index, secondH3Index]);
    await answerDetails();
    expect(byTimeRequests).toHaveLength(2);
    expect(byTimeSection()?.textContent).toContain("Loading");
    await sendTimes(43);
    expect(byTimeSection()?.textContent).toContain("43 min");

    await reply({ type: "BUSES_READY", available: true });
    await route("wasm", [h3Index, secondH3Index]);
    await answerDetails();
    expect(byTimeRequests).toHaveLength(3);
    expect(byTimeSection()?.textContent).toContain("Loading");
    await sendTimes(37);
    expect(byTimeSection()?.textContent).toContain("37 min");
  });

  it("asks for the times again after a new map interrupts them", async () => {
    await openForTimes();
    await answerDetails();
    expect(byTimeRequests).toHaveLength(1);
    // The worker drops the first request when the trip changes.
    chooseTrip("evening");
    chooseTrip("morning");
    requests.splice(0, requests.length - 1);
    await route("wasm", [h3Index, secondH3Index]);
    await answerDetails();
    expect(byTimeRequests).toHaveLength(2);
    await sendTimes(33);
    expect(byTimeSection()?.textContent).toContain("33 min");
  });

  it("leaves the chart out after a failure and for the demo network", async () => {
    await openForTimes();
    await answerDetails();
    const { requestId } = byTimeRequests[0]!;
    await reply({ type: "ERROR", requestId, message: "Broken." });
    await vi.waitFor(() => expect(byTimeSection()).toBeNull());
    expect(el("#inspector-card").textContent).not.toContain("Broken.");

    window.dispatchEvent(new Event("pagehide"));
    vi.resetModules();
    requests.length = 0;
    await openForTimes("demo");
    await answerDetails();
    expect(byTimeSection()).toBeNull();
    expect(byTimeRequests).toHaveLength(0);
  });

  describe("ways to go if a line stops", () => {
    beforeEach(() => {
      backupRequests.length = 0;
    });
    const line = () =>
      document.querySelector('#inspector-card [data-section="backups"] .fold__line')
        ?.textContent;
    const summaryValue = () =>
      document.querySelector(
        '#inspector-card [data-section="backups"] > summary > .fold__value',
      )?.textContent;
    const asked = () =>
      backupRequests.map((one) => (one.type === "BACKUPS" ? one.h3Index : "drop"));
    /** Explain the next area, with rides to ask about. */
    async function answerRides() {
      const { requestId, h3Index: id, mode, trip, pinA, pinB } = next("EXPLAIN_HEX");
      const explanation = {
        ...engine.explainHex(id, mode, trip, pinA, pinB),
        ridesRequest: { numStops: 1, rides: [] },
      };
      await reply({ type: "EXPLAIN_RESULT", requestId, explanation });
      await new Promise((resolve) => setTimeout(resolve));
    }
    async function sendBackups(mins: number, at = backupRequests.length - 1) {
      const { requestId } = backupRequests[at] as { requestId: number };
      const legs = [{ mode: "tube", routeName: "Victoria line to Brixton" }];
      const main = { mins: 27, legs, leaveArriveMins: [500, 527] };
      const backup = { ...main, service: "Victoria line", mins, lossMins: mins - 27 };
      await reply({
        ...{ type: "BACKUPS_RESULT", requestId, edgeMins: 360 },
        workplaces: [{ main, backups: [backup] }],
      } as unknown as WorkerResponse);
      await new Promise((resolve) => setTimeout(resolve));
    }

    it("asks once an area's details show, and stops when it closes", async () => {
      await openForTimes();
      await vi.waitFor(() => expect(line()).toBe("Loading\u2026"));
      expect(asked()).toEqual([]);
      await answerRides();
      expect(asked()).toEqual([h3Index]);
      expect(line()).toBe("Loading\u2026");
      await sendBackups(38);
      expect(line()).toBe("Without the Victoria line\u2192Victoria");
      expect(summaryValue()).toBe("38m (+11m)");

      // Opening it again asks nothing new, not even its details.
      el(".inspector-card__close").click();
      clickMap();
      expect(requests.some((req) => req.type === "EXPLAIN_HEX")).toBe(false);
      expect(asked()).toEqual([h3Index]);
      expect(summaryValue()).toContain("38m");

      setClickedH3Index(secondH3Index);
      clickMap();
      await answerRides();
      expect(asked()).toEqual([h3Index, secondH3Index]);
      expect(line()).toBe("Loading\u2026");
      el(".inspector-card__close").click();
      expect(asked()).toEqual([h3Index, secondH3Index, "drop"]);
      setClickedH3Index(h3Index);
    });

    it("drops the question when the settings change, and ignores a late answer", async () => {
      await openForTimes();
      await answerRides();
      chooseTrip("evening");
      expect(asked()).toEqual([h3Index, "drop"]);
      await route("wasm", [h3Index, secondH3Index]);
      await answerRides();
      expect(asked()).toEqual([h3Index, "drop", h3Index]);
      expect(backupRequests.at(-1)).toMatchObject({ request: { trip: "evening" } });
      await sendBackups(99, 0);
      expect(line()).toBe("Loading\u2026");
      await sendBackups(38);
      expect(summaryValue()).toContain("38m");

      // Another kind of day can show another route.
      el(".horizon-pill").click();
      await route("wasm", [h3Index, secondH3Index]);
      await answerRides();
      expect(asked()).toHaveLength(4);
      expect(line()).toBe("Loading\u2026");
    });

    it("asks again at a new walking speed, and when buses arrive", async () => {
      await openForTimes();
      await answerRides();
      await sendBackups(38);
      const menu = el("#walk-speed-select") as HTMLSelectElement;
      menu.value = "slower";
      menu.dispatchEvent(new Event("change", { bubbles: true }));
      expect(requests.shift()).toMatchObject({ type: "SET_WALK_SPEED" });
      await route("wasm", [h3Index, secondH3Index]);
      await answerRides();
      expect(line()).toBe("Loading\u2026");
      expect(asked()).toEqual([h3Index, h3Index]);
      await sendBackups(41);
      expect(summaryValue()).toContain("41m");

      await reply({ type: "BUSES_READY", available: true });
      await route("wasm", [h3Index, secondH3Index]);
      await answerRides();
      expect(line()).toBe("Loading\u2026");
      expect(asked()).toEqual([h3Index, h3Index, h3Index]);
    });

    it("asks again after a new map interrupts it", async () => {
      await openForTimes();
      await answerRides();
      // This keeps the area open while the map is worked out again.
      for (const mode of ["p50", "p90"]) {
        el(`.horizon-stat[data-mode="${mode}"]`).click();
      }
      expect(asked()).toEqual([h3Index, "drop"]);
      requests.splice(0, requests.length - 1);
      await route("wasm", [h3Index, secondH3Index]);
      await answerRides();
      expect(asked()).toEqual([h3Index, "drop", h3Index]);
      await sendBackups(38);
      expect(summaryValue()).toContain("38m");
    });

    it("says so after a failure, and asks nothing without a ride or for the demo", async () => {
      await openForTimes();
      await answerRides();
      const { requestId } = backupRequests[0] as { requestId: number };
      await reply({ type: "ERROR", requestId, message: "Broken." });
      await vi.waitFor(() => expect(line()).toBe("Couldn't look for other ways"));
      expect(asked()).toHaveLength(1);

      setClickedH3Index(secondH3Index);
      clickMap();
      await answerDetails();
      expect(asked()).toHaveLength(1);
      setClickedH3Index(h3Index);

      window.dispatchEvent(new Event("pagehide"));
      vi.resetModules();
      requests.length = 0;
      await openForTimes("demo");
      await answerDetails();
      expect(line()).toBeUndefined();
      expect(asked()).toHaveLength(1);
    });

    it("asks for the open area first, then each compared one in turn", async () => {
      const hexes = [h3Index, secondH3Index];
      window.history.replaceState(null, "", `/?hex=${secondH3Index}&cmp=${hexes.join(",")}`);
      await import("../src/main");
      const { requestId } = next("INIT");
      await reply({ type: "INIT_READY", requestId, engineSource: "wasm" });
      await route("wasm", hexes);
      await answerRides();
      await answerRides();
      expect(asked()).toEqual([secondH3Index]);
      const cells = () =>
        [...document.querySelectorAll('[data-metric="backups"] td')].map(
          (cell) => cell.textContent,
        );
      // The empty second line keeps the row from growing.
      expect(cells()).toEqual(["\u2026\u00a0", "\u2026\u00a0"]);
      await sendBackups(30);
      expect(asked()).toEqual([secondH3Index, h3Index]);
      await sendBackups(38);
      expect(asked()).toHaveLength(2);
      expect(cells()).toEqual([
        "+11 min38 min without the Victoria line",
        "+3 min30 min without the Victoria line",
      ]);
    });
  });

  it("walks up to 45 minutes from a link and drops to 30 once only cycling", async () => {
    window.history.replaceState(null, "", "/?walk=60");

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
    });
    const slider = el("#max-access-slider") as HTMLInputElement;
    expect(next("COMPUTE_ISOCHRONE").payload.maxAccessMins).toBe(45);
    expect(window.location.search).toBe("?walk=45");
    expect(slider.value).toBe("45");

    el('.access-ways [value="cycle"]').click();
    expect(next("COMPUTE_ISOCHRONE").payload.maxAccessMins).toBe(45);
    requests.length = 0;
    el('.access-ways [value="walk"]').click();
    expect(next("COMPUTE_ISOCHRONE").payload).toMatchObject({
      accessMode: "cycle",
      maxAccessMins: 30,
    });
    expect(window.location.search).toBe("?access=cycle");
    expect([slider.max, slider.value]).toEqual(["30", "30"]);
  });

  describe("driving to the station", () => {
    const ready = async (search: string, hasDrives = true, more = {}) => {
      window.history.replaceState(null, "", `/${search}`);
      await import("../src/main");
      await reply({
        ...{ type: "INIT_READY", requestId: next("INIT").requestId },
        ...{ engineSource: "wasm", hasCycles: true, hasDrives, ...more },
      });
    };
    const box = (way: string) => el(`.access-ways [value="${way}"]`) as HTMLInputElement;
    const parking = () =>
      [...document.querySelectorAll<HTMLElement>(".current-home__row")].find(
        (row) => row.textContent.startsWith("Station parking"),
      )!;
    const note = () => el(".access-ways p").textContent;
    const failed =
      "Drive times didn't load. To try again, tick Drive in More options, under Getting to the station.";
    /**
     * Return the alert if it is in view. Phones also show it while the filters
     * are closed, but only as a direct part of the panel's header.
     */
    const alert = () => {
      const line = el(".control-panel__header > .routing-error");
      return line.closest("details:not([open]), [hidden]")
        ? ""
        : line.textContent;
    };
    /** Fail the map's request, as when the drive times don't load. */
    const fail = () => {
      const { payload } = next("COMPUTE_ISOCHRONE");
      expect(payload).toMatchObject({ accessMode: "walk,drive", maxAccessMins: 30 });
      return reply({
        ...{ type: "ERROR", requestId: payload.requestId },
        message: "HTTP 503",
      });
    };

    it.each([1920, 390])("opens a shared link, and walks if the drive times fail (%i px)", async (width) => {
      const isPhone = width <= 768;
      vi.stubGlobal("innerWidth", width);
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: isPhone && query === "(max-width: 768px)",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      await ready("?access=drive&parking=7.5");
      expect(window.location.search).toBe("?access=walk,drive&parking=7.5");
      expect(note()).toBe("Loading drive times\u2026");
      await fail();
      expect(requests[0]).toMatchObject({
        payload: { accessMode: "walk", maxAccessMins: 30 },
      });
      await route("wasm");
      expect(alert()).toBe(failed);
      expect(note()).toBe("Drive times didn't load. To try again, tick Drive.");
      expect(parking().hidden).toBe(true);
      expect([box("walk").checked, box("drive").checked]).toEqual([true, false]);
      expect(window.location.search).toBe("?a=kings_cross");

      // Trying again works, and still has the price from the link.
      requests.length = 0;
      box("drive").click();
      expect(alert()).toBe("");
      expect(note()).toBe("Loading drive times\u2026");
      await route("wasm");
      expect(note()).toContain("drives only if that saves at least 10 min");
      expect(window.location.search).toBe("?access=walk,drive&parking=7.5");
      expect(parking().hidden).toBe(false);
      expect(parking().querySelector("input")!.value).toBe("7.50");
    });

    it.each(["reset", "cycle", "saved search"])("clears the failure on %s", async (next) => {
      await ready("?access=drive");
      await fail();
      await route("wasm");
      expect(alert()).toBe(failed);
      if (next === "saved search") {
        const input = el(".saved-searches-form__input") as HTMLInputElement;
        input.value = "On foot";
        el(".saved-searches-form").dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
        expect(alert()).toBe(failed);
        el(".saved-searches-item__apply").click();
      } else if (next === "cycle") box("cycle").click();
      else el(".header-action-btn--reset").click();
      expect(alert()).toBe("");
    });

    it("keeps the other ways and the limit if the drives fail", async () => {
      await ready("?access=cycle&walk=15");
      await route("wasm");
      requests.length = 0;
      box("drive").click();
      const { payload } = next("COMPUTE_ISOCHRONE");
      expect(payload).toMatchObject({ accessMode: "cycle,drive", maxAccessMins: 15 });
      const { requestId } = payload;
      await reply({ type: "ERROR", requestId, message: "Timed out" });
      expect(window.location.search).toBe("?access=cycle&walk=15");
      expect(next("COMPUTE_ISOCHRONE").payload).toMatchObject({
        ...{ accessMode: "cycle", maxAccessMins: 15 },
      });
    });

    it("keeps the last box ticked, and uses the usual limit for each mix", async () => {
      await ready("");
      await route("wasm");
      const limit = el("#max-access-slider") as HTMLInputElement;
      for (const [way, search, max, mins] of [
        ["walk", "?a=kings_cross", "45", "30"],
        ["drive", "?access=walk,drive", "45", "30"],
        ["walk", "?access=drive-only", "20", "20"],
        ["drive", "?access=drive-only", "20", "20"],
        ["cycle", "?access=cycle,drive", "30", "30"],
        ["walk", "?access=walk,cycle,drive", "45", "30"],
      ] as const) {
        requests.length = 0;
        const before = window.location.search;
        box(way).click();
        expect([window.location.search, limit.max, limit.value]).toEqual([
          ...[search, max, mins],
        ]);
        // Clearing the last one does nothing, and says why.
        const isKept = search === before;
        expect(box(way).checked).toBe(isKept || search.includes(way));
        expect(note() === "Keep at least one way ticked.").toBe(isKept);
        expect(requests).toHaveLength(isKept ? 0 : 1);
      }
    });

    it("draws only the drive from a link, and keeps it when more loads", async () => {
      await ready("?access=drive", true, { extrasLoading: true });
      const sent = requests.filter(({ type }) => type === "COMPUTE_ISOCHRONE");
      expect(sent).toMatchObject([{ payload: { accessMode: "walk,drive" } }]);
      await reply({
        type: "EXTRAS_READY",
        extras: { hasCycles: false, hasCrime: false },
        crimeRates: new Map(),
      });
      expect(window.location.search).toBe("?access=walk,drive");
      expect(box("drive").checked).toBe(true);
      await route("wasm");

      // The real drives go with the engine if it fails.
      await reply({ type: "EXTRAS_READY", crimeRates: new Map() });
      requests.splice(0, requests.length - 1);
      await reply({
        ...{ type: "INIT_READY", requestId: next("INIT").requestId },
        ...{ engineSource: "demo", hasCycles: true, hasDrives: false },
      });
      expect(next("COMPUTE_ISOCHRONE").payload).toMatchObject({
        ...{ accessMode: "walk", maxAccessMins: 30 },
      });
      expect(window.location.search).toBe("?a=kings_cross");
    });

    it("walks from a shared link when the data has no driving", async () => {
      await ready("?access=drive", false, { extrasLoading: true });
      expect(next("COMPUTE_ISOCHRONE").payload).toMatchObject({
        ...{ accessMode: "walk", maxAccessMins: 30 },
      });
      expect(box("drive").disabled).toBe(true);
      expect(note()).toContain("This map has no driving times.");
    });
  });

  it("coerces accessMode to walk and disables Cycle when INIT_READY reports hasCycles: false", async () => {
    window.history.replaceState(null, "", "/?access=cycle&walk=20");

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: false,
    });

    const isoReq = next("COMPUTE_ISOCHRONE");
    expect(isoReq.payload.accessMode).toBe("walk");
    expect(isoReq.payload.maxAccessMins).toBe(20);
    expect(window.location.search).toBe("?walk=20");

    const box = el('.access-ways [value="cycle"]') as HTMLInputElement;
    expect([box.disabled, box.checked]).toEqual([true, false]);
    expect(el(".access-ways p").textContent).toContain("no cycling or driving times");
  });

  it("shows access-limit search feedback instead of opening the inspector when a cell is present with null durations under maxAccessMins < 30", async () => {
    vi.useFakeTimers();
    const searchLat = 51.466;
    const searchLng = -0.068;
    const searchedHex = latLngToCell(searchLat, searchLng, 9);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            status: 200,
            result: {
              postcode: "SE15 4QN",
              latitude: searchLat,
              longitude: searchLng,
              admin_district: "Southwark",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
    });
    const initialIso = next("COMPUTE_ISOCHRONE");
    const nullCell = {
      h3Index: searchedHex,
      scheduledMins: null,
      p50Mins: null,
      p90Mins: null,
      medianRentGbp: 2000,
      medianRent1BedGbp: 1600,
      medianRent2BedGbp: 2100,
      medianRent3BedGbp: 2700,
      medianPriceKGbp: 500,
    };
    const baseIsoResult = engine.computeIsochrone(initialIso.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...baseIsoResult,
        engineSource: "wasm",
        cells: [nullCell],
      },
    });
    listeners.get("style.load")?.({});

    // Lower maxAccessMins to 15 while the cell remains in state.cells with null durations.
    const slider = el("#max-access-slider") as HTMLInputElement;
    moveSlider(slider, 15);
    const walk15Iso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(walk15Iso.payload),
        engineSource: "wasm",
        cells: [nullCell],
      },
    });

    const searchInput = el('[aria-label="Search location"]') as HTMLInputElement;
    const search = async () => {
      searchInput.value = "SE15 4QN";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(220);
      el(".search-result__main").click();
    };
    await search();
    expect(el(".search-feedback").textContent).toBe(
      "No reachable station within a 15-minute walk of SE15 4QN.",
    );
    expect(requests).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(true);

    // With a limit on changes, a nearby station may only lack a direct route.
    const changesMenu = el("#max-changes-select") as HTMLSelectElement;
    changesMenu.value = "0";
    changesMenu.dispatchEvent(new Event("change", { bubbles: true }));
    const directIso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(directIso.payload),
        engineSource: "wasm",
        cells: [nullCell],
      },
    });
    // With no area left, the page also tries one more change.
    const expectTrial = async () => {
      // A new map cancels the last one, which takes a moment to be noticed.
      await vi.advanceTimersByTimeAsync(0);
      const { payload } = next("COMPUTE_ISOCHRONE");
      expect(payload).toMatchObject({ isTrial: true, maxChanges: 1 });
      return payload;
    };
    await expectTrial();
    await search();
    expect(el(".search-feedback").textContent).toBe(
      "No station within a 15-minute walk of SE15 4QN has a direct route.",
    );
    expect(requests).toHaveLength(0);
    expect(el("#inspector-card").hidden).toBe(true);

    // With two workplaces, it may have one to either of them.
    const toggleCouple = async () => {
      if (workplaceBox("B")) removeWorkplace("B");
      else chooseOffice("Canary Wharf", "B");
      const iso = next("COMPUTE_ISOCHRONE");
      await reply({
        type: "ISOCHRONE_RESULT",
        payload: {
          ...engine.computeIsochrone(iso.payload),
          engineSource: "wasm",
          cells: [nullCell],
        },
      });
      await expectTrial();
    };
    await toggleCouple();
    await search();
    expect(el(".search-feedback").textContent).toBe(
      "No station within a 15-minute walk of SE15 4QN has a direct route to both workplaces.",
    );
    await toggleCouple();

    // At maxAccessMins = 30, a present cell with null duration still opens the inspector.
    moveSlider(slider, 30);
    const walk30Iso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(walk30Iso.payload),
        engineSource: "wasm",
        cells: [nullCell],
      },
    });
    const lastTrial = await expectTrial();
    await search();

    const explainReq = next("EXPLAIN_HEX");
    expect(explainReq.h3Index).toBe(searchedHex);

    // On a new map, the open area's details don't wait for the trial.
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: { ...engine.computeIsochrone(lastTrial), cells: [nullCell] },
    });
    requests.length = 0;
    moveSlider(slider, 25);
    const walk25Iso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(walk25Iso.payload),
        engineSource: "wasm",
        cells: [nullCell],
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.map(({ type }) => type).slice(0, 2)).toEqual([
      "EXPLAIN_HEX",
      "COMPUTE_ISOCHRONE",
    ]);
  });

  it("opens the inspector with maxAccessMins < 30 when any time is reachable, and rejects only when every time is null", async () => {
    vi.useFakeTimers();
    const reachableLat = 51.466;
    const reachableLng = -0.068;
    const reachableHex = latLngToCell(reachableLat, reachableLng, 9);
    const allNullLat = 51.475;
    const allNullLng = -0.055;
    const allNullHex = latLngToCell(allNullLat, allNullLng, 9);
    expect(allNullHex).not.toBe(reachableHex);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        const result = url.includes("SE14%205AA")
          ? {
              postcode: "SE14 5AA",
              latitude: allNullLat,
              longitude: allNullLng,
              admin_district: "Lewisham",
            }
          : {
              postcode: "SE15 4QN",
              latitude: reachableLat,
              longitude: reachableLng,
              admin_district: "Southwark",
            };
        return new Response(JSON.stringify({ status: 200, result }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "wasm",
      hasCycles: true,
    });
    const initialIso = next("COMPUTE_ISOCHRONE");
    const timetableOnlyCell = {
      h3Index: reachableHex,
      scheduledMins: 30,
      p50Mins: null,
      p90Mins: null,
      medianRentGbp: 2000,
      medianRent1BedGbp: 1600,
      medianRent2BedGbp: 2100,
      medianRent3BedGbp: 2700,
      medianPriceKGbp: 500,
    };
    const allNullCell = {
      ...timetableOnlyCell,
      h3Index: allNullHex,
      scheduledMins: null,
    };
    const cells = [timetableOnlyCell, allNullCell];
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(initialIso.payload),
        engineSource: "wasm",
        cells,
      },
    });
    listeners.get("style.load")?.({});

    // Lower maxAccessMins to 15.
    const slider = el("#max-access-slider") as HTMLInputElement;
    moveSlider(slider, 15);
    const shortIso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(shortIso.payload),
        engineSource: "wasm",
        cells,
      },
    });

    // A cell reachable only when nothing is late (scheduledMins: 30) opens.
    const searchInput = el('[aria-label="Search location"]') as HTMLInputElement;
    searchInput.value = "SE15 4QN";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);
    el(".search-result__main").click();

    const explainReq = next("EXPLAIN_HEX");
    expect(explainReq.h3Index).toBe(reachableHex);
    expect(explainReq.maxAccessMins).toBe(15);
    expect(el(".search-feedback").hidden).toBe(true);

    // Cell with every time null under maxAccessMins: 15 shows "No reachable station within ...".
    await vi.advanceTimersByTimeAsync(1000);
    searchInput.value = "SE14 5AA";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);
    el(".search-result__main").click();

    expect(el(".search-feedback").textContent).toBe(
      "No reachable station within a 15-minute walk of SE14 5AA.",
    );
    expect(requests).toHaveLength(0);
  });

  it("shows demo mapped-areas copy for unmapped cells in demo mode while keeping access-limit feedback for excluded cells", async () => {
    vi.useFakeTimers();
    const unmappedLat = 51.466;
    const unmappedLng = -0.068;
    const excludedLat = 51.475;
    const excludedLng = -0.055;
    const excludedHex = latLngToCell(excludedLat, excludedLng, 9);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        const result = url.includes("SE14%205AA")
          ? {
              postcode: "SE14 5AA",
              latitude: excludedLat,
              longitude: excludedLng,
              admin_district: "Lewisham",
            }
          : {
              postcode: "SE15 4QN",
              latitude: unmappedLat,
              longitude: unmappedLng,
              admin_district: "Southwark",
            };
        return new Response(JSON.stringify({ status: 200, result }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      hasCycles: true,
    });
    const initialIso = next("COMPUTE_ISOCHRONE");
    const excludedCell = {
      h3Index: excludedHex,
      scheduledMins: null,
      p50Mins: null,
      p90Mins: null,
      medianRentGbp: 2000,
      medianRent1BedGbp: 1600,
      medianRent2BedGbp: 2100,
      medianRent3BedGbp: 2700,
      medianPriceKGbp: 500,
    };
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(initialIso.payload),
        engineSource: "demo",
        cells: [excludedCell],
      },
    });
    listeners.get("style.load")?.({});

    // Switch to Cycle mode and lower maxAccessMins to 15.
    el('.access-ways [value="cycle"]').click();
    const cycleIso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(cycleIso.payload),
        engineSource: "demo",
        cells: [excludedCell],
      },
    });

    const slider = el("#max-access-slider") as HTMLInputElement;
    moveSlider(slider, 15);
    const cycle15Iso = next("COMPUTE_ISOCHRONE");
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...engine.computeIsochrone(cycle15Iso.payload),
        engineSource: "demo",
        cells: [excludedCell],
      },
    });

    // Unmapped hex in demo mode avoids quoting the slider's cycle limit.
    const searchInput = el('[aria-label="Search location"]') as HTMLInputElement;
    searchInput.value = "SE15 4QN";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);
    el(".search-result__main").click();
    expect(el(".search-feedback").textContent).toBe(
      "SE15 4QN is outside the example's areas.",
    );

    // Present hex excluded by maxAccessMins < 30 still reports the access limit.
    await vi.advanceTimersByTimeAsync(1000);
    searchInput.value = "SE14 5AA";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(220);
    el(".search-result__main").click();
    expect(el(".search-feedback").textContent).toBe(
      "No reachable station within a 15-minute walk or cycle of SE14 5AA.",
    );
    expect(requests).toHaveLength(0);
  });
});
