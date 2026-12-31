import { cellToLatLng, latLngToCell } from "h3-js";
import "maplibre-gl/dist/maplibre-gl.css";
import "./styles.css";

import {
  NO_TOTALS_TITLE,
  describeAreaLimits,
  findAllowedAreas,
  lacksTotals,
  type AreaLimits,
} from "./map/areaLimits";
import {
  MAX_RENT_UNCAPPED_GBP,
  buildHexProperties,
  computeReachabilitySummary,
  type MapOverlayMode,
} from "./map/hexLayer";
import {
  CommuteMapController,
  type MapInteractionMode,
} from "./map/mapController";
import {
  MAX_COMPARED_HEXES,
  MAX_QUICK_TRIP_PLACES,
  cleanQuickTripName,
  createInitialAppState,
  type AppState,
} from "./state/appState";
import {
  CURRENT_HOME_STORAGE_KEY,
  getHomeHex,
  readCurrentHome,
  saveCurrentHome,
  type CurrentHome,
  type HomeDetails,
} from "./state/currentHome";
import {
  FLATS_STORAGE_KEY,
  FlatStore,
  createFlat,
  type Flat,
} from "./state/flats";
import {
  hasUrlState,
  parseUrlState,
  serializeUrlState,
  writeUrlState,
} from "./state/urlState";
import { ComparisonPanel, formatCompareLabel } from "./ui/comparisonPanel";
import { FlatDialog } from "./ui/flatDialog";
import { FlatsHere } from "./ui/flatsSection";
import { ControlPanel, hasNonDefaultFilters } from "./ui/controlPanel";
import { CostChart } from "./ui/costChart";
import { CoverageBadge } from "./ui/coverageBadge";
import { copyTextToClipboard } from "./ui/exportData";
import { HexInspectorCard } from "./ui/inspectorCard";
import { getAreaTotals } from "./ui/monthlyCost";
import { formatWorkplaceWithWalk, withOfficeWalk } from "./ui/officeWalk";
import { createSchoolOptions } from "./ui/schoolOptions";
import {
  createUnsyncedSearches,
  deleteSavedSearch,
  formatDefaultSavedSearchName,
  readSavedSearches,
  saveSavedSearch,
  type SavedSearch,
} from "./ui/savedSearches";
import { TflStatusPoller, type TflStatusSnapshot } from "./ui/tflStatus";
import { TflStatusControl } from "./ui/tflStatusControl";
import { setRideSource } from "./ui/trainFrequency";
import { createTravelMenus, type TravelOptions } from "./ui/travelMenus";
import {
  DEFAULT_SHORTLIST_WEIGHTS,
  ShortlistPanel,
  areShortlistWeightsEqual,
  getShortlistWeightPresetId,
  sanitizeShortlistWeights,
  type ShortlistArea,
  type ShortlistSortBy,
  type ShortlistWeights,
} from "./ui/shortlistPanel";
import {
  LocationSearch,
  buildLocalPlaces,
  isWithinLondonBounds,
  type AddedPlace,
  type SearchPlace,
} from "./ui/search";
import { OpeningScreen } from "./ui/openingScreen";
import { WelcomeGuide, hasSeenWelcome } from "./ui/welcomeGuide";
import {
  DEFAULT_MAX_ACCESS_MINS,
  chooseAccess,
  describeAccessLimit,
  describeAllowedRoute,
  formatReliabilityLabel,
  hubToPinInput,
  type AccessChoice,
  type AccessMode,
  type AreaRoutesRequest,
  type AreaTravel,
  type CommuteByTime,
  type HexExplanation,
  type LastTrain,
  type LastTrainSearch,
  type MaxChanges,
  type NearestPlaces,
  type OfficeHub,
  type PinInput,
  type QuickCheckTrips,
  type QuickTripPlaceTime,
  type ReliabilityMode,
  type RentBedroomBand,
  type SchoolKey,
  type SnapshotExtras,
  type WeekdayTrip,
} from "./worker/types";
import {
  RouterWorkerClient,
  SupersededRequestError,
} from "./worker/workerClient";

const URL_SYNCED_KEYS: readonly (keyof AppState)[] = [
  "mode",
  "trip",
  "morningArriveMins",
  "eveningDepartMins",
  "maxCutoffMins",
  "accessMode",
  "maxAccessMins",
  "walkSpeed",
  "maxChanges",
  "includeBuses",
  "includeHighSpeed",
  "maxRentGbp",
  "rentBedrooms",
  "maxCrimePer1k",
  "areaLimits",
  "schoolKey",
  "officeDays",
  "railcard",
  "parkingGbp",
  "shortlistSort",
  "shortlistWeights",
  "overlayMode",
  "showTransitLines",
  "coupleMode",
  "pinA",
  "pinB",
  "selectedHexId",
  "comparedHexIds",
  "quickTripPlaces",
];

const MOBILE_HORIZON_CYCLE: readonly ReliabilityMode[] = [
  "p90",
  "p50",
  "scheduled",
];

function nextHorizonMode(current: ReliabilityMode): ReliabilityMode {
  const index = MOBILE_HORIZON_CYCLE.indexOf(current);
  return MOBILE_HORIZON_CYCLE[(index + 1) % MOBILE_HORIZON_CYCLE.length]!;
}

/** Swap choices that need total costs for the usual ones. */
function withoutTotals({
  overlayMode,
  shortlistSort,
}: AppState): Pick<AppState, "overlayMode" | "shortlistSort"> {
  return {
    overlayMode: overlayMode === "total" ? "commute" : overlayMode,
    shortlistSort: shortlistSort === "total" ? "rent" : shortlistSort,
  };
}

function isMobileViewport(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  if (typeof window.matchMedia === "function") {
    return window.matchMedia("(max-width: 768px)").matches;
  }
  return window.innerWidth <= 768;
}

/**
 * Match windows that show one panel at a time. The filters and area details
 * take 818px with their margins, which is over half of any window narrower
 * than 1636px. Matches styles.css.
 */
const COMPACT_QUERY = "(min-width: 769px) and (max-width: 1639px)";
/** Longer than most details take, so that few areas are drawn twice. */
const EARLY_DETAILS_MS = 50;
/** Long enough for most new prices to arrive, as they take about 0.1 s. */
const OLD_TOTALS_MS = 250;

function isCompactViewport(): boolean {
  return window.matchMedia?.(COMPACT_QUERY).matches ?? false;
}

function isOnePanelViewport(): boolean {
  return isMobileViewport() || isCompactViewport();
}

function getLayout(): "phone" | "compact" | "wide" {
  if (isMobileViewport()) return "phone";
  return isCompactViewport() ? "compact" : "wide";
}

/** Return whether a control is on screen, assuming so in older browsers. */
function isShown(el: Element): boolean {
  return (
    el.isConnected &&
    (el.checkVisibility?.({ visibilityProperty: true }) ?? true)
  );
}

function requireMountNode(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error("Required application mount nodes are missing.");
  }
  return el;
}

function bootstrap(): void {
  const mapEl = requireMountNode("map");
  const panelEl = requireMountNode("control-panel");
  const inspectorEl = requireMountNode("inspector-card");
  const shortlistEl = requireMountNode("shortlist-panel");
  const comparisonEl = requireMountNode("comparison-panel");

  const initialParsed = parseUrlState(
    window.location.search,
    createInitialAppState(),
  );
  let state: AppState = {
    ...initialParsed,
    home: readCurrentHome(),
    comparisonOpen:
      initialParsed.comparedHexIds.length >= 2 && !isMobileViewport(),
  };
  let allowedAreas: ReadonlySet<string> | null = null;
  // Areas with a known monthly total, or null until something needs them.
  let areaTotals: ReadonlyMap<string, number> | null = null;
  let totalsDrawn = false;
  let oldTotalsTimer: number | undefined;
  let travelSeq = 0;
  interface SelectHexOptions {
    readonly focusInspectorOnNarrow?: boolean;
    readonly focusInspectorClose?: boolean;
  }

  let routingReady = false;
  let revision = 0;
  let isochroneRevision = 0;
  let isochroneInFlight = false;
  let hasValidIsochrone = false;
  /** Go back to this if the drive times don't load. */
  let lastAccess: AccessChoice = {
    accessMode: "walk",
    maxAccessMins: DEFAULT_MAX_ACCESS_MINS,
  };
  let comparisonExplainSeq = 0;
  let selectedExplainSeq = 0;
  let activeSelectedExplainSeq: number | null = null;
  let selectedExplanationRevision: number | null = null;
  let earlyDetails: {
    readonly seq: number;
    readonly details: HexExplanation;
  } | null = null;
  let pendingSelectionFocus: {
    readonly hexId: string;
    readonly options: SelectHexOptions;
  } | null = null;
  const comparedExplanationRevisions = new Map<string, number>();
  const nearestPlaces = new Map<string, NearestPlaces>();
  // Whether the cycling, crime and neighbourhood files are still on their way.
  let extrasLoading = false;
  let hasPlaces = false;
  let placesRequest = "";
  const lastTrains = new Map<string, LastTrain | undefined>();
  let hasLateTrains = false;
  let lastTrainsRequest = "";
  /** The open area's Scheduled times, which are missing while they load. */
  let byTime: { key: string; times?: CommuteByTime | null } | undefined;
  let homeRequest = "";
  let frontPanel: string | null = null;
  let destination: readonly [number, number] | null = null;
  let lastFocused: HTMLElement | null = null;
  let liveTflStatus: TflStatusSnapshot | null = null;
  const unsyncedSearches = createUnsyncedSearches();
  const workerClient = new RouterWorkerClient();
  const flatStore = new FlatStore();
  let searchedPlace: SearchPlace | null = null;
  let movingFlat: Flat | undefined;
  let openingScreen: OpeningScreen | undefined;
  setRideSource((...ride) => workerClient.timeRide(...ride));

  function dismissInspectorForMobileSheet(): void {
    if (!isMobileViewport() || state.selectedHexId === null) {
      return;
    }
    pendingSelectionFocus = null;
    setState({ selectedHexId: null, explanation: null });
    mapController.setSelectedHex(null);
    mapController.setRouteOverlay(null);
    inspectorCard.hide();
  }

  function closeInspector(): void {
    const focusInInspector =
      document.activeElement instanceof Node &&
      inspectorEl.contains(document.activeElement);
    pendingSelectionFocus = null;
    setState({ selectedHexId: null, explanation: null });
    mapController.setSelectedHex(null);
    mapController.setRouteOverlay(null);
    inspectorCard.hide();
    refreshControlPanel();
    if (focusInInspector && isMobileViewport() && !mobileTopChrome.hidden) {
      if (!mobileShortlistChip.hidden) {
        mobileShortlistChip.focus();
      } else {
        mobileFiltersChip.focus();
      }
    } else if (focusInInspector && isCompactViewport()) {
      focusShownPanel();
    }
  }

  /** Centre the map on a place, then keep it clear of the panel it opens. */
  function flyTo(lng: number, lat: number, zoom?: number): void {
    mapController.flyTo(lng, lat, zoom);
    destination = [lat, lng];
  }

  function toggleMobileFiltersSheet(): void {
    const nextExpanded = !state.mobileSheetExpanded;
    const activeEl = document.activeElement;
    const focusInFiltersContent =
      !nextExpanded &&
      activeEl instanceof Element &&
      panelEl.contains(activeEl) &&
      activeEl.closest(".control-panel__mobile-toggle") === null;
    if (nextExpanded) {
      shortlistPanel.collapse();
      coverageBadge.closePopover();
      tflStatusControl.closePopover();
      dismissInspectorForMobileSheet();
    }
    setState({
      mobileSheetExpanded: nextExpanded,
      ...(nextExpanded && state.comparisonOpen
        ? { comparisonOpen: false }
        : {}),
    });
    refreshControlPanel();
    if (
      focusInFiltersContent &&
      isMobileViewport() &&
      !mobileTopChrome.hidden
    ) {
      mobileFiltersChip.focus();
    }
  }

  function setComparisonOpen(open: boolean): void {
    if (open) {
      controlPanel.closeSavedPopover(false);
      shortlistPanel.collapse();
      coverageBadge.closePopover();
      tflStatusControl.closePopover();
      dismissInspectorForMobileSheet();
      setState({
        comparisonOpen: true,
        ...(state.mobileSheetExpanded ? { mobileSheetExpanded: false } : {}),
      });
    } else {
      setState({ comparisonOpen: false });
    }
    refreshControlPanel();
    if (open) void refreshComparedExplanations();
  }

  function applySavedSearch(search: Pick<SavedSearch, "query">): void {
    const parsed = parseUrlState(search.query, createInitialAppState());
    const target = serializeUrlState(parsed);
    if (
      state.interactionMode === "inspect" &&
      serializeUrlState(state) !== target &&
      serializeUrlState({ ...state, quickTripPlaces: parsed.quickTripPlaces }) === target
    ) {
      locationSearch.clear();
      setQuickTripPlaces(parsed.quickTripPlaces);
      return;
    }
    const { overlayMode, shortlistSort } = lacksTotals(state.areaFigures)
      ? withoutTotals(parsed)
      : parsed;
    const coercedOverlayMode: MapOverlayMode =
      !state.hasCrime && overlayMode === "crime" ? "commute" : overlayMode;
    const coercedMaxCrimePer1k: number | null = !state.hasCrime
      ? null
      : parsed.maxCrimePer1k;
    const coercedShortlistWeights: ShortlistWeights =
      !state.hasCrime &&
      getShortlistWeightPresetId(parsed.shortlistWeights) === "safety"
        ? DEFAULT_SHORTLIST_WEIGHTS
        : parsed.shortlistWeights;
    const comparisonOpen =
      parsed.comparedHexIds.length >= 2 && !isMobileViewport();

    // Close the sheet through its toggle so mobile focus lands on the chip.
    if (state.mobileSheetExpanded) {
      toggleMobileFiltersSheet();
    }
    // Collapse Top areas because both panels share the same desktop space.
    if (comparisonOpen) {
      shortlistPanel.collapse();
    }
    comparisonExplainSeq += 1;
    comparedExplanationRevisions.clear();
    setState({
      mode: parsed.mode,
      trip: parsed.trip,
      morningArriveMins: parsed.morningArriveMins,
      eveningDepartMins: parsed.eveningDepartMins,
      maxCutoffMins: parsed.maxCutoffMins,
      ...chooseAccess(parsed, state),
      drivesFailed: false,
      walkSpeed: parsed.walkSpeed,
      maxChanges: parsed.maxChanges,
      includeBuses: parsed.includeBuses,
      includeHighSpeed: parsed.includeHighSpeed,
      maxRentGbp: parsed.maxRentGbp,
      rentBedrooms: parsed.rentBedrooms,
      maxCrimePer1k: coercedMaxCrimePer1k,
      areaLimits: parsed.areaLimits,
      schoolKey: parsed.schoolKey,
      officeDays: parsed.officeDays,
      railcard: parsed.railcard,
      parkingGbp: parsed.parkingGbp,
      shortlistSort,
      shortlistWeights: coercedShortlistWeights,
      overlayMode: coercedOverlayMode,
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
    locationSearch.clear();
    mapController.setInteractionMode("inspect");
    mapController.setOverlayMode(coercedOverlayMode);
    mapController.setTransitLinesVisible(parsed.showTransitLines);
    mapController.setSelectedHex(parsed.selectedHexId);
    mapController.setRouteOverlay(null);
    inspectorCard.hide();
    if (!routingReady) {
      refreshVisualLayers();
      return;
    }
    void recomputeIsochrone();
  }

  const mapController = new CommuteMapController(
    mapEl,
    import.meta.env.VITE_PMTILES_URL,
    {
      onHexClick: (h3Index) => {
        controlPanel.closeSavedPopover(false);
        shortlistPanel.collapse();
        coverageBadge.closePopover();
        tflStatusControl.closePopover();
        if (
          isOnePanelViewport() &&
          (state.comparisonOpen || state.mobileSheetExpanded)
        ) {
          setState({
            ...(state.comparisonOpen ? { comparisonOpen: false } : {}),
            ...(state.mobileSheetExpanded
              ? { mobileSheetExpanded: false }
              : {}),
          });
        }
        destination = null;
        void selectHex(h3Index);
      },
      onResize: () => keepPlacesInView(true),
      onPinDropped: (slot, lng, lat) => {
        const label = `Pinned location (${lat.toFixed(3)}, ${lng.toFixed(3)})`;
        if (slot === "A") {
          setState({
            pinA: { lng, lat, label },
            interactionMode: "inspect",
          });
        } else {
          setState({
            pinB: { lng, lat, label },
            coupleMode: true,
            interactionMode: "inspect",
          });
        }
        mapController.setInteractionMode("inspect");
        void recomputeIsochrone();
      },
    },
  );

  const controlPanel = new ControlPanel(panelEl, {
    onModeChange: changeMode,
    onTripChange: (trip: WeekdayTrip) => {
      if (trip === state.trip) {
        return;
      }
      setState({ trip });
      void recomputeIsochrone();
    },
    onMorningArriveChange: (morningArriveMins: number) => {
      if (morningArriveMins === state.morningArriveMins) {
        return;
      }
      setState({ morningArriveMins });
      void recomputeIsochrone();
    },
    onEveningDepartChange: (eveningDepartMins: number) => {
      if (eveningDepartMins === state.eveningDepartMins) {
        return;
      }
      setState({ eveningDepartMins });
      void recomputeIsochrone();
    },
    onCutoffChange: (maxCutoffMins: number) => {
      setState({ maxCutoffMins });
      refreshVisualLayers();
    },
    onAccessModeChange: (accessMode: AccessMode) => {
      const access = chooseAccess(state, state, accessMode);
      if (access.accessMode === state.accessMode) {
        return;
      }
      setState({ ...access, drivesFailed: false });
      void recomputeIsochrone();
    },
    onParkingChange: (parkingGbp) => onTravelChange({ parkingGbp }),
    onMaxAccessMinsChange: (maxAccessMins: number) => {
      if (maxAccessMins === state.maxAccessMins) {
        return;
      }
      setState({ maxAccessMins });
      void recomputeIsochrone();
    },
    onWalkSpeedChange: (walkSpeed) => {
      setState({ walkSpeed });
      void recomputeIsochrone();
    },
    onMaxChangesChange: (maxChanges: MaxChanges) => {
      setState({ maxChanges });
      void recomputeIsochrone();
    },
    onToggleIncludeBuses: (includeBuses: boolean) => {
      if (includeBuses === state.includeBuses) {
        return;
      }
      setState({ includeBuses });
      if (state.busesReady) {
        void recomputeIsochrone();
      } else {
        if (!includeBuses) {
          clearUnmatchedSelectedHex();
          pruneUnmatchedComparedHexes();
        } else if (state.homeDetails === "off-map") {
          // Buses may still reach home once they have loaded.
          setState({ homeDetails: undefined });
          showHome();
        }
        void refreshHome();
        refreshControlPanel();
      }
    },
    onToggleIncludeHighSpeed: (includeHighSpeed: boolean) => {
      setState({ includeHighSpeed });
      void recomputeIsochrone();
    },
    onToggleTransitLines: (showTransitLines: boolean) => {
      if (showTransitLines === state.showTransitLines) {
        return;
      }
      setState({ showTransitLines });
      mapController.setTransitLinesVisible(showTransitLines);
      refreshControlPanel();
    },
    onMaxRentChange: (maxRentGbp: number) => {
      setState({ maxRentGbp });
      refreshVisualLayers();
      refreshOpenInspector();
    },
    onRentBedroomsChange: (rentBedrooms: RentBedroomBand) => {
      if (rentBedrooms === state.rentBedrooms) {
        return;
      }
      setState({ rentBedrooms });
      refreshVisualLayers();
      refreshOpenInspector();
    },
    onOverlayModeChange: (overlayMode: MapOverlayMode) => {
      changeOverlay(overlayMode);
    },
    onSelectHubA: (hub: OfficeHub) => {
      if (openingScreen?.accept(hubToPinInput(hub), state.pinA) === false) return;
      setState({
        // Choosing the same preset again keeps its walk.
        pinA: state.pinA.hubId === hub.id ? state.pinA : hubToPinInput(hub),
        interactionMode: "inspect",
      });
      mapController.setInteractionMode("inspect");
      flyTo(hub.lng, hub.lat);
      void recomputeIsochrone();
    },
    onSelectHubB: (hub: OfficeHub) => {
      setState({
        pinB: state.pinB.hubId === hub.id ? state.pinB : hubToPinInput(hub),
        interactionMode: "inspect",
      });
      mapController.setInteractionMode("inspect");
      flyTo(hub.lng, hub.lat);
      void recomputeIsochrone();
    },
    onOfficeWalkChange: (pin, mins) => {
      setState({ [pin]: withOfficeWalk(state[pin], mins) });
      void recomputeIsochrone();
    },
    onToggleCoupleMode: (coupleMode: boolean) => {
      setState({
        coupleMode,
        interactionMode: "inspect",
      });
      mapController.setInteractionMode("inspect");
      void recomputeIsochrone();
    },
    onToggleDropPin: (targetMode: MapInteractionMode) => {
      const nextMode: MapInteractionMode =
        state.interactionMode === targetMode ? "inspect" : targetMode;
      setState({
        interactionMode: nextMode,
        mobileSheetExpanded:
          nextMode === "inspect" ? state.mobileSheetExpanded : false,
      });
      mapController.setInteractionMode(nextMode);
      refreshControlPanel();
    },
    onToggleMobileSheet: () => {
      toggleMobileFiltersSheet();
    },
    onShareLink: async () => {
      writeUrlState(state);
      return copyTextToClipboard(window.location.href);
    },
    onReset: () => {
      const defaults = createInitialAppState();
      const onlyQuickTrips =
        state.quickTripPlaces.length > 0 &&
        !serializeUrlState({ ...state, quickTripPlaces: [] });
      comparisonExplainSeq += 1;
      comparedExplanationRevisions.clear();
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
        schoolKey: defaults.schoolKey,
        officeDays: defaults.officeDays,
        railcard: defaults.railcard,
        parkingGbp: defaults.parkingGbp,
        shortlistSort: defaults.shortlistSort,
        shortlistWeights: defaults.shortlistWeights,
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
      locationSearch.clear();
      shortlistPanel.reset();
      mapController.setInteractionMode(defaults.interactionMode);
      mapController.setOverlayMode(defaults.overlayMode);
      mapController.setTransitLinesVisible(defaults.showTransitLines);
      mapController.setSelectedHex(null);
      mapController.setRouteOverlay(null);
      inspectorCard.hide();
      if (onlyQuickTrips) {
        refreshControlPanel();
        return;
      }
      if (!routingReady) {
        refreshVisualLayers();
        return;
      }
      void recomputeIsochrone();
    },
    onSaveSearch: (name: string) => {
      const result = saveSavedSearch(
        {
          name,
          fallbackName: formatDefaultSavedSearchName(state),
          query: serializeUrlState(state),
        },
        unsyncedSearches,
      );
      controlPanel.setSavedSearches(result.searches);
      return result.persisted;
    },
    onApplySavedSearch: (search: SavedSearch) => {
      applySavedSearch(search);
    },
    onDeleteSavedSearch: (id: string) => {
      const result = deleteSavedSearch(id, unsyncedSearches);
      controlPanel.setSavedSearches(result.searches);
      return result.persisted;
    },
    onSavedPopoverOpenChange: (open: boolean) => {
      if (open) {
        // Pick up searches saved or deleted in another tab.
        controlPanel.setSavedSearches(readSavedSearches(unsyncedSearches));
        coverageBadge.closePopover();
        tflStatusControl.closePopover();
      }
    },
    onStartAddPlace: () => searchForPlace("trip"),
    onStartSetHome: () => searchForPlace("home"),
    onHomeChange: (home) => setHome(home),
    onAreaLimitsChange: (areaLimits: AreaLimits) => {
      setState({ areaLimits });
      refreshVisualLayers();
      void refreshTotals();
    },
    onQuickTripsChange: (places) => setQuickTripPlaces(places),
    flats: {
      onAdd: () => searchForPlace("flat"),
      onEdit: (flat) => flatDialog.open(flat),
      onCompare: ({ id }, compared) => {
        flatStore.compare([id], compared);
        showFlats();
      },
      onLoad: (text) => {
        const result = flatStore.addFile(text);
        showFlats();
        return result;
      },
    },
  });
  controlPanel.setSavedSearches(readSavedSearches(unsyncedSearches));

  const getSchoolKey = () => state.schoolKey;
  // Every choice is already loaded, so redraw the figures without routing.
  const onSchoolChange = (schoolKey: SchoolKey) => {
    setState({ schoolKey });
    inspectorCard.setSchoolKey(schoolKey);
    // School limits use the minimum rating, so the map may change too.
    if (allowedAreas) refreshVisualLayers();
    else refreshControlPanel();
  };
  const onTravelChange = (options: Partial<TravelOptions>) => {
    setState(options);
    inspectorCard.setTravelOptions(state);
    refreshControlPanel();
    // Keep the old totals on the map for a moment, so it does not flash. Let a
    // second change share the first one's timer, or they could stay for long.
    if (totalsDrawn) {
      oldTotalsTimer ??= window.setTimeout(
        () => refreshVisualLayers("totals"),
        OLD_TOTALS_MS,
      );
    }
    void refreshTotals();
  };
  const getPlaces = (h3Index: string) => nearestPlaces.get(h3Index);
  const getLastTrain = (h3Index: string) =>
    lastTrains.get(getLastTrainKey(h3Index));
  let newPlace = false;
  const flatDialog = new FlatDialog({
    onSave: (flat, opened) => {
      newPlace =
        !flatStore.flats.some(({ id }) => id === flat.id) ||
        opened.lat !== flat.lat ||
        opened.lng !== flat.lng;
      return flatStore.put(flat, opened);
    },
    onSaved: (flat) => {
      // Show a flat in a new place beside the others straight away.
      flatsHere.update(flatStore);
      const isCompared = flatStore.compared.some(({ id }) => id === flat.id);
      if (newPlace && isCompared) setComparisonOpen(true);
      else showFlats();
    },
    onRemove: ({ id }) => {
      flatStore.remove(id);
      showFlats();
    },
    onMove: (moved) =>
      searchForPlace("flat", flatStore.flats.find(({ id }) => id === moved.id)),
    onClose: () => {
      // The button that opened it may have gone, or be covered by now.
      const active = document.activeElement;
      if (!active || active === document.body || !isShown(active)) {
        focusShownPanel();
      }
    },
  });
  const flatsHere = new FlatsHere(
    (h3Index) => {
      const [lat, lng] = cellToLatLng(h3Index);
      const isSearched =
        searchedPlace !== null && getHomeHex(searchedPlace) === h3Index;
      const label = getShownDetails()?.bestStationName ?? "Flat";
      openNewFlat(isSearched ? searchedPlace! : { lat, lng, label });
    },
    (flat) => flatDialog.open(flat),
  );
  const inspectorCard = new HexInspectorCard(
    inspectorEl,
    () => {
      closeInspector();
    },
    (h3Index: string) => {
      toggleComparedHex(h3Index);
    },
    createSchoolOptions(getSchoolKey, onSchoolChange),
    createTravelMenus(onTravelChange),
    getPlaces,
    {
      onSet: (h3Index, name) => {
        const [lat, lng] = cellToLatLng(h3Index);
        setHome({
          lat,
          lng,
          label: cleanQuickTripName(name),
          housingGbp: null,
        });
      },
      onEdit: () => {
        showFilters();
        controlPanel.currentHome.focusCost();
      },
    },
    changeMode,
    flatsHere.root,
    getLastTrain,
  );

  const bannerHost = mapEl.parentElement ?? document.body;
  const shortlistPanel = new ShortlistPanel(shortlistEl, {
    onSelectArea: (area: ShortlistArea) => {
      setState({ interactionMode: "inspect", mobileSheetExpanded: false });
      mapController.setInteractionMode("inspect");
      flyTo(area.lon, area.lat, 12);
      void selectHex(area.hexId, { focusInspectorOnNarrow: true });
    },
    onSortChange: (shortlistSort: ShortlistSortBy) => {
      if (shortlistSort === state.shortlistSort) {
        return;
      }
      setState({ shortlistSort });
      refreshControlPanel();
      void refreshTotals();
    },
    onWeightsChange: (nextWeights: ShortlistWeights) => {
      const sanitized = sanitizeShortlistWeights(nextWeights);
      if (areShortlistWeightsEqual(sanitized, state.shortlistWeights)) {
        return;
      }
      setState({ shortlistWeights: sanitized });
      refreshControlPanel();
    },
    onMaxCrimeChange: (maxCrimePer1k: number | null) => {
      const effectiveCap = state.hasCrime ? maxCrimePer1k : null;
      if (effectiveCap === state.maxCrimePer1k) {
        return;
      }
      setState({ maxCrimePer1k: effectiveCap });
      refreshVisualLayers();
    },
    onExpandChange: (expanded: boolean) => {
      if (expanded) {
        controlPanel.closeSavedPopover(false);
        coverageBadge.closePopover();
        tflStatusControl.closePopover();
        dismissInspectorForMobileSheet();
        if (state.mobileSheetExpanded || state.comparisonOpen) {
          setState({
            ...(state.mobileSheetExpanded
              ? { mobileSheetExpanded: false }
              : {}),
            ...(state.comparisonOpen ? { comparisonOpen: false } : {}),
          });
        }
      }
      refreshMobileChrome();
      if (expanded) {
        refreshControlPanel();
        costChart.show();
      }
    },
    onRestoreFocus: () => {
      if (!isMobileViewport()) {
        return false;
      }
      mobileShortlistChip.focus();
      return true;
    },
  });
  const costChart = new CostChart(
    shortlistEl.querySelector<HTMLElement>(".shortlist-drawer")!,
    () => void refreshTotals(),
    (hexId) => {
      shortlistPanel.collapse(true);
      const [lat, lng] = cellToLatLng(hexId);
      flyTo(lng, lat, 12);
      void selectHex(hexId, { focusInspectorOnNarrow: true });
    },
  );

  const comparisonPanel = new ComparisonPanel(comparisonEl, {
    onSelectHex: (h3Index: string) => {
      const focusInComparison =
        document.activeElement instanceof Node &&
        comparisonEl.contains(document.activeElement);
      shortlistPanel.collapse();
      coverageBadge.closePopover();
      tflStatusControl.closePopover();
      setState({
        interactionMode: "inspect",
        mobileSheetExpanded: false,
        ...(isOnePanelViewport() ? { comparisonOpen: false } : {}),
      });
      mapController.setInteractionMode("inspect");
      const [lat, lon] = cellToLatLng(h3Index);
      flyTo(lon, lat, 12);
      void selectHex(h3Index, { focusInspectorClose: focusInComparison });
    },
    onRemoveHex: (h3Index: string) => {
      const focusInComparison =
        document.activeElement instanceof Node &&
        comparisonEl.contains(document.activeElement);
      removeComparedHex(h3Index);
      if (focusInComparison && comparisonEl.hidden) {
        restoreFocusAfterComparisonHidden();
      }
    },
    onEditFlat: (flat) => flatDialog.open(flat),
    onRemoveFlat: ({ id }) => {
      flatStore.compare([id], false);
      showFlats();
    },
    onClearAll: () => {
      const focusInComparison =
        document.activeElement instanceof Node &&
        comparisonEl.contains(document.activeElement);
      comparisonExplainSeq += 1;
      comparedExplanationRevisions.clear();
      setState({
        comparedHexIds: [],
        comparedExplanations: {},
        comparisonOpen: false,
      });
      flatStore.compare(
        flatStore.compared.map(({ id }) => id),
        false,
      );
      refreshOpenInspector();
      showFlats();
      if (focusInComparison && comparisonEl.hidden) {
        restoreFocusAfterComparisonHidden();
      }
    },
    onToggleOpen: (open: boolean) => {
      setComparisonOpen(open);
    },
    onExitFullScreen: () => keepPlacesInView(),
    schoolTrigger: createSchoolOptions(getSchoolKey, onSchoolChange),
    travelMenus: createTravelMenus(onTravelChange),
    getPlaces,
    getLastTrain,
    onRestoreFocus: () => {
      if (!isMobileViewport()) {
        return false;
      }
      if (!mobileCompareChip.hidden) {
        mobileCompareChip.focus();
      } else {
        mobileFiltersChip.focus();
      }
      return true;
    },
  });

  const mapPickBanner = document.createElement("div");
  mapPickBanner.className = "map-pick-banner";
  mapPickBanner.setAttribute("role", "status");
  mapPickBanner.setAttribute("aria-live", "polite");
  mapPickBanner.hidden = true;
  const mapPickText = document.createElement("span");
  mapPickText.className = "map-pick-banner__text";
  const mapPickCancelBtn = document.createElement("button");
  mapPickCancelBtn.type = "button";
  mapPickCancelBtn.className = "map-pick-banner__cancel";
  mapPickCancelBtn.textContent = "Cancel";
  mapPickCancelBtn.addEventListener("click", () => cancelMapPick());
  mapPickBanner.append(mapPickText, mapPickCancelBtn);
  bannerHost.appendChild(mapPickBanner);

  const topPillsHost = document.createElement("div");
  topPillsHost.className = "map-top-pills";
  bannerHost.appendChild(topPillsHost);

  const coverageBadge = new CoverageBadge(topPillsHost, {
    onPopoverOpenChange: (open: boolean) => {
      if (open) {
        controlPanel.closeSavedPopover(false);
        tflStatusControl.closePopover();
        shortlistPanel.collapse();
        if (state.mobileSheetExpanded || state.comparisonOpen) {
          setState({
            ...(state.mobileSheetExpanded
              ? { mobileSheetExpanded: false }
              : {}),
            ...(state.comparisonOpen ? { comparisonOpen: false } : {}),
          });
          refreshControlPanel();
        }
      }
    },
  });

  const tflStatusPoller = new TflStatusPoller({
    onUpdate: (snapshot: TflStatusSnapshot | null) => {
      liveTflStatus = snapshot;
      refreshTflStatusControl();
      mapController.setLiveStatuses(snapshot?.byLine ?? null);
      if (!inspectorEl.hidden) {
        inspectorCard.updateLiveStatuses(liveTflStatus?.byLine);
      }
    },
    onLoadingChange: (loading: boolean) => {
      tflStatusControl.setLoading(loading);
    },
  });

  const tflStatusControl = new TflStatusControl(topPillsHost, {
    onRefresh: () => {
      void tflStatusPoller.refresh();
    },
    onPopoverOpenChange: (open: boolean) => {
      if (open) {
        controlPanel.closeSavedPopover(false);
        coverageBadge.closePopover();
        shortlistPanel.collapse();
        const dismissedInspector =
          isMobileViewport() && state.selectedHexId !== null;
        if (dismissedInspector) {
          dismissInspectorForMobileSheet();
        }
        const closedSheet = state.mobileSheetExpanded || state.comparisonOpen;
        if (closedSheet) {
          setState({
            ...(state.mobileSheetExpanded
              ? { mobileSheetExpanded: false }
              : {}),
            ...(state.comparisonOpen ? { comparisonOpen: false } : {}),
          });
        }
        if (dismissedInspector || closedSheet) {
          refreshControlPanel();
        }
      }
    },
  });

  const handlePageHide = (event: PageTransitionEvent): void => {
    if (event.persisted) {
      return;
    }
    window.removeEventListener("pagehide", handlePageHide);
    controlPanel.dispose();
    shortlistPanel.dispose();
    comparisonPanel.dispose();
    tflStatusPoller.dispose();
  };
  window.addEventListener("pagehide", handlePageHide);

  const mobileTopChrome = document.createElement("div");
  mobileTopChrome.className = "mobile-top-chrome";

  const mobileSearchSlot = document.createElement("div");
  mobileSearchSlot.className = "mobile-search-slot";

  const mobileChipRow = document.createElement("div");
  mobileChipRow.className = "mobile-quick-chips";
  mobileChipRow.setAttribute("role", "toolbar");
  mobileChipRow.setAttribute("aria-label", "Map quick controls");

  const mobileFiltersChip = document.createElement("button");
  mobileFiltersChip.type = "button";
  mobileFiltersChip.className = "mobile-chip mobile-chip--filters";
  mobileFiltersChip.dataset.mobileChip = "filters";
  mobileFiltersChip.setAttribute("aria-expanded", "false");
  mobileFiltersChip.setAttribute("aria-controls", "control-panel");
  const mobileFiltersIcon = document.createElement("span");
  mobileFiltersIcon.className = "mobile-chip__icon";
  mobileFiltersIcon.setAttribute("aria-hidden", "true");
  mobileFiltersIcon.innerHTML =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2.5 4.5h11M4.5 8h7M6.5 11.5h3"/></svg>';
  const mobileFiltersLabel = document.createElement("span");
  mobileFiltersLabel.textContent = "Filters";
  const mobileFiltersDot = document.createElement("span");
  mobileFiltersDot.className = "mobile-chip__dot";
  mobileFiltersDot.setAttribute("aria-hidden", "true");
  mobileFiltersDot.hidden = true;
  mobileFiltersChip.append(
    mobileFiltersIcon,
    mobileFiltersLabel,
    mobileFiltersDot,
  );
  mobileFiltersChip.addEventListener("click", () => {
    toggleMobileFiltersSheet();
  });

  const mobileCompareChip = document.createElement("button");
  mobileCompareChip.type = "button";
  mobileCompareChip.className = "mobile-chip mobile-chip--compare";
  mobileCompareChip.dataset.mobileChip = "compare";
  mobileCompareChip.setAttribute("aria-expanded", "false");
  mobileCompareChip.setAttribute("aria-controls", "comparison-tray");
  mobileCompareChip.textContent = formatCompareLabel(0, 0);
  mobileCompareChip.hidden = true;
  mobileCompareChip.addEventListener("click", () => {
    if (countCompared() === 0) {
      return;
    }
    setComparisonOpen(!state.comparisonOpen);
  });

  const mobileHorizonChip = document.createElement("button");
  mobileHorizonChip.type = "button";
  mobileHorizonChip.className = "mobile-chip mobile-chip--horizon";
  mobileHorizonChip.dataset.mobileChip = "horizon";
  mobileHorizonChip.title = "Switch reliability horizon";
  const mobileHorizonLabel = document.createElement("span");
  mobileHorizonLabel.textContent = formatReliabilityLabel(state.mode);
  const mobileHorizonIcon = document.createElement("span");
  mobileHorizonIcon.className = "mobile-chip__cycle";
  mobileHorizonIcon.setAttribute("aria-hidden", "true");
  mobileHorizonIcon.innerHTML =
    '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12.5 6.5A4.75 4.75 0 0 0 4.3 4.5M3.5 9.5a4.75 4.75 0 0 0 8.2 2"/><path d="M12.8 3.6v3h-3M3.2 12.4v-3h3"/></svg>';
  mobileHorizonChip.append(mobileHorizonLabel, mobileHorizonIcon);
  mobileHorizonChip.addEventListener("click", () => {
    changeMode(nextHorizonMode(state.mode));
  });

  const mobileOverlayChips = new Map<MapOverlayMode, HTMLButtonElement>();
  const overlayChipSpecs: ReadonlyArray<readonly [MapOverlayMode, string]> = [
    ["commute", "Commute"],
    ["rent", "Rent"],
    ["total", "Total cost"],
    ["crime", "Crime"],
    ["fragility", "Fragility"],
  ];
  for (const [overlayMode, label] of overlayChipSpecs) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "mobile-chip";
    chip.dataset.mobileChip = `overlay-${overlayMode}`;
    chip.textContent = label;
    chip.addEventListener("click", () => {
      if (overlayMode === "crime" && !state.hasCrime) {
        return;
      }
      if (state.overlayMode === overlayMode) {
        return;
      }
      changeOverlay(overlayMode);
    });
    mobileOverlayChips.set(overlayMode, chip);
  }

  const mobileTransitLinesChip = document.createElement("button");
  mobileTransitLinesChip.type = "button";
  mobileTransitLinesChip.className = "mobile-chip";
  mobileTransitLinesChip.dataset.mobileChip = "transit-lines";
  mobileTransitLinesChip.setAttribute("aria-pressed", "false");
  mobileTransitLinesChip.textContent = "Lines";
  mobileTransitLinesChip.title = "Toggle transport line overlay";
  mobileTransitLinesChip.addEventListener("click", () => {
    const nextVisible = !state.showTransitLines;
    setState({ showTransitLines: nextVisible });
    mapController.setTransitLinesVisible(nextVisible);
    refreshControlPanel();
  });

  const mobileShortlistChip = document.createElement("button");
  mobileShortlistChip.type = "button";
  mobileShortlistChip.className = "mobile-chip mobile-chip--shortlist";
  mobileShortlistChip.dataset.mobileChip = "shortlist";
  mobileShortlistChip.setAttribute("aria-expanded", "false");
  mobileShortlistChip.setAttribute("aria-controls", "shortlist-drawer");
  mobileShortlistChip.textContent = "Top areas";
  mobileShortlistChip.addEventListener("click", () => {
    if (shortlistPanel.isExpanded()) {
      shortlistPanel.collapse();
    } else {
      shortlistPanel.expand();
    }
    refreshMobileChrome();
  });

  mobileChipRow.append(
    mobileFiltersChip,
    mobileCompareChip,
    mobileHorizonChip,
    mobileOverlayChips.get("commute")!,
    mobileOverlayChips.get("rent")!,
    mobileOverlayChips.get("total")!,
    mobileOverlayChips.get("crime")!,
    mobileOverlayChips.get("fragility")!,
    mobileTransitLinesChip,
    mobileShortlistChip,
  );
  mobileTopChrome.append(mobileSearchSlot, mobileChipRow);
  bannerHost.appendChild(mobileTopChrome);
  // Stop a tall bottom sheet just below whatever is showing at the top.
  const topSizes = new ResizeObserver(() => {
    const bottoms = [mobileTopChrome, topPillsHost].map((el) =>
      el.offsetHeight > 0 ? el.offsetTop + el.offsetHeight : 0,
    );
    bannerHost.style.setProperty("--sheet-top", `${Math.max(...bottoms) + 8}px`);
  });
  topSizes.observe(mobileTopChrome);
  topSizes.observe(topPillsHost);

  const locationSearch = new LocationSearch(controlPanel.searchContainer, {
    onInspectPlace: (place: SearchPlace) => {
      searchedPlace = place;
      setState({
        interactionMode: "inspect",
        mobileSheetExpanded: false,
        ...(isOnePanelViewport() && state.comparisonOpen
          ? { comparisonOpen: false }
          : {}),
      });
      mapController.setInteractionMode("inspect");
      flyTo(place.lng, place.lat, 12);
      if (
        isMobileViewport() &&
        document.activeElement instanceof HTMLElement &&
        controlPanel.searchContainer.contains(document.activeElement)
      ) {
        document.activeElement.blur();
      }
      if (state.loading) {
        locationSearch.setFeedback(
          "Still updating commute times. Try again in a moment.",
        );
        refreshControlPanel();
        return;
      }
      const h3Index = latLngToCell(place.lat, place.lng, 9);
      const cell = state.cells.find(
        (candidate) => candidate.h3Index === h3Index,
      );
      const excludedByAccessLimit =
        cell !== undefined &&
        cell.scheduledMins === null &&
        cell.p50Mins === null &&
        cell.p90Mins === null &&
        state.maxAccessMins < DEFAULT_MAX_ACCESS_MINS;
      if (!cell || excludedByAccessLimit) {
        if (!cell && state.engineSource === "demo") {
          locationSearch.setFeedback(
            `${place.label} is outside the demo's mapped areas.`,
          );
        } else {
          const accessPhrase =
            state.accessMode === "both"
              ? `${state.maxAccessMins} minutes (walk or cycle)`
              : state.accessMode === "drive"
                ? describeAccessLimit("drive", state.maxAccessMins)
                : `a ${state.maxAccessMins}-minute ${state.accessMode}`;
          const stationQualifier = excludedByAccessLimit
            ? "reachable"
            : "mapped";
          locationSearch.setFeedback(
            excludedByAccessLimit && state.maxChanges !== null
              ? `No station within ${accessPhrase} of ${place.label} has ${describeAllowedRoute(state.maxChanges)}${state.coupleMode ? " to both workplaces" : ""}.`
              : `No ${stationQualifier} station within ${accessPhrase} of ${place.label}.`,
          );
        }
        refreshControlPanel();
        return;
      }
      locationSearch.setFeedback(null);
      shortlistPanel.collapse();
      // Set this again, as collapsing refreshes the old area's details.
      destination = [place.lat, place.lng];
      void selectHex(h3Index);
    },
    onSetWorkplace: (slot: "A" | "B", place: SearchPlace) => {
      if (openingScreen?.accept(place, state.pinA) === false) return;
      const pin: PinInput = {
        lng: place.lng,
        lat: place.lat,
        label: place.label,
        ...(place.hubId ? { hubId: place.hubId } : {}),
      };
      if (slot === "A") {
        setState({
          pinA: pin,
          interactionMode: "inspect",
          mobileSheetExpanded: false,
        });
      } else {
        setState({
          pinB: pin,
          coupleMode: true,
          interactionMode: "inspect",
          mobileSheetExpanded: false,
        });
      }
      mapController.setInteractionMode("inspect");
      flyTo(place.lng, place.lat, openingScreen ? undefined : 12);
      void recomputeIsochrone();
    },
    onAddPlace: ({ lng, lat, label }: SearchPlace) => {
      if (state.quickTripPlaces.length >= MAX_QUICK_TRIP_PLACES) {
        return;
      }
      if (!isWithinLondonBounds(lat, lng)) {
        locationSearch.setFeedback(`${label} is too far from London to add.`);
        return;
      }
      showFilters();
      setQuickTripPlaces([
        ...state.quickTripPlaces,
        { lng, lat, label: cleanQuickTripName(label) },
      ]);
      controlPanel.quickTrips.focusLastName();
    },
    onSetHome: ({ lng, lat, label }: SearchPlace) => {
      if (!isWithinLondonBounds(lat, lng)) {
        locationSearch.setFeedback(`${label} is too far from London to compare.`);
        return;
      }
      showFilters();
      setHome({ lng, lat, label: cleanQuickTripName(label), housingGbp: null });
      controlPanel.currentHome.focusCost();
    },
    onAddFlat: (place: SearchPlace) => {
      const { lat, lng, label } = place;
      if (!isWithinLondonBounds(lat, lng)) {
        locationSearch.setFeedback(`${label} is too far from London to compare.`);
        return;
      }
      if (movingFlat) flatDialog.open(movingFlat, { lat, lng });
      else openNewFlat(place);
    },
  });

  /** Move to the search box to choose a quick trip, a home or a flat. */
  function searchForPlace(kind: AddedPlace, flat?: Flat): void {
    // The comparison covers the search box on phones and in full screen.
    if (flat && state.comparisonOpen) setComparisonOpen(false);
    if (state.mobileSheetExpanded) {
      toggleMobileFiltersSheet();
    }
    movingFlat = flat;
    locationSearch.startAddingPlace(kind);
  }

  function openNewFlat(place: Pick<SearchPlace, "lat" | "lng" | "label">): void {
    const bedrooms = parseInt(state.rentBedrooms) || null;
    flatDialog.open(createFlat(place, bedrooms));
  }

  /** Show saved flats in every list, and explain any new column's area. */
  function showFlats(): void {
    if (state.comparisonOpen && countCompared() === 0) {
      setState({ comparisonOpen: false });
    }
    flatsHere.update(flatStore);
    refreshControlPanel();
    void refreshComparedExplanations();
  }

  function countCompared(): number {
    return state.comparedHexIds.length + flatStore.compared.length;
  }

  /**
   * List the areas that the comparison needs. Flats stay in it for months, so
   * leave theirs until it opens, to keep every other visit quick.
   */
  function getComparedHexIds(areas = state.comparedHexIds): readonly string[] {
    const flats = state.comparisonOpen ? flatStore.compared.map(getHomeHex) : [];
    const onMap = flats.filter((id) =>
      state.cells.some((cell) => cell.h3Index === id),
    );
    return [...new Set([...areas, ...onMap])];
  }

  /** Reopen folded filters, where a place that was just added can be edited. */
  function showFilters(): void {
    const panelOpen = bannerHost.classList.contains("app-shell--panel-open");
    const canFold = isMobileViewport() || (isCompactViewport() && panelOpen);
    if (canFold && !state.mobileSheetExpanded) {
      toggleMobileFiltersSheet();
    }
  }

  function setHome(home: CurrentHome | null): void {
    saveCurrentHome(home);
    useHome(home);
  }

  /** Switch home, keeping its details when only the cost changes. */
  function useHome(home: CurrentHome | null): void {
    const moved =
      !home || !state.home || getHomeHex(home) !== getHomeHex(state.home);
    if (moved) homeRequest = "";
    setState({ home, ...(moved ? { homeDetails: undefined } : {}) });
    showHome();
    void refreshHome();
  }

  // Follow other tabs, so that editing home here cannot bring back an old one.
  window.addEventListener("storage", ({ key }) => {
    // The key is null when another tab clears everything.
    if (key === CURRENT_HOME_STORAGE_KEY || key === null) {
      useHome(readCurrentHome());
    }
    if (key === FLATS_STORAGE_KEY || key === null) {
      flatStore.refresh();
      showFlats();
    }
  });

  function showHome(): void {
    controlPanel.currentHome.update(state);
    inspectorCard.setHome(state);
    refreshComparisonPanel("home");
  }

  /**
   * Explain home with the current settings, unless that is already done or
   * nothing on screen would show it.
   */
  async function refreshHome(): Promise<void> {
    const { home, homeDetails: known, cells } = state;
    if (
      !home ||
      (known && known !== "failed") ||
      state.loading ||
      isochroneRevision !== revision
    ) {
      return;
    }
    const h3Index = getHomeHex(home);
    const request = `${revision} ${h3Index}`;
    let homeDetails: HomeDetails = "off-map";
    if (cells.some((cell) => cell.h3Index === h3Index)) {
      const shown = state.explanation !== null || state.comparisonOpen;
      if (!shown || request === homeRequest) return;
      homeRequest = request;
      try {
        homeDetails = await workerClient.explainHome({
          h3Index,
          ...getRouteRequest(),
        });
      } catch (error) {
        if (error instanceof SupersededRequestError) return;
        homeDetails = "failed";
      }
      if (request !== homeRequest) return;
      homeRequest = "";
    } else if (state.busesLoading && state.includeBuses) {
      // Buses can still add areas that have no station.
      return;
    }
    setState({ homeDetails });
    showHome();
  }

  /** Show new names and removals at once, then time any added places. */
  function setQuickTripPlaces(quickTripPlaces: readonly PinInput[]): void {
    setState({ quickTripPlaces });
    refreshShownQuickTrips();
    refreshFilterControls();
    refreshComparisonPanel("quickTrips");
    void refreshQuickTrips();
  }

  function findPlaceTime(
    { quickTrips }: HexExplanation,
    { lat, lng }: PinInput,
  ): QuickTripPlaceTime | undefined {
    return quickTrips?.places?.find((p) => p.lat === lat && p.lng === lng);
  }

  /**
   * Match held times to the current places by location. Explanations may
   * predate an edit, so take names and membership from the app state only.
   */
  function withCurrentPlaces(explanation: HexExplanation): HexExplanation {
    if (!explanation.quickTrips) return explanation;
    const places = state.quickTripPlaces.flatMap((place) => {
      const time = findPlaceTime(explanation, place);
      return time ? [{ ...place, times: time.times }] : [];
    });
    return {
      ...explanation,
      quickTrips: { ...explanation.quickTrips, places },
    };
  }

  function refreshShownQuickTrips(): void {
    // Safari can miss the end of a touch if its row is replaced meanwhile.
    if (inspectorCard.holdRedraw(refreshOpenInspector)) return;
    const shown = state.explanation && withCurrentPlaces(state.explanation);
    if (shown && !inspectorCard.updateQuickTrips(shown, state.mode)) {
      refreshOpenInspector();
    }
  }

  /** Time quick trips that held areas lack, keeping their commute details. */
  async function refreshQuickTrips(): Promise<void> {
    // A pending recompute explains these areas again when it finishes.
    if (state.loading || isochroneRevision !== revision) {
      return;
    }
    const { quickTripPlaces, accessMode, maxAccessMins } = state;
    // Buses can load, or be switched off, before the worker gets to this. Ask
    // without them until they are ready, when every area is timed again.
    const includeBuses = state.includeBuses && state.busesReady;
    const held = Object.values(state.comparedExplanations);
    if (state.explanation) held.push(state.explanation);
    const h3Indexes = held
      .filter(
        (exp) =>
          exp.quickTripsStatus ||
          quickTripPlaces.some((p) => !findPlaceTime(exp, p)),
      )
      .map(({ h3Index }) => h3Index);
    if (h3Indexes.length === 0) {
      return;
    }
    const current = revision;
    let results: Readonly<Record<string, QuickCheckTrips>> | undefined;
    try {
      results = await workerClient.quickTrips({
        h3Indexes: [...new Set(h3Indexes)],
        places: quickTripPlaces,
        accessMode,
        maxAccessMins,
        includeBuses,
      });
    } catch (error) {
      // A newer request covers the same areas.
      if (error instanceof SupersededRequestError) return;
    }
    if (current !== revision) return;
    // Say when timing failed, rather than leave an area waiting for ever, but
    // keep any times it already shows.
    const update = (exp: HexExplanation): HexExplanation =>
      h3Indexes.includes(exp.h3Index)
        ? {
            ...exp,
            quickTrips: results ? results[exp.h3Index] : exp.quickTrips,
            quickTripsStatus: results ? undefined : "failed",
          }
        : exp;
    setState({
      explanation: state.explanation && update(state.explanation),
      comparedExplanations: Object.fromEntries(
        Object.entries(state.comparedExplanations).map(
          ([id, exp]) => [id, update(exp)],
        ),
      ),
    });
    refreshShownQuickTrips();
    refreshComparisonPanel("quickTrips");
  }

  function syncSearchPlacement(): void {
    if (openingScreen) return;
    if (isMobileViewport()) {
      if (controlPanel.searchContainer.parentElement !== mobileSearchSlot) {
        mobileSearchSlot.appendChild(controlPanel.searchContainer);
      }
    } else {
      controlPanel.attachSearchContainer();
    }
  }

  function refreshMobileChrome(): void {
    syncSearchPlacement();
    const mapPickActive = state.interactionMode !== "inspect";
    mobileTopChrome.hidden = mapPickActive;

    const shortlistOpen = shortlistPanel.isExpanded();
    const inspectorOpen = !inspectorEl.hidden;
    const comparisonOpen = state.comparisonOpen && !mapPickActive;
    const filtersActive = hasNonDefaultFilters(state);

    bannerHost.classList.toggle(
      "app-shell--mobile-sheet-active",
      mapPickActive || inspectorOpen || shortlistOpen || comparisonOpen,
    );

    mobileFiltersChip.classList.toggle("is-active", state.mobileSheetExpanded);
    mobileFiltersChip.setAttribute(
      "aria-expanded",
      String(state.mobileSheetExpanded),
    );
    mobileFiltersDot.hidden = !filtersActive;
    mobileFiltersChip.setAttribute(
      "aria-label",
      filtersActive ? "Filters (active)" : "Filters",
    );

    mobileCompareChip.hidden = countCompared() === 0;
    mobileCompareChip.textContent = formatCompareLabel(
      state.comparedHexIds.length,
      flatStore.compared.length,
    );
    mobileCompareChip.classList.toggle("is-active", comparisonOpen);
    mobileCompareChip.setAttribute("aria-expanded", String(comparisonOpen));

    const horizonText = formatReliabilityLabel(state.mode);
    mobileHorizonLabel.textContent = horizonText;
    mobileHorizonChip.setAttribute(
      "aria-label",
      `Reliability horizon: ${horizonText}. Tap to switch`,
    );

    for (const [overlayMode, chip] of mobileOverlayChips.entries()) {
      const active = state.overlayMode === overlayMode;
      const noCrime = overlayMode === "crime" && !state.hasCrime;
      const noTotals = overlayMode === "total" && lacksTotals(state.areaFigures);
      chip.classList.toggle("is-active", active);
      chip.setAttribute("aria-pressed", String(active));
      chip.disabled = noCrime || noTotals;
      chip.title = noCrime
        ? "Crime data unavailable in this snapshot"
        : noTotals
          ? NO_TOTALS_TITLE
          : "";
    }

    mobileTransitLinesChip.classList.toggle("is-active", state.showTransitLines);
    mobileTransitLinesChip.setAttribute(
      "aria-pressed",
      String(state.showTransitLines),
    );

    const shortlistCount = shortlistPanel.getItemCount();
    mobileShortlistChip.textContent =
      shortlistCount > 0 ? `Top areas (${shortlistCount})` : "Top areas";
    mobileShortlistChip.classList.toggle("is-active", shortlistOpen);
    mobileShortlistChip.setAttribute("aria-expanded", String(shortlistOpen));
    keepPlacesInView();
  }

  function reconcileMobileSheetsOnResize(): void {
    if (!isMobileViewport()) {
      refreshControlPanel();
      // Check the selected area again once the map has its new size.
      frontPanel = null;
      return;
    }
    const comparisonActive =
      state.comparisonOpen && countCompared() > 0;
    const shortlistActive = shortlistPanel.isExpanded();
    const inspectorActive =
      state.selectedHexId !== null || state.explanation !== null;

    if (comparisonActive) {
      if (shortlistActive) {
        shortlistPanel.collapse(false);
      }
      coverageBadge.closePopover();
      tflStatusControl.closePopover();
      dismissInspectorForMobileSheet();
      if (state.mobileSheetExpanded) {
        setState({ mobileSheetExpanded: false });
      }
    } else if (shortlistActive) {
      coverageBadge.closePopover();
      tflStatusControl.closePopover();
      dismissInspectorForMobileSheet();
      if (state.mobileSheetExpanded || state.comparisonOpen) {
        setState({
          ...(state.mobileSheetExpanded ? { mobileSheetExpanded: false } : {}),
          ...(state.comparisonOpen ? { comparisonOpen: false } : {}),
        });
      }
    } else if (inspectorActive) {
      coverageBadge.closePopover();
      tflStatusControl.closePopover();
      if (state.mobileSheetExpanded || state.comparisonOpen) {
        setState({
          ...(state.mobileSheetExpanded ? { mobileSheetExpanded: false } : {}),
          ...(state.comparisonOpen ? { comparisonOpen: false } : {}),
        });
      }
    }
    refreshControlPanel();
  }

  let layout = getLayout();

  function handleLayoutChange(): void {
    // Paper is often narrower than the window, but printing must not change
    // the panels. The screen reports its own layout again afterwards.
    if (window.matchMedia("print").matches || layout === getLayout()) return;
    layout = getLayout();
    // Skip controls that were already hidden or removed before the resize.
    const lost = lastFocused;
    const wasShown = lost?.isConnected && !lost.closest("[hidden]");
    reconcileMobileSheetsOnResize();
    const active = document.activeElement;
    if (!lost || !wasShown) return;
    if (active !== document.body && active !== lost) return;
    // Moving the search box drops its focus, though it stays on screen.
    if (isShown(lost)) lost.focus({ preventScroll: true });
    else focusShownPanel(lost);
  }

  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    for (const query of ["(max-width: 768px)", COMPACT_QUERY]) {
      window
        .matchMedia(query)
        .addEventListener?.("change", handleLayoutChange);
    }
    // Browsers drop focus from a control that a resize hides before reporting
    // the resize, so remember it unless the user moved focus away themselves.
    document.addEventListener("focusin", ({ target }) => {
      lastFocused = target as HTMLElement;
    });
    document.addEventListener("focusout", () => {
      const dropped = document.activeElement === document.body;
      if (dropped && lastFocused && isShown(lastFocused)) lastFocused = null;
    });
  }
  syncSearchPlacement();

  function cancelMapPick(): void {
    if (state.interactionMode === "inspect") return;
    setState({ interactionMode: "inspect" });
    mapController.setInteractionMode("inspect");
    refreshControlPanel();
  }

  function refreshMapPickBanner(): void {
    const active = state.interactionMode !== "inspect";
    mapPickBanner.hidden = !active;
    if (!active) return;

    mapPickBanner.classList.toggle(
      "map-pick-banner--b",
      state.interactionMode === "drop_b",
    );
    const target = !state.coupleMode
      ? "your workplace"
      : state.interactionMode === "drop_b"
        ? "Workplace B"
        : "Workplace A";
    // The banner's own Cancel button is enough on a touchscreen.
    mapPickText.textContent = window.matchMedia?.("(pointer: coarse)").matches
      ? `Tap anywhere on the map to set ${target}`
      : `Click anywhere on the map to set ${target} \u00b7 Esc to cancel`;
  }

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (state.interactionMode !== "inspect") {
        cancelMapPick();
        return;
      }
      if (state.selectedHexId !== null) {
        if (state.mobileSheetExpanded && isCompactViewport()) {
          toggleMobileFiltersSheet();
          return;
        }
        closeInspector();
      }
    }
  });

  function clearUnmatchedSelectedHex(): void {
    if (
      state.loading ||
      state.selectedHexId === null ||
      state.cells.some((cell) => cell.h3Index === state.selectedHexId)
    ) {
      return;
    }
    pendingSelectionFocus = null;
    setState({ selectedHexId: null, explanation: null });
    mapController.setSelectedHex(null);
    mapController.setRouteOverlay(null);
    inspectorCard.hide();
  }

  function pruneUnmatchedComparedHexes(): void {
    if (
      state.loading ||
      !hasValidIsochrone ||
      isochroneRevision !== revision ||
      state.routingError !== undefined ||
      state.comparedHexIds.length === 0
    ) {
      return;
    }
    const available = new Set(state.cells.map((cell) => cell.h3Index));
    const retained = state.comparedHexIds.filter((id) => available.has(id));
    if (retained.length === state.comparedHexIds.length) {
      return;
    }
    keepComparedHexes(retained);
  }

  /** Drop details nothing shows now, so that they are asked for again later. */
  function keepComparedHexes(comparedHexIds: readonly string[]): void {
    const needed = getComparedHexIds(comparedHexIds);
    for (const id of comparedExplanationRevisions.keys()) {
      if (!needed.includes(id)) comparedExplanationRevisions.delete(id);
    }
    const kept = Object.entries(state.comparedExplanations).filter(([id]) =>
      needed.includes(id),
    );
    setState({ comparedHexIds, comparedExplanations: Object.fromEntries(kept) });
    if (countCompared() === 0) setState({ comparisonOpen: false });
    refreshOpenInspector();
  }

  function removeComparedHex(h3Index: string): void {
    if (!state.comparedHexIds.includes(h3Index)) {
      return;
    }
    keepComparedHexes(state.comparedHexIds.filter((id) => id !== h3Index));
    refreshControlPanel();
  }

  function toggleComparedHex(h3Index: string): void {
    if (state.comparedHexIds.includes(h3Index)) {
      removeComparedHex(h3Index);
      return;
    }
    if (state.comparedHexIds.length >= MAX_COMPARED_HEXES) {
      return;
    }
    const prevCount = state.comparedHexIds.length;
    const nextIds = [...state.comparedHexIds, h3Index];
    const nextExplanations: Record<string, HexExplanation> = {
      ...state.comparedExplanations,
    };
    const reuseActive =
      state.selectedHexId === h3Index &&
      state.explanation !== null &&
      selectedExplanationRevision === revision;
    if (reuseActive && state.explanation) {
      nextExplanations[h3Index] = state.explanation;
      comparedExplanationRevisions.set(h3Index, revision);
    }
    const shouldAutoOpen =
      prevCount === 1 && nextIds.length === 2 && !isMobileViewport();
    if (shouldAutoOpen) {
      shortlistPanel.collapse();
      coverageBadge.closePopover();
      tflStatusControl.closePopover();
    }
    setState({
      comparedHexIds: nextIds,
      comparedExplanations: nextExplanations,
      ...(shouldAutoOpen
        ? { comparisonOpen: true, mobileSheetExpanded: false }
        : {}),
    });
    refreshOpenInspector();
    refreshControlPanel();
    if (!reuseActive || shouldAutoOpen) {
      void refreshComparedExplanations();
    }
  }

  /** Explain every compared area before the slower quick trip searches. */
  async function refreshComparedExplanations(): Promise<void> {
    await explainComparedAreas();
    void refreshQuickTrips();
  }

  async function explainComparedAreas(): Promise<void> {
    if (
      state.loading ||
      isochroneRevision !== revision ||
      activeSelectedExplainSeq !== null ||
      getComparedHexIds().length === 0 ||
      !state.resolvedPinA
    ) {
      return;
    }
    const seq = ++comparisonExplainSeq;
    const currentRevision = revision;
    const routeRequest = getRouteRequest();

    const hexIds = getComparedHexIds();
    for (const h3Index of hexIds) {
      if (seq !== comparisonExplainSeq || currentRevision !== revision) {
        return;
      }
      if (!getComparedHexIds().includes(h3Index)) {
        continue;
      }
      if (comparedExplanationRevisions.get(h3Index) === currentRevision) {
        continue;
      }
      // Defer bus-only pins until background bus loading completes.
      if (
        state.busesLoading &&
        !state.cells.some((cell) => cell.h3Index === h3Index)
      ) {
        continue;
      }
      if (
        state.selectedHexId === h3Index &&
        state.explanation !== null &&
        selectedExplanationRevision === currentRevision
      ) {
        comparedExplanationRevisions.set(h3Index, currentRevision);
        setState({
          comparedExplanations: {
            ...state.comparedExplanations,
            [h3Index]: state.explanation,
          },
        });
        refreshComparisonPanel();
        continue;
      }
      try {
        const explanation = await workerClient.explainHex({
          h3Index,
          ...routeRequest,
          quickTripPlaces: state.quickTripPlaces,
        });
        if (seq !== comparisonExplainSeq || currentRevision !== revision) {
          return;
        }
        if (!getComparedHexIds().includes(h3Index)) {
          continue;
        }
        comparedExplanationRevisions.set(h3Index, currentRevision);
        setState({
          comparedExplanations: {
            ...state.comparedExplanations,
            [h3Index]: explanation,
          },
        });
        refreshComparisonPanel();
      } catch (error) {
        if (
          seq !== comparisonExplainSeq ||
          currentRevision !== revision ||
          error instanceof SupersededRequestError
        ) {
          return;
        }
        // Remove invalid or unexplorable hexes cleanly without disrupting valid pins.
        removeComparedHex(h3Index);
        // Keep a flat there, but stop it waiting for details.
        if (getComparedHexIds().includes(h3Index)) {
          comparedExplanationRevisions.set(h3Index, currentRevision);
          refreshComparisonPanel();
        }
      }
    }
  }

  function setState(patch: Partial<AppState>): void {
    if (patch.explanation === null) {
      selectedExplanationRevision = null;
    }
    const opened =
      (patch.explanation &&
        patch.explanation.h3Index !== state.explanation?.h3Index) ||
      (patch.comparisonOpen && !state.comparisonOpen);
    state = { ...state, ...patch };
    // Compare home and each area only when both use the same settings.
    if ("cells" in patch) state = { ...state, homeDetails: undefined };
    // Never show a price for settings or a map that have since changed.
    if (
      ["cells", "officeDays", "railcard", "parkingGbp"].some(
        (key) => key in patch,
      )
    ) {
      travelSeq += 1;
      state = { ...state, areaTravel: patch.areaTravel };
    }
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
    if (URL_SYNCED_KEYS.some((key) => key in patch)) {
      writeUrlState(state);
    }
    if (opened) void refreshHome();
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
      extrasLoading &&
      (state.overlayMode === "crime" ||
        state.overlayMode === "total" ||
        state.maxCrimePer1k !== null ||
        Object.values(state.areaLimits).some((limit) => limit !== undefined))
    );
  }

  function changeOverlay(overlayMode: MapOverlayMode): void {
    setState({ overlayMode });
    mapController.setOverlayMode(overlayMode);
    // The map may need to clear, or come back, until the figures arrive.
    if (extrasLoading) refreshVisualLayers();
    else refreshControlPanel();
    void refreshTotals();
  }

  /**
   * Read what decides each area's route, so that its time, details and price
   * all use the same one.
   */
  function getRouteRequest(): Required<AreaRoutesRequest> {
    return {
      mode: state.mode,
      trip: state.trip,
      pinA: state.pinA,
      pinB: state.coupleMode ? state.pinB : null,
      morningArriveMins: state.morningArriveMins,
      eveningDepartMins: state.eveningDepartMins,
      accessMode: state.accessMode,
      maxAccessMins: state.maxAccessMins,
      maxChanges: state.maxChanges,
      includeBuses: state.includeBuses,
      includeHighSpeed: state.includeHighSpeed,
    };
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
      costChart.shown ||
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
    refreshVisualLayers("totals");
  }

  function refreshCoverageBadge(): void {
    const suppressed =
      state.interactionMode !== "inspect" || state.selectedHexId !== null;
    coverageBadge.update(state.engineSource, state.snapshotModes, suppressed);
  }

  function refreshTflStatusControl(): void {
    const suppressed = state.interactionMode !== "inspect";
    tflStatusControl.update(liveTflStatus, suppressed);
  }

  function refreshShortlistPanel(): void {
    // Its rows, ranking and exports all show crime.
    const pending = extrasLoading || areasPending();
    shortlistPanel.update({
      cells: pending ? [] : state.cells,
      mode: state.mode,
      maxCutoffMins: state.maxCutoffMins,
      maxChanges: state.maxChanges,
      maxRentGbp:
        state.maxRentGbp >= MAX_RENT_UNCAPPED_GBP ? null : state.maxRentGbp,
      rentBedrooms: state.rentBedrooms,
      maxCrimePer1k: state.hasCrime ? state.maxCrimePer1k : null,
      hasCrime: state.hasCrime,
      allowedAreas,
      areaTotals,
      upTo: state.areaTravel?.upTo,
      findAreasIgnoringTotal: () =>
        findAllowedAreas(
          state.areaFigures,
          { ...state.areaLimits, maxTotal: undefined },
          state.schoolKey,
        ),
      totalsUnavailable: lacksTotals(state.areaFigures),
      parkingGbp: state.accessMode === "drive" ? state.parkingGbp : undefined,
      areaLimitsLabel: allowedAreas
        ? describeAreaLimits(
            state.areaFigures,
            state.areaLimits,
            state.schoolKey,
          )
        : undefined,
      sortBy: state.shortlistSort,
      weights: state.shortlistWeights,
      officeDays: state.officeDays,
      railcard: state.railcard,
      coupleMode: state.coupleMode,
      workplaceLabel: formatWorkplaceWithWalk(state.pinA),
      secondWorkplaceLabel: state.coupleMode
        ? formatWorkplaceWithWalk(state.pinB)
        : undefined,
      loading: state.loading || pending,
      selectedHexId: state.selectedHexId,
      inspectorOpen: !inspectorEl.hidden,
      mapPickActive: state.interactionMode !== "inspect",
    });
  }

  function refreshComparisonPanel(
    only?: "home" | "last-train" | "quickTrips",
  ): void {
    const mapPickActive = state.interactionMode !== "inspect";
    const visible = countCompared() > 0 && !mapPickActive;
    bannerHost.classList.toggle("app-shell--has-comparison", visible);
    const activeComparedExplanations: Record<string, HexExplanation> = {};
    const failedHexIds: string[] = [];
    for (const id of getComparedHexIds()) {
      const existing = state.comparedExplanations[id];
      if (comparedExplanationRevisions.get(id) !== isochroneRevision) continue;
      if (existing) activeComparedExplanations[id] = withCurrentPlaces(existing);
      else failedHexIds.push(id);
    }
    comparisonPanel.update({
      comparedHexIds: state.comparedHexIds,
      comparedExplanations: activeComparedExplanations,
      cells: state.cells,
      open: state.comparisonOpen && !mapPickActive,
      activeMode: state.mode,
      trip: state.trip,
      times: {
        morningArriveMins: state.morningArriveMins,
        eveningDepartMins: state.eveningDepartMins,
      },
      rentBedrooms: state.rentBedrooms,
      maxRentGbp: state.maxRentGbp,
      coupleMode: state.coupleMode,
      pinALabel: state.pinA.label,
      pinBLabel: state.pinB.label,
      selectedHexId: state.selectedHexId,
      inspectorOpen: !inspectorEl.hidden,
      detailsBehind: !inspectorEl.hidden && isCompactViewport(),
      mapPickActive,
      loading: state.loading,
      engineSource: state.engineSource,
      only,
      quickTripPlaces: state.quickTripPlaces,
      schoolKey: state.schoolKey,
      officeDays: state.officeDays,
      railcard: state.railcard,
      parkingGbp: state.parkingGbp,
      homeView: state,
      flats: flatStore.compared,
      failedHexIds,
    });
    void loadNearestPlaces();
  }

  function refreshFilterControls(): void {
    const summary = computeReachabilitySummary(
      state.cells,
      state.mode,
      state.maxCutoffMins,
      state.maxRentGbp,
      state.rentBedrooms,
      state.maxCrimePer1k,
      state.hasCrime,
      allowedAreas,
    );
    const loading = state.loading || areasPending() || awaitsExtras();
    controlPanel.update({ ...state, loading }, summary, totalsDrawn);
    controlPanel.flats?.update(flatStore);
  }

  /** Move focus to a panel on screen after hiding the one that held it. */
  function focusShownPanel(lost?: Element): void {
    const inFilters = lost?.closest(".control-panel, .mobile-chip--filters");
    for (const selector of [
      ...(inFilters ? [] : [".comparison-tray__close"]),
      ".control-panel__mobile-toggle",
      ".mobile-chip--filters",
      ".header-action-btn--saved",
    ]) {
      const button = bannerHost.querySelector<HTMLElement>(selector);
      if (button && isShown(button)) {
        button.focus({ preventScroll: true });
        return;
      }
    }
  }

  let resizedInFullScreen = false;

  /** Keep the chosen place and workplaces clear of a panel that opens. */
  function keepPlacesInView(resized = false): void {
    const { selectedHexId, pinA, pinB, coupleMode } = state;
    const comparing =
      state.comparisonOpen && state.interactionMode === "inspect";
    // Wait for the panel's figures, which set its final size.
    if (state.loading || (selectedHexId !== null && !getShownDetails())) return;
    // Leave the map alone while a full-screen comparison covers all of it, and
    // catch up with any resize afterwards.
    if (comparisonEl.classList.contains("comparison-panel--full")) {
      resizedInFullScreen ||= resized;
      return;
    }
    resized ||= resizedInFullScreen;
    resizedInFullScreen = false;
    const front = comparing
      ? "comparison"
      : state.mobileSheetExpanded
        ? "filters"
        : selectedHexId;
    const chosen = destination;
    destination = null;
    const opened = front !== frontPanel || chosen !== null;
    if (!opened && !resized) return;
    frontPanel = front;
    if (!isCompactViewport() || (selectedHexId === null && !comparing)) return;
    const folded = front !== "filters";
    const filters = panelEl.getBoundingClientRect();
    const tray = comparisonEl.querySelector(".comparison-tray")!;
    const area = chosen ?? (selectedHexId && cellToLatLng(selectedHexId));
    const areas = area ? [area] : [];
    // Zooming out for a workplace would undo the zoom to a chosen place.
    const pins = chosen ? [] : coupleMode ? [pinA, pinB] : [pinA];
    const workplaces = pins.map(({ lat, lng }) => [lat, lng] as const);
    mapController.keepInView(
      opened ? areas : [],
      // Leave the map alone if the user had moved it away from the area.
      opened ? workplaces : [...areas, ...workplaces],
      {
        top: folded ? filters.bottom : 0,
        left: folded ? 0 : filters.right,
        right:
          front === selectedHexId
            ? innerWidth - inspectorEl.getBoundingClientRect().left
            : 0,
        bottom: comparing
          ? innerHeight - tray.getBoundingClientRect().top
          : 0,
      },
    );
  }

  /**
   * Redraw the panels. When only the totals for every area have changed, leave
   * out the comparison, which does not use them, as redrawing closes its menus.
   */
  function refreshControlPanel(only?: "totals"): void {
    const focused = document.activeElement;
    refreshFilterControls();
    bannerHost.classList.toggle(
      "app-shell--inspector-open",
      state.selectedHexId !== null,
    );
    bannerHost.classList.toggle(
      "app-shell--panel-open",
      state.selectedHexId !== null ||
        (state.comparisonOpen && state.interactionMode === "inspect"),
    );
    if (state.selectedHexId === null) inspectorCard.resetHeight();
    refreshCoverageBadge();
    refreshTflStatusControl();
    locationSearch.updateContext({ coupleMode: state.coupleMode });
    refreshShortlistPanel();
    if (only !== "totals") refreshComparisonPanel();
    refreshMapPickBanner();
    refreshMobileChrome();
    const active = document.activeElement;
    if (
      isCompactViewport() &&
      focused &&
      !isShown(focused) &&
      (active === document.body || active === focused)
    ) {
      focusShownPanel(focused);
    }
  }

  function refreshVisualLayers(only?: "totals"): void {
    window.clearTimeout(oldTotalsTimer);
    oldTotalsTimer = undefined;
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
    });
    totalsDrawn = areaTotals !== null;
    mapController.setHexData(hexes);
    costChart.update({ ...state, hexes });
    refreshControlPanel(only);
  }

  /** List every area shown, because a new request replaces the last one. */
  function getDetailedHexIds(): readonly string[] {
    return [
      ...(state.explanation ? [state.explanation.h3Index] : []),
      ...(state.comparisonOpen ? getComparedHexIds() : []),
    ];
  }

  function getLastTrainSearch(): LastTrainSearch {
    const { accessMode, maxAccessMins, maxChanges, includeHighSpeed } = state;
    return { pin: state.pinA, accessMode, maxAccessMins, maxChanges, includeHighSpeed };
  }

  /** Tie an answer to its settings, so that an old one is never shown. */
  function getLastTrainKey(h3Index: string): string {
    return JSON.stringify([h3Index, state.walkSpeed, getLastTrainSearch()]);
  }

  /** Find these areas' last trains home, without redrawing the rest. */
  async function loadLastTrains(): Promise<void> {
    const ids = getDetailedHexIds().filter(
      (id) => !lastTrains.has(getLastTrainKey(id)),
    );
    const keys = ids.map(getLastTrainKey);
    const request = keys.join();
    if (!hasLateTrains || !request || request === lastTrainsRequest) return;
    lastTrainsRequest = request;
    try {
      workerClient.setWalkSpeed(state.walkSpeed);
      const found = await workerClient.lastTrains(ids, getLastTrainSearch());
      lastTrainsRequest = "";
      // Drop it if the settings changed meanwhile, as the redraw asks again.
      if (getLastTrainKey(ids[0]!) !== keys[0]) return;
      ids.forEach((id, index) => lastTrains.set(keys[index]!, found[id]));
    } catch (error) {
      // Leave the time out, and ask again the next time a panel is drawn.
      if (!(error instanceof SupersededRequestError)) lastTrainsRequest = "";
      return;
    }
    inspectorCard.showLastTrain();
    if (state.comparisonOpen) refreshComparisonPanel("last-train");
  }

  /** Name the places near these areas, without redrawing what is on screen. */
  async function loadNearestPlaces(): Promise<void> {
    void loadLastTrains();
    const ids = getDetailedHexIds().filter((id) => !nearestPlaces.has(id));
    const request = ids.join();
    if (!hasPlaces || !request || request === placesRequest) return;
    placesRequest = request;
    try {
      const places = await workerClient.nearestPlaces(ids);
      for (const id of ids) nearestPlaces.set(id, places[id] ?? {});
      placesRequest = "";
    } catch (error) {
      // Keep the plain figures, and ask again the next time a panel is drawn.
      if (!(error instanceof SupersededRequestError)) placesRequest = "";
      return;
    }
    inspectorCard.showPlaces();
    comparisonPanel.showPlaces();
  }

  /** Name what the open area's times depend on, whichever time is chosen. */
  function getByTimeKey(): string {
    const { selectedHexId, walkSpeed, busesReady } = state;
    const anyTime = { mode: 0, morningArriveMins: 0, eveningDepartMins: 0 };
    const request = { ...getRouteRequest(), ...anyTime };
    return JSON.stringify([selectedHexId, walkSpeed, busesReady, request]);
  }

  /** Chart the open area's commute at other times, once its details show. */
  async function loadCommuteByTime(): Promise<void> {
    const key = getByTimeKey();
    const isOld = selectedExplanationRevision !== revision;
    if (state.engineSource === "demo" || isOld || key === byTime?.key) return;
    byTime = { key };
    // After a failure, leave the chart out, as the details work without it.
    const times = await workerClient
      .commuteByTime(state.selectedHexId!, getRouteRequest())
      .catch((error) => (error instanceof SupersededRequestError ? undefined : null));
    if (times === undefined) return;
    byTime = { key, times };
    if (!inspectorCard.holdRedraw(refreshOpenInspector)) showCommuteByTime();
  }

  function showCommuteByTime(): void {
    const times = byTime?.key === getByTimeKey() ? byTime.times : undefined;
    inspectorCard.setCommuteByTime(state.engineSource === "demo" ? null : times);
  }

  /** Return an open area's details, or what the map knows until they arrive. */
  function getShownDetails(): HexExplanation | null {
    if (state.explanation) return withCurrentPlaces(state.explanation);
    return earlyDetails?.seq === activeSelectedExplainSeq &&
      earlyDetails?.details.h3Index === state.selectedHexId
      ? earlyDetails!.details
      : null;
  }

  function refreshOpenInspector(): void {
    const details = getShownDetails();
    if (!details || !state.resolvedPinA) {
      return;
    }
    // Look up the details again afterwards, as another area can open first.
    if (inspectorCard.holdRedraw(refreshOpenInspector)) return;
    inspectorCard.setSchoolKey(state.schoolKey);
    inspectorCard.setTravelOptions(state);
    inspectorCard.setHome(state);
    showCommuteByTime();
    flatsHere.update(flatStore, details.h3Index);
    inspectorCard.render(
      details,
      state.mode,
      state.trip,
      state.resolvedPinA,
      state.resolvedPinB,
      state.engineSource,
      {
        morningArriveMins: state.morningArriveMins,
        eveningDepartMins: state.eveningDepartMins,
      },
      state.rentBedrooms,
      {
        pinned: state.comparedHexIds.includes(details.h3Index),
        count: state.comparedHexIds.length,
        max: MAX_COMPARED_HEXES,
      },
      state.maxRentGbp,
      liveTflStatus?.byLine,
    );
    void loadNearestPlaces();
    void loadCommuteByTime();
  }

  /** Switch between Scheduled, P50 and P90, keeping open details in place. */
  function changeMode(mode: ReliabilityMode): void {
    if (mode === state.mode) return;
    setState({ mode });
    inspectorCard.setMode(mode);
    // Areas already hold all three times, but the best route can differ.
    void recomputeIsochrone({ silent: hasValidIsochrone });
  }

  async function recomputeIsochrone(options?: {
    readonly silent?: boolean;
    readonly preservePendingFocus?: boolean;
  }): Promise<void> {
    if (!routingReady) {
      refreshControlPanel();
      return;
    }
    const silent = options?.silent === true;
    if (!silent && options?.preservePendingFocus !== true) {
      pendingSelectionFocus = null;
    }
    const current = ++revision;
    homeRequest = "";
    // The worker drops an unfinished chart for a new map, so ask again.
    if (byTime?.times === undefined) byTime = undefined;
    isochroneInFlight = true;
    comparisonExplainSeq += 1;
    // Keep the selected area open, so that someone can go on typing in it, but
    // not another area that was about to make way for it.
    if (silent && !inspectorCard.shows(state.selectedHexId)) {
      inspectorCard.hide();
    }
    activeSelectedExplainSeq = null;
    if (silent) {
      refreshControlPanel();
    } else {
      hasValidIsochrone = false;
      comparedExplanationRevisions.clear();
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
      mapController.setSelectedHex(null);
      mapController.setRouteOverlay(null);
      inspectorCard.hide();
      refreshVisualLayers();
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
        silent && current === revision ? await loadAreaTravel() : undefined;

      if (current !== revision) return;
      isochroneInFlight = false;
      isochroneRevision = current;
      hasValidIsochrone = true;
      const { accessMode, maxAccessMins } = state;
      lastAccess = { accessMode, maxAccessMins };
      if (accessMode === "drive") setState({ drivesReady: true });
      comparedExplanationRevisions.clear();
      const explanationStale =
        state.explanation !== null && selectedExplanationRevision !== current;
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
        ...(explanationStale ? { explanation: null } : {}),
        loading: false,
        routingError: undefined,
      });
      if (explanationStale) {
        mapController.setRouteOverlay(null);
        // Opening the area again below replaces its details in place.
        if (!result.cells.some((cell) => cell.h3Index === state.selectedHexId)) {
          inspectorCard.hide();
        }
      }
      locationSearch.updateContext({
        coupleMode: state.coupleMode,
        localPlaces: buildLocalPlaces(result.cells),
      });

      if (!(state.busesLoading && state.includeBuses)) {
        pruneUnmatchedComparedHexes();
      }

      refreshVisualLayers();

      let explainingSelected = false;
      if (state.selectedHexId) {
        if (state.cells.some((cell) => cell.h3Index === state.selectedHexId)) {
          explainingSelected = true;
          const deferredFocusOptions =
            pendingSelectionFocus?.hexId === state.selectedHexId
              ? pendingSelectionFocus.options
              : undefined;
          pendingSelectionFocus = null;
          void selectHex(state.selectedHexId, deferredFocusOptions);
        } else if (!(state.busesLoading && state.includeBuses)) {
          pendingSelectionFocus = null;
          setState({ selectedHexId: null, explanation: null });
          mapController.setSelectedHex(null);
          mapController.setRouteOverlay(null);
          inspectorCard.hide();
          refreshControlPanel();
        }
      } else {
        pendingSelectionFocus = null;
      }
      if (!explainingSelected) {
        void refreshComparedExplanations();
      }
      // Ask last, so an open area's details do not wait for these.
      void refreshTotals();
      void refreshHome();
    } catch (error) {
      if (current !== revision || error instanceof SupersededRequestError)
        return;
      if (state.accessMode === "drive" && !state.drivesReady) {
        setState({ ...lastAccess, drivesFailed: true });
        return recomputeIsochrone({ preservePendingFocus: true });
      }
      isochroneInFlight = false;
      hasValidIsochrone = false;
      pendingSelectionFocus = null;
      const preserveSelectedHex = state.busesLoading && state.includeBuses;
      setState({
        loading: false,
        ...(preserveSelectedHex ? {} : { selectedHexId: null }),
        explanation: null,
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
      mapController.setSelectedHex(null);
      mapController.setRouteOverlay(null);
      inspectorCard.hide();
      // Areas from before a failed change of view still need its colours.
      refreshVisualLayers();
    } finally {
      if (current === revision) {
        isochroneInFlight = false;
      }
    }
  }

  function isFocusEligible(
    originContainer: HTMLElement,
    fallbackTrigger?: HTMLElement,
  ): boolean {
    const activeEl = document.activeElement;
    return (
      activeEl === null ||
      activeEl === document.body ||
      originContainer.contains(activeEl) ||
      (fallbackTrigger !== undefined && activeEl === fallbackTrigger)
    );
  }

  function restoreFocusAfterComparisonHidden(): void {
    if (!inspectorEl.hidden) {
      const compareBtn = inspectorEl.querySelector<HTMLButtonElement>(
        ".inspector-card__compare",
      );
      if (compareBtn && !compareBtn.disabled) {
        compareBtn.focus();
        return;
      }
      const closeBtn = inspectorEl.querySelector<HTMLButtonElement>(
        ".inspector-card__close",
      );
      if (closeBtn) {
        closeBtn.focus();
        return;
      }
    }
    if (isMobileViewport()) {
      if (!mobileCompareChip.hidden) {
        mobileCompareChip.focus();
      } else {
        mobileFiltersChip.focus();
      }
      return;
    }
    if (!shortlistEl.hidden) {
      const shortlistToggle = shortlistEl.querySelector<HTMLButtonElement>(
        ".shortlist-toggle",
      );
      if (shortlistToggle) {
        shortlistToggle.focus();
        return;
      }
    }
    const panelButton = panelEl.querySelector<HTMLButtonElement>(
      "button:not([disabled])",
    );
    panelButton?.focus();
  }

  function focusInspectorCloseIfEligible(
    options: SelectHexOptions | undefined,
    shortlistFocusEligible: boolean,
    comparisonFocusEligible: boolean,
  ): void {
    const shouldFocusFromShortlist =
      options?.focusInspectorOnNarrow &&
      shortlistFocusEligible &&
      (isMobileViewport() || getComputedStyle(shortlistEl).display === "none");
    const shouldFocusFromComparison =
      options?.focusInspectorClose && comparisonFocusEligible;
    if (shouldFocusFromShortlist || shouldFocusFromComparison) {
      const closeBtn = inspectorEl.querySelector<HTMLButtonElement>(
        ".inspector-card__close",
      );
      closeBtn?.focus();
    }
  }

  /** Draw the area being opened, and move the focus to it if it should. */
  function showOpenedArea(options: SelectHexOptions | undefined): void {
    refreshOpenInspector();
    const shortlistFocusEligible = isFocusEligible(
      shortlistEl,
      mobileShortlistChip,
    );
    const comparisonFocusEligible = isFocusEligible(
      comparisonEl,
      mobileCompareChip,
    );
    refreshShortlistPanel();
    refreshComparisonPanel();
    refreshMobileChrome();
    focusInspectorCloseIfEligible(
      options,
      shortlistFocusEligible,
      comparisonFocusEligible,
    );
  }

  async function selectHex(
    h3Index: string,
    options?: SelectHexOptions,
  ): Promise<void> {
    if (state.loading || !state.cells.some((cell) => cell.h3Index === h3Index))
      return;
    pendingSelectionFocus =
      options?.focusInspectorOnNarrow || options?.focusInspectorClose
        ? { hexId: h3Index, options }
        : null;
    // Recompute instead of explaining against stale cells when a silent refresh is pending or failed.
    if (isochroneRevision !== revision) {
      setState({
        selectedHexId: h3Index,
        explanation: null,
      });
      mapController.setSelectedHex(h3Index);
      mapController.setRouteOverlay(null);
      inspectorCard.hide();
      if (isochroneInFlight) {
        refreshControlPanel();
      } else {
        void recomputeIsochrone({ preservePendingFocus: true });
      }
      return;
    }
    const current = revision;
    const { resolvedPinA, quickTripPlaces } = state;
    const routeRequest = getRouteRequest();
    if (!resolvedPinA) {
      pendingSelectionFocus = null;
      return;
    }

    const cachedCompared =
      comparedExplanationRevisions.get(h3Index) === current
        ? state.comparedExplanations[h3Index]
        : undefined;
    if (cachedCompared) {
      pendingSelectionFocus = null;
      selectedExplainSeq += 1;
      activeSelectedExplainSeq = null;
      selectedExplanationRevision = current;
      mapController.setSelectedHex(h3Index);
      setState({
        selectedHexId: h3Index,
        explanation: cachedCompared,
        routingError: undefined,
      });
      mapController.setRouteOverlay(cachedCompared);
      refreshOpenInspector();
      const shortlistFocusEligible = isFocusEligible(
        shortlistEl,
        mobileShortlistChip,
      );
      const comparisonFocusEligible = isFocusEligible(
        comparisonEl,
        mobileCompareChip,
      );
      refreshControlPanel();
      focusInspectorCloseIfEligible(
        options,
        shortlistFocusEligible,
        comparisonFocusEligible,
      );
      void refreshComparedExplanations();
      return;
    }

    comparisonExplainSeq += 1;
    const explainSeq = ++selectedExplainSeq;
    activeSelectedExplainSeq = explainSeq;
    mapController.setSelectedHex(h3Index);
    setState({
      selectedHexId: h3Index,
      explanation: null,
      routingError: undefined,
    });
    mapController.setRouteOverlay(null);
    refreshControlPanel();
    // Leave the last area's details up until then, instead of a flash. Its
    // name stays with its figures.
    setTimeout(() => {
      if (
        activeSelectedExplainSeq !== explainSeq ||
        state.selectedHexId !== h3Index
      ) {
        return;
      }
      const cell = state.cells.find((cell) => cell.h3Index === h3Index)!;
      earlyDetails = {
        seq: explainSeq,
        details: {
          ...cell,
          // Only the worker knows the route behind these times.
          bestStationName: undefined,
          walkMins: undefined,
          legs: [],
          degradationDriver: "",
          reliabilityNotice: "",
          loading: true,
        },
      };
      showOpenedArea(options);
    }, EARLY_DETAILS_MS);

    try {
      const explanation = await workerClient.explainHex({
        h3Index,
        ...routeRequest,
        quickTripPlaces,
      });
      if (current !== revision || state.selectedHexId !== h3Index) return;
      pendingSelectionFocus = null;
      if (activeSelectedExplainSeq === explainSeq) {
        activeSelectedExplainSeq = null;
      }
      selectedExplanationRevision = current;
      const inCompared = getComparedHexIds().includes(h3Index);
      if (inCompared) {
        comparedExplanationRevisions.set(h3Index, current);
      }
      setState({
        explanation,
        ...(inCompared
          ? {
              comparedExplanations: {
                ...state.comparedExplanations,
                [h3Index]: explanation,
              },
            }
          : {}),
      });
      mapController.setRouteOverlay(explanation);
      showOpenedArea(options);
      void refreshComparedExplanations();
    } catch (error) {
      if (
        current !== revision ||
        state.selectedHexId !== h3Index ||
        error instanceof SupersededRequestError
      )
        return;
      pendingSelectionFocus = null;
      if (activeSelectedExplainSeq === explainSeq) {
        activeSelectedExplainSeq = null;
      }
      setState({
        selectedHexId: null,
        explanation: null,
        routingError:
          error instanceof Error ? error.message : "Route details unavailable.",
      });
      mapController.setSelectedHex(null);
      mapController.setRouteOverlay(null);
      inspectorCard.hide();
      refreshControlPanel();
      void refreshComparedExplanations();
    } finally {
      if (activeSelectedExplainSeq === explainSeq) {
        activeSelectedExplainSeq = null;
        if (state.selectedHexId !== h3Index) {
          void refreshComparedExplanations();
        }
      }
    }
  }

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
    hasPlaces = Boolean(extras.hasPlaces);
    hasLateTrains = Boolean(extras.hasLateTrains);
    const hasCycles = extras.hasCycles ?? state.hasCycles;
    const hasCrime = extras.hasCrime ?? state.hasCrime;
    const areaFigures = extras.areaFigures ?? null;
    const { overlayMode, shortlistSort } = lacksTotals(areaFigures)
      ? withoutTotals(state)
      : state;
    const coercedOverlayMode: MapOverlayMode =
      !hasCrime && overlayMode === "crime" ? "commute" : overlayMode;
    const coercedMaxCrimePer1k: number | null = !hasCrime
      ? null
      : state.maxCrimePer1k;
    const coercedShortlistWeights: ShortlistWeights =
      !hasCrime &&
      getShortlistWeightPresetId(state.shortlistWeights) === "safety"
        ? DEFAULT_SHORTLIST_WEIGHTS
        : state.shortlistWeights;
    const overlayChanged = coercedOverlayMode !== state.overlayMode;
    setState({
      hasCycles,
      hasCrime,
      areaFigures,
      ...chooseAccess(state, { hasCycles, hasDrives: state.hasDrives }),
      overlayMode: coercedOverlayMode,
      maxCrimePer1k: coercedMaxCrimePer1k,
      shortlistSort,
      shortlistWeights: coercedShortlistWeights,
    });
    if (overlayChanged) mapController.setOverlayMode(coercedOverlayMode);
  }

  workerClient.onExtrasReady((extras, crimeRates) => {
    if (!extras) {
      // The demo's times are made up, so show no real disruptions beside them.
      tflStatusPoller.dispose();
      liveTflStatus = null;
      mapController.setLiveStatuses(null);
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
        tflStatusPoller.start();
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
    }
  }

  new WelcomeGuide(bannerHost, (example) => {
    shortlistPanel.collapse();
    applySavedSearch(example);
    if (example.opensTopAreas) {
      shortlistPanel.expand();
      // Move focus off About, which the open sheet covers on phones.
      document
        .querySelector<HTMLElement>(".shortlist-drawer__close")
        ?.focus();
    }
  });
  // Open shared links straight on the map they describe.
  if (!hasUrlState(window.location.search) && !hasSeenWelcome()) {
    openingScreen = new OpeningScreen(controlPanel, locationSearch, () => {
      openingScreen = undefined;
      syncSearchPlacement();
    });
  }

  void start();
}

bootstrap();
