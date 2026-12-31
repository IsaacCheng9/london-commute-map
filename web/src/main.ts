import "maplibre-gl/dist/maplibre-gl.css";
import "./styles.css";

import { createAreaDetails } from "./app/areaDetails";
import { createAreaFacts } from "./app/areaFacts";
import { createComparedAreas } from "./app/comparedAreas";
import { createFilters } from "./app/filters";
import { createHome } from "./app/home";
import { createMapPick } from "./app/mapPick";
import { createMapTotals } from "./app/mapTotals";
import { createMapView } from "./app/mapView";
import { withoutMissingFigures } from "./app/missingFigures";
import { createPhoneBar } from "./app/phoneBar";
import { createPlaceSearch } from "./app/placeSearch";
import { createSettings } from "./app/settings";
import { createQuickTrips } from "./app/quickTrips";
import { getRouteRequest } from "./app/routeRequest";
import { createStatusPills } from "./app/statusPills";
import { createSavedFlats } from "./app/savedFlats";
import { createSheets } from "./app/sheets";
import { createTopAreas } from "./app/topAreas";
import { onStateChange, setState, state } from "./app/store";
import { isCompactViewport, isShown } from "./app/viewport";
import { CURRENT_HOME_STORAGE_KEY, readCurrentHome } from "./state/currentHome";
import { FLATS_STORAGE_KEY } from "./state/flats";
import { hasUrlState } from "./state/urlState";
import { createSchoolOptions } from "./ui/schoolOptions";
import { setRideSource } from "./ui/trainFrequency";
import { createTravelMenus } from "./ui/travelMenus";
import { buildLocalPlaces } from "./ui/search";
import { WelcomeGuide, hasSeenWelcome } from "./ui/welcomeGuide";
import {
  DEFAULT_MAX_ACCESS_MINS,
  chooseAccess,
  type AccessChoice,
  type SnapshotExtras,
} from "./worker/types";
import {
  RouterWorkerClient,
  SupersededRequestError,
} from "./worker/workerClient";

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
  const bannerHost = mapEl.parentElement ?? document.body;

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
  // Whether the cycling, crime and neighbourhood files are still on their way.
  let extrasLoading = false;
  const workerClient = new RouterWorkerClient();
  setRideSource((...ride) => workerClient.timeRide(...ride));

  const mapView = createMapView({
    mapEl,
    panelEl,
    inspectorEl,
    comparisonEl,
    makeWayForDetails: () => sheets.makeWayForDetails(),
    selectHex: (h3Index) => areaDetails.selectHex(h3Index),
    hasShownDetails: () => areaDetails.getShownDetails() !== null,
    onPinDropped: (...pin) => mapPick.onPinDropped(...pin),
  });
  const { mapController, flyTo, keepPlacesInView } = mapView;

  const totals = createMapTotals({
    setState,
    workerClient,
    mapController,
    areExtrasLoading: () => extrasLoading,
    isChartShown: () => costChart.shown,
    updateChart: (view) => costChart.update(view),
    refreshControlPanel,
  });
  const { loadAreaTravel, refreshTotals, refreshVisualLayers } = totals;

  /** Which settings the areas on the map were worked out for. */
  const times = {
    get revision() {
      return revision;
    },
    get shownRevision() {
      return isochroneRevision;
    },
    isCurrent: () => isochroneRevision === revision,
    isRecomputing: () => isochroneInFlight,
    hasValidIsochrone: () => hasValidIsochrone,
  };
  const { setQuickTripPlaces, refreshQuickTrips } = createQuickTrips({
    setState,
    workerClient,
    times,
    refreshShownQuickTrips: () => areaDetails.updateDetails("quickTrips"),
    refreshFilterControls: () => refreshFilterControls(),
    refreshComparisonPanel: (only) =>
      comparedAreas.refreshComparisonPanel(only),
  });
  const areaFacts = createAreaFacts({
    workerClient,
    getComparedHexIds: () => comparedAreas.getComparedHexIds(),
    showPlaces: () => {
      areaDetails.updateDetails("places");
      comparedAreas.showPlaces();
    },
    showLastTrains: () => {
      areaDetails.updateDetails("last-train");
      if (state.comparisonOpen) refreshComparisonPanel("last-train");
    },
  });
  const { getPlaces, getLastTrain, loadNearestPlaces } = areaFacts;

  const settings = createSettings({
    setState,
    mapController,
    clearSearch: () => locationSearch.clear(),
    collapseTopAreas: () => shortlistPanel.collapse(),
    resetTopAreas: () => shortlistPanel.reset(),
    isRoutingReady: () => routingReady,
    areExtrasLoading: () => extrasLoading,
    hasValidIsochrone: () => hasValidIsochrone,
    hasAllowedAreas: () => totals.allowedAreas !== null,
    pauseExplaining: () => comparedAreas.pauseExplaining(),
    forgetDetails: () => comparedAreas.forgetDetails(),
    hideDetails: () => areaDetails.hideCard(),
    updateDetails: (only) => areaDetails.updateDetails(only),
    setQuickTripPlaces,
    toggleMobileFiltersSheet: () => sheets.toggleMobileFiltersSheet(),
    clearOldTotalsSoon: totals.clearOldTotalsSoon,
    refreshControlPanel,
    refreshVisualLayers,
    refreshTotals,
    recomputeIsochrone,
  });
  const { applySavedSearch, changeMode, changeOverlay } = settings;
  const { getSchoolKey, onSchoolChange, onTravelChange } = settings;

  const savedFlats = createSavedFlats({
    setState,
    searchForPlace: (...place) => placeSearch.searchForPlace(...place),
    getSearchedPlace: () => placeSearch.getSearchedPlace(),
    getShownDetails: () => areaDetails.getShownDetails(),
    countCompared: () => comparedAreas.countCompared(),
    setComparisonOpen: (open) => comparedAreas.setComparisonOpen(open),
    refreshComparedExplanations: () =>
      comparedAreas.refreshComparedExplanations(),
    focusShownPanel: () => sheets.focusShownPanel(),
    refreshControlPanel,
  });

  const { controlPanel, refreshFilterControls } = createFilters({
    panelEl,
    setState,
    settings,
    mapController,
    flyTo,
    savedFlats,
    totals,
    acceptWorkplace: (pin) => placeSearch.acceptWorkplace(pin),
    searchForPlace: (kind) => placeSearch.searchForPlace(kind),
    onToggleDropPin: (mode) => mapPick.onToggleDropPin(mode),
    setHome: (place) => home.setHome(place),
    showHome: () => home.showHome(),
    refreshHome: () => home.refreshHome(),
    setQuickTripPlaces,
    clearUnmatchedSelectedHex: () => areaDetails.clearUnmatchedSelectedHex(),
    pruneUnmatchedComparedHexes: () =>
      comparedAreas.pruneUnmatchedComparedHexes(),
    toggleMobileFiltersSheet: () => sheets.toggleMobileFiltersSheet(),
    closePopovers: () => statusPills.closePopovers(),
    refreshControlPanel,
    refreshOpenInspector: () => areaDetails.refreshOpenInspector(),
    refreshVisualLayers,
    refreshTotals,
    recomputeIsochrone,
  });

  const areaDetails = createAreaDetails({
    inspectorEl,
    shortlistEl,
    comparisonEl,
    setState,
    mapController,
    workerClient,
    times,
    recomputeIsochrone,
    comparedAreas: {
      getComparedHexIds: () => comparedAreas.getComparedHexIds(),
      getCurrentDetails: (h3Index) => comparedAreas.getCurrentDetails(h3Index),
      markCurrent: (h3Index) => comparedAreas.markCurrent(h3Index),
      pauseExplaining: () => comparedAreas.pauseExplaining(),
      refreshComparedExplanations: () =>
        comparedAreas.refreshComparedExplanations(),
      refreshComparisonPanel: () => comparedAreas.refreshComparisonPanel(),
      toggleComparedHex: (h3Index) => comparedAreas.toggleComparedHex(h3Index),
    },
    areaFacts,
    savedFlats,
    phoneBar: {
      focusChip: (chip) => phoneBar.focusChip(chip),
      isFocused: (chip) => phoneBar.isFocused(chip),
      isShown: () => phoneBar.isShown(),
    },
    schoolTrigger: createSchoolOptions(getSchoolKey, onSchoolChange),
    travelMenus: createTravelMenus(onTravelChange),
    changeMode,
    setHome: (place) => home.setHome(place),
    editHome: () => {
      sheets.showFilters();
      controlPanel.currentHome.focusCost();
    },
    getLineStatuses: () => statusPills.getLineStatuses(),
    focusShownPanel: () => sheets.focusShownPanel(),
    refreshControlPanel,
    refreshShortlistPanel: () => refreshShortlistPanel(),
    refreshMobileChrome: () => phoneBar.refreshMobileChrome(),
  });
  const { selectHex, closeInspector, dismissInspectorForMobileSheet } =
    areaDetails;

  const { shortlistPanel, costChart, refreshShortlistPanel } = createTopAreas({
    shortlistEl,
    inspectorEl,
    setState,
    mapController,
    flyTo,
    controlPanel,
    focusChip: (chip) => phoneBar.focusChip(chip),
    totals,
    areExtrasLoading: () => extrasLoading,
    selectHex,
    dismissInspectorForMobileSheet,
    closePopovers: () => statusPills.closePopovers(),
    closeSheets: () => sheets.closeSheets(),
    refreshMobileChrome: () => phoneBar.refreshMobileChrome(),
    refreshControlPanel,
    refreshVisualLayers,
    refreshTotals,
  });

  const comparedAreas = createComparedAreas({
    bannerHost,
    panelEl,
    inspectorEl,
    shortlistEl,
    comparisonEl,
    setState,
    workerClient,
    mapController,
    flyTo,
    keepPlacesInView,
    controlPanel,
    shortlistPanel,
    focusChip: (chip) => phoneBar.focusChip(chip),
    savedFlats,
    shared: {
      schoolTrigger: createSchoolOptions(getSchoolKey, onSchoolChange),
      travelMenus: createTravelMenus(onTravelChange),
      getPlaces,
      getLastTrain,
    },
    times,
    selectHex,
    isOpeningArea: areaDetails.isOpening,
    hasCurrentDetails: areaDetails.hasCurrentDetails,
    dismissInspectorForMobileSheet,
    refreshOpenInspector: areaDetails.refreshOpenInspector,
    refreshQuickTrips,
    loadNearestPlaces,
    closePopovers: () => statusPills.closePopovers(),
    refreshControlPanel,
  });
  const {
    countCompared,
    setComparisonOpen,
    pruneUnmatchedComparedHexes,
    refreshComparedExplanations,
    refreshComparisonPanel,
  } = comparedAreas;

  const mapPick = createMapPick({
    bannerHost,
    setState,
    mapController,
    recomputeIsochrone,
    refreshControlPanel,
  });
  const { cancelMapPick, refreshMapPickBanner } = mapPick;

  const statusPills = createStatusPills({
    bannerHost,
    mapController,
    controlPanel,
    shortlistPanel,
    showLineStatuses: () => areaDetails.updateDetails("lines"),
    closeSheets: () => sheets.closeSheets(),
    dismissInspectorForMobileSheet,
    refreshControlPanel,
  });
  const { closePopovers, refreshStatusPills, topPillsHost } = statusPills;

  const handlePageHide = (event: PageTransitionEvent): void => {
    if (event.persisted) {
      return;
    }
    window.removeEventListener("pagehide", handlePageHide);
    controlPanel.dispose();
    shortlistPanel.dispose();
    comparedAreas.dispose();
    statusPills.dispose();
  };
  window.addEventListener("pagehide", handlePageHide);

  const phoneBar = createPhoneBar({
    bannerHost,
    topPillsHost,
    inspectorEl,
    setState,
    mapController,
    shortlistPanel,
    countCompared,
    toggleMobileFiltersSheet: () => sheets.toggleMobileFiltersSheet(),
    setComparisonOpen,
    changeMode,
    changeOverlay,
    syncSearchPlacement: () => placeSearch.syncSearchPlacement(),
    keepPlacesInView,
    refreshControlPanel,
  });
  const { refreshMobileChrome } = phoneBar;

  const placeSearch = createPlaceSearch({
    searchSlot: phoneBar.searchSlot,
    setState,
    mapController,
    flyTo,
    setDestination: mapView.setDestination,
    controlPanel,
    shortlistPanel,
    selectHex,
    setHome: (view) => setHome(view),
    savedFlats,
    setQuickTripPlaces,
    setComparisonOpen,
    toggleMobileFiltersSheet: () => sheets.toggleMobileFiltersSheet(),
    showFilters: () => sheets.showFilters(),
    recomputeIsochrone,
    refreshControlPanel,
  });
  const { locationSearch, syncSearchPlacement } = placeSearch;

  const home = createHome({
    setState,
    workerClient,
    controlPanel,
    times,
    showHomeInDetails: () => areaDetails.updateDetails("home"),
    refreshComparisonPanel,
  });
  const { setHome, useHome, refreshHome } = home;

  // Follow other tabs, so that editing home here cannot bring back an old one.
  window.addEventListener("storage", ({ key }) => {
    // The key is null when another tab clears everything.
    if (key === CURRENT_HOME_STORAGE_KEY || key === null) {
      useHome(readCurrentHome());
    }
    if (key === FLATS_STORAGE_KEY || key === null) {
      savedFlats.readAgain();
    }
  });

  const sheets = createSheets({
    bannerHost,
    panelEl,
    setState,
    controlPanel,
    shortlistPanel,
    phoneBar,
    checkAgain: mapView.checkAgain,
    closePopovers,
    countCompared,
    dismissInspectorForMobileSheet,
    refreshControlPanel,
  });
  const { focusShownPanel, toggleMobileFiltersSheet } = sheets;
  syncSearchPlacement();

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

  onStateChange((patch, previous) => {
    totals.update(patch);
    const opened =
      (patch.explanation &&
        patch.explanation.h3Index !== previous.explanation?.h3Index) ||
      (patch.comparisonOpen && !previous.comparisonOpen);
    if (opened) void refreshHome();
  });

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
    if (state.selectedHexId === null) areaDetails.resetHeight();
    refreshStatusPills();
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

  async function recomputeIsochrone(options?: {
    readonly silent?: boolean;
    readonly preservePendingFocus?: boolean;
  }): Promise<void> {
    if (!routingReady) {
      refreshControlPanel();
      return;
    }
    const silent = options?.silent === true;
    const current = ++revision;
    home.forgetRequest();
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
      areaDetails.hideSelected();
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
        ...(explanationStale ? { explanation: null } : {}),
        loading: false,
        routingError: undefined,
      });
      if (explanationStale) {
        areaDetails.hideOldDetails();
      }
      locationSearch.updateContext({
        coupleMode: state.coupleMode,
        localPlaces: buildLocalPlaces(result.cells),
      });

      if (!(state.busesLoading && state.includeBuses)) {
        pruneUnmatchedComparedHexes();
      }

      refreshVisualLayers();

      if (!areaDetails.reopenSelected()) {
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
      areaDetails.forgetPendingFocus();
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
      areaDetails.hideSelected();
      // Areas from before a failed change of view still need its colours.
      refreshVisualLayers();
    } finally {
      if (current === revision) {
        isochroneInFlight = false;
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
    areaDetails.clearUnmatchedSelectedHex();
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
    placeSearch.showOpeningScreen();
  }

  void start();
}

bootstrap();
