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
const setHexData = vi.fn<MapTotalsNeeds["mapController"]["setHexData"]>();
const setHexInteractionDisabled =
  vi.fn<MapTotalsNeeds["mapController"]["setHexInteractionDisabled"]>();
const noop = () => {};
/** Follow every change to the settings, as the app does. */
const change = (patch: Parameters<typeof setState>[0]) => {
  setState(patch);
  totals.update(patch);
};
let extrasLoading = false;
let totals: ReturnType<typeof createMapTotals>;

beforeEach(() => {
  extrasLoading = false;
  areaTravel.mockReset().mockResolvedValue(travel);
  setHexData.mockReset();
  setHexInteractionDisabled.mockReset();
  totals = createMapTotals({
    setState: change,
    workerClient: { areaTravel },
    mapController: {
      setHexData,
      setHexInteractionDisabled,
      setOverlayMode: noop,
    },
    areExtrasLoading: () => extrasLoading,
    isListOpen: () => false,
    updateChart: noop,
    refreshControlPanel: noop,
    refreshLimits: noop,
  });
  change({
    cells,
    mode: "p90",
    maxCutoffMins: 90,
    loading: false,
    overlayMode: "commute",
    isTotalBudget: false,
    selectedHexId: null,
    areaTravel: undefined,
    areaFigures: engine.getAreaFigures(),
    areaLimits: {},
    schoolKey: "good_any",
  });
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

it("skips blanking the map while a new search loads, then draws once", () => {
  totals.refreshVisualLayers();
  expect(setHexData).toHaveBeenCalledTimes(1);
  expect(setHexData.mock.lastCall![0]).toHaveLength(cells.length);
  expect(setHexInteractionDisabled).toHaveBeenLastCalledWith(false);
  setHexData.mockClear();
  setHexInteractionDisabled.mockClear();

  // Start a new search: cells empty while loading, so keep old colours drawn.
  change({ loading: true, cells: [] });
  totals.refreshVisualLayers();
  expect(setHexData).not.toHaveBeenCalled();
  expect(setHexInteractionDisabled).toHaveBeenLastCalledWith(true);

  // Finish the search: draw the new areas in a single update.
  change({ loading: false, cells });
  totals.refreshVisualLayers();
  expect(setHexData).toHaveBeenCalledTimes(1);
  expect(setHexData.mock.lastCall![0]).toHaveLength(cells.length);
  expect(setHexInteractionDisabled).toHaveBeenLastCalledWith(false);
});

it("clears stale areas when a search fails or returns no reachable areas", () => {
  totals.refreshVisualLayers();
  setHexData.mockClear();
  setHexInteractionDisabled.mockClear();

  change({ loading: true, cells: [] });
  totals.refreshVisualLayers();
  expect(setHexData).not.toHaveBeenCalled();
  expect(setHexInteractionDisabled).toHaveBeenLastCalledWith(true);

  // Loading ends with no cells (failure or empty result): clear stale colours.
  change({ loading: false, cells: [] });
  totals.refreshVisualLayers();
  expect(setHexData).toHaveBeenCalledTimes(1);
  expect(setHexData).toHaveBeenLastCalledWith([], false);
  expect(setHexInteractionDisabled).toHaveBeenLastCalledWith(false);
});

it("still clears immediately when an overlay waits on late files", () => {
  totals.refreshVisualLayers();
  setHexData.mockClear();

  extrasLoading = true;
  change({ loading: true, cells: [], overlayMode: "crime" });
  totals.refreshVisualLayers();
  expect(setHexData).toHaveBeenCalledTimes(1);
  expect(setHexData).toHaveBeenLastCalledWith([], false);
  expect(setHexInteractionDisabled).toHaveBeenLastCalledWith(false);
});

it("keeps legend metadata matching the drawn map while loading skips redraw", () => {
  const baseFigures = engine.getAreaFigures();
  const noiseDb = new Uint8Array(baseFigures.noiseDb!);
  // Mark one reachable cell as missing noise data so lacksFigures is true.
  const firstReachable = cells.find((cell) => cell.p90Mins !== null)!;
  const idx = baseFigures.h3Indexes.indexOf(firstReachable.h3Index);
  noiseDb[idx] = 255;

  change({
    mode: "p90",
    maxCutoffMins: 40,
    overlayMode: "quiet",
    areaTravel: travel,
    areaFigures: { ...baseFigures, noiseDb },
  });
  totals.refreshVisualLayers();
  expect(totals.lacksFigures).toBe(true);
  expect(totals.hasOutside).toBe(true);
  expect(totals.isOutlined).toBe(true);
  expect(totals.totalsDrawn).toBe(true);
  expect(totals.drawnMode).toBe("p90");
  setHexData.mockClear();

  // Start loading with different mode and cleared totals; keep drawn metadata.
  change({
    loading: true,
    cells: [],
    mode: "scheduled",
    areaTravel: undefined,
  });
  totals.refreshVisualLayers();
  expect(setHexData).not.toHaveBeenCalled();
  expect(totals.lacksFigures).toBe(true);
  expect(totals.hasOutside).toBe(true);
  expect(totals.isOutlined).toBe(true);
  expect(totals.totalsDrawn).toBe(true);
  expect(totals.drawnMode).toBe("p90");

  // Once loading finishes with empty cells, metadata updates to match.
  change({ loading: false, cells: [] });
  totals.refreshVisualLayers();
  expect(setHexData).toHaveBeenCalledTimes(1);
  expect(totals.lacksFigures).toBe(false);
  expect(totals.hasOutside).toBe(false);
  expect(totals.isOutlined).toBe(false);
  expect(totals.totalsDrawn).toBe(false);
  expect(totals.drawnMode).toBe("scheduled");
});

it("clears stale areas when switching to a different aspect overlay while loading", () => {
  // Draw quiet overlay first.
  change({ overlayMode: "quiet" });
  totals.refreshVisualLayers();
  setHexData.mockClear();

  // Loading on the same aspect keeps the stale areas drawn.
  change({ loading: true, cells: [] });
  totals.refreshVisualLayers();
  expect(setHexData).not.toHaveBeenCalled();

  // Switching to a different aspect while loading clears stale values.
  change({ overlayMode: "air" });
  totals.refreshVisualLayers();
  expect(setHexData).toHaveBeenCalledTimes(1);
  expect(setHexData).toHaveBeenLastCalledWith([], false);
  expect(setHexInteractionDisabled).toHaveBeenLastCalledWith(false);

  // Switching from a non-aspect overlay to an aspect overlay while loading clears too.
  change({ loading: false, cells, overlayMode: "commute" });
  totals.refreshVisualLayers();
  setHexData.mockClear();

  change({ loading: true, cells: [], overlayMode: "quiet" });
  totals.refreshVisualLayers();
  expect(setHexData).toHaveBeenCalledTimes(1);
  expect(setHexData).toHaveBeenLastCalledWith([], false);

  // Switching school kind while on the schools overlay clears during loading.
  const baseFigures = engine.getAreaFigures();
  const schoolWalkMins = {
    good_any: new Uint8Array(baseFigures.h3Indexes.length).fill(10),
    outstanding_primary: new Uint8Array(baseFigures.h3Indexes.length).fill(15),
  };
  change({
    loading: false,
    cells,
    overlayMode: "schools",
    schoolKey: "good_any",
    areaFigures: { ...baseFigures, schoolWalkMins },
  });
  totals.refreshVisualLayers();
  setHexData.mockClear();

  change({ loading: true, cells: [], schoolKey: "outstanding_primary" });
  totals.refreshVisualLayers();
  expect(setHexData).toHaveBeenCalledTimes(1);
  expect(setHexData).toHaveBeenLastCalledWith([], false);
});

it("prices area travel for uncapped total-budget mode only while an area is selected", async () => {
  change({ isTotalBudget: true, areaLimits: {}, selectedHexId: null });
  await totals.refreshTotals();
  expect(areaTravel).not.toHaveBeenCalled();
  expect(totals.areaTotals).toBeNull();

  change({ selectedHexId: cells[0]!.h3Index });
  await totals.refreshTotals();
  expect(areaTravel).toHaveBeenCalledTimes(1);
  expect(totals.areaTotals?.size).toBeGreaterThan(0);
});
