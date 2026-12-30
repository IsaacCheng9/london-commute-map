const DRAG_LOCK_PX = 6;
const DRAG_ABORT_X_PX = 10;
const DRAG_DISMISS_PX = 56;
const DRAG_FLICK_MIN_PX = 24;
const DRAG_FLICK_VELOCITY = 0.35;
const DRAG_MAX_Y = 180;
const NON_DRAG_SELECTOR =
  "button, a, input, select, textarea, .figure-tip, [contenteditable='true']";

interface ActiveSheetDrag {
  readonly source: "header" | "body";
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startTime: number;
  lockedVertical: boolean;
}

export interface SheetSwipeDismissOptions {
  /** Sheet element that receives drag listeners and inline transform updates. */
  readonly sheetEl: HTMLElement;
  /** Selector matching handle or header elements where a drag may start. */
  readonly headerSelector: string;
  /** Optional scrollable body selector allowing downward drags at scrollTop 0. */
  readonly bodySelector?: string;
  /** Return true when mobile bottom-sheet swipe-to-dismiss is active. */
  readonly isActive: () => boolean;
  /** Called when a drag exceeds the distance or flick velocity threshold. */
  readonly onDismiss: () => void;
}

export interface SheetSwipeDismissHandle {
  /** Abort any active drag and clean up window listeners and inline styles. */
  clearDrag(): void;
  /** Abort any active drag and remove all listeners from the sheet element. */
  destroy(): void;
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

/**
 * Attach downward swipe-to-dismiss gestures to a mobile bottom-sheet element.
 * Supports PointerEvent browsers with an overscroll touch guard as well as
 * touch-event fallback environments.
 */
export function attachSheetSwipeDismiss(
  options: SheetSwipeDismissOptions,
): SheetSwipeDismissHandle {
  const { sheetEl, headerSelector, bodySelector, isActive, onDismiss } =
    options;
  const usePointerEvents = "PointerEvent" in window;
  let activeDrag: ActiveSheetDrag | null = null;

  const getBodyScrollTop = (): number => {
    if (!bodySelector) {
      return 0;
    }
    const body = sheetEl.querySelector<HTMLElement>(bodySelector);
    return body ? body.scrollTop : 0;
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
    if (!el || el.closest(NON_DRAG_SELECTOR) !== null) {
      return null;
    }
    if (el.closest(headerSelector) !== null) {
      return "header";
    }
    if (bodySelector && el.closest(bodySelector) !== null) {
      return getBodyScrollTop() <= 0 ? "body" : null;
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
        return false;
      }
      if (drag.source === "body" && (dy < 0 || getBodyScrollTop() > 0)) {
        clearDrag();
        return false;
      }
      if (dy >= DRAG_LOCK_PX) {
        drag.lockedVertical = true;
        sheetEl.classList.add("is-dragging");
      }
    }

    if (!drag.lockedVertical) {
      return false;
    }

    if (dy <= 0 || (drag.source === "body" && getBodyScrollTop() > 0)) {
      clearDrag();
      return false;
    }

    sheetEl.style.transform = `translateY(${Math.min(DRAG_MAX_Y, dy)}px)`;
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
    const shouldDismiss =
      !cancelled &&
      (dy >= DRAG_DISMISS_PX ||
        (dy >= DRAG_FLICK_MIN_PX && velocity >= DRAG_FLICK_VELOCITY));

    clearDrag();
    if (shouldDismiss) {
      onDismiss();
    }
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
    if (!isActive() || activeDrag !== null) {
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
      dy > 0 &&
      Math.abs(dy) >= Math.abs(dx) &&
      (drag.source === "header" || getBodyScrollTop() <= 0)
    ) {
      event.preventDefault();
    }
  };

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
    clearDrag,
    destroy(): void {
      clearDrag();
      if (usePointerEvents) {
        sheetEl.removeEventListener("pointerdown", handleSheetPointerDown);
        sheetEl.removeEventListener("touchmove", handleSheetTouchMoveGuard);
      } else {
        sheetEl.removeEventListener("touchstart", handleSheetTouchStart);
      }
    },
  };
}
