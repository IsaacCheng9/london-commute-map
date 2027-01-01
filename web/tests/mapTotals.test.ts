// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { createMapTotals, type MapTotalsNeeds } from "../src/app/mapTotals";
import { ASPECTS, ASPECT_KEYS, rankAspect } from "../src/map/areaAspects";
import { setState, state } from "../src/app/store";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import type { AreaTravel } from "../src/worker/types";
import { SupersededRequestError } from "../src/worker/workerClient";

const engine = new LondonDemoEngine();
const { cells } = engine.computeIsochrone({
  requestId: 1,
  mode: "p90",
  trip: "morning",
  pinA: state.pinA,
  pinB: null,
  maxCutoffMins: 90,
});
const travel: AreaTravel = {
  h3Indexes: cells.map(({ h3Index }) => h3Index),
  travelGbp: new Float64Array(cells.length).fill(100),
  upTo: new Set(),
};
const areaTravel = vi.fn<MapTotalsNeeds["workerClient"]["areaTravel"]>();
const noop = () => {};
/** Follow every change to the settings, as the app does. */
const change = (patch: Parameters<typeof setState>[0]) => {
  setState(patch);
  totals.update(patch);
};
let totals: ReturnType<typeof createMapTotals>;

beforeEach(() => {
  areaTravel.mockReset().mockResolvedValue(travel);
  setState({ schoolKey: "good_any" });
  totals = createMapTotals({
    setState: change,
    workerClient: { areaTravel },
    mapController: { setHexData: noop, setOverlayMode: noop },
    areExtrasLoading: () => false,
    isChartShown: () => false,
    updateChart: noop,
    refreshControlPanel: noop,
    refreshLimits: noop,
  } as unknown as MapTotalsNeeds);
  change({ cells, areaFigures: engine.getAreaFigures(), areaLimits: {} });
});

it("prices areas once for open details, without changing the map", async () => {
  const first = await totals.findTotals();
  expect(first!.totals.size).toBeGreaterThan(0);
  expect(await totals.findTotals()).toEqual(first);
  expect(areaTravel).toHaveBeenCalledTimes(1);
  expect([state.areaTravel, totals.areaTotals]).toEqual([undefined, null]);

  change({ officeDays: 1 });
  await totals.findTotals();
  expect(areaTravel).toHaveBeenCalledTimes(2);
});

it("shares one request with a map that needs the same prices", async () => {
  // A second request would cancel the first, and leave the map without any.
  const forDetails = totals.findTotals();
  change({ areaLimits: { maxTotal: 3500 } });
  await totals.refreshTotals();
  expect(areaTravel).toHaveBeenCalledTimes(1);
  expect((await forDetails)!.totals).toEqual(totals.areaTotals);
  expect((await totals.findTotals())!.totals).toBe(totals.areaTotals);
});

it("says when there are no totals, and asks again after a failure", async () => {
  areaTravel.mockRejectedValueOnce(new Error("Old engine"));
  expect(await totals.findTotals()).toBeNull();
  areaTravel.mockRejectedValueOnce(new SupersededRequestError(1));
  expect(await totals.findTotals()).toBeUndefined();
  expect((await totals.findTotals())!.totals.size).toBeGreaterThan(0);
  change({ areaFigures: null });
  expect(await totals.findTotals()).toBeNull();
});

it("warms aspect ranks off the click path once area figures settle", () => {
  vi.useFakeTimers();
  const freshFigures = { ...engine.getAreaFigures() };
  const find = vi.spyOn(ASPECTS.quiet, "find");
  try {
    change({ areaFigures: freshFigures });
    totals.refreshVisualLayers();
    expect(find).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(find).toHaveBeenCalledTimes(1);
    rankAspect(freshFigures, "quiet", state.schoolKey);
    expect(find).toHaveBeenCalledTimes(1);
    totals.refreshVisualLayers();
    vi.runAllTimers();
    expect(find).toHaveBeenCalledTimes(1);

    // Clearing areaFigures cancels a pending fallback timeout and drops state.
    const nextFigures = { ...engine.getAreaFigures() };
    change({ areaFigures: nextFigures });
    totals.refreshVisualLayers();
    change({ areaFigures: null });
    vi.runAllTimers();
    expect(find).toHaveBeenCalledTimes(1);
  } finally {
    find.mockRestore();
    vi.useRealTimers();
  }
});

it("uses requestIdleCallback to warm all 7 aspects and skips stale callbacks", () => {
  const originalRequestIdle = Object.getOwnPropertyDescriptor(
    window,
    "requestIdleCallback",
  );
  const originalCancelIdle = Object.getOwnPropertyDescriptor(
    window,
    "cancelIdleCallback",
  );
  let nextId = 1;
  const callbacks: Array<() => void> = [];
  const requestIdle = vi.fn((cb: IdleRequestCallback) => {
    callbacks.push(() => cb({ didTimeout: false, timeRemaining: () => 50 }));
    return nextId++;
  });
  const cancelIdle = vi.fn();
  window.requestIdleCallback = requestIdle;
  window.cancelIdleCallback = cancelIdle;

  const spies = ASPECT_KEYS.map((key) => vi.spyOn(ASPECTS[key], "find"));
  const schoolsSpy = spies[ASPECT_KEYS.indexOf("schools")]!;
  try {
    const freshFigures = { ...engine.getAreaFigures() };
    change({ areaFigures: freshFigures });
    totals.refreshVisualLayers();
    expect(requestIdle).toHaveBeenCalledTimes(1);
    expect(requestIdle).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 150,
    });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();

    callbacks[0]!();
    for (const spy of spies) expect(spy).toHaveBeenCalledTimes(1);
    expect(schoolsSpy).toHaveBeenCalledWith(freshFigures, state.schoolKey);
    for (const key of ASPECT_KEYS) {
      expect(rankAspect(freshFigures, key, state.schoolKey)).not.toBeNull();
    }
    for (const spy of spies) expect(spy).toHaveBeenCalledTimes(1);

    // Skip warming when areaFigures changes before the idle callback fires.
    spies.forEach((spy) => spy.mockClear());
    const staleAreaFigures = { ...engine.getAreaFigures() };
    const newerAreaFigures = { ...engine.getAreaFigures() };
    change({ areaFigures: staleAreaFigures });
    totals.refreshVisualLayers();
    const staleAreaCb = callbacks.at(-1)!;
    setState({ areaFigures: newerAreaFigures });
    staleAreaCb();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();

    // Clearing areaFigures cancels the pending idle handle and skips warming.
    const clearedFigures = { ...engine.getAreaFigures() };
    change({ areaFigures: clearedFigures });
    totals.refreshVisualLayers();
    const clearedId = nextId - 1;
    const clearedCb = callbacks.at(-1)!;
    change({ areaFigures: null });
    expect(cancelIdle).toHaveBeenCalledWith(clearedId);
    clearedCb();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();

    // Skip warming when schoolKey changes before the idle callback fires.
    const schoolFigures = { ...engine.getAreaFigures() };
    change({ areaFigures: schoolFigures });
    totals.refreshVisualLayers();
    const staleSchoolId = nextId - 1;
    const staleSchoolCb = callbacks.at(-1)!;
    setState({ schoolKey: "outstanding_primary" });
    staleSchoolCb();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();

    // Switching schoolKey cancels any active handle and schedules the new one.
    setState({ schoolKey: "good_any" });
    totals.refreshVisualLayers();
    const replacedId = nextId - 1;
    const replacedCb = callbacks.at(-1)!;
    change({ schoolKey: "outstanding_secondary" });
    expect(cancelIdle).toHaveBeenCalledWith(replacedId);
    expect(staleSchoolId).toBeLessThan(replacedId);
    replacedCb();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();

    callbacks.at(-1)!();
    expect(schoolsSpy).toHaveBeenCalledTimes(1);
    expect(schoolsSpy).toHaveBeenCalledWith(
      schoolFigures,
      "outstanding_secondary",
    );
  } finally {
    for (const spy of spies) spy.mockRestore();
    if (originalRequestIdle) {
      Object.defineProperty(window, "requestIdleCallback", originalRequestIdle);
    } else {
      delete (window as Partial<Window>).requestIdleCallback;
    }
    if (originalCancelIdle) {
      Object.defineProperty(window, "cancelIdleCallback", originalCancelIdle);
    } else {
      delete (window as Partial<Window>).cancelIdleCallback;
    }
  }
});

it("warms the new school rank when schoolKey changes without area limits", () => {
  vi.useFakeTimers();
  const freshFigures = { ...engine.getAreaFigures() };
  const find = vi.spyOn(ASPECTS.schools, "find");
  try {
    change({ areaFigures: freshFigures, areaLimits: {} });
    totals.refreshVisualLayers();
    vi.runAllTimers();
    expect(find).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenLastCalledWith(freshFigures, "good_any");

    // Switch school choice without active limits or refreshVisualLayers.
    change({ schoolKey: "outstanding_primary" });
    expect(find).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(find).toHaveBeenCalledTimes(2);
    expect(find).toHaveBeenLastCalledWith(freshFigures, "outstanding_primary");

    rankAspect(freshFigures, "schools", "outstanding_primary");
    expect(find).toHaveBeenCalledTimes(2);
    totals.refreshVisualLayers();
    vi.runAllTimers();
    expect(find).toHaveBeenCalledTimes(2);
  } finally {
    find.mockRestore();
    vi.useRealTimers();
  }
});
