/** The phone's top bar: a place for the search box, and chips below it. */
import type { ComponentProps } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { AppState } from "../state/appState";
import { Choice } from "./choice";
import { classNames } from "./classNames";
import { formatCompareLabel } from "./comparison/columns";
import { hasNonDefaultFilters } from "./filters/changed";

export type PhoneChip = "filters" | "compare" | "shortlist";

interface TopBarView {
  readonly state: AppState;
  /** How many areas and saved flats are being compared. */
  readonly compared: number;
  readonly topAreasCount: number;
  readonly topAreasOpen: boolean;
}

interface TopBarHandlers {
  readonly onFilters: () => void;
  readonly onTopAreas: () => void;
  readonly onCompare: () => void;
  readonly onLines: () => void;
}

/** A chip that opens and closes a panel. */
function PanelChip({
  chip,
  panelId,
  isOpen,
  ...button
}: ComponentProps<"button"> & {
  readonly chip: PhoneChip;
  readonly panelId: string;
  readonly isOpen: boolean;
}) {
  return (
    <button
      type="button"
      className={classNames(
        `mobile-chip mobile-chip--${chip}`,
        isOpen && "is-active",
      )}
      data-mobile-chip={chip}
      aria-expanded={isOpen}
      aria-controls={panelId}
      {...button}
    />
  );
}

function TopBar({
  state,
  compared,
  topAreasCount,
  topAreasOpen,
  onFilters,
  onTopAreas,
  onCompare,
  onLines,
}: TopBarView & TopBarHandlers) {
  const filtersActive = hasNonDefaultFilters(state);
  const areas = state.comparedHexIds.length;
  return (
    <>
      {/* The search box draws itself, and moves in here on phones. */}
      <div className="mobile-search-slot" />
      <div
        className="mobile-quick-chips"
        role="toolbar"
        aria-label="Map quick controls"
      >
        <PanelChip
          chip="filters"
          panelId="control-panel"
          isOpen={state.mobileSheetExpanded}
          aria-label={filtersActive ? "Filters (active)" : "Filters"}
          onClick={onFilters}
        >
          <span className="mobile-chip__icon" aria-hidden="true">
            <svg
              viewBox="0 0 16 16"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            >
              <path d="M2.5 4.5h11M4.5 8h7M6.5 11.5h3" />
            </svg>
          </span>
          <span>Filters</span>
          <span
            className="mobile-chip__dot"
            aria-hidden="true"
            hidden={!filtersActive}
          />
        </PanelChip>
        <PanelChip
          chip="shortlist"
          panelId="shortlist-drawer"
          isOpen={topAreasOpen}
          onClick={onTopAreas}
        >
          {topAreasCount > 0 ? `Top areas (${topAreasCount})` : "Top areas"}
        </PanelChip>
        <PanelChip
          chip="compare"
          panelId="comparison-tray"
          // Picking a place on the map hides the comparison for now.
          isOpen={state.comparisonOpen && state.interactionMode === "inspect"}
          hidden={compared === 0}
          onClick={onCompare}
        >
          {formatCompareLabel(areas, compared - areas)}
        </PanelChip>
        <Choice
          className="mobile-chip"
          data-mobile-chip="transit-lines"
          isChosen={state.showTransitLines}
          title="Show or hide train and tube lines"
          onClick={onLines}
        >
          Train & tube lines
        </Choice>
      </div>
    </>
  );
}

export function createTopBar(root: HTMLElement, handlers: TopBarHandlers) {
  const react = createRoot(root);
  const find = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  return {
    /** Finish before returning, as the app then moves the focus into it. */
    update: (view: TopBarView): void =>
      flushSync(() => react.render(<TopBar {...view} {...handlers} />)),
    getSearchSlot: () => find(".mobile-search-slot"),
    getChip: (chip: PhoneChip) => find(`[data-mobile-chip="${chip}"]`),
  };
}
