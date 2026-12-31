/** Let the phone's filters be dragged open, and dragged or swiped shut. */
const DRAG_LOCK_PX = 6;
const DRAG_TAP_MAX_PX = 10;
const DRAG_COMMIT_PX = 36;
const DRAG_FLICK_MIN_PX = 18;
const DRAG_FLICK_VELOCITY_PX_PER_MS = 0.35;
const COLLAPSED_DRAG_MIN_Y = -56;
const COLLAPSED_DRAG_MAX_Y = 24;
const EXPANDED_DRAG_MAX_Y = 96;
const SUPPRESS_CLICK_TIMEOUT_MS = 400;
const NON_DRAG_HEADER_SELECTOR =
  "button, a, input, select, textarea, .saved-searches-popover";
const NON_DRAG_BODY_SELECTOR =
  "input, select, textarea, button, a, label, [contenteditable='true']";

interface SheetDragState {
  readonly source: "toggle" | "header" | "body";
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startTime: number;
  readonly expandedAtStart: boolean;
  maxMove: number;
  lockedVertical: boolean;
  horizontalAborted: boolean;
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

interface PanelDragParts {
  readonly root: HTMLElement;
  /** The bar that opens and closes the filters. */
  readonly toggle: HTMLElement;
  readonly header: HTMLElement;
  /** Scrolls, so a drag here only counts from its top. */
  readonly body: HTMLElement;
  readonly onToggle: () => void;
}

export function attachPanelDrag({
  root,
  toggle,
  header,
  body,
  onToggle,
}: PanelDragParts) {
  const usePointerEvents = "PointerEvent" in window;
  let isExpanded = false;
  let activeDrag: SheetDragState | null = null;
  let suppressNextToggleClick = false;
  let suppressClickTimer: ReturnType<typeof setTimeout> | null = null;

  function isMobileSheetActive(): boolean {
    // Mid-sized windows fold the panel with a click, not a drag.
    return (
      !window.matchMedia?.("(min-width: 769px)").matches &&
      window.getComputedStyle(toggle).display !== "none"
    );
  }

  function isNonDragTarget(
    target: EventTarget | null,
    selector: string,
  ): boolean {
    const element =
      target instanceof Element
        ? target
        : target instanceof Node
          ? target.parentElement
          : null;
    return element !== null && element.closest(selector) !== null;
  }

  function isNonDragBodyTarget(target: EventTarget | null): boolean {
    return isNonDragTarget(target, NON_DRAG_BODY_SELECTOR);
  }

  function isNonDragHeaderTarget(target: EventTarget | null): boolean {
    return isNonDragTarget(target, NON_DRAG_HEADER_SELECTOR);
  }

  function armSuppressNextToggleClick(): void {
    clearSuppressNextToggleClick();
    suppressNextToggleClick = true;
    suppressClickTimer = setTimeout(() => {
      suppressNextToggleClick = false;
      suppressClickTimer = null;
    }, SUPPRESS_CLICK_TIMEOUT_MS);
  }

  function clearSuppressNextToggleClick(): void {
    suppressNextToggleClick = false;
    if (suppressClickTimer !== null) {
      clearTimeout(suppressClickTimer);
      suppressClickTimer = null;
    }
  }

  const handleTogglePointerDown = (event: PointerEvent): void => {
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    startDrag("toggle", event.pointerId, event.clientX, event.clientY);
  };

  const handleHeaderPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    if (isNonDragHeaderTarget(event.target)) {
      return;
    }
    startDrag("header", event.pointerId, event.clientX, event.clientY);
  };

  const handleBodyPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    if (isNonDragBodyTarget(event.target)) {
      return;
    }
    startDrag("body", event.pointerId, event.clientX, event.clientY);
  };

  const handleToggleTouchStart = (event: TouchEvent): void => {
    if (event.touches.length !== 1) {
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) {
      return;
    }
    startDrag("toggle", touch.identifier, touch.clientX, touch.clientY);
  };

  const handleHeaderTouchStart = (event: TouchEvent): void => {
    if (
      event.touches.length !== 1 ||
      isNonDragHeaderTarget(event.target)
    ) {
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) {
      return;
    }
    startDrag("header", touch.identifier, touch.clientX, touch.clientY);
  };

  const handleBodyTouchStart = (event: TouchEvent): void => {
    if (event.touches.length !== 1 || isNonDragBodyTarget(event.target)) {
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) {
      return;
    }
    startDrag("body", touch.identifier, touch.clientX, touch.clientY);
  };

  function startDrag(
    source: "toggle" | "header" | "body",
    pointerId: number,
    clientX: number,
    clientY: number,
  ): void {
    clearSuppressNextToggleClick();
    if (!isMobileSheetActive() || activeDrag !== null) {
      return;
    }
    if (source === "header" && !isExpanded) {
      return;
    }
    if (
      source === "body" &&
      (!isExpanded || body.scrollTop > 0)
    ) {
      return;
    }
    activeDrag = {
      source,
      pointerId,
      startX: clientX,
      startY: clientY,
      startTime: performance.now(),
      expandedAtStart: isExpanded,
      maxMove: 0,
      lockedVertical: false,
      horizontalAborted: false,
    };
    attachDragWindowListeners();
  }

  function attachDragWindowListeners(): void {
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
  }

  function detachDragWindowListeners(): void {
    window.removeEventListener("pointermove", handleWindowPointerMove);
    window.removeEventListener("pointerup", handleWindowPointerUp);
    window.removeEventListener("pointercancel", handleWindowPointerCancel);
    window.removeEventListener("touchmove", handleWindowTouchMove);
    window.removeEventListener("touchend", handleWindowTouchEnd);
    window.removeEventListener("touchcancel", handleWindowTouchCancel);
  }

  function clearDragState(): void {
    activeDrag = null;
    detachDragWindowListeners();
    root.classList.remove("is-dragging");
    root.style.transform = "";
  }

  function shouldGuardBodyOverscroll(
    drag: SheetDragState,
    clientX: number,
    clientY: number,
  ): boolean {
    if (drag.source !== "body" || drag.horizontalAborted) {
      return false;
    }
    const dx = clientX - drag.startX;
    const dy = clientY - drag.startY;
    return (
      dy > 0 && Math.abs(dy) >= Math.abs(dx) && body.scrollTop <= 0
    );
  }

  const handleBodyTouchMoveGuard = (event: TouchEvent): void => {
    const drag = activeDrag;
    if (!drag || !event.cancelable || event.touches.length !== 1) {
      return;
    }
    const touch = event.touches.item(0);
    if (
      touch &&
      shouldGuardBodyOverscroll(drag, touch.clientX, touch.clientY)
    ) {
      event.preventDefault();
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
    const guardOverscroll = shouldGuardBodyOverscroll(
      drag,
      touch.clientX,
      touch.clientY,
    );
    const locked = updateDrag(
      touch.identifier,
      touch.clientX,
      touch.clientY,
    );
    if ((locked || guardOverscroll) && event.cancelable) {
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

  function updateDrag(
    pointerId: number,
    clientX: number,
    clientY: number,
  ): boolean {
    const drag = activeDrag;
    if (!drag || drag.pointerId !== pointerId || drag.horizontalAborted) {
      return false;
    }
    const dx = clientX - drag.startX;
    const dy = clientY - drag.startY;
    const distance = Math.hypot(dx, dy);
    if (distance > drag.maxMove) {
      drag.maxMove = distance;
    }

    if (!drag.lockedVertical) {
      if (Math.abs(dx) >= DRAG_TAP_MAX_PX && Math.abs(dx) > Math.abs(dy)) {
        drag.horizontalAborted = true;
        root.classList.remove("is-dragging");
        root.style.transform = "";
        return false;
      }
      if (
        drag.source === "body" &&
        (dy < 0 || body.scrollTop > 0)
      ) {
        clearDragState();
        return false;
      }
      if (Math.abs(dy) >= DRAG_LOCK_PX) {
        drag.lockedVertical = true;
        root.classList.add("is-dragging");
      }
    }

    if (!drag.lockedVertical) {
      return false;
    }

    if (drag.source === "body" && (dy <= 0 || body.scrollTop > 0)) {
      clearDragState();
      return false;
    }

    const offsetY = drag.expandedAtStart
      ? dy > 0
        ? Math.min(EXPANDED_DRAG_MAX_Y, dy)
        : 0
      : dy < 0
        ? Math.max(COLLAPSED_DRAG_MIN_Y, dy)
        : Math.min(COLLAPSED_DRAG_MAX_Y, Math.round(dy * 0.4));
    root.style.transform = `translateY(${offsetY}px)`;
    return true;
  }

  function finishDrag(
    pointerId: number,
    clientY: number,
    cancelled: boolean,
  ): void {
    const drag = activeDrag;
    if (!drag || drag.pointerId !== pointerId) {
      return;
    }
    const dy = clientY - drag.startY;
    const elapsedMs = performance.now() - drag.startTime;
    const velocity = elapsedMs > 0 ? Math.abs(dy) / elapsedMs : 0;
    const wasDrag =
      drag.maxMove >= DRAG_TAP_MAX_PX || Math.abs(dy) >= DRAG_TAP_MAX_PX;

    clearDragState();
    if (drag.horizontalAborted) {
      if (drag.source === "toggle") {
        armSuppressNextToggleClick();
      }
      return;
    }
    if (cancelled) {
      if (drag.source === "toggle" && wasDrag) {
        armSuppressNextToggleClick();
      }
      return;
    }

    const shouldToggle = drag.expandedAtStart
      ? dy >= DRAG_COMMIT_PX ||
        (dy >= DRAG_FLICK_MIN_PX && velocity >= DRAG_FLICK_VELOCITY_PX_PER_MS)
      : dy <= -DRAG_COMMIT_PX ||
        (dy <= -DRAG_FLICK_MIN_PX &&
          velocity >= DRAG_FLICK_VELOCITY_PX_PER_MS);

    if (drag.source === "toggle" && (shouldToggle || wasDrag)) {
      armSuppressNextToggleClick();
    }
    if (shouldToggle) {
      onToggle();
    }
  }

  // Removing these again is only for tests, as the app keeps one panel.
  const events = new AbortController();
  const options = { signal: events.signal };
  if (usePointerEvents) {
    toggle.addEventListener("pointerdown", handleTogglePointerDown, options);
    header.addEventListener("pointerdown", handleHeaderPointerDown, options);
    body.addEventListener("pointerdown", handleBodyPointerDown, options);
    // Prevent iOS/Android overscroll from cancelling a downward collapse drag.
    body.addEventListener("touchmove", handleBodyTouchMoveGuard, {
      ...options,
      passive: false,
    });
  } else {
    const passive = { ...options, passive: true };
    toggle.addEventListener("touchstart", handleToggleTouchStart, passive);
    header.addEventListener("touchstart", handleHeaderTouchStart, passive);
    body.addEventListener("touchstart", handleBodyTouchStart, passive);
  }

  return {
    /** Follow the panel, and drop a drag that began before it changed. */
    setExpanded(expanded: boolean): void {
      isExpanded = expanded;
      if (activeDrag && activeDrag.expandedAtStart !== expanded) {
        clearDragState();
      }
    },
    /** Return whether a click only ends a drag, so it must not toggle too. */
    endsDrag(): boolean {
      const ends = suppressNextToggleClick;
      clearSuppressNextToggleClick();
      return ends;
    },
    destroy(): void {
      clearDragState();
      clearSuppressNextToggleClick();
      events.abort();
    },
  };
}
