/** Keep the saved flats, with the form and lists that show them. */
import { cellToLatLng } from "h3-js";
import { getHomeHex } from "../state/currentHome";
import { FlatStore, createFlat, type Flat } from "../state/flats";
import type { ControlPanel } from "../ui/controlPanel";
import { FlatDialog } from "../ui/flatDialog";
import { FlatsHere } from "../ui/flatsSection";
import type { SearchPlace } from "../ui/search";
import type { HexExplanation } from "../worker/types";
import { state, type SetState } from "./store";
import { isShown } from "./viewport";

export interface SavedFlatsNeeds {
  readonly setState: SetState<"comparisonOpen">;
  readonly controlPanel: Pick<ControlPanel, "flats">;
  /** Search for a flat's place, or for a new place for this one. */
  readonly searchForPlace: (kind: "flat", flat?: Flat) => void;
  readonly getSearchedPlace: () => SearchPlace | null;
  readonly getShownDetails: () => HexExplanation | null;
  readonly countCompared: () => number;
  readonly setComparisonOpen: (open: boolean) => void;
  readonly refreshComparedExplanations: () => Promise<void>;
  readonly focusShownPanel: () => void;
  readonly refreshControlPanel: () => void;
}

export type SavedFlats = ReturnType<typeof createSavedFlats>;

export function createSavedFlats({
  setState,
  controlPanel,
  searchForPlace,
  getSearchedPlace,
  getShownDetails,
  countCompared,
  setComparisonOpen,
  refreshComparedExplanations,
  focusShownPanel,
  refreshControlPanel,
}: SavedFlatsNeeds) {
  const flatStore = new FlatStore();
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
      const searchedPlace = getSearchedPlace();
      const isSearched =
        searchedPlace !== null && getHomeHex(searchedPlace) === h3Index;
      const label = getShownDetails()?.bestStationName ?? "Flat";
      openNewFlat(isSearched ? searchedPlace : { lat, lng, label });
    },
    (flat) => flatDialog.open(flat),
  );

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

  return {
    /** The open area's flats, which the area details keep in view. */
    root: flatsHere.root,
    get compared(): readonly Flat[] {
      return flatStore.compared;
    },
    openFlat: (flat: Flat, place?: Pick<Flat, "lat" | "lng">): void =>
      flatDialog.open(flat, place),
    openNewFlat,
    showFlats,
    /** Add flats to the comparison or take them out, without a redraw. */
    compare(flats: readonly Flat[], compared: boolean): void {
      flatStore.compare(
        flats.map(({ id }) => id),
        compared,
      );
    },
    /** Add the flats in a file, and say what happened. */
    addFile(text: string): string {
      const result = flatStore.addFile(text);
      showFlats();
      return result;
    },
    /** Read the flats again after another tab changes them. */
    readAgain(): void {
      flatStore.refresh();
      showFlats();
    },
    showFlatsIn: (h3Index: string): void =>
      flatsHere.update(flatStore, h3Index),
    refreshList: (): void => controlPanel.flats?.update(flatStore),
  };
}
