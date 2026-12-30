// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachSheetSwipeDismiss } from "../src/ui/sheetSwipe";

function pointerEvent(
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  {
    clientX = 160,
    clientY,
    pointerId = 1,
    pointerType = "touch",
    button = 0,
  }: {
    clientX?: number;
    clientY: number;
    pointerId?: number;
    pointerType?: string;
    button?: number;
  },
): PointerEvent {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
    pointerId,
    pointerType,
    button,
  });
}

function makeTouchList(touches: Touch[]): TouchList {
  return Object.assign(touches, {
    item: (index: number) => touches[index] ?? null,
  }) as unknown as TouchList;
}

function dispatchTouch(
  target: EventTarget,
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  {
    clientX = 160,
    clientY,
    identifier = 7,
    cancelable = true,
    touches,
  }: {
    clientX?: number;
    clientY: number;
    identifier?: number;
    cancelable?: boolean;
    touches?: Array<{ identifier: number; clientX: number; clientY: number }>;
  },
): Event {
  const list = makeTouchList(
    (touches ?? [{ identifier, clientX, clientY }]) as Touch[],
  );
  const ev = new Event(type, { bubbles: true, cancelable });
  Object.defineProperties(ev, {
    touches: {
      value:
        type === "touchend" || type === "touchcancel"
          ? makeTouchList([])
          : list,
    },
    changedTouches: { value: list },
  });
  target.dispatchEvent(ev);
  return ev;
}

function withNoPointerEvents(fn: () => void): void {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    window,
    "PointerEvent",
  );
  Reflect.deleteProperty(window, "PointerEvent");
  try {
    fn();
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(window, "PointerEvent", originalDescriptor);
    }
  }
}

function mountSheet(options?: { readonly isActive?: () => boolean }) {
  const sheetEl = document.createElement("aside");
  const headerEl = document.createElement("div");
  headerEl.className = "sheet__header";
  const bodyEl = document.createElement("div");
  bodyEl.className = "sheet__body";
  sheetEl.append(headerEl, bodyEl);
  document.body.appendChild(sheetEl);

  const onDismiss = vi.fn();
  const handle = attachSheetSwipeDismiss({
    sheetEl,
    headerSelector: ".sheet__header",
    bodySelector: ".sheet__body",
    isActive: options?.isActive ?? (() => true),
    onDismiss,
  });

  return { sheetEl, headerEl, bodyEl, onDismiss, handle };
}

describe("attachSheetSwipeDismiss", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("supports non-PointerEvent touch fallback across touchstart, touchmove, touchend, and touchcancel", () => {
    withNoPointerEvents(() => {
      const { sheetEl, headerEl, onDismiss, handle } = mountSheet();

      // Multi-touch touchstart is ignored.
      dispatchTouch(headerEl, "touchstart", {
        clientY: 200,
        touches: [
          { identifier: 1, clientX: 120, clientY: 200 },
          { identifier: 2, clientX: 180, clientY: 200 },
        ],
      });
      dispatchTouch(window, "touchmove", { clientY: 280, identifier: 1 });
      expect(sheetEl.classList.contains("is-dragging")).toBe(false);

      // Single-touch downward drag locks, calls preventDefault, and dismisses on touchend.
      dispatchTouch(headerEl, "touchstart", { clientY: 200, identifier: 7 });
      const moveEv = dispatchTouch(window, "touchmove", {
        clientY: 270,
        identifier: 7,
      });
      expect(moveEv.defaultPrevented).toBe(true);
      expect(sheetEl.classList.contains("is-dragging")).toBe(true);
      expect(sheetEl.style.transform).toBe("translateY(70px)");

      dispatchTouch(window, "touchend", { clientY: 270, identifier: 7 });
      expect(sheetEl.classList.contains("is-dragging")).toBe(false);
      expect(sheetEl.style.transform).toBe("");
      expect(onDismiss).toHaveBeenCalledTimes(1);

      // touchcancel aborts an active drag cleanly without dismissing.
      dispatchTouch(headerEl, "touchstart", { clientY: 200, identifier: 9 });
      dispatchTouch(window, "touchmove", { clientY: 280, identifier: 9 });
      expect(sheetEl.classList.contains("is-dragging")).toBe(true);

      dispatchTouch(window, "touchcancel", { clientY: 280, identifier: 9 });
      expect(sheetEl.classList.contains("is-dragging")).toBe(false);
      expect(sheetEl.style.transform).toBe("");
      expect(onDismiss).toHaveBeenCalledTimes(1);

      handle.destroy();
    });
  });

  it("guards downward touchmove against native overscroll in PointerEvent mode", () => {
    const { headerEl, bodyEl, handle } = mountSheet();

    // Header downward drag prevents default overscroll.
    headerEl.dispatchEvent(pointerEvent("pointerdown", { clientY: 300 }));
    const headerDown = dispatchTouch(headerEl, "touchmove", { clientY: 304 });
    expect(headerDown.defaultPrevented).toBe(true);

    // Upward or horizontal-dominant touchmove is not prevented.
    const headerUp = dispatchTouch(headerEl, "touchmove", { clientY: 292 });
    expect(headerUp.defaultPrevented).toBe(false);
    const headerHorizontal = dispatchTouch(headerEl, "touchmove", {
      clientX: 190,
      clientY: 304,
    });
    expect(headerHorizontal.defaultPrevented).toBe(false);
    window.dispatchEvent(pointerEvent("pointercancel", { clientY: 304 }));

    // Body downward drag at scrollTop 0 prevents default overscroll.
    bodyEl.scrollTop = 0;
    bodyEl.dispatchEvent(pointerEvent("pointerdown", { clientY: 300 }));
    const bodyDownAtTop = dispatchTouch(bodyEl, "touchmove", { clientY: 305 });
    expect(bodyDownAtTop.defaultPrevented).toBe(true);

    // Once scrolled past 0, body touchmove is allowed to scroll natively.
    bodyEl.scrollTop = 24;
    const bodyDownScrolled = dispatchTouch(bodyEl, "touchmove", {
      clientY: 312,
    });
    expect(bodyDownScrolled.defaultPrevented).toBe(false);
    window.dispatchEvent(pointerEvent("pointercancel", { clientY: 312 }));

    handle.destroy();
  });

  it("cleans up inline styles, dragging class, and window listeners on pointercancel", () => {
    const { sheetEl, headerEl, onDismiss, handle } = mountSheet();

    headerEl.dispatchEvent(pointerEvent("pointerdown", { clientY: 240 }));
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 320 }));
    expect(sheetEl.classList.contains("is-dragging")).toBe(true);
    expect(sheetEl.style.transform).toBe("translateY(80px)");

    window.dispatchEvent(pointerEvent("pointercancel", { clientY: 320 }));
    expect(sheetEl.classList.contains("is-dragging")).toBe(false);
    expect(sheetEl.style.transform).toBe("");
    expect(onDismiss).not.toHaveBeenCalled();

    // Trailing pointermove/pointerup after pointercancel have no effect.
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 380 }));
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 380 }));
    expect(sheetEl.classList.contains("is-dragging")).toBe(false);
    expect(sheetEl.style.transform).toBe("");
    expect(onDismiss).not.toHaveBeenCalled();

    handle.destroy();
  });

  it("dismisses on a fast velocity flick between 24px and 55px but not on slow or sub-24px drags", () => {
    let nowMs = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    const { headerEl, onDismiss, handle } = mountSheet();

    // Fast flick: dy = 30px in 50ms -> 0.6 px/ms >= 0.35 -> dismisses.
    headerEl.dispatchEvent(pointerEvent("pointerdown", { clientY: 200 }));
    nowMs += 25;
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 230 }));
    nowMs += 25;
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 230 }));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // Slow drag of same distance: dy = 30px in 200ms -> 0.15 px/ms < 0.35 -> does not dismiss.
    nowMs = 2000;
    headerEl.dispatchEvent(pointerEvent("pointerdown", { clientY: 200 }));
    nowMs += 100;
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 230 }));
    nowMs += 100;
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 230 }));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // Sub-threshold fast flick: dy = 20px < 24px in 20ms -> does not dismiss.
    nowMs = 3000;
    headerEl.dispatchEvent(pointerEvent("pointerdown", { clientY: 200 }));
    nowMs += 10;
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 220 }));
    nowMs += 10;
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 220 }));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    handle.destroy();
  });
});
