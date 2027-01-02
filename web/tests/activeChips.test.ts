// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReachabilitySummary } from "../src/map/hexLayer";
import { createInitialAppState, type AppState } from "../src/state/appState";
import { createControlPanel, type ControlPanel } from "../src/ui/controlPanel";
import type { ControlPanelHandlers } from "../src/ui/filters/view";
import { getOfficeHub, hubToPinInput } from "../src/worker/types";
import { readStylesCss } from "./readStylesCss";
import { matchWidth } from "./setup";

const SUMMARY: ReachabilitySummary = {
  totalHexes: 1000,
  reachableHexes: 420,
  affordableHexes: 420,
};

function makeHandlers() {
  return {
    onModeChange: vi.fn(),
    onTripChange: vi.fn(),
    onMorningArriveChange: vi.fn(),
    onEveningDepartChange: vi.fn(),
    onCutoffChange: vi.fn(),
    onAccessModeChange: vi.fn(),
    onParkingChange: vi.fn(),
    onMaxAccessMinsChange: vi.fn(),
    onWalkSpeedChange: vi.fn(),
    onMaxChangesChange: vi.fn(),
    onToggleIncludeBuses: vi.fn(),
    onToggleIncludeHighSpeed: vi.fn(),
    onToggleTransitLines: vi.fn(),
    onMaxRentChange: vi.fn(),
    onBudgetChange: vi.fn(),
    onRentBedroomsChange: vi.fn(),
    onChooseWorkplace: vi.fn(),
    onRemoveWorkplace: vi.fn(),
    onOfficeWalkChange: vi.fn(),
    onToggleDropPin: vi.fn(),
    onToggleMobileSheet: vi.fn(),
    onShare: vi.fn(async () => "copied" as const),
    onReset: vi.fn(),
    onResetFilters: vi.fn(),
    onAreaLimitsChange: vi.fn(),
    onWhatMattersChange: vi.fn(),
  } satisfies ControlPanelHandlers;
}

describe("ActiveChips and compact filter sidebar", () => {
  const mounted: ControlPanel[] = [];

  beforeEach(() => {
    vi.stubGlobal("matchMedia", (query: string) => matchWidth(query, 1440));
    window.localStorage.clear();
  });

  afterEach(() => {
    while (mounted.length > 0) {
      mounted.pop()!.dispose();
    }
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mount(overrides: Partial<AppState> = {}) {
    const container = document.createElement("aside");
    document.body.appendChild(container);
    const handlers = makeHandlers();
    const panel = createControlPanel(container, handlers);
    mounted.push(panel);
    const state: AppState = { ...createInitialAppState(), ...overrides };
    panel.update(state, SUMMARY);
    const chipButtons = () => [
      ...container.querySelectorAll<HTMLButtonElement>(".active-chip"),
    ];
    const chipLabels = () =>
      chipButtons().map(
        (btn) => btn.querySelector(".active-chip__label")?.textContent,
      );
    const clickChip = (label: string) => {
      const btn = chipButtons().find(
        (el) => el.querySelector(".active-chip__label")?.textContent === label,
      );
      expect(btn, `chip "${label}" should exist`).toBeDefined();
      btn!.click();
    };
    return { container, handlers, panel, state, chipButtons, chipLabels, clickChip };
  }

  it("hides the active-filter strip when all filters are at defaults or lent to the opening screen", () => {
    const { container, panel, state } = mount();
    expect(container.querySelector(".active-chips")).toBeNull();

    // Non-default filter shows the strip, then lending hides it cleanly.
    panel.update({ ...state, maxCutoffMins: 45 }, SUMMARY);
    expect(container.querySelector(".active-chips")).not.toBeNull();
    const takeBack = panel.lend({
      draw: vi.fn(),
      onChooseWorkplace: vi.fn(),
    });
    expect(container.querySelector(".active-chips")).toBeNull();
    takeBack();
    expect(container.querySelector(".active-chips")).not.toBeNull();
  });

  it("shows Reset all only when multiple filters are active", () => {
    const { container, handlers, panel, state, chipLabels } = mount({
      maxCutoffMins: 45,
    });
    expect(chipLabels()).toEqual(["\u226445 min"]);
    expect(container.querySelector(".active-chips__reset")).toBeNull();

    panel.update({ ...state, maxCutoffMins: 45, maxRentGbp: 1800 }, SUMMARY);
    expect(chipLabels()).toEqual(["\u226445 min", "\u2264\u00a31,800"]);
    const resetBtn = container.querySelector<HTMLButtonElement>(
      ".active-chips__reset",
    )!;
    expect(resetBtn).not.toBeNull();
    expect(resetBtn.textContent).toBe("Reset all");
    expect(resetBtn.getAttribute("aria-label")).toBe("Reset all filters");
    resetBtn.click();
    expect(handlers.onResetFilters).toHaveBeenCalledOnce();
    expect(handlers.onReset).not.toHaveBeenCalled();
  });

  it("renders accessible chips for active filters and resets each control on click", () => {
    const { container, handlers, panel, state, chipButtons, chipLabels, clickChip } =
      mount({
        coupleMode: true,
        pinA: { ...createInitialAppState().pinA, officeWalkMins: 6 },
        pinB: { ...createInitialAppState().pinB, officeWalkMins: 4 },
        trip: "evening",
        eveningDepartMins: 18 * 60,
        mode: "p50",
        maxCutoffMins: 45,
        rentBedrooms: "2bed",
        maxRentGbp: 2200,
        maxChanges: 0,
        hasBuses: true,
        includeBuses: false,
        hasHighSpeed: true,
        includeHighSpeed: false,
        showTransitLines: true,
        accessMode: "walk,drive",
        maxAccessMins: 25,
        walkSpeed: "faster",
        parkingGbp: 5,
        areaLimits: { maxPrimary: 10, maxSecondary: 15, maxPark: 10, maxNo2: 18 },
        whatMatters: ["quiet", "parks"],
      });

    const strip = container.querySelector(".active-chips")!;
    expect(strip.getAttribute("role")).toBe("region");
    expect(strip.getAttribute("aria-label")).toBe("Active filters");

    expect(chipLabels()).toEqual([
      "2nd: Canary Wharf",
      "+6m walk (A)",
      "+4m walk (B)",
      "Evening home",
      "Leave 18:00",
      "Typical day",
      "\u226445 min",
      "2-bed",
      "\u2264\u00a32,200",
      "Direct only",
      "No buses",
      "No high-speed",
      "Train & tube lines",
      "Walk or drive",
      "\u226425m to station",
      "Faster walk",
      "\u00a35/day parking",
      "Primary \u226410m",
      "Secondary \u226415m",
      "Park \u226410m",
      "NO\u2082 \u226418",
      "Quiet streets",
      "Park",
    ]);

    for (const btn of chipButtons()) {
      expect(btn.getAttribute("aria-label")).toBeTruthy();
      const removeIcon = btn.querySelector(".active-chip__remove")!;
      expect(removeIcon.getAttribute("aria-hidden")).toBe("true");
      expect(removeIcon.textContent).toBe("\u00d7");
    }

    clickChip("2nd: Canary Wharf");
    expect(handlers.onRemoveWorkplace).toHaveBeenCalledWith("B");

    clickChip("+6m walk (A)");
    expect(handlers.onOfficeWalkChange).toHaveBeenCalledWith("pinA", "0");

    clickChip("+4m walk (B)");
    expect(handlers.onOfficeWalkChange).toHaveBeenCalledWith("pinB", "0");

    clickChip("Evening home");
    expect(handlers.onTripChange).toHaveBeenCalledWith("morning");

    clickChip("Leave 18:00");
    expect(handlers.onEveningDepartChange).toHaveBeenCalledWith(17 * 60 + 30);

    clickChip("Typical day");
    expect(handlers.onModeChange).toHaveBeenCalledWith("p90");

    clickChip("\u226445 min");
    expect(handlers.onCutoffChange).toHaveBeenCalledWith(60);

    clickChip("2-bed");
    expect(handlers.onRentBedroomsChange).toHaveBeenCalledWith("1bed");

    clickChip("\u2264\u00a32,200");
    expect(handlers.onMaxRentChange).toHaveBeenCalledWith(4000);

    clickChip("Direct only");
    expect(handlers.onMaxChangesChange).toHaveBeenCalledWith(null);

    clickChip("No buses");
    expect(handlers.onToggleIncludeBuses).toHaveBeenCalledWith(true);

    clickChip("No high-speed");
    expect(handlers.onToggleIncludeHighSpeed).toHaveBeenCalledWith(true);

    clickChip("Train & tube lines");
    expect(handlers.onToggleTransitLines).toHaveBeenCalledWith(false);

    clickChip("Walk or drive");
    expect(handlers.onAccessModeChange).toHaveBeenCalledWith("walk");

    clickChip("\u226425m to station");
    expect(handlers.onMaxAccessMinsChange).toHaveBeenCalledWith(30);

    clickChip("Faster walk");
    expect(handlers.onWalkSpeedChange).toHaveBeenCalledWith("normal");

    clickChip("\u00a35/day parking");
    expect(handlers.onParkingChange).toHaveBeenCalledWith(8);

    clickChip("Park \u226410m");
    expect(handlers.onAreaLimitsChange).toHaveBeenCalledWith({
      maxPrimary: 10,
      maxSecondary: 15,
      maxNo2: 18,
    });

    clickChip("Quiet streets");
    expect(handlers.onWhatMattersChange).toHaveBeenCalledWith(["parks"]);

    // Morning arrive time, single office walk, All sizes, and <=1 change labels.
    panel.update(
      {
        ...createInitialAppState(),
        pinA: { ...state.pinA, officeWalkMins: 5 },
        morningArriveMins: 8 * 60 + 30,
        rentBedrooms: "all",
        maxChanges: 1,
      },
      SUMMARY,
    );
    expect(chipLabels()).toEqual([
      "+5m office walk",
      "Arrive 08:30",
      "All sizes",
      "\u22641 change",
    ]);
    clickChip("Arrive 08:30");
    expect(handlers.onMorningArriveChange).toHaveBeenCalledWith(9 * 60);
    clickChip("All sizes");
    expect(handlers.onRentBedroomsChange).toHaveBeenLastCalledWith("1bed");
    clickChip("\u22641 change");
    expect(handlers.onMaxChangesChange).toHaveBeenLastCalledWith(null);
  });

  it("resets total-budget chips cleanly and omits unavailable figure chips", () => {
    const { handlers, panel, state, chipLabels, clickChip } = mount({
      isTotalBudget: true,
      areaLimits: { maxTotal: 2200, maxPark: 10 },
    });

    expect(chipLabels()).toEqual([
      "\u2264\u00a32,200 total",
      "Incl. tax & travel",
      "Park \u226410m",
    ]);

    clickChip("Incl. tax & travel");
    expect(handlers.onBudgetChange).toHaveBeenCalledWith({
      isTotalBudget: false,
      areaLimits: { maxPark: 10 },
      maxRentGbp: 2200,
    });

    clickChip("\u2264\u00a32,200 total");
    expect(handlers.onAreaLimitsChange).toHaveBeenCalledWith({ maxPark: 10 });

    // When area figures are missing, unavailable total/area/aspect chips hide.
    panel.update(
      {
        ...state,
        areaFigures: null,
        isTotalBudget: true,
        areaLimits: { maxTotal: 2200, maxPark: 10 },
        whatMatters: ["quiet", "parks"],
        hasBuses: false,
        includeBuses: false,
        hasHighSpeed: false,
        includeHighSpeed: false,
        accessMode: "walk",
        parkingGbp: 5,
      },
      SUMMARY,
    );
    expect(chipLabels()).toEqual([]);
  });

  it("moves keyboard focus cleanly to the next chip or workplace input when removing a chip", () => {
    const { container, handlers, panel, state, chipButtons } = mount({
      maxCutoffMins: 45,
      maxRentGbp: 1800,
    });
    let current = state;
    handlers.onCutoffChange.mockImplementation((maxCutoffMins: number) => {
      current = { ...current, maxCutoffMins };
      panel.update(current, SUMMARY);
    });
    handlers.onMaxRentChange.mockImplementation((maxRentGbp: number) => {
      current = { ...current, maxRentGbp };
      panel.update(current, SUMMARY);
    });

    // Focus the first chip and remove it: focus moves to the remaining chip.
    const [firstChip, secondChip] = chipButtons();
    firstChip!.focus();
    firstChip!.click();
    expect(document.activeElement).toBe(secondChip);

    // Removing the last chip returns focus to the primary workplace input.
    secondChip!.click();
    expect(container.querySelector(".active-chips")).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector(".work-field input"),
    );
  });

  it("moves keyboard focus to workplace input when Reset all unmounts on fine pointers only", () => {
    const { container, handlers, panel, state } = mount({
      maxCutoffMins: 45,
      maxRentGbp: 1800,
    });
    handlers.onResetFilters.mockImplementation(() => {
      panel.update(createInitialAppState(), SUMMARY);
    });

    const resetBtn = container.querySelector<HTMLButtonElement>(
      ".active-chips__reset",
    )!;
    resetBtn.focus();
    resetBtn.click();
    expect(container.querySelector(".active-chips")).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector(".work-field input"),
    );

    // Coarse pointers should not steal focus into the text input.
    vi.stubGlobal("matchMedia", (query: string) => ({
      ...matchWidth(query, 390),
      matches: query === "(pointer: coarse)" || matchWidth(query, 390).matches,
    }));
    panel.update({ ...state, maxCutoffMins: 45, maxRentGbp: 1800 }, SUMMARY);
    const mobileResetBtn = container.querySelector<HTMLButtonElement>(
      ".active-chips__reset",
    )!;
    mobileResetBtn.focus();
    mobileResetBtn.click();
    expect(container.querySelector(".active-chips")).toBeNull();
    expect(document.activeElement).not.toBe(
      container.querySelector(".work-field input"),
    );
  });

  it("keeps keyboard focus inside active chips across cascading chip removals", () => {
    // Case 1: removing 2nd workplace also removes its walk chip; focus lands on <=45 min.
    const bankWithWalk = {
      ...hubToPinInput(getOfficeHub("bank_monument")),
      officeWalkMins: 6,
    };
    const { container, handlers, panel, state, chipButtons, chipLabels } = mount({
      coupleMode: true,
      pinB: bankWithWalk,
      maxCutoffMins: 45,
    });
    let current = state;
    handlers.onRemoveWorkplace.mockImplementation((slot: "A" | "B") => {
      if (slot === "B") {
        current = { ...current, coupleMode: false };
        panel.update(current, SUMMARY);
      }
    });

    expect(chipLabels()).toEqual([
      "2nd: Bank",
      "+6m walk (B)",
      "\u226445 min",
    ]);
    const coupleChip = chipButtons()[0]!;
    coupleChip.focus();
    coupleChip.click();

    expect(chipLabels()).toEqual(["\u226445 min"]);
    expect(document.activeElement).toBe(chipButtons()[0]);
    expect(document.activeElement).not.toBe(
      container.querySelector(".work-field input"),
    );

    // Case 2: removing Incl. tax & travel replaces the total chip with a rent chip.
    current = {
      ...createInitialAppState(),
      isTotalBudget: true,
      areaLimits: { maxTotal: 2200 },
    };
    panel.update(current, SUMMARY);
    handlers.onBudgetChange.mockImplementation((budget) => {
      current = { ...current, ...budget };
      panel.update(current, SUMMARY);
    });

    expect(chipLabels()).toEqual([
      "\u2264\u00a32,200 total",
      "Incl. tax & travel",
    ]);
    const taxTravelChip = chipButtons()[1]!;
    taxTravelChip.focus();
    taxTravelChip.click();

    expect(chipLabels()).toEqual(["\u2264\u00a32,200"]);
    expect(document.activeElement).toBe(chipButtons()[0]);
    expect(document.activeElement).not.toBe(
      container.querySelector(".work-field input"),
    );
  });

  it("keeps compact inline controls, print hiding, and coarse-pointer touch targets intact", async () => {
    const { container } = mount({});
    const row = container
      .querySelector("#rent-slider")!
      .closest(".slider-field")!
      .querySelector(".slider-row--budget")!;
    expect(row.contains(container.querySelector(".segmented-control--bedrooms"))).toBe(
      true,
    );
    expect(row.querySelector('label[for="rent-slider"]')!.textContent).toBe(
      "Max 1-Bed Monthly Rent",
    );

    const stylesCss = await readStylesCss();
    expect(stylesCss).toContain(".active-chip__remove");
    expect(stylesCss).toContain(".active-chips__reset");
    expect(stylesCss).toContain(".work-add--inline");

    const panelCss = await readStylesCss("src/ui/filters/controlPanel.css");
    expect(panelCss).toMatch(
      /@media\s*\(max-width:\s*768px\),\s*\(hover:\s*none\)\s*and\s*\(pointer:\s*coarse\)[\s\S]*?\.active-chip,\s*\.active-chips__reset\s*\{[^}]*min-height:\s*32px/,
    );
    expect(panelCss).toMatch(
      /@media\s*\(max-width:\s*768px\),\s*\(hover:\s*none\)\s*and\s*\(pointer:\s*coarse\)[\s\S]*?\.work-add--inline\s*\{[^}]*min-height:\s*44px/,
    );
    expect(panelCss).toMatch(
      /\.work-row\s*\{[^}]*position:\s*relative/,
    );
    expect(panelCss).toMatch(
      /\.work-row\s*>\s*\.work-field\s*\{[^}]*position:\s*static/,
    );
    expect(panelCss).toMatch(
      /@media\s*\(max-width:\s*768px\),\s*\(hover:\s*none\)\s*and\s*\(pointer:\s*coarse\)[\s\S]*?\.control-panel\s+\.panel-section__row\s*>\s*\.home-link\.office-walk-add\s*\{[^}]*margin:\s*0/,
    );
    expect(panelCss).toMatch(
      /\.control-panel\s+\.slider-row--budget\s*\{[^}]*flex-wrap:\s*wrap/,
    );
  });
});
