/** Show the pills over the map: what the data covers, and live TfL status. */
import type { CommuteMapController } from "../map/mapController";
import type { ControlPanel } from "../ui/controlPanel";
import { describeCoverageGap } from "../ui/coverageBadge";
import { createMapNotices } from "../ui/mapNotices";
import type { ShortlistPanel } from "../ui/topAreas/panel";
import { TflStatusPoller, type TflStatusSnapshot } from "../ui/tflStatus";
import { OLD_BROWSER_NOTICE } from "../worker/types";
import { state } from "./store";
import { isMobileViewport } from "./viewport";

export type LineStatuses = TflStatusSnapshot["byLine"];

export interface StatusPillsNeeds {
  readonly bannerHost: HTMLElement;
  readonly mapController: Pick<CommuteMapController, "setLiveStatuses">;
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

  const notices = createMapNotices(topPillsHost, {
    onOpen() {
      controlPanel.closeSavedPopover(false);
      shortlistPanel.collapse();
      const hidesDetails = isMobileViewport() && state.selectedHexId !== null;
      if (hidesDetails) dismissInspectorForMobileSheet();
      if (closeSheets() || hidesDetails) refreshControlPanel();
    },
    onRefresh: () => void tflStatusPoller.refresh(),
  });

  const tflStatusPoller = new TflStatusPoller({
    onUpdate: (snapshot: TflStatusSnapshot | null) => {
      liveTflStatus = snapshot;
      refreshStatusPills();
      mapController.setLiveStatuses(snapshot?.byLine ?? null);
      showLineStatuses();
    },
    onLoadingChange: notices.setLoading,
  });

  function refreshStatusPills(): void {
    const isPicking = state.interactionMode !== "inspect";
    notices.update({
      // The source starts as the demo, so wait until its areas are drawn.
      isDemo: state.engineSource === "demo" && state.cells.length > 0,
      isBrowserOld: state.snapshotNotice === OLD_BROWSER_NOTICE,
      gap:
        isPicking || state.selectedHexId !== null
          ? null
          : describeCoverageGap(state.engineSource, state.snapshotModes),
      status: liveTflStatus,
      isStatusHidden: isPicking,
    });
  }

  return {
    topPillsHost,
    closePopovers: notices.close,
    refreshStatusPills,
    getLineStatuses: (): LineStatuses | undefined => liveTflStatus?.byLine,
    startLiveStatus: (): void => tflStatusPoller.start(),
    /** Stop, and clear any disruptions already on the map. */
    stopLiveStatus(): void {
      tflStatusPoller.dispose();
      liveTflStatus = null;
      mapController.setLiveStatuses(null);
    },
    dispose(): void {
      tflStatusPoller.dispose();
      notices.dispose();
    },
  };
}
