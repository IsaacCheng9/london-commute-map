/**
 * Put an area's details on the page: a panel on a computer, and a sheet on a
 * phone. The app calls this with a new view whenever something changes, and
 * React works out what to change on the page. What must touch the page
 * directly is in here, so that the components only turn a view into elements.
 */
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { AreaDetailsView } from "../../app/areaDetails";
import { isShown } from "../../app/viewport";
import type { Flat } from "../../state/flats";
import type { ReliabilityMode, SchoolKey } from "../../worker/types";
import { closeTip } from "../figureInfo";
import { EXPANDED_CLASS, onTooNarrowToExpand } from "../expandButton";
import type { ShareResult } from "../shareButton";
import { attachSheetSwipeDismiss, createSheetHandle } from "../sheetSwipe";
import type { TravelOptions } from "../travelMenus";
import { Card } from "./card";
import { measureSections, type LastHeights } from "./fold";

/** What pressing something in the area details does. */
export interface AreaActions {
  readonly onClose: () => void;
  /** Make way for the expanded details, or follow their return. */
  readonly onExpandChange: (isExpanded: boolean) => void;
  readonly onToggleCompare: (h3Index: string) => void;
  readonly onShare: () => Promise<ShareResult>;
  readonly onModeChange: (mode: ReliabilityMode) => void;
  readonly onSchoolChange: (key: SchoolKey) => void;
  readonly onTravelChange: (options: Partial<TravelOptions>) => void;
  readonly onSetHome: (h3Index: string, name: string) => void;
  readonly onEditHome: () => void;
  readonly onAddFlat: (h3Index: string) => void;
  readonly onEditFlat: (flat: Flat) => void;
  readonly onOpenArea: (h3Index: string) => void;
  /** Open the next area in Top areas, or the one before. */
  readonly onStep: (h3Index: string) => void;
}

const NO_HEIGHTS: LastHeights = new Map();
/** Marks details that are for the settings before the latest change. */
const OLD_CLASS = "inspector-card--old";
/** What still works in old details, as it does not use their figures. */
const WORKS_WHEN_OLD =
  ".inspector-card__close, .expand-button, .inspector-card__handle, summary";

export function createAreaPanel(
  container: HTMLElement,
  appActions: AreaActions,
) {
  const errors: unknown[] = [];
  let isDrawing = false;
  const root = createRoot(container, {
    onUncaughtError(error) {
      if (isDrawing) errors.push(error);
      else reportError(error);
    },
  });
  const handle = createSheetHandle("inspector-card__handle");
  let shown: AreaDetailsView | null = null;
  /** The reader's choice, which outlasts hiding the card for a new map. */
  let isExpanded = false;
  const listening = new AbortController();
  container.className = "inspector-card";
  container.hidden = true;

  const focus = (selector: string): void =>
    container.querySelector<HTMLElement>(selector)?.focus({
      preventScroll: true,
    });

  const actions: AreaActions = {
    ...appActions,
    onSetHome(h3Index, name) {
      appActions.onSetHome(h3Index, name);
      // The button that was pressed has gone, so move on to what replaced it.
      focus(".home-line > .home-link");
    },
    onOpenArea(h3Index) {
      appActions.onOpenArea(h3Index);
      // Start the next area at its name, as its details replace the button.
      focus(".inspector-card__close");
      // The body scrolls instead of the card on a phone.
      container.scrollTop = 0;
      const body = container.querySelector(".inspector-card__body");
      // The card is hidden if the map is on its way to new times.
      if (body) body.scrollTop = 0;
    },
  };

  /**
   * Draw before returning. The app at once measures the card to keep places on
   * the map clear of it, and moves the focus to its buttons. React would
   * otherwise draw a moment later, and keep any error from the app.
   */
  function render(lastHeights = NO_HEIGHTS): void {
    isDrawing = true;
    flushSync(() =>
      root.render(
        <Card
          view={shown}
          actions={actions}
          lastHeights={lastHeights}
          isExpanded={isExpanded}
          onToggleExpanded={() => setExpanded(!isExpanded)}
        />,
      ),
    );
    isDrawing = false;
    // React empties the element when it first draws and after an error, but
    // otherwise leaves alone what it didn't make.
    if (!container.contains(handle)) container.prepend(handle);
    if (errors.length > 0) throw errors.splice(0)[0];
  }

  function setExpanded(isOn: boolean): void {
    const { activeElement } = document;
    isExpanded = isOn;
    // Dragging adds classes here too, so leave the others alone.
    container.classList.toggle(EXPANDED_CLASS, isOn);
    render();
    if (!container.contains(activeElement)) {
      // The focus is elsewhere, so leave it there.
    } else if (isShown(activeElement!)) {
      activeElement!.scrollIntoView?.({ block: "nearest" });
    } else {
      // Shrinking can close the section around the focus, and a narrow window
      // hides the button.
      const button = container.querySelector(".expand-button")!;
      container.scrollTop = 0;
      focus(isShown(button) ? ".expand-button" : ".inspector-card__close");
    }
    appActions.onExpandChange(isOn);
  }

  /** Go back to the normal size, and return whether that changed anything. */
  function shrink(): boolean {
    if (!isExpanded) return false;
    if (container.hidden) {
      isExpanded = false;
      return false;
    }
    setExpanded(false);
    return true;
  }
  onTooNarrowToExpand(shrink, listening.signal);

  // Making the card inert would do this too, but would also drop the focus.
  const ignoreWhenOld = (event: Event): void => {
    const isOld = container.classList.contains(OLD_CLASS);
    if (!isOld || (event.target as Element).closest(WORKS_WHEN_OLD)) return;
    event.preventDefault();
    event.stopPropagation();
  };
  // A middle click or the right-click menu can open an old journey's link.
  for (const type of ["click", "auxclick", "contextmenu"]) {
    container.addEventListener(type, ignoreWhenOld, {
      capture: true,
      signal: listening.signal,
    });
  }

  /** Menus open before a click, and would go on showing their old choice. */
  const setMenusInert = (isInert: boolean): void =>
    container
      .querySelectorAll("select")
      .forEach((menu) => menu.toggleAttribute("inert", isInert));

  render();
  const swipe = attachSheetSwipeDismiss({
    sheetEl: container,
    handleEl: handle,
    headerSelector: ".inspector-card__handle, .inspector-card__header",
    bodySelector: ".inspector-card__body",
    isActive: () => !container.hidden,
    onDismiss: appActions.onClose,
  });

  return {
    draw(view: AreaDetailsView): void {
      const { details, commuteByTime, backups } = view;
      const { activeElement } = document;
      const focused = container.contains(activeElement) ? activeElement : null;
      if (shown && shown.details.h3Index !== details.h3Index) closeTip();
      const isWaiting =
        details.loading || commuteByTime === undefined || backups === undefined;
      const lastHeights = isWaiting ? measureSections(container) : NO_HEIGHTS;
      const isOpening = !shown;
      shown = view;
      render(lastHeights);
      container.classList.toggle(EXPANDED_CLASS, isExpanded);
      container.hidden = false;
      container.classList.remove(OLD_CLASS);
      setMenusInert(false);
      container.setAttribute("aria-busy", String(details.loading === true));
      // Start at the top, but stay put when moving from one area to another.
      if (isOpening) container.scrollTop = 0;
      if (
        focused &&
        (!container.contains(focused) || focused.matches(":disabled"))
      ) {
        focus(".inspector-card__close");
      }
    },
    hide(): void {
      swipe.clearDrag();
      container.hidden = true;
      // The stylesheet hides the map's status pills for this class.
      container.classList.remove(EXPANDED_CLASS, OLD_CLASS);
      shown = null;
      render();
    },
    /** Dim the card until the next draw, as its figures are out of date. */
    markOld(): void {
      container.classList.add(OLD_CLASS);
      setMenusInert(true);
      container.setAttribute("aria-busy", "true");
    },
    shrink,
    /** Open the next area at the usual size, once this one is closed. */
    resetSize(): void {
      swipe.reset();
      isExpanded = false;
    },
    /**
     * Hold a redraw while a finger drags the card, or return false. Safari can
     * miss the end of a touch if what it is on goes away.
     */
    holdRedraw: swipe.holdRedraw,
    dispose(): void {
      listening.abort();
      swipe.destroy();
      root.unmount();
    },
  };
}
