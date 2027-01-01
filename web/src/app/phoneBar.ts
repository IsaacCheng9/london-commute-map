/** Run the phone's top bar: its search box, and chips that open panels. */
import type { CommuteMapController } from "../map/mapController";
import { createTopBar, type PhoneChip } from "../ui/topBar";
import type { ShortlistPanel } from "../ui/topAreas/panel";
import { state, type SetState } from "./store";

export type { PhoneChip };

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
  bannerHost.appendChild(mobileTopChrome);
  const topBar = createTopBar(mobileTopChrome, {
    onFilters: toggleMobileFiltersSheet,
    onTopAreas(): void {
      if (shortlistPanel.isExpanded()) {
        shortlistPanel.collapse();
      } else {
        shortlistPanel.expand();
      }
      refreshMobileChrome();
    },
    onCompare(): void {
      if (countCompared() > 0) setComparisonOpen(!state.comparisonOpen);
    },
    onLines(): void {
      const nextVisible = !state.showTransitLines;
      setState({ showTransitLines: nextVisible });
      mapController.setTransitLinesVisible(nextVisible);
      refreshControlPanel();
    },
  });
  // The search box needs its place in here before the first refresh.
  draw();

  // Stop a tall bottom sheet just below whatever is showing at the top.
  const topSizes = new ResizeObserver(() => {
    const bottoms = [mobileTopChrome, topPillsHost].map((el) =>
      el.offsetHeight > 0 ? el.offsetTop + el.offsetHeight : 0,
    );
    bannerHost.style.setProperty("--sheet-top", `${Math.max(...bottoms) + 8}px`);
  });
  topSizes.observe(mobileTopChrome);
  topSizes.observe(topPillsHost);

  function draw(): void {
    topBar.update({
      state,
      compared: countCompared(),
      topAreasCount: shortlistPanel.getItemCount(),
      topAreasOpen: shortlistPanel.isExpanded(),
    });
  }

  function refreshMobileChrome(): void {
    syncSearchPlacement();
    const mapPickActive = state.interactionMode !== "inspect";
    mobileTopChrome.hidden = mapPickActive;
    bannerHost.classList.toggle(
      "app-shell--mobile-sheet-active",
      mapPickActive ||
        isDetailsOpen() ||
        shortlistPanel.isExpanded() ||
        state.comparisonOpen,
    );
    draw();
    keepPlacesInView();
  }

  return {
    searchSlot: topBar.getSearchSlot(),
    refreshMobileChrome,
    /** Return whether the bar shows, as it hides to pick a place on the map. */
    isShown: (): boolean => !mobileTopChrome.hidden,
    isFocused: (chip: PhoneChip): boolean =>
      document.activeElement === topBar.getChip(chip),
    /** Move focus to a chip, or to the filters if it is hidden. */
    focusChip(chip: PhoneChip): void {
      const chipEl = topBar.getChip(chip);
      (chipEl.hidden ? topBar.getChip("filters") : chipEl).focus();
    },
  };
}
