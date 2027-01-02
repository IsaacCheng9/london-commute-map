import { HIGH_SPEED_SHIFT } from "./highSpeed";
import { SATURDAY_LATE_MASK, hasTripsInWindow } from "./routeStops";
import {
  fetchBinaryAssetWithTimeout,
  fetchPinnedAsset,
  type SnapshotManifest,
} from "./snapshotClient";
import type { LastTrain, LastTrainSearch, LastTrains } from "./types";
import type { LateTrainsRouter, WasmEngine, WasmRouterBindings } from "./wasmEngine";

const TIMEOUT_MS = 20_000;
/** The WINDOW_WEEKDAY_PM mask, which timetable_late.bin uses for the weeknight. */
const WEEKNIGHT_MASK = 4;
/** Skip a last train that takes this much longer than the usual late one. */
const MAX_EXTRA_MINS = 30;
/** Ordinary last trains have all left by 02:15, so a later one is a night train. */
const ALL_NIGHT_FROM_MINS = 26 * 60 + 15;
/** After a gap this long, the next trains are the first of the morning. */
const MAX_NIGHT_GAP_MINS = 90;

/**
 * Choose the last journey home worth taking. Each station near work has its
 * walk, then pairs of leaving and arriving times from the last to the first.
 */
export function chooseLastTrain(
  stations: readonly (readonly [walkMins: number, times: ArrayLike<number>])[],
): LastTrain | undefined {
  let soonest = Infinity;
  const journeys = stations
    .flatMap(([walkMins, times]) =>
      Array.from({ length: times.length / 2 }, (_, i) => ({
        train: times[2 * i]!,
        leave: times[2 * i]! - walkMins,
        arrive: times[2 * i + 1]!,
        mins: times[2 * i + 1]! - times[2 * i]! + walkMins,
      })),
    )
    .sort((a, b) => b.leave - a.leave || a.arrive - b.arrive)
    // Leave out any that a later one from another station catches up.
    .filter(({ arrive }) => arrive < soonest && (soonest = arrive));
  const byLength = journeys.map(({ mins }) => mins).sort((a, b) => a - b);
  const usual = byLength[Math.floor(byLength.length / 2)]!;
  let nightGapMins = 0;
  let last: number | undefined;
  let isAllNight = false;
  for (const { train, leave, mins } of journeys.reverse()) {
    if (mins > usual + MAX_EXTRA_MINS) continue;
    const gap = leave - (last ?? -Infinity);
    if (train >= ALL_NIGHT_FROM_MINS && gap > MAX_NIGHT_GAP_MINS) break;
    if (train >= 24 * 60 && last) nightGapMins = Math.max(nightGapMins, gap);
    last = leave;
    isAllNight = train >= ALL_NIGHT_FROM_MINS;
  }
  if (last === undefined) return undefined;
  return { leaveMins: last, ...(isAllNight && { nightGapMins }) };
}

type LateTrip = ReturnType<WasmEngine["lateTrip"]>;

/** Find an area's last trains, leaving out any not known or needed. */
export type LastTrainFinder = (
  trips: Readonly<Record<keyof LastTrains, LateTrip>>,
  search: LastTrainSearch,
) => LastTrains;

/** Download the late trains. Find none if this engine can't read the file. */
export async function loadLastTrains(
  baseUrl: string,
  manifest: SnapshotManifest,
  { LateTrains }: WasmRouterBindings,
  fetchImpl: typeof fetch = fetch,
): Promise<LastTrainFinder> {
  // The manifest's own immutable copy when it names one. Both attempts share
  // one time limit.
  const end = performance.now() + TIMEOUT_MS;
  const timetable = await fetchPinnedAsset(
    baseUrl,
    "timetable_late.bin",
    manifest,
    fetchImpl,
    (url) => fetchBinaryAssetWithTimeout(url, fetchImpl, end - performance.now()),
  );
  let router: LateTrainsRouter;
  try {
    router = new LateTrains!(timetable);
  } catch {
    return () => ({});
  }
  const highSpeed = hasTripsInWindow(timetable, 0xff << HIGH_SPEED_SHIFT);
  // Older data has only the weeknight.
  const hasSaturday = hasTripsInWindow(timetable, SATURDAY_LATE_MASK);
  const find = (
    { targets, homeStops }: LateTrip,
    night: number,
    search: LastTrainSearch,
  ) => {
    const shift = highSpeed && search.includeHighSpeed ? HIGH_SPEED_SHIFT : 0;
    const mask = night << shift;
    const changes = search.maxChanges ?? undefined;
    return chooseLastTrain(
      targets.map(({ stop, snapWalkMins }) => [
        snapWalkMins,
        router.journeys_home(homeStops, stop, mask, changes),
      ]),
    );
  };
  return ({ weeknight, saturday }, search) => ({
    weeknight: find(weeknight, WEEKNIGHT_MASK, search),
    // Match the 23:30 trip shown above it, which also ignores these settings.
    saturday: hasSaturday
      ? find(saturday, SATURDAY_LATE_MASK, {
          ...search,
          maxChanges: null,
          includeHighSpeed: true,
        })
      : undefined,
  });
}
