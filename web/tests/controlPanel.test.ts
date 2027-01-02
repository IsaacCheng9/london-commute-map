// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_TOTALS_TITLE } from "../src/map/areaLimits";
import type { ReachabilitySummary } from "../src/map/hexLayer";
import { createInitialAppState, type AppState } from "../src/state/appState";
import { createControlPanel, type ControlPanel } from "../src/ui/controlPanel";
import {
  hasNonDefaultFilters,
  hasNonDefaultState,
} from "../src/ui/filters/changed";
import type { ControlPanelHandlers } from "../src/ui/filters/view";
import { notes } from "../src/ui/figureInfo";
import { createLocationSearch } from "../src/ui/search/locationSearch";
import { readStylesCss } from "./readStylesCss";
import { matchWidth } from "./setup";
import { getOfficeHub, hubToPinInput } from "../src/worker/types";
import { moveSlider } from "./moveSlider";

const EMPTY_SUMMARY: ReachabilitySummary = {
  totalHexes: 1000,
  reachableHexes: 420,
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
    onCutoffChange: vi.fn(),
    onAccessModeChange: vi.fn(),
    onMaxAccessMinsChange: vi.fn(),
    onMaxChangesChange: vi.fn(),
    onToggleIncludeBuses: vi.fn(),
    onToggleIncludeHighSpeed: vi.fn(),
    onToggleTransitLines: vi.fn(),
    onMaxRentChange: vi.fn(),
    onRentBedroomsChange: vi.fn(),
    onChooseWorkplace: vi.fn(),
    onRemoveWorkplace: vi.fn(),
    onToggleDropPin: vi.fn(),
    onToggleMobileSheet: vi.fn(),
    onShare: vi.fn(async () => "copied" as const),
    onReset: vi.fn(),
    onResetFilters: vi.fn(),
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

function mountPanel(overrides: Partial<AppState> = {}) {
  const container = document.createElement("aside");
  document.body.appendChild(container);
  const handlers = makeHandlers();
  const panel = createControlPanel(container, handlers);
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
    // Let the settings alone decide whether there is anything to reset.
    window.localStorage.clear();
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
      ".fold--group",
    )!;
    const count = more.querySelector(".fold__value")!;
    expect(more.open).toBe(false);
    expect(more.querySelector("h2")!.textContent).toBe("More options");
    expect(count.textContent).toBe("");
    for (const selector of [
      ".quick-trips",
      ".access-ways",
      "#max-access-slider",
      ".bus-toggle",
      ".transit-lines-toggle",
      "#area-limit-maxPark",
    ]) {
      expect(more.querySelector(selector), selector).not.toBeNull();
    }
    for (const selector of [
      ".horizon-pills",
      "#trip-select",
      ".work-field",
      ".work-add",
      ".reach-stat",
      "#cutoff-slider",
      ".segmented-control--bedrooms",
      "#rent-slider",
    ]) {
      const control = container.querySelector(selector)!;
      expect(more.contains(control), selector).toBe(false);
    }

    const changes: readonly Partial<AppState>[] = [
      { accessMode: "cycle" },
      { maxAccessMins: 15 },
      { maxChanges: 0 },
      { hasBuses: true, includeBuses: false },
      { hasHighSpeed: true, includeHighSpeed: false },
      { showTransitLines: true },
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
    // A second workplace is in view outside the section, but still a change.
    const couple = { ...state, coupleMode: true };
    panel.update(couple, EMPTY_SUMMARY);
    expect(count.textContent).toBe("");
    expect(hasNonDefaultFilters(couple)).toBe(true);
    // The map key shows the colours, but Reset still has to change them back.
    const recoloured: AppState = { ...state, overlayMode: "rent" };
    panel.update(recoloured, EMPTY_SUMMARY);
    expect(count.textContent).toBe("");
    expect(hasNonDefaultFilters(recoloured)).toBe(false);
    expect(
      container.querySelector<HTMLButtonElement>(".header-action-btn--reset")!
        .disabled,
    ).toBe(false);
    // Count each limit, as they are separate choices.
    panel.update({ ...state, areaLimits: { maxPark: 10, maxNo2: 18 } }, EMPTY_SUMMARY);
    expect(count.textContent).toBe("2 changed");
    // The budget is in view outside the section, whatever it covers.
    const total = { ...state, isTotalBudget: true, areaLimits: { maxTotal: 1750 } };
    panel.update(total, EMPTY_SUMMARY);
    expect(count.textContent).toBe("");
    expect(hasNonDefaultFilters(total)).toBe(true);
    expect(hasNonDefaultFilters({ ...state, isTotalBudget: true })).toBe(true);
    // Count only settings inside the section that the data can answer.
    panel.update(
      {
        ...state,
        maxCutoffMins: 30,
        includeBuses: false,
        includeHighSpeed: false,
        parkingGbp: 5,
      },
      EMPTY_SUMMARY,
    );
    expect(count.textContent).toBe("");
    const drive = { accessMode: "walk,drive" } as const;
    panel.update({ ...state, ...drive, parkingGbp: 5 }, EMPTY_SUMMARY);
    expect(count.textContent).toBe("2 changed");
    // Another setting that changes must not replace a half-typed price.
    const box = [...container.querySelectorAll(".current-home__row")]
      .find((row) => row.textContent.startsWith("Station parking"))!
      .querySelector("input")!;
    box.value = "7.";
    panel.update({ ...state, ...drive, parkingGbp: 5, maxChanges: 1 }, EMPTY_SUMMARY);
    expect(box.value).toBe("7.");
  });

  it("opens the section to name a quick trip place that was just added", () => {
    const { panel, container } = createPanel({
      quickTripPlaces: [{ lat: 51.5, lng: -0.1, label: "Gym" }],
    });
    panel.focusLastTrip();
    expect(container.querySelector<HTMLDetailsElement>(".fold--group")!.open).toBe(true);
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

    expect(summaryEl.textContent).toBe("King's Cross \u00b7 Bad day \u00b7 60m");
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
    expect(summaryEl.textContent).toBe("King's Cross \u00b7 Typical day \u00b7 35m");

    panel.update(
      { ...state, coupleMode: true, mode: "p90", maxCutoffMins: 45 },
      EMPTY_SUMMARY,
    );
    expect(summaryEl.textContent).toBe("2 workplaces \u00b7 Bad day \u00b7 45m");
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
    const addButton = container.querySelector<HTMLButtonElement>(".work-add")!;
    const workplace = container.querySelector<HTMLElement>(".work-field input")!;

    for (const target of [cutoffSlider, timeSelect, addButton, workplace]) {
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
    for (const part of [toggleBtn, bodyEl]) {
      part.dispatchEvent(pointerEvent("pointerdown", { clientY: 780 }));
      window.dispatchEvent(pointerEvent("pointermove", { clientY: 740 }));
      window.dispatchEvent(pointerEvent("pointerup", { clientY: 700 }));
    }
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();
  });

  it("guards body touchmove against native overscroll only for downward drags at scrollTop 0", () => {
    const { bodyEl } = createPanel({ mobileSheetExpanded: true });
    const heading = bodyEl.querySelector<HTMLElement>(".panel-section__title")!;

    bodyEl.scrollTop = 0;
    heading.dispatchEvent(pointerEvent("pointerdown", { clientY: 300 }));

    const downwardAtTop = dispatchTouch(bodyEl, "touchmove", { clientY: 303 });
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
      ".app-shell--mobile-sheet-active .control-panel:not(.control-panel--expanded),",
    );

    const { container, handlers, panel, state } = createPanel({
      mobileSheetExpanded: true,
    });
    const search = createLocationSearch(panel.searchContainer, {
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
        /\.map-canvas\s+\.maplibregl-ctrl-bottom-right\s*\{[^}]*env\(safe-area-inset-right,\s*0px\)[^}]*calc\(66px\s*\+\s*var\(--map-key,\s*0px\)\s*\+\s*env\(safe-area-inset-bottom,\s*0px\)\)/,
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

  it("ticks any mix of ways to the station, and says how they combine", () => {
    const { container, handlers, panel, state, summaryEl } = createPanel();
    const boxes = [...container.querySelectorAll<HTMLInputElement>(".access-ways input")];
    const [walk, cycle, drive] = boxes as [HTMLInputElement, HTMLInputElement, HTMLInputElement];
    const note = () => container.querySelector(".access-ways p")!.textContent;
    const ticked = () => boxes.map((box) => box.checked);
    expect(boxes.map((box) => box.labels![0]!.textContent)).toEqual([
      "Walk",
      "Cycle",
      "Drive",
    ]);
    expect(ticked()).toEqual([true, false, false]);
    expect(boxes.some((box) => box.disabled)).toBe(false);
    expect(note()).toBe("The map uses the quickest way you tick.");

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
    expect([slider.min, slider.max, slider.step, slider.value]).toEqual([
      "5",
      "45",
      "5",
      "30",
    ]);
    expect(sliderLabel.textContent).toBe("Max Time to Station");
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

    // Keep the last one ticked, and tell screen readers why.
    walk.click();
    expect(handlers.onAccessModeChange).not.toHaveBeenCalled();
    expect(walk.checked).toBe(true);
    expect(note()).toBe("Keep at least one way ticked.");
    expect(container.querySelector(".access-ways p")!.getAttribute("role")).toBe("status");
    drive.click();
    expect(handlers.onAccessModeChange).toHaveBeenLastCalledWith("walk,drive");
    panel.update({ ...state, accessMode: "walk,drive" }, EMPTY_SUMMARY);
    cycle.click();
    expect(handlers.onAccessModeChange).toHaveBeenLastCalledWith("walk,cycle,drive");

    moveSlider(slider, 15);
    expect(handlers.onMaxAccessMinsChange).toHaveBeenCalledWith(15);

    const show = (more: Partial<AppState>) => {
      panel.update({ ...state, drivesReady: true, ...more }, EMPTY_SUMMARY);
      return summaryEl.textContent.replace("King's Cross \u00b7 Bad day \u00b7 60m", "");
    };
    expect(show({ accessMode: "cycle" })).toBe(" \u00b7 Cycle");
    expect(ticked()).toEqual([false, true, false]);
    expect(slider.max).toBe("30");
    expect(resetBtn.disabled).toBe(false);
    expect(show({ accessMode: "walk", maxAccessMins: 15 })).toBe(" \u00b7 \u226415m walk");
    expect(show({ accessMode: "walk,cycle", maxAccessMins: 10 })).toBe(
      " \u00b7 \u226410m walk or cycle",
    );
    expect(show({ accessMode: "walk,cycle", maxAccessMins: 45 })).toContain("45m");
    expect(note()).toBe(
      "The map uses the quickest way you tick. Cycle rides take up to 30 min.",
    );

    expect(show({ accessMode: "walk,cycle,drive" })).toBe(" \u00b7 Walk, cycle or drive");
    expect(ticked()).toEqual([true, true, true]);
    expect(slider.max).toBe("45");
    expect(note()).toBe(
      "The map uses the quickest way you tick, but drives only if that saves at least 10 min. Only stations outside London have driving times. Drives take up to 20 min, including 5 min to park and walk in. Parking is often about \u00a38 a day.",
    );
    show({ accessMode: "drive", maxAccessMins: 15 });
    expect(slider.max).toBe("20");
    expect(note()).toMatch(/leaves out most of London. To see it, tick Walk or Cycle too. Drives take up to 15 min/);

    // Leave the boxes in place without the data, and say why they are off.
    show({ hasCycles: false, hasDrives: false });
    expect(boxes.map((box) => box.disabled)).toEqual([false, true, true]);
    expect(note()).toContain("This map has no cycling or driving times.");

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
      changes.dispatchEvent(new Event("change", { bubbles: true }));
      expect(handlers.onMaxChangesChange).toHaveBeenLastCalledWith(expected);
    }
    panel.update({ ...state, maxChanges: 1 }, EMPTY_SUMMARY);
    expect(changes.value).toBe("1");
    expect(summaryEl.textContent).toBe(
      "King's Cross \u00b7 \u22641 change \u00b7 Bad day \u00b7 60m",
    );
    panel.update({ ...state, maxChanges: 0 }, EMPTY_SUMMARY);
    expect(Array.from(summaryEl.children, (part) => part.textContent)).toEqual([
      "King's Cross \u00b7",
      " Direct \u00b7 Bad day \u00b7 60m",
    ]);
    panel.update(state, EMPTY_SUMMARY);
    expect(changes.selectedOptions[0]!.text).toBe("Any");
  });

  it("hides header status pills in live loaded state and removes WASM and ms badges", () => {
    const { container } = createPanel({
      engineSource: "wasm",
      loading: false,
      computeMs: 3.1,
      routingError: undefined,
    });

    const statusRow = container.querySelector<HTMLElement>(".status-pills")!;
    const statusPill = container.querySelector<HTMLElement>(".pill--status")!;

    expect(statusRow.hidden).toBe(true);
    expect(statusPill.hidden).toBe(true);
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
    const statusPill = container.querySelector<HTMLElement>(".pill--status")!;

    expect(statusRow.hidden).toBe(false);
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
  });

  it("asks where, when and which limits first, and counts the areas beside them", () => {
    const { container, panel, state } = mountPanel({ loading: false });
    const headings = [...container.querySelectorAll(".control-panel__body :is(h2, h3)")].map(
      (heading) => heading.firstChild!.textContent,
    );
    expect(headings).toEqual([
      "Where you work",
      "When you travel",
      "Your limits",
      "What matters to you?",
      "More options",
      "Getting to the station",
      "Trains and buses",
      "Schools, parks and air",
      "Home, flats and quick trips",
    ]);
    const fit = container.querySelector(".reach-stat")!;
    expect(fit.parentElement!.querySelector("h2")!.textContent).toBe(
      "Your limits",
    );
    const text = () =>
      [...fit.children].slice(0, 2).map((part) => part.textContent).join(" ");
    expect(text()).toBe("420 areas fit");
    panel.update(state, { ...EMPTY_SUMMARY, reachableHexes: 1 });
    expect(text()).toBe("1 area fits");
    expect(container.textContent).not.toMatch(/km\u00b2|vs Scheduled/);
    panel.dispose();
  });

  it("says what each closed group under More options is set to", () => {
    const { container, panel, state } = mountPanel({ loading: false });
    const place = { lat: 51.5, lng: -0.1, label: "Gym" };
    const groups = [
      ...container.querySelectorAll<HTMLDetailsElement>(".fold .fold"),
    ];
    const lines = (change: Partial<AppState> = {}) => {
      panel.update({ ...state, ...change }, EMPTY_SUMMARY);
      return groups.map((fold) => fold.querySelector(".fold__line")!.textContent);
    };
    expect(groups.map((fold) => fold.open)).toEqual([false, false, false, false]);
    expect(lines({ hasBuses: true, busesReady: true })).toEqual([
      "Walk, up to 30 min",
      "Any number of changes, with buses",
      "No limits",
      "No home set",
    ]);
    expect(
      lines({
        accessMode: "walk,cycle",
        maxAccessMins: 20,
        walkSpeed: "slower",
        maxChanges: 1,
        hasBuses: true,
        includeBuses: false,
        hasHighSpeed: true,
        includeHighSpeed: false,
        showTransitLines: true,
        areaLimits: { maxPark: 10 },
        home: { ...place, housingGbp: null },
        quickTripPlaces: [place, place],
      }),
    ).toEqual([
      "Walk or cycle, up to 20 min, slower walking",
      "Up to 1 change, no buses, no high-speed trains, lines on the map",
      expect.stringMatching(/within 10 min$/),
      "Home set, 2 quick trips",
    ]);
    const drive = { accessMode: "walk,drive", maxAccessMins: 20 } as const;
    expect(lines({ parkingGbp: 12 })[0]).toBe("Walk, up to 30 min");
    expect(lines(drive)[0]).toBe("Walk or drive, up to 20 min");
    expect(lines({ ...drive, parkingGbp: 12 })[0]).toBe(
      "Walk or drive, up to 20 min, \u00a312 a day parking",
    );
    // The map has no buses on it until their file arrives.
    expect(lines({ hasBuses: true })[1]).toBe(
      "Any number of changes, buses loading",
    );
    // Do not mention what the data has none of.
    expect(
      lines({
        maxChanges: 0,
        hasBuses: false,
        hasHighSpeed: false,
        includeHighSpeed: false,
      })[1],
    ).toBe("Direct only");
    expect(lines({ maxChanges: 2, hasBuses: false })[1]).toBe("Up to 2 changes");
    panel.dispose();
  });

  it("opens every section around a new quick trip, so its name can be typed", () => {
    const { container, panel, state } = mountPanel({ loading: false });
    const place = { lat: 51.5, lng: -0.1, label: "Gym" };
    panel.update({ ...state, quickTripPlaces: [place] }, EMPTY_SUMMARY);
    const field = container.querySelector(".quick-trips input")!;
    // It is the last group, so it may be below the part of the panel in view.
    const scroll = (field.scrollIntoView = vi.fn());
    panel.focusLastTrip();
    expect(scroll).toHaveBeenCalledOnce();
    for (const fold of [field.closest(".fold")!, field.closest(".fold--group")!]) {
      expect((fold as HTMLDetailsElement).open).toBe(true);
    }
    // Leave the other groups as they were.
    expect(container.querySelectorAll(".fold[open]")).toHaveLength(2);
    panel.dispose();
  });

  it("renders a compact inline trip selector alongside the time picker", () => {
    const { container, handlers, panel, state } = createPanel();

    // Redundant horizon range slider is removed; 3 horizon pills remain.
    expect(container.querySelector(".range-input--horizon")).toBeNull();
    const pills = [
      ...container.querySelectorAll<HTMLButtonElement>(".horizon-pill"),
    ];
    expect(pills.map((pill) => pill.textContent)).toEqual([
      "Scheduled",
      "Typical day",
      "Bad day",
    ]);

    const tripSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Trip"]',
    )!;
    const timeSelect = container.querySelector<HTMLSelectElement>(
      "#commute-time-select",
    )!;
    expect(tripSelect).not.toBeNull();
    const row = tripSelect.closest(".inline-control-row")!;
    expect(row.contains(timeSelect)).toBe(true);
    expect(tripSelect.disabled).toBe(false);
    expect(tripSelect.value).toBe("morning");
    expect(
      [...tripSelect.options].map((o) => [o.value, o.textContent]),
    ).toEqual([
      ["morning", "To work"],
      ["evening", "Home"],
    ]);
    expect(timeSelect.labels![0]!.textContent).toBe("Arrive by");

    // Switching trip via compact select invokes onTripChange.
    tripSelect.value = "evening";
    tripSelect.dispatchEvent(new Event("change", { bubbles: true }));
    expect(handlers.onTripChange).toHaveBeenCalledWith("evening");

    panel.update({ ...state, trip: "evening" }, EMPTY_SUMMARY);
    expect(tripSelect.value).toBe("evening");
    expect(timeSelect.labels![0]!.textContent).toBe("Leave at");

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
      { ...state, hasBuses: true, busesReady: false, includeBuses: true },
      EMPTY_SUMMARY,
    );
    expect(busRow.hidden).toBe(false);
    expect(busInput.checked).toBe(true);
    expect(busHint.hidden).toBe(false);
    expect(busHint.textContent).toContain("Loading...");
    expect(resetBtn.disabled).toBe(true);

    // Hint hides once buses finish loading.
    panel.update(
      { ...state, hasBuses: true, busesReady: true, includeBuses: true },
      EMPTY_SUMMARY,
    );
    expect(busRow.hidden).toBe(false);
    expect(busHint.hidden).toBe(true);

    // Unchecking invokes handler and enables Reset when state updates.
    busInput.click();
    expect(handlers.onToggleIncludeBuses).toHaveBeenCalledWith(false);

    const busesOffState: AppState = {
      ...state,
      hasBuses: true,
      busesReady: true,
      includeBuses: false,
    };
    expect(hasNonDefaultState(busesOffState)).toBe(true);
    panel.update(busesOffState, EMPTY_SUMMARY);
    expect(busInput.checked).toBe(false);
    expect(resetBtn.disabled).toBe(false);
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
      ".share-button",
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

  it("offers high-speed trains only when the data has them", () => {
    const { container, handlers, panel, state } = createPanel();
    const [, row] = container.querySelectorAll<HTMLElement>(".bus-toggle");
    const input = row!.querySelector("input")!;
    expect(row!.textContent).toBe("High-speed trains");
    expect(row!.hidden).toBe(true);
    panel.update({ ...state, hasHighSpeed: true }, EMPTY_SUMMARY);
    expect(row!.hidden).toBe(false);
    expect(input.checked).toBe(true);
    input.click();
    expect(handlers.onToggleIncludeHighSpeed).toHaveBeenCalledWith(false);
  });

  it("renders the compact Train & tube lines toggle alongside Include buses", async () => {
    const { container, handlers, panel, state } = createPanel();

    // The Train & tube lines checkbox sits alongside Include buses inside one flex row.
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
    expect(linesToggle.textContent).toContain("Train & tube lines");
    expect(linesToggle.title).toBe(
      "Overlay TfL and National Rail lines and stations",
    );
    expect(linesInput.checked).toBe(false);

    linesInput.click();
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
      /(?:^|\n)\.panel-toggles-row,\s*\.access-ways__boxes,\s*\.what-matters__boxes\s*\{([^}]*)\}/,
    );
    expect(togglesRowBlock?.[1]).toMatch(/\bdisplay\s*:\s*flex\b/);
    expect(togglesRowBlock?.[1]).toMatch(/\bflex-wrap\s*:\s*wrap\b/);
  });

  it("tracks maxCrimePer1k and shortlistSort in filter/reset helpers", () => {
    const { container, panel, state } = createPanel();
    const resetBtn = container.querySelector<HTMLButtonElement>(
      ".header-action-btn--reset",
    )!;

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
      hasNonDefaultFilters({ ...state, shortlistSort: "rent" }),
    ).toBe(false);
    expect(hasNonDefaultState({ ...state, shortlistSort: "rent" })).toBe(true);

    // School options relabel figures without filtering the map.
    expect(
      hasNonDefaultFilters({ ...state, schoolKey: "outstanding_any" }),
    ).toBe(false);
    expect(hasNonDefaultState({ ...state, schoolKey: "outstanding_any" })).toBe(
      true,
    );

    // What matters ranks areas without filtering the map.
    expect(hasNonDefaultFilters({ ...state, whatMatters: ["quiet"] })).toBe(
      false,
    );
    expect(hasNonDefaultState({ ...state, whatMatters: ["quiet"] })).toBe(true);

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
  });

  it("renders Saved header button and accessible popover with Save, Apply, Delete, Escape focus restoration, and outside-click close", () => {
    const onSaveSearch = vi.fn(() => true);
    const onApplySavedSearch = vi.fn();
    const onDeleteSavedSearch = vi.fn();
    const onSavedPopoverOpenChange = vi.fn();

    const container = document.createElement("aside");
    document.body.appendChild(container);
    const panel = createControlPanel(container, {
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
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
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

describe("ControlPanel header", () => {
  const mounted: ControlPanel[] = [];

  afterEach(() => {
    while (mounted.length > 0) mounted.pop()!.dispose();
    document.body.innerHTML = "";
  });

  function openSaved(...names: string[]) {
    const ctx = mountPanel({ mobileSheetExpanded: true });
    mounted.push(ctx.panel);
    const { container, handlers, panel } = ctx;
    let searches = names.map((name) => ({ id: name, name, query: "", savedAt: 1 }));
    panel.setSavedSearches(searches);
    Object.assign(handlers, {
      onDeleteSavedSearch: (id: string) => {
        searches = searches.filter((search) => search.id !== id);
        panel.setSavedSearches(searches);
      },
    });
    const press = (selector: string) => {
      const button = container.querySelector<HTMLButtonElement>(selector)!;
      button.focus();
      button.click();
    };
    press(".header-action-btn--saved");
    const menu = container.querySelector<HTMLElement>("#saved-searches-popover")!;
    return { ...ctx, menu, press };
  }

  it("ignores a late answer to an earlier press of Share", async () => {
    const { container, handlers, panel } = mountPanel();
    mounted.push(panel);
    let failFirst!: (result: "error") => void;
    vi.mocked(handlers.onShare).mockReturnValueOnce(
      new Promise((resolve) => (failFirst = resolve)),
    );
    const button = container.querySelector<HTMLButtonElement>(
      ".share-button",
    )!;
    button.click();
    button.click();
    await vi.waitFor(() => expect(button.textContent).toBe("Link copied"));
    failFirst("error");
    await new Promise((resolve) => setTimeout(resolve));
    expect(button.textContent).toBe("Link copied");
  });

  it("only closes the phone's filters when they are open", () => {
    const { container, handlers, panel, state } = mountPanel();
    mounted.push(panel);
    const button = container.querySelector<HTMLButtonElement>(
      ".header-action-btn--close",
    )!;
    button.click();
    expect(handlers.onToggleMobileSheet).not.toHaveBeenCalled();
    panel.update({ ...state, mobileSheetExpanded: true }, EMPTY_SUMMARY);
    button.click();
    expect(handlers.onToggleMobileSheet).toHaveBeenCalledOnce();
  });

  it("closes the saved searches with the phone's filters", () => {
    const { menu, panel, state } = openSaved();
    panel.update({ ...state }, EMPTY_SUMMARY);
    expect(menu.hidden).toBe(false);
    panel.update({ ...state, mobileSheetExpanded: false }, EMPTY_SUMMARY);
    expect(menu.hidden).toBe(true);
  });

  it("keeps the Escape that closes the saved searches from the panels behind", () => {
    const { menu } = openSaved();
    const onKeyDown = vi.fn();
    window.addEventListener("keydown", onKeyDown);
    const pressEscape = () =>
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    pressEscape();
    expect(menu.hidden).toBe(true);
    expect(onKeyDown).not.toHaveBeenCalled();
    pressEscape();
    expect(onKeyDown).toHaveBeenCalledOnce();
    window.removeEventListener("keydown", onKeyDown);
  });

  it("moves the focus on from a deleted search, and stays open", () => {
    const { menu, press } = openSaved("Bank", "Soho");
    press(".saved-searches-item__delete");
    expect(
      document.activeElement!.querySelector(".saved-searches-item__name")!
        .textContent,
    ).toBe("Soho");
    press(".saved-searches-item__delete");
    expect(document.activeElement).toBe(menu.querySelector("input"));
    expect(menu.hidden).toBe(false);
  });
});

describe("ControlPanel settings", () => {
  const mounted: ControlPanel[] = [];

  afterEach(() => {
    while (mounted.length > 0) mounted.pop()!.dispose();
    document.body.innerHTML = "";
  });

  function mount(overrides: Partial<AppState>) {
    const ctx = mountPanel(overrides);
    mounted.push(ctx.panel);
    const el = <T extends HTMLElement>(selector: string) =>
      ctx.container.querySelector<T>(selector)!;
    /** Type in a box and leave it, as for a press on something else. */
    const type = (box: HTMLInputElement, text: string) => {
      box.value = text;
      box.dispatchEvent(new Event("change", { bubbles: true }));
    };
    return { ...ctx, el, type };
  }

  it("offers a compact + 2nd workplace button beside the primary workplace until opened", () => {
    const { el } = mount({});
    const button = el(".work-add");
    expect(button.textContent).toBe("+ 2nd");
    expect(button.getAttribute("aria-label")).toBe("Add a second workplace");
    expect(button.closest(".work-row")?.contains(el(".work-field"))).toBe(true);
    button.click();
    expect(button.isConnected).toBe(false);
    expect(document.activeElement).toBe(el(".work-field--b input"));
  });

  it("offers every commute, rent and office walk that a link can hold", () => {
    const { el } = mount({});
    const range = (selector: string) => {
      const { min, max, step } = el<HTMLInputElement>(selector);
      return [min, max, step];
    };
    expect(range("#cutoff-slider")).toEqual(["15", "120", "5"]);
    expect(range("#rent-slider")).toEqual(["1000", "4000", "50"]);
    expect(el<HTMLSelectElement>("#office-walk-A")).toBeNull();
    const addWalk = el<HTMLButtonElement>(".office-walk-add");
    expect(addWalk.textContent).toBe("+ Add station-to-office walk");
    addWalk.click();
    const walkSelect = el<HTMLSelectElement>("#office-walk-A");
    expect(document.activeElement).toBe(walkSelect);
    const walks = [...walkSelect.options];
    expect(walks.map((walk) => Number(walk.value))).toEqual(
      Array.from({ length: 31 }, (_, mins) => mins),
    );
  });

  it("shows the office walk menu directly when a walk is already set", () => {
    const { el } = mount({
      pinA: { ...createInitialAppState().pinA, officeWalkMins: 8 },
    });
    expect(el(".office-walk-add")).toBeNull();
    expect(el<HTMLSelectElement>("#office-walk-A").value).toBe("8");
  });

  it("tucks the office walk menu back away on zeroing, reset, and hub round-trips", () => {
    const { el, panel, state } = mount({});
    const initialPin = state.pinA;

    // Opening at 0 then resetting with a fresh default PinInput collapses the row.
    el<HTMLButtonElement>(".office-walk-add").click();
    expect(el<HTMLSelectElement>("#office-walk-A").value).toBe("0");
    panel.update(createInitialAppState(), EMPTY_SUMMARY);
    expect(el("#office-walk-A")).toBeNull();
    expect(el(".office-walk-add")).not.toBeNull();

    // Returning a non-zero walk back to 0 collapses cleanly.
    panel.update(
      { ...state, pinA: { ...initialPin, officeWalkMins: 6 } },
      EMPTY_SUMMARY,
    );
    expect(el<HTMLSelectElement>("#office-walk-A").value).toBe("6");
    panel.update({ ...state, pinA: { ...initialPin } }, EMPTY_SUMMARY);
    expect(el("#office-walk-A")).toBeNull();
    expect(el(".office-walk-add")).not.toBeNull();

    // Switching King's Cross -> Bank -> King's Cross after opening at 0 stays collapsed.
    el<HTMLButtonElement>(".office-walk-add").click();
    expect(el("#office-walk-A")).not.toBeNull();
    panel.update(
      { ...state, pinA: hubToPinInput(getOfficeHub("bank_monument")) },
      EMPTY_SUMMARY,
    );
    expect(el("#office-walk-A")).toBeNull();
    panel.update(
      { ...state, pinA: hubToPinInput(getOfficeHub("kings_cross")) },
      EMPTY_SUMMARY,
    );
    expect(el("#office-walk-A")).toBeNull();
    expect(el(".office-walk-add")).not.toBeNull();
  });

  it("moves the focus to the add button after choosing no office walk", () => {
    const { el, panel, state } = mount({});
    const walked = { ...state, pinA: { ...state.pinA, officeWalkMins: 6 } };
    panel.update(walked, EMPTY_SUMMARY);
    const menu = el<HTMLSelectElement>("#office-walk-A");
    menu.focus();
    menu.value = "0";
    menu.dispatchEvent(new Event("change", { bubbles: true }));
    // The app answers with a new pin that has no walk.
    panel.update({ ...state, pinA: { ...state.pinA } }, EMPTY_SUMMARY);
    expect(el("#office-walk-A")).toBeNull();
    expect(document.activeElement).toBe(el(".office-walk-add"));
  });

  it("says when no rent is left out, and names the highest one otherwise", () => {
    const { el, panel, state } = mount({ maxRentGbp: 1800 });
    const field = () => el("#rent-slider").closest(".slider-field")!.textContent;
    expect(field()).toContain("\u2264\u00a31,800/mo");
    const { maxRentGbp } = createInitialAppState();
    panel.update({ ...state, maxRentGbp }, EMPTY_SUMMARY);
    expect(field()).toContain("All rents");
  });

  it("keeps the amount as the box changes what it covers", () => {
    const { el, handlers, panel, state } = mount({
      maxRentGbp: 1750,
      areaLimits: { maxPark: 10 },
    });
    let now = state;
    const change = (next: Partial<AppState>) =>
      panel.update((now = { ...now, ...next }), EMPTY_SUMMARY);
    Object.assign(handlers, {
      onBudgetChange: change,
      onMaxRentChange: (maxRentGbp: number) => change({ maxRentGbp }),
      onAreaLimitsChange: (areaLimits: AppState["areaLimits"]) => change({ areaLimits }),
    });
    const field = () => el("#rent-slider").closest(".slider-field")!.textContent;
    const box = () => el<HTMLInputElement>(".budget__tick input");
    const budget = () => [now.isTotalBudget, now.areaLimits, now.maxRentGbp];
    expect(box().checked).toBe(false);
    expect(el(".budget").textContent).toBe("Include council tax and travel");
    expect(field()).toContain("Max 1-Bed Monthly Rent");

    box().click();
    expect(budget()).toEqual([true, { maxPark: 10, maxTotal: 1750 }, 4000]);
    expect(box().checked).toBe(true);
    expect(field()).toContain("Max 1-Bed Monthly Total");
    expect(field()).toContain("\u2264\u00a31,750/mo");

    moveSlider(el<HTMLInputElement>("#rent-slider"), 1600);
    expect(budget()).toEqual([true, { maxPark: 10, maxTotal: 1600 }, 4000]);
    box().click();
    expect(budget()).toEqual([false, { maxPark: 10 }, 1600]);

    // With no amount there is no limit to move, but the box stays ticked.
    moveSlider(el<HTMLInputElement>("#rent-slider"), 4000);
    box().click();
    expect(budget()).toEqual([true, { maxPark: 10 }, 4000]);
    expect(field()).toContain("Any total");
  });

  it("sets the office days and railcard beside a total limit", () => {
    const { el, handlers, panel, state } = mount({ isTotalBudget: true });
    const onTravelChange = vi.fn();
    Object.assign(handlers, { onTravelChange });
    const menu = (name: string) =>
      el<HTMLSelectElement>(`.budget select[aria-label="${name}"]`);
    menu("Days in the office").value = "2";
    menu("Days in the office").dispatchEvent(new Event("change", { bubbles: true }));
    expect(onTravelChange).toHaveBeenLastCalledWith({ officeDays: 2 });
    panel.update({ ...state, officeDays: 2, railcard: "anytime" }, EMPTY_SUMMARY);
    expect(menu("Days in the office").value).toBe("2");
    expect(menu("Railcard").value).toBe("anytime");
  });

  it("applies both limits from a link, and removes the one on rent", () => {
    const both = { isTotalBudget: true, areaLimits: { maxTotal: 1750 } };
    const { el, handlers, panel, state } = mount({ ...both, maxRentGbp: 1300 });
    const onMaxRentChange = vi.fn((maxRentGbp: number) =>
      panel.update({ ...state, maxRentGbp }, EMPTY_SUMMARY),
    );
    Object.assign(handlers, { onMaxRentChange });
    expect(el(".budget").textContent).toContain("Rent alone up to \u00a31,300.");
    const remove = el('[aria-label="Remove the rent limit"]');
    remove.focus();
    remove.click();
    expect(onMaxRentChange).toHaveBeenCalledExactlyOnceWith(4000);
    expect(el(".budget").textContent).not.toContain("Rent alone");
    expect(document.activeElement).toBe(el("#rent-slider"));
  });

  it("covers only the rent, and says why, when the data has no totals", () => {
    const { el, panel, state } = mount({
      areaFigures: null,
      isTotalBudget: true,
      areaLimits: { maxTotal: 1750 },
    });
    const box = () => el<HTMLInputElement>(".budget__tick input");
    expect([box().disabled, box().checked]).toEqual([true, false]);
    expect(el(".budget").textContent).toContain(NO_TOTALS_TITLE);
    expect(el("#rent-slider").closest(".slider-field")!.textContent).toContain("All rents");
    // Leave it usable while the figures load.
    panel.update({ ...state, areaFigures: undefined }, EMPTY_SUMMARY);
    expect([box().disabled, box().checked]).toEqual([false, true]);
  });

  it("names a total limit in the bar that closes the filters", () => {
    const { el, panel, state } = mount({ maxRentGbp: 1300 });
    const bar = () => el(".mobile-toggle-home").textContent;
    expect(bar()).toBe("\u00a0\u00b7 1-bed \u2264\u00a31,300");
    const areaLimits = { maxTotal: 1750 };
    const total = { ...state, maxRentGbp: 4000, isTotalBudget: true, areaLimits };
    panel.update(total, EMPTY_SUMMARY);
    expect(bar()).toBe("\u00a0\u00b7 1-bed \u2264\u00a31,750 total");
    // Leave out a limit that the data can't apply.
    panel.update({ ...total, areaFigures: null }, EMPTY_SUMMARY);
    expect(bar()).toBe("\u00a0\u00b7 1-bed");
  });

  it("takes a parking price only if it is one", () => {
    const { el, handlers, type } = mount({ accessMode: "drive" });
    const onParkingChange = vi.fn();
    Object.assign(handlers, { onParkingChange });
    const box = el<HTMLInputElement>("input[inputmode='decimal'][maxlength='10']");
    const before = box.value;
    type(box, "free");
    expect(onParkingChange).not.toHaveBeenCalled();
    expect(box.value).toBe(before);
    type(box, "4.50");
    expect(onParkingChange).toHaveBeenCalledExactlyOnceWith(4.5);
  });

  it("adds an area limit to the others, and offers them while data loads", () => {
    const { el, handlers } = mount({
      areaFigures: undefined,
      areaLimits: { maxNo2: 18 },
    });
    const onAreaLimitsChange = vi.fn();
    Object.assign(handlers, { onAreaLimitsChange });
    const park = el<HTMLSelectElement>("#area-limit-maxPark");
    expect(park.disabled).toBe(false);
    park.value = "10";
    park.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onAreaLimitsChange).toHaveBeenCalledWith({ maxNo2: 18, maxPark: 10 });
    const no2 = el<HTMLSelectElement>("#area-limit-maxNo2");
    no2.value = "";
    no2.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onAreaLimitsChange).toHaveBeenLastCalledWith({});
  });

  it("keeps the button that a press reaches as it takes a quick trip's new name", () => {
    const place = (label: string) => ({ lat: 51.5, lng: -0.1, label });
    const { el, handlers, panel, state, type } = mount({
      quickTripPlaces: [place("Bank"), place("Soho")],
    });
    Object.assign(handlers, {
      onQuickTripsChange: (quickTripPlaces: AppState["quickTripPlaces"]) =>
        panel.update({ ...state, quickTripPlaces }, EMPTY_SUMMARY),
    });
    const remove = el(".quick-trips__row button");
    type(el(".quick-trips__row input"), "Work");
    expect(remove.isConnected).toBe(true);
    expect(remove.getAttribute("aria-label")).toBe("Remove Work");
    remove.focus();
    remove.click();
    expect(el<HTMLInputElement>(".quick-trips__row input").value).toBe("Soho");
    expect(document.activeElement).toBe(el(".quick-trips .pin-drop-btn"));
  });

  it("ignores changes that arrive once the page is closing", () => {
    const { panel, state } = mountPanel();
    panel.dispose();
    expect(() => panel.update({ ...state }, EMPTY_SUMMARY)).not.toThrow();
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
    ["When you travel", notes.times],
    ["areas that fit", notes.reach],
    ["Air quality (NO\u2082)", notes.no2],
  ] as const)("explains %s", (label, note) => {
    const { container, panel } = mountPanel();
    expect(noteFor(container, label)).toBe(note);
    expect(container.querySelectorAll(".figure-info")).toHaveLength(3);
    panel.dispose();
  });

  it("explains a total, once the budget is one", () => {
    const { container, panel, state } = mountPanel();
    expect(noteFor(container, "total cost")).toBeUndefined();
    panel.update({ ...state, isTotalBudget: true }, EMPTY_SUMMARY);
    expect(noteFor(container, "total cost")).toBe(notes.areaTotal);
    panel.dispose();
  });

  it("names a heading by its words, without its button's", () => {
    const { container, panel } = mountPanel();
    const heading = container.querySelector("h2:has(.figure-info)")!;
    expect(heading.getAttribute("aria-label")).toBe(heading.textContent);
    expect(heading.textContent).toBe("When you travel");
    panel.dispose();
  });

  it.each([
    ["while loading", { loading: true }],
    ["after routing fails", { loading: false, routingError: "Failed", cells: [] }],
  ])("hides the reach explanation %s", (_, change) => {
    const { container, panel, state } = mountPanel({ loading: false });
    const reach = [...container.querySelectorAll<HTMLElement>(".figure-info")]
      .find((button) => button.getAttribute("aria-label") === "Explain areas that fit")!;
    expect(reach.closest("[hidden]")).toBeNull();
    panel.update({ ...state, ...change }, EMPTY_SUMMARY);
    expect(reach.closest("[hidden]")).not.toBeNull();
    panel.dispose();
  });
});
