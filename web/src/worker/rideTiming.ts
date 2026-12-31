export type RideTimingArgs = [
  boardStop: number,
  alightStop: number,
  departureMins: number,
  /** When the whole journey shown ends. */
  arrivalMins: number,
  windowMask: number,
  maxChanges: number,
  officeStops: Uint16Array,
  officeWalks: Uint8Array,
  homeHex: number | undefined,
  accessMode: number,
  maxAccessMins: number,
];

/** The minutes lost, services an hour, and each gap, or as many as are known. */
export type RideFigures = ArrayLike<number>;

/** Say which part of a journey a ride is. */
interface RidePlace {
  /** Set only with two workplaces. */
  readonly workplace?: "A" | "B";
  /** Station to name, left out for a journey's first ride. */
  readonly from?: string;
  /** Station to name, left out for a journey's last ride. */
  readonly to?: string;
}

/** Every ride that area details show, ready to be timed. */
export interface RidesRequest {
  /** Tells the timetables with and without buses apart, as stops differ. */
  readonly numStops: number;
  readonly rides: readonly (RidePlace & { readonly args: RideTimingArgs })[];
}

/** How often the ride that matters most leaves, and the cost of missing it. */
export interface RideTiming extends RidePlace {
  readonly perHour: number;
  readonly gapsMins: readonly number[];
  /** Null when the later arrival is beyond the timetable's hours. */
  readonly minsLost: number | null;
}

/** Longest gap, and longest delay, that nobody needs to plan around. */
export const FREQUENT_MINS = 10;
const UNKNOWN = 65535;

/**
 * Pick the ride that costs the most time to miss, or if none costs much, the
 * ride with the longest gap. A half-hourly train then comes before a frequent
 * bus, even when missing the bus costs a few minutes more.
 *
 * Count an unknown cost as the largest, so that it never passes for small. An
 * unknown gap matters only for a ride that costs much, as nothing is then said.
 */
export function pickRide(
  { rides }: RidesRequest,
  figures: readonly RideFigures[],
): RideTiming | null {
  let worst: RideTiming | undefined;
  let worstRank = -1;
  rides.forEach(({ args: _, ...place }, i) => {
    const [lost = UNKNOWN, perHour = 0, ...gapsMins] = Array.from(figures[i]!);
    const cost = lost > FREQUENT_MINS ? lost : 0;
    const unknownGap = cost > 0 ? UNKNOWN : 0;
    const longest = gapsMins.length > 0 ? Math.max(...gapsMins) : unknownGap;
    const rank = cost * (UNKNOWN + 1) + longest;
    if (rank <= worstRank) return;
    worstRank = rank;
    const minsLost = lost === UNKNOWN ? null : lost;
    worst = { ...place, perHour, gapsMins, minsLost };
  });
  return worst?.gapsMins.length ? worst : null;
}
