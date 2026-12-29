// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReachabilitySummary } from "../src/map/hexLayer";
import { createInitialAppState, type AppState } from "../src/state/appState";
import { ControlPanel, type ControlPanelHandlers } from "../src/ui/controlPanel";
import { getOfficeHub, hubToPinInput } from "../src/worker/types";

const EMPTY_SUMMARY: ReachabilitySummary = {
  totalHexes: 1000,
  reachableHexes: 420,
  reachableAreaKm2: 44.1,
  scheduledReachableHexes: 480,
  deltaHexesVsScheduled: -60,
  deltaPctVsScheduled: -12,
  affordableHexes: 420,
};

function makeHandlers(): ControlPanelHandlers & {
  readonly onToggleMobileSheet: ReturnType<typeof vi.fn<() => void>>;
} {
  return {
    onModeChange: vi.fn(),
    onTripChange: vi.fn(),
    onMorningArriveChange: vi.fn(),
    onEveningDepartChange: vi.fn(),
    onSatLateDepartChange: vi.fn(),
    onCutoffChange: vi.fn(),
    onMaxRentChange: vi.fn(),
    onRentBedroomsChange: vi.fn(),
    onOverlayModeChange: vi.fn(),
    onSelectHubA: vi.fn(),
    onSelectHubB: vi.fn(),
    onToggleCoupleMode: vi.fn(),
    onToggleDropPin: vi.fn(),
    onToggleMobileSheet: vi.fn(),
    onShareLink: vi.fn(() => true),
    onReset: vi.fn(),
  };
}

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

function mountPanel(overrides: Partial<AppState> = {}) {
  const container = document.createElement("aside");
  document.body.appendChild(container);
  const handlers = makeHandlers();
  const panel = new ControlPanel(container, handlers);
  const state: AppState = { ...createInitialAppState(), ...overrides };
  panel.update(state, EMPTY_SUMMARY);
  const toggleBtn = container.querySelector<HTMLButtonElement>(
    ".control-panel__mobile-toggle",
  )!;
  const summaryEl = container.querySelector<HTMLElement>(
    ".mobile-toggle-summary",
  )!;
  const bodyEl = container.querySelector<HTMLDivElement>(
    ".control-panel__body",
  )!;
  return { container, handlers, panel, state, toggleBtn, summaryEl, bodyEl };
}

describe("ControlPanel mobile bottom sheet", () => {
  const mounted: ControlPanel[] = [];

  afterEach(() => {
    while (mounted.length > 0) {
      mounted.pop()!.dispose();
    }
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function createPanel(overrides: Partial<AppState> = {}) {
    const ctx = mountPanel(overrides);
    mounted.push(ctx.panel);
    return ctx;
  }

  it("updates collapsed summary text across hubs, reliability modes, cutoffs, and couple mode", () => {
    const { panel, state, summaryEl, container } = createPanel();

    expect(summaryEl.textContent).toBe("King's Cross \u00b7 P90 \u00b7 60m");
    expect(container.querySelector(".mobile-toggle-chevron svg")).not.toBeNull();

    panel.update(
      {
        ...state,
        pinA: hubToPinInput(getOfficeHub("canary_wharf")),
        mode: "scheduled",
        maxCutoffMins: 45,
      },
      EMPTY_SUMMARY,
    );
    expect(summaryEl.textContent).toBe(
      "Canary Wharf \u00b7 Scheduled \u00b7 45m",
    );

    panel.update({ ...state, mode: "p50", maxCutoffMins: 35 }, EMPTY_SUMMARY);
    expect(summaryEl.textContent).toBe("King's Cross \u00b7 P50 \u00b7 35m");

    panel.update(
      { ...state, mode: "sat_late", satLateDepartMins: 1410, maxCutoffMins: 50 },
      EMPTY_SUMMARY,
    );
    expect(summaryEl.textContent).toBe(
      "King's Cross \u00b7 Sat 23:30 \u00b7 50m",
    );

    panel.update(
      { ...state, mode: "sat_late", satLateDepartMins: 1440, maxCutoffMins: 50 },
      EMPTY_SUMMARY,
    );
    expect(summaryEl.textContent).toBe(
      "King's Cross \u00b7 Sat 00:00 \u00b7 50m",
    );

    panel.update(
      { ...state, coupleMode: true, mode: "p90", maxCutoffMins: 45 },
      EMPTY_SUMMARY,
    );
    expect(summaryEl.textContent).toBe("2 workplaces \u00b7 P90 \u00b7 45m");
  });

  it("expands on swipe up when collapsed and suppresses any trailing synthetic click", () => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { container, handlers, toggleBtn } = createPanel({
      mobileSheetExpanded: false,
    });

    toggleBtn.dispatchEvent(pointerEvent("pointerdown", { clientY: 780 }));
    now += 40;
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 730 }));
    expect(container.classList.contains("is-dragging")).toBe(true);
    expect(container.style.transform).toBe("translateY(-50px)");

    // Clamps upward visual drag at -56px.
    now += 40;
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 660 }));
    expect(container.style.transform).toBe("translateY(-56px)");

    now += 40;
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 660 }));
    expect(container.classList.contains("is-dragging")).toBe(false);
    expect(container.style.transform).toBe("");
    expect(handlers.onToggleMobileSheet).toHaveBeenCalledTimes(1);

    // Trailing synthetic click emitted by the browser must not double-toggle.
    toggleBtn.click();
    expect(handlers.onToggleMobileSheet).toHaveBeenCalledTimes(1);

    // Subsequent genuine tap still toggles normally.
    toggleBtn.dispatchEvent(pointerEvent("pointerdown", { clientY: 780 }));
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 780 }));
    toggleBtn.click();
    expect(handlers.onToggleMobileSheet).toHaveBeenCalledTimes(2);
  });

  it("expands on a fast upward flick below the distance threshold", () => {
    let now = 2000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { handlers, toggleBtn } = createPanel({ mobileSheetExpanded: false });

    toggleBtn.dispatchEvent(pointerEvent("pointerdown", { clientY: 780 }));
    now += 40;
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 758 }));
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 758 }));

    expect(handlers.onToggleMobileSheet).toHaveBeenCalledTimes(1);
  });

  it("collapses on swipe down when expanded and ignores wrong-direction swipes", () => {
    let now = 3000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { container, handlers, panel, state, toggleBtn } = createPanel({
      mobileSheetExpanded: true,
    });

    // Swipe up while already expanded is a no-op (even with trailing click).
    toggleBtn.dispatchEvent(pointerEvent("pointerdown", { clientY: 220 }));
    now += 40;
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 160 }));
    expect(container.style.transform).toBe("translateY(0px)");
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 160 }));
    toggleBtn.click();
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();

    // Swipe down while expanded collapses once and clamps transform to 96px.
    now += 200;
    toggleBtn.dispatchEvent(pointerEvent("pointerdown", { clientY: 220 }));
    now += 50;
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 360 }));
    expect(container.style.transform).toBe("translateY(96px)");
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 360 }));
    toggleBtn.click();
    expect(handlers.onToggleMobileSheet).toHaveBeenCalledTimes(1);
    expect(container.style.transform).toBe("");

    // Swipe down while already collapsed is a no-op.
    panel.update({ ...state, mobileSheetExpanded: false }, EMPTY_SUMMARY);
    now += 200;
    toggleBtn.dispatchEvent(pointerEvent("pointerdown", { clientY: 780 }));
    now += 50;
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 860 }));
    expect(container.style.transform).toBe("translateY(24px)");
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 860 }));
    toggleBtn.click();
    expect(handlers.onToggleMobileSheet).toHaveBeenCalledTimes(1);
    expect(container.style.transform).toBe("");
  });

  it("snaps back without toggling after a slow drag below threshold", () => {
    let now = 4000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { container, handlers, toggleBtn } = createPanel({
      mobileSheetExpanded: false,
    });

    toggleBtn.dispatchEvent(pointerEvent("pointerdown", { clientY: 780 }));
    now += 200;
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 760 }));
    expect(container.classList.contains("is-dragging")).toBe(true);
    expect(container.style.transform).toBe("translateY(-20px)");

    now += 200;
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 760 }));
    expect(container.classList.contains("is-dragging")).toBe(false);
    expect(container.style.transform).toBe("");
    // Trailing click after a cancelled drag (>= 10px) must also be suppressed.
    toggleBtn.click();
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();
  });

  it("allows normal tap and click on the mobile toggle bar to toggle cleanly", () => {
    const { handlers, toggleBtn } = createPanel({ mobileSheetExpanded: false });

    // Direct click (keyboard activation or programmatic click).
    toggleBtn.click();
    expect(handlers.onToggleMobileSheet).toHaveBeenCalledTimes(1);

    // Touch tap with tiny (<10px) finger jitter followed by click.
    toggleBtn.dispatchEvent(pointerEvent("pointerdown", { clientY: 780 }));
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 777 }));
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 777 }));
    toggleBtn.click();
    expect(handlers.onToggleMobileSheet).toHaveBeenCalledTimes(2);
  });

  it("collapses from body swipe down only at scrollTop 0 and ignores interactive controls", () => {
    let now = 5000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { container, handlers, bodyEl } = createPanel({
      mobileSheetExpanded: true,
    });

    // Dragging on range slider, select, or button inside body does not start a sheet drag.
    const cutoffSlider = container.querySelector<HTMLInputElement>(
      "#cutoff-slider",
    )!;
    const timeSelect = container.querySelector<HTMLSelectElement>(
      "#commute-time-select",
    )!;
    const hubButton = container.querySelector<HTMLButtonElement>(".hub-chip")!;

    for (const target of [cutoffSlider, timeSelect, hubButton]) {
      target.dispatchEvent(pointerEvent("pointerdown", { clientY: 300 }));
      now += 30;
      window.dispatchEvent(pointerEvent("pointermove", { clientY: 380 }));
      window.dispatchEvent(pointerEvent("pointerup", { clientY: 380 }));
    }
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();

    // Dragging down when body is scrolled past top does not collapse.
    bodyEl.scrollTop = 48;
    const heading = bodyEl.querySelector<HTMLElement>(".panel-section__title")!;
    heading.dispatchEvent(pointerEvent("pointerdown", { clientY: 300 }));
    now += 30;
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 380 }));
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 380 }));
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();

    // Dragging up at scrollTop 0 cancels the sheet drag so body scrolling works.
    bodyEl.scrollTop = 0;
    heading.dispatchEvent(pointerEvent("pointerdown", { clientY: 300 }));
    now += 30;
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 240 }));
    expect(container.classList.contains("is-dragging")).toBe(false);
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 240 }));
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();

    // Dragging down on non-interactive body content at scrollTop 0 collapses.
    now += 100;
    heading.dispatchEvent(pointerEvent("pointerdown", { clientY: 300 }));
    now += 40;
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 360 }));
    expect(container.classList.contains("is-dragging")).toBe(true);
    expect(container.style.transform).toBe("translateY(60px)");
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 360 }));
    expect(container.style.transform).toBe("");
    expect(handlers.onToggleMobileSheet).toHaveBeenCalledTimes(1);
  });

  it("ignores drag gestures when the mobile toggle bar is hidden on desktop", () => {
    const { container, handlers, toggleBtn, bodyEl } = createPanel({
      mobileSheetExpanded: true,
    });
    toggleBtn.style.display = "none";

    bodyEl.dispatchEvent(pointerEvent("pointerdown", { clientY: 200 }));
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 280 }));
    expect(container.classList.contains("is-dragging")).toBe(false);
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 280 }));

    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();
  });

  it("cleans up active drag listeners and clears transform on dispose()", () => {
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const { container, handlers, panel, toggleBtn } = createPanel({
      mobileSheetExpanded: false,
    });

    toggleBtn.dispatchEvent(pointerEvent("pointerdown", { clientY: 780 }));
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 740 }));
    expect(container.classList.contains("is-dragging")).toBe(true);
    expect(container.style.transform).toBe("translateY(-40px)");

    panel.dispose();
    expect(container.classList.contains("is-dragging")).toBe(false);
    expect(container.style.transform).toBe("");
    expect(removeSpy).toHaveBeenCalledWith("pointermove", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("pointerup", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith(
      "pointercancel",
      expect.any(Function),
    );

    // Events fired after dispose() are ignored without throwing.
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 700 }));
    toggleBtn.click();
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();
  });

  it("falls back cleanly to touch events when PointerEvent is unavailable", () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      window,
      "PointerEvent",
    );
    Reflect.deleteProperty(window, "PointerEvent");
    try {
      const { container, handlers, toggleBtn } = createPanel({
        mobileSheetExpanded: false,
      });

      const makeTouchList = (touches: Touch[]): TouchList =>
        Object.assign(touches, {
          item: (index: number) => touches[index] ?? null,
        }) as unknown as TouchList;

      const touch = (clientY: number) =>
        ({ identifier: 7, clientX: 160, clientY }) as Touch;

      const dispatchTouch = (
        target: EventTarget,
        type: "touchstart" | "touchmove" | "touchend",
        clientY: number,
      ) => {
        const list = makeTouchList([touch(clientY)]);
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperties(ev, {
          touches: { value: type === "touchend" ? makeTouchList([]) : list },
          changedTouches: { value: list },
        });
        target.dispatchEvent(ev);
      };

      dispatchTouch(toggleBtn, "touchstart", 780);
      dispatchTouch(window, "touchmove", 730);
      expect(container.classList.contains("is-dragging")).toBe(true);
      expect(container.style.transform).toBe("translateY(-50px)");

      dispatchTouch(window, "touchend", 730);
      expect(container.classList.contains("is-dragging")).toBe(false);
      expect(container.style.transform).toBe("");
      expect(handlers.onToggleMobileSheet).toHaveBeenCalledTimes(1);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(window, "PointerEvent", originalDescriptor);
      }
    }
  });
});
