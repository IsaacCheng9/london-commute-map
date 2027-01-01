import type { CommuteMapController } from "../map/mapController";
import { findArea } from "../map/areaAspects";
import { loadStreetTiles } from "../map/streetTiles";
import { setPlaceFinder } from "../ui/areaName";
import { showLoadFailed } from "../ui/loadFailedCard";
import {
  chooseAccess,
  hasWay,
  type LoadFailure,
  type SnapshotExtras,
} from "../worker/types";
import type { RouterWorkerClient } from "../worker/workerClient";
import type { RecomputeOptions } from "./areaDetails";
import type { AreaFacts } from "./areaFacts";
import { withoutMissingFigures } from "./missingFigures";
import { getRouteRequest } from "./routeRequest";
import type { StatusPills } from "./statusPills";
import { state, type SetState } from "./store";

export interface StartUpNeeds {
  readonly bannerHost: HTMLElement;
  readonly setState: SetState<
    | "accessMode"
    | "areaFigures"
    | "nearStations"
    | "busesReady"
    | "busTimes"
    | "cells"
    | "engineSource"
    | "hasBuses"
    | "hasCrime"
    | "hasCycles"
    | "hasDrives"
    | "hasHighSpeed"
    | "loadFailure"
    | "loading"
    | "maxAccessMins"
    | "maxCrimePer1k"
    | "overlayMode"
    | "shortlistSort"
    | "shortlistWeights"
    | "snapshotNotice"
  >;
  readonly workerClient: Pick<
    RouterWorkerClient,
    "init" | "onBusesReady" | "onExtrasReady"
  >;
  readonly mapController: Pick<
    CommuteMapController,
    "setOverlayMode" | "setTransitLinesVisible" | "setTransitNetwork"
  >;
  readonly areaFacts: Pick<AreaFacts, "useExtras">;
  readonly statusPills: Pick<StatusPills, "startLiveStatus" | "stopLiveStatus">;
  readonly isOpeningScreenOpen?: () => boolean;
  readonly leaveOpeningScreen: () => void;
  readonly hideSelected: () => void;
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
  bannerHost,
  setState,
  workerClient,
  mapController,
  areaFacts,
  statusPills,
  isOpeningScreenOpen,
  leaveOpeningScreen,
  hideSelected,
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

  workerClient.onBusesReady((available: boolean) => {
    if (available) {
      setState({ busesReady: true });
      if (state.includeBuses && routingReady) {
        void recomputeIsochrone({ silent: true });
      } else {
        refreshControlPanel();
      }
      return;
    }
    setState({
      hasBuses: false,
      busesReady: false,
      busTimes: "failed",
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
    const { names, places } = extras.areaPlaces ?? {};
    setPlaceFinder(
      areaFigures && places
        ? (id) => names![places[findArea(areaFigures, id) ?? -1]!]
        : null,
    );
    const shown = withoutMissingFigures(state, { hasCrime, areaFigures });
    const overlayChanged = shown.overlayMode !== state.overlayMode;
    setState({
      hasCycles,
      hasCrime,
      areaFigures,
      nearStations: extras.nearStations,
      ...chooseAccess(state, { hasCycles, hasDrives: state.hasDrives }),
      ...shown,
    });
    if (overlayChanged) mapController.setOverlayMode(shown.overlayMode);
  }

  workerClient.onExtrasReady((extras, crimeRates) => {
    if (!extras) {
      // The demo's times are made up, so show no real disruptions beside them.
      statusPills.stopLiveStatus();
      // Restart without pipelining, as the worker is expected to report a failure.
      void start(false);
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

  /** Show a card over the plain map, in place of everything else. */
  function showFailure(failure: LoadFailure, onExample?: () => void): void {
    // Do this first, or its search would stop waiting for the stations and
    // look online instead.
    leaveOpeningScreen();
    // Then set this, so that nothing that follows changes the address.
    setState({
      cells: [],
      loadFailure: failure,
      loading: false,
      busTimes: undefined,
    });
    hideSelected();
    refreshVisualLayers();
    refreshControlPanel();
    showLoadFailed(bannerHost, failure, onExample);
  }

  /** Snapshot every routing input so post-ack checks catch any drift. */
  function getInitialIsochroneKey(): string {
    return JSON.stringify([
      getRouteRequest(),
      state.maxCutoffMins,
      state.walkSpeed,
    ]);
  }

  async function start(allowPipeline = true): Promise<void> {
    routingReady = false;
    // Start the worker INIT before panel setup so worker boot, WASM compile,
    // and snapshot fetches overlap the main-thread UI work instead of idling.
    const initPromise = workerClient.init({
      snapshotBaseUrl: import.meta.env.VITE_SNAPSHOT_BASE_URL,
      wasmUrl: import.meta.env.VITE_WASM_URL,
    });
    mapController.setOverlayMode(state.overlayMode);
    mapController.setTransitLinesVisible(state.showTransitLines);
    refreshControlPanel();
    // Pipeline the first isochrone behind INIT instead of waiting for the
    // INIT_READY ack. Ordering invariant: MessagePort delivers messages in
    // FIFO order, routerWorker publishes its in-flight init promise before
    // its first await, and workerClient holds any early ISOCHRONE_RESULT
    // until INIT_READY is handled so ack state always lands first.
    // Skip pipelining when:
    // - restarting after an extras failure (INIT will return failure);
    // - the first-visit opening screen is open (workplace not chosen yet); or
    // - driving is selected (only INIT_READY reports whether drives exist).
    const canPipeline =
      allowPipeline &&
      !isOpeningScreenOpen?.() &&
      !hasWay(state.accessMode, "drive");
    const pipelinedKey = canPipeline ? getInitialIsochroneKey() : undefined;
    const firstTimes = canPipeline
      ? recomputeIsochrone({ initial: true })
      : undefined;
    try {
      const ack = await initPromise;
      loadStreetTiles();
      const { failure } = ack;
      // Show no made-up figures until someone asks for them.
      if (failure) {
        await new Promise<void>((resolve) => showFailure(failure, resolve));
      }
      routingReady = true;
      const hasBuses = Boolean(ack.hasBuses);
      const hasDrives = Boolean(ack.hasDrives);
      setState({
        engineSource: ack.engineSource,
        loadFailure: failure,
        snapshotNotice: ack.notice,
        hasDrives,
        ...chooseAccess(state, { hasCycles: state.hasCycles, hasDrives }),
        hasBuses,
        hasHighSpeed: Boolean(ack.hasHighSpeed),
        busesReady: false,
        busTimes: hasBuses ? "adding" : undefined,
      });
      extrasLoading = Boolean(ack.extrasLoading);
      if (extrasLoading) setPlaceFinder("loading");
      else useExtras(ack);
      mapController.setTransitNetwork(ack.transitNetwork ?? null);
      if (ack.engineSource === "wasm") {
        statusPills.startLiveStatus();
      }
      // Reuse the pipelined first map only when INIT succeeded without a
      // failure card and neither chooseAccess nor user input changed the query.
      if (
        !failure &&
        firstTimes &&
        getInitialIsochroneKey() === pipelinedKey
      ) {
        // Update controls and map key with ack capabilities before the map arrives.
        refreshControlPanel();
        await firstTimes;
      } else {
        await recomputeIsochrone();
      }
    } catch {
      // The example needs the worker too, so leave it out.
      showFailure("data");
    } finally {
      // Show the streets if the engine fails. Otherwise they already load.
      loadStreetTiles();
    }
  }

  return {
    start,
    isRoutingReady: (): boolean => routingReady,
    areExtrasLoading: (): boolean => extrasLoading,
  };
}
