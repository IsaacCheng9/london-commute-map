// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { createMapTotals, type MapTotalsNeeds } from "../src/app/mapTotals";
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
