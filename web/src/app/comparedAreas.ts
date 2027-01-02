/** Compare areas and saved flats side by side. */
import { tryGetHexCenter } from "../shared/h3";
import { lacksTotals } from "../map/areaLimits";
import type { CommuteMapController } from "../map/mapController";
import { areBusesComing } from "../state/appState";
import { getHomeHex } from "../state/currentHome";
import { MAX_COMPARED_FLATS } from "../state/flats";
import {
  createComparisonPanel,
  type ComparisonPanelViewState,
  type TableHandlers,
} from "../ui/comparison/panel";
import type { ControlPanel } from "../ui/controlPanel";
import type { ShortlistPanel } from "../ui/topAreas/panel";
import { hasWay, type HexExplanation } from "../worker/types";
import {
  SupersededRequestError,
  type RouterWorkerClient,
} from "../worker/workerClient";
import type { MapTimes } from "./mapTimes";
import type { MapView } from "./mapView";
import type { PhoneBar } from "./phoneBar";
import { withCurrentPlaces } from "./quickTrips";
import { getRouteRequest } from "./routeRequest";
import type { SavedFlats } from "./savedFlats";
import { share } from "./share";
import { state, stopRemembering, type SetState } from "./store";
import {
  getMaxCompared,
  isCompactViewport,
  isMobileViewport,
  isOnePanelViewport,
} from "./viewport";

export interface ComparedAreasNeeds {
  readonly bannerHost: HTMLElement;
  readonly panelEl: HTMLElement;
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
  readonly shortlistPanel: Pick<
    ShortlistPanel,
    "collapse" | "getTableIds" | "refreshTable"
  >;
  readonly focusChip: PhoneBar["focusChip"];
  readonly savedFlats: Pick<
    SavedFlats,
    "addFlat" | "compare" | "compared" | "openFlat" | "showFlats" | "store"
  >;
  /** The choices and facts that its table shares with the area details. */
  readonly shared: TableHandlers;
  readonly times: Pick<
    MapTimes,
    "hasValidIsochrone" | "isCurrent" | "revision" | "shownRevision"
  >;
  readonly selectHex: (
    h3Index: string,
    options: { readonly focusInspectorClose: boolean },
  ) => Promise<void>;
  readonly isDetailsOpen: () => boolean;
  /** Move focus to the open details, or return false if none are open. */
  readonly focusDetails: () => boolean;
  /** Whether an area's details are still on their way, which go first. */
  readonly isOpeningArea: () => boolean;
  readonly hasCurrentDetails: () => boolean;
  readonly dismissInspectorForMobileSheet: () => void;
  readonly refreshOpenInspector: () => void;
  readonly refreshQuickTrips: () => Promise<void>;
  readonly loadNearestPlaces: () => Promise<void>;
  readonly closePopovers: () => void;
  readonly refreshControlPanel: () => void;
}

export type ComparedAreas = ReturnType<typeof createComparedAreas>;

export function createComparedAreas({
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
  focusChip,
  savedFlats,
  shared,
  times,
  selectHex,
  isDetailsOpen,
  focusDetails,
  isOpeningArea,
  hasCurrentDetails,
  dismissInspectorForMobileSheet,
  refreshOpenInspector,
  refreshQuickTrips,
  loadNearestPlaces,
  closePopovers,
  refreshControlPanel,
}: ComparedAreasNeeds) {
  let comparisonExplainSeq = 0;
  const comparedExplanationRevisions = new Map<string, number>();

  const comparisonPanel = createComparisonPanel(comparisonEl, {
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
      const center = tryGetHexCenter(h3Index);
      if (center) flyTo(center[1], center[0], 12);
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
    onAddFlat: () => {
      // This covers the search box on phones and in full screen. Saving the
      // flat opens it again.
      setComparisonOpen(false);
      savedFlats.addFlat();
    },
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
    onShare: () => share("comparison"),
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
   * List the areas that need details, starting with any that Top areas sets
   * side by side. Flats stay in the comparison for months, so leave theirs
   * until it opens, to keep every other visit quick.
   */
  function getComparedHexIds(areas = state.comparedHexIds): readonly string[] {
    const flats = state.comparisonOpen
      ? savedFlats.compared.map(getHomeHex).filter(Boolean)
      : [];
    const onMap = flats.filter((id) =>
      state.cells.some((cell) => cell.h3Index === id),
    );
    return [
      ...new Set([...shortlistPanel.getTableIds(), ...areas, ...onMap]),
    ];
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
    // Only the missing buses may reach them.
    if (state.includeBuses && !state.hasBuses) stopRemembering();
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

  function toggleComparedHex(
    h3Index: string,
    { autoOpen = true }: { readonly autoOpen?: boolean } = {},
  ): void {
    if (state.comparedHexIds.includes(h3Index)) {
      removeComparedHex(h3Index);
      return;
    }
    if (state.comparedHexIds.length >= getMaxCompared()) {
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
    // Let the reader go on choosing from Top areas without closing the drawer.
    const shouldAutoOpen =
      autoOpen &&
      prevCount === 1 &&
      nextIds.length === 2 &&
      !isMobileViewport() &&
      shortlistPanel.getTableIds().length === 0;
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
        areBusesComing(state) &&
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

  /** Set areas side by side, with what is known about each so far. */
  function getTableView(
    comparedHexIds: readonly string[],
  ): ComparisonPanelViewState {
    const mapPickActive = state.interactionMode !== "inspect";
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
    return {
      comparedHexIds,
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
      maxTotalGbp: lacksTotals(state.areaFigures)
        ? undefined
        : state.areaLimits.maxTotal,
      coupleMode: state.coupleMode,
      pinALabel: state.pinA.label,
      pinBLabel: state.pinB.label,
      selectedHexId: state.selectedHexId,
      inspectorOpen: isDetailsOpen(),
      detailsBehind: isDetailsOpen() && isCompactViewport(),
      mapPickActive,
      loading: state.loading,
      engineSource: state.engineSource,
      addingBuses: areBusesComing(state),
      quickTripPlaces: state.quickTripPlaces,
      schoolKey: state.schoolKey,
      drives: hasWay(state.accessMode, "drive"),
      officeDays: state.officeDays,
      railcard: state.railcard,
      parkingGbp: state.parkingGbp,
      homeView: state,
      failedHexIds,
    };
  }

  function refreshComparisonPanel(): void {
    const flats = savedFlats.compared;
    const view = getTableView(state.comparedHexIds);
    const visible = countCompared() > 0 && !view.mapPickActive;
    bannerHost.classList.toggle("app-shell--has-comparison", visible);
    comparisonPanel.update({
      ...view,
      flats,
      // Another would take the oldest flat out once the comparison is full.
      canAddFlat:
        flats.length > 0 &&
        flats.length < MAX_COMPARED_FLATS &&
        !savedFlats.store.full,
    });
    shortlistPanel.refreshTable();
    void loadNearestPlaces();
  }

  function restoreFocusAfterComparisonHidden(): void {
    if (focusDetails()) return;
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
    /** List the areas whose details are on screen, side by side. */
    getTabledHexIds: (): readonly string[] =>
      state.comparisonOpen ? getComparedHexIds() : shortlistPanel.getTableIds(),
    getTableView,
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
    showPlaces(): void {
      comparisonPanel.showPlaces();
      shortlistPanel.refreshTable();
    },
    dispose: (): void => comparisonPanel.dispose(),
  };
}
