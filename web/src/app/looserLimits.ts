/** Work out which limit to loosen while no area fits. */
import {
  findLooserLimits,
  findNextChanges,
  type LooserLimit,
  type LooserLimits,
  type Trial,
} from "../ui/findLooserLimits";
import { areBusesComing } from "../state/appState";
import { getAreaTotals } from "../ui/monthlyCost";
import { getModeMinutes } from "../worker/types";
import type { RouterWorkerClient } from "../worker/workerClient";
import type { MapTimes } from "./mapTimes";
import type { MapTotals } from "./mapTotals";
import { getRouteRequest } from "./routeRequest";
import { state } from "./store";

export interface LooserLimitsNeeds {
  readonly workerClient: Pick<
    RouterWorkerClient,
    "areaTravel" | "computeIsochrone"
  >;
  readonly times: Pick<MapTimes, "isRecomputing">;
  readonly totals: Pick<MapTotals, "areaTotals">;
  readonly refreshControlPanel: () => void;
}

export type LooserLimitFinder = ReturnType<typeof createLooserLimits>;

export function createLooserLimits({
  workerClient,
  times,
  totals,
  refreshControlPanel,
}: LooserLimitsNeeds) {
  // Keep the engine's answer, so that moving a slider doesn't ask again.
  let tried: { readonly basis: readonly unknown[]; readonly trial: Trial } | undefined;
  let isTrying = false;
  let latest: LooserLimits | undefined;

  const getTotals = () =>
    state.areaLimits.maxTotal === undefined ? null : totals.areaTotals;
  /** Return whether nothing that a trial depends on has changed since. */
  const isCurrent = ([cells, mapTotals]: readonly unknown[]) =>
    cells === state.cells && mapTotals === getTotals();

  /** Find every area's time, and its total if a limit needs it. */
  async function search(
    settings: LooserLimit["settings"],
    basis: readonly unknown[],
  ): Promise<Trial> {
    const { areaFigures, rentBedrooms, officeDays, railcard, parkingGbp } = state;
    const request = { ...getRouteRequest(), ...settings };
    const { cells } = await workerClient.computeIsochrone({
      ...request,
      maxCutoffMins: state.maxCutoffMins,
      isTrial: true,
    });
    const mins = cells.map((cell) => getModeMinutes(cell, request.mode) ?? Infinity);
    // After a change, asking for prices could cancel the map's own request.
    if (!getTotals() || !isCurrent(basis)) return { mins, totals: null };
    const options = { officeDays, railcard, parkingGbp };
    const travel = await workerClient.areaTravel(request, options);
    return { mins, totals: getAreaTotals(cells, travel, areaFigures!, rentBedrooms) };
  }

  async function tryChanges({ settings }: LooserLimit): Promise<void> {
    const basis = [state.cells, getTotals()];
    isTrying = true;
    // Let a new map ask for an open area's details first.
    await null;
    // If this fails, leave changes out instead of asking again.
    const trial = await search(settings, basis).catch(
      (): Trial => ({ mins: [], totals: null }),
    );
    isTrying = false;
    tried = { basis, trial };
    refreshControlPanel();
  }

  return {
    get latest(): LooserLimits | undefined {
      return latest;
    },
    /** Look again after any change, given whether no area fits now. */
    update(nothingFits: boolean): void {
      latest = undefined;
      if (tried && !isCurrent(tried.basis)) tried = undefined;
      // Buses may still bring in an area that fits, or a cheaper one.
      if (!nothingFits || areBusesComing(state)) return;
      const changes = findNextChanges(state);
      // The map's own requests go first, as a newer one would cancel them.
      if (!changes || tried || times.isRecomputing()) {
        latest = findLooserLimits(state, totals.areaTotals, tried?.trial);
      } else if (!isTrying) void tryChanges(changes);
    },
  };
}
