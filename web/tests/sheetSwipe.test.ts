// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachSheetSwipeDismiss,
  createSheetHandle,
} from "../src/ui/sheetSwipe";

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

/** Mount a sheet whose content limits it to the given heights. */
function mountSheet({ low, tall } = { low: 0, tall: 0 }) {
  const sheetEl = document.createElement("aside");
  Object.defineProperty(sheetEl, "offsetHeight", {
    configurable: true,
    get: () => (sheetEl.classList.contains("sheet--tall") ? tall : low),
  });
  const handleEl = createSheetHandle("sheet__handle");
  const headerEl = document.createElement("div");
  headerEl.className = "sheet__header";
  const bodyEl = document.createElement("div");
  bodyEl.className = "sheet__body";
  sheetEl.append(handleEl, headerEl, bodyEl);
  document.body.appendChild(sheetEl);

  const onDismiss = vi.fn();
  const handle = attachSheetSwipeDismiss({
    sheetEl,
    handleEl,
    headerSelector: ".sheet__header",
    bodySelector: ".sheet__body",
    isActive: () => true,
    onDismiss,
  });

  return { sheetEl, handleEl, headerEl, bodyEl, onDismiss, handle };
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

    // Upward drags move the sheet too, but sideways ones are left alone.
    const headerUp = dispatchTouch(headerEl, "touchmove", { clientY: 292 });
    expect(headerUp.defaultPrevented).toBe(true);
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

  it("holds only the latest redraw, and drops it when the sheet closes", () => {
    const { headerEl, handle } = mountSheet();
    const [first, latest] = [vi.fn(), vi.fn()];
    const drag = (type: "pointerdown" | "pointerup") =>
      headerEl.dispatchEvent(pointerEvent(type, { clientY: 240 }));
    expect(handle.holdRedraw(first)).toBe(false);

    drag("pointerdown");
    expect(handle.holdRedraw(first)).toBe(true);
    expect(handle.holdRedraw(latest)).toBe(true);
    drag("pointerup");
    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledOnce();

    drag("pointerdown");
    handle.holdRedraw(first);
    handle.clearDrag();
    drag("pointerup");
    drag("pointerdown");
    drag("pointerup");
    expect(first).not.toHaveBeenCalled();
    handle.destroy();
  });

  it.each([
    ["turns sideways", { clientX: 175, clientY: 242 }],
    ["scrolls the body", { clientX: 160, clientY: 232 }],
  ])("runs a held redraw once a drag %s", (_name, move) => {
    const { sheetEl, bodyEl, handle } = mountSheet();
    const redraw = vi.fn();
    bodyEl.dispatchEvent(pointerEvent("pointerdown", { clientY: 240 }));
    handle.holdRedraw(redraw);
    window.dispatchEvent(pointerEvent("pointermove", move));
    expect(redraw).toHaveBeenCalledOnce();
    expect(sheetEl.classList.contains("is-dragging")).toBe(false);
    // The finger is still down, but no longer holds anything back.
    expect(handle.holdRedraw(redraw)).toBe(false);
    window.dispatchEvent(pointerEvent("pointerup", move));
    expect(redraw).toHaveBeenCalledOnce();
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

  describe("with room to grow", () => {
    let now = 0;

    /** Drag through the given heights on the screen, 200ms apart by default. */
    function drag(from: Element, ys: number[], stepMs = 200): void {
      const [first, ...rest] = ys;
      from.dispatchEvent(pointerEvent("pointerdown", { clientY: first! }));
      for (const clientY of rest) {
        now += stepMs;
        window.dispatchEvent(pointerEvent("pointermove", { clientY }));
      }
      window.dispatchEvent(pointerEvent("pointerup", { clientY: ys.at(-1)! }));
    }

    function mountTallSheet(heights = { low: 500, tall: 700 }) {
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const sheet = mountSheet(heights);
      return {
        ...sheet,
        isTall: () => sheet.sheetEl.classList.contains("sheet--tall"),
      };
    }

    it("steps up, back down and then away, one drag or flick at a time", () => {
      for (const [distance, stepMs] of [
        [60, 200],
        [30, 50],
      ] as const) {
        const { headerEl, handleEl, onDismiss, isTall } = mountTallSheet();
        drag(headerEl, [400, 400 - distance], stepMs);
        expect(isTall()).toBe(true);
        expect(handleEl.getAttribute("aria-pressed")).toBe("true");

        drag(handleEl, [200, 200 + distance], stepMs);
        expect(isTall()).toBe(false);
        expect(handleEl.getAttribute("aria-pressed")).toBe("false");
        expect(onDismiss).not.toHaveBeenCalled();

        drag(headerEl, [400, 400 + distance], stepMs);
        expect(onDismiss).toHaveBeenCalledTimes(1);
      }
    });

    it("moves from the time buttons, but not from other buttons", () => {
      const { bodyEl, isTall } = mountTallSheet();
      for (const [className, moves] of [
        ["listing-pill", false],
        ["horizon-stat", true],
      ] as const) {
        const button = document.createElement("button");
        const onClick = vi.fn();
        button.addEventListener("click", onClick);
        button.className = className;
        bodyEl.replaceChildren(button);
        drag(button, [400, 340], 200);
        expect(isTall()).toBe(moves);
        // A mouse lets go over the same button, as the sheet moved with it.
        const click = () =>
          button.dispatchEvent(new MouseEvent("click", { detail: 1 }));
        click();
        expect(onClick).toHaveBeenCalledTimes(moves ? 0 : 1);
        drag(button, [400, 400]);
        click();
        expect(onClick).toHaveBeenCalledTimes(moves ? 1 : 2);
      }
    });

    it("follows the finger between both heights, then slides down", () => {
      const { sheetEl, headerEl, isTall } = mountTallSheet();
      headerEl.dispatchEvent(pointerEvent("pointerdown", { clientY: 400 }));
      for (const [clientY, maxHeight, transform] of [
        [350, "550px", ""],
        [100, "700px", ""],
        [440, "500px", "translateY(40px)"],
        [380, "520px", ""],
      ] as const) {
        window.dispatchEvent(pointerEvent("pointermove", { clientY }));
        expect(sheetEl.style.maxHeight).toBe(maxHeight);
        expect(sheetEl.style.transform).toBe(transform);
      }
      // A slow drag that ends near where it began changes nothing.
      now += 1000;
      window.dispatchEvent(pointerEvent("pointerup", { clientY: 380 }));
      expect(sheetEl.style.maxHeight).toBe("");
      expect(isTall()).toBe(false);
    });

    it("still counts a tap that wobbles, but not the click after a drag", () => {
      const { handleEl, isTall } = mountTallSheet();
      const click = () =>
        handleEl.dispatchEvent(new MouseEvent("click", { detail: 1 }));
      drag(handleEl, [400, 391]);
      expect(isTall()).toBe(false);
      click();
      expect(isTall()).toBe(true);
      drag(handleEl, [400, 460]);
      expect(isTall()).toBe(false);
      click();
      expect(isTall()).toBe(false);
    });

    it("settles on the height it had before letting it animate again", () => {
      const { sheetEl, headerEl } = mountTallSheet();
      const reads: string[] = [];
      vi.spyOn(sheetEl, "offsetHeight", "get").mockImplementation(() => {
        reads.push(sheetEl.className);
        return 500;
      });
      drag(headerEl, [400, 420]);
      expect(reads.at(-1)).toBe("is-dragging");
    });

    it("keeps a list's place when a small pull changes nothing", () => {
      const { sheetEl, headerEl } = mountTallSheet();
      const list = document.createElement("div");
      sheetEl.append(list);
      list.scrollTop = 100;
      // A list that fits at the taller height goes back to its top.
      vi.spyOn(sheetEl, "offsetHeight", "get").mockImplementation(() => {
        if (sheetEl.classList.contains("sheet--tall")) list.scrollTop = 0;
        return 500;
      });
      drag(headerEl, [400, 420]);
      expect(list.scrollTop).toBe(100);
    });

    it("grows from the content first, then leaves it to scroll", () => {
      const { bodyEl, sheetEl, onDismiss, isTall, handle } = mountTallSheet();
      bodyEl.scrollTop = 40;
      bodyEl.dispatchEvent(pointerEvent("pointerdown", { clientY: 400 }));
      const grow = dispatchTouch(bodyEl, "touchmove", { clientY: 398 });
      expect(grow.defaultPrevented).toBe(true);
      expect(bodyEl.scrollTop).toBe(40);
      window.dispatchEvent(pointerEvent("pointercancel", { clientY: 398 }));

      drag(bodyEl, [400, 330]);
      expect(isTall()).toBe(true);

      bodyEl.dispatchEvent(pointerEvent("pointerdown", { clientY: 400 }));
      const scroll = dispatchTouch(bodyEl, "touchmove", { clientY: 398 });
      expect(scroll.defaultPrevented).toBe(false);
      window.dispatchEvent(pointerEvent("pointermove", { clientY: 330 }));
      expect(sheetEl.classList.contains("is-dragging")).toBe(false);
      window.dispatchEvent(pointerEvent("pointerup", { clientY: 330 }));

      // Pulling down scrolls back to the top before it shrinks the sheet.
      drag(bodyEl, [400, 470]);
      expect(isTall()).toBe(true);
      bodyEl.scrollTop = 0;
      drag(bodyEl, [400, 470]);
      expect(isTall()).toBe(false);
      expect(onDismiss).not.toHaveBeenCalled();

      drag(bodyEl, [400, 330]);
      handle.reset();
      expect(isTall()).toBe(false);
    });

    it("scrolls and closes as usual when the content already fits", () => {
      const sheet = mountTallSheet({ low: 300, tall: 310 });
      sheet.bodyEl.dispatchEvent(pointerEvent("pointerdown", { clientY: 400 }));
      const scroll = dispatchTouch(sheet.bodyEl, "touchmove", { clientY: 390 });
      expect(scroll.defaultPrevented).toBe(false);
      window.dispatchEvent(pointerEvent("pointercancel", { clientY: 390 }));

      drag(sheet.headerEl, [400, 330]);
      drag(sheet.headerEl, [400, 470]);
      expect(sheet.onDismiss).toHaveBeenCalledTimes(1);
    });

    it("resizes from the handle by tap or key, but not after a mouse drag", () => {
      const { handleEl, isTall } = mountTallSheet();
      const click = (detail: number) =>
        handleEl.dispatchEvent(new MouseEvent("click", { detail }));
      click(1);
      expect(isTall()).toBe(true);
      click(0);
      expect(isTall()).toBe(false);

      drag(handleEl, [400, 330]);
      click(1);
      expect(isTall()).toBe(true);
      click(0);
      expect(isTall()).toBe(false);
    });
  });
});
