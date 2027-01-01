/**
 * Split each neighbourhood figure into five steps, from best to worst. The
 * dots, the words and the map's colours all read these, so that they never
 * disagree. Fixed limits also keep colours the same when the data is updated.
 */

/** 1 for the best step to 5 for the worst. */
export type Step = 1 | 2 | 3 | 4 | 5;

export interface FigureScale {
  /** The first figure in each step after the best one, as stored. */
  readonly starts: readonly [number, number, number, number];
  readonly moreIsBetter?: true;
  /** Marks an area without a figure, if any can lack one. */
  readonly unknown?: number;
}

/**
 * These are round numbers near the fifths of the map in December 2026, so that
 * a colour also compares an area with the rest. The first two steps are only
 * for figures that are good in themselves, and the last two never are.
 */
export const SCALES = {
  // Everywhere with a walk uses the same limits, so that 12 minutes is never
  // one colour for a park and another for a gym.
  walk: { starts: [6, 11, 21, 31] },
  // Few areas have a hospital close by, and most trips to one aren't on foot.
  hospital: { starts: [16, 31, 46, 61] },
  noise: { starts: [47, 51, 55, 60], unknown: 255 },
  flood: { starts: [2, 5, 10, 30], unknown: 255 },
  // Air is in tenths. Only air within the World Health Organization's
  // guidelines, 10 for NO2 and 5 for PM2.5, can be green.
  no2: { starts: [81, 101, 151, 201], unknown: 0 },
  // Nowhere is within the guideline yet.
  pm25: { starts: [41, 51, 81, 91], unknown: 0 },
  green: { starts: [20, 15, 10, 5], moreIsBetter: true, unknown: 255 },
  broadband: { starts: [100, 90, 70, 50], moreIsBetter: true, unknown: 255 },
  // Almost everyone can get 30 Mbps, so lacking it is worse.
  mbps30: { starts: [100, 95, 90, 80], moreIsBetter: true, unknown: 255 },
  // Crimes per 1,000 residents, near the fifths of London, not of the map.
  crime: { starts: [40, 60, 80, 110] },
} as const satisfies Readonly<Record<string, FigureScale>>;

/** One colour for each step, which also differ in brightness. */
export const STEP_COLOURS = [
  "#2a9d8f",
  "#74b47e",
  "#e6b34a",
  "#e76f51",
  "#9b1d36",
] as const;

export function findStep(
  { starts, moreIsBetter }: FigureScale,
  value: number,
): Step {
  const passed = starts.filter((start) =>
    moreIsBetter ? value < start : value >= start,
  );
  return (passed.length + 1) as Step;
}

/** Say what each step covers, such as '47-50 dB', for the map's key. */
export function labelSteps(
  { starts, moreIsBetter }: FigureScale,
  unit = "",
): string[] {
  const rising = moreIsBetter ? [...starts].reverse() : starts;
  const labels = [0, ...rising].map((start, i) => {
    const next = rising[i];
    return next === undefined
      ? `${start}${unit}+`
      : `${start}\u2013${next - 1}${unit}`;
  });
  return moreIsBetter ? labels.reverse() : labels;
}
