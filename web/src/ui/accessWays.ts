import type { AppState } from "../state/appState";
import {
  ACCESS_WAYS,
  capAccessMins,
  hasWay,
  MIN_DRIVE_SAVING_MINS,
  nameWays,
  type AccessMode,
} from "../worker/types";
import { DEFAULT_PARKING_GBP } from "./monthlyCost";

/** Name the ways in a mix to start a line, such as "Walk or drive". */
export function formatWays(mode: AccessMode): string {
  const name = nameWays(mode);
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** Say how the ways that are ticked combine, then the finer details. */
function describeWays(state: AppState): [string, string?] {
  const { accessMode, maxAccessMins, hasCycles, hasDrives } = state;
  if (state.drivesFailed) {
    return ["Drive times didn't load. To try again, tick Drive."];
  }
  const drives = hasWay(accessMode, "drive");
  if (drives && !state.drivesReady) return ["Loading drive times\u2026"];
  const missing = [!hasCycles && "cycling", !hasDrives && "driving"].filter(Boolean);
  const main = [
    accessMode === "drive"
      ? "Only stations outside London have driving times, so this leaves out most of London. To see it, tick Walk or Cycle too."
      : drives
        ? `The map uses the quickest way you tick, but drives only if that saves at least ${MIN_DRIVE_SAVING_MINS} min. Only stations outside London have driving times.`
        : "The map uses the quickest way you tick.",
    missing.length > 0 && `This map has no ${missing.join(" or ")} times.`,
  ];
  const details = [
    drives &&
      `Drives take up to ${capAccessMins("drive", maxAccessMins)} min, including 5 min to park and walk in. Parking is often about \u00a3${DEFAULT_PARKING_GBP} a day.`,
    hasWay(accessMode, "cycle") &&
      capAccessMins("cycle", maxAccessMins) < maxAccessMins &&
      `Cycle rides take up to ${capAccessMins("cycle", maxAccessMins)} min.`,
  ];
  return [main.filter(Boolean).join(" "), details.filter(Boolean).join(" ")];
}

/** Build a tick box for each way to the station, above how they combine. */
export function buildAccessWays(onChange: (mode: AccessMode) => void) {
  const root = document.createElement("div");
  root.className = "access-ways";
  root.innerHTML = `
    <div class="access-ways__boxes" role="group" aria-label="Ways to get to the station">
      ${ACCESS_WAYS.map((way) => `<label class="access-way"><input type="checkbox" value="${way}"><span>${formatWays(way)}</span></label>`).join("")}
    </div>
    <p class="snap-caption" role="status"><span></span><span class="access-ways__details"></span></p>`;
  const boxes = [...root.querySelectorAll("input")];
  const [note, details] = root.querySelectorAll("p span");
  root.addEventListener("change", ({ target }) => {
    const ticked = boxes.filter((box) => box.checked).map((box) => box.value);
    if (ticked.length > 0) {
      onChange(ticked.join(",") as AccessMode);
      return;
    }
    // Screen readers read this out too, as the box appears to do nothing.
    (target as HTMLInputElement).checked = true;
    note!.textContent = "Keep at least one way ticked.";
    details!.textContent = "";
  });
  return {
    root,
    update(state: AppState): void {
      const hasData = { walk: true, cycle: state.hasCycles, drive: state.hasDrives };
      ACCESS_WAYS.forEach((way, i) => {
        boxes[i]!.checked = hasWay(state.accessMode, way);
        boxes[i]!.disabled = !hasData[way];
      });
      const [main, more = ""] = describeWays(state);
      note!.textContent = main;
      details!.textContent = more && ` ${more}`;
    },
  };
}
