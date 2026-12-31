/** Keep the current home, and explain its commute to compare areas with. */
import {
  getHomeHex,
  saveCurrentHome,
  type CurrentHome,
  type HomeDetails,
} from "../state/currentHome";
import type { ControlPanel } from "../ui/controlPanel";
import type { HomeView } from "../ui/homeComparison";
import type { AreaRoutesRequest } from "../worker/types";
import {
  SupersededRequestError,
  type RouterWorkerClient,
} from "../worker/workerClient";
import { state, type SetState } from "./store";

export interface HomeNeeds {
  readonly setState: SetState<"home" | "homeDetails">;
  readonly workerClient: Pick<RouterWorkerClient, "explainHome">;
  readonly controlPanel: Pick<ControlPanel, "currentHome">;
  readonly times: {
    readonly revision: number;
    readonly isCurrent: () => boolean;
  };
  readonly getRouteRequest: () => Required<AreaRoutesRequest>;
  /** Compare the open area with home. */
  readonly showHomeInDetails: (home: HomeView) => void;
  readonly refreshComparisonPanel: (only: "home") => void;
}

export function createHome({
  setState,
  workerClient,
  controlPanel,
  times,
  getRouteRequest,
  showHomeInDetails,
  refreshComparisonPanel,
}: HomeNeeds) {
  let homeRequest = "";

  function setHome(home: CurrentHome | null): void {
    saveCurrentHome(home);
    useHome(home);
  }

  /** Switch home, keeping its details when only the cost changes. */
  function useHome(home: CurrentHome | null): void {
    const moved =
      !home || !state.home || getHomeHex(home) !== getHomeHex(state.home);
    if (moved) homeRequest = "";
    setState({ home, ...(moved ? { homeDetails: undefined } : {}) });
    showHome();
    void refreshHome();
  }

  function showHome(): void {
    controlPanel.currentHome.update(state);
    showHomeInDetails(state);
    refreshComparisonPanel("home");
  }

  /**
   * Explain home with the current settings, unless that is already done or
   * nothing on screen would show it.
   */
  async function refreshHome(): Promise<void> {
    const { home, homeDetails: known, cells } = state;
    if (
      !home ||
      (known && known !== "failed") ||
      state.loading ||
      !times.isCurrent()
    ) {
      return;
    }
    const h3Index = getHomeHex(home);
    const request = `${times.revision} ${h3Index}`;
    let homeDetails: HomeDetails = "off-map";
    if (cells.some((cell) => cell.h3Index === h3Index)) {
      const shown = state.explanation !== null || state.comparisonOpen;
      if (!shown || request === homeRequest) return;
      homeRequest = request;
      try {
        homeDetails = await workerClient.explainHome({
          h3Index,
          ...getRouteRequest(),
        });
      } catch (error) {
        if (error instanceof SupersededRequestError) return;
        homeDetails = "failed";
      }
      if (request !== homeRequest) return;
      homeRequest = "";
    } else if (state.busesLoading && state.includeBuses) {
      // Buses can still add areas that have no station.
      return;
    }
    setState({ homeDetails });
    showHome();
  }

  return {
    setHome,
    useHome,
    showHome,
    refreshHome,
    /** Ask again, as the settings behind the last request have changed. */
    forgetRequest(): void {
      homeRequest = "";
    },
  };
}
