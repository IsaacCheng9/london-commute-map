import { tidyAreaName } from "./areaName";
import { crowdingNote, fillCrowdingCell } from "./crowding";
import { describeTrips, explain, hints, notes, costNote, airReading, tripsStatusText } from "./figureInfo";
import { floodNote, floodReading, noiseNote, noiseReading } from "./noiseFlood";
import { MAX_COMPARED_HEXES } from "../state/appState";
import { QUICK_TRIP_PRESETS } from "../worker/quickTripPresets";
import { foldGroups, startGroup } from "./comparisonGroups";
import { fillFrequencyCell } from "./trainFrequency";
import {
  RELIABILITY_MODES,
  SATURDAY_HOME_LABEL,
  formatQuickTripLabel,
  formatClockMins,
  formatCommuteMins,
  formatReliabilityLabel,
  formatRentBedroomMetricLabel,
  formatRentBedroomShortLabel,
  formatSaturdayHome,
  getModeMinutes,
  getMonthlyCouncilTaxGbp,
  getQuickTripMins,
  getRentForBand,
  isHomebound,
  type CommuteTimes,
  type EngineSource,
  type HexCommuteCell,
  type HexExplanation,
  type LastTrain,
  type NearestPlaces,
  type PinInput,
  type QuickTripPlaceTime,
  type ReliabilityMode,
  type RentBedroomBand,
  type ResolvedAccessMode,
  type RouteLeg,
  type SchoolKey,
  type TransitMode,
  type WeekdayTrip,
} from "../worker/types";
import { getHomeHex } from "../state/currentHome";
import { getCouncilTaxGbp } from "../state/councilTax";
import type { Flat } from "../state/flats";
import {
  buildFlatLine,
  describeFlatRent,
  describeFlatSize,
  describeTaxBand,
  getHost,
  nameTaxBand,
} from "./flatColumn";
import { describeHome, type HomeView } from "./homeComparison";
import { formatHousing, formatRentTrend } from "./housing";
import {
  formatCrimeRank,
  getTubeLineSlug,
  type TubeLineSlug,
} from "./inspectorCard";
import { isDirectWalkOnly } from "./journeys";
import {
  DEFAULT_PARKING_GBP,
  formatHomeZone,
  formatMonthlyGbp,
  getMonthlyTotal,
  getTravelCost,
} from "./monthlyCost";
import { buildPropertyLinks } from "./propertyLinks";
import { DEFAULT_OFFICE_DAYS } from "./officeDays";
import { DEFAULT_RAILCARD, type Railcard } from "./railcard";
import { roundLastTrain } from "./lastTrainLine";
import { formatPlaceMins, placeFigure, showPlaces } from "./placeFigure";
import { describeSchool, type SchoolTrigger } from "./schoolOptions";
import {
  attachSheetSwipeDismiss,
  createSheetHandle,
  type SheetSwipeDismissHandle,
} from "./sheetSwipe";
import {
  formatTravelOptions,
  formatUnusualOptions,
  type TravelMenus,
  type TravelOptions,
} from "./travelMenus";

export interface ComparisonPanelHandlers {
  readonly onSelectHex: (h3Index: string) => void;
  readonly onRemoveHex: (h3Index: string) => void;
  readonly onEditFlat?: (flat: Flat) => void;
  /** Take a flat off the comparison, without deleting it. */
  readonly onRemoveFlat?: (flat: Flat) => void;
  readonly onClearAll: () => void;
  readonly onToggleOpen: (open: boolean) => void;
  /** Called after returning to the map, which may have changed size. */
  readonly onExitFullScreen?: () => void;
  /** Optional hook to restore focus (e.g. mobile chip); returns true if handled. */
  readonly onRestoreFocus?: () => boolean;
  readonly schoolTrigger?: SchoolTrigger;
  readonly travelMenus?: TravelMenus;
  readonly getPlaces?: (h3Index: string) => NearestPlaces | undefined;
  readonly getLastTrain?: (h3Index: string) => LastTrain | undefined;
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
  readonly maxRentGbp: number;
  readonly coupleMode: boolean;
  readonly pinALabel: string;
  readonly pinBLabel: string;
  readonly selectedHexId: string | null;
  readonly inspectorOpen: boolean;
  /** Whether closing this tray brings back area details it now covers. */
  readonly detailsBehind?: boolean;
  readonly mapPickActive?: boolean;
  readonly loading: boolean;
  readonly engineSource: EngineSource;
  /** The only rows that changed, so that the rest can stay in place. */
  readonly only?: "home" | "last-train" | "quickTrips";
  readonly quickTripPlaces?: readonly PinInput[];
  readonly schoolKey?: SchoolKey;
  readonly officeDays?: number;
  readonly railcard?: Railcard;
  readonly parkingGbp?: number;
  readonly homeView?: HomeView;
  /** Saved flats to show in columns of their own, before the areas. */
  readonly flats?: readonly Flat[];
  /** Areas whose details could not be worked out. */
  readonly failedHexIds?: readonly string[];
}

export interface ComparisonModePill {
  readonly key: string;
  readonly label: string;
  readonly className: string;
}

interface CostCell {
  readonly text: string;
  readonly sub?: string;
  /** Amount to rank, or null when it should not be compared. */
  readonly rank: number | null;
}

const MAX_VISIBLE_MODE_PILLS = 3;
/** The most columns that fit without scrolling sideways. */
const MAX_FITTED_COLUMNS = 3;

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
  tram: "Tram",
  river_bus: "River",
};

function formatCompactMinutes(value: number | null): string {
  return value === null ? "\u2014" : `${value}m`;
}

function formatAmenitySlot(value: number | null | undefined): string {
  return value === undefined ? "\u2014" : formatPlaceMins(value);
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
  return `${walkMins}m ${accessMode ?? "walk"}`;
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
      return {
        text: `${cell.walkMins}m ${cell.accessMode ?? "walk"}`,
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

  return {
    text: `${exp.walkMins}m ${exp.accessMode ?? "walk"}`,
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
    return tidyAreaName(name);
  }
  if (exp) {
    return "No route";
  }
  return loading ? "Loading..." : hexId.slice(0, 9);
}

/** Count the columns, with their limit while they are only areas. */
export function formatCompareLabel(areas: number, flats: number): string {
  return flats === 0
    ? `Compare (${areas}/${MAX_COMPARED_HEXES})`
    : `Compare (${areas + flats})`;
}

/**
 * Collapsible floating area comparison tray comparing up to 3 pinned H3
 * hexagons, and saved flats, side by side across commute horizons, housing,
 * crime, and access.
 */
export class ComparisonPanel {
  private readonly root: HTMLElement;
  private readonly handlers: ComparisonPanelHandlers;
  private readonly toggleBtn: HTMLButtonElement;
  private readonly toggleLabelEl: HTMLSpanElement;
  private readonly toggleChevronEl: HTMLSpanElement;
  private readonly trayEl: HTMLElement;
  private readonly subtitleEl: HTMLParagraphElement;
  private readonly fullBtn: HTMLButtonElement;
  private readonly clearBtn: HTMLButtonElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly tableWrapEl: HTMLDivElement;
  private readonly handleBar: HTMLButtonElement;
  private readonly sheetSwipe: SheetSwipeDismissHandle;

  private fullScreen = false;
  private view: ComparisonPanelViewState | null = null;
  private infoFocus: { metric?: string; open?: boolean; top: number } | undefined;
  private readonly forgetInfoFocus = () => { this.infoFocus = undefined; };
  private pendingFocus:
    | { readonly kind: "remove"; readonly index: number }
    | { readonly kind: "select"; readonly id: string }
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
    this.toggleLabelEl.textContent = formatCompareLabel(0, 0);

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

    this.handleBar = createSheetHandle("sheet-handle comparison-tray__handle");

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

    this.fullBtn = document.createElement("button");
    this.fullBtn.type = "button";
    this.fullBtn.className = "comparison-tray__full";
    this.fullBtn.textContent = "Full screen";
    this.fullBtn.addEventListener("click", () => {
      if (this.fullScreen) this.exitFullScreen();
      else this.setFullScreen(true);
    });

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
    this.closeBtn.addEventListener("click", () => {
      this.handlers.onToggleOpen(false);
      if (!this.root.hidden) {
        this.focusToggle();
      }
    });

    actions.append(this.fullBtn, this.clearBtn, this.closeBtn);
    header.append(heading, actions);

    this.tableWrapEl = document.createElement("div");
    this.tableWrapEl.className = "comparison-table-wrap";

    this.trayEl.append(this.handleBar, header, this.tableWrapEl);
    this.root.replaceChildren(this.toggleBtn, this.trayEl);

    this.sheetSwipe = attachSheetSwipeDismiss({
      sheetEl: this.trayEl,
      handleEl: this.handleBar,
      headerSelector: ".comparison-tray__handle, .comparison-tray__header",
      isActive: () =>
        Boolean(this.view?.open) &&
        !this.root.hidden &&
        !this.trayEl.hidden,
      onDismiss: () => {
        const active = document.activeElement;
        const focusInside =
          active instanceof Node && this.root.contains(active);
        this.handlers.onToggleOpen(false);
        if (focusInside && !this.root.hidden) {
          this.focusToggle();
        }
      },
    });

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
        if (this.fullScreen) {
          this.exitFullScreen();
          return;
        }
        const focusInside =
          document.activeElement instanceof Node &&
          this.root.contains(document.activeElement);
        this.handlers.onToggleOpen(false);
        if (focusInside && !this.root.hidden) {
          this.focusToggle();
        }
      }
    };
    window.addEventListener("keydown", this.onWindowKeyDown);
    // A press elsewhere dismisses an explanation that is waiting to return.
    window.addEventListener("pointerdown", this.forgetInfoFocus, true);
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
    const areas = view.comparedHexIds.length;
    const flats = view.flats?.length ?? 0;
    const count = areas + flats;
    const mapPickActive = Boolean(view.mapPickActive);
    const hidden = count === 0 || mapPickActive;
    if (hidden || !view.open) {
      this.forgetInfoFocus();
      this.setFullScreen(false);
    }

    this.root.hidden = hidden;
    this.root.classList.toggle("comparison-panel--expanded", !hidden && view.open);
    this.root.classList.toggle(
      "comparison-panel--inspector-open",
      view.inspectorOpen,
    );

    if (hidden) {
      this.sheetSwipe.reset();
      this.trayEl.hidden = true;
      this.toggleBtn.setAttribute("aria-expanded", "false");
      this.toggleChevronEl.textContent = "\u25b4";
      this.tableWrapEl.replaceChildren();
      return;
    }

    const back = view.detailsBehind === true;
    this.closeBtn.classList.toggle("comparison-tray__close--back", back);
    this.closeBtn.textContent = back ? "Back to details" : "\u00d7";
    this.closeBtn.setAttribute(
      "aria-label",
      back ? "Back to details" : "Collapse area comparison",
    );

    this.toggleLabelEl.textContent = formatCompareLabel(areas, flats);
    this.toggleBtn.setAttribute("aria-expanded", String(view.open));
    this.toggleChevronEl.textContent = view.open ? "\u25be" : "\u25b4";
    this.trayEl.hidden = !view.open;

    if (!view.open) {
      this.sheetSwipe.reset();
      if (canRestoreFocus) {
        this.focusToggle();
      }
      return;
    }

    const subtitleParts: string[] = [
      ...(flats ? [`${flats} ${flats === 1 ? "flat" : "flats"}`] : []),
      ...(areas && flats ? [`${areas} of ${MAX_COMPARED_HEXES} areas`] : []),
      formatRentBedroomShortLabel(view.rentBedrooms),
      view.trip === "evening" ? "Weekday Evening" : "Weekday Morning",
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

  /**
   * Fill the window, or go back. This is a layout, because iPhones don't let
   * a page use the browser's own full screen.
   */
  private setFullScreen(on: boolean): void {
    if (on === this.fullScreen) return;
    this.fullScreen = on;
    this.root.classList.toggle("comparison-panel--full", on);
    this.fullBtn.textContent = on ? "Exit full screen" : "Full screen";
    // Keep focus and screen readers off everything this now covers. Notes and
    // menus still work, as they open outside the app's own element.
    for (const other of this.root.parentElement?.children ?? []) {
      if (other !== this.root) other.toggleAttribute("inert", on);
    }
  }

  private exitFullScreen(): void {
    this.setFullScreen(false);
    this.fullBtn.focus({ preventScroll: true });
    this.handlers.onExitFullScreen?.();
  }

  private restoreTableFocus(
    focusAction:
      | { readonly kind: "remove"; readonly index: number }
      | { readonly kind: "select"; readonly id: string },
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
        this.focusToggle();
      }
      return;
    }
    const selectBtns = this.tableWrapEl.querySelectorAll<HTMLButtonElement>(
      ".comparison-col__select",
    );
    const matchingBtn = [...selectBtns].find(({ id }) => id === focusAction.id);
    if (matchingBtn) {
      matchingBtn.focus();
    } else {
      this.focusToggle();
    }
  }

  private focusToggle(): void {
    if (this.handlers.onRestoreFocus?.()) {
      return;
    }
    this.toggleBtn.focus();
  }

  public dispose(): void {
    this.setFullScreen(false);
    this.sheetSwipe.destroy();
    window.removeEventListener("keydown", this.onWindowKeyDown);
    window.removeEventListener("pointerdown", this.forgetInfoFocus, true);
  }

  /** Build a row of values, highlighting the lowest and muting gaps. */
  private buildCostRow(
    view: ComparisonPanelViewState,
    entries: readonly {
      readonly exp?: HexExplanation;
      readonly cell?: HexCommuteCell;
    }[],
    metric: string,
    label: string,
    values: readonly (CostCell | null)[],
    emptyLabel = "\u2014",
  ): HTMLTableRowElement {
    const tr = document.createElement("tr");
    tr.dataset.metric = metric;
    const labelTh = document.createElement("th");
    labelTh.scope = "row";
    labelTh.className = "comparison-table__label";
    labelTh.textContent = label;
    tr.append(labelTh);

    const best = findBestMin(values.map((value) => value?.rank ?? null));
    entries.forEach(({ exp, cell }, index) => {
      const value = values[index] ?? null;
      const pendingLabel =
        cell !== undefined || view.loading ? "\u2026" : "Unavailable";
      const td = document.createElement("td");
      td.className = "comparison-cell";
      td.classList.toggle("is-best", best !== null && value?.rank === best);
      const main = document.createElement("span");
      main.className = "comparison-cell__value";
      main.classList.toggle("is-muted", value === null);
      main.textContent = value?.text ?? (exp ? emptyLabel : pendingLabel);
      td.append(main);
      if (value?.sub) {
        const sub = document.createElement("span");
        sub.className = "comparison-cell__sub";
        sub.textContent = value.sub;
        td.append(sub);
      }
      tr.append(td);
    });
    return tr;
  }

  /** Name the places behind the walking times, once their names have loaded. */
  public showPlaces(): void {
    for (const cell of this.tableWrapEl.querySelectorAll<HTMLElement>(
      ".comparison-cell__value[data-hex-id]",
    )) {
      showPlaces(cell, this.handlers.getPlaces?.(cell.dataset.hexId!));
    }
  }

  private renderTable(view: ComparisonPanelViewState): void {
    // Keep the current rows, buttons included, when only quick trips or home
    // change. `swaps` names the rows to replace whole.
    const access = view.only === "quickTrips"
      ? this.tableWrapEl.querySelector('[data-metric="access"]')
      : null;
    const swaps = view.only && view.only !== "quickTrips" ? [view.only] : [];
    const keepRows = access !== null || swaps.length > 0;
    let focusedButton: HTMLElement | undefined;
    const cellMap = new Map<string, HexCommuteCell>();
    for (const cell of view.cells) {
      cellMap.set(cell.h3Index, cell);
    }

    const columns = [
      ...(view.flats ?? []).map((flat) => ({ flat, hexId: getHomeHex(flat) })),
      ...view.comparedHexIds.map((hexId) => ({ flat: undefined, hexId })),
    ];
    const entries = columns.map(({ flat, hexId }) => {
      const areaExp = view.comparedExplanations[hexId];
      const areaCell = view.failedHexIds?.includes(hexId)
        ? undefined
        : cellMap.get(hexId);
      // Give a flat all that is known about its area, with its own costs.
      const own = flat && {
        flatRentGbp: flat.rentGbp,
        flatTaxBand: flat.councilTaxBand,
      };
      const exp = areaExp && { ...areaExp, ...own };
      const cell = areaCell && { ...areaCell, ...own };
      const area = getAreaDisplayName(hexId, exp, cell, view.loading);
      const name = flat?.name ?? area;
      // Off the map, only what the user typed is known.
      const place = exp || cell || view.loading ? area : "Commute not known";
      const typical = areaExp ?? areaCell;
      return { hexId, exp, cell, name, flat, place, typical };
    });

    const table = document.createElement("table");
    table.className = "comparison-table";
    table.style.setProperty("--comparison-cols", String(entries.length));
    table.classList.toggle(
      "comparison-table--wide",
      entries.length > MAX_FITTED_COLUMNS,
    );

    // Header row with clickable station/area name + unpin button.
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");

    const cornerTh = document.createElement("th");
    cornerTh.scope = "col";
    cornerTh.className = "comparison-table__corner";
    headRow.dataset.metric = "times";
    cornerTh.textContent = "Commute";
    explain(cornerTh, notes.times);
    headRow.append(cornerTh);

    entries.forEach((entry, colIndex) => {
      const th = document.createElement("th");
      th.scope = "col";
      th.className = "comparison-col";
      if (view.selectedHexId === entry.hexId) {
        th.classList.add("is-selected");
      }

      // Say which column it is if another has the same name.
      const repeated = entries.filter(({ name }) => name === entry.name)[1];
      const label = repeated
        ? `${entry.name} (${colIndex + 1} of ${entries.length})`
        : entry.name;
      const id = entry.flat?.id ?? entry.hexId;

      const headWrap = document.createElement("div");
      headWrap.className = "comparison-col__head";
      headWrap.dataset.name = entry.name;

      const selectBtn = document.createElement("button");
      selectBtn.type = "button";
      selectBtn.className = "comparison-col__select";
      selectBtn.dataset.hexId = entry.hexId;
      selectBtn.id = `column-select-${id}`;
      const nameEl = document.createElement("span");
      nameEl.textContent = entry.name;
      selectBtn.append(nameEl);
      selectBtn.title = `Inspect ${label}`;
      if (repeated) selectBtn.setAttribute("aria-label", label);
      if (view.selectedHexId === entry.hexId) {
        selectBtn.classList.add("is-selected");
        selectBtn.setAttribute("aria-current", "true");
      }
      selectBtn.disabled = !entry.typical && !view.loading;
      selectBtn.addEventListener("click", () => {
        if (document.activeElement === selectBtn) {
          this.pendingFocus = { kind: "select", id: selectBtn.id };
        }
        this.setFullScreen(false);
        this.handlers.onSelectHex(entry.hexId);
      });

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "comparison-col__remove";
      removeBtn.id = `column-remove-${id}`;
      removeBtn.setAttribute("aria-label", `Remove ${label} from comparison`);
      removeBtn.textContent = "\u00d7";
      removeBtn.addEventListener("click", () => {
        if (document.activeElement === removeBtn) {
          this.pendingFocus = { kind: "remove", index: colIndex };
        }
        if (entry.flat) this.handlers.onRemoveFlat?.(entry.flat);
        else this.handlers.onRemoveHex(entry.hexId);
      });

      headWrap.append(selectBtn, removeBtn);
      th.append(headWrap);
      if (entry.flat) {
        const { flat, place } = entry;
        removeBtn.title = "Take this flat off the comparison. It stays saved.";
        th.append(
          buildFlatLine(flat, place, label, () => this.handlers.onEditFlat?.(flat)),
        );
      }
      headRow.append(th);
    });

    thead.append(headRow);
    table.append(thead);

    let tbody = table.createTBody();
    const missingLabel = view.loading ? "\u2026" : "Unavailable";

    // 1. Commute rows: Scheduled, P50, P90.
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
      labelTh.textContent = formatReliabilityLabel(mode);
      // Scheduled explains itself, and its hint would wrap on phones.
      if (mode === "p50" || mode === "p90") labelTh.dataset.hint = hints[mode];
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
          main.textContent = formatCommuteMins(val, source.scheduledMins);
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
            sub.title = `${view.pinALabel}: ${formatCommuteMins(cell.pinAMins)} / ${view.pinBLabel}: ${formatCommuteMins(cell.pinBMins)}`;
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

    const commuteBody = tbody;
    const journeyBody = startGroup(table, "Journey", entries.length);
    tbody = journeyBody;
    if (view.engineSource !== "demo") {
      const none = entries.map(() => null);
      if (entries.some(({ exp }) => exp?.ridesRequest)) {
        const tr = this.buildCostRow(
          view,
          entries,
          "frequency",
          "How often",
          none,
          "\u2026",
        );
        explain(tr.querySelector("th")!, notes.frequency);
        tr.querySelectorAll("td").forEach((cell, index) => {
          const exp = entries[index]?.exp;
          if (exp) fillFrequencyCell(cell, exp);
        });
        tbody.append(tr);
      }
      const tr = this.buildCostRow(
        view,
        entries,
        "crowding",
        "How busy",
        none,
        "\u2026",
      );
      explain(tr.querySelector("th")!, crowdingNote);
      tr.querySelectorAll("td").forEach((cell, index) => {
        const exp = entries[index]?.exp;
        if (exp) fillCrowdingCell(cell, exp);
      });
      tbody.append(tr);
    }

    const travelOptions: TravelOptions = {
      officeDays: view.officeDays ?? DEFAULT_OFFICE_DAYS,
      railcard: view.railcard ?? DEFAULT_RAILCARD,
      parkingGbp: view.parkingGbp ?? DEFAULT_PARKING_GBP,
    };
    const routeOptions = {
      ...travelOptions,
      times: view.times,
      homebound: isHomebound(view.trip),
    };
    const { homeView } = view;
    if (homeView?.home) {
      const values = entries.map(({ exp }) => {
        const result =
          exp &&
          describeHome(exp, homeView, {
            mode: view.activeMode,
            rentBedrooms: view.rentBedrooms,
            twoWorkplaces: view.coupleMode,
            travel: routeOptions,
          });
        return result ? { ...result, rank: null } : null;
      });
      const typical = values.some((value) => value?.typical);
      commuteBody.append(
        this.buildCostRow(
          view,
          entries,
          "home",
          `Compared with home${typical ? " (its typical costs)" : ""}`,
          values,
        ),
      );
    }

    // 2. Housing rows: Active bedroom-band Median Rent + Est. total + Travel + Zone + Council Tax + Median Sold Price.
    const hasRentTrend = entries.some(
      ({ exp }) => exp?.neighbourhood?.boroughRentTrend !== undefined,
    );
    const hasRailcard = (view.railcard ?? DEFAULT_RAILCARD) !== DEFAULT_RAILCARD;
    const costBody = startGroup(
      table,
      "Monthly cost",
      entries.length,
      costNote(hasRentTrend, hasRailcard),
    );
    tbody = costBody;
    const rents = entries.map(({ exp, cell, flat }) => {
      if (flat) return flat.rentGbp;
      const source = exp ?? cell;
      if (!source) return null;
      const rent = getRentForBand(source, view.rentBedrooms);
      return Number.isFinite(rent) && rent > 0 ? rent : null;
    });
    {
      const tr = document.createElement("tr");
      tr.dataset.metric = "rent";
      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      // Each flat names its own bedrooms.
      labelTh.textContent =
        view.comparedHexIds.length > 0
          ? `${formatRentBedroomMetricLabel(view.rentBedrooms)} Rent`
          : "Rent";
      tr.append(labelTh);

      const bestRent = findBestMin(rents);

      entries.forEach(({ exp, cell, flat, typical }, index) => {
        const td = document.createElement("td");
        td.className = "comparison-cell";
        const source = flat ?? exp ?? cell;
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
          main.textContent = formatMonthlyGbp(rent);
          if (bestRent !== null && rent === bestRent) {
            td.classList.add("is-best");
          }
        }
        td.append(main);
        if (flat) {
          const sub = document.createElement("span");
          sub.className = "comparison-cell__sub";
          sub.textContent = describeFlatRent(flat, typical);
          td.append(sub);
        }
        tr.append(td);
      });

      tbody.append(tr);
    }

    const monthlyTaxes = entries.map(({ exp }) =>
      getMonthlyCouncilTaxGbp(getCouncilTaxGbp(exp)),
    );
    const travelCosts = entries.map(({ exp }) =>
      exp ? getTravelCost(exp, view.coupleMode, routeOptions) : null,
    );
    const monthlyTotals = entries.map(({ exp }, index) =>
      getMonthlyTotal(
        rents[index] ?? 0,
        getCouncilTaxGbp(exp),
        travelCosts[index]?.gbp ?? null,
      ),
    );
    const appendRow = (
      metric: string,
      label: string,
      values: readonly (CostCell | null)[],
      emptyLabel?: string,
    ) =>
      tbody.append(
        this.buildCostRow(view, entries, metric, label, values, emptyLabel),
      );

    const sizes = entries.map(({ flat }) => flat && describeFlatSize(flat));
    if (sizes.some(Boolean)) {
      appendRow(
        "flat-size",
        "Rent per m\u00b2",
        sizes.map((size) => size ?? { text: "\u2014", rank: null }),
      );
    }
    const rentTrends = entries.map(({ exp }) => {
      const trend = exp?.neighbourhood?.boroughRentTrend;
      return trend ? formatRentTrend(trend) : null;
    });
    if (hasRentTrend) {
      const month = rentTrends.find((trend) => trend !== null)?.month;
      appendRow(
        "rent-trend",
        `Borough rents${month ? ` (to ${month})` : ""}`,
        rentTrends.map(
          (trend) =>
            trend && { text: trend.fiveYear, sub: trend.oneYear, rank: null },
        ),
        "Not available",
      );
    }

    if (monthlyTotals.some((total) => total !== null)) {
      // Totals made of different parts cannot be ranked against each other.
      const comparable =
        new Set(monthlyTotals.flatMap((total) => total?.parts ?? [])).size === 1;
      appendRow(
        "est-total",
        "Total cost",
        monthlyTotals.map(
          (total, index) =>
            total && {
              text: formatMonthlyGbp(total.gbp, travelCosts[index]?.upTo),
              // The row's name lists the parts, so only say if one is missing,
              // or which band a flat's council tax is for.
              sub:
                total.complete && !entries[index]!.flat
                  ? undefined
                  : nameTaxBand(total.parts, entries[index]!.flat),
              rank: comparable ? total.gbp : null,
            },
        ),
      );
      const totalRow = tbody.rows[tbody.rows.length - 1]!;
      totalRow.cells[0]!.dataset.hint = [
        "rent + council tax + travel",
        ...formatUnusualOptions(travelOptions),
      ].join(", ");
      costBody.rows[0]!.after(totalRow);
    }
    if (travelCosts.some((travel) => travel !== null)) {
      appendRow(
        "travel",
        `Travel${view.coupleMode ? " to both workplaces" : ""} (adult), ${formatTravelOptions(travelOptions)}`,
        travelCosts.map(
          (travel) =>
            travel && {
              text:
                travel.gbp === null
                  ? "No price"
                  : formatMonthlyGbp(travel.gbp, travel.upTo),
              sub: travel.note,
              rank: travel.gbp,
            },
        ),
      );
      // Leave the menus in the live table when this one will be thrown away.
      if (!keepRows) {
        const active = document.activeElement;
        const labelTh = tbody.lastElementChild!.querySelector("th")!;
        // Name the row without reading out every choice in the menus.
        labelTh.setAttribute("aria-label", labelTh.textContent);
        this.handlers.travelMenus?.(labelTh, travelOptions);
        // Moving the menus to the new table drops its focus.
        if (active instanceof HTMLElement && tbody.contains(active)) {
          focusedButton = active;
        }
      }
      appendRow(
        "fare-zone",
        "Home station zone",
        entries.map(({ exp }) => {
          const zone = exp ? formatHomeZone(exp) : null;
          return zone === null ? null : { text: zone, rank: null };
        }),
      );
    }
    if (monthlyTaxes.some((tax) => tax !== null)) {
      const hasFlat = entries.some(({ flat }) => flat);
      appendRow(
        "council-tax",
        // Each column names its own band once a flat may have another.
        hasFlat ? "Council tax" : "Council tax (Band D)",
        monthlyTaxes.map((tax, index) =>
          tax === null
            ? null
            : {
                text: formatMonthlyGbp(tax),
                sub: hasFlat ? describeTaxBand(entries[index]!.flat) : undefined,
                rank: tax,
              },
        ),
        "No data",
      );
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

    const hasSpeed = entries.some(
      ({ exp }) => (exp?.neighbourhood?.medianDownloadMbps ?? 0) > 0,
    );
    const hasNoise = entries.some(
      ({ exp }) => exp?.neighbourhood?.noiseDb !== undefined,
    );
    tbody = startGroup(
      table,
      "Neighbourhood",
      entries.length,
      [
        notes.amenities,
        notes.broadband + (hasSpeed ? notes.speed : ""),
        notes.no2,
        ...(hasNoise ? [noiseNote, floodNote] : []),
      ].join("\n\n"),
    );
    // 3. Crime row: shown when any pinned area has crime data.
    const hasAnyCrime = entries.some(({ exp }) => exp?.crime !== undefined);
    if (hasAnyCrime) {
      const tr = document.createElement("tr");
      tr.dataset.metric = "crime";
      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      labelTh.textContent = "Crime per 1,000 residents";
      explain(labelTh, notes.crime);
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
          main.textContent = crime.residentialRatePer1k.toFixed(1);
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
            pct.textContent = formatCrimeRank(crime.percentileRank);
            metaRow.append(pct);
          }
          if (crime.highFootfall) {
            const badge = document.createElement("span");
            badge.className = "comparison-footfall-tag";
            badge.textContent = "Busy area";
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

    // 3b. Neighbourhood rows: Park / Shop / Gym, School / GP /
    // Hospital, Gigabit / Air (NO2), Soho / Heathrow / Gatwick.
    const hasAnyAmenities = entries.some(({ exp }) => {
      const nb = exp?.neighbourhood;
      return (
        nb !== undefined &&
        (nb.parkWalkMins !== undefined ||
          nb.supermarketWalkMins !== undefined ||
          nb.gymWalkMins !== undefined)
      );
    });
    if (hasAnyAmenities) {
      const tr = document.createElement("tr");
      tr.dataset.metric = "amenities";
      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      labelTh.textContent = "Park / Shop / Gym";
      tr.append(labelTh);

      for (const { exp, cell } of entries) {
        const td = document.createElement("td");
        td.className = "comparison-cell";
        const main = document.createElement("span");
        main.className = "comparison-cell__value";
        const nb = exp?.neighbourhood;
        const hasData =
          nb !== undefined &&
          (nb.parkWalkMins !== undefined ||
            nb.supermarketWalkMins !== undefined ||
            nb.gymWalkMins !== undefined);
        if (!exp) {
          main.textContent =
            cell !== undefined || view.loading ? "\u2026" : "Unavailable";
          main.classList.add("is-muted");
        } else if (!hasData) {
          main.textContent = "\u2014";
          main.classList.add("is-muted");
        } else {
          const park = formatAmenitySlot(nb.parkWalkMins);
          const shop = formatAmenitySlot(nb.supermarketWalkMins);
          const gym = formatAmenitySlot(nb.gymWalkMins);
          main.dataset.hexId = exp.h3Index;
          main.append(
            placeFigure("park", park, `Park ${park}`),
            " / ",
            placeFigure("shop", shop, `Shop ${shop}`),
            " / ",
            placeFigure("gym", gym, `Gym ${gym}`),
          );
        }
        td.append(main);
        tr.append(td);
      }

      tbody.append(tr);
    }

    const hasAnySchoolHealth = entries.some(({ exp }) => {
      const nb = exp?.neighbourhood;
      return (
        nb !== undefined &&
        (nb.schoolWalks !== undefined ||
          nb.gpWalkMins !== undefined ||
          nb.hospitalWalkMins !== undefined)
      );
    });
    if (hasAnySchoolHealth) {
      const tr = document.createElement("tr");
      tr.dataset.metric = "school-health";
      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      const schoolWalks = entries
        .map(({ exp }) => exp?.neighbourhood?.schoolWalks)
        .find(Boolean);
      const schoolLabel =
        describeSchool(schoolWalks, view.schoolKey)?.label ?? "School";
      const school = document.createElement("span");
      school.textContent = schoolLabel;
      const button =
        schoolWalks && !keepRows
          ? this.handlers.schoolTrigger?.(schoolWalks)
          : undefined;
      // Moving the button to the new table drops its focus.
      if (button && button === document.activeElement) focusedButton = button;
      labelTh.append(school, button ?? "", " / GP / Hospital");
      // Name the row without its buttons' names.
      explain(labelTh, notes.services);
      tr.append(labelTh);

      for (const { exp, cell } of entries) {
        const td = document.createElement("td");
        td.className = "comparison-cell";
        const main = document.createElement("span");
        main.className = "comparison-cell__value";
        const nb = exp?.neighbourhood;
        const hasData =
          nb !== undefined &&
          (nb.schoolWalks !== undefined ||
            nb.gpWalkMins !== undefined ||
            nb.hospitalWalkMins !== undefined);
        if (!exp) {
          main.textContent =
            cell !== undefined || view.loading ? "\u2026" : "Unavailable";
          main.classList.add("is-muted");
        } else if (!hasData) {
          main.textContent = "\u2014";
          main.classList.add("is-muted");
        } else {
          const nearest = describeSchool(nb.schoolWalks, view.schoolKey);
          const school = nearest?.value ?? "\u2014";
          const gp = formatAmenitySlot(nb.gpWalkMins);
          const hospital = formatAmenitySlot(nb.hospitalWalkMins);
          main.dataset.hexId = exp.h3Index;
          main.append(
            placeFigure(nearest?.key, school, `${nearest?.label} ${school}`),
            " / ",
            placeFigure("gp", gp, `GP ${gp}`),
            " / ",
            placeFigure("hospital", hospital, `Hospital ${hospital}`),
          );
        }
        td.append(main);
        tr.append(td);
      }

      tbody.append(tr);
    }

    const hasAnyBroadbandAir = entries.some(({ exp }) => {
      const nb = exp?.neighbourhood;
      return (
        nb !== undefined &&
        (nb.gigabitPct !== undefined ||
          (nb.medianDownloadMbps !== undefined &&
            Number.isFinite(nb.medianDownloadMbps) &&
            nb.medianDownloadMbps > 0) ||
          (nb.no2Ugm3 !== undefined && nb.no2Ugm3 > 0))
      );
    });
    if (hasAnyBroadbandAir) {
      const tr = document.createElement("tr");
      tr.dataset.metric = "broadband-air";
      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      labelTh.textContent = "Gigabit / Air (NO\u2082)";
      tr.append(labelTh);

      for (const { exp, cell } of entries) {
        const td = document.createElement("td");
        td.className = "comparison-cell";
        const main = document.createElement("span");
        main.className = "comparison-cell__value";
        const nb = exp?.neighbourhood;
        const giga =
          nb?.gigabitPct !== undefined && Number.isFinite(nb.gigabitPct)
            ? `${nb.gigabitPct}%`
            : null;
        const mbps =
          nb?.medianDownloadMbps !== undefined &&
          Number.isFinite(nb.medianDownloadMbps) &&
          nb.medianDownloadMbps > 0
            ? `${nb.medianDownloadMbps.toLocaleString("en-GB")} Mbps`
            : null;
        const no2 = airReading("no2", nb?.no2Ugm3);
        if (!exp) {
          main.textContent =
            cell !== undefined || view.loading ? "\u2026" : "Unavailable";
          main.classList.add("is-muted");
        } else if (giga === null && mbps === null && no2 === null) {
          main.textContent = "\u2014";
          main.classList.add("is-muted");
        } else {
          const broadbandPart =
            giga !== null && mbps !== null
              ? `${giga} (${mbps})`
              : (giga ?? mbps ?? "\u2014");
          main.textContent = `${broadbandPart} \u00b7 ${no2 ?? "\u2014"}`;
        }
        td.append(main);
        tr.append(td);
      }

      tbody.append(tr);
    }

    if (hasNoise) {
      const tr = document.createElement("tr");
      tr.dataset.metric = "noise-flood";
      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      labelTh.textContent = "Road & rail noise / Flood risk";
      tr.append(labelTh);

      for (const { exp, cell } of entries) {
        const td = document.createElement("td");
        td.className = "comparison-cell";
        const main = document.createElement("span");
        main.className = "comparison-cell__value";
        const noise = noiseReading(exp?.neighbourhood?.noiseDb);
        const flood = floodReading(exp?.neighbourhood?.floodPct);
        if (!exp) {
          main.textContent =
            cell !== undefined || view.loading ? "\u2026" : "Unavailable";
        } else {
          main.textContent =
            noise || flood
              ? `${noise?.band ?? "\u2014"} / ${flood?.band ?? "\u2014"}`
              : "Unavailable";
        }
        main.classList.toggle("is-muted", !noise && !flood);
        td.append(main);
        if (noise || flood) {
          const sub = document.createElement("span");
          sub.className = "comparison-cell__sub";
          sub.textContent = [noise?.text, flood?.text]
            .filter(Boolean)
            .join(" \u00b7 ");
          td.append(sub);
        }
        tr.append(td);
      }

      tbody.append(tr);
    }

    tbody = startGroup(table, "Quick trips", entries.length);
    const trips = describeTrips(
      view.activeMode,
      entries.some(({ exp }) => exp?.weekdayQuickTrips),
    );
    const formatTrip = (place: QuickTripPlaceTime) =>
      trips.format(getQuickTripMins(place.times, trips.mode));
    // Say it once for areas that reach none of the fixed places.
    const presetTrips = entries.map(({ exp }) => {
      const presets = exp?.quickTrips?.presets ?? [];
      return presets.some(
        ({ times }) => getQuickTripMins(times, trips.mode) !== null,
      )
        ? presets
        : null;
    });
    // Show every row while timing, so that the ones below stay where they are.
    const hasTrips = entries.some(
      ({ exp }) => exp?.quickTrips || exp?.quickTripsStatus,
    );
    const untimedText = ({ exp, cell }: (typeof entries)[number]) =>
      exp?.quickTripsStatus === "failed"
        ? "Not timed"
        : exp || cell !== undefined || view.loading
          ? "\u2026"
          : "Unavailable";
    if (hasTrips) {
      const tr = document.createElement("tr");
      tr.dataset.metric = "quick-trips";
      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      labelTh.textContent = formatQuickTripLabel(
        QUICK_TRIP_PRESETS.map(({ label }) => label).join(" / "),
        trips.mode,
      );
      labelTh.dataset.hint = trips.hint;
      explain(labelTh, trips.note);
      tr.append(labelTh);

      entries.forEach(({ exp, cell }, index) => {
        const td = document.createElement("td");
        td.className = "comparison-cell";
        const main = document.createElement("span");
        main.className = "comparison-cell__value";
        const presets = presetTrips[index];
        if (!exp) {
          main.textContent =
            cell !== undefined || view.loading ? "\u2026" : "Unavailable";
          main.classList.add("is-muted");
        } else if (!presets) {
          main.textContent =
            !exp.quickTrips && exp.quickTripsStatus
              ? tripsStatusText[exp.quickTripsStatus]
              : trips.format(null);
          main.classList.add("is-muted");
        } else {
          main.textContent = presets
            .map(({ times }) => getQuickTripMins(times, trips.mode))
            .map((mins) => (mins === null ? "\u2014" : trips.format(mins)))
            .join(" / ");
          main.title = presets
            .map((place) => `${place.label} ${formatTrip(place)}`)
            .join(" \u00b7 ");
        }
        td.append(main);
        tr.append(td);
      });

      tbody.append(tr);
    }

    for (const place of (hasTrips && view.quickTripPlaces) || []) {
      const tr = document.createElement("tr");
      tr.dataset.metric = "quick-trip-place";
      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      labelTh.textContent = formatQuickTripLabel(place.label, trips.mode);
      tr.append(labelTh);

      for (const entry of entries) {
        const td = document.createElement("td");
        td.className = "comparison-cell";
        const main = document.createElement("span");
        main.className = "comparison-cell__value";
        // Match by place, as columns refresh one at a time after an edit.
        const time = entry.exp?.quickTrips?.places?.find(
          ({ label, lat, lng }) =>
            label === place.label && lat === place.lat && lng === place.lng,
        );
        main.textContent = time ? formatTrip(time) : untimedText(entry);
        main.classList.toggle(
          "is-muted",
          !time || getQuickTripMins(time.times, trips.mode) === null,
        );
        td.append(main);
        tr.append(td);
      }

      tbody.append(tr);
    }

    if (hasTrips) {
      const tr = document.createElement("tr");
      tr.dataset.metric = "saturday-home";
      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      labelTh.textContent = SATURDAY_HOME_LABEL;
      explain(labelTh, notes.saturdayHome);
      tr.append(labelTh);

      for (const entry of entries) {
        const td = document.createElement("td");
        td.className = "comparison-cell";
        const main = document.createElement("span");
        main.className = "comparison-cell__value";
        const mins = entry.exp?.quickTrips?.saturdayHomeMins;
        main.textContent = entry.exp?.quickTrips
          ? formatSaturdayHome(mins)
          : untimedText(entry);
        main.classList.toggle("is-muted", mins == null);
        td.append(main);
        tr.append(td);
      }

      tbody.append(tr);
    }

    const lastTrains = entries.map(({ hexId }) => this.handlers.getLastTrain?.(hexId));
    if (lastTrains.some(Boolean)) {
      const from = view.coupleMode ? ` from ${view.pinALabel}` : "";
      const row = this.buildCostRow(
        view,
        entries,
        "last-train",
        `Last weeknight train home${from}`,
        lastTrains.map((train) => {
          if (!train) return null;
          if (train.nightGapMins) return { text: "All night", rank: -Number.MAX_VALUE };
          const mins = roundLastTrain(train);
          return { text: formatClockMins(mins), rank: -mins };
        }),
      );
      explain(row.querySelector("th")!, notes.lastTrain);
      journeyBody.append(row);
    }

    // 4. Access & Modes row.
    {
      const tr = document.createElement("tr");
      tr.dataset.metric = "access";
      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      labelTh.textContent = "Access and transport";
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

      journeyBody.append(tr);
    }

    // 5. Property listing links row: shown when any pinned area has a valid outcode.
    const linksByEntry = entries.map(({ exp, flat }) =>
      flat
        ? flat.link
          ? [{ label: getHost(flat.link), href: flat.link }]
          : []
        : buildPropertyLinks(
            exp?.neighbourhood?.outcode,
            view.rentBedrooms,
            view.maxRentGbp,
          ),
    );
    if (linksByEntry.some((links) => links.length > 0)) {
      const tr = document.createElement("tr");
      tr.dataset.metric = "listings";
      const labelTh = document.createElement("th");
      labelTh.scope = "row";
      labelTh.className = "comparison-table__label";
      labelTh.textContent = "Listings";
      tr.append(labelTh);

      entries.forEach(({ exp, cell }, index) => {
        const td = document.createElement("td");
        td.className = "comparison-cell comparison-cell--listings";
        const links = linksByEntry[index] ?? [];
        if (!exp && links.length === 0) {
          const main = document.createElement("span");
          main.className = "comparison-cell__value is-muted";
          main.textContent =
            cell !== undefined || view.loading ? "\u2026" : "Unavailable";
          td.append(main);
        } else if (links.length === 0) {
          const main = document.createElement("span");
          main.className = "comparison-cell__value is-muted";
          main.textContent = "\u2014";
          td.append(main);
        } else {
          const wrap = document.createElement("div");
          wrap.className = "comparison-listings";
          links.forEach((link, linkIdx) => {
            if (linkIdx > 0) {
              const sep = document.createElement("span");
              sep.className = "comparison-listings__sep";
              sep.setAttribute("aria-hidden", "true");
              sep.textContent = "\u00b7";
              wrap.append(sep);
            }
            const a = document.createElement("a");
            a.className = "comparison-listing-link";
            a.href = link.href;
            a.target = "_blank";
            a.rel = "noopener noreferrer";
            a.textContent = link.label;
            wrap.append(a);
          });
          td.append(wrap);
        }
        tr.append(td);
      });

      costBody.append(tr);
    }

    const allNotes = entries.map(({ flat }) => flat?.notes ?? "");
    if (allNotes.some(Boolean)) {
      const values = allNotes.map((text) => ({ text, rank: null }));
      costBody.append(
        this.buildCostRow(view, entries, "flat-notes", "Your notes", values),
      );
    }

    foldGroups(table);

    if (swaps.length > 0) {
      const rows = swaps.map((metric) =>
        [this.tableWrapEl, table].map((parent) =>
          parent.querySelector(`[data-metric="${metric}"]`),
        ),
      );
      // Draw the whole table again if a row has come or gone.
      const redraw =
        !this.tableWrapEl.firstChild ||
        rows.some(([old, next]) => !old !== !next);
      if (redraw) this.renderTable({ ...view, only: undefined });
      else for (const [old, next] of rows) old?.replaceWith(next!);
      return;
    }
    if (access) {
      // Keep the buttons in place, so a click that commits a rename lands.
      const rows = '[data-metric="quick-trip-place"]';
      const last = '[data-metric="saturday-home"]';
      const next = this.tableWrapEl.querySelector(last);
      // Draw the whole table again if the fixed rows have come or gone.
      if (!next !== !table.querySelector(last)) {
        this.renderTable({ ...view, only: undefined });
        return;
      }
      this.tableWrapEl.querySelectorAll(rows).forEach((row) => row.remove());
      next?.before(...table.querySelectorAll(rows));
      // Swap only the times of the fixed rows, as their labels hold buttons.
      for (const metric of ["quick-trips", "saturday-home"]) {
        const row = `[data-metric="${metric}"]`;
        const old = this.tableWrapEl.querySelector(row);
        old?.querySelectorAll("td").forEach((td) => td.remove());
        old?.append(...table.querySelectorAll(`${row} > td`));
      }
      foldGroups(this.tableWrapEl.querySelector("table")!);
      return;
    }
    // Refocus this row's explanation once it is back, open only if it was before.
    const active = document.activeElement;
    const metric = active?.closest(".figure-info")?.closest<HTMLElement>(".comparison-table tr")?.dataset.metric;
    if (active !== document.body) this.infoFocus = { metric, open: active?.hasAttribute("aria-describedby"), top: this.tableWrapEl.scrollTop };
    const header = active?.closest(".comparison-col, .comparison-group") && active.id;
    const scrollLeft = this.tableWrapEl.scrollLeft;
    this.tableWrapEl.replaceChildren(table);
    this.tableWrapEl.scrollLeft = scrollLeft;
    this.showPlaces();
    if (header) {
      // Editing a flat, here or in another tab, redraws the button in use.
      [...table.querySelectorAll<HTMLElement>("button")]
        .find(({ id }) => id === header)
        ?.focus({ preventScroll: true });
    }
    focusedButton?.focus({ preventScroll: true });
    const info = table.querySelector<HTMLButtonElement>(`[data-metric="${this.infoFocus?.metric}"] .figure-info`);
    if (info && this.infoFocus) this.tableWrapEl.scrollTop = this.infoFocus.top;
    info?.click();
    if (!this.infoFocus?.open) info?.click();
    if (info || entries.every(({ exp }) => exp)) this.infoFocus = undefined;
  }
}
