/** Work out each area's total cost and which areas to draw, and draw them. */
import { isAspect, readAspect } from "../map/areaAspects";
import { findAllowedAreas, lacksTotals } from "../map/areaLimits";
import { buildHexProperties } from "../map/hexLayer";
import type { CommuteMapController } from "../map/mapController";
import type { AppState } from "../state/appState";
import { getAreaTotals } from "../ui/monthlyCost";
import type { ShortlistPanel } from "../ui/topAreas/panel";
import {
  findSchoolKey,
  type AreaTravel,
  type ReliabilityMode,
} from "../worker/types";
import {
  SupersededRequestError,
  type RouterWorkerClient,
} from "../worker/workerClient";
import { withoutTotals } from "./missingFigures";
import { getRouteRequest } from "./routeRequest";
import { changesTravelPrices, state, type SetState } from "./store";

/** Long enough for most new prices to arrive, as they take about 0.1 s. */
const OLD_TOTALS_MS = 250;

export interface MapTotalsNeeds {
  readonly setState: SetState<
    "areaTravel" | "areaFigures" | "overlayMode" | "shortlistSort"
  >;
  readonly workerClient: Pick<RouterWorkerClient, "areaTravel">;
  readonly mapController: Pick<
    CommuteMapController,
    "setHexData" | "setOverlayMode"
  >;
  readonly areExtrasLoading: () => boolean;
  readonly isChartShown: () => boolean;
  readonly updateChart: ShortlistPanel["updateChart"];
  readonly refreshControlPanel: () => void;
  /** Check an open area against the limits again. */
  readonly refreshLimits: () => void;
}

export type MapTotals = ReturnType<typeof createMapTotals>;

export function createMapTotals({
  setState,
  workerClient,
  mapController,
  areExtrasLoading,
  isChartShown,
  updateChart,
  refreshControlPanel,
  refreshLimits,
}: MapTotalsNeeds) {
  let allowedAreas: ReadonlySet<string> | null = null;
  // Areas with a known monthly total, or null until something needs them.
  let areaTotals: ReadonlyMap<string, number> | null = null;
  let totalsDrawn = false;
  let drawnMode = state.mode;
  let lacksFigures = false;
  let oldTotalsTimer: number | undefined;
  let travelSeq = 0;

  /** Work out the totals and allowed areas again after these changes. */
  function update(patch: Partial<AppState>): void {
    if (changesTravelPrices(patch)) travelSeq += 1;
    // Work these out only when they can change, to keep dragging smooth.
    const { areaFigures, areaTravel } = state;
    const oldTotals = areaTotals;
    if (!areaTravel || !areaFigures) {
      areaTotals = null;
    } else if ("areaTravel" in patch || "rentBedrooms" in patch) {
      areaTotals = getAreaTotals(
        state.cells,
        areaTravel,
        areaFigures,
        state.rentBedrooms,
      );
    }
    if (
      areaTotals !== oldTotals ||
      "areaLimits" in patch ||
      "schoolKey" in patch ||
      "areaFigures" in patch
    ) {
      allowedAreas = findAllowedAreas(
        areaFigures,
        state.areaLimits,
        state.schoolKey,
        areaTotals,
      );
    }
  }

  /**
   * Keep the old totals on the map for a moment, so it does not flash. Let a
   * second change share the first one's timer, or they could stay for long.
   */
  function clearOldTotalsSoon(): void {
    if (totalsDrawn) {
      oldTotalsTimer ??= window.setTimeout(refreshVisualLayers, OLD_TOTALS_MS);
    }
  }

  /** Return whether a limit or ranking still waits for the totals. */
  function areasPending(): boolean {
    return (
      areaTotals === null &&
      state.cells.length > 0 &&
      !lacksTotals(state.areaFigures) &&
      (state.areaLimits.maxTotal !== undefined ||
        state.shortlistSort === "total")
    );
  }

  /**
   * Return whether the map waits for figures that are still loading. Cycling
   * is left out, because the worker keeps those times back itself.
   */
  function awaitsExtras(): boolean {
    return (
      areExtrasLoading() &&
      (state.overlayMode === "crime" ||
        state.overlayMode === "total" ||
        isAspect(state.overlayMode) ||
        state.maxCrimePer1k !== null ||
        Object.values(state.areaLimits).some((limit) => limit !== undefined))
    );
  }

  /**
   * Price travel for every area, but only while a limit, the map colours or the
   * ranking needs it. Return undefined if it does not, or if the settings
   * change before the answer arrives.
   */
  async function loadAreaTravel(): Promise<AreaTravel | undefined> {
    const needed =
      state.areaLimits.maxTotal !== undefined ||
      state.overlayMode === "total" ||
      isChartShown() ||
      state.shortlistSort === "total";
    if (!needed || !state.areaFigures?.councilTaxBandDGbp) return undefined;
    const { officeDays, railcard, parkingGbp } = state;
    const seq = ++travelSeq;
    try {
      const areaTravel = await workerClient.areaTravel(getRouteRequest(), {
        officeDays,
        railcard,
        parkingGbp,
      });
      return seq === travelSeq ? areaTravel : undefined;
    } catch (error) {
      if (seq !== travelSeq || error instanceof SupersededRequestError) {
        return undefined;
      }
      // Turn total costs off, as when the data has no council tax, because an
      // engine cached before they were added cannot price every area.
      const { councilTaxBandDGbp: _, ...areaFigures } = state.areaFigures;
      setState({ areaFigures, ...withoutTotals(state) });
      mapController.setOverlayMode(state.overlayMode);
      refreshVisualLayers();
      return undefined;
    }
  }

  /** Add the total costs to the map and Top areas once they are ready. */
  async function refreshTotals(): Promise<void> {
    if (state.areaTravel || state.cells.length === 0) return;
    const areaTravel = await loadAreaTravel();
    if (!areaTravel) return;
    setState({ areaTravel });
    refreshVisualLayers();
  }

  function refreshVisualLayers(): void {
    window.clearTimeout(oldTotalsTimer);
    oldTotalsTimer = undefined;
    const { areaFigures, overlayMode, schoolKey } = state;
    const hexes = buildHexProperties(awaitsExtras() ? [] : state.cells, {
      mode: state.mode,
      maxCutoffMins: state.maxCutoffMins,
      maxRentGbp: state.maxRentGbp,
      rentBedrooms: state.rentBedrooms,
      maxCrimePer1k: state.maxCrimePer1k,
      hasCrime: state.hasCrime,
      allowedAreas,
      areaTotals,
      upTo: state.areaTravel?.upTo,
      readAspect:
        areaFigures && isAspect(overlayMode)
          ? readAspect(areaFigures, overlayMode, schoolKey)
          : undefined,
      // Name the kind that the figures are for, which can be the closest one.
      schoolKey: findSchoolKey(areaFigures?.schoolWalkMins, schoolKey),
    });
    lacksFigures = hexes.some(
      ({ aspect, activeMins, withinBudget }) =>
        aspect === -1 && activeMins >= 0 && withinBudget,
    );
    totalsDrawn = areaTotals !== null;
    drawnMode = state.mode;
    mapController.setHexData(hexes);
    updateChart({ ...state, hexes });
    refreshLimits();
    refreshControlPanel();
  }

  return {
    get allowedAreas(): ReadonlySet<string> | null {
      return allowedAreas;
    },
    get areaTotals(): ReadonlyMap<string, number> | null {
      return areaTotals;
    },
    /** Whether the totals are on the map, not only worked out. */
    get totalsDrawn(): boolean {
      return totalsDrawn;
    },
    /** The kind of day on the map, which can lag behind the chosen one. */
    get drawnMode(): ReliabilityMode {
      return drawnMode;
    },
    /** Whether the map colours an area whose aspect is not known. */
    get lacksFigures(): boolean {
      return lacksFigures;
    },
    update,
    areasPending,
    awaitsExtras,
    clearOldTotalsSoon,
    loadAreaTravel,
    refreshTotals,
    refreshVisualLayers,
  };
}
