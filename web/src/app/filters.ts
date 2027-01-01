/** Run the filter panel, which can change almost every setting. */
import type { AreaLimits } from "../map/areaLimits";
import { computeReachabilitySummary } from "../map/hexLayer";
import type { CommuteMapController } from "../map/mapController";
import { saveLastSearch } from "../state/lastSearch";
import { nameSearch, serializeUrlState } from "../state/urlState";
import { createControlPanel } from "../ui/controlPanel";
import { copyTextToClipboard } from "../ui/exportData";
import type { ControlPanelHandlers } from "../ui/filters/view";
import type { MapKey } from "../ui/mapKey";
import { withOfficeWalk } from "../ui/officeWalk";
import {
  createUnsyncedSearches,
  deleteSavedSearch,
  formatDefaultSavedSearchName,
  readSavedSearches,
  saveSavedSearch,
  type SavedSearch,
} from "../ui/savedSearches";
import type { AddedPlace } from "../ui/search/places";
import {
  chooseAccess,
  type AccessMode,
  type MaxChanges,
  type PinInput,
  type RentBedroomBand,
  type WeekdayTrip,
} from "../worker/types";
import type { LooserLimitFinder } from "./looserLimits";
import type { MapTotals } from "./mapTotals";
import type { MapView } from "./mapView";
import type { SavedFlats } from "./savedFlats";
import type { Settings } from "./settings";
import { state, withoutRemembering, type SetState } from "./store";

export interface FiltersNeeds {
  readonly panelEl: HTMLElement;
  /** Everything it offers, apart from what `settings` changes for it. */
  readonly setState: SetState<
    | "trip"
    | "morningArriveMins"
    | "eveningDepartMins"
    | "maxCutoffMins"
    | "accessMode"
    | "maxAccessMins"
    | "drivesFailed"
    | "walkSpeed"
    | "maxChanges"
    | "includeBuses"
    | "includeHighSpeed"
    | "showTransitLines"
    | "maxRentGbp"
    | "rentBedrooms"
    | "areaLimits"
    | "isTotalBudget"
    | "whatMatters"
    | "shortlistSort"
    | "coupleMode"
    | "pinA"
    | "pinB"
    | "interactionMode"
    | "homeDetails"
  >;
  readonly settings: Pick<
    Settings,
    | "applySavedSearch"
    | "changeMode"
    | "onSchoolChange"
    | "onTravelChange"
    | "resetSettings"
  >;
  readonly mapController: Pick<
    CommuteMapController,
    "setInteractionMode" | "setTransitLinesVisible"
  >;
  readonly flyTo: MapView["flyTo"];
  readonly showWorkplaces: MapView["showWorkplaces"];
  readonly savedFlats: Pick<
    SavedFlats,
    "addFile" | "compare" | "openFlat" | "showFlats" | "store"
  >;
  readonly totals: Pick<
    MapTotals,
    | "allowedAreas"
    | "areasPending"
    | "awaitsExtras"
    | "drawnMode"
    | "hasOutside"
    | "isOutlined"
    | "lacksFigures"
    | "totalsDrawn"
  >;
  readonly looserLimits: LooserLimitFinder;
  /** Loosen a limit, with the same effects as its own control. */
  readonly loosen: NonNullable<ControlPanelHandlers["onLoosen"]>;
  readonly updateMapKey: MapKey["update"];
  readonly searchForPlace: (kind: AddedPlace) => void;
  readonly onToggleDropPin: ControlPanelHandlers["onToggleDropPin"];
  readonly setHome: NonNullable<ControlPanelHandlers["onHomeChange"]>;
  readonly showHome: () => void;
  readonly refreshHome: () => Promise<void>;
  readonly setQuickTripPlaces: (places: readonly PinInput[]) => void;
  readonly clearUnmatchedSelectedHex: () => void;
  readonly pruneUnmatchedComparedHexes: () => void;
  readonly toggleMobileFiltersSheet: () => void;
  readonly closePopovers: () => void;
  readonly refreshControlPanel: () => void;
  readonly refreshOpenInspector: () => void;
  readonly refreshVisualLayers: () => void;
  readonly refreshTotals: () => Promise<void>;
  readonly recomputeIsochrone: () => Promise<void>;
}

export function createFilters({
  panelEl,
  setState,
  settings,
  mapController,
  flyTo,
  showWorkplaces,
  savedFlats,
  totals,
  looserLimits,
  loosen,
  updateMapKey,
  searchForPlace,
  onToggleDropPin,
  setHome,
  showHome,
  refreshHome,
  setQuickTripPlaces,
  clearUnmatchedSelectedHex,
  pruneUnmatchedComparedHexes,
  toggleMobileFiltersSheet,
  closePopovers,
  refreshControlPanel,
  refreshOpenInspector,
  refreshVisualLayers,
  refreshTotals,
  recomputeIsochrone,
}: FiltersNeeds) {
  const unsyncedSearches = createUnsyncedSearches();

  function onAccessModeChange(accessMode: AccessMode): void {
    const access = chooseAccess(state, state, accessMode);
    if (access.accessMode === state.accessMode) {
      return;
    }
    setState({ ...access, drivesFailed: false });
    void recomputeIsochrone();
  }

  const controlPanel = createControlPanel(panelEl, {
    onModeChange: settings.changeMode,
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
    onAccessModeChange,
    onParkingChange: (parkingGbp) => settings.onTravelChange({ parkingGbp }),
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
    },
    onBudgetChange: (budget) => {
      setState(budget);
      refreshVisualLayers();
      void refreshTotals();
    },
    onTravelChange: settings.onTravelChange,
    onRentBedroomsChange: (rentBedrooms: RentBedroomBand) => {
      if (rentBedrooms === state.rentBedrooms) {
        return;
      }
      setState({ rentBedrooms });
      refreshVisualLayers();
      refreshOpenInspector();
    },
    onChooseWorkplace: (slot, pin) => {
      const old = slot === "A" ? state.pinA : state.coupleMode && state.pinB;
      // Choosing the same preset again keeps its walk, and needs no new search.
      const isSame = old && pin.hubId !== undefined && pin.hubId === old.hubId;
      // Set it even so, as choosing it is what has the search remembered.
      const chosen = isSame ? old : pin;
      setState({
        ...(slot === "A" ? { pinA: chosen } : { pinB: chosen, coupleMode: true }),
        interactionMode: "inspect",
      });
      mapController.setInteractionMode("inspect");
      if (state.coupleMode) showWorkplaces();
      else flyTo(pin.lng, pin.lat);
      if (isSame) refreshControlPanel();
      else void recomputeIsochrone();
    },
    onRemoveWorkplace: (slot) => {
      setState({
        ...(slot === "A" && { pinA: state.pinB }),
        coupleMode: false,
        interactionMode: "inspect",
      });
      mapController.setInteractionMode("inspect");
      void recomputeIsochrone();
    },
    onOfficeWalkChange: (pin, mins) => {
      setState({ [pin]: withOfficeWalk(state[pin], mins) });
      void recomputeIsochrone();
    },
    onToggleDropPin: onToggleDropPin,
    onToggleMobileSheet: toggleMobileFiltersSheet,
    onShareLink: async () => {
      const { href } = new URL(nameSearch(state), window.location.href);
      return copyTextToClipboard(href);
    },
    onReset() {
      // Forget it first, as Reset stays on while there is one. The example keeps
      // it, as the real map may still come back.
      if (!state.loadFailure) saveLastSearch(null);
      withoutRemembering(settings.resetSettings);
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
      settings.applySavedSearch(search);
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
        closePopovers();
      }
    },
    onStartAddPlace: () => searchForPlace("trip"),
    onStartSetHome: () => searchForPlace("home"),
    onHomeChange: setHome,
    onLoosen: loosen,
    onAreaLimitsChange: (areaLimits: AreaLimits) => {
      setState({ areaLimits });
      refreshVisualLayers();
      void refreshTotals();
    },
    onSchoolChange: settings.onSchoolChange,
    onWhatMattersChange: (whatMatters) => {
      // Only Best match counts these, so a tick would otherwise do nothing.
      const isNew = whatMatters.length > state.whatMatters.length;
      setState({ whatMatters, ...(isNew && { shortlistSort: "best" }) });
      refreshControlPanel();
    },
    onQuickTripsChange: setQuickTripPlaces,
    flats: {
      onAdd: () => searchForPlace("flat"),
      onEdit: (flat) => savedFlats.openFlat(flat),
      onCompare: (flat, compared) => {
        savedFlats.compare([flat], compared);
        savedFlats.showFlats();
      },
      onLoad: (text) => savedFlats.addFile(text),
    },
  });
  controlPanel.setSavedSearches(readSavedSearches(unsyncedSearches));

  function refreshFilterControls(): void {
    const summary = computeReachabilitySummary(
      state.cells,
      totals.drawnMode,
      state.maxCutoffMins,
      state.maxRentGbp,
      state.rentBedrooms,
      state.maxCrimePer1k,
      state.hasCrime,
      totals.allowedAreas,
    );
    const loading =
      state.loading || totals.areasPending() || totals.awaitsExtras();
    const view = { ...state, loading };
    looserLimits.update(
      !loading &&
        state.cells.length > 0 &&
        summary.reachableHexes === 0 &&
        totals.drawnMode === state.mode,
    );
    const looser = looserLimits.latest;
    controlPanel.update(view, summary, savedFlats.store, looser);
    updateMapKey(view, totals);
  }

  return { controlPanel, refreshFilterControls, onAccessModeChange };
}
