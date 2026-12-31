/** Choose the ways to get to the station, and say how they combine. */
import { useState } from "react";
import type { AppState } from "../../state/appState";
import {
  ACCESS_WAYS,
  capAccessMins,
  hasWay,
  MIN_DRIVE_SAVING_MINS,
  nameWays,
  type AccessMode,
} from "../../worker/types";
import { DEFAULT_PARKING_GBP } from "../monthlyCost";
import { TickBoxes } from "./fields";
import type { FilterProps } from "./view";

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

export function AccessWays({ state, handlers }: FilterProps) {
  const { accessMode, hasCycles, hasDrives } = state;
  // Hold the settings that were in use, so that any change ends the message.
  const [refusedIn, setRefusedIn] = useState<AppState>();
  const hasData = { walk: true, cycle: hasCycles, drive: hasDrives };
  // Screen readers read this out too, as the box appears to do nothing.
  const [note, details = ""] =
    refusedIn === state
      ? ["Keep at least one way ticked."]
      : describeWays(state);
  return (
    <div className="access-ways">
      <TickBoxes
        className="access-ways__boxes"
        boxClassName="access-way"
        aria-label="Ways to get to the station"
        boxes={ACCESS_WAYS.map((way) => ({
          value: way,
          label: formatWays(way),
          isTicked: hasWay(accessMode, way),
          disabled: !hasData[way],
        }))}
        onTick={(ways) => {
          if (ways.length === 0) setRefusedIn(state);
          else handlers.onAccessModeChange(ways.join(",") as AccessMode);
        }}
      />
      <p className="snap-caption" role="status">
        <span>{note}</span>
        <span className="access-ways__details">
          {details && ` ${details}`}
        </span>
      </p>
    </div>
  );
}
