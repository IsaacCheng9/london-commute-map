/** Draw the map, and keep the chosen places clear of the panels over it. */
import { cellToLatLng } from "h3-js";
import {
  CommuteMapController,
  type MapControllerCallbacks,
} from "../map/mapController";
import { state } from "./store";
import { isCompactViewport } from "./viewport";

export interface MapViewNeeds {
  readonly mapEl: HTMLElement;
  readonly panelEl: HTMLElement;
  readonly inspectorEl: HTMLElement;
  readonly comparisonEl: HTMLElement;
  readonly mapKeyEl: HTMLElement;
  /** Close whatever would cover the details of an area on the map. */
  readonly makeWayForDetails: () => void;
  readonly selectHex: (h3Index: string) => Promise<void>;
  readonly hasShownDetails: () => boolean;
  readonly onPinDropped: MapControllerCallbacks["onPinDropped"];
}

export type MapView = ReturnType<typeof createMapView>;

export function createMapView({
  mapEl,
  panelEl,
  inspectorEl,
  comparisonEl,
  mapKeyEl,
  makeWayForDetails,
  selectHex,
  hasShownDetails,
  onPinDropped,
}: MapViewNeeds) {
  let frontPanel: string | null = null;
  let destination: readonly [number, number] | null = null;
  let resizedInFullScreen = false;

  const mapController = new CommuteMapController(
    mapEl,
    import.meta.env.VITE_PMTILES_URL,
    {
      onHexClick: (h3Index) => {
        makeWayForDetails();
        destination = null;
        void selectHex(h3Index);
      },
      onResize: () => keepPlacesInView(true),
      onPinDropped,
    },
  );

  /** Centre the map on a place, then keep it clear of the panel it opens. */
  function flyTo(lng: number, lat: number, zoom?: number): void {
    mapController.flyTo(lng, lat, zoom);
    destination = [lat, lng];
  }

  /** Keep the chosen place and workplaces clear of a panel that opens. */
  function keepPlacesInView(resized = false): void {
    const { selectedHexId, pinA, pinB, coupleMode } = state;
    const comparing =
      state.comparisonOpen && state.interactionMode === "inspect";
    // Wait for the panel's figures, which set its final size.
    if (state.loading || (selectedHexId !== null && !hasShownDetails())) return;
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
        // Open filters already cover the map key's side of the map, and short
        // windows give it no height, as they hide it.
        bottom: comparing
          ? innerHeight - tray.getBoundingClientRect().top
          : folded && mapKeyEl.offsetHeight
            ? innerHeight - mapKeyEl.getBoundingClientRect().top
            : 0,
      },
    );
  }

  return {
    mapController,
    flyTo,
    keepPlacesInView,
    /** Keep this place in view once its details show. */
    setDestination(lat: number, lng: number): void {
      destination = [lat, lng];
    },
    /** Check the selected area again once the map has its new size. */
    checkAgain(): void {
      frontPanel = null;
    },
  };
}
