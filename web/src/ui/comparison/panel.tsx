/**
 * Put the comparison on the page: up to 5 areas and any saved flats, side by
 * side. The app calls this with a new view whenever something changes, and
 * React works out what to change on the page. What must touch the page
 * directly is in here, so that the components only turn a view into elements.
 */
import { createRef } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { PeopleNearby } from "../../app/people";
import type { Flat } from "../../state/flats";
import type {
  Backups,
  CommuteTimes,
  EngineSource,
  HexCommuteCell,
  HexExplanation,
  LastTrains,
  NearestPlaces,
  PinInput,
  ReliabilityMode,
  RentBedroomBand,
  SchoolKey,
  WeekdayTrip,
} from "../../worker/types";
import type { HomeView } from "../homeComparison";
import type { Railcard } from "../railcard";
import type { ShareResult } from "../shareButton";
import type { TravelOptions } from "../travelMenus";
import { classNames } from "../classNames";
import { Frame } from "./frame";
import type { HeadingActions } from "./headings";

export interface ComparisonPanelHandlers {
  readonly onSelectHex: (h3Index: string) => void;
  readonly onRemoveHex: (h3Index: string) => void;
  readonly onEditFlat?: (flat: Flat) => void;
  readonly onAddFlat?: () => void;
  /** Take a flat off the comparison, without deleting it. */
  readonly onRemoveFlat?: (flat: Flat) => void;
  readonly onClearAll: () => void;
  readonly onToggleOpen: (open: boolean) => void;
  /** Share the areas. Its button is left out without this. */
  readonly onShare?: () => Promise<ShareResult>;
  /** Called after returning to the map, which may have changed size. */
  readonly onExitFullScreen?: () => void;
  /** Optional hook to restore focus (e.g. mobile chip); returns true if handled. */
  readonly onRestoreFocus?: () => boolean;
  readonly onSchoolChange?: (key: SchoolKey) => void;
  readonly onTravelChange?: (options: Partial<TravelOptions>) => void;
  readonly getPlaces?: (h3Index: string) => NearestPlaces | undefined;
  readonly getLastTrain?: (h3Index: string) => LastTrains | undefined;
  readonly getPeople?: (h3Index: string) => PeopleNearby | undefined;
  /** Undefined while they load, and null after a failure. */
  readonly getBackups?: (h3Index: string) => Backups | null | undefined;
}

/** What the table's own menus and rows need, wherever it shows. */
export type TableHandlers = Pick<
  ComparisonPanelHandlers,
  | "getBackups"
  | "getLastTrain"
  | "getPeople"
  | "getPlaces"
  | "onSchoolChange"
  | "onTravelChange"
>;

export interface ComparisonPanelViewState {
  readonly comparedHexIds: readonly string[];
  readonly comparedExplanations: Readonly<Record<string, HexExplanation>>;
  readonly cells: readonly HexCommuteCell[];
  readonly open: boolean;
  readonly activeMode: ReliabilityMode;
  readonly trip: WeekdayTrip;
  readonly times: CommuteTimes;
  readonly rentBedrooms: RentBedroomBand;
  readonly maxRentGbp: number;
  readonly maxTotalGbp?: number;
  readonly coupleMode: boolean;
  readonly pinALabel: string;
  readonly pinBLabel: string;
  readonly selectedHexId: string | null;
  readonly inspectorOpen: boolean;
  /** Whether closing this tray brings back area details it now covers. */
  readonly detailsBehind?: boolean;
  readonly mapPickActive?: boolean;
  readonly loading: boolean;
  readonly engineSource: EngineSource;
  /** Whether the times may still change, and so which is the best. */
  readonly addingBuses?: boolean;
  readonly quickTripPlaces?: readonly PinInput[];
  readonly schoolKey?: SchoolKey;
  /** Whether the reader has a car for places nearby. */
  readonly drives?: boolean;
  readonly officeDays?: number;
  readonly railcard?: Railcard;
  readonly parkingGbp?: number;
  readonly homeView?: HomeView;
  /** Saved flats to show in columns of their own, before the areas. */
  readonly flats?: readonly Flat[];
  /** Whether to offer another flat, if there is one already and still room. */
  readonly canAddFlat?: boolean;
  /** Areas whose details could not be worked out. */
  readonly failedHexIds?: readonly string[];
}

export type ComparisonPanel = ReturnType<typeof createComparisonPanel>;

export function createComparisonPanel(
  container: HTMLElement,
  handlers: ComparisonPanelHandlers,
) {
  const root = createRoot(container);
  const toggleRef = createRef<HTMLButtonElement>();
  const fullScreenRef = createRef<HTMLButtonElement>();
  let view: ComparisonPanelViewState | undefined;
  let isOpen = false;
  let isFullScreen = false;
  let isDisposed = false;
  container.className = "comparison-panel";
  container.hidden = true;

  const headingActions: HeadingActions = {
    onSelect({ hexId }) {
      setFullScreen(false);
      handlers.onSelectHex(hexId);
    },
    onRemove({ flat, hexId }) {
      if (flat) handlers.onRemoveFlat?.(flat);
      else handlers.onRemoveHex(hexId);
    },
    onEditFlat: (flat) => handlers.onEditFlat?.(flat),
  };

  /**
   * Draw the latest view before returning. The app redraws its panels, then
   * at once measures the tray to keep places on the map clear of it, and
   * moves the focus if what had it has gone. React would otherwise draw a
   * moment later. This can go once all of the panels use React.
   */
  function draw(): void {
    // Answers that the app asked for can still arrive after the page closes.
    if (!view || isDisposed) return;
    container.className = classNames(
      "comparison-panel",
      isOpen && "comparison-panel--expanded",
      view.inspectorOpen && "comparison-panel--inspector-open",
      isFullScreen && "comparison-panel--full",
    );
    const frame = (
      <Frame
        view={view}
        isOpen={isOpen}
        isFullScreen={isFullScreen}
        toggleRef={toggleRef}
        fullScreenRef={fullScreenRef}
        handlers={handlers}
        headingActions={headingActions}
        onToggleFullScreen={() => {
          if (isFullScreen) exitFullScreen();
          else setFullScreen(true);
        }}
      />
    );
    flushSync(() => root.render(frame));
  }

  /**
   * Fill the window, or go back. This is a layout, because iPhones don't let
   * a page use the browser's own full screen.
   */
  function setFullScreen(isOn: boolean): void {
    if (isOn === isFullScreen) return;
    isFullScreen = isOn;
    // Keep focus and screen readers off everything this now covers. Notes and
    // menus still work, as they open outside the app's own element.
    for (const other of container.parentElement?.children ?? []) {
      if (other !== container) other.toggleAttribute("inert", isOn);
    }
    draw();
  }

  function exitFullScreen(): void {
    setFullScreen(false);
    fullScreenRef.current!.focus({ preventScroll: true });
    handlers.onExitFullScreen?.();
  }

  // Listen from the start, to hear Escape before the area details behind this.
  function closeOnEscape(event: KeyboardEvent): void {
    if (
      event.key !== "Escape" ||
      !isOpen ||
      getComputedStyle(container).display === "none"
    ) {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (isFullScreen) exitFullScreen();
    else handlers.onToggleOpen(false);
  }
  window.addEventListener("keydown", closeOnEscape);

  return {
    update(next: ComparisonPanelViewState): void {
      const wasOpen = isOpen;
      const hadFocus =
        document.activeElement !== toggleRef.current &&
        container.contains(document.activeElement);
      view = next;
      const count = next.comparedHexIds.length + (next.flats?.length ?? 0);
      container.hidden = count === 0 || Boolean(next.mapPickActive);
      isOpen = next.open && !container.hidden;
      // Leaving full screen draws too, so don't draw twice.
      if (!isOpen && isFullScreen) setFullScreen(false);
      else draw();
      // The focus can't stay in a closed tray, so give it to what opens it.
      if (wasOpen && !isOpen && hadFocus && !container.hidden) {
        if (!handlers.onRestoreFocus?.()) toggleRef.current!.focus();
      }
    },
    /** Name the places behind the walking times, once those have loaded. */
    showPlaces(): void {
      if (isOpen) draw();
    },
    dispose(): void {
      setFullScreen(false);
      window.removeEventListener("keydown", closeOnEscape);
      isDisposed = true;
      root.unmount();
    },
  };
}
