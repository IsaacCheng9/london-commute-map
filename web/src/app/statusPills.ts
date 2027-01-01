/** Show the pills over the map: what the data covers, and live TfL status. */
import type { CommuteMapController } from "../map/mapController";
import type { ControlPanel } from "../ui/controlPanel";
import { ADDING_BUSES, areBusesComing } from "../state/appState";
import { describeCoverageGap } from "../ui/coverageBadge";
import { createMapNotices, type MapNotice } from "../ui/mapNotices";
import type { ShortlistPanel } from "../ui/topAreas/panel";
import { TflStatusPoller, type TflStatusSnapshot } from "../ui/tflStatus";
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
  readonly addWalking: () => void;
  readonly refreshControlPanel: () => void;
  /** Set only when this visit carries on with the last search. */
  readonly onStartAgain?: () => void;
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
  addWalking,
  refreshControlPanel,
  onStartAgain,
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
    onStartAgain,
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

  /** List what the map lacks or makes up, and what to do about it. */
  function listNotices(): MapNotice[] {
    // The address keeps the real map's settings, so they all come back.
    const onAction = (): void => window.location.reload();
    if (state.engineSource === "demo") {
      const retry = { action: "Try the real map", onAction };
      const canRetry = state.loadFailure === "data";
      return [{ text: "Made-up figures", ...(canRetry ? retry : {}) }];
    }
    const notices: MapNotice[] = [];
    if (state.accessMode === "drive" && state.drivesReady) {
      const text = "No driving times in most of London";
      notices.push({ text, action: "Add walking", onAction: addWalking });
    }
    if (state.busTimes === "failed" && state.includeBuses) {
      notices.push({ text: "Buses didn't load", action: "Try again", onAction });
    }
    return notices;
  }

  function refreshStatusPills(): void {
    const isPicking = state.interactionMode !== "inspect";
    const shown = listNotices();
    notices.update({
      notices: shown,
      // The key and the area details show this one.
      news: [
        ...shown.map(({ text }) => text),
        ...(areBusesComing(state) && state.cells.length > 0
          ? [ADDING_BUSES]
          : []),
      ],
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
