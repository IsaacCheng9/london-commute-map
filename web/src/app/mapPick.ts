/** Pick a workplace by tapping the map, with a banner that says so. */
import type {
  CommuteMapController,
  MapInteractionMode,
} from "../map/mapController";
import { createMapPickBanner } from "../ui/mapPickBanner";
import { state, type SetState } from "./store";

export interface MapPickNeeds {
  readonly bannerHost: HTMLElement;
  readonly setState: SetState<
    "interactionMode" | "mobileSheetExpanded" | "pinA" | "pinB" | "coupleMode"
  >;
  readonly mapController: Pick<CommuteMapController, "setInteractionMode">;
  readonly recomputeIsochrone: () => Promise<void>;
  readonly refreshControlPanel: () => void;
}

export function createMapPick({
  bannerHost,
  setState,
  mapController,
  recomputeIsochrone,
  refreshControlPanel,
}: MapPickNeeds) {
  const bannerEl = document.createElement("div");
  bannerHost.appendChild(bannerEl);
  const banner = createMapPickBanner(bannerEl, cancelMapPick);

  function onPinDropped(slot: "A" | "B", lng: number, lat: number): void {
    const label = `Pinned location (${lat.toFixed(3)}, ${lng.toFixed(3)})`;
    if (slot === "A") {
      setState({
        pinA: { lng, lat, label },
        interactionMode: "inspect",
      });
    } else {
      setState({
        pinB: { lng, lat, label },
        coupleMode: true,
        interactionMode: "inspect",
      });
    }
    mapController.setInteractionMode("inspect");
    void recomputeIsochrone();
  }

  function onToggleDropPin(targetMode: MapInteractionMode): void {
    const nextMode: MapInteractionMode =
      state.interactionMode === targetMode ? "inspect" : targetMode;
    setState({
      interactionMode: nextMode,
      mobileSheetExpanded:
        nextMode === "inspect" ? state.mobileSheetExpanded : false,
    });
    mapController.setInteractionMode(nextMode);
    refreshControlPanel();
  }

  function cancelMapPick(): void {
    if (state.interactionMode === "inspect") return;
    setState({ interactionMode: "inspect" });
    mapController.setInteractionMode("inspect");
    refreshControlPanel();
  }

  return {
    onPinDropped,
    onToggleDropPin,
    cancelMapPick,
    refreshMapPickBanner: (): void => banner.update(state),
  };
}
