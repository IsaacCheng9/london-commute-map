/** Change settings that several panels offer, or all of them at once. */
import { isAspect } from "../map/areaAspects";
import type { MapOverlayMode } from "../map/hexLayer";
import type { CommuteMapController } from "../map/mapController";
import { createInitialAppState, type AppState } from "../state/appState";
import { addQuickTripPlaces } from "../state/quickTripPlaces";
import { parseUrlState, serializeUrlState } from "../state/urlState";
import { withOfficeWalk } from "../ui/officeWalk";
import type { SavedSearch } from "../ui/savedSearches";
import type { TravelOptions } from "../ui/travelMenus";
import {
  chooseAccess,
  type ReliabilityMode,
  type SchoolKey,
} from "../worker/types";
import { withoutMissingFigures } from "./missingFigures";
import {
  state,
  stopRemembering,
  withoutAdopting,
  type SetState,
} from "./store";
import { isMobileViewport } from "./viewport";

export interface SettingsNeeds {
  /** A saved search or a reset can change every setting. */
  readonly setState: SetState<keyof AppState>;
  readonly mapController: Pick<
    CommuteMapController,
    | "setInteractionMode"
    | "setOverlayMode"
    | "setRouteOverlay"
    | "setSelectedHex"
    | "setTransitLinesVisible"
  >;
  readonly clearSearch: () => void;
  readonly collapseTopAreas: () => void;
  readonly resetTopAreas: () => void;
  readonly isRoutingReady: () => boolean;
  readonly areExtrasLoading: () => boolean;
  readonly hasValidIsochrone: () => boolean;
  readonly hasAllowedAreas: () => boolean;
  readonly pauseExplaining: () => void;
  readonly forgetDetails: () => void;
  readonly hideDetails: () => void;
  /** Redraw one thing in the area details, keeping the rest in place. */
  readonly updateDetails: (only: "mode" | "school" | "travel") => void;
  readonly toggleMobileFiltersSheet: () => void;
  readonly clearOldTotalsSoon: () => void;
  readonly showHome: () => void;
  readonly refreshHome: () => Promise<void>;
  readonly refreshControlPanel: () => void;
  readonly refreshOpenInspector: () => void;
  readonly refreshVisualLayers: () => void;
  readonly refreshTotals: () => Promise<void>;
  readonly recomputeIsochrone: (options?: {
    readonly silent: boolean;
  }) => Promise<void>;
}

export type Settings = ReturnType<typeof createSettings>;

export function createSettings({
  setState,
  mapController,
  clearSearch,
  collapseTopAreas,
  resetTopAreas,
  isRoutingReady,
  areExtrasLoading,
  hasValidIsochrone,
  hasAllowedAreas,
  pauseExplaining,
  forgetDetails,
  hideDetails,
  updateDetails,
  toggleMobileFiltersSheet,
  clearOldTotalsSoon,
  showHome,
  refreshHome,
  refreshControlPanel,
  refreshOpenInspector,
  refreshVisualLayers,
  refreshTotals,
  recomputeIsochrone,
}: SettingsNeeds) {
  function applySavedSearch(search: Pick<SavedSearch, "query">): void {
    const parsed = parseUrlState(search.query, createInitialAppState());
    const target = serializeUrlState(parsed);
    const shown = {
      ...chooseAccess(parsed, state),
      ...withoutMissingFigures(parsed, state),
    };
    if (serializeUrlState({ ...parsed, ...shown }) !== target) stopRemembering();
    const comparisonOpen =
      parsed.comparedHexIds.length >= 2 && !isMobileViewport();

    // Close the sheet through its toggle so mobile focus lands on the chip.
    if (state.mobileSheetExpanded) {
      toggleMobileFiltersSheet();
    }
    // Collapse Top areas because both panels share the same desktop space.
    if (comparisonOpen) {
      collapseTopAreas();
    }
    pauseExplaining();
    forgetDetails();
    setState({
      mode: parsed.mode,
      trip: parsed.trip,
      morningArriveMins: parsed.morningArriveMins,
      eveningDepartMins: parsed.eveningDepartMins,
      maxCutoffMins: parsed.maxCutoffMins,
      drivesFailed: false,
      walkSpeed: parsed.walkSpeed,
      maxChanges: parsed.maxChanges,
      includeBuses: parsed.includeBuses,
      includeHighSpeed: parsed.includeHighSpeed,
      maxRentGbp: parsed.maxRentGbp,
      rentBedrooms: parsed.rentBedrooms,
      areaLimits: parsed.areaLimits,
      isTotalBudget: parsed.isTotalBudget,
      schoolKey: parsed.schoolKey,
      officeDays: parsed.officeDays,
      railcard: parsed.railcard,
      parkingGbp: parsed.parkingGbp,
      whatMatters: parsed.whatMatters,
      ...shown,
      showTransitLines: parsed.showTransitLines,
      coupleMode: parsed.coupleMode,
      pinA: parsed.pinA,
      pinB: parsed.pinB,
      interactionMode: "inspect",
      selectedHexId: parsed.selectedHexId,
      comparedHexIds: parsed.comparedHexIds,
      quickTripPlaces: addQuickTripPlaces(
        state.quickTripPlaces,
        parsed.quickTripPlaces,
      ),
      comparedExplanations: {},
      comparisonOpen,
      explanation: null,
    });
    clearSearch();
    mapController.setInteractionMode("inspect");
    mapController.setOverlayMode(shown.overlayMode);
    mapController.setTransitLinesVisible(parsed.showTransitLines);
    mapController.setSelectedHex(parsed.selectedHexId);
    mapController.setRouteOverlay(null);
    hideDetails();
    if (!isRoutingReady()) {
      refreshVisualLayers();
      return;
    }
    void recomputeIsochrone();
  }

  function resetSettings(): void {
    const defaults = createInitialAppState();
    pauseExplaining();
    forgetDetails();
    setState({
      mode: defaults.mode,
      trip: defaults.trip,
      morningArriveMins: defaults.morningArriveMins,
      eveningDepartMins: defaults.eveningDepartMins,
      maxCutoffMins: defaults.maxCutoffMins,
      accessMode: defaults.accessMode,
      maxAccessMins: defaults.maxAccessMins,
      drivesFailed: false,
      walkSpeed: defaults.walkSpeed,
      maxChanges: defaults.maxChanges,
      includeBuses: defaults.includeBuses,
      includeHighSpeed: defaults.includeHighSpeed,
      maxRentGbp: defaults.maxRentGbp,
      rentBedrooms: defaults.rentBedrooms,
      maxCrimePer1k: defaults.maxCrimePer1k,
      areaLimits: defaults.areaLimits,
      isTotalBudget: defaults.isTotalBudget,
      schoolKey: defaults.schoolKey,
      officeDays: defaults.officeDays,
      railcard: defaults.railcard,
      parkingGbp: defaults.parkingGbp,
      shortlistSort: defaults.shortlistSort,
      shortlistWeights: defaults.shortlistWeights,
      whatMatters: defaults.whatMatters,
      overlayMode: defaults.overlayMode,
      showTransitLines: defaults.showTransitLines,
      coupleMode: defaults.coupleMode,
      pinA: defaults.pinA,
      pinB: defaults.pinB,
      interactionMode: defaults.interactionMode,
      selectedHexId: defaults.selectedHexId,
      comparedHexIds: defaults.comparedHexIds,
      comparedExplanations: defaults.comparedExplanations,
      comparisonOpen: defaults.comparisonOpen,
      explanation: null,
    });
    clearSearch();
    resetTopAreas();
    mapController.setInteractionMode(defaults.interactionMode);
    mapController.setOverlayMode(defaults.overlayMode);
    mapController.setTransitLinesVisible(defaults.showTransitLines);
    mapController.setSelectedHex(null);
    mapController.setRouteOverlay(null);
    hideDetails();
    if (!isRoutingReady()) {
      refreshVisualLayers();
      return;
    }
    void recomputeIsochrone();
  }

  // Every choice is already loaded, so redraw the figures without routing.
  const onSchoolChange = (schoolKey: SchoolKey) => {
    setState({ schoolKey });
    updateDetails("school");
    // School limits use the minimum rating, so the map may change too.
    if (hasAllowedAreas() || state.overlayMode === "schools") {
      refreshVisualLayers();
    } else refreshControlPanel();
  };
  const onTravelChange = (options: Partial<TravelOptions>) => {
    setState(options);
    updateDetails("travel");
    refreshControlPanel();
    clearOldTotalsSoon();
    void refreshTotals();
  };

  /** Switch between Scheduled, P50 and P90, keeping open details in place. */
  function changeMode(mode: ReliabilityMode): void {
    if (mode === state.mode) return;
    setState({ mode });
    updateDetails("mode");
    // Areas already hold all three times, but the best route can differ.
    void recomputeIsochrone({ silent: hasValidIsochrone() });
  }

  function changeOverlay(overlayMode: MapOverlayMode): void {
    setState({ overlayMode });
    mapController.setOverlayMode(overlayMode);
    // The map may need to clear, or come back, until the figures arrive. It
    // only holds one aspect at a time, so send each when it is chosen.
    if (areExtrasLoading() || isAspect(overlayMode)) refreshVisualLayers();
    else refreshControlPanel();
    void refreshTotals();
  }

  /** Loosen one limit, with the same effects as its own control. */
  function loosen(settings: Partial<AppState>): void {
    setState(settings);
    if ("maxChanges" in settings) void recomputeIsochrone();
    else refreshVisualLayers();
  }

  /**
   * Reset only the filter fields represented by active chips while preserving
   * Workplace A, area selection, comparison, overlay, ranking, and lastSearch.
   */
  function resetFilters(): void {
    const defaults = createInitialAppState();
    const hadWalkA = (state.pinA.officeWalkMins ?? 0) > 0;
    const hadCouple = state.coupleMode;
    const dropBActive = state.interactionMode === "drop_b";
    const modeChanged = state.mode !== defaults.mode;
    const tripChanged = state.trip !== defaults.trip;
    const morningChanged =
      state.morningArriveMins !== defaults.morningArriveMins;
    const eveningChanged =
      state.eveningDepartMins !== defaults.eveningDepartMins;
    const accessChanged = state.accessMode !== defaults.accessMode;
    const maxAccessChanged = state.maxAccessMins !== defaults.maxAccessMins;
    const walkSpeedChanged = state.walkSpeed !== defaults.walkSpeed;
    const maxChangesChanged = state.maxChanges !== defaults.maxChanges;
    const busesChanged =
      state.hasBuses && state.includeBuses !== defaults.includeBuses;
    const highSpeedChanged =
      state.hasHighSpeed &&
      state.includeHighSpeed !== defaults.includeHighSpeed;
    const transitLinesChanged =
      state.showTransitLines !== defaults.showTransitLines;
    const parkingChanged = state.parkingGbp !== defaults.parkingGbp;
    const rentBedroomsChanged = state.rentBedrooms !== defaults.rentBedrooms;
    const needsHomeRefresh = busesChanged && !state.busesReady;
    const resetHomeOffMap =
      needsHomeRefresh && state.homeDetails === "off-map";

    const needsRoute =
      hadCouple ||
      hadWalkA ||
      tripChanged ||
      morningChanged ||
      eveningChanged ||
      accessChanged ||
      maxAccessChanged ||
      walkSpeedChanged ||
      maxChangesChanged ||
      (busesChanged && state.busesReady) ||
      highSpeedChanged;
    const needsRecompute = needsRoute || modeChanged;

    const patch: Partial<AppState> = {
      mode: defaults.mode,
      trip: defaults.trip,
      morningArriveMins: defaults.morningArriveMins,
      eveningDepartMins: defaults.eveningDepartMins,
      maxCutoffMins: defaults.maxCutoffMins,
      accessMode: defaults.accessMode,
      maxAccessMins: defaults.maxAccessMins,
      drivesFailed: false,
      walkSpeed: defaults.walkSpeed,
      maxChanges: defaults.maxChanges,
      includeBuses: defaults.includeBuses,
      includeHighSpeed: defaults.includeHighSpeed,
      showTransitLines: defaults.showTransitLines,
      maxRentGbp: defaults.maxRentGbp,
      rentBedrooms: defaults.rentBedrooms,
      areaLimits: defaults.areaLimits,
      isTotalBudget: defaults.isTotalBudget,
      whatMatters: defaults.whatMatters,
      ...(hadWalkA ? { pinA: withOfficeWalk(state.pinA, "0") } : {}),
      ...(hadCouple
        ? { coupleMode: defaults.coupleMode, pinB: defaults.pinB }
        : {}),
      ...(hadCouple || dropBActive
        ? { interactionMode: defaults.interactionMode }
        : {}),
      ...(parkingChanged ? { parkingGbp: defaults.parkingGbp } : {}),
      ...(resetHomeOffMap ? { homeDetails: undefined } : {}),
    };

    withoutAdopting(() => setState(patch));
    if (hadCouple || dropBActive) {
      mapController.setInteractionMode(defaults.interactionMode);
    }
    if (transitLinesChanged) {
      mapController.setTransitLinesVisible(defaults.showTransitLines);
    }
    if (modeChanged) updateDetails("mode");
    if (parkingChanged) updateDetails("travel");
    if (resetHomeOffMap) showHome();

    if (needsRecompute && isRoutingReady()) {
      void recomputeIsochrone(
        !needsRoute && modeChanged
          ? { silent: hasValidIsochrone() }
          : undefined,
      );
      return;
    }

    if (parkingChanged) clearOldTotalsSoon();
    refreshVisualLayers();
    if (rentBedroomsChanged) refreshOpenInspector();
    if (needsHomeRefresh) void refreshHome();
    void refreshTotals();
  }

  return {
    applySavedSearch,
    resetSettings,
    resetFilters,
    onSchoolChange,
    onTravelChange,
    changeMode,
    changeOverlay,
    loosen,
  };
}
