/** Draw the button that opens Top areas, and the drawer around its parts. */
import "./topAreas.css";
import type { RefObject } from "react";
import type { ComparisonPanelViewState } from "../comparison/panel";
import { ExpandButton } from "../expandButton";
import { Explain } from "../explain";
import { notes } from "../figureInfo";
import { useSheetSwipe } from "../useSheetSwipe";
import { AreaTable } from "./areaTable";
import { Chart } from "./chart";
import type { ChartFigures } from "./chartFigures";
import {
  Caption,
  CrimeChoices,
  SortChoices,
  WeightChoices,
} from "./controls";
import { ExportButtons } from "./exportButtons";
import { AreaList } from "./list";
import type { ShortlistPanelHandlers, ShortlistPanelViewState } from "./panel";
import type { ShortlistArea } from "./ranking";
import { describeSearch } from "./words";

/** What the buttons do to the panel itself, or once it has closed. */
export interface FrameActions {
  readonly onToggle: () => void;
  readonly onClose: () => void;
  readonly onSwipeAway: () => void;
  readonly onToggleChart: () => void;
  readonly onToggleTuning: () => void;
  readonly onToggleLarge: () => void;
  readonly onPickArea: (area: ShortlistArea) => void;
  readonly onPickHex: (h3Index: string) => void;
}

interface FrameProps {
  readonly view: ShortlistPanelViewState;
  readonly areas: readonly ShortlistArea[];
  /** The areas to set side by side, which outlast a wait for new totals. */
  readonly tableAreas: readonly ShortlistArea[];
  readonly figures: ChartFigures | undefined;
  /** What to set side by side, while there is room for it. */
  readonly table: ComparisonPanelViewState | undefined;
  readonly isExpanded: boolean;
  /** Whether the drawer covers most of the map. */
  readonly isLarge: boolean;
  /** Whether the chart is in place of the list. */
  readonly isChart: boolean;
  readonly isTuning: boolean;
  readonly toggleRef: RefObject<HTMLButtonElement | null>;
  readonly handlers: ShortlistPanelHandlers;
  readonly actions: FrameActions;
}

export function Frame({
  view,
  areas,
  tableAreas,
  figures,
  table,
  isExpanded,
  isLarge,
  isChart,
  isTuning,
  toggleRef,
  handlers,
  actions,
}: FrameProps) {
  const drawerRef = useSheetSwipe({
    name: "shortlist-drawer",
    isOpen: isExpanded,
    // Cover a phone's map, which the chart doesn't need.
    isTall: isChart,
    onDismiss: actions.onSwipeAway,
  });
  return (
    <>
      <button
        ref={toggleRef}
        type="button"
        className="shortlist-toggle"
        aria-expanded={isExpanded}
        aria-controls="shortlist-drawer"
        onClick={actions.onToggle}
      >
        <span className="shortlist-toggle__label">
          {view.loading && areas.length === 0
            ? "Top areas"
            : `Top areas (${areas.length})`}
        </span>
        <span className="shortlist-toggle__chevron" aria-hidden="true">
          {isExpanded ? "\u25be" : "\u25b4"}
        </span>
      </button>
      {/* Dragging and phone heights add classes here, so keep this one fixed. */}
      <section
        ref={drawerRef}
        id="shortlist-drawer"
        className="shortlist-drawer"
        // The styles hide the list or the chart, so each keeps its scrolling.
        data-view={isChart ? "chart" : table ? "table" : "list"}
        aria-label="Top areas"
        hidden={!isExpanded}
      >
        <header className="shortlist-drawer__header">
          <div className="shortlist-drawer__heading">
            <h2 className="shortlist-drawer__title" aria-label="Top areas">
              Top areas
              <Explain name="Top areas" note={notes.best} />
            </h2>
            <p className="shortlist-drawer__subtitle">
              {describeSearch(view)}
            </p>
          </div>
          <button
            type="button"
            className="shortlist-export-btn cost-chart-toggle"
            onClick={actions.onToggleChart}
          >
            {isChart ? (isLarge ? "Show table" : "Show list") : "Show chart"}
          </button>
          <ExpandButton isExpanded={isLarge} onToggle={actions.onToggleLarge} />
          <button
            type="button"
            className="shortlist-drawer__close"
            aria-label="Close top areas"
            onClick={actions.onClose}
          >
            {"\u00d7"}
          </button>
        </header>
        <SortChoices view={view} onChange={handlers.onSortChange} />
        <Caption
          view={view}
          hasCosts={!table && areas.length > 0}
          isTuning={isTuning}
          onToggleTuning={actions.onToggleTuning}
        />
        <div
          id="shortlist-tuning"
          className="shortlist-tuning"
          hidden={!isTuning}
        >
          <WeightChoices view={view} onChange={handlers.onWeightsChange} />
          <CrimeChoices view={view} onChange={handlers.onMaxCrimeChange} />
        </div>
        <AreaList
          view={view}
          areas={areas}
          onPick={actions.onPickArea}
          onLoosen={handlers.onLoosen}
          onToggleCompare={handlers.onToggleCompare}
        />
        {table && (
          <AreaTable
            view={view}
            areas={tableAreas}
            table={table}
            handlers={handlers}
            onPick={actions.onPickArea}
          />
        )}
        <ExportButtons view={view} areas={areas} />
        <Chart
          figures={figures}
          selectedHexId={view.selectedHexId}
          onPick={actions.onPickHex}
        />
      </section>
    </>
  );
}
