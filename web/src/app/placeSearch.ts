/** Search for places, to open their areas or to use them as something else. */
import { latLngToCell } from "h3-js";
import type { CommuteMapController } from "../map/mapController";
import { MAX_QUICK_TRIP_PLACES, cleanQuickTripName } from "../state/appState";
import type { Flat } from "../state/flats";
import type { ControlPanel } from "../ui/controlPanel";
import { showOpeningScreen, type OpeningScreen } from "../ui/openingScreen";
import { createLocationSearch } from "../ui/search/locationSearch";
import {
  isWithinLondonBounds,
  type AddedPlace,
  type SearchPlace,
} from "../ui/search/places";
import type { ShortlistPanel } from "../ui/topAreas/panel";
import {
  DEFAULT_MAX_ACCESS_MINS,
  describeAllowedRoute,
  nameAccessTimes,
  type PinInput,
} from "../worker/types";
import type { createHome } from "./home";
import type { MapView } from "./mapView";
import type { SavedFlats } from "./savedFlats";
import { state, type SetState } from "./store";
import { isMobileViewport, isOnePanelViewport } from "./viewport";

export interface PlaceSearchNeeds {
  /** Holds the search box on phones. */
  readonly searchSlot: HTMLElement;
  readonly setState: SetState<
    | "interactionMode"
    | "mobileSheetExpanded"
    | "comparisonOpen"
    | "pinA"
    | "pinB"
    | "coupleMode"
  >;
  readonly mapController: Pick<CommuteMapController, "setInteractionMode">;
  readonly flyTo: MapView["flyTo"];
  readonly setDestination: MapView["setDestination"];
  readonly controlPanel: ControlPanel;
  readonly shortlistPanel: Pick<ShortlistPanel, "collapse">;
  readonly selectHex: (h3Index: string) => Promise<void>;
  readonly setHome: ReturnType<typeof createHome>["setHome"];
  readonly savedFlats: Pick<SavedFlats, "openFlat" | "openNewFlat">;
  readonly setQuickTripPlaces: (places: readonly PinInput[]) => void;
  readonly setComparisonOpen: (open: boolean) => void;
  readonly toggleMobileFiltersSheet: () => void;
  readonly showFilters: () => void;
  readonly recomputeIsochrone: () => Promise<void>;
  readonly refreshControlPanel: () => void;
}

export function createPlaceSearch({
  searchSlot,
  setState,
  mapController,
  flyTo,
  setDestination,
  controlPanel,
  shortlistPanel,
  selectHex,
  setHome,
  savedFlats,
  setQuickTripPlaces,
  setComparisonOpen,
  toggleMobileFiltersSheet,
  showFilters,
  recomputeIsochrone,
  refreshControlPanel,
}: PlaceSearchNeeds) {
  let searchedPlace: SearchPlace | null = null;
  let movingFlat: Flat | undefined;
  let openingScreen: OpeningScreen | undefined;

  const locationSearch = createLocationSearch(controlPanel.searchContainer, {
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
            `${place.label} is outside the example's areas.`,
          );
        } else {
          const accessPhrase = `a ${nameAccessTimes(state.accessMode, state.maxAccessMins)}`;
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
      setDestination(place.lat, place.lng);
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
      controlPanel.focusLastTrip();
    },
    onSetHome: ({ lng, lat, label }: SearchPlace) => {
      if (!isWithinLondonBounds(lat, lng)) {
        locationSearch.setFeedback(`${label} is too far from London to compare.`);
        return;
      }
      showFilters();
      setHome({ lng, lat, label: cleanQuickTripName(label), housingGbp: null });
      controlPanel.focusHomeCost();
    },
    onAddFlat: (place: SearchPlace) => {
      const { lat, lng, label } = place;
      if (!isWithinLondonBounds(lat, lng)) {
        locationSearch.setFeedback(`${label} is too far from London to compare.`);
        return;
      }
      if (movingFlat) savedFlats.openFlat(movingFlat, { lat, lng });
      else savedFlats.openNewFlat(place);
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

  function syncSearchPlacement(): void {
    if (openingScreen) return;
    if (isMobileViewport()) {
      if (controlPanel.searchContainer.parentElement !== searchSlot) {
        searchSlot.appendChild(controlPanel.searchContainer);
      }
    } else {
      controlPanel.attachSearchContainer();
    }
  }

  return {
    locationSearch,
    /** Close the opening screen, but ask again on the next visit. */
    leaveOpeningScreen: (): void => openingScreen?.leave(),
    searchForPlace,
    syncSearchPlacement,
    getSearchedPlace: (): SearchPlace | null => searchedPlace,
    /** Ask for a workplace before showing the map to a new visitor. */
    showOpeningScreen(): void {
      openingScreen = showOpeningScreen(controlPanel, locationSearch, () => {
        openingScreen = undefined;
        syncSearchPlacement();
      });
    },
    /** Return false if the opening screen can't use this place, or has it. */
    acceptWorkplace: (pin: PinInput): boolean =>
      openingScreen?.accept(pin, state.pinA) !== false,
  };
}
