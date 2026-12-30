import { MAX_COMPARED_HEXES } from "../state/appState";
import {
  RELIABILITY_MODES,
  effectiveWeekdayTrip,
  formatReliabilityLabel,
  formatRentBedroomMetricLabel,
  formatRentBedroomShortLabel,
  getModeMinutes,
  getRentForBand,
  type CommuteTimes,
  type EngineSource,
  type HexCommuteCell,
  type HexExplanation,
  type ReliabilityMode,
  type RentBedroomBand,
  type ResolvedAccessMode,
  type RouteLeg,
  type TransitMode,
  type WeekdayTrip,
} from "../worker/types";
import { formatHousing } from "./housing";
import {
  formatOrdinal,
  getTubeLineSlug,
  isDirectWalkOnly,
  type TubeLineSlug,
} from "./inspectorCard";

export interface ComparisonPanelHandlers {
  readonly onSelectHex: (h3Index: string) => void;
  readonly onRemoveHex: (h3Index: string) => void;
  readonly onClearAll: () => void;
  readonly onToggleOpen: (open: boolean) => void;
}

export interface ComparisonPanelViewState {
  readonly comparedHexIds: readonly string[];
  readonly comparedExplanations: Readonly<Record<string, HexExplanation>>;
  readonly cells: readonly HexCommuteCell[];
  readonly open: boolean;
  readonly activeMode: ReliabilityMode;
  readonly trip: WeekdayTrip;
  readonly times: CommuteTimes;
  readonly rentBedrooms: RentBedroomBand;
  readonly coupleMode: boolean;
  readonly pinALabel: string;
  readonly pinBLabel: string;
  readonly selectedHexId: string | null;
  readonly inspectorOpen: boolean;
  readonly mapPickActive?: boolean;
  readonly loading: boolean;
  readonly engineSource: EngineSource;
}

export interface ComparisonModePill {
  readonly key: string;
  readonly label: string;
  readonly className: string;
}

const MAX_VISIBLE_MODE_PILLS = 3;

const TUBE_SHORT_LABELS: Readonly<Record<TubeLineSlug, string>> = {
  bakerloo: "Bakerloo",
  central: "Central",
  circle: "Circle",
  district: "District",
  "hammersmith-city": "H&C",
  jubilee: "Jubilee",
  metropolitan: "Metropolitan",
  northern: "Northern",
  piccadilly: "Piccadilly",
  victoria: "Victoria",
  "waterloo-city": "W&C",
};

const COMPACT_MODE_LABELS: Readonly<Record<TransitMode, string>> = {
  national_rail: "National Rail",
  tube: "Tube",
  elizabeth: "Elizabeth",
  overground: "Overground",
  dlr: "DLR",
  bus: "Bus",
};

function formatCommuteMinutes(value: number | null): string {
  return value === null ? "Unreachable" : `${value} min`;
}

function formatCompactMinutes(value: number | null): string {
  return value === null ? "\u2014" : `${value}m`;
}

/**
 * Return the minimum value across at least two valid entries when values
 * differ, so identical ties are not highlighted as a winner.
 */
export function findBestMin(values: readonly (number | null)[]): number | null {
  let count = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (value === null || !Number.isFinite(value)) {
      continue;
    }
    count += 1;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (count < 2 || min >= max) {
    return null;
  }
  return min;
}

/** Extract deduplicated mode and TfL Underground line pills from route legs. */
export function getComparisonModePills(
  legs: readonly RouteLeg[],
  pinBLegs?: readonly RouteLeg[],
): readonly ComparisonModePill[] {
  const combined = pinBLegs ? [...legs, ...pinBLegs] : legs;
  const seen = new Set<string>();
  const pills: ComparisonModePill[] = [];

  for (const leg of combined) {
    if (!leg.mode) {
      continue;
    }
    const tubeSlug =
      leg.mode === "tube" ? getTubeLineSlug(leg.routeName) : null;
    const key = tubeSlug ? `tube:${tubeSlug}` : leg.mode;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    pills.push({
      key,
      label: tubeSlug
        ? TUBE_SHORT_LABELS[tubeSlug]
        : COMPACT_MODE_LABELS[leg.mode],
      className: tubeSlug
        ? `mode-tag mode-tag--tube mode-tag--tube-${tubeSlug}`
        : `mode-tag mode-tag--${leg.mode}`,
    });
  }

  return pills;
}

interface ColumnAccessDisplay {
  readonly text: string;
  readonly muted: boolean;
  readonly comparableMins: number | null;
  readonly pills: readonly ComparisonModePill[];
}

function hasCouplePinBData(exp: HexExplanation): boolean {
  return (
    exp.pinBLegs !== undefined ||
    exp.pinBWalkMins !== undefined ||
    exp.pinBDirectWalkMins !== undefined ||
    exp.pinBStationName !== undefined
  );
}

function formatAccessDuration(
  walkMins: number | undefined,
  accessMode: ResolvedAccessMode | undefined,
  directWalkOnly: boolean,
): string | null {
  if (walkMins === undefined || !Number.isFinite(walkMins) || walkMins < 0) {
    return null;
  }
  if (directWalkOnly) {
    return `${walkMins}m direct walk`;
  }
  return `${walkMins}m ${accessMode === "cycle" ? "cycle" : "walk"}`;
}

function resolveColumnAccess(
  exp: HexExplanation | undefined,
  cell: HexCommuteCell | undefined,
  coupleMode: boolean,
  loading: boolean,
): ColumnAccessDisplay {
  if (!exp) {
    if (
      cell?.walkMins !== undefined &&
      Number.isFinite(cell.walkMins) &&
      cell.walkMins >= 0
    ) {
      const unit = cell.accessMode === "cycle" ? "cycle" : "walk";
      return {
        text: `${cell.walkMins}m ${unit}`,
        muted: false,
        comparableMins: coupleMode ? null : cell.walkMins,
        pills: [],
      };
    }
    return {
      text: cell !== undefined || loading ? "\u2026" : "Unavailable",
      muted: true,
      comparableMins: null,
      pills: [],
    };
  }

  if (coupleMode && hasCouplePinBData(exp)) {
    const pinAWalk = exp.pinAWalkMins;
    const pinAAccessMode = exp.pinAAccessMode ?? "walk";
    const pinADirectWalk = isDirectWalkOnly(
      exp.legs,
      pinAWalk,
      exp.directWalkMins,
    );
    const aLabel = formatAccessDuration(
      pinAWalk,
      pinAAccessMode,
      pinADirectWalk,
    );

    const pinBWalk = exp.pinBWalkMins;
    const pinBAccessMode = exp.pinBAccessMode ?? "walk";
    const pinBDirectWalk =
      exp.pinBLegs !== undefined &&
      isDirectWalkOnly(exp.pinBLegs, pinBWalk, exp.pinBDirectWalkMins);
    const bLabel = formatAccessDuration(
      pinBWalk,
      pinBAccessMode,
      pinBDirectWalk,
    );

    const pills = getComparisonModePills(
      pinADirectWalk ? [] : exp.legs,
      pinBDirectWalk ? [] : exp.pinBLegs,
    );

    if (aLabel === null && bLabel === null) {
      return {
        text: "\u2014",
        muted: true,
        comparableMins: null,
        pills,
      };
    }
    if (aLabel !== null && aLabel === bLabel) {
      const comparableMins =
        !pinADirectWalk && !pinBDirectWalk && pinAWalk !== undefined
          ? pinAWalk
          : null;
      return {
        text: aLabel,
        muted: false,
        comparableMins,
        pills,
      };
    }
    return {
      text: `A: ${aLabel ?? "\u2014"} \u00b7 B: ${bLabel ?? "\u2014"}`,
      muted: false,
      comparableMins: null,
      pills,
    };
  }

  if (
    exp.walkMins === undefined ||
    !Number.isFinite(exp.walkMins) ||
    exp.walkMins < 0
  ) {
    return {
      text: "\u2014",
      muted: true,
      comparableMins: null,
      pills: getComparisonModePills(exp.legs),
    };
  }

  const directWalkOnly = isDirectWalkOnly(
    exp.legs,
    exp.walkMins,
    exp.directWalkMins,
  );
  if (directWalkOnly) {
    return {
      text: `${exp.walkMins}m direct walk`,
      muted: false,
      comparableMins: null,
      pills: [],
    };
  }

  const unit = exp.accessMode === "cycle" ? "cycle" : "walk";
  return {
    text: `${exp.walkMins}m ${unit}`,
    muted: false,
    comparableMins: exp.walkMins,
    pills: getComparisonModePills(exp.legs),
  };
}

function getAreaDisplayName(
  hexId: string,
  exp: HexExplanation | undefined,
  cell: HexCommuteCell | undefined,
  loading: boolean,
): string {
  const name =
    exp?.bestStationName?.trim() ||
    cell?.bestStationName?.trim() ||
    cell?.nearestStationName?.trim();
  if (name) {
    return name;
  }
  if (exp) {
    return "No route";
  }
  return loading ? "Loading..." : hexId.slice(0, 9);
}

/**
 * Collapsible floating area comparison tray comparing up to 3 pinned H3
 * hexagons side by side across commute horizons, housing, crime, and access.
 */
export class ComparisonPanel {
  private readonly root: HTMLElement;
  private readonly handlers: ComparisonPanelHandlers;
  private readonly toggleBtn: HTMLButtonElement;
  private readonly toggleLabelEl: HTMLSpanElement;
  private readonly toggleChevronEl: HTMLSpanElement;
  private readonly trayEl: HTMLElement;
  private readonly subtitleEl: HTMLParagraphElement;
  private readonly clearBtn: HTMLButtonElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly tableWrapEl: HTMLDivElement;
  private readonly handleBar: HTMLDivElement;
  private dragPointerId: number | null = null;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragStartTime = 0;
  private dragLocked = false;

  private view: ComparisonPanelViewState | null = null;
  private pendingFocus:
    | { readonly kind: "remove"; readonly index: number }
    | { readonly kind: "select"; readonly hexId: string }
    | null = null;
  private readonly onWindowKeyDown: (event: KeyboardEvent) => void;

  constructor(container: HTMLElement, handlers: ComparisonPanelHandlers) {
    this.root = container;
    this.handlers = handlers;
    this.root.className = "comparison-panel";
    this.root.hidden = true;

    this.toggleBtn = document.createElement("button");
    this.toggleBtn.type = "button";
    this.toggleBtn.className = "comparison-toggle";
    this.toggleBtn.setAttribute("aria-expanded", "false");
    this.toggleBtn.setAttribute("aria-controls", "comparison-tray");

    this.toggleLabelEl = document.createElement("span");
    this.toggleLabelEl.className = "comparison-toggle__label";
    this.toggleLabelEl.textContent = `Compare (0/${MAX_COMPARED_HEXES})`;

    this.toggleChevronEl = document.createElement("span");
    this.toggleChevronEl.className = "comparison-toggle__chevron";
    this.toggleChevronEl.setAttribute("aria-hidden", "true");
    this.toggleChevronEl.textContent = "\u25b4";

    this.toggleBtn.append(this.toggleLabelEl, this.toggleChevronEl);
    this.toggleBtn.addEventListener("click", () => {
      if (!this.view) return;
      this.handlers.onToggleOpen(!this.view.open);
    });

    this.trayEl = document.createElement("section");
    this.trayEl.id = "comparison-tray";
    this.trayEl.className = "comparison-tray";
    this.trayEl.setAttribute("aria-label", "Area comparison");
    this.trayEl.hidden = true;

    this.handleBar = document.createElement("div");
    this.handleBar.className = "sheet-handle comparison-tray__handle";
    this.handleBar.setAttribute("aria-hidden", "true");
    const handlePill = document.createElement("span");
    handlePill.className = "mobile-handle";
    this.handleBar.append(handlePill);

    const header = document.createElement("header");
    header.className = "comparison-tray__header";

    const heading = document.createElement("div");
    heading.className = "comparison-tray__heading";

    const title = document.createElement("h2");
    title.className = "comparison-tray__title";
    title.textContent = "Area comparison";

    this.subtitleEl = document.createElement("p");
    this.subtitleEl.className = "comparison-tray__subtitle";

    heading.append(title, this.subtitleEl);

    const actions = document.createElement("div");
    actions.className = "comparison-tray__actions";

    this.clearBtn = document.createElement("button");
    this.clearBtn.type = "button";
    this.clearBtn.className = "comparison-tray__clear";
    this.clearBtn.textContent = "Clear all";
    this.clearBtn.addEventListener("click", () => {
      this.handlers.onClearAll();
    });

    this.closeBtn = document.createElement("button");
    this.closeBtn.type = "button";
    this.closeBtn.className = "comparison-tray__close";
    this.closeBtn.setAttribute("aria-label", "Collapse area comparison");
    this.closeBtn.textContent = "\u00d7";
    this.closeBtn.addEventListener("click", () => {
      this.handlers.onToggleOpen(false);
      if (!this.root.hidden) {
        this.toggleBtn.focus();
      }
    });

    actions.append(this.clearBtn, this.closeBtn);
    header.append(heading, actions);

    this.tableWrapEl = document.createElement("div");
    this.tableWrapEl.className = "comparison-table-wrap";

    this.trayEl.append(this.handleBar, header, this.tableWrapEl);
    this.root.replaceChildren(this.toggleBtn, this.trayEl);

    if ("PointerEvent" in window) {
      this.trayEl.addEventListener("pointerdown", this.handleTrayPointerDown);
    }

    this.onWindowKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        this.view?.open &&
        !this.root.hidden &&
        !this.trayEl.hidden &&
        getComputedStyle(this.root).display !== "none" &&
        getComputedStyle(this.trayEl).display !== "none"
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const focusInside =
          document.activeElement instanceof Node &&
          this.root.contains(document.activeElement);
        this.handlers.onToggleOpen(false);
        if (focusInside && !this.root.hidden) {
          this.toggleBtn.focus();
        }
      }
    };
    window.addEventListener("keydown", this.onWindowKeyDown);
  }

  public update(view: ComparisonPanelViewState): void {
    const focusAction = this.pendingFocus;
    this.pendingFocus = null;
    const activeEl = document.activeElement;
    const canRestoreFocus =
      focusAction !== null &&
      (activeEl === null ||
        activeEl === document.body ||
        this.root.contains(activeEl));

    this.view = view;
    const count = view.comparedHexIds.length;
    const mapPickActive = Boolean(view.mapPickActive);
    const hidden = count === 0 || mapPickActive;

    this.root.hidden = hidden;
    this.root.classList.toggle("comparison-panel--expanded", !hidden && view.open);
    this.root.classList.toggle(
      "comparison-panel--inspector-open",
      view.inspectorOpen,
    );

    if (hidden) {
      this.trayEl.hidden = true;
      this.toggleBtn.setAttribute("aria-expanded", "false");
      this.toggleChevronEl.textContent = "\u25b4";
      this.tableWrapEl.replaceChildren();
      return;
    }

    this.toggleLabelEl.textContent = `Compare (${count}/${MAX_COMPARED_HEXES})`;
    this.toggleBtn.setAttribute("aria-expanded", String(view.open));
    this.toggleChevronEl.textContent = view.open ? "\u25be" : "\u25b4";
    this.trayEl.hidden = !view.open;

    if (!view.open) {
      this.clearTrayDrag();
      if (canRestoreFocus) {
        this.toggleBtn.focus();
      }
      return;
    }

    const weekdayTrip = effectiveWeekdayTrip(view.activeMode, view.trip);
    const subtitleParts: string[] = [
      `${count} of ${MAX_COMPARED_HEXES} pinned`,
      formatRentBedroomShortLabel(view.rentBedrooms),
      weekdayTrip === "evening" ? "Weekday Evening" : "Weekday Morning",
    ];
    if (view.coupleMode) {
      subtitleParts.push("Couple overlap");
    }
    if (view.engineSource === "demo") {
      subtitleParts.push("Illustrative");
    }
    this.subtitleEl.textContent = subtitleParts.join(" \u00b7 ");

    this.renderTable(view);
    if (canRestoreFocus && focusAction) {
      this.restoreTableFocus(focusAction);
    }
  }

  private restoreTableFocus(
    focusAction:
      | { readonly kind: "remove"; readonly index: number }
      | { readonly kind: "select"; readonly hexId: string },
  ): void {
    if (focusAction.kind === "remove") {
      const removeBtns = this.tableWrapEl.querySelectorAll<HTMLButtonElement>(
        ".comparison-col__remove",
      );
      const nextBtn =
        removeBtns[Math.min(focusAction.index, removeBtns.length - 1)];
      if (nextBtn) {
        nextBtn.focus();
      } else {
        this.toggleBtn.focus();
      }
      return;
    }
    const selectBtns = this.tableWrapEl.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    );
    const matchingBtn = [...selectBtns].find(
      (btn) => btn.dataset.hexId === focusAction.hexId,
    );
    if (matchingBtn) {
      matchingBtn.focus();
    } else {
      this.toggleBtn.focus();
    }
  }

  public dispose(): void {
    this.clearTrayDrag();
    this.trayEl.removeEventListener("pointerdown", this.handleTrayPointerDown);
    window.removeEventListener("keydown", this.onWindowKeyDown);
  }

  private readonly handleTrayPointerDown = (event: PointerEvent): void => {
    if (
      (event.pointerType === "mouse" && event.button !== 0) ||
      !this.view?.open ||
      this.dragPointerId !== null ||
      window.getComputedStyle(this.handleBar).display === "none"
    ) {
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    if (
      !target ||
      target.closest("button, a, input, select, textarea") !== null ||
      (target.closest(".comparison-tray__handle") === null &&
        target.closest(".comparison-tray__header") === null)
    ) {
      return;
    }
    this.dragPointerId = event.pointerId;
    this.dragStartX = event.clientX;
    this.dragStartY = event.clientY;
    this.dragStartTime = performance.now();
    this.dragLocked = false;
    window.addEventListener("pointermove", this.handleTrayPointerMove);
    window.addEventListener("pointerup", this.handleTrayPointerUp);
    window.addEventListener("pointercancel", this.handleTrayPointerCancel);
  };

  private readonly handleTrayPointerMove = (event: PointerEvent): void => {
    if (event.pointerId !== this.dragPointerId) return;
    const dx = event.clientX - this.dragStartX;
    const dy = event.clientY - this.dragStartY;
    if (!this.dragLocked) {
      if (Math.abs(dx) >= 10 && Math.abs(dx) > Math.abs(dy)) {
        this.clearTrayDrag();
        return;
      }
      if (dy >= 6) {
        this.dragLocked = true;
        this.trayEl.classList.add("is-dragging");
      }
    }
    if (!this.dragLocked) return;
    if (dy <= 0) {
      this.clearTrayDrag();
      return;
    }
    this.trayEl.style.transform = `translateY(${Math.min(180, dy)}px)`;
  };

  private readonly handleTrayPointerUp = (event: PointerEvent): void => {
    if (event.pointerId !== this.dragPointerId) return;
    const dy = event.clientY - this.dragStartY;
    const elapsedMs = performance.now() - this.dragStartTime;
    const velocity = elapsedMs > 0 ? dy / elapsedMs : 0;
    const shouldDismiss = dy >= 56 || (dy >= 24 && velocity >= 0.35);
    this.clearTrayDrag();
    if (shouldDismiss) {
      this.handlers.onToggleOpen(false);
    }
  };

  private readonly handleTrayPointerCancel = (event: PointerEvent): void => {
    if (event.pointerId !== this.dragPointerId) return;
    this.clearTrayDrag();
  };

  private clearTrayDrag(): void {
    this.dragPointerId = null;
    this.dragLocked = false;
    window.removeEventListener("pointermove", this.handleTrayPointerMove);
    window.removeEventListener("pointerup", this.handleTrayPointerUp);
    window.removeEventListener("pointercancel", this.handleTrayPointerCancel);
    this.trayEl.classList.remove("is-dragging");
    this.trayEl.style.transform = "";
  }

  private renderTable(view: ComparisonPanelViewState): void {
    const cellMap = new Map<string, HexCommuteCell>();
    for (const cell of view.cells) {
      cellMap.set(cell.h3Index, cell);
    }

    const entries = view.comparedHexIds.map((hexId) => {
      const exp = view.comparedExplanations[hexId];
      const cell = cellMap.get(hexId);
      const name = getAreaDisplayName(hexId, exp, cell, view.loading);
      return { hexId, exp, cell, name };
    });

    const table = document.createElement("table");
    table.className = "comparison-table";
    table.style.setProperty("--comparison-cols", String(entries.length));

    // Header row with clickable station/area name + unpin button.
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");

    const cornerTh = document.createElement("th");
    cornerTh.scope = "col";
    cornerTh.className = "comparison-table__corner";
    cornerTh.textContent = "Metric";
    headRow.append(cornerTh);

    entries.forEach((entry, colIndex) => {
      const th = document.createElement("th");
      th.scope = "col";
      th.className = "comparison-col";
      if (view.selectedHexId === entry.hexId) {
        th.classList.add("is-selected");
      }

      const headWrap = document.createElement("div");
      headWrap.className = "comparison-col__head";

      const selectBtn = document.createElement("button");
      selectBtn.type = "button";
      selectBtn.className = "comparison-col__select";
      selectBtn.dataset.hexId = entry.hexId;
      selectBtn.textContent = entry.name;
      selectBtn.title = `Inspect ${entry.name}`;
      if (view.selectedHexId === entry.hexId) {
        selectBtn.classList.add("is-selected");
        selectBtn.setAttribute("aria-current", "true");
      }
      selectBtn.addEventListener("click", () => {
        if (document.activeElement === selectBtn) {
          this.pendingFocus = { kind: "select", hexId: entry.hexId };
        }
        this.handlers.onSelectHex(entry.hexId);
      });

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "comparison-col__remove";
      removeBtn.setAttribute("aria-label", `Remove ${entry.name} from comparison`);
      removeBtn.textContent = "\u00d7";
      removeBtn.addEventListener("click", () => {
        if (document.activeElement === removeBtn) {
          this.pendingFocus = { kind: "remove", index: colIndex };
        }
        this.handlers.onRemoveHex(entry.hexId);
      });

      headWrap.append(selectBtn, removeBtn);
      th.append(headWrap);
      headRow.append(th);
    });

    thead.append(headRow);
    table.append(thead);

    const tbody = document.createElement("tbody");
    const missingLabel = view.loading ? "\u2026" : "Unavailable";

    // 1. Commute rows: Scheduled, P50, P90, Sat late.
    for (const mode of RELIABILITY_MODES) {
      const tr = document.createElement("tr");
      tr.dataset.metric = mode;
      if (mode === "p90") {
        tr.classList.add("comparison-row--p90");
      }
      if (mode === view.activeMode) {
        tr.classList.add("is-active-horizon");
      }

      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      labelTh.textContent = formatReliabilityLabel(mode, view.times);
      tr.append(labelTh);

      const values = entries.map(({ exp, cell }) => {
        const source = exp ?? cell;
        return source ? getModeMinutes(source, mode) : null;
      });
      const bestMin = findBestMin(values);

      entries.forEach(({ exp, cell }, index) => {
        const td = document.createElement("td");
        td.className = "comparison-cell";
        const source = exp ?? cell;
        const val = values[index] ?? null;

        const main = document.createElement("span");
        main.className = "comparison-cell__value";
        if (!source) {
          main.textContent = missingLabel;
          main.classList.add("is-muted");
        } else {
          main.textContent = formatCommuteMinutes(val);
          if (val === null) {
            main.classList.add("is-muted");
          } else if (bestMin !== null && val === bestMin) {
            td.classList.add("is-best");
          }
        }
        td.append(main);

        if (view.coupleMode && mode === view.activeMode) {
          const hasCellPins =
            cell !== undefined &&
            (cell.pinAMins !== undefined || cell.pinBMins !== undefined);
          if (hasCellPins) {
            const sub = document.createElement("span");
            sub.className = "comparison-cell__sub comparison-cell__couple";
            sub.textContent = `Pin A ${formatCompactMinutes(cell.pinAMins ?? null)} / Pin B ${formatCompactMinutes(cell.pinBMins ?? null)}`;
            sub.title = `${view.pinALabel}: ${formatCommuteMinutes(cell.pinAMins ?? null)} / ${view.pinBLabel}: ${formatCommuteMinutes(cell.pinBMins ?? null)}`;
            td.append(sub);
          } else if (exp && (exp.pinAStationName || exp.pinBStationName)) {
            const sub = document.createElement("span");
            sub.className = "comparison-cell__sub comparison-cell__couple";
            const pinADirectWalk = isDirectWalkOnly(
              exp.legs,
              exp.pinAWalkMins,
              exp.directWalkMins,
            );
            const pinBDirectWalk =
              exp.pinBLegs !== undefined &&
              isDirectWalkOnly(
                exp.pinBLegs,
                exp.pinBWalkMins,
                exp.pinBDirectWalkMins,
              );
            if (pinADirectWalk || pinBDirectWalk) {
              const aPart =
                exp.pinAWalkMins === undefined
                  ? "\u2014"
                  : pinADirectWalk
                    ? `${exp.pinAWalkMins}m direct walk`
                    : `${exp.pinAWalkMins}m access`;
              const bPart =
                exp.pinBWalkMins === undefined
                  ? "\u2014"
                  : pinBDirectWalk
                    ? `${exp.pinBWalkMins}m direct walk`
                    : `${exp.pinBWalkMins}m access`;
              sub.textContent = `Pin A ${aPart} / Pin B ${bPart}`;
            } else {
              const aWalk =
                exp.pinAWalkMins !== undefined
                  ? `${exp.pinAWalkMins}m`
                  : "\u2014";
              const bWalk =
                exp.pinBWalkMins !== undefined
                  ? `${exp.pinBWalkMins}m`
                  : "\u2014";
              sub.textContent = `Pin A ${aWalk} / Pin B ${bWalk} access`;
            }
            sub.title = `Pin A (${view.pinALabel}): ${exp.pinAStationName ?? "No route"} / Pin B (${view.pinBLabel}): ${exp.pinBStationName ?? "No route"}`;
            td.append(sub);
          }
        }

        tr.append(td);
      });

      tbody.append(tr);
    }

    // 2. Housing rows: Active bedroom-band Median Rent + Median Sold Price.
    {
      const tr = document.createElement("tr");
      tr.dataset.metric = "rent";
      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      labelTh.textContent = `${formatRentBedroomMetricLabel(view.rentBedrooms)} Rent`;
      tr.append(labelTh);

      const rents = entries.map(({ exp, cell }) => {
        const source = exp ?? cell;
        if (!source) return null;
        const rent = getRentForBand(source, view.rentBedrooms);
        return Number.isFinite(rent) && rent > 0 ? rent : null;
      });
      const bestRent = findBestMin(rents);

      entries.forEach(({ exp, cell }, index) => {
        const td = document.createElement("td");
        td.className = "comparison-cell";
        const source = exp ?? cell;
        const rent = rents[index] ?? null;

        const main = document.createElement("span");
        main.className = "comparison-cell__value";
        if (!source) {
          main.textContent = missingLabel;
          main.classList.add("is-muted");
        } else if (rent === null) {
          main.textContent = "No data";
          main.classList.add("is-muted");
        } else {
          main.textContent = formatHousing(rent, "/mo");
          if (bestRent !== null && rent === bestRent) {
            td.classList.add("is-best");
          }
        }
        td.append(main);
        tr.append(td);
      });

      tbody.append(tr);
    }

    {
      const tr = document.createElement("tr");
      tr.dataset.metric = "price";
      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      labelTh.textContent = "Sold Price";
      tr.append(labelTh);

      const prices = entries.map(({ exp, cell }) => {
        const src = exp ?? cell;
        return src &&
          Number.isFinite(src.medianPriceKGbp) &&
          src.medianPriceKGbp > 0
          ? src.medianPriceKGbp
          : null;
      });
      const bestPrice = findBestMin(prices);

      entries.forEach(({ exp, cell }, index) => {
        const td = document.createElement("td");
        td.className = "comparison-cell";
        const source = exp ?? cell;
        const price = prices[index] ?? null;

        const main = document.createElement("span");
        main.className = "comparison-cell__value";
        if (!source) {
          main.textContent = missingLabel;
          main.classList.add("is-muted");
        } else if (price === null) {
          main.textContent = "No data";
          main.classList.add("is-muted");
        } else {
          main.textContent = formatHousing(price, "k");
          if (bestPrice !== null && price === bestPrice) {
            td.classList.add("is-best");
          }
        }
        td.append(main);

        if (
          exp &&
          Number.isFinite(exp.medianPriceKGbp) &&
          exp.medianPriceKGbp > 0 &&
          exp.priceSalesCount !== undefined &&
          Number.isInteger(exp.priceSalesCount) &&
          exp.priceSalesCount > 0
        ) {
          const sub = document.createElement("span");
          sub.className = "comparison-cell__sub";
          sub.textContent =
            exp.priceSalesCount === 1
              ? "1 sale"
              : `${exp.priceSalesCount.toLocaleString("en-GB")} sales`;
          td.append(sub);
        }

        tr.append(td);
      });

      tbody.append(tr);
    }

    // 3. Crime row: shown when any pinned area has crime data.
    const hasAnyCrime = entries.some(({ exp }) => exp?.crime !== undefined);
    if (hasAnyCrime) {
      const tr = document.createElement("tr");
      tr.dataset.metric = "crime";
      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      labelTh.textContent = "Crime / 1k";
      tr.append(labelTh);

      const crimeRates = entries.map(({ exp }) =>
        exp?.crime ? exp.crime.residentialRatePer1k : null,
      );
      const bestCrime = findBestMin(crimeRates);

      entries.forEach(({ exp, cell }, index) => {
        const td = document.createElement("td");
        td.className = "comparison-cell";
        const crime = exp?.crime;
        const rate = crimeRates[index] ?? null;

        const main = document.createElement("span");
        main.className = "comparison-cell__value";
        if (!exp) {
          main.textContent = cell !== undefined || view.loading ? "\u2026" : "Unavailable";
          main.classList.add("is-muted");
        } else if (!crime || rate === null) {
          main.textContent = "No data";
          main.classList.add("is-muted");
        } else {
          main.textContent = `${crime.residentialRatePer1k.toFixed(1)} / 1k`;
          if (bestCrime !== null && rate === bestCrime) {
            td.classList.add("is-best");
          }
        }
        td.append(main);

        if (crime) {
          const metaRow = document.createElement("span");
          metaRow.className = "comparison-cell__sub comparison-crime-meta";
          if (crime.percentileRank >= 1 && crime.percentileRank <= 100) {
            const pct = document.createElement("span");
            pct.textContent = `${formatOrdinal(crime.percentileRank)} pct`;
            metaRow.append(pct);
          }
          if (crime.highFootfall) {
            const badge = document.createElement("span");
            badge.className = "comparison-footfall-tag";
            badge.textContent = "Commercial";
            badge.title =
              "High-footfall area - resident-based rate may appear elevated";
            metaRow.append(badge);
          }
          if (metaRow.childElementCount > 0) {
            td.append(metaRow);
          }
        }

        tr.append(td);
      });

      tbody.append(tr);
    }

    // 4. Access & Modes row.
    {
      const tr = document.createElement("tr");
      tr.dataset.metric = "access";
      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      labelTh.textContent = "Access & Modes";
      tr.append(labelTh);

      const accessColumns = entries.map(({ exp, cell }) =>
        resolveColumnAccess(exp, cell, view.coupleMode, view.loading),
      );
      const bestAccess = findBestMin(
        accessColumns.map((col) => col.comparableMins),
      );

      for (const col of accessColumns) {
        const td = document.createElement("td");
        td.className = "comparison-cell comparison-cell--access";

        const accessText = document.createElement("span");
        accessText.className = "comparison-cell__value comparison-access-text";
        accessText.textContent = col.text;
        if (col.muted) {
          accessText.classList.add("is-muted");
        } else if (bestAccess !== null && col.comparableMins === bestAccess) {
          td.classList.add("is-best");
        }
        td.append(accessText);

        if (col.pills.length > 0) {
          const pillsWrap = document.createElement("div");
          pillsWrap.className = "comparison-modes";
          const visible = col.pills.slice(0, MAX_VISIBLE_MODE_PILLS);
          for (const pill of visible) {
            const tag = document.createElement("span");
            tag.className = pill.className;
            tag.textContent = pill.label;
            pillsWrap.append(tag);
          }
          if (col.pills.length > MAX_VISIBLE_MODE_PILLS) {
            const more = document.createElement("span");
            more.className = "comparison-modes__more";
            more.textContent = `+${col.pills.length - MAX_VISIBLE_MODE_PILLS}`;
            pillsWrap.append(more);
          }
          td.append(pillsWrap);
        }

        tr.append(td);
      }

      tbody.append(tr);
    }

    table.append(tbody);
    this.tableWrapEl.replaceChildren(table);
  }
}
