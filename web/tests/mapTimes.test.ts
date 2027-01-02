// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMapTimes, type MapTimesNeeds } from "../src/app/mapTimes";
import { setState, state } from "../src/app/store";
import type { HexCommuteCell, IsochroneResponse } from "../src/worker/types";

const noop = () => {};

function makeCell(
  h3Index: string,
  overrides: Partial<HexCommuteCell> = {},
): HexCommuteCell {
  return {
    h3Index,
    scheduledMins: 25,
    p50Mins: 28,
    p90Mins: 34,
    medianRentGbp: 1800,
    medianPriceKGbp: 450,
    nearestStationId: "ST1",
    nearestStationName: "Angel",
    nearestStationMins: 4,
    coLocatedStations: [{ id: "ST1", name: "Angel", mins: 1 }],
    ...overrides,
  };
}

function makeResponse(cells: readonly HexCommuteCell[]): IsochroneResponse {
  return {
    requestId: 1,
    mode: state.mode,
    pinA: {
      ...state.pinA,
      snappedStationId: "KGX",
      snappedStationName: "King's Cross",
      snapWalkMins: 2,
    },
    pinB: null,
    cells,
    engineSource: "wasm",
    computeMs: 5,
  };
}

describe("createMapTimes localPlaces caching", () => {
  const computeIsochrone = vi.fn<MapTimesNeeds["workerClient"]["computeIsochrone"]>();
  const updateSearchContext = vi.fn<MapTimesNeeds["updateSearchContext"]>();
  let times: ReturnType<typeof createMapTimes>;

  beforeEach(() => {
    computeIsochrone.mockReset();
    updateSearchContext.mockReset();
    setState({
      cells: [],
      mode: "p90",
      loading: false,
      busesReady: true,
      busTimes: undefined,
      accessMode: "walk",
      explanation: null,
      comparedExplanations: {},
    });
    times = createMapTimes({
      setState,
      isRoutingReady: () => true,
      workerClient: {
        computeIsochrone,
        setWalkSpeed: noop,
      },
      mapController: { setPins: noop },
      totals: {
        loadAreaTravel: async () => undefined,
        refreshTotals: async () => {},
        refreshVisualLayers: noop,
      },
      areaDetails: {
        forgetPendingFocus: noop,
        hasCurrentDetails: () => true,
        hideOldDetails: noop,
        hideSelected: noop,
        prepareForNewTimes: noop,
        reopenSelected: () => false,
      },
      comparedAreas: {
        forgetDetails: noop,
        pauseExplaining: noop,
        pruneUnmatchedComparedHexes: noop,
        refreshComparedExplanations: async () => {},
      },
      updateSearchContext,
      forgetHomeRequest: noop,
      refreshHome: async () => {},
      refreshControlPanel: noop,
    });
  });

  it("skips rebuilding localPlaces when workplace or day switches keep the same station cells", async () => {
    const firstCells = [
      makeCell("89194ad14d3ffff", { p90Mins: 30 }),
      makeCell("89194ad32c7ffff", {
        p90Mins: 42,
        nearestStationId: "ST2",
        nearestStationName: "Highbury & Islington",
        nearestStationMins: 6,
        coLocatedStations: undefined,
      }),
    ];
    const secondCells = [
      makeCell("89194ad14d3ffff", { scheduledMins: 18, p50Mins: 20, p90Mins: 24 }),
      makeCell("89194ad32c7ffff", {
        scheduledMins: 35,
        p50Mins: 38,
        p90Mins: 50,
        nearestStationId: "ST2",
        nearestStationName: "Highbury & Islington",
        nearestStationMins: 6,
        coLocatedStations: undefined,
      }),
    ];

    computeIsochrone.mockResolvedValueOnce(makeResponse(firstCells));
    await times.recomputeIsochrone();
    expect(updateSearchContext).toHaveBeenCalledTimes(1);

    computeIsochrone.mockResolvedValueOnce(makeResponse(secondCells));
    await times.recomputeIsochrone({ silent: true });
    expect(updateSearchContext).toHaveBeenCalledTimes(1);
  });

  it("rebuilds localPlaces when station metadata or cell set changes", async () => {
    const base = [makeCell("89194ad14d3ffff")];
    computeIsochrone.mockResolvedValueOnce(makeResponse(base));
    await times.recomputeIsochrone();
    expect(updateSearchContext).toHaveBeenCalledTimes(1);

    // Changing station metadata triggers a rebuild.
    const renamed = [
      makeCell("89194ad14d3ffff", {
        nearestStationId: "ST3",
        nearestStationName: "Old Street",
      }),
    ];
    computeIsochrone.mockResolvedValueOnce(makeResponse(renamed));
    await times.recomputeIsochrone();
    expect(updateSearchContext).toHaveBeenCalledTimes(2);

    // Changing coLocatedStations triggers a rebuild.
    const coLocatedChanged = [
      makeCell("89194ad14d3ffff", {
        nearestStationId: "ST3",
        nearestStationName: "Old Street",
        coLocatedStations: [{ id: "ST3", name: "Old Street", mins: 2 }],
      }),
    ];
    computeIsochrone.mockResolvedValueOnce(makeResponse(coLocatedChanged));
    await times.recomputeIsochrone();
    expect(updateSearchContext).toHaveBeenCalledTimes(3);

    // Changing nearestStationMins triggers a rebuild.
    const minsChanged = [
      makeCell("89194ad14d3ffff", {
        nearestStationId: "ST3",
        nearestStationName: "Old Street",
        nearestStationMins: 7,
        coLocatedStations: [{ id: "ST3", name: "Old Street", mins: 2 }],
      }),
    ];
    computeIsochrone.mockResolvedValueOnce(makeResponse(minsChanged));
    await times.recomputeIsochrone();
    expect(updateSearchContext).toHaveBeenCalledTimes(4);

    // Fallback cells without nearestStationId rebuild when bestStationId,
    // bestStationName, or walkMins changes, and reuse the cache otherwise.
    const fallbackBase = [
      makeCell("89194ad14d3ffff", {
        nearestStationId: undefined,
        coLocatedStations: undefined,
        bestStationId: "B1",
        bestStationName: "Bank",
        walkMins: 5,
      }),
    ];
    computeIsochrone.mockResolvedValueOnce(makeResponse(fallbackBase));
    await times.recomputeIsochrone();
    expect(updateSearchContext).toHaveBeenCalledTimes(5);

    // Unchanged fallback station metadata skips rebuilding.
    const fallbackSame = [
      makeCell("89194ad14d3ffff", {
        p90Mins: 22,
        nearestStationId: undefined,
        coLocatedStations: undefined,
        bestStationId: "B1",
        bestStationName: "Bank",
        walkMins: 5,
      }),
    ];
    computeIsochrone.mockResolvedValueOnce(makeResponse(fallbackSame));
    await times.recomputeIsochrone({ silent: true });
    expect(updateSearchContext).toHaveBeenCalledTimes(5);

    const fallbackIdChanged = [
      makeCell("89194ad14d3ffff", {
        nearestStationId: undefined,
        coLocatedStations: undefined,
        bestStationId: "B2",
        bestStationName: "Bank",
        walkMins: 5,
      }),
    ];
    computeIsochrone.mockResolvedValueOnce(makeResponse(fallbackIdChanged));
    await times.recomputeIsochrone();
    expect(updateSearchContext).toHaveBeenCalledTimes(6);

    const fallbackNameChanged = [
      makeCell("89194ad14d3ffff", {
        nearestStationId: undefined,
        coLocatedStations: undefined,
        bestStationId: "B2",
        bestStationName: "Monument",
        walkMins: 5,
      }),
    ];
    computeIsochrone.mockResolvedValueOnce(makeResponse(fallbackNameChanged));
    await times.recomputeIsochrone();
    expect(updateSearchContext).toHaveBeenCalledTimes(7);

    const fallbackWalkChanged = [
      makeCell("89194ad14d3ffff", {
        nearestStationId: undefined,
        coLocatedStations: undefined,
        bestStationId: "B2",
        bestStationName: "Monument",
        walkMins: 8,
      }),
    ];
    computeIsochrone.mockResolvedValueOnce(makeResponse(fallbackWalkChanged));
    await times.recomputeIsochrone();
    expect(updateSearchContext).toHaveBeenCalledTimes(8);

    // Changing cell count triggers a rebuild.
    computeIsochrone.mockResolvedValueOnce(makeResponse([]));
    await times.recomputeIsochrone();
    expect(updateSearchContext).toHaveBeenCalledTimes(9);
  });
});
