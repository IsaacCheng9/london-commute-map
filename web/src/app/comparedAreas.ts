/** Compare areas and saved flats side by side. */
import { cellToLatLng } from "h3-js";
import type { CommuteMapController } from "../map/mapController";
import { MAX_COMPARED_HEXES } from "../state/appState";
import { getHomeHex } from "../state/currentHome";
import {
  ComparisonPanel,
  type ComparisonPanelHandlers,
} from "../ui/comparisonPanel";
import type { ControlPanel } from "../ui/controlPanel";
import type { ShortlistPanel } from "../ui/shortlistPanel";
import type { AreaRoutesRequest, HexExplanation } from "../worker/types";
import {
  SupersededRequestError,
  type RouterWorkerClient,
} from "../worker/workerClient";
import type { MapView } from "./mapView";
import type { PhoneBar } from "./phoneBar";
import type { SavedFlats } from "./savedFlats";
import { state, type SetState } from "./store";
import {
  isCompactViewport,
  isMobileViewport,
  isOnePanelViewport,
} from "./viewport";

export interface ComparedAreasNeeds {
  readonly bannerHost: HTMLElement;
  readonly panelEl: HTMLElement;
  readonly inspectorEl: HTMLElement;
  readonly shortlistEl: HTMLElement;
  readonly comparisonEl: HTMLElement;
  readonly setState: SetState<
    | "comparedHexIds"
    | "comparedExplanations"
    | "comparisonOpen"
    | "mobileSheetExpanded"
    | "interactionMode"
  >;
  readonly workerClient: Pick<RouterWorkerClient, "explainHex">;
  readonly mapController: Pick<CommuteMapController, "setInteractionMode">;
  readonly flyTo: MapView["flyTo"];
  readonly keepPlacesInView: () => void;
  readonly controlPanel: Pick<ControlPanel, "closeSavedPopover">;
  readonly shortlistPanel: Pick<ShortlistPanel, "collapse">;
  readonly focusChip: PhoneBar["focusChip"];
  readonly savedFlats: Pick<
    SavedFlats,
    "compare" | "compared" | "openFlat" | "showFlats"
  >;
  /** The choices and facts that its table shares with the area details. */
  readonly shared: Pick<
    ComparisonPanelHandlers,
    "schoolTrigger" | "travelMenus" | "getPlaces" | "getLastTrain"
  >;
  readonly times: {
    readonly revision: number;
    readonly shownRevision: number;
    readonly isCurrent: () => boolean;
    readonly hasValidIsochrone: () => boolean;
  };
  readonly getRouteRequest: () => Required<AreaRoutesRequest>;
  readonly selectHex: (
    h3Index: string,
    options: { readonly focusInspectorClose: boolean },
  ) => Promise<void>;
  /** Whether an area's details are still on their way, which go first. */
  readonly isOpeningArea: () => boolean;
  readonly hasCurrentDetails: () => boolean;
  readonly dismissInspectorForMobileSheet: () => void;
  readonly refreshOpenInspector: () => void;
  readonly withCurrentPlaces: (explanation: HexExplanation) => HexExplanation;
  readonly refreshQuickTrips: () => Promise<void>;
  readonly loadNearestPlaces: () => Promise<void>;
  readonly closePopovers: () => void;
  readonly refreshControlPanel: () => void;
}

export type ComparedAreas = ReturnType<typeof createComparedAreas>;

export function createComparedAreas({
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
  focusChip,
  savedFlats,
  shared,
  times,
  getRouteRequest,
  selectHex,
  isOpeningArea,
  hasCurrentDetails,
  dismissInspectorForMobileSheet,
  refreshOpenInspector,
  withCurrentPlaces,
  refreshQuickTrips,
  loadNearestPlaces,
  closePopovers,
  refreshControlPanel,
}: ComparedAreasNeeds) {
  let comparisonExplainSeq = 0;
  const comparedExplanationRevisions = new Map<string, number>();

  const comparisonPanel = new ComparisonPanel(comparisonEl, {
    onSelectHex: (h3Index: string) => {
      const focusInComparison =
        document.activeElement instanceof Node &&
        comparisonEl.contains(document.activeElement);
      shortlistPanel.collapse();
      closePopovers();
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
    onEditFlat: (flat) => savedFlats.openFlat(flat),
    onRemoveFlat: (flat) => {
      savedFlats.compare([flat], false);
      savedFlats.showFlats();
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
      savedFlats.compare(savedFlats.compared, false);
      refreshOpenInspector();
      savedFlats.showFlats();
      if (focusInComparison && comparisonEl.hidden) {
        restoreFocusAfterComparisonHidden();
      }
    },
    onToggleOpen: (open: boolean) => {
      setComparisonOpen(open);
    },
    onExitFullScreen: () => keepPlacesInView(),
    ...shared,
    onRestoreFocus: () => {
      if (!isMobileViewport()) {
        return false;
      }
      focusChip("compare");
      return true;
    },
  });

  function setComparisonOpen(open: boolean): void {
    if (open) {
      controlPanel.closeSavedPopover(false);
      shortlistPanel.collapse();
      closePopovers();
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

  function countCompared(): number {
    return state.comparedHexIds.length + savedFlats.compared.length;
  }

  /**
   * List the areas that the comparison needs. Flats stay in it for months, so
   * leave theirs until it opens, to keep every other visit quick.
   */
  function getComparedHexIds(areas = state.comparedHexIds): readonly string[] {
    const flats = state.comparisonOpen
      ? savedFlats.compared.map(getHomeHex)
      : [];
    const onMap = flats.filter((id) =>
      state.cells.some((cell) => cell.h3Index === id),
    );
    return [...new Set([...areas, ...onMap])];
  }

  function pruneUnmatchedComparedHexes(): void {
    if (
      state.loading ||
      !times.hasValidIsochrone() ||
      !times.isCurrent() ||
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
    const reuseActive = state.selectedHexId === h3Index && hasCurrentDetails();
    if (reuseActive && state.explanation) {
      nextExplanations[h3Index] = state.explanation;
      comparedExplanationRevisions.set(h3Index, times.revision);
    }
    const shouldAutoOpen =
      prevCount === 1 && nextIds.length === 2 && !isMobileViewport();
    if (shouldAutoOpen) {
      shortlistPanel.collapse();
      closePopovers();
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
      !times.isCurrent() ||
      isOpeningArea() ||
      getComparedHexIds().length === 0 ||
      !state.resolvedPinA
    ) {
      return;
    }
    const seq = ++comparisonExplainSeq;
    const currentRevision = times.revision;
    const routeRequest = getRouteRequest();

    const hexIds = getComparedHexIds();
    for (const h3Index of hexIds) {
      if (seq !== comparisonExplainSeq || currentRevision !== times.revision) {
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
        hasCurrentDetails()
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
        if (
          seq !== comparisonExplainSeq ||
          currentRevision !== times.revision
        ) {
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
          currentRevision !== times.revision ||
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
      if (comparedExplanationRevisions.get(id) !== times.shownRevision)
        continue;
      if (existing)
        activeComparedExplanations[id] = withCurrentPlaces(existing);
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
      flats: savedFlats.compared,
      failedHexIds,
    });
    void loadNearestPlaces();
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
      focusChip("compare");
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

  /** Stop explaining areas, as something more urgent needs the worker. */
  function pauseExplaining(): void {
    comparisonExplainSeq += 1;
  }

  return {
    countCompared,
    getComparedHexIds,
    setComparisonOpen,
    toggleComparedHex,
    pruneUnmatchedComparedHexes,
    refreshComparedExplanations,
    refreshComparisonPanel,
    pauseExplaining,
    /** Ask for every area's details again, as the settings have changed. */
    forgetDetails: (): void => comparedExplanationRevisions.clear(),
    /** Note that these areas' details are for the current settings. */
    markCurrent(h3Index: string): void {
      comparedExplanationRevisions.set(h3Index, times.revision);
    },
    /** Return an area's details if they are for the current settings. */
    getCurrentDetails: (h3Index: string): HexExplanation | undefined =>
      comparedExplanationRevisions.get(h3Index) === times.revision
        ? state.comparedExplanations[h3Index]
        : undefined,
    showPlaces: (): void => comparisonPanel.showPlaces(),
    dispose: (): void => comparisonPanel.dispose(),
  };
}
