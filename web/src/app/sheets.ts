/** Decide which panels are open, as small windows have room for only one. */
import type { ControlPanel } from "../ui/controlPanel";
import type { ShortlistPanel } from "../ui/topAreas/panel";
import type { MapView } from "./mapView";
import type { PhoneBar } from "./phoneBar";
import { state, type SetState } from "./store";
import {
  COMPACT_QUERY,
  canDockList,
  getLayout,
  isCompactViewport,
  isMobileViewport,
  isOnePanelViewport,
  isShown,
} from "./viewport";

export interface SheetsNeeds {
  readonly bannerHost: HTMLElement;
  readonly panelEl: HTMLElement;
  readonly setState: SetState<"mobileSheetExpanded" | "comparisonOpen">;
  readonly controlPanel: Pick<ControlPanel, "closeSavedPopover">;
  readonly shortlistPanel: Pick<ShortlistPanel, "collapse" | "isExpanded">;
  readonly phoneBar: Pick<PhoneBar, "focusChip" | "isShown">;
  readonly checkAgain: MapView["checkAgain"];
  readonly closePopovers: () => void;
  readonly countCompared: () => number;
  readonly dismissInspectorForMobileSheet: () => void;
  readonly refreshOpenInspector: () => void;
  readonly refreshControlPanel: () => void;
}

export function createSheets({
  bannerHost,
  panelEl,
  setState,
  controlPanel,
  shortlistPanel,
  phoneBar,
  checkAgain,
  closePopovers,
  countCompared,
  dismissInspectorForMobileSheet,
  refreshOpenInspector,
  refreshControlPanel,
}: SheetsNeeds) {
  let lastFocused: HTMLElement | null = null;

  function toggleMobileFiltersSheet(): void {
    const nextExpanded = !state.mobileSheetExpanded;
    const activeEl = document.activeElement;
    const focusInFiltersContent =
      !nextExpanded &&
      activeEl instanceof Element &&
      panelEl.contains(activeEl) &&
      activeEl.closest(".control-panel__mobile-toggle") === null;
    if (nextExpanded) {
      shortlistPanel.collapse();
      closePopovers();
      dismissInspectorForMobileSheet();
    }
    setState({
      mobileSheetExpanded: nextExpanded,
      ...(nextExpanded && state.comparisonOpen
        ? { comparisonOpen: false }
        : {}),
    });
    refreshControlPanel();
    if (focusInFiltersContent && isMobileViewport() && phoneBar.isShown()) {
      phoneBar.focusChip("filters");
    }
  }

  /** Close the filter sheet and comparison, and return whether one was open. */
  function closeSheets(): boolean {
    if (!state.mobileSheetExpanded && !state.comparisonOpen) return false;
    setState({ mobileSheetExpanded: false, comparisonOpen: false });
    return true;
  }

  /** Close whatever would cover the details of an area on the map. */
  function makeWayForDetails(): void {
    controlPanel.closeSavedPopover(false);
    if (!canDockList()) shortlistPanel.collapse();
    closePopovers();
    if (isOnePanelViewport()) closeSheets();
  }

  /** Reopen folded filters, where a place that was just added can be edited. */
  function showFilters(): void {
    const panelOpen = bannerHost.classList.contains("app-shell--panel-open");
    const canFold = isMobileViewport() || (isCompactViewport() && panelOpen);
    if (canFold && !state.mobileSheetExpanded) {
      toggleMobileFiltersSheet();
    }
  }

  function reconcileMobileSheetsOnResize(): void {
    if (!isMobileViewport()) {
      refreshControlPanel();
      checkAgain();
      return;
    }
    const comparisonActive =
      state.comparisonOpen && countCompared() > 0;
    const shortlistActive = shortlistPanel.isExpanded();
    const inspectorActive =
      state.selectedHexId !== null || state.explanation !== null;

    if (comparisonActive) {
      if (shortlistActive) {
        shortlistPanel.collapse(false);
      }
      closePopovers();
      dismissInspectorForMobileSheet();
      if (state.mobileSheetExpanded) {
        setState({ mobileSheetExpanded: false });
      }
    } else if (shortlistActive) {
      closePopovers();
      dismissInspectorForMobileSheet();
      closeSheets();
    } else if (inspectorActive) {
      closePopovers();
      closeSheets();
    }
    refreshControlPanel();
  }

  let layout = getLayout();

  function handleLayoutChange(): void {
    // Paper is often narrower than the window, but printing must not change
    // the panels. The screen reports its own layout again afterwards.
    if (window.matchMedia("print").matches || layout === getLayout()) return;
    layout = getLayout();
    // Skip controls that were already hidden or removed before the resize.
    const lost = lastFocused;
    const wasShown = lost?.isConnected && !lost.closest("[hidden]");
    reconcileMobileSheetsOnResize();
    // Phones compare fewer areas, which its Compare button has to say.
    refreshOpenInspector();
    const active = document.activeElement;
    if (!lost || !wasShown) return;
    if (active !== document.body && active !== lost) return;
    // Moving the search box drops its focus, though it stays on screen.
    if (isShown(lost)) lost.focus({ preventScroll: true });
    else focusShownPanel(lost);
  }

  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    for (const query of ["(max-width: 768px)", COMPACT_QUERY]) {
      window
        .matchMedia(query)
        .addEventListener?.("change", handleLayoutChange);
    }
    // Browsers drop focus from a control that a resize hides before reporting
    // the resize, so remember it unless the user moved focus away themselves.
    document.addEventListener("focusin", ({ target }) => {
      lastFocused = target as HTMLElement;
    });
    document.addEventListener("focusout", () => {
      const dropped = document.activeElement === document.body;
      if (dropped && lastFocused && isShown(lastFocused)) lastFocused = null;
    });
  }

  /** Move focus to a panel on screen after hiding the one that held it. */
  function focusShownPanel(lost?: Element): void {
    const inFilters = lost?.closest(".control-panel, .mobile-chip--filters");
    for (const selector of [
      ...(inFilters ? [] : [".comparison-tray__close"]),
      ".control-panel__mobile-toggle",
      ".mobile-chip--filters",
      ".header-action-btn--saved",
    ]) {
      const button = bannerHost.querySelector<HTMLElement>(selector);
      if (button && isShown(button)) {
        button.focus({ preventScroll: true });
        return;
      }
    }
  }

  return {
    toggleMobileFiltersSheet,
    closeSheets,
    makeWayForDetails,
    showFilters,
    focusShownPanel,
  };
}
