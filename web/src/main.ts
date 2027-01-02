import "maplibre-gl/dist/maplibre-gl.css";
import "./styles.css";

import { tryGetHexCenter } from "./shared/h3";
import { createAreaDetails } from "./app/areaDetails";
import { createAreaFacts } from "./app/areaFacts";
import { createBackSteps } from "./app/backSteps";
import { createComparedAreas } from "./app/comparedAreas";
import { createFilters } from "./app/filters";
import { createHome } from "./app/home";
import { createLooserLimits } from "./app/looserLimits";
import { createMapPick } from "./app/mapPick";
import { createMapTimes } from "./app/mapTimes";
import { createMapTotals } from "./app/mapTotals";
import { createMapView } from "./app/mapView";
import { createPhoneBar } from "./app/phoneBar";
import { createPlaceSearch } from "./app/placeSearch";
import { createQuickTrips } from "./app/quickTrips";
import { createSavedFlats } from "./app/savedFlats";
import { createSettings } from "./app/settings";
import { createSheets } from "./app/sheets";
import { createStartUp } from "./app/startUp";
import { createStatusPills } from "./app/statusPills";
import {
  isFirstVisit,
  isRestored,
  onStateChange,
  setState,
  setStateFromData,
  state,
  withoutRemembering,
} from "./app/store";
import { createTopAreas } from "./app/topAreas";
import { isCompactViewport, isOnePanelViewport, isShown } from "./app/viewport";
import { CURRENT_HOME_STORAGE_KEY, readCurrentHome } from "./state/currentHome";
import { FLATS_STORAGE_KEY } from "./state/flats";
import {
  QUICK_TRIPS_STORAGE_KEY,
  readQuickTripPlaces,
} from "./state/quickTripPlaces";
import { createMapKey } from "./ui/mapKey";
import { setRideSource } from "./ui/trainFrequency";
import { addWelcomeGuide } from "./ui/welcomeGuide";
import { RouterWorkerClient } from "./worker/workerClient";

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
  const mapKeyEl = document.createElement("aside");

  const workerClient = new RouterWorkerClient();
  setRideSource((...ride) => workerClient.timeRide(...ride));

  const mapView = createMapView({
    mapEl,
    panelEl,
    inspectorEl,
    shortlistEl,
    comparisonEl,
    mapKeyEl,
    makeWayForDetails: () => sheets.makeWayForDetails(),
    selectHex: (h3Index) => areaDetails.selectHex(h3Index),
    getShownDetails: () => areaDetails.getShownDetails(),
    onPinDropped: (...pin) => mapPick.onPinDropped(...pin),
  });
  const { mapController, flyTo, keepPlacesInView } = mapView;

  const totals = createMapTotals({
    setState: setStateFromData,
    workerClient,
    mapController,
    areExtrasLoading: () => startUp.areExtrasLoading(),
    isListOpen: () => shortlistPanel.isExpanded(),
    updateChart: (view) => shortlistPanel.updateChart(view),
    refreshControlPanel,
    refreshLimits: () => areaDetails.updateDetails("limits"),
  });
  const { refreshTotals, refreshVisualLayers } = totals;

  const times = createMapTimes({
    setState: setStateFromData,
    isRoutingReady: () => startUp.isRoutingReady(),
    workerClient,
    mapController,
    totals,
    areaDetails: {
      forgetPendingFocus: () => areaDetails.forgetPendingFocus(),
      hasCurrentDetails: () => areaDetails.hasCurrentDetails(),
      hideOldDetails: () => areaDetails.hideOldDetails(),
      hideSelected: () => areaDetails.hideSelected(),
      prepareForNewTimes: (options) => areaDetails.prepareForNewTimes(options),
      reopenSelected: () => areaDetails.reopenSelected(),
    },
    comparedAreas: {
      forgetDetails: () => comparedAreas.forgetDetails(),
      pauseExplaining: () => comparedAreas.pauseExplaining(),
      pruneUnmatchedComparedHexes: () =>
        comparedAreas.pruneUnmatchedComparedHexes(),
      refreshComparedExplanations: () =>
        comparedAreas.refreshComparedExplanations(),
    },
    updateSearchContext,
    forgetHomeRequest: () => home.forgetRequest(),
    refreshHome: () => home.refreshHome(),
    refreshControlPanel,
  });
  const { recomputeIsochrone } = times;
  const looserLimits = createLooserLimits({
    workerClient,
    times,
    totals,
    refreshControlPanel,
  });

  const { setQuickTripPlaces, refreshQuickTrips } = createQuickTrips({
    setState,
    workerClient,
    times,
    getComparedHexIds: () => comparedAreas.getComparedHexIds(),
    refreshShownQuickTrips: () => areaDetails.updateDetails("quickTrips"),
    refreshFilterControls: () => refreshFilterControls(),
    refreshComparisonPanel: () => comparedAreas.refreshComparisonPanel(),
  });
  const areaFacts = createAreaFacts({
    workerClient,
    times,
    getTabledHexIds: () => comparedAreas.getTabledHexIds(),
    showPlaces: () => {
      areaDetails.updateDetails("places");
      comparedAreas.showPlaces();
    },
    showLastTrains: () => {
      areaDetails.updateDetails("last-train");
      if (state.comparisonOpen) refreshComparisonPanel();
      else shortlistPanel.refreshTable();
    },
    showPeople: () => {
      areaDetails.updateDetails("people");
      if (state.comparisonOpen) refreshComparisonPanel();
      else shortlistPanel.refreshTable();
    },
    showBackups: () => {
      areaDetails.updateDetails("backups");
      // This asks about the table's next area too, unlike a plain redraw.
      if (comparedAreas.getTabledHexIds().length > 0) refreshComparisonPanel();
    },
  });
  const { getPlaces, getLastTrain, getPeople, getBackups, loadNearestPlaces } =
    areaFacts;

  const settings = createSettings({
    setState,
    mapController,
    clearSearch: () => locationSearch.clear(),
    collapseTopAreas: () => shortlistPanel.collapse(),
    resetTopAreas: () => shortlistPanel.reset(),
    isRoutingReady: () => startUp.isRoutingReady(),
    areExtrasLoading: () => startUp.areExtrasLoading(),
    hasValidIsochrone: times.hasValidIsochrone,
    hasAllowedAreas: () => totals.allowedAreas !== null,
    pauseExplaining: () => comparedAreas.pauseExplaining(),
    forgetDetails: () => comparedAreas.forgetDetails(),
    hideDetails: () => areaDetails.hideCard(),
    updateDetails: (only) => areaDetails.updateDetails(only),
    toggleMobileFiltersSheet: () => sheets.toggleMobileFiltersSheet(),
    clearOldTotalsSoon: totals.clearOldTotalsSoon,
    showHome: () => home.showHome(),
    refreshHome: () => home.refreshHome(),
    refreshControlPanel,
    refreshOpenInspector: () => areaDetails.refreshOpenInspector(),
    refreshVisualLayers,
    refreshTotals,
    recomputeIsochrone,
  });
  const { applySavedSearch, changeMode, changeOverlay } = settings;
  const { onSchoolChange, onTravelChange, loosen } = settings;
  /** What the comparison's table shares, in its own tray and in Top areas. */
  const table = {
    onSchoolChange,
    onTravelChange,
    getPlaces,
    getLastTrain,
    getPeople,
    getBackups,
  };

  const savedFlats = createSavedFlats({
    setState,
    workerClient,
    searchForPlace: (...place) => placeSearch.searchForPlace(...place),
    getSearchedPlace: () => placeSearch.getSearchedPlace(),
    countCompared: () => comparedAreas.countCompared(),
    setComparisonOpen: (open) => comparedAreas.setComparisonOpen(open),
    refreshComparedExplanations: () =>
      comparedAreas.refreshComparedExplanations(),
    showFlatsInDetails: () => areaDetails.updateDetails("flats"),
    focusShownPanel: () => sheets.focusShownPanel(),
    refreshControlPanel,
  });

  const filters = createFilters({
    panelEl,
    setState,
    settings,
    mapController,
    flyTo,
    showWorkplaces: mapView.showWorkplaces,
    savedFlats,
    totals,
    looserLimits,
    loosen,
    updateMapKey: (...view) => mapKey.update(...view),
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

  const { controlPanel, refreshFilterControls } = filters;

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
    totals,
    flyTo,
    savedFlats,
    phoneBar: {
      focusChip: (chip) => phoneBar.focusChip(chip),
      isFocused: (chip) => phoneBar.isFocused(chip),
      isShown: () => phoneBar.isShown(),
    },
    onSchoolChange,
    onTravelChange,
    changeMode,
    setHome: (place) => home.setHome(place),
    editHome: () => {
      sheets.showFilters();
      controlPanel.focusHomeCost();
    },
    onExpandChange: (isExpanded) => {
      if (isExpanded) {
        sheets.makeWayForDetails();
        sheets.closeSheets();
      }
      refreshControlPanel();
    },
    getSteps: () => shortlistPanel.getSteps(),
    onStep: (h3Index) => openArea(h3Index, false),
    getLineStatuses: () => statusPills.getLineStatuses(),
    focusShownPanel: () => sheets.focusShownPanel(),
    refreshControlPanel,
    refreshShortlistPanel: () => refreshShortlistPanel(),
    refreshMobileChrome: () => phoneBar.refreshMobileChrome(),
  });
  const { selectHex, closeInspector, dismissInspectorForMobileSheet } =
    areaDetails;

  const { shortlistPanel, openArea, refreshShortlistPanel } = createTopAreas({
    shortlistEl,
    isDetailsOpen: areaDetails.isOpen,
    setState,
    mapController,
    flyTo,
    checkAgain: mapView.checkAgain,
    controlPanel,
    focusChip: (chip) => phoneBar.focusChip(chip),
    totals,
    looserLimits,
    loosen,
    areExtrasLoading: () => startUp.areExtrasLoading(),
    selectHex,
    refreshSteps: () => areaDetails.updateDetails("steps"),
    dismissInspectorForMobileSheet,
    closePopovers: () => statusPills.closePopovers(),
    closeSheets: () => {
      // Top areas is opening, under where the expanded details are.
      areaDetails.shrink();
      return sheets.closeSheets();
    },
    comparedAreas: {
      getTableView: (hexIds) => comparedAreas.getTableView(hexIds),
      refreshComparedExplanations: () =>
        comparedAreas.refreshComparedExplanations(),
      toggleComparedHex: (h3Index) =>
        comparedAreas.toggleComparedHex(h3Index, { autoOpen: false }),
    },
    table,
    refreshHome: () => home.refreshHome(),
    refreshMobileChrome() {
      phoneBar.refreshMobileChrome();
      backSteps.queue();
    },
    refreshControlPanel,
    refreshVisualLayers,
    refreshTotals,
  });

  const comparedAreas = createComparedAreas({
    bannerHost,
    panelEl,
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
    shared: table,
    times,
    selectHex,
    isDetailsOpen: areaDetails.isOpen,
    focusDetails: areaDetails.focusCard,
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
    addWalking: () => filters.onAccessModeChange("walk,drive"),
    refreshControlPanel,
    onStartAgain: isRestored ? startAgain : undefined,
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
    backSteps.dispose();
  };
  window.addEventListener("pagehide", handlePageHide);

  const phoneBar = createPhoneBar({
    bannerHost,
    topPillsHost,
    isDetailsOpen: areaDetails.isOpen,
    setState,
    mapController,
    shortlistPanel,
    countCompared,
    toggleMobileFiltersSheet: () => sheets.toggleMobileFiltersSheet(),
    setComparisonOpen,
    syncSearchPlacement: () => placeSearch.syncSearchPlacement(),
    keepPlacesInView,
    refreshControlPanel,
  });
  const { refreshMobileChrome } = phoneBar;

  // Follow the phone's search box and chips, which are above it on screen.
  bannerHost.append(mapKeyEl);
  const mapKey = createMapKey(
    mapKeyEl,
    changeOverlay,
    changeMode,
    onSchoolChange,
  );
  // Keep what else sits on the same side of the map clear of both.
  for (const [name, el] of [
    ["--map-key", mapKeyEl],
    ["--filters", panelEl],
  ] as const) {
    new ResizeObserver(() => {
      bannerHost.style.setProperty(name, `${el.offsetHeight}px`);
    }).observe(el);
  }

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
    refreshControlPanel,
  });
  const { locationSearch, syncSearchPlacement } = placeSearch;

  const home = createHome({
    setState,
    workerClient,
    controlPanel,
    times,
    isTableShown: () => shortlistPanel.getTableIds().length > 0,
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
    if (key === QUICK_TRIPS_STORAGE_KEY || key === null) {
      setQuickTripPlaces(readQuickTripPlaces());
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
    refreshOpenInspector: areaDetails.refreshOpenInspector,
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
        if (state.mobileSheetExpanded && isOnePanelViewport()) {
          toggleMobileFiltersSheet();
          return;
        }
        if (areaDetails.shrink()) return;
        closeInspector();
      }
    }
  });

  const backSteps = createBackSteps({
    countCompared,
    isAboutOpen: () => about.isOpen(),
    isTopAreasOpen: shortlistPanel.isExpanded,
    openArea(h3Index) {
      const center = tryGetHexCenter(h3Index);
      // Beside the open list, only move the map if the area is hidden.
      if (shortlistPanel.isExpanded()) mapView.checkAgain();
      else if (center) flyTo(center[1], center[0]);
      areaDetails.openAgain(h3Index);
    },
    closeArea: closeInspector,
    panels: {
      about: (open) => about.toggle(open),
      filters: toggleMobileFiltersSheet,
      compare: (open) => setComparisonOpen(open && countCompared() > 0),
      top(open) {
        if (open) shortlistPanel.expand();
        else shortlistPanel.collapse(shortlistEl.contains(document.activeElement));
      },
      // Leave picking a place on the map to its own button.
      pick: cancelMapPick,
    },
  });

  onStateChange((patch, previous) => {
    backSteps.queue();
    totals.update(patch);
    // An open area's time is final once no more buses are coming.
    if (patch.busTimes || patch.includeBuses !== undefined) {
      areaDetails.updateDetails("limits");
    }
    // Uncover the comparison, or the map to drop a pin on.
    if (patch.comparisonOpen || (patch.interactionMode ?? "inspect") !== "inspect") {
      areaDetails.shrink();
    }
    const opened =
      (patch.explanation &&
        patch.explanation.h3Index !== previous.explanation?.h3Index) ||
      (patch.comparisonOpen && !previous.comparisonOpen);
    if (opened) void refreshHome();
  });

  /** Tell every search box about the stations. */
  function updateSearchContext(
    context: Parameters<typeof locationSearch.updateContext>[0],
  ): void {
    locationSearch.updateContext(context);
    controlPanel.updateWorkplaces(context);
  }

  /** Redraw the panels. */
  function refreshControlPanel(): void {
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
    if (state.selectedHexId === null) areaDetails.resetSize();
    refreshStatusPills();
    updateSearchContext({ isLoading: state.loading });
    refreshShortlistPanel();
    refreshComparisonPanel();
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

  /** Ask for a workplace, keeping the last search until one is chosen. */
  function startAgain(): void {
    withoutRemembering(settings.resetSettings);
    placeSearch.showOpeningScreen();
  }

  const startUp = createStartUp({
    bannerHost,
    setState: setStateFromData,
    workerClient,
    mapController,
    areaFacts,
    statusPills,
    leaveOpeningScreen: placeSearch.leaveOpeningScreen,
    hideSelected: areaDetails.hideSelected,
    clearUnmatchedSelectedHex: areaDetails.clearUnmatchedSelectedHex,
    pruneUnmatchedComparedHexes,
    refreshHome,
    migratePendingOldRents: () => savedFlats.migratePendingOldRents(),
    refreshControlPanel,
    refreshVisualLayers,
    refreshTotals,
    recomputeIsochrone,
  });

  const about = addWelcomeGuide(bannerHost, backSteps.queue, (example) => {
    shortlistPanel.collapse();
    withoutRemembering(() => applySavedSearch(example));
    if (example.opensTopAreas) {
      shortlistPanel.expand();
      // Move focus off About, which the open sheet covers on phones.
      document
        .querySelector<HTMLElement>(".shortlist-drawer__close")
        ?.focus();
    }
  });
  // Open links and the last search straight on the map they describe.
  if (isFirstVisit) placeSearch.showOpeningScreen();

  void startUp.start();
}

bootstrap();
