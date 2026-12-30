import { cellToLatLng } from "h3-js";
import {
  DEFAULT_RENT_BEDROOM_BAND,
  formatRentBedroomShortLabel,
  getModeMinutes,
  getRentForBand,
  type HexCommuteCell,
  type ReliabilityMode,
  type RentBedroomBand,
  type ResolvedAccessMode,
} from "../worker/types";
import { formatHousing } from "./housing";

export type ShortlistSortBy = "rent" | "commute";

export interface ShortlistArea {
  readonly hexId: string;
  readonly stationId: string;
  readonly stationName: string;
  readonly isApproximateStation: boolean;
  readonly activeMins: number;
  readonly walkMins: number | null;
  readonly accessMode: ResolvedAccessMode | null;
  readonly rentGbp: number;
  readonly lat: number;
  readonly lon: number;
}

export interface BuildTopAreasShortlistOptions {
  readonly mode: ReliabilityMode;
  readonly maxCutoffMins: number;
  readonly maxRentGbp: number | null;
  readonly rentBedrooms?: RentBedroomBand;
  readonly sortBy?: ShortlistSortBy;
  readonly limit?: number;
}

export interface ShortlistPanelHandlers {
  readonly onSelectArea: (area: ShortlistArea) => void;
  readonly onExpandChange?: (expanded: boolean) => void;
}

export interface ShortlistPanelViewState {
  readonly cells: readonly HexCommuteCell[];
  readonly mode: ReliabilityMode;
  readonly maxCutoffMins: number;
  readonly maxRentGbp: number | null;
  readonly rentBedrooms: RentBedroomBand;
  readonly coupleMode: boolean;
  readonly loading: boolean;
  readonly selectedHexId: string | null;
  readonly inspectorOpen: boolean;
  readonly mapPickActive?: boolean;
}

interface CandidateArea extends Omit<ShortlistArea, "lat" | "lon"> {
  readonly walkSort: number;
}

const DEFAULT_LIMIT = 8;

function effectiveRent(rentGbp: number): number {
  return rentGbp > 0 ? rentGbp : Number.POSITIVE_INFINITY;
}

function compareNumberAsc(a: number, b: number): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareEffectiveRent(aRentGbp: number, bRentGbp: number): number {
  return compareNumberAsc(effectiveRent(aRentGbp), effectiveRent(bRentGbp));
}

function compareWithinStation(
  a: CandidateArea,
  b: CandidateArea,
  sortBy: ShortlistSortBy,
): number {
  if (sortBy === "commute") {
    return (
      a.activeMins - b.activeMins ||
      compareEffectiveRent(a.rentGbp, b.rentGbp) ||
      compareNumberAsc(a.walkSort, b.walkSort) ||
      a.hexId.localeCompare(b.hexId)
    );
  }
  return (
    compareEffectiveRent(a.rentGbp, b.rentGbp) ||
    a.activeMins - b.activeMins ||
    compareNumberAsc(a.walkSort, b.walkSort) ||
    a.hexId.localeCompare(b.hexId)
  );
}

function compareAcrossStations(
  a: CandidateArea,
  b: CandidateArea,
  sortBy: ShortlistSortBy,
): number {
  if (sortBy === "commute") {
    return (
      a.activeMins - b.activeMins ||
      compareEffectiveRent(a.rentGbp, b.rentGbp) ||
      a.stationName.localeCompare(b.stationName) ||
      compareNumberAsc(a.walkSort, b.walkSort) ||
      a.stationId.localeCompare(b.stationId)
    );
  }
  return (
    compareEffectiveRent(a.rentGbp, b.rentGbp) ||
    a.activeMins - b.activeMins ||
    a.stationName.localeCompare(b.stationName) ||
    compareNumberAsc(a.walkSort, b.walkSort) ||
    a.stationId.localeCompare(b.stationId)
  );
}

/**
 * Aggregate reachable cells by station and rank the best matching areas.
 *
 * Groups cells by routed bestStationId when available, falling back to
 * nearestStationId for approximate station labels when routing only resolves
 * the station per inspected hex or when a cell walks directly to work.
 */
export function buildTopAreasShortlist(
  cells: readonly HexCommuteCell[],
  options: BuildTopAreasShortlistOptions,
): ShortlistArea[] {
  const limit = options.limit ?? DEFAULT_LIMIT;
  if (limit <= 0 || cells.length === 0) {
    return [];
  }

  const rentBedrooms = options.rentBedrooms ?? DEFAULT_RENT_BEDROOM_BAND;
  const sortBy = options.sortBy ?? "rent";
  const maxRentGbp = options.maxRentGbp;

  const bestByStation = new Map<string, CandidateArea>();

  for (const cell of cells) {
    const activeMins = getModeMinutes(cell, options.mode);
    if (activeMins === null || activeMins > options.maxCutoffMins) {
      continue;
    }

    const routedId = cell.bestStationId?.trim();
    const routedName = cell.bestStationName?.trim();
    const hasRoutedStation = Boolean(routedId && routedName);

    const nearestId = cell.nearestStationId?.trim();
    const nearestName = cell.nearestStationName?.trim();
    const hasNearestStation = Boolean(nearestId && nearestName);

    if (!hasRoutedStation && !hasNearestStation) {
      continue;
    }

    const stationId = hasRoutedStation ? routedId! : nearestId!;
    const stationName = hasRoutedStation ? routedName! : nearestName!;
    const isApproximateStation = !hasRoutedStation;

    const rentGbp = getRentForBand(cell, rentBedrooms);
    if (maxRentGbp !== null && (rentGbp <= 0 || rentGbp > maxRentGbp)) {
      continue;
    }

    const walkMins =
      !isApproximateStation &&
      cell.walkMins !== undefined &&
      cell.walkMins <= activeMins
        ? cell.walkMins
        : null;
    const accessMode: ResolvedAccessMode | null =
      walkMins === null
        ? null
        : cell.accessMode === "cycle"
          ? "cycle"
          : "walk";

    const candidate: CandidateArea = {
      hexId: cell.h3Index,
      stationId,
      stationName,
      isApproximateStation,
      activeMins,
      walkMins,
      accessMode,
      walkSort: walkMins ?? Number.POSITIVE_INFINITY,
      rentGbp,
    };

    const existing = bestByStation.get(stationId);
    if (!existing || compareWithinStation(candidate, existing, sortBy) < 0) {
      bestByStation.set(stationId, candidate);
    }
  }

  const ranked = [...bestByStation.values()]
    .sort((a, b) => compareAcrossStations(a, b, sortBy))
    .slice(0, limit);

  return ranked.map((item) => {
    const [lat, lon] = cellToLatLng(item.hexId);
    return {
      hexId: item.hexId,
      stationId: item.stationId,
      stationName: item.stationName,
      isApproximateStation: item.isApproximateStation,
      activeMins: item.activeMins,
      walkMins: item.walkMins,
      accessMode: item.accessMode,
      rentGbp: item.rentGbp,
      lat,
      lon,
    };
  });
}

/**
 * Collapsible floating shortlist drawer highlighting the cheapest or fastest
 * reachable station neighbourhoods under the active filters.
 */
export class ShortlistPanel {
  private readonly root: HTMLElement;
  private readonly handlers: ShortlistPanelHandlers;
  private readonly toggleBtn: HTMLButtonElement;
  private readonly toggleLabelEl: HTMLSpanElement;
  private readonly toggleChevronEl: HTMLSpanElement;
  private readonly drawerEl: HTMLElement;
  private readonly subtitleEl: HTMLParagraphElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly sortCheapestBtn: HTMLButtonElement;
  private readonly sortFastestBtn: HTMLButtonElement;
  private readonly listEl: HTMLOListElement;
  private readonly emptyEl: HTMLParagraphElement;

  private expanded = false;
  private itemCount = 0;
  private sortBy: ShortlistSortBy = "rent";
  private view: ShortlistPanelViewState | null = null;
  private readonly handleBar: HTMLDivElement;
  private dragPointerId: number | null = null;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragStartTime = 0;
  private dragLocked = false;

  private readonly onWindowKeyDown: (event: KeyboardEvent) => void;

  constructor(container: HTMLElement, handlers: ShortlistPanelHandlers) {
    this.root = container;
    this.handlers = handlers;
    this.root.className = "shortlist-panel";

    // Collapsed pill toggle button (first in DOM for logical keyboard focus).
    this.toggleBtn = document.createElement("button");
    this.toggleBtn.type = "button";
    this.toggleBtn.className = "shortlist-toggle";
    this.toggleBtn.setAttribute("aria-expanded", "false");
    this.toggleBtn.setAttribute("aria-controls", "shortlist-drawer");

    this.toggleLabelEl = document.createElement("span");
    this.toggleLabelEl.className = "shortlist-toggle__label";
    this.toggleLabelEl.textContent = "Top areas (0)";

    this.toggleChevronEl = document.createElement("span");
    this.toggleChevronEl.className = "shortlist-toggle__chevron";
    this.toggleChevronEl.setAttribute("aria-hidden", "true");
    this.toggleChevronEl.textContent = "\u25b4";

    this.toggleBtn.append(this.toggleLabelEl, this.toggleChevronEl);
    this.toggleBtn.addEventListener("click", () => {
      if (this.expanded) {
        this.collapse();
      } else {
        this.expand();
      }
    });

    // Expandable shortlist card.
    this.drawerEl = document.createElement("section");
    this.drawerEl.id = "shortlist-drawer";
    this.drawerEl.className = "shortlist-drawer";
    this.drawerEl.setAttribute("aria-label", "Top areas");
    this.drawerEl.hidden = true;

    this.handleBar = document.createElement("div");
    this.handleBar.className = "sheet-handle shortlist-drawer__handle";
    this.handleBar.setAttribute("aria-hidden", "true");
    const handlePill = document.createElement("span");
    handlePill.className = "mobile-handle";
    this.handleBar.append(handlePill);

    const header = document.createElement("header");
    header.className = "shortlist-drawer__header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "shortlist-drawer__heading";

    const title = document.createElement("h2");
    title.className = "shortlist-drawer__title";
    title.textContent = "Top areas";

    this.subtitleEl = document.createElement("p");
    this.subtitleEl.className = "shortlist-drawer__subtitle";

    titleWrap.append(title, this.subtitleEl);

    this.closeBtn = document.createElement("button");
    this.closeBtn.type = "button";
    this.closeBtn.className = "shortlist-drawer__close";
    this.closeBtn.setAttribute("aria-label", "Close top areas");
    this.closeBtn.textContent = "\u00d7";
    this.closeBtn.addEventListener("click", () => {
      this.collapse(true);
    });

    header.append(titleWrap, this.closeBtn);

    const sortGroup = document.createElement("div");
    sortGroup.className = "shortlist-sort";
    sortGroup.setAttribute("role", "group");
    sortGroup.setAttribute("aria-label", "Sort top areas by");

    this.sortCheapestBtn = document.createElement("button");
    this.sortCheapestBtn.type = "button";
    this.sortCheapestBtn.className = "shortlist-sort__btn is-active";
    this.sortCheapestBtn.textContent = "Cheapest";
    this.sortCheapestBtn.setAttribute("aria-pressed", "true");
    this.sortCheapestBtn.addEventListener("click", () =>
      this.setSortBy("rent"),
    );

    this.sortFastestBtn = document.createElement("button");
    this.sortFastestBtn.type = "button";
    this.sortFastestBtn.className = "shortlist-sort__btn";
    this.sortFastestBtn.textContent = "Fastest";
    this.sortFastestBtn.setAttribute("aria-pressed", "false");
    this.sortFastestBtn.addEventListener("click", () =>
      this.setSortBy("commute"),
    );

    sortGroup.append(this.sortCheapestBtn, this.sortFastestBtn);

    this.listEl = document.createElement("ol");
    this.listEl.className = "shortlist-list";

    this.emptyEl = document.createElement("p");
    this.emptyEl.className = "shortlist-empty";
    this.emptyEl.hidden = true;

    this.drawerEl.append(
      this.handleBar,
      header,
      sortGroup,
      this.listEl,
      this.emptyEl,
    );
    this.root.replaceChildren(this.toggleBtn, this.drawerEl);

    if ("PointerEvent" in window) {
      this.drawerEl.addEventListener("pointerdown", this.handleDrawerPointerDown);
    }

    // Close an expanded drawer on Escape without clobbering unrelated window
    // Escape handlers (inspector or map-pick mode). Ignore Escape if the
    // drawer is hidden via attribute or media query.
    this.onWindowKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        this.expanded &&
        !this.root.hidden &&
        !this.drawerEl.hidden &&
        getComputedStyle(this.root).display !== "none" &&
        getComputedStyle(this.drawerEl).display !== "none"
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const focusInside =
          document.activeElement instanceof Node &&
          this.root.contains(document.activeElement);
        this.collapse(focusInside);
      }
    };
    window.addEventListener("keydown", this.onWindowKeyDown);
  }

  public update(view: ShortlistPanelViewState): void {
    this.view = view;
    const mapPickActive = Boolean(view.mapPickActive);
    if (mapPickActive && this.expanded) {
      this.collapse(false);
    }
    this.root.hidden = mapPickActive;
    this.root.classList.toggle(
      "shortlist-panel--inspector-open",
      view.inspectorOpen,
    );
    this.recomputeAndRender();
  }

  public isExpanded(): boolean {
    return this.expanded;
  }

  public getItemCount(): number {
    return this.itemCount;
  }

  public expand(): void {
    if (this.expanded) {
      return;
    }
    this.expanded = true;
    this.syncExpandedState();
    this.handlers.onExpandChange?.(true);
  }

  public collapse(restoreFocus = false): void {
    this.clearDrawerDrag();
    if (!this.expanded) {
      return;
    }
    this.expanded = false;
    this.syncExpandedState();
    this.handlers.onExpandChange?.(false);
    if (restoreFocus && !this.root.hidden) {
      this.toggleBtn.focus();
    }
  }

  public reset(): void {
    this.sortBy = "rent";
    this.syncSortButtons();
    this.collapse(false);
    if (this.view) {
      this.recomputeAndRender();
    }
  }

  public dispose(): void {
    this.clearDrawerDrag();
    this.drawerEl.removeEventListener(
      "pointerdown",
      this.handleDrawerPointerDown,
    );
    window.removeEventListener("keydown", this.onWindowKeyDown);
  }

  private readonly handleDrawerPointerDown = (event: PointerEvent): void => {
    if (
      (event.pointerType === "mouse" && event.button !== 0) ||
      !this.expanded ||
      this.dragPointerId !== null ||
      window.getComputedStyle(this.handleBar).display === "none"
    ) {
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    if (
      !target ||
      target.closest("button, a, input, select, textarea") !== null ||
      (target.closest(".shortlist-drawer__handle") === null &&
        target.closest(".shortlist-drawer__header") === null)
    ) {
      return;
    }
    this.dragPointerId = event.pointerId;
    this.dragStartX = event.clientX;
    this.dragStartY = event.clientY;
    this.dragStartTime = performance.now();
    this.dragLocked = false;
    window.addEventListener("pointermove", this.handleDrawerPointerMove);
    window.addEventListener("pointerup", this.handleDrawerPointerUp);
    window.addEventListener("pointercancel", this.handleDrawerPointerCancel);
  };

  private readonly handleDrawerPointerMove = (event: PointerEvent): void => {
    if (event.pointerId !== this.dragPointerId) return;
    const dx = event.clientX - this.dragStartX;
    const dy = event.clientY - this.dragStartY;
    if (!this.dragLocked) {
      if (Math.abs(dx) >= 10 && Math.abs(dx) > Math.abs(dy)) {
        this.clearDrawerDrag();
        return;
      }
      if (dy >= 6) {
        this.dragLocked = true;
        this.drawerEl.classList.add("is-dragging");
      }
    }
    if (!this.dragLocked) return;
    if (dy <= 0) {
      this.clearDrawerDrag();
      return;
    }
    this.drawerEl.style.transform = `translateY(${Math.min(180, dy)}px)`;
  };

  private readonly handleDrawerPointerUp = (event: PointerEvent): void => {
    if (event.pointerId !== this.dragPointerId) return;
    const dy = event.clientY - this.dragStartY;
    const elapsedMs = performance.now() - this.dragStartTime;
    const velocity = elapsedMs > 0 ? dy / elapsedMs : 0;
    const shouldDismiss = dy >= 56 || (dy >= 24 && velocity >= 0.35);
    this.clearDrawerDrag();
    if (shouldDismiss) {
      this.collapse(false);
    }
  };

  private readonly handleDrawerPointerCancel = (event: PointerEvent): void => {
    if (event.pointerId !== this.dragPointerId) return;
    this.clearDrawerDrag();
  };

  private clearDrawerDrag(): void {
    this.dragPointerId = null;
    this.dragLocked = false;
    window.removeEventListener("pointermove", this.handleDrawerPointerMove);
    window.removeEventListener("pointerup", this.handleDrawerPointerUp);
    window.removeEventListener("pointercancel", this.handleDrawerPointerCancel);
    this.drawerEl.classList.remove("is-dragging");
    this.drawerEl.style.transform = "";
  }

  private setSortBy(next: ShortlistSortBy): void {
    if (this.sortBy === next) {
      return;
    }
    this.sortBy = next;
    this.syncSortButtons();
    this.recomputeAndRender();
  }

  private syncSortButtons(): void {
    const cheapest = this.sortBy === "rent";
    this.sortCheapestBtn.classList.toggle("is-active", cheapest);
    this.sortCheapestBtn.setAttribute("aria-pressed", String(cheapest));
    this.sortFastestBtn.classList.toggle("is-active", !cheapest);
    this.sortFastestBtn.setAttribute("aria-pressed", String(!cheapest));
  }

  private syncExpandedState(): void {
    this.root.classList.toggle("shortlist-panel--expanded", this.expanded);
    this.drawerEl.hidden = !this.expanded;
    this.toggleBtn.setAttribute("aria-expanded", String(this.expanded));
    this.toggleChevronEl.textContent = this.expanded ? "\u25be" : "\u25b4";
  }

  private recomputeAndRender(): void {
    if (!this.view) {
      return;
    }

    const items = buildTopAreasShortlist(this.view.cells, {
      mode: this.view.mode,
      maxCutoffMins: this.view.maxCutoffMins,
      maxRentGbp: this.view.maxRentGbp,
      rentBedrooms: this.view.rentBedrooms,
      sortBy: this.sortBy,
    });
    this.itemCount = items.length;

    this.toggleLabelEl.textContent =
      this.view.loading && items.length === 0
        ? "Top areas"
        : `Top areas (${items.length})`;

    const parts: string[] = [
      formatRentBedroomShortLabel(this.view.rentBedrooms),
      `\u2264${this.view.maxCutoffMins}m`,
    ];
    if (this.view.maxRentGbp !== null) {
      parts.push(`\u2264\u00a3${this.view.maxRentGbp.toLocaleString("en-GB")}/mo`);
    }
    if (this.view.coupleMode) {
      parts.push("Both pins");
    }
    this.subtitleEl.textContent = parts.join(" \u00b7 ");

    this.listEl.replaceChildren();

    if (items.length === 0) {
      this.listEl.hidden = true;
      this.emptyEl.hidden = false;
      this.emptyEl.textContent = this.view.loading
        ? "Updating reachable areas..."
        : "No station areas match your current commute and rent filters.";
      return;
    }

    this.listEl.hidden = false;
    this.emptyEl.hidden = true;

    const fragment = document.createDocumentFragment();
    items.forEach((area, index) => {
      const itemEl = document.createElement("li");
      itemEl.className = "shortlist-item";

      const rowBtn = document.createElement("button");
      rowBtn.type = "button";
      rowBtn.className = "shortlist-row";
      if (this.view?.selectedHexId === area.hexId) {
        rowBtn.classList.add("is-selected");
      }

      const rankEl = document.createElement("span");
      rankEl.className = "shortlist-row__rank";
      rankEl.textContent = String(index + 1);

      const mainEl = document.createElement("span");
      mainEl.className = "shortlist-row__main";

      const nameEl = document.createElement("span");
      nameEl.className = "shortlist-row__station";
      nameEl.textContent = area.isApproximateStation
        ? `Near ${area.stationName}`
        : area.stationName;

      const metaEl = document.createElement("span");
      metaEl.className = "shortlist-row__meta";

      const commuteEl = document.createElement("span");
      commuteEl.className =
        this.sortBy === "commute"
          ? "shortlist-row__commute is-primary"
          : "shortlist-row__commute";
      commuteEl.textContent = `${area.activeMins}m`;

      metaEl.append(commuteEl);
      if (area.walkMins !== null) {
        const sepEl = document.createElement("span");
        sepEl.textContent = " \u00b7 ";

        const walkEl = document.createElement("span");
        walkEl.className = "shortlist-row__walk";
        const accessUnit = area.accessMode === "cycle" ? "cycle" : "walk";
        walkEl.textContent = `${area.walkMins}m ${accessUnit}`;

        metaEl.append(sepEl, walkEl);
      }
      mainEl.append(nameEl, metaEl);

      const rentEl = document.createElement("span");
      rentEl.className =
        area.rentGbp <= 0
          ? "shortlist-row__rent is-missing"
          : this.sortBy === "rent"
            ? "shortlist-row__rent is-primary"
            : "shortlist-row__rent";
      rentEl.textContent = formatHousing(area.rentGbp, "/mo");

      rowBtn.append(rankEl, mainEl, rentEl);
      rowBtn.addEventListener("click", () => {
        this.collapse(true);
        this.handlers.onSelectArea(area);
      });

      itemEl.appendChild(rowBtn);
      fragment.appendChild(itemEl);
    });

    this.listEl.appendChild(fragment);
  }
}
