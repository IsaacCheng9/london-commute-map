/** Rank the best areas, and chart what a longer commute would save. */
import { tryGetHexCenter } from "../shared/h3";
import { describeAreaLimits, lacksTotals } from "../map/areaLimits";
import { MAX_RENT_UNCAPPED_GBP } from "../map/hexLayer";
import type { CommuteMapController } from "../map/mapController";
import { rankWhatMatters } from "../map/whatMatters";
import { areBusesComing } from "../state/appState";
import type { ControlPanel } from "../ui/controlPanel";
import { formatWorkplaceWithWalk } from "../ui/officeWalk";
import {
  createShortlistPanel,
  type ShortlistPanelHandlers,
} from "../ui/topAreas/panel";
import type { ShortlistArea, ShortlistSortBy } from "../ui/topAreas/ranking";
import {
  areShortlistWeightsEqual,
  sanitizeShortlistWeights,
  type ShortlistWeights,
} from "../ui/topAreas/weights";
import { hasWay } from "../worker/types";
import type { ComparedAreas } from "./comparedAreas";
import type { LooserLimitFinder } from "./looserLimits";
import type { MapTotals } from "./mapTotals";
import type { MapView } from "./mapView";
import type { PhoneBar } from "./phoneBar";
import { state, type SetState } from "./store";
import {
  canDockList,
  getMaxCompared,
  isCompactViewport,
  isMobileViewport,
} from "./viewport";

export interface TopAreasNeeds {
  readonly shortlistEl: HTMLElement;
  readonly isDetailsOpen: () => boolean;
  readonly setState: SetState<
    | "interactionMode"
    | "mobileSheetExpanded"
    | "shortlistSort"
    | "shortlistWeights"
    | "maxCrimePer1k"
  >;
  readonly mapController: Pick<
    CommuteMapController,
    "setInteractionMode" | "setNumbers"
  >;
  readonly flyTo: MapView["flyTo"];
  readonly checkAgain: MapView["checkAgain"];
  readonly controlPanel: Pick<ControlPanel, "closeSavedPopover">;
  readonly focusChip: PhoneBar["focusChip"];
  readonly totals: Pick<
    MapTotals,
    "allowedAreas" | "areaTotals" | "areasPending"
  >;
  readonly looserLimits: Pick<LooserLimitFinder, "latest">;
  readonly loosen: ShortlistPanelHandlers["onLoosen"];
  readonly areExtrasLoading: () => boolean;
  readonly selectHex: (
    h3Index: string,
    options: { readonly focusInspectorOnNarrow: boolean },
  ) => Promise<void>;
  readonly refreshSteps: () => void;
  readonly dismissInspectorForMobileSheet: () => void;
  readonly closePopovers: () => void;
  readonly closeSheets: () => boolean;
  readonly comparedAreas: Pick<
    ComparedAreas,
    "getTableView" | "refreshComparedExplanations" | "toggleComparedHex"
  >;
  readonly table: ShortlistPanelHandlers["table"];
  readonly refreshHome: () => Promise<void>;
  readonly refreshMobileChrome: () => void;
  readonly refreshControlPanel: () => void;
  readonly refreshVisualLayers: () => void;
  readonly refreshTotals: () => Promise<void>;
}

export function createTopAreas({
  shortlistEl,
  isDetailsOpen,
  setState,
  mapController,
  flyTo,
  checkAgain,
  controlPanel,
  focusChip,
  totals,
  looserLimits,
  loosen,
  areExtrasLoading,
  selectHex,
  refreshSteps,
  dismissInspectorForMobileSheet,
  closePopovers,
  closeSheets,
  comparedAreas,
  table,
  refreshHome,
  refreshMobileChrome,
  refreshControlPanel,
  refreshVisualLayers,
  refreshTotals,
}: TopAreasNeeds) {
  /**
   * Open a listed area. Going on from another area's details leaves the focus
   * alone, or a screen reader would lose the button that was pressed.
   */
  function openArea(hexId: string, focusInspectorOnNarrow = true): void {
    if (isCompactViewport() || canDockList()) {
      // Hold the map still while going through areas, unless one is hidden.
      checkAgain();
    } else {
      const center = tryGetHexCenter(hexId);
      if (center) flyTo(center[1], center[0], 12);
    }
    void selectHex(hexId, { focusInspectorOnNarrow });
  }

  const shortlistPanel = createShortlistPanel(shortlistEl, {
    onSelectArea: (area: ShortlistArea) => {
      setState({ interactionMode: "inspect", mobileSheetExpanded: false });
      mapController.setInteractionMode("inspect");
      openArea(area.hexId);
    },
    onSelectHex: (hexId) => openArea(hexId),
    onNumber: (hexIds) => {
      mapController.setNumbers(hexIds, (id) => shortlistPanel.pickHex(id));
      refreshSteps();
    },
    onSortChange: (shortlistSort: ShortlistSortBy) => {
      if (shortlistSort === state.shortlistSort) {
        return;
      }
      setState({ shortlistSort });
      refreshControlPanel();
      void refreshTotals();
    },
    onWeightsChange: (nextWeights: ShortlistWeights) => {
      const sanitized = sanitizeShortlistWeights(nextWeights);
      if (areShortlistWeightsEqual(sanitized, state.shortlistWeights)) {
        return;
      }
      setState({ shortlistWeights: sanitized });
      refreshControlPanel();
    },
    onLoosen: loosen,
    onMaxCrimeChange: (maxCrimePer1k: number | null) => {
      const effectiveCap = state.hasCrime ? maxCrimePer1k : null;
      if (effectiveCap === state.maxCrimePer1k) {
        return;
      }
      setState({ maxCrimePer1k: effectiveCap });
      refreshVisualLayers();
    },
    onExpandChange: (expanded: boolean) => {
      if (expanded) {
        controlPanel.closeSavedPopover(false);
        closePopovers();
        dismissInspectorForMobileSheet();
        closeSheets();
      }
      refreshMobileChrome();
      if (expanded) {
        refreshControlPanel();
      }
    },
    onNeedTotals: () => void refreshTotals(),
    onRestoreFocus: () => {
      if (!isMobileViewport()) {
        return false;
      }
      focusChip("shortlist");
      return true;
    },
    getTable: comparedAreas.getTableView,
    onTableChange: () => {
      void comparedAreas.refreshComparedExplanations();
      void refreshHome();
    },
    onToggleCompare: comparedAreas.toggleComparedHex,
    table,
  });

  function refreshShortlistPanel(): void {
    // Its rows, ranking and exports all show crime.
    const extrasLoading = areExtrasLoading();
    const pending = extrasLoading || totals.areasPending();
    shortlistPanel.update({
      cells: pending ? [] : state.cells,
      mode: state.mode,
      maxCutoffMins: state.maxCutoffMins,
      maxChanges: state.maxChanges,
      maxRentGbp:
        state.maxRentGbp >= MAX_RENT_UNCAPPED_GBP ? null : state.maxRentGbp,
      rentBedrooms: state.rentBedrooms,
      maxCrimePer1k: state.hasCrime ? state.maxCrimePer1k : null,
      hasCrime: state.hasCrime,
      allowedAreas: totals.allowedAreas,
      areaTotals: totals.areaTotals,
      areaTravel: state.areaTravel,
      upTo: state.areaTravel?.upTo,
      nearStations: state.nearStations,
      looser: looserLimits.latest,
      totalsUnavailable: lacksTotals(state.areaFigures),
      parkingGbp: hasWay(state.accessMode, "drive") ? state.parkingGbp : undefined,
      areaLimitsLabel: totals.allowedAreas
        ? describeAreaLimits(
            state.areaFigures,
            state.areaLimits,
            state.schoolKey,
          )
        : undefined,
      addingBuses: areBusesComing(state),
      engineSource: state.engineSource,
      sortBy: state.shortlistSort,
      weights: state.shortlistWeights,
      whatMatters: rankWhatMatters(
        state.areaFigures,
        state.whatMatters,
        state.schoolKey,
      ),
      officeDays: state.officeDays,
      railcard: state.railcard,
      coupleMode: state.coupleMode,
      workplaceLabel: formatWorkplaceWithWalk(state.pinA),
      secondWorkplaceLabel: state.coupleMode
        ? formatWorkplaceWithWalk(state.pinB)
        : undefined,
      loading: state.loading || pending,
      onlyTotalsPending: pending && !extrasLoading && !state.loading,
      selectedHexId: state.selectedHexId,
      pinnedHexIds: state.comparedHexIds,
      maxCompared: getMaxCompared(),
      inspectorOpen: isDetailsOpen(),
      mapPickActive: state.interactionMode !== "inspect",
    });
  }

  return {
    shortlistPanel,
    openArea,
    refreshShortlistPanel,
  };
}
