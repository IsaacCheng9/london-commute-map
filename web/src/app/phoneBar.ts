/** Draw the phone's top bar: its search box, and chips that open panels. */
import type { CommuteMapController } from "../map/mapController";
import { formatCompareLabel } from "../ui/comparison/columns";
import { hasNonDefaultFilters } from "../ui/filters/changed";
import type { ShortlistPanel } from "../ui/topAreas/panel";
import { state, type SetState } from "./store";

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

  const mobileTransitLinesChip = document.createElement("button");
  mobileTransitLinesChip.type = "button";
  mobileTransitLinesChip.className = "mobile-chip";
  mobileTransitLinesChip.dataset.mobileChip = "transit-lines";
  mobileTransitLinesChip.setAttribute("aria-pressed", "false");
  mobileTransitLinesChip.textContent = "Train & tube lines";
  mobileTransitLinesChip.title = "Show or hide train and tube lines";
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
    mobileShortlistChip,
    mobileCompareChip,
    mobileTransitLinesChip,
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
