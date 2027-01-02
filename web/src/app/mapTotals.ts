/** Work out each area's total cost and which areas to draw, and draw them. */
import { isAspect, readAspect } from "../map/areaAspects";
import { findAllowedAreas, lacksTotals } from "../map/areaLimits";
import {
  createLazyHexProperties,
  scanHexFlags,
  type BuildHexPropertiesOptions,
} from "../map/hexLayer";
import type { CommuteMapController } from "../map/mapController";
import type { AppState } from "../state/appState";
import { hasChangedLimits } from "../ui/mapKey";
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
    "setHexData" | "setHexInteractionDisabled" | "setOverlayMode"
  >;
  readonly areExtrasLoading: () => boolean;
  readonly isListOpen: () => boolean;
  readonly updateChart: ShortlistPanel["updateChart"];
  readonly refreshControlPanel: () => void;
  /** Check an open area against the limits again. */
  readonly refreshLimits: () => void;
}

/** Every area's monthly total where known, and which may cost less. */
export interface AreaTotals {
  readonly totals: ReadonlyMap<string, number>;
  readonly upTo: ReadonlySet<string>;
}

export type MapTotals = ReturnType<typeof createMapTotals>;

export function createMapTotals({
  setState,
  workerClient,
  mapController,
  areExtrasLoading,
  isListOpen,
  updateChart,
  refreshControlPanel,
  refreshLimits,
}: MapTotalsNeeds) {
  let allowedAreas: ReadonlySet<string> | null = null;
  // Areas with a known monthly total, or null until something needs them.
  let areaTotals: ReadonlyMap<string, number> | null = null;
  let totalsDrawn = false;
  let drawnMode = state.mode;
  let drawnAspect: string | undefined;
  let lacksFigures = false;
  let hasOutside = false;
  let isOutlined = false;
  let oldTotalsTimer: number | undefined;
  let travelSeq = 0;
  /** The latest prices asked for, which the map and open details share. */
  let asked:
    | { key: string; cells: AppState["cells"]; answer: Promise<AreaTravel> }
    | undefined;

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

  /** Price travel from every area, or join a request for the same prices. */
  function askForTravel(): Promise<AreaTravel> {
    const { officeDays, railcard, parkingGbp, walkSpeed, busesReady } = state;
    const { cells } = state;
    const options = { officeDays, railcard, parkingGbp };
    const request = getRouteRequest();
    const key = JSON.stringify([request, options, walkSpeed, busesReady]);
    if (asked?.key !== key || asked.cells !== cells) {
      const answer = workerClient.areaTravel(request, options);
      asked = { key, cells, answer };
      // Ask again after a failure, which whoever waits for this deals with.
      answer.catch(() => {
        if (asked?.answer === answer) asked = undefined;
      });
    }
    return asked.answer;
  }

  /**
   * Total every area for the open details, without changing what the map
   * shows. Return null if the totals can't be known, or undefined if newer
   * settings replaced the question.
   */
  async function findTotals(): Promise<AreaTotals | null | undefined> {
    const { areaFigures, areaTravel, cells, rentBedrooms } = state;
    if (!areaFigures?.councilTaxBandDGbp) return null;
    if (areaTravel && areaTotals) {
      return { totals: areaTotals, upTo: areaTravel.upTo };
    }
    try {
      const travel = await askForTravel();
      return {
        totals: getAreaTotals(cells, travel, areaFigures, rentBedrooms),
        upTo: travel.upTo,
      };
    } catch (error) {
      return error instanceof SupersededRequestError ? undefined : null;
    }
  }

  /**
   * Price travel for every area, but only while a limit, open area details in
   * total-budget mode, the map colours, Top areas or its ranking needs it.
   * Return undefined if it does not, or if the settings change before the
   * answer arrives.
   */
  async function loadAreaTravel(): Promise<AreaTravel | undefined> {
    const needed =
      (state.isTotalBudget && state.selectedHexId !== null) ||
      state.areaLimits.maxTotal !== undefined ||
      state.overlayMode === "total" ||
      isListOpen() ||
      state.shortlistSort === "total";
    if (!needed || !state.areaFigures?.councilTaxBandDGbp) return undefined;
    const seq = ++travelSeq;
    try {
      const areaTravel = await askForTravel();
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
    const resolvedSchoolKey = findSchoolKey(
      areaFigures?.schoolWalkMins,
      schoolKey,
    );
    const activeCells = awaitsExtras() ? [] : state.cells;
    const hexOptions: BuildHexPropertiesOptions = {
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
      schoolKey: resolvedSchoolKey,
    };
    const hexes = createLazyHexProperties(activeCells, hexOptions);
    const activeAspect = isAspect(overlayMode)
      ? overlayMode === "schools"
        ? `${overlayMode}:${resolvedSchoolKey ?? schoolKey}`
        : overlayMode
      : undefined;
    const aspectChanged =
      activeAspect !== undefined && activeAspect !== drawnAspect;
    // Keep the previous areas on the map while a new search is in flight
    // instead of blanking every area only to repaint it a moment later.
    // Safe because every in-flight search ends by setting loading to false
    // and calling refreshVisualLayers again, which replaces the areas or
    // clears them on failure and empty results; awaitsExtras and switching
    // to a different aspect overlay still clear immediately so stale figures
    // are not painted under a new scale.
    if (
      activeCells.length > 0 ||
      !state.loading ||
      awaitsExtras() ||
      aspectChanged
    ) {
      const flags = scanHexFlags(
        activeCells,
        hexOptions,
        hasChangedLimits(state),
      );
      lacksFigures = flags.lacksFigures;
      hasOutside = flags.hasOutside;
      // The line is busy round the many areas that fit the usual limits.
      isOutlined = flags.isOutlined;
      totalsDrawn = areaTotals !== null;
      drawnMode = state.mode;
      drawnAspect = activeCells.length > 0 ? activeAspect : undefined;
      mapController.setHexInteractionDisabled(false);
      mapController.setHexData(hexes, isOutlined);
    } else {
      mapController.setHexInteractionDisabled(true);
    }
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
    /** Whether the map shows an area in a paler colour. */
    get hasOutside(): boolean {
      return hasOutside;
    },
    /** Whether the map has a line round the areas that fit. */
    get isOutlined(): boolean {
      return isOutlined;
    },
    update,
    areasPending,
    awaitsExtras,
    clearOldTotalsSoon,
    findTotals,
    loadAreaTravel,
    refreshTotals,
    refreshVisualLayers,
  };
}
