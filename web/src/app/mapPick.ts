/** Pick a workplace by tapping the map, with a banner that says so. */
import type {
  CommuteMapController,
  MapInteractionMode,
} from "../map/mapController";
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
  const mapPickBanner = document.createElement("div");
  mapPickBanner.className = "map-pick-banner";
  mapPickBanner.setAttribute("role", "status");
  mapPickBanner.setAttribute("aria-live", "polite");
  mapPickBanner.hidden = true;
  const mapPickText = document.createElement("span");
  mapPickText.className = "map-pick-banner__text";
  const mapPickCancelBtn = document.createElement("button");
  mapPickCancelBtn.type = "button";
  mapPickCancelBtn.className = "map-pick-banner__cancel";
  mapPickCancelBtn.textContent = "Cancel";
  mapPickCancelBtn.addEventListener("click", () => cancelMapPick());
  mapPickBanner.append(mapPickText, mapPickCancelBtn);
  bannerHost.appendChild(mapPickBanner);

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

  function refreshMapPickBanner(): void {
    const active = state.interactionMode !== "inspect";
    mapPickBanner.hidden = !active;
    if (!active) return;

    mapPickBanner.classList.toggle(
      "map-pick-banner--b",
      state.interactionMode === "drop_b",
    );
    const target = !state.coupleMode
      ? "your workplace"
      : state.interactionMode === "drop_b"
        ? "Workplace B"
        : "Workplace A";
    // The banner's own Cancel button is enough on a touchscreen.
    mapPickText.textContent = window.matchMedia?.("(pointer: coarse)").matches
      ? `Tap anywhere on the map to set ${target}`
      : `Click anywhere on the map to set ${target} \u00b7 Esc to cancel`;
  }

  return {
    onPinDropped,
    onToggleDropPin,
    cancelMapPick,
    refreshMapPickBanner,
  };
}
