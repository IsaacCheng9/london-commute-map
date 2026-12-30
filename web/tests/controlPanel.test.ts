// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReachabilitySummary } from "../src/map/hexLayer";
import { createInitialAppState, type AppState } from "../src/state/appState";
import {
  ControlPanel,
  hasNonDefaultFilters,
  hasNonDefaultState,
  type ControlPanelHandlers,
} from "../src/ui/controlPanel";
import { notes } from "../src/ui/figureInfo";
import { LocationSearch } from "../src/ui/search";
import { readStylesCss } from "./readStylesCss";
import { matchWidth } from "./setup";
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
    onAccessModeChange: vi.fn(),
    onMaxAccessMinsChange: vi.fn(),
    onMaxChangesChange: vi.fn(),
    onToggleIncludeBuses: vi.fn(),
    onToggleTransitLines: vi.fn(),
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

function extractMobileMediaBlocks(css: string): string {
  const normalised = css.replace(/\s+/g, " ");
  const marker = "@media (max-width: 768px) {";
  const blocks: string[] = [];
  let searchFrom = 0;
  while (true) {
    const start = normalised.indexOf(marker, searchFrom);
    if (start === -1) {
      break;
    }
    let depth = 1;
    let i = start + marker.length;
    while (i < normalised.length && depth > 0) {
      if (normalised[i] === "{") {
        depth += 1;
      } else if (normalised[i] === "}") {
        depth -= 1;
      }
      i += 1;
    }
    blocks.push(normalised.slice(start, i));
    searchFrom = i;
  }
  return blocks.join(" ");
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

  beforeEach(() => {
    vi.stubGlobal("matchMedia", (query: string) => matchWidth(query, 390));
  });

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

  it("keeps less common settings in a closed section that counts the changed ones", () => {
    const { panel, state, container } = createPanel();
    const more = container.querySelector<HTMLDetailsElement>(
      ".fold",
    )!;
    const count = more.querySelector(".fold__value")!;
    expect(more.open).toBe(false);
    expect(more.querySelector("h2")!.textContent).toBe("More options");
    expect(count.textContent).toBe("");
    for (const selector of [
      ".couple-toggle",
      ".pin-b-section",
      ".quick-trips",
      ".segmented-control--access",
      "#max-access-slider",
      ".bus-toggle",
      ".transit-lines-toggle",
      "#area-limit-maxPark",
      ".segmented-control--overlay",
    ]) {
      expect(more.querySelector(selector), selector).not.toBeNull();
    }
    for (const selector of [
      ".horizon-pills",
      ".time-row",
      ".hub-grid",
      "#cutoff-slider",
      ".segmented-control--bedrooms",
      "#rent-slider",
    ]) {
      const control = container.querySelector(selector)!;
      expect(more.contains(control), selector).toBe(false);
    }

    const place = { lat: 51.5, lng: -0.1, label: "Gym" };
    const changes: readonly Partial<AppState>[] = [
      { coupleMode: true },
      { quickTripPlaces: [place, { ...place, label: "Mum" }] },
      { accessMode: "cycle" },
      { maxAccessMins: 15 },
      { maxChanges: 0 },
      { hasBuses: true, includeBuses: false },
      { showTransitLines: true },
      { overlayMode: "rent" },
      { areaLimits: { maxPark: 10 } },
    ];
    let combined = state;
    changes.forEach((change, index) => {
      panel.update({ ...state, ...change }, EMPTY_SUMMARY);
      expect(count.textContent).toBe("1 changed");
      combined = { ...combined, ...change };
      panel.update(combined, EMPTY_SUMMARY);
      expect(count.textContent).toBe(`${index + 1} changed`);
    });
    // Count each limit, as they are separate choices.
    panel.update({ ...state, areaLimits: { maxPark: 10, maxNo2: 18 } }, EMPTY_SUMMARY);
    expect(count.textContent).toBe("2 changed");
    // Count only settings inside the section, and ignore buses without data.
    panel.update(
      { ...state, maxCutoffMins: 30, hasBuses: false, includeBuses: false },
      EMPTY_SUMMARY,
    );
    expect(count.textContent).toBe("");
  });

  it("opens the section to name a quick trip place that was just added", () => {
    const { panel, container } = createPanel({
      quickTripPlaces: [{ lat: 51.5, lng: -0.1, label: "Gym" }],
    });
    panel.quickTrips.focusLastName();
    expect(container.querySelector<HTMLDetailsElement>(".fold")!.open).toBe(true);
  });

  it("marks a rent or crime limit in the folded summary only when it applies", () => {
    const { panel, state, container } = createPanel();
    const marker = container.querySelector(".mobile-toggle-limits")!;
    panel.update({ ...state, hasCrime: true, maxCrimePer1k: null }, EMPTY_SUMMARY);
    expect(marker.textContent).toBe("");
    panel.update({ ...state, maxRentGbp: 1200 }, EMPTY_SUMMARY);
    expect(marker.textContent).toBe("Limits on");
    panel.update({ ...state, hasCrime: true, maxCrimePer1k: 80 }, EMPTY_SUMMARY);
    expect(marker.textContent).toBe("Limits on");
    panel.update({ ...state, hasCrime: false, maxCrimePer1k: 80 }, EMPTY_SUMMARY);
    expect(marker.textContent).toBe("");
  });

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

    // Dragging on range slider, select, button, or label inside body does not start a sheet drag.
    const cutoffSlider = container.querySelector<HTMLInputElement>(
      "#cutoff-slider",
    )!;
    const timeSelect = container.querySelector<HTMLSelectElement>(
      "#commute-time-select",
    )!;
    const hubButton = container.querySelector<HTMLButtonElement>(".hub-chip")!;
    const coupleLabelText = container.querySelector<HTMLElement>(
      ".couple-toggle__label",
    )!;

    for (const target of [cutoffSlider, timeSelect, hubButton, coupleLabelText]) {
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
    const { container, handlers, panel, toggleBtn, bodyEl } = createPanel({
      mobileSheetExpanded: false,
    });
    const bodyRemoveSpy = vi.spyOn(bodyEl, "removeEventListener");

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
    expect(bodyRemoveSpy).toHaveBeenCalledWith(
      "touchmove",
      expect.any(Function),
    );

    // Events fired after dispose() are ignored without throwing.
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 700 }));
    toggleBtn.click();
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();
  });

  it("guards body touchmove against native overscroll only for downward drags at scrollTop 0", () => {
    const { bodyEl } = createPanel({ mobileSheetExpanded: true });
    const heading = bodyEl.querySelector<HTMLElement>(".panel-section__title")!;

    bodyEl.scrollTop = 0;
    heading.dispatchEvent(pointerEvent("pointerdown", { clientY: 300 }));

    const downwardAtTop = dispatchTouch(bodyEl, "touchmove", { clientY: 312 });
    expect(downwardAtTop.defaultPrevented).toBe(true);

    const upwardAtTop = dispatchTouch(bodyEl, "touchmove", { clientY: 288 });
    expect(upwardAtTop.defaultPrevented).toBe(false);

    bodyEl.scrollTop = 24;
    const downwardWhenScrolled = dispatchTouch(bodyEl, "touchmove", {
      clientY: 318,
    });
    expect(downwardWhenScrolled.defaultPrevented).toBe(false);

    window.dispatchEvent(pointerEvent("pointerup", { clientY: 318 }));
  });

  it("cancels an active drag cleanly on pointercancel and suppresses a trailing toggle click", () => {
    const { container, handlers, toggleBtn } = createPanel({
      mobileSheetExpanded: false,
    });

    toggleBtn.dispatchEvent(pointerEvent("pointerdown", { clientY: 780 }));
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 730 }));
    expect(container.classList.contains("is-dragging")).toBe(true);
    expect(container.style.transform).toBe("translateY(-50px)");

    window.dispatchEvent(pointerEvent("pointercancel", { clientY: 730 }));
    expect(container.classList.contains("is-dragging")).toBe(false);
    expect(container.style.transform).toBe("");
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();

    toggleBtn.click();
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();
  });

  it("aborts a horizontal drag on the toggle bar cleanly without toggling", () => {
    const { container, handlers, toggleBtn } = createPanel({
      mobileSheetExpanded: false,
    });

    toggleBtn.dispatchEvent(
      pointerEvent("pointerdown", { clientX: 160, clientY: 780 }),
    );
    window.dispatchEvent(
      pointerEvent("pointermove", { clientX: 180, clientY: 778 }),
    );
    expect(container.classList.contains("is-dragging")).toBe(false);
    expect(container.style.transform).toBe("");

    window.dispatchEvent(
      pointerEvent("pointermove", { clientX: 180, clientY: 700 }),
    );
    expect(container.classList.contains("is-dragging")).toBe(false);
    expect(container.style.transform).toBe("");

    window.dispatchEvent(
      pointerEvent("pointerup", { clientX: 180, clientY: 700 }),
    );
    toggleBtn.click();
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();
  });

  it("falls back cleanly to touch events when PointerEvent is unavailable", () => {
    withNoPointerEvents(() => {
      const { container, handlers, toggleBtn } = createPanel({
        mobileSheetExpanded: false,
      });

      dispatchTouch(toggleBtn, "touchstart", { clientY: 780 });
      dispatchTouch(window, "touchmove", { clientY: 730 });
      expect(container.classList.contains("is-dragging")).toBe(true);
      expect(container.style.transform).toBe("translateY(-50px)");

      dispatchTouch(window, "touchend", { clientY: 730 });
      expect(container.classList.contains("is-dragging")).toBe(false);
      expect(container.style.transform).toBe("");
      expect(handlers.onToggleMobileSheet).toHaveBeenCalledTimes(1);
    });
  });

  it("cancels a touch-fallback drag cleanly on touchcancel and suppresses trailing click", () => {
    withNoPointerEvents(() => {
      const { container, handlers, toggleBtn } = createPanel({
        mobileSheetExpanded: false,
      });

      dispatchTouch(toggleBtn, "touchstart", { clientY: 780 });
      dispatchTouch(window, "touchmove", { clientY: 730 });
      expect(container.classList.contains("is-dragging")).toBe(true);
      expect(container.style.transform).toBe("translateY(-50px)");

      dispatchTouch(window, "touchcancel", { clientY: 730 });
      expect(container.classList.contains("is-dragging")).toBe(false);
      expect(container.style.transform).toBe("");
      expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();

      toggleBtn.click();
      expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();
    });
  });

  it("supports touch-fallback body swipe-down at scrollTop 0 and ignores interactive controls", () => {
    withNoPointerEvents(() => {
      const { container, handlers, bodyEl } = createPanel({
        mobileSheetExpanded: true,
      });

      const cutoffSlider = container.querySelector<HTMLInputElement>(
        "#cutoff-slider",
      )!;
      const timeSelect = container.querySelector<HTMLSelectElement>(
        "#commute-time-select",
      )!;
      const hubButton = container.querySelector<HTMLButtonElement>(".hub-chip")!;

      for (const target of [cutoffSlider, timeSelect, hubButton]) {
        dispatchTouch(target, "touchstart", { clientY: 300 });
        dispatchTouch(window, "touchmove", { clientY: 380 });
        dispatchTouch(window, "touchend", { clientY: 380 });
      }
      expect(container.classList.contains("is-dragging")).toBe(false);
      expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();

      bodyEl.scrollTop = 0;
      const heading = bodyEl.querySelector<HTMLElement>(
        ".panel-section__title",
      )!;
      dispatchTouch(heading, "touchstart", { clientY: 300 });
      const moveEvent = dispatchTouch(window, "touchmove", { clientY: 360 });
      expect(moveEvent.defaultPrevented).toBe(true);
      expect(container.classList.contains("is-dragging")).toBe(true);
      expect(container.style.transform).toBe("translateY(60px)");

      dispatchTouch(window, "touchend", { clientY: 360 });
      expect(container.classList.contains("is-dragging")).toBe(false);
      expect(container.style.transform).toBe("");
      expect(handlers.onToggleMobileSheet).toHaveBeenCalledTimes(1);
    });
  });

  it("arms toggle click suppression on pointer lift after a held horizontal abort", () => {
    vi.useFakeTimers();
    const { container, handlers, toggleBtn } = createPanel({
      mobileSheetExpanded: false,
    });

    toggleBtn.dispatchEvent(
      pointerEvent("pointerdown", { clientX: 160, clientY: 780 }),
    );
    window.dispatchEvent(
      pointerEvent("pointermove", { clientX: 185, clientY: 780 }),
    );
    expect(container.classList.contains("is-dragging")).toBe(false);
    expect(container.style.transform).toBe("");

    // Hold longer than the 400ms suppression timeout before lifting.
    vi.advanceTimersByTime(600);
    window.dispatchEvent(
      pointerEvent("pointerup", { clientX: 185, clientY: 780 }),
    );
    toggleBtn.click();
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();
  });

  it("clears an active drag when update() flips mobileSheetExpanded mid-drag", () => {
    const { container, handlers, panel, state, toggleBtn } = createPanel({
      mobileSheetExpanded: true,
    });

    toggleBtn.dispatchEvent(pointerEvent("pointerdown", { clientY: 220 }));
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 280 }));
    expect(container.classList.contains("is-dragging")).toBe(true);
    expect(container.style.transform).toBe("translateY(60px)");

    // External state flip collapses the sheet mid-drag.
    panel.update({ ...state, mobileSheetExpanded: false }, EMPTY_SUMMARY);
    expect(container.classList.contains("is-dragging")).toBe(false);
    expect(container.style.transform).toBe("");

    // Lifting after the external flip must not invert the toggle.
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 320 }));
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();
  });

  it("prevents native overscroll immediately on a 3px downward body touchmove in touch-fallback mode", () => {
    withNoPointerEvents(() => {
      const { container, bodyEl } = createPanel({
        mobileSheetExpanded: true,
      });

      bodyEl.scrollTop = 0;
      const heading = bodyEl.querySelector<HTMLElement>(
        ".panel-section__title",
      )!;
      dispatchTouch(heading, "touchstart", { clientY: 300 });

      const smallDownwardMove = dispatchTouch(window, "touchmove", {
        clientY: 303,
      });
      expect(smallDownwardMove.defaultPrevented).toBe(true);
      expect(container.classList.contains("is-dragging")).toBe(false);

      dispatchTouch(window, "touchend", { clientY: 303 });
    });
  });

  it("keeps mobile floating top search, compact Filters header, and desktop search re-attachment cleanly styled", async () => {
    const stylesCss = await readStylesCss();
    const mobileMediaCss = extractMobileMediaBlocks(stylesCss);

    // Floating top search bar and quick-chip row are hidden on desktop and visible on mobile.
    expect(stylesCss).toMatch(
      /\.mobile-top-chrome[\s\S]*?display:\s*none/,
    );
    expect(stylesCss).toMatch(
      /\.header-actions\s+\.header-action-btn--close[\s\S]*?display:\s*none/,
    );
    expect(mobileMediaCss).toContain(".mobile-top-chrome {");
    expect(mobileMediaCss).toContain(".mobile-search-slot .search-input {");
    expect(mobileMediaCss).toContain(".mobile-quick-chips {");
    expect(mobileMediaCss).toContain(".mobile-chip {");
    expect(mobileMediaCss).toContain(
      ".control-panel--expanded .control-panel__mobile-title {",
    );
    expect(mobileMediaCss).toContain(
      ".app-shell--mobile-sheet-active .control-panel:not(.control-panel--expanded) {",
    );

    const { container, handlers, panel, state } = createPanel({
      mobileSheetExpanded: true,
    });
    const search = new LocationSearch(panel.searchContainer, {
      onInspectPlace: vi.fn(),
      onSetWorkplace: vi.fn(),
    });
    try {
      // Mobile header shows accessible h2 Filters heading and close button while keeping desktop h1.
      const mobileTitle = container.querySelector(
        ".control-panel__mobile-title",
      )!;
      expect(mobileTitle.tagName).toBe("H2");
      expect(mobileTitle.textContent).toBe("Filters");
      expect(mobileTitle.hasAttribute("aria-hidden")).toBe(false);
      expect(mobileMediaCss).toMatch(
        /\.map-canvas\s+\.maplibregl-ctrl-bottom-right\s*\{[^}]*env\(safe-area-inset-right,\s*0px\)[^}]*calc\(56px\s*\+\s*env\(safe-area-inset-bottom,\s*0px\)\)/,
      );
      expect(mobileMediaCss).toMatch(
        /\.mobile-top-chrome\s*\{[^}]*left:\s*env\(safe-area-inset-left,\s*0px\)[^}]*right:\s*env\(safe-area-inset-right,\s*0px\)/,
      );
      expect(mobileMediaCss).toMatch(
        /\.control-panel\.control-panel--expanded\s*\{[^}]*padding-left:\s*env\(safe-area-inset-left,\s*0px\)[^}]*padding-right:\s*env\(safe-area-inset-right,\s*0px\)/,
      );
      expect(mobileMediaCss).toMatch(
        /\.inspector-card\s*\{[^}]*env\(safe-area-inset-right,\s*0px\)[^}]*env\(safe-area-inset-left,\s*0px\)/,
      );
      expect(mobileMediaCss).toMatch(
        /\.control-panel--expanded\s+\.control-panel__header\s*\{[^}]*touch-action:\s*none/,
      );
      expect(stylesCss).toMatch(
        /@media\s*\(min-width:\s*769px\)\s*and\s*\(max-height:\s*500px\)\s*\{[\s\S]*?\.shortlist-drawer\s*\{[^}]*padding:\s*8px 10px/,
      );
      const shortHeightMatch = stylesCss.match(
        /@media\s*\(max-height:\s*500px\)\s*\{([\s\S]*?)\n\}\n/,
      );
      expect(shortHeightMatch?.[1]).not.toMatch(/padding:\s*8px 10px/);
      expect(mobileMediaCss).toMatch(
        /\.mobile-search-slot\s+\.search-feedback\s*\{[^}]*position:\s*absolute;[^}]*top:\s*calc\(100% \+ 6px\);[^}]*z-index:\s*24;/,
      );
      expect(stylesCss).toMatch(
        /@media\s*\(max-width:\s*768px\)\s*and\s*\(max-height:\s*500px\)\s*\{[\s\S]*?\.control-panel\.control-panel--expanded\s*\{[^}]*max-height:\s*calc\(100vh - 108px\);[^}]*max-height:\s*calc\(100dvh - 108px - env\(safe-area-inset-top,\s*0px\)\);/,
      );
      const toggleBtn = container.querySelector<HTMLButtonElement>(
        ".control-panel__mobile-toggle",
      )!;
      expect(toggleBtn.getAttribute("aria-label")).toBe("Collapse filters");
      panel.update({ ...state, mobileSheetExpanded: false }, EMPTY_SUMMARY);
      expect(toggleBtn.hasAttribute("aria-label")).toBe(false);
      panel.update({ ...state, mobileSheetExpanded: true }, EMPTY_SUMMARY);
      expect(toggleBtn.getAttribute("aria-label")).toBe("Collapse filters");

      const closeBtn = container.querySelector<HTMLButtonElement>(
        ".header-action-btn--close",
      )!;
      expect(closeBtn.getAttribute("aria-label")).toBe("Close filters");
      closeBtn.click();
      expect(handlers.onToggleMobileSheet).toHaveBeenCalledTimes(1);

      // Collapsed mobile summary pill shows Updating... while loading and reachable hex count once loaded.
      const countEl = container.querySelector<HTMLElement>(
        ".mobile-toggle-count",
      )!;
      expect(countEl.hidden).toBe(false);
      expect(countEl.textContent).toBe("Updating... \u00b7");
      // The folded bar on desktop shows the count only with this class.
      expect(countEl.classList.contains("is-loading")).toBe(true);
      panel.update({ ...state, loading: false }, EMPTY_SUMMARY);
      expect(countEl.textContent).toBe("420 areas \u00b7");
      expect(countEl.classList.contains("is-loading")).toBe(false);

      // Re-parenting searchContainer out (mobile top slot) and back into desktop slot works cleanly.
      const externalSlot = document.createElement("div");
      document.body.appendChild(externalSlot);
      externalSlot.appendChild(panel.searchContainer);
      expect(panel.searchContainer.parentElement).toBe(externalSlot);
      search.setFeedback("No mapped station within a 15 min walk of Heathrow.");
      expect(
        externalSlot.querySelector(".search-feedback:not([hidden])")
          ?.textContent,
      ).toBe("No mapped station within a 15 min walk of Heathrow.");

      panel.attachSearchContainer();
      expect(panel.searchContainer.parentElement).toBe(container);
      expect(panel.searchContainer.nextElementSibling).toBe(
        container.querySelector(".control-panel__body"),
      );
    } finally {
      search.dispose();
    }
  });

  it("clears a locked downward body drag when reversed back above the start point", () => {
    const { container, handlers, bodyEl } = createPanel({
      mobileSheetExpanded: true,
    });
    const heading = bodyEl.querySelector<HTMLElement>(".panel-section__title")!;

    bodyEl.scrollTop = 0;
    heading.dispatchEvent(pointerEvent("pointerdown", { clientY: 300 }));
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 360 }));
    expect(container.classList.contains("is-dragging")).toBe(true);
    expect(container.style.transform).toBe("translateY(60px)");

    window.dispatchEvent(pointerEvent("pointermove", { clientY: 290 }));
    expect(container.classList.contains("is-dragging")).toBe(false);
    expect(container.style.transform).toBe("");

    window.dispatchEvent(pointerEvent("pointerup", { clientY: 290 }));
    expect(container.style.transform).toBe("");
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();
  });

  it("ignores a second pointer during an active drag", () => {
    const { container, handlers, toggleBtn } = createPanel({
      mobileSheetExpanded: false,
    });

    toggleBtn.dispatchEvent(
      pointerEvent("pointerdown", { pointerId: 1, clientY: 780 }),
    );
    window.dispatchEvent(
      pointerEvent("pointermove", { pointerId: 1, clientY: 740 }),
    );
    expect(container.style.transform).toBe("translateY(-40px)");

    toggleBtn.dispatchEvent(
      pointerEvent("pointerdown", { pointerId: 2, clientY: 780 }),
    );
    window.dispatchEvent(
      pointerEvent("pointermove", { pointerId: 2, clientY: 680 }),
    );
    window.dispatchEvent(
      pointerEvent("pointerup", { pointerId: 2, clientY: 680 }),
    );
    expect(container.classList.contains("is-dragging")).toBe(true);
    expect(container.style.transform).toBe("translateY(-40px)");
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();

    window.dispatchEvent(
      pointerEvent("pointerup", { pointerId: 1, clientY: 740 }),
    );
    expect(container.classList.contains("is-dragging")).toBe(false);
    expect(container.style.transform).toBe("");
    expect(handlers.onToggleMobileSheet).toHaveBeenCalledTimes(1);
  });

  it("ignores non-primary mouse buttons on the toggle bar and sheet body", () => {
    const { container, handlers, toggleBtn, bodyEl } = createPanel({
      mobileSheetExpanded: true,
    });
    const heading = bodyEl.querySelector<HTMLElement>(".panel-section__title")!;
    bodyEl.scrollTop = 0;

    for (const target of [toggleBtn, heading]) {
      target.dispatchEvent(
        pointerEvent("pointerdown", {
          pointerType: "mouse",
          button: 2,
          clientY: 240,
        }),
      );
      window.dispatchEvent(
        pointerEvent("pointermove", {
          pointerType: "mouse",
          button: 2,
          clientY: 320,
        }),
      );
      expect(container.classList.contains("is-dragging")).toBe(false);
      expect(container.style.transform).toBe("");
      window.dispatchEvent(
        pointerEvent("pointerup", {
          pointerType: "mouse",
          button: 2,
          clientY: 320,
        }),
      );
    }

    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();
  });

  it("ignores a multi-touch start on the toggle bar in touch-fallback mode", () => {
    withNoPointerEvents(() => {
      const { container, handlers, toggleBtn } = createPanel({
        mobileSheetExpanded: false,
      });

      dispatchTouch(toggleBtn, "touchstart", {
        clientY: 780,
        touches: [
          { identifier: 7, clientX: 160, clientY: 780 },
          { identifier: 8, clientX: 200, clientY: 780 },
        ],
      });
      dispatchTouch(window, "touchmove", { clientY: 720 });
      expect(container.classList.contains("is-dragging")).toBe(false);
      expect(container.style.transform).toBe("");

      dispatchTouch(window, "touchend", { clientY: 720 });
      expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();
    });
  });

  it("renders Station Access toggle, disables cycle options when hasCycles is false, and updates max access slider and labels", () => {
    const { container, handlers, panel, state, summaryEl } = createPanel();

    const accessGroup = container.querySelector<HTMLElement>(
      '.segmented-control--access[aria-label="Station Access"]',
    )!;
    expect(accessGroup).not.toBeNull();
    const walkBtn = accessGroup.querySelector<HTMLButtonElement>(
      'button[data-access-mode="walk"]',
    )!;
    const cycleBtn = accessGroup.querySelector<HTMLButtonElement>(
      'button[data-access-mode="cycle"]',
    )!;
    const bothBtn = accessGroup.querySelector<HTMLButtonElement>(
      'button[data-access-mode="both"]',
    )!;

    expect(walkBtn.textContent).toBe("Walk");
    expect(cycleBtn.textContent).toBe("Cycle");
    expect(bothBtn.textContent).toBe("Both");
    expect(bothBtn.title).toBe("Walk or cycle to station");
    expect(walkBtn.getAttribute("aria-pressed")).toBe("true");
    expect(cycleBtn.disabled).toBe(false);
    expect(bothBtn.disabled).toBe(false);

    const slider = container.querySelector<HTMLInputElement>(
      "#max-access-slider",
    )!;
    const sliderLabel = container.querySelector<HTMLLabelElement>(
      'label[for="max-access-slider"]',
    )!;
    const sliderValue = sliderLabel.nextElementSibling as HTMLElement;
    const resetBtn = container.querySelector<HTMLButtonElement>(
      ".header-action-btn--reset",
    )!;

    expect(slider.min).toBe("5");
    expect(slider.max).toBe("45");
    expect(slider.step).toBe("5");
    expect(slider.value).toBe("30");
    expect(sliderLabel.textContent).toBe("Max Walk");
    expect(sliderLabel.title).toBe("Max Walk to Station");
    expect(sliderValue.textContent).toBe("30 mins");
    expect(resetBtn.disabled).toBe(true);

    expect(hasNonDefaultFilters(state)).toBe(false);
    const longer = { ...state, maxAccessMins: 45 };
    panel.update(longer, EMPTY_SUMMARY);
    expect(hasNonDefaultFilters(longer)).toBe(true);
    expect(resetBtn.disabled).toBe(false);
    panel.update(state, EMPTY_SUMMARY);
    expect(slider.value).toBe("30");
    expect(resetBtn.disabled).toBe(true);

    // Clicking access buttons invokes onAccessModeChange.
    cycleBtn.click();
    expect(handlers.onAccessModeChange).toHaveBeenCalledWith("cycle");
    bothBtn.click();
    expect(handlers.onAccessModeChange).toHaveBeenCalledWith("both");

    // Scrubbing max access slider invokes onMaxAccessMinsChange.
    slider.value = "15";
    slider.dispatchEvent(new Event("input"));
    expect(handlers.onMaxAccessMinsChange).toHaveBeenCalledWith(15);

    // Updating state updates dynamic label, slider value, reset button, and mobile summary.
    panel.update(
      { ...state, accessMode: "cycle", maxAccessMins: 30 },
      EMPTY_SUMMARY,
    );
    expect(cycleBtn.getAttribute("aria-pressed")).toBe("true");
    expect(slider.max).toBe("30");
    expect(sliderLabel.textContent).toBe("Max Cycle");
    expect(sliderLabel.title).toBe("Max Cycle to Station");
    expect(sliderValue.textContent).toBe("30 mins");
    expect(resetBtn.disabled).toBe(false);
    expect(summaryEl.textContent).toBe(
      "King's Cross \u00b7 P90 \u00b7 60m \u00b7 Cycle",
    );

    panel.update(
      { ...state, accessMode: "both", maxAccessMins: 30 },
      EMPTY_SUMMARY,
    );
    expect(bothBtn.getAttribute("aria-pressed")).toBe("true");
    expect(slider.max).toBe("30");
    expect(sliderLabel.textContent).toBe("Max Access");
    expect(sliderLabel.title).toBe("Max Access to Station");
    expect(summaryEl.textContent).toBe(
      "King's Cross \u00b7 P90 \u00b7 60m \u00b7 Walk/Cycle",
    );

    panel.update(
      { ...state, accessMode: "walk", maxAccessMins: 15 },
      EMPTY_SUMMARY,
    );
    expect(sliderLabel.textContent).toBe("Max Walk");
    expect(sliderLabel.title).toBe("Max Walk to Station");
    expect(sliderValue.textContent).toBe("15 mins");
    expect(resetBtn.disabled).toBe(false);
    expect(summaryEl.textContent).toBe(
      "King's Cross \u00b7 P90 \u00b7 60m \u00b7 \u226415m walk",
    );

    panel.update(
      { ...state, accessMode: "cycle", maxAccessMins: 20 },
      EMPTY_SUMMARY,
    );
    expect(summaryEl.textContent).toBe(
      "King's Cross \u00b7 P90 \u00b7 60m \u00b7 \u226420m cycle",
    );

    panel.update(
      { ...state, accessMode: "both", maxAccessMins: 10 },
      EMPTY_SUMMARY,
    );
    expect(summaryEl.textContent).toBe(
      "King's Cross \u00b7 P90 \u00b7 60m \u00b7 \u226410m walk/cycle",
    );

    // Offer a labelled menu for changes, and name the choice in the summary.
    const changes = container.querySelector<HTMLSelectElement>(
      "#max-changes-select",
    )!;
    expect(changes.labels![0]!.textContent).toBe("Changes");
    expect(Array.from(changes.options, (option) => option.text)).toEqual([
      "Any",
      "Direct only",
      "Up to 1",
      "Up to 2",
    ]);
    for (const [value, expected] of [
      ["0", 0],
      ["2", 2],
      ["", null],
    ] as const) {
      changes.value = value;
      changes.dispatchEvent(new Event("change"));
      expect(handlers.onMaxChangesChange).toHaveBeenLastCalledWith(expected);
    }
    panel.update({ ...state, maxChanges: 1 }, EMPTY_SUMMARY);
    expect(changes.value).toBe("1");
    expect(summaryEl.textContent).toBe(
      "King's Cross \u00b7 \u22641 change \u00b7 P90 \u00b7 60m",
    );
    panel.update({ ...state, maxChanges: 0 }, EMPTY_SUMMARY);
    expect(Array.from(summaryEl.children, (part) => part.textContent)).toEqual([
      "King's Cross \u00b7",
      " Direct \u00b7 P90 \u00b7 60m",
    ]);
    panel.update(state, EMPTY_SUMMARY);
    expect(changes.selectedOptions[0]!.text).toBe("Any");

    // When hasCycles is false, Cycle and Walk or Cycle are disabled with tooltip, while Walk remains enabled.
    panel.update(
      { ...state, hasCycles: false, accessMode: "walk", maxAccessMins: 30 },
      EMPTY_SUMMARY,
    );
    expect(walkBtn.disabled).toBe(false);
    expect(walkBtn.title).toBe("");
    expect(cycleBtn.disabled).toBe(true);
    expect(cycleBtn.title).toBe("Cycling data unavailable in this snapshot");
    expect(bothBtn.disabled).toBe(true);
    expect(bothBtn.title).toBe("Cycling data unavailable in this snapshot");
    expect(resetBtn.disabled).toBe(true);
  });

  it("hides header status pills in live loaded state and removes WASM and ms badges", () => {
    const { container } = createPanel({
      engineSource: "wasm",
      loading: false,
      computeMs: 3.1,
      routingError: undefined,
    });

    const statusRow = container.querySelector<HTMLElement>(".status-pills")!;
    const demoPill = container.querySelector<HTMLElement>(".pill--demo")!;
    const statusPill = container.querySelector<HTMLElement>(".pill--status")!;

    expect(statusRow.hidden).toBe(true);
    expect(demoPill.hidden).toBe(true);
    expect(statusPill.hidden).toBe(true);
    expect(container.textContent).not.toContain("WASM Engine");
    expect(container.textContent).not.toContain("Demo mode");
    expect(container.textContent).not.toMatch(/\bms\b/);
  });

  it("shows Demo mode without compute timing in demo state", () => {
    const { container } = createPanel({
      engineSource: "demo",
      loading: false,
      computeMs: 4.2,
      routingError: undefined,
    });

    const statusRow = container.querySelector<HTMLElement>(".status-pills")!;
    const demoPill = container.querySelector<HTMLElement>(".pill--demo")!;
    const statusPill = container.querySelector<HTMLElement>(".pill--status")!;

    expect(statusRow.hidden).toBe(false);
    expect(demoPill.hidden).toBe(false);
    expect(demoPill.textContent).toBe("Demo mode");
    expect(statusPill.hidden).toBe(true);
    expect(statusPill.textContent).toBe("");
    expect(container.textContent).not.toContain("Demo Engine");
    expect(container.textContent).not.toContain("WASM Engine");
    expect(container.textContent).not.toMatch(/\bms\b/);
  });

  it("shows Updating... while loading and Routing failed on error without cells, hiding both once loaded", () => {
    const { container, panel, state } = createPanel({
      engineSource: "wasm",
      loading: true,
      computeMs: 2.8,
      routingError: undefined,
      cells: [],
    });

    const statusRow = container.querySelector<HTMLElement>(".status-pills")!;
    const demoPill = container.querySelector<HTMLElement>(".pill--demo")!;
    const statusPill = container.querySelector<HTMLElement>(".pill--status")!;

    expect(statusRow.hidden).toBe(false);
    expect(demoPill.hidden).toBe(true);
    expect(statusPill.hidden).toBe(false);
    expect(statusPill.textContent).toBe("Updating...");
    expect(statusPill.classList.contains("pill--error")).toBe(false);

    // Error without cells surfaces Routing failed.
    panel.update(
      {
        ...state,
        engineSource: "wasm",
        loading: false,
        routingError: "Outside coverage",
        cells: [],
      },
      EMPTY_SUMMARY,
    );
    expect(statusRow.hidden).toBe(false);
    expect(demoPill.hidden).toBe(true);
    expect(statusPill.hidden).toBe(false);
    expect(statusPill.textContent).toBe("Routing failed");
    expect(statusPill.classList.contains("pill--error")).toBe(true);

    // Once loaded without errors, both status pills and wrapper hide completely.
    panel.update(
      {
        ...state,
        engineSource: "wasm",
        loading: false,
        routingError: undefined,
        computeMs: 3.4,
      },
      EMPTY_SUMMARY,
    );
    expect(statusRow.hidden).toBe(true);
    expect(demoPill.hidden).toBe(true);
    expect(statusPill.hidden).toBe(true);
    expect(statusPill.textContent).toBe("");
    expect(statusPill.classList.contains("pill--error")).toBe(false);
    expect(container.textContent).not.toMatch(/\bms\b/);
  });

  it("keeps status pills hidden when a routing error occurs with existing cells", () => {
    const { container, panel, state } = createPanel({
      engineSource: "wasm",
      loading: false,
      routingError: undefined,
      cells: [],
    });

    const statusRow = container.querySelector<HTMLElement>(".status-pills")!;
    const statusPill = container.querySelector<HTMLElement>(".pill--status")!;
    const errorEl = container.querySelector<HTMLElement>(".routing-error")!;

    panel.update(
      {
        ...state,
        engineSource: "wasm",
        loading: false,
        routingError: "Temporary recompute failure",
        cells: [
          {
            h3Index: "89194ad292fffff",
            scheduledMins: 24,
            p50Mins: 26,
            p90Mins: 32,
            satLateMins: 38,
            medianRentGbp: 2100,
            medianPriceKGbp: 550,
          },
        ],
      },
      EMPTY_SUMMARY,
    );

    expect(errorEl.hidden).toBe(false);
    expect(errorEl.textContent).toBe("Temporary recompute failure");
    expect(statusRow.hidden).toBe(true);
    expect(statusPill.hidden).toBe(true);
    expect(statusPill.classList.contains("pill--error")).toBe(false);
  });

  it("pins header actions to the right and hides hidden status pills in CSS", async () => {
    const stylesCss = await readStylesCss();
    const headerActionsBlock = stylesCss.match(
      /(?:^|\n)\.header-actions\s*\{([^}]*)\}/,
    );
    expect(headerActionsBlock).not.toBeNull();
    expect(headerActionsBlock?.[1]).toMatch(/\bmargin-left\s*:\s*auto\b/);

    for (const selector of [".status-pills[hidden]", ".pill[hidden]"]) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const block = stylesCss.match(
        new RegExp(`(?:^|\\n|,\\s*)${escaped}(?:\\s*,[^{}]*)?\\s*\\{([^}]*)\\}`),
      );
      expect(block?.[1]).toMatch(/\bdisplay\s*:\s*none\b/);
    }
  });

  it("tightens header meta row spacing and padding in a narrow-phone media query after the 768px block", async () => {
    const stylesCss = await readStylesCss();
    const mobileHeaderBtnIdx = stylesCss.indexOf(
      ".header-action-btn {\n    padding: 4px 9px;",
    );
    const narrowMediaMarker = "@media (max-width: 380px) {";
    const narrowStart = stylesCss.indexOf(narrowMediaMarker);
    expect(mobileHeaderBtnIdx).toBeGreaterThan(-1);
    expect(narrowStart).toBeGreaterThan(mobileHeaderBtnIdx);

    let depth = 1;
    let i = narrowStart + narrowMediaMarker.length;
    while (i < stylesCss.length && depth > 0) {
      if (stylesCss[i] === "{") depth += 1;
      else if (stylesCss[i] === "}") depth -= 1;
      i += 1;
    }
    const narrowBlock = stylesCss.slice(narrowStart, i);

    expect(narrowBlock).toMatch(
      /\.header-meta-row\s*\{[^}]*flex-wrap\s*:\s*nowrap[^}]*gap\s*:\s*6px 4px[^}]*min-height\s*:\s*20px/,
    );
    expect(narrowBlock).toMatch(
      /\.control-panel__subtitle\s*\{[^}]*white-space\s*:\s*nowrap[^}]*overflow\s*:\s*hidden[^}]*text-overflow\s*:\s*ellipsis/,
    );
    expect(narrowBlock).toMatch(
      /\.status-pills,\s*\.header-actions\s*\{[^}]*gap\s*:\s*4px/,
    );
    expect(narrowBlock).toMatch(/\.pill\s*\{[^}]*padding\s*:\s*2px 6px/);
    expect(narrowBlock).toMatch(
      /\.header-action-btn\s*\{[^}]*padding\s*:\s*4px 7px/,
    );
    expect(narrowBlock).toMatch(/\.reach-strip\s*\{[^}]*flex-wrap\s*:\s*wrap/);
  });

  it("renders a compact inline trip selector alongside the time picker with the Saturday trip always available", () => {
    const { container, handlers, panel, state } = createPanel();

    // Redundant horizon range slider is removed; 3 horizon pills remain.
    expect(container.querySelector(".range-input--horizon")).toBeNull();
    const pills = [
      ...container.querySelectorAll<HTMLButtonElement>(".horizon-pill"),
    ];
    expect(pills.map((pill) => pill.textContent)).toEqual([
      "Scheduled",
      "P50",
      "P90",
    ]);

    const tripSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Trip"]',
    )!;
    const timeSelect = container.querySelector<HTMLSelectElement>(
      "#commute-time-select",
    )!;
    expect(tripSelect).not.toBeNull();
    expect(tripSelect.parentElement).toBe(timeSelect.parentElement);
    expect(tripSelect.disabled).toBe(false);
    expect(tripSelect.value).toBe("morning");
    const options = () =>
      [...tripSelect.options].map((o) => [o.value, o.textContent]);
    const allTrips = [
      ["morning", "To work (arrive)"],
      ["evening", "Home (leave)"],
      ["sat_late", "Home late on Saturday"],
    ];
    expect(options()).toEqual(allTrips);
    expect(timeSelect.getAttribute("aria-label")).toBe("Arrive by");

    // Switching trip via compact select invokes onTripChange.
    tripSelect.value = "evening";
    tripSelect.dispatchEvent(new Event("change"));
    expect(handlers.onTripChange).toHaveBeenCalledWith("evening");

    panel.update({ ...state, trip: "evening" }, EMPTY_SUMMARY);
    expect(tripSelect.value).toBe("evening");
    expect(timeSelect.getAttribute("aria-label")).toBe("Leave at");

    // Choosing Saturday changes the mode, not the weekday trip.
    tripSelect.value = "sat_late";
    tripSelect.dispatchEvent(new Event("change"));
    expect(handlers.onModeChange).toHaveBeenCalledWith("sat_late");
    expect(handlers.onTripChange).toHaveBeenCalledTimes(1);

    panel.update(
      { ...state, mode: "sat_late", trip: "evening" },
      EMPTY_SUMMARY,
    );
    expect(tripSelect.disabled).toBe(false);
    expect(tripSelect.value).toBe("sat_late");
    expect(options()).toEqual(allTrips);
    expect(timeSelect.getAttribute("aria-label")).toBe("Leave at");
    expect(timeSelect.value).toBe("1410");
    expect(pills.map((pill) => pill.disabled)).toEqual([false, true, true]);
    expect(pills[0]!.classList.contains("is-active")).toBe(true);

    // Returning to P90 restores the previous trip selection and every button.
    panel.update({ ...state, mode: "p90", trip: "evening" }, EMPTY_SUMMARY);
    expect(tripSelect.value).toBe("evening");
    expect(options()).toEqual(allTrips);
    expect(pills.map((pill) => pill.disabled)).toEqual([false, false, false]);
    expect(pills[2]!.classList.contains("is-active")).toBe(true);
  });

  it("shows compact Include buses toggle only when hasBuses is true, shows loading hint, and enables Reset when unchecked", () => {
    const { container, handlers, panel, state } = createPanel();
    const busRow = container.querySelector<HTMLLabelElement>(".bus-toggle")!;
    const busInput =
      container.querySelector<HTMLInputElement>(".bus-toggle__input")!;
    const busHint =
      container.querySelector<HTMLSpanElement>(".bus-toggle__hint")!;
    const resetBtn = container.querySelector<HTMLButtonElement>(
      ".header-action-btn--reset",
    )!;

    // Hidden by default when hasBuses is false (demo / rail-only snapshot).
    expect(busRow.hidden).toBe(true);
    expect(resetBtn.disabled).toBe(true);
    expect(hasNonDefaultState({ ...state, hasBuses: false, includeBuses: false })).toBe(
      false,
    );

    // Visible with subtle Loading... hint while buses load in the background.
    panel.update(
      { ...state, hasBuses: true, busesLoading: true, busesReady: false, includeBuses: true },
      EMPTY_SUMMARY,
    );
    expect(busRow.hidden).toBe(false);
    expect(busInput.checked).toBe(true);
    expect(busHint.hidden).toBe(false);
    expect(busHint.textContent).toContain("Loading...");
    expect(resetBtn.disabled).toBe(true);

    // Hint hides once buses finish loading.
    panel.update(
      { ...state, hasBuses: true, busesLoading: false, busesReady: true, includeBuses: true },
      EMPTY_SUMMARY,
    );
    expect(busRow.hidden).toBe(false);
    expect(busHint.hidden).toBe(true);

    // Unchecking invokes handler and enables Reset when state updates.
    busInput.checked = false;
    busInput.dispatchEvent(new Event("change"));
    expect(handlers.onToggleIncludeBuses).toHaveBeenCalledWith(false);

    const busesOffState: AppState = {
      ...state,
      hasBuses: true,
      busesLoading: false,
      busesReady: true,
      includeBuses: false,
    };
    expect(hasNonDefaultState(busesOffState)).toBe(true);
    panel.update(busesOffState, EMPTY_SUMMARY);
    expect(busInput.checked).toBe(false);
    expect(resetBtn.disabled).toBe(false);
  });

  it("renders 4-way Colour by toggle (Commute | Rent | Crime | Fragility), Crime legend, and disables Crime when hasCrime is false", async () => {
    const { container, handlers, panel, state } = createPanel();
    const buttons = [
      ...container.querySelectorAll<HTMLButtonElement>(
        ".segmented-control--overlay button",
      ),
    ];
    expect(buttons.map((b) => b.textContent)).toEqual([
      "Commute",
      "Rent",
      "Crime",
      "Fragility",
    ]);

    const commuteBtn = buttons[0]!;
    const rentBtn = buttons[1]!;
    const crimeBtn = buttons[2]!;
    expect(commuteBtn.getAttribute("aria-pressed")).toBe("true");
    expect(crimeBtn.disabled).toBe(false);
    expect(crimeBtn.title).toBe("");

    crimeBtn.click();
    expect(handlers.onOverlayModeChange).toHaveBeenCalledWith("crime");

    panel.update({ ...state, overlayMode: "crime" }, EMPTY_SUMMARY);
    expect(crimeBtn.classList.contains("is-active")).toBe(true);
    expect(crimeBtn.getAttribute("aria-pressed")).toBe("true");
    expect(commuteBtn.getAttribute("aria-pressed")).toBe("false");
    expect(rentBtn.getAttribute("aria-pressed")).toBe("false");

    const legendTitle = container.querySelector<HTMLElement>(
      ".panel-section--legend .panel-section__title",
    )!;
    const legendLabels = [
      ...container.querySelectorAll<HTMLElement>(".legend-labels span"),
    ].map((el) => el.textContent);
    const legendKeys = container.querySelector<HTMLElement>(".legend-keys")!;
    expect(legendTitle.textContent).toBe("Crimes a Year per 1,000 Residents");
    expect(legendLabels).toEqual(["25", "50", "80", "115", "160+"]);
    expect(legendKeys.textContent).toBe("UnreachableNo Crime Data");

    // Rent filter adds Excluded by Rent Filter key alongside No Crime Data.
    panel.update(
      { ...state, overlayMode: "crime", maxRentGbp: 2000 },
      EMPTY_SUMMARY,
    );
    expect(legendKeys.textContent).toBe(
      "UnreachableNo Crime DataExcluded by Rent Filter",
    );

    // Crime cap hides No Crime Data because missing-crime cells are muted as excluded.
    panel.update(
      { ...state, overlayMode: "crime", maxCrimePer1k: 80 },
      EMPTY_SUMMARY,
    );
    expect(legendKeys.textContent).toBe("UnreachableExcluded by Crime Filter");

    panel.update(
      { ...state, overlayMode: "crime", maxRentGbp: 2000, maxCrimePer1k: 80 },
      EMPTY_SUMMARY,
    );
    expect(legendKeys.textContent).toBe("UnreachableExcluded by Filters");

    // When hasCrime is false, Crime button is disabled with clear tooltip.
    panel.update(
      { ...state, hasCrime: false, overlayMode: "commute" },
      EMPTY_SUMMARY,
    );
    expect(crimeBtn.disabled).toBe(true);
    expect(crimeBtn.title).toBe("Crime data unavailable in this snapshot");
    expect(commuteBtn.disabled).toBe(false);
    expect(rentBtn.disabled).toBe(false);

    // Overlay segmented control stays single-row (4 columns) in CSS.
    const stylesCss = await readStylesCss();
    const overlayBlock = stylesCss.match(
      /(?:^|\n)\.segmented-control--overlay\s*\{([^}]*)\}/,
    );
    expect(overlayBlock?.[1]).toMatch(
      /\bgrid-template-columns\s*:\s*(?:repeat\(\s*4\s*,|(?:minmax\([^)]+\)\s*){4})/,
    );
  });

  it("enables Reset when comparedHexIds is the only non-default state", () => {
    const { container, panel, state } = createPanel();
    const resetBtn = container.querySelector<HTMLButtonElement>(
      ".header-action-btn--reset",
    )!;
    expect(hasNonDefaultState(state)).toBe(false);
    expect(resetBtn.disabled).toBe(true);

    const comparedOnlyState: AppState = {
      ...state,
      comparedHexIds: ["89194ad1683ffff"],
    };
    expect(hasNonDefaultState(comparedOnlyState)).toBe(true);
    expect(hasNonDefaultFilters(comparedOnlyState)).toBe(false);
    expect(
      hasNonDefaultFilters({ ...state, selectedHexId: "89194ad1683ffff" }),
    ).toBe(false);
    expect(hasNonDefaultFilters({ ...state, maxCutoffMins: 45 })).toBe(true);
    panel.update(comparedOnlyState, EMPTY_SUMMARY);
    expect(resetBtn.disabled).toBe(false);
  });

  it("collapses an expanded mobile Filters sheet by dragging .control-panel__header while ignoring header buttons", () => {
    const { container, handlers, bodyEl } = createPanel({
      mobileSheetExpanded: true,
    });
    const headerEl = container.querySelector<HTMLElement>(
      ".control-panel__header",
    )!;
    const mobileTitle = container.querySelector<HTMLElement>(
      ".control-panel__mobile-title",
    )!;
    const shareBtn = container.querySelector<HTMLButtonElement>(
      ".header-action-btn--share",
    )!;

    // Interactive header buttons do not initiate drag.
    shareBtn.dispatchEvent(pointerEvent("pointerdown", { clientY: 160 }));
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 240 }));
    expect(container.classList.contains("is-dragging")).toBe(false);
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 240 }));
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();

    // Dragging the expanded header collapses even when the sheet body is scrolled.
    bodyEl.scrollTop = 48;
    mobileTitle.dispatchEvent(pointerEvent("pointerdown", { clientY: 160 }));
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 220 }));
    expect(container.classList.contains("is-dragging")).toBe(true);
    expect(container.style.transform).toBe("translateY(60px)");
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 220 }));
    expect(container.classList.contains("is-dragging")).toBe(false);
    expect(container.style.transform).toBe("");
    expect(handlers.onToggleMobileSheet).toHaveBeenCalledTimes(1);

    // Header drag does nothing when collapsed.
    const collapsed = createPanel({ mobileSheetExpanded: false });
    const collapsedHeader = collapsed.container.querySelector<HTMLElement>(
      ".control-panel__header",
    )!;
    collapsedHeader.dispatchEvent(
      pointerEvent("pointerdown", { clientY: 700 }),
    );
    window.dispatchEvent(pointerEvent("pointermove", { clientY: 620 }));
    expect(collapsed.container.classList.contains("is-dragging")).toBe(false);
    window.dispatchEvent(pointerEvent("pointerup", { clientY: 620 }));
    expect(collapsed.handlers.onToggleMobileSheet).not.toHaveBeenCalled();

    expect(headerEl).not.toBeNull();
  });

  it("renders Fragility legend and compact Transport lines toggle alongside Include buses", async () => {
    const { container, handlers, panel, state } = createPanel();

    const fragilityBtn = container.querySelector<HTMLButtonElement>(
      '.segmented-control--overlay button[data-overlay-mode="fragility"]',
    )!;
    expect(fragilityBtn).not.toBeNull();
    expect(fragilityBtn.textContent).toBe("Fragility");
    fragilityBtn.click();
    expect(handlers.onOverlayModeChange).toHaveBeenCalledWith("fragility");

    panel.update({ ...state, overlayMode: "fragility" }, EMPTY_SUMMARY);
    expect(fragilityBtn.classList.contains("is-active")).toBe(true);
    expect(fragilityBtn.getAttribute("aria-pressed")).toBe("true");
    const legendTitle = container.querySelector<HTMLElement>(
      ".panel-section--legend .panel-section__title",
    )!;
    const legendLabels = [
      ...container.querySelectorAll<HTMLElement>(".legend-labels span"),
    ].map((el) => el.textContent);
    const legendKeys = container.querySelector<HTMLElement>(".legend-keys")!;
    expect(legendTitle.textContent).toBe(
      "Fragility: Minutes Added on a Bad Day (P90)",
    );
    expect(legendLabels).toEqual(["0m", "+5m", "+10m", "+15m", "+25m+"]);
    expect(legendKeys.textContent).toBe("UnreachableNo Fragility Data");

    panel.update(
      { ...state, overlayMode: "fragility", maxRentGbp: 2000 },
      EMPTY_SUMMARY,
    );
    expect(legendKeys.textContent).toBe(
      "UnreachableNo Fragility DataExcluded by Rent Filter",
    );

    // Transport lines checkbox sits alongside Include buses inside one flex row.
    const togglesRow =
      container.querySelector<HTMLDivElement>(".panel-toggles-row")!;
    const busToggle = container.querySelector<HTMLLabelElement>(".bus-toggle")!;
    const linesToggle = container.querySelector<HTMLLabelElement>(
      ".transit-lines-toggle",
    )!;
    const linesInput = container.querySelector<HTMLInputElement>(
      ".transit-lines-toggle__input",
    )!;
    expect(busToggle.parentElement).toBe(togglesRow);
    expect(linesToggle.parentElement).toBe(togglesRow);
    expect(linesToggle.textContent).toContain("Transport lines");
    expect(linesToggle.title).toBe(
      "Overlay TfL and National Rail lines and stations",
    );
    expect(linesInput.checked).toBe(false);

    linesInput.checked = true;
    linesInput.dispatchEvent(new Event("change"));
    expect(handlers.onToggleTransitLines).toHaveBeenCalledWith(true);

    const linesOnState: AppState = { ...state, showTransitLines: true };
    expect(hasNonDefaultFilters(linesOnState)).toBe(true);
    expect(hasNonDefaultState(linesOnState)).toBe(true);
    panel.update(linesOnState, EMPTY_SUMMARY);
    expect(linesInput.checked).toBe(true);
    const resetBtn = container.querySelector<HTMLButtonElement>(
      ".header-action-btn--reset",
    )!;
    expect(resetBtn.disabled).toBe(false);

    const stylesCss = await readStylesCss();
    const togglesRowBlock = stylesCss.match(
      /(?:^|\n)\.panel-toggles-row\s*\{([^}]*)\}/,
    );
    expect(togglesRowBlock?.[1]).toMatch(/\bdisplay\s*:\s*flex\b/);
    expect(togglesRowBlock?.[1]).toMatch(/\bflex-wrap\s*:\s*wrap\b/);
  });

  it("tracks maxCrimePer1k and shortlistSort in filter/reset helpers and updates legend exclusion key", () => {
    const { container, panel, state } = createPanel();
    const resetBtn = container.querySelector<HTMLButtonElement>(
      ".header-action-btn--reset",
    )!;
    const legendKeys = container.querySelector<HTMLElement>(".legend-keys")!;

    // maxCrimePer1k counts as a non-default filter only when hasCrime is true.
    expect(
      hasNonDefaultFilters({ ...state, hasCrime: true, maxCrimePer1k: 80 }),
    ).toBe(true);
    expect(
      hasNonDefaultState({ ...state, hasCrime: true, maxCrimePer1k: 80 }),
    ).toBe(true);
    expect(
      hasNonDefaultFilters({ ...state, hasCrime: false, maxCrimePer1k: 80 }),
    ).toBe(false);
    expect(
      hasNonDefaultState({ ...state, hasCrime: false, maxCrimePer1k: 80 }),
    ).toBe(false);

    // shortlistSort enables Reset without lighting up the Filters badge.
    expect(
      hasNonDefaultFilters({ ...state, shortlistSort: "best" }),
    ).toBe(false);
    expect(hasNonDefaultState({ ...state, shortlistSort: "best" })).toBe(true);

    // School options relabel figures without filtering the map.
    expect(
      hasNonDefaultFilters({ ...state, schoolKey: "outstanding_any" }),
    ).toBe(false);
    expect(hasNonDefaultState({ ...state, schoolKey: "outstanding_any" })).toBe(
      true,
    );

    // Office days change the travel cost without filtering the map.
    expect(hasNonDefaultFilters({ ...state, officeDays: 3 })).toBe(false);
    expect(hasNonDefaultState({ ...state, officeDays: 3 })).toBe(true);
    expect(hasNonDefaultFilters({ ...state, railcard: "disabled" })).toBe(false);
    expect(hasNonDefaultState({ ...state, railcard: "disabled" })).toBe(true);

    // Custom shortlistWeights enables Reset without lighting up the Filters badge.
    expect(
      hasNonDefaultFilters({
        ...state,
        shortlistWeights: { commute: 60, rent: 30, crime: 10 },
      }),
    ).toBe(false);
    expect(
      hasNonDefaultState({
        ...state,
        shortlistWeights: { commute: 60, rent: 30, crime: 10 },
      }),
    ).toBe(true);

    panel.update({ ...state, maxCrimePer1k: 80 }, EMPTY_SUMMARY);
    expect(resetBtn.disabled).toBe(false);
    expect(legendKeys.textContent).toBe("UnreachableExcluded by Crime Filter");

    panel.update(
      { ...state, maxRentGbp: 2000, maxCrimePer1k: 80 },
      EMPTY_SUMMARY,
    );
    expect(legendKeys.textContent).toBe("UnreachableExcluded by Filters");

    // No-crime snapshot suppresses the crime exclusion legend key.
    panel.update(
      { ...state, hasCrime: false, maxCrimePer1k: 80 },
      EMPTY_SUMMARY,
    );
    expect(legendKeys.textContent).toBe("Unreachable");
  });

  it("renders Saved header button and accessible popover with Save, Apply, Delete, Escape focus restoration, and outside-click close", () => {
    const onSaveSearch = vi.fn(() => true);
    const onApplySavedSearch = vi.fn();
    const onDeleteSavedSearch = vi.fn();
    const onSavedPopoverOpenChange = vi.fn();

    const container = document.createElement("aside");
    document.body.appendChild(container);
    const panel = new ControlPanel(container, {
      ...makeHandlers(),
      onSaveSearch,
      onApplySavedSearch,
      onDeleteSavedSearch,
      onSavedPopoverOpenChange,
    });
    mounted.push(panel);

    const state = createInitialAppState();
    panel.update(state, EMPTY_SUMMARY);

    const savedBtn = container.querySelector<HTMLButtonElement>(
      ".header-action-btn--saved",
    )!;
    const popover = container.querySelector<HTMLDivElement>(
      "#saved-searches-popover",
    )!;
    const input = container.querySelector<HTMLInputElement>(
      ".saved-searches-form__input",
    )!;
    const form = container.querySelector<HTMLFormElement>(
      ".saved-searches-form",
    )!;

    expect(savedBtn.textContent).toBe("Saved");
    expect(savedBtn.getAttribute("aria-expanded")).toBe("false");
    expect(popover.hidden).toBe(true);
    expect(input.placeholder).toBe("King's Cross \u00b7 \u226460m \u00b7 1-bed");

    // Clicking Saved opens the popover, sets aria-expanded, and focuses the input.
    savedBtn.click();
    expect(savedBtn.getAttribute("aria-expanded")).toBe("true");
    expect(popover.hidden).toBe(false);
    expect(onSavedPopoverOpenChange).toHaveBeenCalledWith(true);
    expect(document.activeElement).toBe(input);

    // Submitting the form invokes onSaveSearch and clears the input.
    input.value = "City Budget";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(onSaveSearch).toHaveBeenCalledWith("City Budget");
    expect(input.value).toBe("");

    // Updating saved searches renders apply + delete buttons.
    const sampleSaved = [
      {
        id: "s1",
        name: "City Budget",
        query: "?a=bank_monument&cutoff=45&w=budget",
        savedAt: 100,
      },
      {
        id: "s2",
        name: "Canary Commute",
        query: "?a=canary_wharf&w=commute",
        savedAt: 200,
      },
    ];
    panel.setSavedSearches(sampleSaved);
    expect(savedBtn.classList.contains("has-saved")).toBe(true);
    expect(
      container.querySelector(".saved-searches-popover__count")!.textContent,
    ).toBe("2/10");

    // Clicking delete invokes onDeleteSavedSearch and keeps popover open.
    const deleteBtns = [
      ...container.querySelectorAll<HTMLButtonElement>(
        ".saved-searches-item__delete",
      ),
    ];
    deleteBtns[0]!.focus();
    deleteBtns[0]!.click();
    expect(onDeleteSavedSearch).toHaveBeenCalledWith("s1");
    expect(popover.hidden).toBe(false);

    // Pressing Escape closes the popover and restores focus to Saved button.
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
    );
    expect(popover.hidden).toBe(true);
    expect(savedBtn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(savedBtn);

    // Outside click closes an open popover without stealing focus.
    savedBtn.click();
    expect(popover.hidden).toBe(false);
    document.body.click();
    expect(popover.hidden).toBe(true);
    expect(savedBtn.getAttribute("aria-expanded")).toBe("false");

    // Clicking a saved search applies it and closes the popover.
    savedBtn.click();
    const applyBtns = [
      ...container.querySelectorAll<HTMLButtonElement>(
        ".saved-searches-item__apply",
      ),
    ];
    applyBtns[1]!.focus();
    applyBtns[1]!.click();
    expect(onApplySavedSearch).toHaveBeenCalledWith(sampleSaved[1]);
    expect(popover.hidden).toBe(true);
    expect(document.activeElement).toBe(savedBtn);
  });
});

describe("ControlPanel explanations", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  const noteFor = (container: HTMLElement, label: string) =>
    [...container.querySelectorAll(".figure-info")]
      .find((button) => button.getAttribute("aria-label") === `Explain ${label}`)
      ?.getAttribute("aria-description");

  it.each([
    ["Time and Reliability", "commute", notes.times],
    ["areas", "commute", notes.reach],
    ["Air quality (NO\u2082)", "commute", notes.no2],
    ["Colour by", "commute", notes.fragility],
    ["Door-to-Door Commute Scale", "commute", notes.commute],
    ["Crimes a Year per 1,000 Residents", "crime", notes.crime],
    ["Fragility: Minutes Added on a Bad Day (P90)", "fragility", notes.fragility],
    ["1-Bed Monthly Rent Band (GBP/mo)", "rent", notes.rent],
  ] as const)("explains %s", (label, overlayMode, note) => {
    const { container, panel } = mountPanel({ overlayMode, rentBedrooms: "1bed" });
    expect(noteFor(container, label)).toBe(note);
    expect(container.querySelectorAll(".figure-info")).toHaveLength(5);
    panel.dispose();
  });

  it.each([
    ["while loading", { loading: true }],
    ["after routing fails", { loading: false, routingError: "Failed", cells: [] }],
  ])("hides the reach explanation %s", (_, change) => {
    const { container, panel, state } = mountPanel({ loading: false });
    const reach = [...container.querySelectorAll<HTMLElement>(".figure-info")]
      .find((button) => button.getAttribute("aria-label") === "Explain areas")!;
    expect(reach.closest("[hidden]")).toBeNull();
    panel.update({ ...state, ...change }, EMPTY_SUMMARY);
    expect(reach.closest("[hidden]")).not.toBeNull();
    panel.dispose();
  });

  it("keeps the legend explanation open and focused through a refresh", async () => {
    const { container, panel, state } = mountPanel({ overlayMode: "commute" });
    const button = container.querySelector<HTMLButtonElement>(".panel-section--legend .figure-info")!;
    button.click();
    panel.update({ ...state }, EMPTY_SUMMARY);
    await new Promise((resolve) => setTimeout(resolve));
    expect(document.activeElement).toBe(button);
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(notes.commute);
    panel.update({ ...state, overlayMode: "crime" }, EMPTY_SUMMARY);
    expect(noteFor(container, "Crimes a Year per 1,000 Residents")).toBe(notes.crime);
    expect(container.querySelector(".panel-section--legend h2")?.getAttribute("aria-label")).toBe(
      "Crimes a Year per 1,000 Residents",
    );
    panel.dispose();
  });
});
