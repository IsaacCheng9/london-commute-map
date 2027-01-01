/** Say that the next click on the map sets a workplace, with a way out. */
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { AppState } from "../state/appState";

interface BannerProps {
  readonly state: AppState;
  readonly onCancel: () => void;
}

function Banner({ state, onCancel }: BannerProps) {
  const target =
    state.interactionMode === "drop_b"
      ? "Workplace B"
      : state.coupleMode
        ? "Workplace A"
        : "your workplace";
  // The banner's own Cancel button is enough on a touchscreen.
  const text = window.matchMedia?.("(pointer: coarse)").matches
    ? `Tap anywhere on the map to set ${target}`
    : `Click anywhere on the map to set ${target} \u00b7 Esc to cancel`;
  return (
    <>
      <span className="map-pick-banner__text">{text}</span>
      <button
        type="button"
        className="map-pick-banner__cancel"
        onClick={onCancel}
      >
        Cancel
      </button>
    </>
  );
}

export function createMapPickBanner(
  root: HTMLElement,
  onCancel: BannerProps["onCancel"],
) {
  root.className = "map-pick-banner";
  root.setAttribute("role", "status");
  root.setAttribute("aria-live", "polite");
  root.hidden = true;
  const react = createRoot(root);
  return {
    update(state: AppState): void {
      root.hidden = state.interactionMode === "inspect";
      if (root.hidden) return;
      root.classList.toggle(
        "map-pick-banner--b",
        state.interactionMode === "drop_b",
      );
      flushSync(() =>
        react.render(<Banner state={state} onCancel={onCancel} />),
      );
    },
  };
}
