/** Draw the button that opens the comparison, and the tray around its table. */
import { useRef, type RefObject } from "react";
import { isMobileViewport } from "../../app/viewport";
import { MAX_COMPARED_ON_PHONES } from "../../state/appState";
import { formatRentBedroomShortLabel } from "../../worker/types";
import { classNames } from "../classNames";
import { ShareButton, useShare } from "../shareButton";
import { useSheetSwipe } from "../useSheetSwipe";
import { formatCompareLabel, getColumns } from "./columns";
import type { HeadingActions } from "./headings";
import { KeepNote } from "./keepNote";
import type { ComparisonPanelHandlers, ComparisonPanelViewState } from "./panel";
import { Table } from "./table";

interface FrameProps {
  readonly view: ComparisonPanelViewState;
  readonly isOpen: boolean;
  readonly isFullScreen: boolean;
  readonly toggleRef: RefObject<HTMLButtonElement | null>;
  readonly fullScreenRef: RefObject<HTMLButtonElement | null>;
  readonly handlers: ComparisonPanelHandlers;
  readonly headingActions: HeadingActions;
  readonly onToggleFullScreen: () => void;
}

function describeSettings(view: ComparisonPanelViewState): string {
  const areas = view.comparedHexIds.length;
  const flats = view.flats?.length ?? 0;
  // Say how many there are if some are out of sight.
  const hidesSome = isMobileViewport() && areas > MAX_COMPARED_ON_PHONES;
  return [
    flats > 0 && `${flats} ${flats === 1 ? "flat" : "flats"}`,
    (hidesSome || (areas > 0 && flats > 0)) &&
      `${areas} ${areas === 1 ? "area" : "areas"}`,
    formatRentBedroomShortLabel(view.rentBedrooms),
    view.trip === "evening" ? "Weekday Evening" : "Weekday Morning",
    view.coupleMode && "Couple overlap",
    view.engineSource === "demo" && "Made-up figures",
    view.addingBuses && "Buses loading",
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
  const { onToggleOpen, onClearAll, onShare } = handlers;
  const flats = view.flats?.length ?? 0;
  // Leave longer to read about the flats.
  const sharing = useShare(() => onShare!(), flats > 0 ? 6000 : 2000);
  const isShared = sharing.result === "copied" || sharing.result === "sent";
  const leftOut =
    isShared && flats > 0
      ? `Your ${flats === 1 ? "flat isn't" : `${flats} flats aren't`} in it.`
      : "";
  // Five buttons don't fit a small phone, so make room to say what happened.
  const isTight = view.canAddFlat && isMobileViewport();
  const trayRef = useSheetSwipe({
    name: "comparison-tray",
    isOpen,
    onDismiss: () => onToggleOpen(false),
  });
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
            view.comparedHexIds.length + (view.flats?.length ?? 0),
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
        aria-label="Compare"
        hidden={!isOpen}
      >
        <header className="comparison-tray__header">
          <div className="comparison-tray__heading">
            <h2 className="comparison-tray__title">Compare</h2>
            <p className="comparison-tray__subtitle">
              {leftOut ? <strong>{leftOut}</strong> : describeSettings(view)}
            </p>
          </div>
          <div className="comparison-tray__actions">
            {onShare && view.comparedHexIds.length > 0 && (
              <ShareButton
                sharing={sharing}
                iconName={isTight ? "Share this comparison" : undefined}
                leftOut={leftOut}
              />
            )}
            {view.canAddFlat && !(isTight && sharing.status) && (
              <button
                type="button"
                className="comparison-tray__full"
                onClick={handlers.onAddFlat}
              >
                Add a flat
              </button>
            )}
            <button
              ref={fullScreenRef}
              type="button"
              className="comparison-tray__full"
              aria-label={isFullScreen ? "Exit full screen" : undefined}
              onClick={onToggleFullScreen}
            >
              {!isFullScreen ? "Full screen" : isTight ? "Exit" : "Exit full screen"}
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
                hasDetailsBehind ? "Back to details" : "Close Compare"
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
                opensAll={isFullScreen}
                hasSummary={isFullScreen}
              />
            </KeepNote>
          )}
        </div>
      </section>
    </>
  );
}
