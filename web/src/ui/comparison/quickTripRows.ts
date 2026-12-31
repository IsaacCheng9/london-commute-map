/** List the rows for how long trips other than the commute take. */
import { QUICK_TRIP_PRESETS } from "../../worker/quickTripPresets";
import {
  SATURDAY_HOME_LABEL,
  formatQuickTripLabel,
  formatSaturdayHome,
  getQuickTripMins,
  type PinInput,
} from "../../worker/types";
import type { Figure } from "../figure";
import { describeTrips, notes, tripsStatusText } from "../figureInfo";
import type { Column } from "./columns";
import { describeLastTrain } from "./journeyRows";
import type { ComparisonPanelViewState, TableHandlers } from "./panel";
import type { Row } from "./rows";

type Trips = ReturnType<typeof describeTrips>;

/** Say whether a trip is still being timed, or couldn't be. */
const describeUntimed = ({ exp }: Column): Figure | null =>
  exp
    ? {
        value: exp.quickTripsStatus === "failed" ? "Not timed" : "\u2026",
        isMuted: true,
      }
    : null;

/** Time the fixed places, or say once that an area reaches none of them. */
function describePresets({ exp }: Column, trips: Trips): Figure | null {
  if (!exp) return null;
  const { quickTrips, quickTripsStatus } = exp;
  const times = (quickTrips?.presets ?? []).map(({ label, times }) => ({
    label,
    mins: getQuickTripMins(times, trips.mode),
  }));
  if (times.every(({ mins }) => mins === null)) {
    const value =
      !quickTrips && quickTripsStatus
        ? tripsStatusText[quickTripsStatus]
        : trips.format(null);
    return { value, isMuted: true };
  }
  return {
    value: times
      .map(({ mins }) => (mins === null ? "\u2014" : trips.format(mins)))
      .join(" / "),
    title: times
      .map(({ label, mins }) => `${label} ${trips.format(mins)}`)
      .join(" \u00b7 "),
  };
}

function describePlace(
  column: Column,
  place: PinInput,
  trips: Trips,
): Figure | null {
  // Match by place, as columns refresh one at a time after an edit.
  const found = column.exp?.quickTrips?.places?.find(
    ({ label, lat, lng }) =>
      label === place.label && lat === place.lat && lng === place.lng,
  );
  if (!found) return describeUntimed(column);
  const mins = getQuickTripMins(found.times, trips.mode);
  return { value: trips.format(mins), isMuted: mins === null };
}

export function listQuickTripRows(
  view: ComparisonPanelViewState,
  columns: readonly Column[],
  { getLastTrain }: TableHandlers,
): readonly Row[] {
  // Show every row while timing, so that the ones below stay where they are.
  if (!columns.some(({ exp }) => exp?.quickTrips || exp?.quickTripsStatus)) {
    return [];
  }
  const trips = describeTrips(
    view.activeMode,
    columns.some(({ exp }) => exp?.weekdayQuickTrips),
  );
  const lastTrains = columns.map(({ hexId }) => getLastTrain?.(hexId)?.saturday);
  const presets = QUICK_TRIP_PRESETS.map(({ label }) => label).join(" / ");
  return [
    {
      metric: "quick-trips",
      label: formatQuickTripLabel(presets, trips.mode),
      hint: trips.hint,
      note: trips.note,
      figures: columns.map((column) => describePresets(column, trips)),
    },
    ...(view.quickTripPlaces ?? []).map((place, index) => ({
      metric: "quick-trip-place",
      id: `quick-trip-place ${index}`,
      label: formatQuickTripLabel(place.label, trips.mode),
      figures: columns.map((column) => describePlace(column, place, trips)),
    })),
    {
      metric: "saturday-home",
      label: SATURDAY_HOME_LABEL,
      note: notes.saturdayHome,
      figures: columns.map((column) => {
        const quickTrips = column.exp?.quickTrips;
        if (!quickTrips) return describeUntimed(column);
        const mins = quickTrips.saturdayHomeMins;
        return { value: formatSaturdayHome(mins), isMuted: mins == null };
      }),
    },
    ...(lastTrains.some(Boolean)
      ? [
          {
            metric: "last-saturday-train",
            label: "Last Saturday train from Soho",
            note: notes.lastSaturdayTrain,
            figures: lastTrains.map(describeLastTrain),
          },
        ]
      : []),
  ];
}
