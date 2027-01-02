/**
 * Put Top areas on the page: a button, and a drawer that lists the best areas
 * under the current filters, or charts what a longer commute would save. The
 * app calls this with a new view whenever something changes, and React works
 * out what to change on the page. What must touch the page directly is in
 * here, so that the components only turn a view into elements.
 */
import { createRef } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { canDockList, isShown } from "../../app/viewport";
import type {
  AreaTravel,
  EngineSource,
  HexCommuteCell,
  MaxChanges,
  RentBedroomBand,
} from "../../worker/types";
import type { ListedArea, Steps } from "../areaDetails/steps";
import { formatLabel, labelArea } from "../areaName";
import { classNames } from "../classNames";
import type {
  ComparisonPanelViewState,
  TableHandlers,
} from "../comparison/panel";
import type { LooserLimit, LooserLimits } from "../findLooserLimits";
import { EXPANDED_CLASS, onTooNarrowToExpand } from "../expandButton";
import type { Railcard } from "../railcard";
import {
  getChartFigures,
  type ChartFigures,
  type ChartView,
} from "./chartFigures";
import { Frame, type FrameActions } from "./frame";
import {
  buildTopAreasShortlist,
  type BuildTopAreasShortlistOptions,
  type ShortlistArea,
  type ShortlistSortBy,
} from "./ranking";
import type { ShortlistWeights } from "./weights";

/** The most areas that fit side by side in the narrowest expanded drawer. */
const MAX_TABLE_AREAS = 5;

export interface ShortlistPanelHandlers {
  readonly onSelectArea: (area: ShortlistArea) => void;
  /** Open an area picked on the chart, which can be any on the map. */
  readonly onSelectHex: (h3Index: string) => void;
  /** Number the listed areas on the map, or none once the list is closed. */
  readonly onNumber: (hexIds: readonly string[]) => void;
  readonly onSortChange: (sortBy: ShortlistSortBy) => void;
  readonly onWeightsChange: (weights: ShortlistWeights) => void;
  readonly onLoosen: (settings: LooserLimit["settings"]) => void;
  readonly onMaxCrimeChange: (maxCrimePer1k: number | null) => void;
  readonly onExpandChange: (expanded: boolean) => void;
  /** Ask for totals, as nothing may have needed them while this was closed. */
  readonly onNeedTotals: () => void;
  /** Restore focus (e.g. mobile chip); returns true if handled. */
  readonly onRestoreFocus: () => boolean;
  /** Return what is known so far about areas to set side by side. */
  readonly getTable: (hexIds: readonly string[]) => ComparisonPanelViewState;
  /** Ask for the rest, as the table now has other areas. */
  readonly onTableChange: () => void;
  /** Add an area to the reader's own comparison, or take it off. */
  readonly onToggleCompare: (h3Index: string) => void;
  readonly table: TableHandlers;
}

/** The limits and ranking to list areas by, and what else the drawer says. */
export interface ShortlistPanelViewState
  extends BuildTopAreasShortlistOptions {
  readonly cells: readonly HexCommuteCell[];
  readonly rentBedrooms: RentBedroomBand;
  /** Null for no limit, and when the data has no crime. */
  readonly maxCrimePer1k: number | null;
  readonly hasCrime: boolean;
  readonly sortBy: ShortlistSortBy;
  readonly weights: ShortlistWeights;
  readonly maxChanges: MaxChanges;
  /** What would bring areas back, if no area fits and it is worked out. */
  readonly looser?: LooserLimits;
  /** Say when the data lacks a part of the total, so it cannot rank by it. */
  readonly totalsUnavailable?: boolean;
  /** Describe the area limits when any apply. */
  readonly areaLimitsLabel?: string;
  /** Whether the times may still change, and so which areas fit. */
  readonly addingBuses?: boolean;
  readonly engineSource?: EngineSource;
  readonly officeDays?: number;
  readonly railcard?: Railcard;
  /** Daily parking price, while driving is on. */
  readonly parkingGbp?: number;
  readonly coupleMode: boolean;
  readonly workplaceLabel?: string;
  /** Left out with one workplace. */
  readonly secondWorkplaceLabel?: string;
  readonly loading: boolean;
  /** Whether only the total costs that choose the areas are on their way. */
  readonly onlyTotalsPending?: boolean;
  readonly selectedHexId: string | null;
  /** The areas in the reader's own comparison. */
  readonly pinnedHexIds: readonly string[];
  /** Most areas that can be compared at once on this viewport. */
  readonly maxCompared?: number;
  /** Per-area travel prices and route lines, once loaded. */
  readonly areaTravel?: AreaTravel;
  readonly inspectorOpen: boolean;
  readonly mapPickActive?: boolean;
}

export type ShortlistPanel = ReturnType<typeof createShortlistPanel>;

export function createShortlistPanel(
  container: HTMLElement,
  handlers: ShortlistPanelHandlers,
) {
  const root = createRoot(container);
  const toggleRef = createRef<HTMLButtonElement>();
  let view: ShortlistPanelViewState | undefined;
  let areas: readonly ShortlistArea[] = [];
  let tableAreas: readonly ShortlistArea[] = [];
  let chartView: ChartView | undefined;
  let figures: ChartFigures | undefined;
  let isExpanded = false;
  let isLarge = false;
  /** Whether the list only closed to make way for one of its areas. */
  let isStepping = false;
  let shownTable = "";
  let shownPlace = "";
  let isChart = false;
  let isTuning = false;
  let listTop = 0;
  let isDisposed = false;
  const listening = new AbortController();
  container.className = "shortlist-panel";

  const actions: FrameActions = {
    onToggle() {
      if (isExpanded) collapse();
      else expand();
    },
    onClose: () => collapse(true),
    onSwipeAway: () => collapse(hasFocus()),
    onToggleChart() {
      isChart = !isChart;
      drawChosen();
    },
    onToggleTuning() {
      isTuning = !isTuning;
      draw();
    },
    onToggleLarge: () => setLarge(!isLarge),
    onPickArea(area) {
      makeWay();
      handlers.onSelectArea(area);
    },
    onPickHex: pickHex,
  };

  function pickHex(h3Index: string): void {
    makeWay();
    handlers.onSelectHex(h3Index);
  }

  /** Move beside the details of an area, or close if there is no room. */
  function makeWay(): void {
    if (isLarge) setLarge(false);
    if (canDockList()) return;
    collapse(true);
    isStepping = true;
  }

  /** Return the areas in the list or under the chart, whichever is chosen. */
  function getListed(): readonly ListedArea[] {
    if (view?.mapPickActive || !(isExpanded || isStepping)) return [];
    return isChart
      ? (figures?.deals ?? []).map((deal) => ({
          hexId: deal.h3Index,
          name: formatLabel(labelArea(deal.h3Index, deal.station)),
        }))
      : areas.map(({ hexId, stationName }) => ({
          hexId,
          name: formatLabel(labelArea(hexId, stationName)),
        }));
  }

  /**
   * Draw the latest view before returning. The app redraws its panels, then
   * at once moves the focus if what had it has gone. React would otherwise
   * draw a moment later. This can go once all of the panels use React.
   */
  function draw(): void {
    // Answers that the app asked for can still arrive after the page closes.
    if (!view || isDisposed) return;
    container.className = classNames(
      "shortlist-panel",
      isExpanded && "shortlist-panel--expanded",
      view.inspectorOpen && "shortlist-panel--inspector-open",
      isLarge && EXPANDED_CLASS,
    );
    const tableIds = getTableIds();
    const frame = (
      <Frame
        view={view}
        areas={areas}
        tableAreas={tableAreas}
        figures={figures}
        table={tableIds.length > 0 ? handlers.getTable(tableIds) : undefined}
        isExpanded={isExpanded}
        isLarge={isLarge}
        isChart={isChart}
        isTuning={isTuning}
        toggleRef={toggleRef}
        handlers={handlers}
        actions={actions}
      />
    );
    const list = container.querySelector(".shortlist-list");
    // A hidden list has no height, and can forget where it was.
    if (list?.clientHeight) listTop = list.scrollTop;
    flushSync(() => root.render(frame));
    // Chrome goes to the top if the focused row goes, or follows a row to its
    // new rank.
    if (list?.clientHeight) list.scrollTop = listTop;
    handlers.onNumber(getListed().map(({ hexId }) => hexId));
    const place = `${view.selectedHexId} ${view.inspectorOpen}`;
    if (place !== shownPlace) {
      shownPlace = place;
      // The list can lose height as it moves, or a number can be pressed.
      container
        .querySelectorAll(".shortlist-row.is-selected")
        .forEach((row) => row.scrollIntoView?.({ block: "nearest" }));
    }
    if (shownTable === tableIds.join()) return;
    shownTable = tableIds.join();
    if (shownTable) handlers.onTableChange();
  }

  /** List the areas in the table, or none while it isn't on screen. */
  const getTableIds = (): readonly string[] =>
    isLarge && !isChart ? tableAreas.map(({ hexId }) => hexId) : [];

  /** Cover most of the map, or go back to the list beside it. */
  function setLarge(isOn: boolean): void {
    const { activeElement } = document;
    const hadFocus = hasFocus();
    isLarge = isOn;
    draw();
    // The table goes as the drawer shrinks, and a narrow window hides the
    // button.
    if (!hadFocus || isShown(activeElement!)) return;
    const button = container.querySelector<HTMLElement>(".expand-button")!;
    const close = container.querySelector<HTMLElement>(
      ".shortlist-drawer__close",
    )!;
    (isShown(button) ? button : close).focus({ preventScroll: true });
  }
  onTooNarrowToExpand(() => {
    if (isLarge) setLarge(false);
  }, listening.signal);

  const hasFocus = () => container.contains(document.activeElement);

  const isChartShown = () => isChart && (isExpanded || isStepping);

  /** Catch up with the map, which the chart ignores while it is hidden. */
  function refreshFigures(): void {
    if (chartView && isChartShown()) figures = getChartFigures(chartView);
  }

  /** Draw the chart or the list, whichever is chosen. */
  function drawChosen(): void {
    refreshFigures();
    draw();
  }

  function expand(): void {
    if (isExpanded) return;
    const hadToggleFocus = document.activeElement === toggleRef.current;
    isExpanded = true;
    draw();
    if (hadToggleFocus) {
      container
        .querySelector<HTMLElement>(".shortlist-drawer__close")
        ?.focus({ preventScroll: true });
    }
    handlers.onExpandChange(true);
    if (isChart) drawChosen();
    handlers.onNeedTotals();
  }

  function collapse(shouldRestoreFocus = false): void {
    isStepping = false;
    if (!isExpanded) return;
    isExpanded = false;
    isLarge = false;
    draw();
    handlers.onExpandChange(false);
    if (shouldRestoreFocus && !container.hidden) {
      if (!handlers.onRestoreFocus()) toggleRef.current!.focus();
    }
  }

  // Listen from the start, to hear Escape before the area details behind this.
  function closeOnEscape(event: KeyboardEvent): void {
    if (event.key !== "Escape" || !isExpanded) return;
    // Leave the key to what hides the list, such as expanded details.
    const drawer = container.querySelector(".shortlist-drawer")!;
    if (
      getComputedStyle(container).display === "none" ||
      getComputedStyle(drawer).visibility === "hidden"
    ) {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (isLarge) setLarge(false);
    else collapse(hasFocus());
  }
  window.addEventListener("keydown", closeOnEscape);

  return {
    update(next: ShortlistPanelViewState): void {
      view = next;
      if (next.selectedHexId === null) isStepping = false;
      areas = buildTopAreasShortlist(next.cells, next);
      // Totals take a moment after a change in the table's own menus, so keep
      // it, and with it the reader's place, until the new ranking is known.
      if (!next.onlyTotalsPending) tableAreas = areas.slice(0, MAX_TABLE_AREAS);
      const isPicking = Boolean(next.mapPickActive);
      if (isPicking) collapse();
      container.hidden = isPicking;
      draw();
    },
    /** Show the same areas and figures as the map, given what it drew. */
    updateChart(next: ChartView): void {
      chartView = next;
      if (!isChartShown()) return;
      refreshFigures();
      draw();
    },
    getTableIds,
    /** Fill in the table as more is known about its areas. */
    refreshTable(): void {
      if (shownTable) draw();
    },
    pickHex,
    /** Return the open area's place in the list while the list is in use. */
    getSteps(): Steps | undefined {
      const listed = getListed();
      const at = listed.findIndex(({ hexId }) => hexId === view?.selectedHexId);
      if (at < 0) return undefined;
      return {
        ...listed[at]!,
        rank: at + 1,
        total: `${listed.length} ${isChart ? "best deals" : "top areas"}`,
        previous: listed[at - 1],
        next: listed[at + 1],
      };
    },
    isExpanded: () => isExpanded,
    getItemCount: () => areas.length,
    expand,
    collapse,
    /**
     * Close it and fold Tune away. The chart stays chosen, and the app resets
     * the rest of the view.
     */
    reset(): void {
      isTuning = false;
      collapse();
      draw();
    },
    dispose(): void {
      window.removeEventListener("keydown", closeOnEscape);
      listening.abort();
      isDisposed = true;
      root.unmount();
    },
  };
}
