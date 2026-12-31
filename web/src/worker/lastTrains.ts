import { HIGH_SPEED_SHIFT } from "./highSpeed";
import { hasTripsInWindow } from "./routeStops";
import {
  fetchBinaryAssetWithTimeout,
  fetchCompactAsset,
  type SnapshotManifest,
} from "./snapshotClient";
import type { LastTrain, LastTrainSearch } from "./types";
import type { LateTrainsRouter, WasmEngine, WasmRouterBindings } from "./wasmEngine";

const TIMEOUT_MS = 20_000;
/** The WINDOW_WEEKDAY_PM mask, which timetable_late.bin uses for the night. */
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

/** Find an area's last train, or nothing if none is known or needed. */
export type LastTrainFinder = (
  trip: ReturnType<WasmEngine["lateTrip"]>,
  search: LastTrainSearch,
) => LastTrain | undefined;

/** Download the late trains. Find none if this engine can't read the file. */
export async function loadLastTrains(
  baseUrl: string,
  manifest: SnapshotManifest,
  { LateTrains }: WasmRouterBindings,
  fetchImpl: typeof fetch = fetch,
): Promise<LastTrainFinder> {
  const timetable = await fetchCompactAsset(
    `${baseUrl.replace(/\/+$/, "")}/timetable_late.bin`,
    manifest,
    fetchImpl,
    (url) => fetchBinaryAssetWithTimeout(url, fetchImpl, TIMEOUT_MS),
  );
  let router: LateTrainsRouter;
  try {
    router = new LateTrains!(timetable);
  } catch {
    return () => undefined;
  }
  const highSpeed = hasTripsInWindow(timetable, 0xff << HIGH_SPEED_SHIFT);
  return ({ targets, homeStops }, search) => {
    const shift = highSpeed && search.includeHighSpeed ? HIGH_SPEED_SHIFT : 0;
    const mask = WEEKNIGHT_MASK << shift;
    const changes = search.maxChanges ?? undefined;
    return chooseLastTrain(
      targets.map(({ stop, snapWalkMins }) => [
        snapWalkMins,
        router.journeys_home(homeStops, stop, mask, changes),
      ]),
    );
  };
}
