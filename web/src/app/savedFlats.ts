/** Keep the saved flats, with the form and lists that show them. */
import { getHexCenter, tryGetHexCenter } from "../shared/h3";
import { getHomeHex } from "../state/currentHome";
import { FlatStore, createFlat, type Flat } from "../state/flats";
import { NAME_LOADING, nameArea, namePlace } from "../ui/areaName";
import { openFlatDialog, type FlatDialogHandlers } from "../ui/flatDialog";
import type { SearchPlace } from "../ui/search/places";
import type { RouterWorkerClient } from "../worker/workerClient";
import { state, type SetState } from "./store";
import { isShown } from "./viewport";

export interface SavedFlatsNeeds {
  readonly setState: SetState<"comparisonOpen">;
  readonly workerClient: Pick<RouterWorkerClient, "cellsToLatLng">;
  /** Search for a flat's place, or for a new place for this one. */
  readonly searchForPlace: (kind: "flat", flat?: Flat) => void;
  readonly getSearchedPlace: () => SearchPlace | null;
  readonly countCompared: () => number;
  readonly setComparisonOpen: (open: boolean) => void;
  readonly refreshComparedExplanations: () => Promise<void>;
  readonly showFlatsInDetails: () => void;
  readonly focusShownPanel: () => void;
  readonly refreshControlPanel: () => void;
}

export type SavedFlats = ReturnType<typeof createSavedFlats>;

export function createSavedFlats({
  setState,
  workerClient,
  searchForPlace,
  getSearchedPlace,
  countCompared,
  setComparisonOpen,
  refreshComparedExplanations,
  showFlatsInDetails,
  focusShownPanel,
  refreshControlPanel,
}: SavedFlatsNeeds) {
  const flatStore = new FlatStore();
  let newPlace = false;
  /** Kept until the flats change, so that a redraw leaves their buttons. */
  let here = { h3Index: "", all: flatStore.flats, flats: flatStore.flats };
  const formHandlers: FlatDialogHandlers = {
    onSave: (flat, opened) => {
      newPlace =
        !flatStore.flats.some(({ id }) => id === flat.id) ||
        opened.lat !== flat.lat ||
        opened.lng !== flat.lng;
      return flatStore.put(flat, opened);
    },
    onSaved: (flat) => {
      // Show a flat in a new place beside the others straight away.
      showFlatsInDetails();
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
  };

  /** Fill in the form for a flat in this area, or at the place searched for. */
  function addFlatIn(h3Index: string): void {
    const [lat, lng] = getHexCenter(h3Index);
    const searchedPlace = getSearchedPlace();
    const isSearched =
      searchedPlace !== null && getHomeHex(searchedPlace) === h3Index;
    const name =
      nameArea(state.cells.find((cell) => cell.h3Index === h3Index)) ??
      namePlace(h3Index);
    const label = name && name !== NAME_LOADING ? name : "Flat";
    openNewFlat(
      isSearched ? { ...searchedPlace, h3Index } : { lat, lng, label, h3Index },
    );
  }

  function getFlatsIn(h3Index: string): Pick<FlatStore, "flats" | "full"> {
    const { flats: all, full } = flatStore;
    if (here.h3Index !== h3Index || here.all !== all) {
      const flats = all.filter((flat) => getHomeHex(flat) === h3Index);
      here = { h3Index, all, flats };
    }
    return { flats: here.flats, full };
  }

  function openNewFlat(
    place: Pick<SearchPlace, "lat" | "lng" | "label"> & {
      readonly h3Index?: string;
    },
  ): void {
    const bedrooms = parseInt(state.rentBedrooms) || null;
    openFlatDialog(createFlat(place, bedrooms), undefined, formHandlers);
  }

  /** Resolve any legacy listing-rent hexes via the worker and finish migrating. */
  async function migratePendingOldRents(): Promise<void> {
    const pending = flatStore.pendingOldRentHexes;
    if (pending.length === 0) return;
    const missing = pending.filter((id) => !tryGetHexCenter(id));
    if (missing.length > 0) {
      await workerClient.cellsToLatLng(missing).catch(() => undefined);
    }
    if (flatStore.finishOldRentsMigration()) {
      showFlats();
    }
  }

  /** Show saved flats in every list, and explain any new column's area. */
  function showFlats(): void {
    if (state.comparisonOpen && countCompared() === 0) {
      setState({ comparisonOpen: false });
    }
    showFlatsInDetails();
    refreshControlPanel();
    void refreshComparedExplanations();
  }

  return {
    store: flatStore,
    /** Add a flat anywhere, starting with a search for its postcode. */
    addFlat: (): void => searchForPlace("flat"),
    addFlatIn,
    getFlatsIn,
    get compared(): readonly Flat[] {
      return flatStore.compared;
    },
    openFlat: (
      flat: Flat,
      place?: Pick<Flat, "lat" | "lng" | "h3Index">,
    ): void => openFlatDialog(flat, place, formHandlers),
    openNewFlat,
    migratePendingOldRents,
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
  };
}
