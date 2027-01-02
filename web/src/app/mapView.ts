/** Draw the map, and keep the chosen places clear of the panels over it. */
import { tryGetHexCenter } from "../shared/h3";
import {
  CommuteMapController,
  type MapControllerCallbacks,
} from "../map/mapController";
import { EXPANDED_CLASS } from "../ui/expandButton";
import type { HexExplanation } from "../worker/types";
import { createPhoneMap } from "./phoneMap";
import { state } from "./store";
import {
  canDockList,
  isCompactViewport,
  isMobileViewport,
} from "./viewport";

export interface MapViewNeeds {
  readonly mapEl: HTMLElement;
  readonly panelEl: HTMLElement;
  readonly inspectorEl: HTMLElement;
  readonly shortlistEl: HTMLElement;
  readonly comparisonEl: HTMLElement;
  readonly mapKeyEl: HTMLElement;
  /** Close whatever would cover the details of an area on the map. */
  readonly makeWayForDetails: () => void;
  readonly selectHex: (h3Index: string) => Promise<void>;
  readonly getShownDetails: () => HexExplanation | null;
  readonly onPinDropped: MapControllerCallbacks["onPinDropped"];
}

export type MapView = ReturnType<typeof createMapView>;

export function createMapView({
  mapEl,
  panelEl,
  inspectorEl,
  shortlistEl,
  comparisonEl,
  mapKeyEl,
  makeWayForDetails,
  selectHex,
  getShownDetails,
  onPinDropped,
}: MapViewNeeds) {
  let frontPanel: string | null = null;
  let destination: readonly [number, number] | null = null;
  let resizedInFullScreen = false;
  let wasExpanded = false;
  let wasDocked = false;

  const mapController = new CommuteMapController(
    mapEl,
    import.meta.env.VITE_PMTILES_URL,
    {
      onHexClick: (h3Index) => {
        makeWayForDetails();
        destination = null;
        phoneMap.onTap(h3Index);
        void selectHex(h3Index);
      },
      onResize: () => keepPlacesInView(true),
      onPinDropped,
      onUserMove: () => phoneMap.forgetView(),
    },
  );
  const phoneMap = createPhoneMap(
    mapController,
    mapEl,
    inspectorEl,
    getShownDetails,
  );

  /** Centre the map on a place, then keep it clear of the panel it opens. */
  function flyTo(lng: number, lat: number, zoom?: number): void {
    if (isMobileViewport()) {
      // Callers open the area at this place straight afterwards. An open area
      // decides what a phone shows, as its sheet would cover this place.
      queueMicrotask(() => {
        if (state.selectedHexId !== null) return;
        phoneMap.forgetView();
        mapController.flyTo(lng, lat, zoom);
      });
      return;
    }
    mapController.flyTo(lng, lat, zoom);
    destination = [lat, lng];
  }

  /** Return the open list, if the window has room for the map beside it. */
  const findList = () =>
    canDockList()
      ? shortlistEl.querySelector(
          ".shortlist-panel--expanded:not(.expanded-panel) > .shortlist-drawer",
        )
      : null;

  /** Keep the chosen place and workplaces clear of a panel that opens. */
  function keepPlacesInView(resized = false): void {
    phoneMap.follow();
    if (isMobileViewport()) {
      if (resized) phoneMap.checkSoon();
      return;
    }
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
    const list = findList();
    const front = comparing
      ? "comparison"
      : state.mobileSheetExpanded
        ? "filters"
        : (selectedHexId ?? (list && "list"));
    const isDocked = list !== null && selectedHexId !== null;
    const isExpanded =
      front === selectedHexId && inspectorEl.classList.contains(EXPANDED_CLASS);
    const cardResized = isExpanded !== wasExpanded;
    wasExpanded = isExpanded;
    const chosen = destination;
    destination = null;
    // Fit every number beside the list once, then hold still while the user
    // goes through them.
    const isStep = isDocked && wasDocked;
    const opened =
      front !== frontPanel ||
      chosen !== null ||
      cardResized ||
      isDocked !== wasDocked;
    if (!opened && !resized) return;
    frontPanel = front;
    wasDocked = isDocked;
    if (selectedHexId === null && !comparing && !list) return;
    // Wide windows have room beside the panels, unless the details fill it.
    if (
      !isCompactViewport() &&
      !list &&
      !isExpanded &&
      !(cardResized && !comparing)
    ) {
      return;
    }
    // The list fills the space between the folded filters and the map key.
    const folded =
      isCompactViewport() && !isExpanded && !isDocked && front !== "filters";
    const filters = panelEl.getBoundingClientRect();
    const tray = comparisonEl.querySelector(".comparison-tray")!;
    // The strip beside the expanded details is for their area, even if a
    // workplace was just chosen.
    const area =
      (!isExpanded && chosen) ||
      (selectedHexId && tryGetHexCenter(selectedHexId));
    const areas = area ? [area] : [];
    // Zooming out for a workplace would undo the zoom to a chosen place, and
    // the strip of map beside the expanded details is too narrow for both.
    const pins = chosen || isExpanded ? [] : coupleMode ? [pinA, pinB] : [pinA];
    const others = pins.map(({ lat, lng }) => [lat, lng] as const);
    if (list && !chosen && !isExpanded) {
      others.push(...mapController.getNumbered());
    }
    const onLeft = isDocked && !isExpanded ? list : panelEl;
    const onRight =
      front === "list" ? list : front === selectedHexId && inspectorEl;
    mapController.keepInView(
      opened ? areas : [],
      // Leave the map alone if the user had moved it away from the area.
      opened ? (isStep ? [] : others) : [...areas, ...others],
      {
        top: folded ? filters.bottom : 0,
        left: folded ? 0 : onLeft.getBoundingClientRect().right,
        right: onRight
          ? innerWidth - onRight.getBoundingClientRect().left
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
    /** Show both workplaces at once, clear of the panels. */
    showWorkplaces(): void {
      const isPhone = isMobileViewport();
      if (isPhone) {
        // An open area decides what a phone shows.
        if (state.selectedHexId !== null) return;
        phoneMap.forgetView();
      }
      const pins = [state.pinA, state.pinB].map(
        ({ lat, lng }) => [lat, lng] as const,
      );
      let left = isPhone ? 0 : panelEl.getBoundingClientRect().right;
      let right = innerWidth;
      // Expanded details leave too little of the map to fit both in.
      const isExpanded = inspectorEl.classList.contains(EXPANDED_CLASS);
      for (const panel of isPhone || isExpanded ? [] : [findList(), inspectorEl]) {
        const box = panel?.getBoundingClientRect();
        if (!box?.width) continue;
        // The list moves to the left while details are open on the right.
        if (box.left < innerWidth / 2) left = Math.max(left, box.right);
        else right = box.left;
      }
      // Fit the list's numbers again once the new ones are known.
      wasDocked = false;
      mapController.keepInView(pins, [], {
        top: isPhone ? 120 : 0,
        left,
        right: innerWidth - right,
        // Open filters hide the map's key, which comes back when they close.
        bottom: isPhone ? mapKeyEl.offsetHeight || 190 : 0,
      });
    },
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
