import type { AppState } from "../state/appState";
import { WALK_SPEED_OPTIONS, type WalkSpeed } from "../worker/types";
import { WALK_SPEEDS_KMH } from "../worker/walkSpeed";

/** Build the walking speed menu for More options. */
export function buildWalkSpeedRow(onChange: (speed: WalkSpeed) => void) {
  const root = document.createElement("div");
  root.className = "inline-control-row";
  const label = document.createElement("label");
  label.className = "inline-control-row__label";
  label.htmlFor = "walk-speed-select";
  label.textContent = "Walking";
  const select = document.createElement("select");
  select.id = label.htmlFor;
  select.className = "time-row__select time-row__trip-select";
  for (const speed of WALK_SPEED_OPTIONS) {
    const name = `${speed[0]!.toUpperCase()}${speed.slice(1)}`;
    select.append(new Option(`${name} (${WALK_SPEEDS_KMH[speed]} km/h)`, speed));
  }
  select.addEventListener("change", () => onChange(select.value as WalkSpeed));
  root.append(label, select);
  return {
    root,
    update({ walkSpeed, engineSource }: AppState): void {
      select.disabled = engineSource === "demo";
      select.title = select.disabled ? "The demo has one walking speed" : "";
      select.value = walkSpeed;
    },
  };
}
