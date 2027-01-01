/** Change settings that several panels offer, or all of them at once. */
import { isAspect } from "../map/areaAspects";
import type { MapOverlayMode } from "../map/hexLayer";
import type { CommuteMapController } from "../map/mapController";
import { createInitialAppState, type AppState } from "../state/appState";
import { parseUrlState, serializeUrlState } from "../state/urlState";
import type { SavedSearch } from "../ui/savedSearches";
import type { TravelOptions } from "../ui/travelMenus";
import {
  chooseAccess,
  type PinInput,
  type ReliabilityMode,
  type SchoolKey,
} from "../worker/types";
import { withoutMissingFigures } from "./missingFigures";
import { state, stopRemembering, type SetState } from "./store";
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
  readonly setQuickTripPlaces: (places: readonly PinInput[]) => void;
  readonly toggleMobileFiltersSheet: () => void;
  readonly clearOldTotalsSoon: () => void;
  readonly refreshControlPanel: () => void;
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
  setQuickTripPlaces,
  toggleMobileFiltersSheet,
  clearOldTotalsSoon,
  refreshControlPanel,
  refreshVisualLayers,
  refreshTotals,
  recomputeIsochrone,
}: SettingsNeeds) {
  function applySavedSearch(search: Pick<SavedSearch, "query">): void {
    const parsed = parseUrlState(search.query, createInitialAppState());
    const target = serializeUrlState(parsed);
    if (
      state.interactionMode === "inspect" &&
      serializeUrlState(state) !== target &&
      serializeUrlState({ ...state, quickTripPlaces: parsed.quickTripPlaces }) === target
    ) {
      clearSearch();
      setQuickTripPlaces(parsed.quickTripPlaces);
      return;
    }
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
      quickTripPlaces: parsed.quickTripPlaces,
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
    const onlyQuickTrips =
      state.quickTripPlaces.length > 0 &&
      !serializeUrlState({ ...state, quickTripPlaces: [] });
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
      quickTripPlaces: defaults.quickTripPlaces,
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
    if (onlyQuickTrips) {
      refreshControlPanel();
      return;
    }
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

  return {
    applySavedSearch,
    resetSettings,
    onSchoolChange,
    onTravelChange,
    changeMode,
    changeOverlay,
    loosen,
  };
}
