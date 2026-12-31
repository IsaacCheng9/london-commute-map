/** Time the trips that people make at weekends, from each area shown. */
import type {
  HexExplanation,
  PinInput,
  QuickCheckTrips,
  QuickTripPlaceTime,
} from "../worker/types";
import {
  SupersededRequestError,
  type RouterWorkerClient,
} from "../worker/workerClient";
import type { MapTimes } from "./mapTimes";
import { state, type SetState } from "./store";

function findPlaceTime(
  { quickTrips }: HexExplanation,
  { lat, lng }: PinInput,
): QuickTripPlaceTime | undefined {
  return quickTrips?.places?.find((p) => p.lat === lat && p.lng === lng);
}

/**
 * Match held times to the current places by location. Explanations may
 * predate an edit, so take names and membership from the app state only.
 */
export function withCurrentPlaces(explanation: HexExplanation): HexExplanation {
  if (!explanation.quickTrips) return explanation;
  const places = state.quickTripPlaces.flatMap((place) => {
    const time = findPlaceTime(explanation, place);
    return time ? [{ ...place, times: time.times }] : [];
  });
  return {
    ...explanation,
    quickTrips: { ...explanation.quickTrips, places },
  };
}

export interface QuickTripsNeeds {
  readonly setState: SetState<
    "quickTripPlaces" | "explanation" | "comparedExplanations"
  >;
  readonly workerClient: Pick<RouterWorkerClient, "quickTrips">;
  readonly times: Pick<MapTimes, "isCurrent" | "revision">;
  readonly getComparedHexIds: () => readonly string[];
  /** Redraw the open area's quick trips. */
  readonly refreshShownQuickTrips: () => void;
  readonly refreshFilterControls: () => void;
  readonly refreshComparisonPanel: () => void;
}

export function createQuickTrips({
  setState,
  workerClient,
  times,
  getComparedHexIds,
  refreshShownQuickTrips,
  refreshFilterControls,
  refreshComparisonPanel,
}: QuickTripsNeeds) {
  /** Show new names and removals at once, then time any added places. */
  function setQuickTripPlaces(quickTripPlaces: readonly PinInput[]): void {
    setState({ quickTripPlaces });
    refreshShownQuickTrips();
    refreshFilterControls();
    refreshComparisonPanel();
    void refreshQuickTrips();
  }

  /** Time quick trips that held areas lack, keeping their commute details. */
  async function refreshQuickTrips(): Promise<void> {
    // A pending recompute explains these areas again when it finishes.
    if (state.loading || !times.isCurrent()) {
      return;
    }
    const { quickTripPlaces, accessMode, maxAccessMins } = state;
    // Buses can load, or be switched off, before the worker gets to this. Ask
    // without them until they are ready, when every area is timed again.
    const includeBuses = state.includeBuses && state.busesReady;
    // Leave out areas that Top areas showed before, until they show again.
    const needed = getComparedHexIds();
    const held = Object.values(state.comparedExplanations).filter((exp) =>
      needed.includes(exp.h3Index),
    );
    if (state.explanation) held.push(state.explanation);
    const h3Indexes = held
      .filter(
        (exp) =>
          exp.quickTripsStatus ||
          quickTripPlaces.some((p) => !findPlaceTime(exp, p)),
      )
      .map(({ h3Index }) => h3Index);
    if (h3Indexes.length === 0) {
      return;
    }
    const current = times.revision;
    let results: Readonly<Record<string, QuickCheckTrips>> | undefined;
    try {
      results = await workerClient.quickTrips({
        h3Indexes: [...new Set(h3Indexes)],
        places: quickTripPlaces,
        accessMode,
        maxAccessMins,
        includeBuses,
      });
    } catch (error) {
      // A newer request covers the same areas.
      if (error instanceof SupersededRequestError) return;
    }
    if (current !== times.revision) return;
    // Say when timing failed, rather than leave an area waiting for ever, but
    // keep any times it already shows.
    const update = (exp: HexExplanation): HexExplanation =>
      h3Indexes.includes(exp.h3Index)
        ? {
            ...exp,
            quickTrips: results ? results[exp.h3Index] : exp.quickTrips,
            quickTripsStatus: results ? undefined : "failed",
          }
        : exp;
    setState({
      explanation: state.explanation && update(state.explanation),
      comparedExplanations: Object.fromEntries(
        Object.entries(state.comparedExplanations).map(
          ([id, exp]) => [id, update(exp)],
        ),
      ),
    });
    refreshShownQuickTrips();
    refreshComparisonPanel();
  }

  return { setQuickTripPlaces, refreshQuickTrips };
}
