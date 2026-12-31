/** Draw the phone's top bar: its search box, and chips for common settings. */
import { NO_TOTALS_TITLE, lacksTotals } from "../map/areaLimits";
import type { MapOverlayMode } from "../map/hexLayer";
import type { CommuteMapController } from "../map/mapController";
import { formatCompareLabel } from "../ui/comparisonPanel";
import { hasNonDefaultFilters } from "../ui/controlPanel";
import type { ShortlistPanel } from "../ui/shortlistPanel";
import {
  formatFullReliabilityLabel,
  formatReliabilityLabel,
  type ReliabilityMode,
} from "../worker/types";
import { state, type SetState } from "./store";

const MOBILE_HORIZON_CYCLE: readonly ReliabilityMode[] = [
  "p90",
  "p50",
  "scheduled",
];

function nextHorizonMode(current: ReliabilityMode): ReliabilityMode {
  const index = MOBILE_HORIZON_CYCLE.indexOf(current);
  return MOBILE_HORIZON_CYCLE[(index + 1) % MOBILE_HORIZON_CYCLE.length]!;
}

export type PhoneChip = "filters" | "compare" | "shortlist";

export interface PhoneBarNeeds {
  readonly bannerHost: HTMLElement;
  /** Sits under the bar, so a tall sheet has to stop below both. */
  readonly topPillsHost: HTMLElement;
  readonly isDetailsOpen: () => boolean;
  readonly setState: SetState<"showTransitLines">;
  readonly mapController: Pick<CommuteMapController, "setTransitLinesVisible">;
  readonly shortlistPanel: Pick<
    ShortlistPanel,
    "collapse" | "expand" | "getItemCount" | "isExpanded"
  >;
  readonly countCompared: () => number;
  readonly toggleMobileFiltersSheet: () => void;
  readonly setComparisonOpen: (open: boolean) => void;
  readonly changeMode: (mode: ReliabilityMode) => void;
  readonly changeOverlay: (overlayMode: MapOverlayMode) => void;
  readonly syncSearchPlacement: () => void;
  readonly keepPlacesInView: () => void;
  readonly refreshControlPanel: () => void;
}

export type PhoneBar = ReturnType<typeof createPhoneBar>;

export function createPhoneBar({
  bannerHost,
  topPillsHost,
  isDetailsOpen,
  setState,
  mapController,
  shortlistPanel,
  countCompared,
  toggleMobileFiltersSheet,
  setComparisonOpen,
  changeMode,
  changeOverlay,
  syncSearchPlacement,
  keepPlacesInView,
  refreshControlPanel,
}: PhoneBarNeeds) {
  const mobileTopChrome = document.createElement("div");
  mobileTopChrome.className = "mobile-top-chrome";

  const mobileSearchSlot = document.createElement("div");
  mobileSearchSlot.className = "mobile-search-slot";

  const mobileChipRow = document.createElement("div");
  mobileChipRow.className = "mobile-quick-chips";
  mobileChipRow.setAttribute("role", "toolbar");
  mobileChipRow.setAttribute("aria-label", "Map quick controls");

  const mobileFiltersChip = document.createElement("button");
  mobileFiltersChip.type = "button";
  mobileFiltersChip.className = "mobile-chip mobile-chip--filters";
  mobileFiltersChip.dataset.mobileChip = "filters";
  mobileFiltersChip.setAttribute("aria-expanded", "false");
  mobileFiltersChip.setAttribute("aria-controls", "control-panel");
  const mobileFiltersIcon = document.createElement("span");
  mobileFiltersIcon.className = "mobile-chip__icon";
  mobileFiltersIcon.setAttribute("aria-hidden", "true");
  mobileFiltersIcon.innerHTML =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2.5 4.5h11M4.5 8h7M6.5 11.5h3"/></svg>';
  const mobileFiltersLabel = document.createElement("span");
  mobileFiltersLabel.textContent = "Filters";
  const mobileFiltersDot = document.createElement("span");
  mobileFiltersDot.className = "mobile-chip__dot";
  mobileFiltersDot.setAttribute("aria-hidden", "true");
  mobileFiltersDot.hidden = true;
  mobileFiltersChip.append(
    mobileFiltersIcon,
    mobileFiltersLabel,
    mobileFiltersDot,
  );
  mobileFiltersChip.addEventListener("click", () => {
    toggleMobileFiltersSheet();
  });

  const mobileCompareChip = document.createElement("button");
  mobileCompareChip.type = "button";
  mobileCompareChip.className = "mobile-chip mobile-chip--compare";
  mobileCompareChip.dataset.mobileChip = "compare";
  mobileCompareChip.setAttribute("aria-expanded", "false");
  mobileCompareChip.setAttribute("aria-controls", "comparison-tray");
  mobileCompareChip.textContent = formatCompareLabel(0, 0);
  mobileCompareChip.hidden = true;
  mobileCompareChip.addEventListener("click", () => {
    if (countCompared() === 0) {
      return;
    }
    setComparisonOpen(!state.comparisonOpen);
  });

  const mobileHorizonChip = document.createElement("button");
  mobileHorizonChip.type = "button";
  mobileHorizonChip.className = "mobile-chip mobile-chip--horizon";
  mobileHorizonChip.dataset.mobileChip = "horizon";
  mobileHorizonChip.title = "Switch the kind of day";
  const mobileHorizonLabel = document.createElement("span");
  mobileHorizonLabel.textContent = formatReliabilityLabel(state.mode);
  const mobileHorizonIcon = document.createElement("span");
  mobileHorizonIcon.className = "mobile-chip__cycle";
  mobileHorizonIcon.setAttribute("aria-hidden", "true");
  mobileHorizonIcon.innerHTML =
    '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12.5 6.5A4.75 4.75 0 0 0 4.3 4.5M3.5 9.5a4.75 4.75 0 0 0 8.2 2"/><path d="M12.8 3.6v3h-3M3.2 12.4v-3h3"/></svg>';
  mobileHorizonChip.append(mobileHorizonLabel, mobileHorizonIcon);
  mobileHorizonChip.addEventListener("click", () => {
    changeMode(nextHorizonMode(state.mode));
  });

  const mobileOverlayChips = new Map<MapOverlayMode, HTMLButtonElement>();
  const overlayChipSpecs: ReadonlyArray<readonly [MapOverlayMode, string]> = [
    ["commute", "Commute"],
    ["rent", "Rent"],
    ["total", "Total cost"],
    ["crime", "Crime"],
    ["fragility", "Delay risk"],
  ];
  for (const [overlayMode, label] of overlayChipSpecs) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "mobile-chip";
    chip.dataset.mobileChip = `overlay-${overlayMode}`;
    chip.textContent = label;
    chip.addEventListener("click", () => {
      if (overlayMode === "crime" && !state.hasCrime) {
        return;
      }
      if (state.overlayMode === overlayMode) {
        return;
      }
      changeOverlay(overlayMode);
    });
    mobileOverlayChips.set(overlayMode, chip);
  }

  const mobileTransitLinesChip = document.createElement("button");
  mobileTransitLinesChip.type = "button";
  mobileTransitLinesChip.className = "mobile-chip";
  mobileTransitLinesChip.dataset.mobileChip = "transit-lines";
  mobileTransitLinesChip.setAttribute("aria-pressed", "false");
  mobileTransitLinesChip.textContent = "Lines";
  mobileTransitLinesChip.title = "Toggle transport line overlay";
  mobileTransitLinesChip.addEventListener("click", () => {
    const nextVisible = !state.showTransitLines;
    setState({ showTransitLines: nextVisible });
    mapController.setTransitLinesVisible(nextVisible);
    refreshControlPanel();
  });

  const mobileShortlistChip = document.createElement("button");
  mobileShortlistChip.type = "button";
  mobileShortlistChip.className = "mobile-chip mobile-chip--shortlist";
  mobileShortlistChip.dataset.mobileChip = "shortlist";
  mobileShortlistChip.setAttribute("aria-expanded", "false");
  mobileShortlistChip.setAttribute("aria-controls", "shortlist-drawer");
  mobileShortlistChip.textContent = "Top areas";
  mobileShortlistChip.addEventListener("click", () => {
    if (shortlistPanel.isExpanded()) {
      shortlistPanel.collapse();
    } else {
      shortlistPanel.expand();
    }
    refreshMobileChrome();
  });

  mobileChipRow.append(
    mobileFiltersChip,
    mobileCompareChip,
    mobileHorizonChip,
    mobileOverlayChips.get("commute")!,
    mobileOverlayChips.get("rent")!,
    mobileOverlayChips.get("total")!,
    mobileOverlayChips.get("crime")!,
    mobileOverlayChips.get("fragility")!,
    mobileTransitLinesChip,
    mobileShortlistChip,
  );
  mobileTopChrome.append(mobileSearchSlot, mobileChipRow);
  bannerHost.appendChild(mobileTopChrome);
  // Stop a tall bottom sheet just below whatever is showing at the top.
  const topSizes = new ResizeObserver(() => {
    const bottoms = [mobileTopChrome, topPillsHost].map((el) =>
      el.offsetHeight > 0 ? el.offsetTop + el.offsetHeight : 0,
    );
    bannerHost.style.setProperty("--sheet-top", `${Math.max(...bottoms) + 8}px`);
  });
  topSizes.observe(mobileTopChrome);
  topSizes.observe(topPillsHost);

  function refreshMobileChrome(): void {
    syncSearchPlacement();
    const mapPickActive = state.interactionMode !== "inspect";
    mobileTopChrome.hidden = mapPickActive;

    const shortlistOpen = shortlistPanel.isExpanded();
    const inspectorOpen = isDetailsOpen();
    const comparisonOpen = state.comparisonOpen && !mapPickActive;
    const filtersActive = hasNonDefaultFilters(state);

    bannerHost.classList.toggle(
      "app-shell--mobile-sheet-active",
      mapPickActive || inspectorOpen || shortlistOpen || comparisonOpen,
    );

    mobileFiltersChip.classList.toggle("is-active", state.mobileSheetExpanded);
    mobileFiltersChip.setAttribute(
      "aria-expanded",
      String(state.mobileSheetExpanded),
    );
    mobileFiltersDot.hidden = !filtersActive;
    mobileFiltersChip.setAttribute(
      "aria-label",
      filtersActive ? "Filters (active)" : "Filters",
    );

    const compared = countCompared();
    const areas = state.comparedHexIds.length;
    mobileCompareChip.hidden = compared === 0;
    mobileCompareChip.textContent = formatCompareLabel(areas, compared - areas);
    mobileCompareChip.classList.toggle("is-active", comparisonOpen);
    mobileCompareChip.setAttribute("aria-expanded", String(comparisonOpen));

    mobileHorizonLabel.textContent = formatReliabilityLabel(state.mode);
    mobileHorizonChip.setAttribute(
      "aria-label",
      `Kind of day: ${formatFullReliabilityLabel(state.mode)}. Tap to switch`,
    );

    for (const [overlayMode, chip] of mobileOverlayChips.entries()) {
      const active = state.overlayMode === overlayMode;
      const noCrime = overlayMode === "crime" && !state.hasCrime;
      const noTotals = overlayMode === "total" && lacksTotals(state.areaFigures);
      chip.classList.toggle("is-active", active);
      chip.setAttribute("aria-pressed", String(active));
      chip.disabled = noCrime || noTotals;
      chip.title = noCrime
        ? "Crime data unavailable in this snapshot"
        : noTotals
          ? NO_TOTALS_TITLE
          : "";
    }

    mobileTransitLinesChip.classList.toggle("is-active", state.showTransitLines);
    mobileTransitLinesChip.setAttribute(
      "aria-pressed",
      String(state.showTransitLines),
    );

    const shortlistCount = shortlistPanel.getItemCount();
    mobileShortlistChip.textContent =
      shortlistCount > 0 ? `Top areas (${shortlistCount})` : "Top areas";
    mobileShortlistChip.classList.toggle("is-active", shortlistOpen);
    mobileShortlistChip.setAttribute("aria-expanded", String(shortlistOpen));
    keepPlacesInView();
  }

  const chips: Readonly<Record<PhoneChip, HTMLButtonElement>> = {
    filters: mobileFiltersChip,
    compare: mobileCompareChip,
    shortlist: mobileShortlistChip,
  };

  return {
    searchSlot: mobileSearchSlot,
    refreshMobileChrome,
    /** Return whether the bar shows, as it hides to pick a place on the map. */
    isShown: (): boolean => !mobileTopChrome.hidden,
    isFocused: (chip: PhoneChip): boolean =>
      document.activeElement === chips[chip],
    /** Move focus to a chip, or to the filters if it is hidden. */
    focusChip(chip: PhoneChip): void {
      (chips[chip].hidden ? mobileFiltersChip : chips[chip]).focus();
    },
  };
}
