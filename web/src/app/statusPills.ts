/** Show the pills over the map: what the data covers, and live TfL status. */
import type { CommuteMapController } from "../map/mapController";
import type { ControlPanel } from "../ui/controlPanel";
import { CoverageBadge } from "../ui/coverageBadge";
import { viewLines } from "../ui/figureInfo";
import type { ShortlistPanel } from "../ui/shortlistPanel";
import { TflStatusPoller, type TflStatusSnapshot } from "../ui/tflStatus";
import { TflStatusControl } from "../ui/tflStatusControl";
import type { MapTotals } from "./mapTotals";
import { state } from "./store";
import { isMobileViewport } from "./viewport";

export type LineStatuses = TflStatusSnapshot["byLine"];

export interface StatusPillsNeeds {
  readonly bannerHost: HTMLElement;
  readonly mapController: Pick<CommuteMapController, "setLiveStatuses">;
  readonly totals: Pick<MapTotals, "awaitsExtras" | "drawnMode">;
  readonly controlPanel: Pick<ControlPanel, "closeSavedPopover">;
  readonly shortlistPanel: Pick<ShortlistPanel, "collapse">;
  /** Mark disrupted lines in the area details, if they are open. */
  readonly showLineStatuses: () => void;
  readonly closeSheets: () => boolean;
  readonly dismissInspectorForMobileSheet: () => void;
  readonly refreshControlPanel: () => void;
}

export type StatusPills = ReturnType<typeof createStatusPills>;

export function createStatusPills({
  bannerHost,
  mapController,
  totals,
  controlPanel,
  shortlistPanel,
  showLineStatuses,
  closeSheets,
  dismissInspectorForMobileSheet,
  refreshControlPanel,
}: StatusPillsNeeds) {
  let liveTflStatus: TflStatusSnapshot | null = null;

  const topPillsHost = document.createElement("div");
  topPillsHost.className = "map-top-pills";
  bannerHost.appendChild(topPillsHost);

  const demoPill = document.createElement("span");
  demoPill.className = "pill pill--demo";
  demoPill.textContent = "Demo mode: made-up figures";
  demoPill.hidden = true;
  const viewLine = document.createElement("p");
  viewLine.className = "map-view-line";
  viewLine.hidden = true;
  topPillsHost.append(viewLine, demoPill);

  const coverageBadge = new CoverageBadge(topPillsHost, {
    onPopoverOpenChange: (open: boolean) => {
      if (open) {
        controlPanel.closeSavedPopover(false);
        tflStatusControl.closePopover();
        shortlistPanel.collapse();
        if (closeSheets()) refreshControlPanel();
      }
    },
  });

  const tflStatusPoller = new TflStatusPoller({
    onUpdate: (snapshot: TflStatusSnapshot | null) => {
      liveTflStatus = snapshot;
      refreshTflStatusControl();
      mapController.setLiveStatuses(snapshot?.byLine ?? null);
      showLineStatuses();
    },
    onLoadingChange: (loading: boolean) => {
      tflStatusControl.setLoading(loading);
    },
  });

  const tflStatusControl = new TflStatusControl(topPillsHost, {
    onRefresh: () => {
      void tflStatusPoller.refresh();
    },
    onPopoverOpenChange: (open: boolean) => {
      if (open) {
        controlPanel.closeSavedPopover(false);
        coverageBadge.closePopover();
        shortlistPanel.collapse();
        const dismissedInspector =
          isMobileViewport() && state.selectedHexId !== null;
        if (dismissedInspector) {
          dismissInspectorForMobileSheet();
        }
        const closedSheet = closeSheets();
        if (dismissedInspector || closedSheet) {
          refreshControlPanel();
        }
      }
    },
  });

  function refreshCoverageBadge(): void {
    const suppressed =
      state.interactionMode !== "inspect" || state.selectedHexId !== null;
    coverageBadge.update(state.engineSource, state.snapshotModes, suppressed);
  }

  function refreshTflStatusControl(): void {
    const suppressed = state.interactionMode !== "inspect";
    tflStatusControl.update(liveTflStatus, suppressed);
  }

  return {
    topPillsHost,
    closePopovers(): void {
      coverageBadge.closePopover();
      tflStatusControl.closePopover();
    },
    refreshStatusPills(): void {
      viewLine.textContent = viewLines[totals.drawnMode];
      viewLine.hidden =
        state.overlayMode !== "commute" ||
        state.interactionMode !== "inspect" ||
        state.cells.length === 0 ||
        totals.awaitsExtras();
      // The source starts as the demo, so wait until its areas are drawn.
      demoPill.hidden =
        state.engineSource !== "demo" || state.cells.length === 0;
      refreshCoverageBadge();
      refreshTflStatusControl();
    },
    getLineStatuses: (): LineStatuses | undefined => liveTflStatus?.byLine,
    startLiveStatus: (): void => tflStatusPoller.start(),
    /** Stop, and clear any disruptions already on the map. */
    stopLiveStatus(): void {
      tflStatusPoller.dispose();
      liveTflStatus = null;
      mapController.setLiveStatuses(null);
    },
    dispose: (): void => tflStatusPoller.dispose(),
  };
}
