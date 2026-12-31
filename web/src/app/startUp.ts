import type { CommuteMapController } from "../map/mapController";
import { loadStreetTiles } from "../map/streetTiles";
import { chooseAccess, type SnapshotExtras } from "../worker/types";
import type { RouterWorkerClient } from "../worker/workerClient";
import type { RecomputeOptions } from "./areaDetails";
import type { AreaFacts } from "./areaFacts";
import { withoutMissingFigures } from "./missingFigures";
import type { StatusPills } from "./statusPills";
import { state, type SetState } from "./store";

export interface StartUpNeeds {
  readonly setState: SetState<
    | "accessMode"
    | "areaFigures"
    | "busesLoading"
    | "busesReady"
    | "cells"
    | "engineSource"
    | "hasBuses"
    | "hasCrime"
    | "hasCycles"
    | "hasDrives"
    | "hasHighSpeed"
    | "loading"
    | "maxAccessMins"
    | "maxCrimePer1k"
    | "overlayMode"
    | "routingError"
    | "shortlistSort"
    | "shortlistWeights"
    | "snapshotNotice"
  >;
  readonly workerClient: Pick<
    RouterWorkerClient,
    "init" | "onBusesReady" | "onExtrasReady" | "onFilesReady"
  >;
  readonly mapController: Pick<
    CommuteMapController,
    "setOverlayMode" | "setTransitLinesVisible" | "setTransitNetwork"
  >;
  readonly areaFacts: Pick<AreaFacts, "useExtras">;
  readonly statusPills: Pick<StatusPills, "startLiveStatus" | "stopLiveStatus">;
  readonly clearUnmatchedSelectedHex: () => void;
  readonly pruneUnmatchedComparedHexes: () => void;
  readonly refreshHome: () => Promise<void>;
  readonly refreshControlPanel: () => void;
  readonly refreshVisualLayers: () => void;
  readonly refreshTotals: () => Promise<void>;
  readonly recomputeIsochrone: (options?: RecomputeOptions) => Promise<void>;
}

/** Load the map's data, and use the parts of it that arrive late. */
export function createStartUp({
  setState,
  workerClient,
  mapController,
  areaFacts,
  statusPills,
  clearUnmatchedSelectedHex,
  pruneUnmatchedComparedHexes,
  refreshHome,
  refreshControlPanel,
  refreshVisualLayers,
  refreshTotals,
  recomputeIsochrone,
}: StartUpNeeds) {
  let routingReady = false;
  // Whether the cycling, crime and neighbourhood files are still on their way.
  let extrasLoading = false;

  workerClient.onFilesReady(loadStreetTiles);
  workerClient.onBusesReady((available: boolean) => {
    if (available) {
      setState({
        busesLoading: false,
        busesReady: true,
      });
      if (state.includeBuses && routingReady) {
        void recomputeIsochrone({ silent: true });
      } else {
        refreshControlPanel();
      }
      return;
    }
    setState({
      hasBuses: false,
      busesLoading: false,
      busesReady: false,
    });
    clearUnmatchedSelectedHex();
    pruneUnmatchedComparedHexes();
    refreshControlPanel();
    void refreshHome();
  });

  /** Use the late files, dropping any setting that they can't support. */
  function useExtras(extras: SnapshotExtras): void {
    extrasLoading = false;
    areaFacts.useExtras(extras);
    const hasCycles = extras.hasCycles ?? state.hasCycles;
    const hasCrime = extras.hasCrime ?? state.hasCrime;
    const areaFigures = extras.areaFigures ?? null;
    const shown = withoutMissingFigures(state, { hasCrime, areaFigures });
    const overlayChanged = shown.overlayMode !== state.overlayMode;
    setState({
      hasCycles,
      hasCrime,
      areaFigures,
      ...chooseAccess(state, { hasCycles, hasDrives: state.hasDrives }),
      ...shown,
    });
    if (overlayChanged) mapController.setOverlayMode(shown.overlayMode);
  }

  workerClient.onExtrasReady((extras, crimeRates) => {
    if (!extras) {
      // The demo's times are made up, so show no real disruptions beside them.
      statusPills.stopLiveStatus();
      void start();
      return;
    }
    useExtras(extras);
    // Add crime to the areas already on the map, without a new search.
    setState({
      cells: state.cells.map((cell) => {
        const crimeRatePer1k = crimeRates.get(cell.h3Index);
        return crimeRatePer1k === undefined ? cell : { ...cell, crimeRatePer1k };
      }),
    });
    refreshVisualLayers();
    void refreshTotals();
    void refreshHome();
  });

  async function start(): Promise<void> {
    mapController.setOverlayMode(state.overlayMode);
    mapController.setTransitLinesVisible(state.showTransitLines);
    refreshControlPanel();
    try {
      const ack = await workerClient.init({
        snapshotBaseUrl: import.meta.env.VITE_SNAPSHOT_BASE_URL,
        wasmUrl: import.meta.env.VITE_WASM_URL,
      });
      routingReady = true;
      const hasBuses = Boolean(ack.hasBuses);
      const hasDrives = Boolean(ack.hasDrives);
      setState({
        engineSource: ack.engineSource,
        snapshotNotice: ack.notice,
        hasDrives,
        ...chooseAccess(state, { hasCycles: state.hasCycles, hasDrives }),
        hasBuses,
        hasHighSpeed: Boolean(ack.hasHighSpeed),
        busesLoading: hasBuses,
        busesReady: false,
      });
      extrasLoading = Boolean(ack.extrasLoading);
      if (!extrasLoading) useExtras(ack);
      mapController.setTransitNetwork(ack.transitNetwork ?? null);
      if (ack.engineSource === "wasm") {
        statusPills.startLiveStatus();
      }
      await recomputeIsochrone();
    } catch (error) {
      const detail =
        error instanceof Error
          ? error.message
          : "Failed to initialise routing worker.";
      setState({
        loading: false,
        routingError: `Routing engine unavailable: ${detail}`,
      });
      refreshControlPanel();
    } finally {
      // The demo and failures have no files to wait for.
      loadStreetTiles();
    }
  }

  return {
    start,
    isRoutingReady: (): boolean => routingReady,
    areExtrasLoading: (): boolean => extrasLoading,
  };
}
