const DRAG_LOCK_PX = 6;
const DRAG_ABORT_X_PX = 10;
const DRAG_STEP_PX = 56;
const DRAG_FLICK_MIN_PX = 24;
const DRAG_FLICK_VELOCITY = 0.35;
const DRAG_MAX_Y = 180;
const TALL_CLASS = "sheet--tall";
// The time buttons fill the top of area details, where drags often start.
const NON_DRAG_SELECTOR =
  "button:not(.horizon-stat), a, input, select, textarea, .figure-tip, [contenteditable='true']";

interface ActiveSheetDrag {
  readonly source: "header" | "body";
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startTime: number;
  /** Heights the sheet can take, measured once the finger first moves. */
  heights?: SheetHeights;
  lockedVertical: boolean;
}

interface SheetHeights {
  readonly start: number;
  readonly low: number;
  readonly tall: number;
}

export interface SheetSwipeDismissOptions {
  /** Sheet element that receives drag listeners and inline style updates. */
  readonly sheetEl: HTMLElement;
  /** Handle from createSheetHandle, which CSS hides when swipes are off. */
  readonly handleEl: HTMLButtonElement;
  /** Selector matching handle or header elements where a drag may start. */
  readonly headerSelector: string;
  /**
   * Optional scrollable body selector. Dragging it down from its top moves
   * the sheet, and so does dragging it up until the sheet is at full height.
   */
  readonly bodySelector?: string;
  /** Return true when mobile bottom-sheet swipe-to-dismiss is active. */
  readonly isActive: () => boolean;
  /** Called when a sheet at its lower height is dragged or flicked down. */
  readonly onDismiss: () => void;
}

export interface SheetSwipeDismissHandle {
  /** Abort any active drag and clean up window listeners and inline styles. */
  clearDrag(): void;
  /**
   * Hold a redraw until the finger lifts, and return false if none is down.
   * Replacing what a finger touches would end its drag. Keep only the latest,
   * and drop it if the drag is aborted.
   */
  holdRedraw(redraw: () => void): boolean;
  /** Take the taller height or the lower one, as pressing the handle does. */
  setTall(tall: boolean): void;
  /** Abort any active drag and go back to the lower height. */
  reset(): void;
  /** Abort any active drag and remove all listeners from the sheet element. */
  destroy(): void;
}

function isShown(element: HTMLElement): boolean {
  return getComputedStyle(element).display !== "none";
}

function findTouchById(
  touches: TouchList,
  identifier: number,
): Touch | undefined {
  for (let i = 0; i < touches.length; i += 1) {
    const touch = touches.item(i);
    if (touch && touch.identifier === identifier) {
      return touch;
    }
  }
  return undefined;
}

/** Create the handle that shows a sheet can be dragged and also resizes it. */
export function createSheetHandle(className: string): HTMLButtonElement {
  const handle = document.createElement("button");
  handle.type = "button";
  handle.className = className;
  handle.setAttribute("aria-label", "Taller panel");
  handle.setAttribute("aria-pressed", "false");
  const pill = document.createElement("span");
  pill.className = "mobile-handle";
  handle.append(pill);
  return handle;
}

/**
 * Let a mobile bottom sheet be dragged up to a taller height, back down, and
 * then away. CSS sets both heights, so this only measures them. Supports
 * PointerEvent browsers with an overscroll touch guard as well as touch-event
 * fallback environments.
 */
export function attachSheetSwipeDismiss(
  options: SheetSwipeDismissOptions,
): SheetSwipeDismissHandle {
  const {
    sheetEl,
    handleEl,
    headerSelector,
    bodySelector,
    isActive,
    onDismiss,
  } = options;
  const usePointerEvents = "PointerEvent" in window;
  let activeDrag: ActiveSheetDrag | null = null;
  /** Whether the last press moved the sheet, so its click must not as well. */
  let dragged = false;
  let heldRedraw: (() => void) | undefined;

  const getBodyScrollTop = (): number =>
    (bodySelector && sheetEl.querySelector(bodySelector)?.scrollTop) || 0;

  const setTall = (tall: boolean): void => {
    sheetEl.classList.toggle(TALL_CLASS, tall);
    handleEl.setAttribute("aria-pressed", String(tall));
  };

  /** Try both heights without showing either, as content can limit them. */
  const measureHeights = (): SheetHeights => {
    const scrolled = [...sheetEl.querySelectorAll("*")]
      .filter((el) => el.scrollTop > 0)
      .map((el) => [el, el.scrollTop] as const);
    const wasTall = sheetEl.classList.contains(TALL_CLASS);
    // Dragging turns off the transition, which would delay each height.
    sheetEl.classList.add("is-dragging");
    sheetEl.classList.remove(TALL_CLASS);
    const low = sheetEl.offsetHeight;
    sheetEl.classList.add(TALL_CLASS);
    const tall = sheetEl.offsetHeight;
    sheetEl.classList.toggle(TALL_CLASS, wasTall);
    // The taller height can leave less to scroll, which moves the content.
    for (const [el, scrollTop] of scrolled) el.scrollTop = scrollTop;
    // Settle on the first height, or it would animate back from the other.
    void sheetEl.offsetHeight;
    sheetEl.classList.remove("is-dragging");
    return { start: wasTall ? tall : low, low, tall };
  };

  /** Decide whether a drag moves the sheet instead of scrolling its body. */
  const movesSheet = (drag: ActiveSheetDrag, dy: number): boolean => {
    if (drag.source === "header") return true;
    if (dy > 0) return getBodyScrollTop() <= 0;
    const { start, tall } = (drag.heights ??= measureHeights());
    return tall - start >= DRAG_FLICK_MIN_PX;
  };

  const resolveDragSource = (
    target: EventTarget | null,
  ): "header" | "body" | null => {
    const el =
      target instanceof Element
        ? target
        : target instanceof Node
          ? target.parentElement
          : null;
    if (el && handleEl.contains(el)) {
      return "header";
    }
    if (!el || el.closest(NON_DRAG_SELECTOR) !== null) {
      return null;
    }
    if (el.closest(headerSelector) !== null) {
      return "header";
    }
    if (bodySelector && el.closest(bodySelector) !== null) {
      return "body";
    }
    return null;
  };

  const detachWindowListeners = (): void => {
    window.removeEventListener("pointermove", handleWindowPointerMove);
    window.removeEventListener("pointerup", handleWindowPointerUp);
    window.removeEventListener("pointercancel", handleWindowPointerCancel);
    window.removeEventListener("touchmove", handleWindowTouchMove);
    window.removeEventListener("touchend", handleWindowTouchEnd);
    window.removeEventListener("touchcancel", handleWindowTouchCancel);
  };

  const clearDrag = (): void => {
    activeDrag = null;
    detachWindowListeners();
    sheetEl.classList.remove("is-dragging");
    sheetEl.style.transform = "";
    sheetEl.style.maxHeight = "";
  };

  const runHeldRedraw = (): void => {
    const redraw = heldRedraw;
    heldRedraw = undefined;
    redraw?.();
  };

  const abortDrag = (): void => {
    heldRedraw = undefined;
    clearDrag();
  };

  const updateDrag = (
    pointerId: number,
    clientX: number,
    clientY: number,
  ): boolean => {
    const drag = activeDrag;
    if (!drag || drag.pointerId !== pointerId) {
      return false;
    }
    const dx = clientX - drag.startX;
    const dy = clientY - drag.startY;

    if (!drag.lockedVertical) {
      if (Math.abs(dx) >= DRAG_ABORT_X_PX && Math.abs(dx) > Math.abs(dy)) {
        clearDrag();
        runHeldRedraw();
        return false;
      }
      if (dy !== 0 && !movesSheet(drag, dy)) {
        clearDrag();
        runHeldRedraw();
        return false;
      }
      if (Math.abs(dy) >= DRAG_LOCK_PX) {
        drag.heights ??= measureHeights();
        drag.lockedVertical = true;
        sheetEl.classList.add("is-dragging");
      }
    }

    if (!drag.lockedVertical || !drag.heights) {
      return false;
    }

    // Follow the finger between the two heights, then slide off the screen.
    const { start, low, tall } = drag.heights;
    const height = start - dy;
    const slide = Math.min(DRAG_MAX_Y, Math.max(0, low - height));
    sheetEl.style.maxHeight = `${Math.min(tall, Math.max(low, height))}px`;
    sheetEl.style.transform = slide > 0 ? `translateY(${slide}px)` : "";
    return true;
  };

  const finishDrag = (
    pointerId: number,
    clientY: number,
    cancelled: boolean,
  ): void => {
    const drag = activeDrag;
    if (!drag || drag.pointerId !== pointerId) {
      return;
    }
    const dy = clientY - drag.startY;
    const elapsedMs = performance.now() - drag.startTime;
    const velocity = elapsedMs > 0 ? dy / elapsedMs : 0;
    const distance = Math.abs(dy);
    const completed =
      !cancelled &&
      drag.lockedVertical &&
      (distance >= DRAG_STEP_PX ||
        (distance >= DRAG_FLICK_MIN_PX &&
          Math.abs(velocity) >= DRAG_FLICK_VELOCITY));
    const { start, low } = drag.heights ?? { start: 0, low: 0 };

    clearDrag();
    dragged = completed;
    if (completed) {
      if (dy < 0) setTall(true);
      // Little content can leave nothing to shrink, so go straight to closing.
      else if (start - low >= DRAG_FLICK_MIN_PX) setTall(false);
      else onDismiss();
    }
    runHeldRedraw();
  };

  const handleWindowPointerMove = (event: PointerEvent): void => {
    updateDrag(event.pointerId, event.clientX, event.clientY);
  };

  const handleWindowPointerUp = (event: PointerEvent): void => {
    finishDrag(event.pointerId, event.clientY, false);
  };

  const handleWindowPointerCancel = (event: PointerEvent): void => {
    finishDrag(event.pointerId, event.clientY, true);
  };

  const handleWindowTouchMove = (event: TouchEvent): void => {
    const drag = activeDrag;
    if (!drag) {
      return;
    }
    const touch = findTouchById(event.touches, drag.pointerId);
    if (!touch) {
      return;
    }
    const locked = updateDrag(touch.identifier, touch.clientX, touch.clientY);
    if (locked && event.cancelable) {
      event.preventDefault();
    }
  };

  const handleWindowTouchEnd = (event: TouchEvent): void => {
    const drag = activeDrag;
    if (!drag) {
      return;
    }
    const touch = findTouchById(event.changedTouches, drag.pointerId);
    if (!touch) {
      return;
    }
    finishDrag(touch.identifier, touch.clientY, false);
  };

  const handleWindowTouchCancel = (event: TouchEvent): void => {
    const drag = activeDrag;
    if (!drag) {
      return;
    }
    const touch = findTouchById(event.changedTouches, drag.pointerId);
    if (!touch) {
      return;
    }
    finishDrag(touch.identifier, touch.clientY, true);
  };

  const startDrag = (
    target: EventTarget | null,
    pointerId: number,
    clientX: number,
    clientY: number,
  ): void => {
    dragged = false;
    if (activeDrag !== null || !isActive() || !isShown(handleEl)) {
      return;
    }
    const source = resolveDragSource(target);
    if (!source) {
      return;
    }
    activeDrag = {
      source,
      pointerId,
      startX: clientX,
      startY: clientY,
      startTime: performance.now(),
      lockedVertical: false,
    };
    if (usePointerEvents) {
      window.addEventListener("pointermove", handleWindowPointerMove);
      window.addEventListener("pointerup", handleWindowPointerUp);
      window.addEventListener("pointercancel", handleWindowPointerCancel);
    } else {
      window.addEventListener("touchmove", handleWindowTouchMove, {
        passive: false,
      });
      window.addEventListener("touchend", handleWindowTouchEnd);
      window.addEventListener("touchcancel", handleWindowTouchCancel);
    }
  };

  const handleSheetPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    startDrag(event.target, event.pointerId, event.clientX, event.clientY);
  };

  const handleSheetTouchStart = (event: TouchEvent): void => {
    if (event.touches.length !== 1) {
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) {
      return;
    }
    startDrag(event.target, touch.identifier, touch.clientX, touch.clientY);
  };

  const handleSheetTouchMoveGuard = (event: TouchEvent): void => {
    const drag = activeDrag;
    if (!drag || !event.cancelable || event.touches.length !== 1) {
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) {
      return;
    }
    const dx = touch.clientX - drag.startX;
    const dy = touch.clientY - drag.startY;
    if (
      drag.lockedVertical ||
      (dy !== 0 && Math.abs(dy) >= Math.abs(dx) && movesSheet(drag, dy))
    ) {
      event.preventDefault();
    }
  };

  const ignoreDragClick = (event: MouseEvent): void => {
    // Ignore the click at the end of a drag. Keys have no detail.
    if (!dragged || event.detail === 0) return;
    event.preventDefault();
    event.stopPropagation();
  };
  const handleClick = (): void => {
    setTall(!sheetEl.classList.contains(TALL_CLASS));
  };
  sheetEl.addEventListener("click", ignoreDragClick, true);
  handleEl.addEventListener("click", handleClick);

  if (usePointerEvents) {
    sheetEl.addEventListener("pointerdown", handleSheetPointerDown);
    sheetEl.addEventListener("touchmove", handleSheetTouchMoveGuard, {
      passive: false,
    });
  } else {
    sheetEl.addEventListener("touchstart", handleSheetTouchStart, {
      passive: true,
    });
  }

  return {
    clearDrag: abortDrag,
    holdRedraw(redraw): boolean {
      if (!activeDrag) return false;
      heldRedraw = redraw;
      return true;
    },
    setTall,
    reset(): void {
      abortDrag();
      setTall(false);
    },
    destroy(): void {
      abortDrag();
      sheetEl.removeEventListener("click", ignoreDragClick, true);
      handleEl.removeEventListener("click", handleClick);
      if (usePointerEvents) {
        sheetEl.removeEventListener("pointerdown", handleSheetPointerDown);
        sheetEl.removeEventListener("touchmove", handleSheetTouchMoveGuard);
      } else {
        sheetEl.removeEventListener("touchstart", handleSheetTouchStart);
      }
    },
  };
}
