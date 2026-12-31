/** Draw the button that opens the comparison, and the tray around its table. */
import { useLayoutEffect, useRef, type RefObject } from "react";
import { MAX_COMPARED_HEXES } from "../../state/appState";
import { formatRentBedroomShortLabel } from "../../worker/types";
import {
  attachSheetSwipeDismiss,
  createSheetHandle,
  type SheetSwipeDismissHandle,
} from "../sheetSwipe";
import { classNames } from "./classNames";
import { formatCompareLabel, getColumns } from "./columns";
import type { HeadingActions } from "./headings";
import { KeepNote } from "./keepNote";
import type { ComparisonPanelHandlers, ComparisonPanelViewState } from "./panel";
import { Table } from "./table";

export interface FrameProps {
  readonly view: ComparisonPanelViewState;
  readonly isOpen: boolean;
  readonly isFullScreen: boolean;
  readonly toggleRef: RefObject<HTMLButtonElement | null>;
  readonly fullScreenRef: RefObject<HTMLButtonElement | null>;
  readonly handlers: ComparisonPanelHandlers;
  readonly headingActions: HeadingActions;
  readonly onToggleFullScreen: () => void;
}

/** Let a phone's sheet be dragged taller, back down and then away. */
function useSheetSwipe(isOpen: boolean, onDismiss: () => void) {
  const sheet = useRef<HTMLElement>(null);
  const swipe = useRef<SheetSwipeDismissHandle>(null);
  useLayoutEffect(() => {
    const sheetEl = sheet.current!;
    const handleEl = createSheetHandle("sheet-handle comparison-tray__handle");
    // React leaves this alone, as it only touches what it made itself.
    sheetEl.prepend(handleEl);
    swipe.current = attachSheetSwipeDismiss({
      sheetEl,
      handleEl,
      headerSelector: ".comparison-tray__handle, .comparison-tray__header",
      isActive: () => !sheetEl.hidden,
      onDismiss,
    });
    return () => swipe.current!.destroy();
  }, []);
  // Drop a drag under way when the sheet closes, and open at the lower height.
  useLayoutEffect(() => {
    if (!isOpen) swipe.current!.reset();
  });
  return sheet;
}

function describeSettings(view: ComparisonPanelViewState): string {
  const areas = view.comparedHexIds.length;
  const flats = view.flats?.length ?? 0;
  return [
    flats > 0 && `${flats} ${flats === 1 ? "flat" : "flats"}`,
    areas > 0 && flats > 0 && `${areas} of ${MAX_COMPARED_HEXES} areas`,
    formatRentBedroomShortLabel(view.rentBedrooms),
    view.trip === "evening" ? "Weekday Evening" : "Weekday Morning",
    view.coupleMode && "Couple overlap",
    view.engineSource === "demo" && "Illustrative",
  ]
    .filter(Boolean)
    .join(" \u00b7 ");
}

export function Frame({
  view,
  isOpen,
  isFullScreen,
  toggleRef,
  fullScreenRef,
  handlers,
  headingActions,
  onToggleFullScreen,
}: FrameProps) {
  const { onToggleOpen, onClearAll } = handlers;
  const trayRef = useSheetSwipe(isOpen, () => onToggleOpen(false));
  const scrollerRef = useRef<HTMLDivElement>(null);
  const hasDetailsBehind = view.detailsBehind === true;
  const columns = isOpen ? getColumns(view) : [];
  return (
    <>
      <button
        ref={toggleRef}
        type="button"
        className="comparison-toggle"
        aria-expanded={isOpen}
        aria-controls="comparison-tray"
        onClick={() => onToggleOpen(!view.open)}
      >
        <span className="comparison-toggle__label">
          {formatCompareLabel(
            view.comparedHexIds.length,
            view.flats?.length ?? 0,
          )}
        </span>
        <span className="comparison-toggle__chevron" aria-hidden="true">
          {isOpen ? "\u25be" : "\u25b4"}
        </span>
      </button>
      {/* Dragging and phone heights add classes here, so keep this one fixed. */}
      <section
        ref={trayRef}
        id="comparison-tray"
        className="comparison-tray"
        aria-label="Area comparison"
        hidden={!isOpen}
      >
        <header className="comparison-tray__header">
          <div className="comparison-tray__heading">
            <h2 className="comparison-tray__title">Area comparison</h2>
            <p className="comparison-tray__subtitle">
              {describeSettings(view)}
            </p>
          </div>
          <div className="comparison-tray__actions">
            <button
              ref={fullScreenRef}
              type="button"
              className="comparison-tray__full"
              onClick={onToggleFullScreen}
            >
              {isFullScreen ? "Exit full screen" : "Full screen"}
            </button>
            <button
              type="button"
              className="comparison-tray__clear"
              onClick={onClearAll}
            >
              Clear all
            </button>
            <button
              type="button"
              className={classNames(
                "comparison-tray__close",
                hasDetailsBehind && "comparison-tray__close--back",
              )}
              aria-label={
                hasDetailsBehind ? "Back to details" : "Collapse area comparison"
              }
              onClick={({ currentTarget }) => {
                // Safari doesn't focus a button that is pressed, and closing
                // passes on the focus only from inside the tray.
                currentTarget.focus();
                onToggleOpen(false);
              }}
            >
              {hasDetailsBehind ? "Back to details" : "\u00d7"}
            </button>
          </div>
        </header>
        <div ref={scrollerRef} className="comparison-table-wrap">
          {isOpen && (
            <KeepNote
              scroller={scrollerRef}
              isLoaded={columns.every(({ exp }) => exp)}
            >
              <Table
                view={view}
                columns={columns}
                handlers={handlers}
                headingActions={headingActions}
              />
            </KeepNote>
          )}
        </div>
      </section>
    </>
  );
}
