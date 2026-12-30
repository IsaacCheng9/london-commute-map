import { QUICK_TRIP_PRESETS } from "../src/worker/quickTripPresets";
import type {
  HexExplanation,
  QuickTripPlaceTime,
  QuickTripTimes,
} from "../src/worker/types";

export const NO_TIMES: QuickTripTimes = {
  scheduledMins: null,
  p50Mins: null,
  p90Mins: null,
};

/** Make each view's time differ, so a test cannot pass with the wrong one. */
export const timesFrom = (p90Mins: number): QuickTripTimes => ({
  scheduledMins: p90Mins - 12,
  p50Mins: p90Mins - 7,
  p90Mins,
});

/** Time the fixed places from their P90 minutes, or null when left out. */
export const presetTimes = (
  p90ByName: Readonly<Record<string, number | null>>,
): readonly QuickTripPlaceTime[] =>
  QUICK_TRIP_PRESETS.map((preset) => {
    const p90Mins = p90ByName[preset.label] ?? null;
    return { ...preset, times: p90Mins === null ? NO_TIMES : timesFrom(p90Mins) };
  });

/** Return an area's times to one of the fixed places. */
export const tripTo = (
  { quickTrips }: Pick<HexExplanation, "quickTrips">,
  name: string,
): QuickTripTimes =>
  quickTrips!.presets.find(({ label }) => label === name)!.times;

/** Join place times as the details do, keeping each and its dot on one line. */
export const tripLine = (...trips: string[]): string =>
  trips.map((trip) => trip.replaceAll(" ", "\u00a0")).join("\u00a0\u00b7 ");
