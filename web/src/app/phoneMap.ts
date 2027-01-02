/** Keep the chosen area in the strip of map above a phone's details. */
import { tryGetHexCenter } from "../shared/h3";
import {
  buildRouteOverlayGeoJson,
  type CommuteMapController,
  type MapStrip,
  type MapViewpoint,
} from "../map/mapController";
import type { HexExplanation } from "../worker/types";
import { state } from "./store";
import { isMobileViewport } from "./viewport";

/** Less map than this between the top bar and the sheet is of no use. */
const MIN_STRIP_PX = 100;
/** Wait for a sheet to stop changing height, as it grows over many frames. */
const SETTLE_MS = 80;

export function createPhoneMap(
  mapController: CommuteMapController,
  mapEl: HTMLElement,
  sheetEl: HTMLElement,
  getShownDetails: () => HexExplanation | null,
) {
  /** The area that the map last moved to. */
  let shown: string | null = null;
  let tapped: string | null = null;
  let isOpen = false;
  /**
   * The view to go back to, or null once the user moves the map. Keep it after
   * going back, as a tap can stop that part-way and open another area.
   */
  let before: MapViewpoint | null = null;
  let timer = 0;

  /** Measure the map left in view, or return null if it is too little. */
  function getStrip(): MapStrip | null {
    if (sheetEl.hidden) return null;
    const shell = getComputedStyle(sheetEl.parentElement!);
    const top = parseFloat(shell.getPropertyValue("--sheet-top")) || 0;
    const bottom = mapEl.clientHeight - sheetEl.offsetHeight;
    return bottom - top < MIN_STRIP_PX ? null : { top, bottom };
  }

  /** Move to an area that has just opened, or back once it has closed. */
  function follow(): void {
    const { selectedHexId, pinA, pinB, coupleMode } = state;
    if (selectedHexId === null) {
      if (!isMobileViewport()) before = null;
      if (isOpen && before) mapController.moveTo(before);
      isOpen = false;
      shown = tapped = null;
      return;
    }
    isOpen = true;
    if (!isMobileViewport() || state.loading || shown === selectedHexId) return;
    const details = getShownDetails();
    const isTap = tapped === selectedHexId;
    // Only a whole route has to wait for the worker to find it.
    if (details?.h3Index !== selectedHexId || (details.loading && !isTap)) {
      return;
    }
    const strip = getStrip();
    if (!strip) return;
    const area = tryGetHexCenter(selectedHexId);
    if (!area) return;
    before ??= mapController.getView();
    shown = selectedHexId;
    tapped = null;
    const workplaces = (coupleMode ? [pinA, pinB] : [pinA]).map(
      ({ lat, lng }) => [lat, lng] as const,
    );
    if (isTap) return mapController.zoomToArea(area, workplaces, strip);
    const stops = buildRouteOverlayGeoJson(details).stops.features.map(
      ({ geometry: { coordinates } }) =>
        [coordinates[1], coordinates[0]] as const,
    );
    mapController.fitPlaces([area, ...stops, ...workplaces], strip);
  }

  /** Uncover the area after the sheet or the window changes size. */
  function checkSoon(): void {
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      follow();
      if (!before || !shown || !isMobileViewport()) return;
      const strip = getStrip();
      const area = tryGetHexCenter(shown);
      if (strip && area && !mapController.slideIntoStrip(area, strip)) {
        checkSoon();
      }
    }, SETTLE_MS);
  }

  new ResizeObserver(checkSoon).observe(sheetEl);

  return {
    follow,
    checkSoon,
    onTap(h3Index: string): void {
      tapped = h3Index;
      // Zoom in on an area that is already open with its whole route.
      shown = null;
    },
    /** Stay here when the area closes, as the user chose this view. */
    forgetView(): void {
      before = null;
    },
  };
}
