/** Work out the times on the map, and keep track of which are out of date. */
import type { CommuteMapController } from "../map/mapController";
import type { LocationSearch } from "../ui/search/locationSearch";
import { areBusesComing } from "../state/appState";
import { buildLocalPlaces } from "../ui/search/places";
import { chooseAccess, hasWay } from "../worker/types";
import {
  SupersededRequestError,
  type RouterWorkerClient,
} from "../worker/workerClient";
import type { AreaDetails, RecomputeOptions } from "./areaDetails";
import type { ComparedAreas } from "./comparedAreas";
import type { MapTotals } from "./mapTotals";
import { getRouteRequest } from "./routeRequest";
import { state, type SetState } from "./store";

export interface MapTimesNeeds {
  readonly setState: SetState<
    | "busTimes"
    | "cells"
    | "computeMs"
    | "loading"
    | "routingError"
    | "resolvedPinA"
    | "resolvedPinB"
    | "engineSource"
    | "snapshotNotice"
    | "snapshotModes"
    | "areaTravel"
    | "accessMode"
    | "maxAccessMins"
    | "drivesReady"
    | "drivesFailed"
    | "homeDetails"
    | "selectedHexId"
    | "explanation"
    | "comparedExplanations"
  >;
  readonly isRoutingReady: () => boolean;
  readonly workerClient: Pick<
    RouterWorkerClient,
    "computeIsochrone" | "setWalkSpeed"
  >;
  readonly mapController: Pick<CommuteMapController, "setPins">;
  readonly totals: Pick<
    MapTotals,
    "loadAreaTravel" | "refreshTotals" | "refreshVisualLayers"
  >;
  readonly areaDetails: Pick<
    AreaDetails,
    | "forgetPendingFocus"
    | "hasCurrentDetails"
    | "hideOldDetails"
    | "hideSelected"
    | "prepareForNewTimes"
    | "reopenSelected"
  >;
  readonly comparedAreas: Pick<
    ComparedAreas,
    | "forgetDetails"
    | "pauseExplaining"
    | "pruneUnmatchedComparedHexes"
    | "refreshComparedExplanations"
  >;
  readonly updateSearchContext: LocationSearch["updateContext"];
  readonly forgetHomeRequest: () => void;
  readonly refreshHome: () => Promise<void>;
  readonly refreshControlPanel: () => void;
}

/** What the other parts may ask about the times on the map. */
export type MapTimes = Omit<
  ReturnType<typeof createMapTimes>,
  "recomputeIsochrone"
>;

export function createMapTimes({
  setState,
  isRoutingReady,
  workerClient,
  mapController,
  totals,
  areaDetails,
  comparedAreas,
  updateSearchContext,
  forgetHomeRequest,
  refreshHome,
  refreshControlPanel,
}: MapTimesNeeds) {
  let revision = 0;
  let isochroneRevision = 0;
  let isochroneInFlight = false;
  let hasValidIsochrone = false;

  async function recomputeIsochrone(options?: RecomputeOptions): Promise<void> {
    // Allow the initial map to pipeline behind INIT before routingReady flips;
    // port FIFO ordering ensures the worker settles INIT before computing.
    const initial = options?.initial === true;
    if (!isRoutingReady() && !initial) {
      refreshControlPanel();
      return;
    }
    const silent = options?.silent === true;
    const current = ++revision;
    forgetHomeRequest();
    isochroneInFlight = true;
    comparedAreas.pauseExplaining();
    areaDetails.prepareForNewTimes(options);
    if (silent) {
      refreshControlPanel();
    } else {
      hasValidIsochrone = false;
      comparedAreas.forgetDetails();
      setState({
        loading: true,
        routingError: undefined,
        cells: [],
        computeMs: 0,
        resolvedPinA: null,
        resolvedPinB: null,
        explanation: null,
        comparedExplanations: {},
      });
      // Skip a redundant initial draw; start() already drew the loading panel
      // and refreshes it again once INIT_READY settles capabilities.
      if (!initial) totals.refreshVisualLayers();
    }
    mapController.setPins(state.pinA, state.coupleMode ? state.pinB : null);

    try {
      workerClient.setWalkSpeed(state.walkSpeed);
      const result = await workerClient.computeIsochrone({
        ...getRouteRequest(),
        maxCutoffMins: state.maxCutoffMins,
      });
      // Finish the prices before a quiet refresh replaces the map, so limits
      // and colours do not flicker. A new map is drawn first instead.
      const areaTravel =
        silent && current === revision
          ? await totals.loadAreaTravel()
          : undefined;

      if (current !== revision || !isRoutingReady()) return;
      isochroneInFlight = false;
      isochroneRevision = current;
      hasValidIsochrone = true;
      if (hasWay(state.accessMode, "drive")) setState({ drivesReady: true });
      comparedAreas.forgetDetails();
      const explanationStale =
        state.explanation !== null && !areaDetails.hasCurrentDetails();
      setState({
        cells: result.cells,
        areaTravel,
        computeMs: result.computeMs,
        engineSource: result.engineSource,
        resolvedPinA: result.pinA,
        resolvedPinB: result.pinB,
        snapshotNotice: result.snapshotNotice ?? state.snapshotNotice,
        snapshotModes: result.snapshotModes ?? state.snapshotModes,
        comparedExplanations: {},
        ...(state.busesReady ? { busTimes: undefined } : {}),
        ...(explanationStale ? { explanation: null } : {}),
        loading: false,
        routingError: undefined,
      });
      if (explanationStale) {
        areaDetails.hideOldDetails();
      }
      updateSearchContext({
        localPlaces: buildLocalPlaces(result.cells),
      });

      if (!areBusesComing(state)) {
        comparedAreas.pruneUnmatchedComparedHexes();
      }

      totals.refreshVisualLayers();

      if (!areaDetails.reopenSelected()) {
        void comparedAreas.refreshComparedExplanations();
      }
      // Ask last, so an open area's details do not wait for these.
      void totals.refreshTotals();
      void refreshHome();
    } catch (error) {
      if (
        current !== revision ||
        !isRoutingReady() ||
        error instanceof SupersededRequestError
      )
        return;
      if (hasWay(state.accessMode, "drive") && !state.drivesReady) {
        // Carry on with any other ways, so that people still get a map.
        const { hasCycles } = state;
        setState({
          ...chooseAccess(state, { hasCycles, hasDrives: false }),
          drivesFailed: true,
        });
        return recomputeIsochrone({ preservePendingFocus: true });
      }
      isochroneInFlight = false;
      hasValidIsochrone = false;
      areaDetails.forgetPendingFocus();
      const preserveSelectedHex = !state.busesReady && areBusesComing(state);
      // The areas from before the buses stay, so say what they lack. Any other
      // failed search leaves no times that could change, or has buses already.
      const lacksBuses =
        silent && state.cells.length > 0 && state.busTimes !== undefined;
      setState({
        loading: false,
        ...(preserveSelectedHex ? {} : { selectedHexId: null }),
        explanation: null,
        ...(state.busesReady
          ? { busTimes: lacksBuses ? "failed" : undefined }
          : {}),
        homeDetails: state.homeDetails ?? "failed",
        // Their old request is out of date, so stop them waiting for it.
        comparedExplanations: Object.fromEntries(
          Object.entries(state.comparedExplanations).map(([id, exp]) => [
            id,
            exp.quickTripsStatus
              ? { ...exp, quickTripsStatus: "failed" as const }
              : exp,
          ]),
        ),
        routingError:
          error instanceof Error ? error.message : "Routing failed.",
      });
      areaDetails.hideSelected();
      // Areas from before a failed change of view still need its colours.
      totals.refreshVisualLayers();
    } finally {
      if (current === revision) {
        isochroneInFlight = false;
      }
    }
  }

  return {
    recomputeIsochrone,
    /** Goes up each time the settings that decide the times change. */
    get revision(): number {
      return revision;
    },
    /** The revision that the areas on the map were worked out for. */
    get shownRevision(): number {
      return isochroneRevision;
    },
    isCurrent: (): boolean => isochroneRevision === revision,
    isRecomputing: (): boolean => isochroneInFlight,
    hasValidIsochrone: (): boolean => hasValidIsochrone,
  };
}
