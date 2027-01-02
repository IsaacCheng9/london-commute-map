/** Open an area, load its details, and say what they show. */
import { getHexCenter } from "../shared/h3";
import { lacksAspect } from "../map/areaAspects";
import { findAllowedAreas, lacksTotals } from "../map/areaLimits";
import { meetsOtherLimits } from "../map/hexLayer";
import type { CommuteMapController } from "../map/mapController";
import { findSimilarAreas, type SimilarAreas } from "../map/similarAreas";
import {
  areBusesComing,
  cleanQuickTripName,
  type AppState,
} from "../state/appState";
import type { FlatStore } from "../state/flats";
import { nameArea, namePlace } from "../ui/areaName";
import type { AnswerLimits } from "../ui/areaDetails/answerText";
import type { HomeView } from "../ui/homeComparison";
import type { CompareState } from "../ui/areaDetails/header";
import { createAreaPanel, type AreaActions } from "../ui/areaDetails/panel";
import type { Steps } from "../ui/areaDetails/steps";
import { getKnownTiming, getTiming } from "../ui/trainFrequency";
import type { TravelOptions } from "../ui/travelMenus";
import type { RideTiming } from "../worker/rideTiming";
import {
  hasWay,
  type Backups,
  type CommuteByTime,
  type CommuteTimes,
  type EngineSource,
  type HexCommuteCell,
  type HexExplanation,
  type LastTrains,
  type NearestPlaces,
  type ReliabilityMode,
  type RentBedroomBand,
  type ResolvedPin,
  type SchoolKey,
  type WeekdayTrip,
} from "../worker/types";
import {
  SupersededRequestError,
  type RouterWorkerClient,
} from "../worker/workerClient";
import type { AreaFacts } from "./areaFacts";
import type { ComparedAreas } from "./comparedAreas";
import type { createHome } from "./home";
import type { MapTimes } from "./mapTimes";
import type { MapTotals } from "./mapTotals";
import type { MapView } from "./mapView";
import type { PeopleNearby } from "./people";
import type { PhoneBar, PhoneChip } from "./phoneBar";
import { withCurrentPlaces } from "./quickTrips";
import { getRouteRequest } from "./routeRequest";
import type { SavedFlats } from "./savedFlats";
import { share } from "./share";
import type { LineStatuses } from "./statusPills";
import { state, type SetState } from "./store";
import {
  getMaxCompared,
  isCompactViewport,
  isMobileViewport,
} from "./viewport";

/** Longer than most details take, so that few areas are drawn twice. */
const EARLY_DETAILS_MS = 50;
/** Several times what a new map takes, even on a slow phone. */
const OLD_DETAILS_MS = 3000;
/** Long enough that dragging a limit, or passing through, starts no search. */
const SIMILAR_DELAY_MS = 200;
/** How many recent areas and charts replay without asking the worker again. */
const CACHE_SIZE = 8;

/** Move or add an entry at the back, forgetting the oldest when full. */
function remember<T>(cache: Map<string, T>, key: string, entry: T): T {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return entry;
}
/** Everything that an open area's details show. */
export interface AreaDetailsView {
  readonly details: HexExplanation;
  /** The name that Top areas uses, or nothing if the map has none. */
  readonly areaName?: string;
  /** Left out unless the list of Top areas is in use and has this area. */
  readonly steps?: Steps;
  readonly mode: ReliabilityMode;
  /** Marked as chosen at once, while the rest waits for new details. */
  readonly chosenMode: ReliabilityMode;
  readonly trip: WeekdayTrip;
  readonly pinA: ResolvedPin;
  readonly pinB: ResolvedPin | null;
  readonly engineSource: EngineSource;
  readonly times: CommuteTimes;
  readonly rentBedrooms: RentBedroomBand;
  readonly compare: CompareState;
  readonly limits: AnswerLimits;
  readonly lineStatuses?: LineStatuses;
  readonly schoolKey: SchoolKey;
  /** Whether the reader has a car for places nearby. */
  readonly drives: boolean;
  /** Every area's figures, to say what stands out about this one. */
  readonly areaFigures?: AppState["areaFigures"];
  /** Current map cells for commute/rent percentiles and dual-workplace times. */
  readonly cells?: readonly HexCommuteCell[];
  /** Whether the reader budgets by monthly total rather than rent alone. */
  readonly isTotalBudget?: boolean;
  /** Every area's known monthly total, for the total-cost percentile dot. */
  readonly areaTotals?: ReadonlyMap<string, number> | null;
  readonly travel: TravelOptions;
  readonly home: HomeView;
  /** Undefined while it loads, and null if there is nothing to chart. */
  readonly commuteByTime: CommuteByTime | null | undefined;
  /** Undefined while they load or without a ride, and null after a failure. */
  readonly backups: Backups | null | undefined;
  /** Undefined while it loads, and null if unknown or for no train. */
  readonly trainFrequency: RideTiming | null | undefined;
  /** The flats saved in this area, and whether there is room for more. */
  readonly flatsHere: Pick<FlatStore, "flats" | "full">;
  readonly places?: NearestPlaces;
  readonly lastTrain?: LastTrains;
  readonly people?: PeopleNearby;
  /** Undefined while they load, and null if the data can never say. */
  readonly similar?: SimilarAreas | "unknown" | null;
}

/** What can change in the details while the rest stays as it is. */
const PARTS = {
  mode: "chosenMode",
  school: "schoolKey",
  travel: "travel",
  home: "home",
  limits: "limits",
  lines: "lineStatuses",
  flats: "flatsHere",
  "by-time": "commuteByTime",
  backups: "backups",
  "train-frequency": "trainFrequency",
  places: "places",
  "last-train": "lastTrain",
  people: "people",
  similar: "similar",
  quickTrips: "details",
  steps: "steps",
} as const satisfies Record<string, keyof AreaDetailsView>;
export type DetailsPart = keyof typeof PARTS;

export interface SelectHexOptions {
  readonly focusInspectorOnNarrow?: boolean;
  readonly focusInspectorClose?: boolean;
}

export interface RecomputeOptions {
  /** Keep the old map and details up until the new ones are ready. */
  readonly silent?: boolean;
  readonly preservePendingFocus?: boolean;
}

export interface AreaDetailsNeeds {
  readonly inspectorEl: HTMLElement;
  /** Focus moves on to the details from these two when they open an area. */
  readonly shortlistEl: HTMLElement;
  readonly comparisonEl: HTMLElement;
  readonly setState: SetState<
    "selectedHexId" | "explanation" | "comparedExplanations" | "routingError"
  >;
  readonly mapController: Pick<
    CommuteMapController,
    "setRouteOverlay" | "setSelectedHex"
  >;
  readonly workerClient: Pick<
    RouterWorkerClient,
    "commuteByTime" | "explainHex"
  >;
  readonly times: Pick<MapTimes, "isCurrent" | "isRecomputing" | "revision">;
  readonly recomputeIsochrone: (options: RecomputeOptions) => Promise<void>;
  readonly comparedAreas: Pick<
    ComparedAreas,
    | "getComparedHexIds"
    | "getCurrentDetails"
    | "markCurrent"
    | "pauseExplaining"
    | "refreshComparedExplanations"
    | "refreshComparisonPanel"
    | "toggleComparedHex"
  >;
  readonly areaFacts: Pick<
    AreaFacts,
    | "getBackups"
    | "getLastTrain"
    | "getPeople"
    | "getPlaces"
    | "loadNearestPlaces"
  >;
  readonly totals: Pick<
    MapTotals,
    | "allowedAreas"
    | "areaTotals"
    | "areasPending"
    | "awaitsExtras"
    | "findTotals"
    | "refreshTotals"
  >;
  readonly flyTo: MapView["flyTo"];
  readonly savedFlats: Pick<
    SavedFlats,
    "addFlatIn" | "getFlatsIn" | "openFlat"
  >;
  readonly phoneBar: Pick<PhoneBar, "focusChip" | "isFocused" | "isShown">;
  readonly onSchoolChange: AreaActions["onSchoolChange"];
  readonly onTravelChange: AreaActions["onTravelChange"];
  readonly changeMode: (mode: ReliabilityMode) => void;
  readonly setHome: ReturnType<typeof createHome>["setHome"];
  readonly editHome: () => void;
  readonly onExpandChange: AreaActions["onExpandChange"];
  readonly getSteps: () => Steps | undefined;
  readonly onStep: AreaActions["onStep"];
  readonly getLineStatuses: () => LineStatuses | undefined;
  readonly focusShownPanel: () => void;
  readonly refreshControlPanel: () => void;
  readonly refreshShortlistPanel: () => void;
  readonly refreshMobileChrome: () => void;
}

export type AreaDetails = ReturnType<typeof createAreaDetails>;

export function createAreaDetails({
  inspectorEl,
  shortlistEl,
  comparisonEl,
  setState,
  mapController,
  workerClient,
  times,
  recomputeIsochrone,
  comparedAreas,
  areaFacts: { getPlaces, getLastTrain, getPeople, getBackups, loadNearestPlaces },
  totals,
  flyTo,
  savedFlats,
  phoneBar,
  onSchoolChange,
  onTravelChange,
  changeMode,
  setHome,
  editHome,
  onExpandChange,
  getSteps,
  onStep,
  getLineStatuses,
  focusShownPanel,
  refreshControlPanel,
  refreshShortlistPanel,
  refreshMobileChrome,
}: AreaDetailsNeeds) {
  let selectedExplainSeq = 0;
  let activeSelectedExplainSeq: number | null = null;
  let selectedExplanationRevision: number | null = null;
  let earlyDetails: {
    readonly seq: number;
    readonly details: HexExplanation;
  } | null = null;
  let pendingSelectionFocus: {
    readonly hexId: string;
    readonly options: SelectHexOptions;
  } | null = null;
  /** The open area's Scheduled times, which are missing while they load. */
  let byTime: { key: string; times?: CommuteByTime | null } | undefined;
  /** Recently answered charts, keyed by everything that can change them. */
  const byTimeCache = new Map<
    string,
    { times: CommuteByTime; revision: number }
  >();
  /** Recently explained areas, keyed the same way as their worker request. */
  const explainedCache = new Map<
    string,
    { request: string; revision: number; explanation: HexExplanation }
  >();
  /** The latest similar areas, and all that they were worked out from. */
  let similar:
    | { from: readonly unknown[]; areas: SimilarAreas | "unknown" }
    | undefined;
  let similarTimer = 0;
  /** What the card shows now, even if it is old, or null while it is hidden. */
  let view: AreaDetailsView | null = null;
  /** Runs while the card shows dimmed details from before a new map. */
  let oldTimer = 0;
  const panel = createAreaPanel(inspectorEl, {
    onClose: () => closeInspector(),
    onExpandChange,
    onToggleCompare: (h3Index) => comparedAreas.toggleComparedHex(h3Index),
    onShare: () => share("area"),
    onModeChange: changeMode,
    onSetHome: (h3Index, name) => {
      const [lat, lng] = getHexCenter(h3Index);
      setHome({
        lat,
        lng,
        h3Index,
        label: cleanQuickTripName(name),
        housingGbp: null,
      });
    },
    onEditHome: editHome,
    onSchoolChange,
    onTravelChange,
    onAddFlat: savedFlats.addFlatIn,
    onEditFlat: savedFlats.openFlat,
    onOpenArea: (h3Index) => {
      const [lat, lng] = getHexCenter(h3Index);
      flyTo(lng, lat, 12);
      void selectHex(h3Index, { focusInspectorClose: true });
    },
    onStep,
  });

  function hideCard(): void {
    clearTimeout(oldTimer);
    oldTimer = 0;
    panel.hide();
    view = null;
  }

  /** Dim the selected area's details until the new map brings new ones. */
  function keepOldDetails(): void {
    mapController.setRouteOverlay(null);
    panel.markOld();
    clearTimeout(oldTimer);
    oldTimer = window.setTimeout(() => {
      const old = view;
      oldTimer = 0;
      // Show what the map knows, if only the details are slow.
      refreshOpenInspector();
      if (view !== old) return;
      hideCard();
      // A drag holds back a redraw, but hiding the card has ended it.
      refreshOpenInspector();
    }, OLD_DETAILS_MS);
  }

  function hideSelected(): void {
    // Allow a failed chart to retry when the user re-opens this area.
    if (byTime?.times === null) byTime = undefined;
    mapController.setSelectedHex(null);
    mapController.setRouteOverlay(null);
    hideCard();
  }

  function clearSelected(): void {
    pendingSelectionFocus = null;
    setState({ selectedHexId: null, explanation: null });
    hideSelected();
  }

  function dismissInspectorForMobileSheet(): void {
    if (!isMobileViewport() || state.selectedHexId === null) {
      return;
    }
    clearSelected();
  }

  function closeInspector(): void {
    const focusInInspector =
      document.activeElement instanceof Node &&
      inspectorEl.contains(document.activeElement);
    clearSelected();
    refreshControlPanel();
    if (focusInInspector && isMobileViewport() && phoneBar.isShown()) {
      phoneBar.focusChip("shortlist");
    } else if (focusInInspector && isCompactViewport()) {
      focusShownPanel();
    }
  }

  function clearUnmatchedSelectedHex(): void {
    if (
      state.loading ||
      state.selectedHexId === null ||
      state.cells.some((cell) => cell.h3Index === state.selectedHexId)
    ) {
      return;
    }
    clearSelected();
  }

  /** Name what the open area's chart depends on: area, engine/data flags
   * (engineSource, walkSpeed, busesReady, drivesReady), and the full route
   * request (trip, pins, access, maxChanges, includeBuses, includeHighSpeed)
   * except mode and chosen departure/arrival time, since the chart shows
   * Scheduled times across every hour at once. */
  function getByTimeKey(): string {
    const { selectedHexId, engineSource, walkSpeed, busesReady, drivesReady } =
      state;
    const anyTime = { mode: 0, morningArriveMins: 0, eveningDepartMins: 0 };
    const request = { ...getRouteRequest(), ...anyTime };
    return JSON.stringify([
      selectedHexId,
      engineSource,
      walkSpeed,
      busesReady,
      Boolean(drivesReady),
      request,
    ]);
  }

  /** Name what an area's explanation depends on: engine/data flags
   * (engineSource, walkSpeed, busesReady, drivesReady), the full route
   * request (mode, trip, times, pins, access, maxChanges, buses, high-speed),
   * and quick-trip places. Paired with times.revision on read and cleared on
   * prepareForNewTimes(). */
  function getExplainKey(routeRequest = getRouteRequest()): string {
    const { engineSource, walkSpeed, busesReady, drivesReady, quickTripPlaces } =
      state;
    return JSON.stringify([
      engineSource,
      walkSpeed,
      busesReady,
      Boolean(drivesReady),
      routeRequest,
      quickTripPlaces,
    ]);
  }

  /** Return whether an explanation already holds every current quick trip. */
  function hasAllQuickTrips(exp: HexExplanation): boolean {
    return (
      !exp.quickTripsStatus &&
      state.quickTripPlaces.every((place) =>
        exp.quickTrips?.places?.some(
          (saved) => saved.lat === place.lat && saved.lng === place.lng,
        ),
      )
    );
  }

  /** Chart the open area's commute at other times, once its details show. */
  async function loadCommuteByTime(): Promise<void> {
    const key = getByTimeKey();
    const isOld = !hasCurrentDetails();
    if (state.engineSource === "demo" || isOld || key === byTime?.key) return;
    const current = times.revision;
    const replay = byTimeCache.get(key);
    // A new map can change the chart even when every input above matches.
    if (replay && replay.revision === current) {
      const entry = remember(byTimeCache, key, replay);
      byTime = { key, times: entry.times };
      if (view?.commuteByTime !== entry.times) updateDetails("by-time");
      return;
    }
    const pending: { key: string; times?: CommuteByTime | null } = { key };
    byTime = pending;
    // After a failure, leave the chart out, as the details work without it.
    const found = await workerClient
      .commuteByTime(state.selectedHexId!, getRouteRequest())
      .catch((error) => (error instanceof SupersededRequestError ? undefined : null));
    if (found === undefined) {
      if (byTime === pending) byTime = undefined;
      return;
    }
    if (found !== null && current === times.revision) {
      remember(byTimeCache, key, { times: found, revision: current });
    }
    if (key !== getByTimeKey() || current !== times.revision) {
      if (byTime === pending) byTime = undefined;
      return;
    }
    byTime = { key, times: found };
    updateDetails("by-time");
  }

  /** Time the open area's trains, sharing the comparison's answers. */
  async function loadTrainFrequency(): Promise<void> {
    const request = view?.details.ridesRequest;
    if (!request || view!.trainFrequency !== undefined) return;
    await getTiming(request, () => view?.details.ridesRequest === request);
    updateDetails("train-frequency");
  }

  /** Return the open area's chart, undefined while it loads, or null. */
  function getCommuteByTime(): CommuteByTime | null | undefined {
    if (state.engineSource === "demo") return null;
    const key = getByTimeKey();
    if (byTime?.key === key) return byTime.times;
    if (!hasCurrentDetails()) return undefined;
    const replay = byTimeCache.get(key);
    return replay && replay.revision === times.revision
      ? replay.times
      : undefined;
  }

  /** List what decides the open area's similar areas. */
  const getSimilarInputs = () => [
    state.selectedHexId,
    state.cells,
    ...[state.mode, state.rentBedrooms, state.areaFigures, state.hasCrime],
    ...[state.maxCutoffMins, state.maxRentGbp, state.maxCrimePer1k],
    ...[state.officeDays, state.railcard, state.parkingGbp],
    totals.allowedAreas,
  ];

  /** Return whether nowhere has one of the figures that similar areas need. */
  function lacksSimilar(): boolean {
    const { areaFigures, engineSource, hasCrime, schoolKey } = state;
    if (engineSource === "demo") return true;
    return (
      areaFigures !== undefined &&
      (!hasCrime ||
        lacksAspect(areaFigures, "green", schoolKey) ||
        lacksAspect(areaFigures, "quiet", schoolKey))
    );
  }

  /**
   * Return whether an area's own figures are still on their way. The first
   * prices can hold the worker for a second, and would make these wait.
   */
  const awaitsWorker = ({ h3Index, ridesRequest }: HexExplanation): boolean =>
    getCommuteByTime() === undefined ||
    (ridesRequest !== undefined && getBackups(h3Index) === undefined);

  /** Find similar areas once the open area's own details are on screen. */
  async function findSimilar(): Promise<void> {
    const { selectedHexId, areaFigures } = state;
    // The limits are checked again once what these wait for arrives.
    const isWaiting =
      totals.awaitsExtras() || totals.areasPending() || areBusesComing(state);
    if (!areaFigures || isWaiting || lacksSimilar()) return;
    if (!view || !hasCurrentDetails() || awaitsWorker(view.details)) return;
    const from = getSimilarInputs();
    const isNow = (inputs: readonly unknown[] = []) =>
      getSimilarInputs().every((input, i) => input === inputs[i]);
    if (isNow(similar?.from)) return;
    const prices = await totals.findTotals();
    if (prices === undefined || !isNow(from) || !hasCurrentDetails()) return;
    const areas = findSimilarAreas(state.cells, selectedHexId!, {
      ...state,
      figures: areaFigures,
      allowedAreas: totals.allowedAreas,
      totals: prices?.totals ?? null,
      upTo: prices?.upTo,
    });
    similar = { from, areas: areas ?? "unknown" };
    updateDetails("similar");
  }

  function loadSimilar(): void {
    clearTimeout(similarTimer);
    similarTimer = window.setTimeout(() => void findSimilar(), SIMILAR_DELAY_MS);
  }

  /** Return an area's similar ones, even while new limits change them. */
  function getSimilar(h3Index: string): AreaDetailsView["similar"] {
    if (lacksSimilar()) return null;
    const [area, cells] = similar?.from ?? [];
    return area === h3Index && cells === state.cells ? similar!.areas : undefined;
  }

  /** Return whether the open area's details are for the current settings. */
  function hasCurrentDetails(): boolean {
    return (
      state.explanation !== null &&
      selectedExplanationRevision === times.revision
    );
  }

  /** Return an open area's details, or what the map knows until they arrive. */
  function getShownDetails(): HexExplanation | null {
    if (state.explanation) return withCurrentPlaces(state.explanation);
    return earlyDetails?.seq === activeSelectedExplainSeq &&
      earlyDetails?.details.h3Index === state.selectedHexId
      ? earlyDetails!.details
      : null;
  }

  /** Return the limits, with whether the map fades an area for others. */
  function getLimits(h3Index: string): AnswerLimits {
    const { maxCutoffMins, maxRentGbp, maxCrimePer1k, hasCrime } = state;
    const { areaFigures, areaLimits, schoolKey } = state;
    const cell = state.cells.find((cell) => cell.h3Index === h3Index);
    const maxTotalGbp = lacksTotals(areaFigures) ? undefined : areaLimits.maxTotal;
    // The details say on their own how the total compares with its limit.
    const allowedAreas =
      maxTotalGbp === undefined
        ? totals.allowedAreas
        : findAllowedAreas(areaFigures, { ...areaLimits, maxTotal: undefined }, schoolKey);
    const fitsOthers =
      !cell || meetsOtherLimits(cell, { maxCrimePer1k, hasCrime, allowedAreas });
    const pending = totals.awaitsExtras() || totals.areasPending();
    return {
      maxCutoffMins,
      maxRentGbp,
      maxTotalGbp,
      fitsOthers,
      pending,
      addingBuses: areBusesComing(state),
    };
  }

  /** Work out what to draw, or return null to leave the card as it is. */
  function getNextView(details = getShownDetails()): AreaDetailsView | null {
    if (!details || !state.resolvedPinA) {
      return null;
    }
    const { h3Index } = details;
    return {
      details,
      areaName:
        nameArea(state.cells.find((cell) => cell.h3Index === h3Index)) ??
        namePlace(h3Index, details.bestStationName),
      steps: getSteps(),
      mode: state.mode,
      chosenMode: state.mode,
      trip: state.trip,
      pinA: state.resolvedPinA,
      pinB: state.resolvedPinB,
      engineSource: state.engineSource,
      times: {
        morningArriveMins: state.morningArriveMins,
        eveningDepartMins: state.eveningDepartMins,
      },
      rentBedrooms: state.rentBedrooms,
      compare: {
        pinned: state.comparedHexIds.includes(details.h3Index),
        count: state.comparedHexIds.length,
        max: getMaxCompared(),
      },
      limits: getLimits(details.h3Index),
      lineStatuses: getLineStatuses(),
      schoolKey: state.schoolKey,
      drives: hasWay(state.accessMode, "drive"),
      areaFigures: state.areaFigures,
      cells: state.cells,
      isTotalBudget: state.isTotalBudget && !lacksTotals(state.areaFigures),
      areaTotals: totals.areaTotals,
      travel: state,
      home: state,
      commuteByTime: getCommuteByTime(),
      backups: getBackups(details.h3Index),
      trainFrequency: getKnownTiming(details),
      flatsHere: savedFlats.getFlatsIn(details.h3Index),
      places: getPlaces(details.h3Index),
      lastTrain: getLastTrain(details.h3Index),
      people: getPeople(details.h3Index),
      similar: getSimilar(details.h3Index),
    };
  }

  /** Draw the card, unless a finger is moving it. */
  function draw(next: AreaDetailsView): void {
    // Look up the details again afterwards, as another area can open first.
    if (panel.holdRedraw(refreshOpenInspector)) return;
    clearTimeout(oldTimer);
    oldTimer = 0;
    view = next;
    panel.draw(view);
  }

  function refreshOpenInspector(): void {
    const next = getNextView();
    if (!next) return;
    // Change old details in place, rather than blank them first.
    const isSameArea = next.details.h3Index === view?.details.h3Index;
    if (oldTimer && isSameArea && next.details.loading) return;
    draw(next);
    if (!next.details.loading && next.isTotalBudget && !totals.areaTotals) {
      void totals.refreshTotals();
    }
    void loadNearestPlaces();
    void loadCommuteByTime();
    void loadTrainFrequency();
    loadSimilar();
  }

  /** Change one thing in the area details, as the rest may still load. */
  function updateDetails(only: DetailsPart): void {
    const isTrips = only === "quickTrips";
    // Keep the cached explanation in sync once quick trips finish timing.
    if (
      isTrips &&
      state.explanation &&
      hasCurrentDetails() &&
      hasAllQuickTrips(state.explanation)
    ) {
      const { h3Index } = state.explanation;
      const entry = explainedCache.get(h3Index);
      if (entry && entry.revision === times.revision) {
        remember(explainedCache, h3Index, {
          request: getExplainKey(),
          revision: times.revision,
          explanation: state.explanation,
        });
      }
    }
    // Adding buses leaves the old times up for a moment, so don't check those.
    const isOldTime = only === "limits" && !view?.details.loading;
    // Old details stay as they were, and new ones will have every change.
    if (!view || oldTimer) return;
    if (!state.explanation && (isTrips || isOldTime)) return;
    // New limits and prices change these, and late figures make way for them.
    if (only !== "similar" && only !== "steps") loadSimilar();
    const next = getNextView(isTrips ? undefined : view.details);
    // The map is drawn for more than these, and often while dragging.
    const isSame =
      only === "limits"
        ? JSON.stringify(next?.limits) === JSON.stringify(view.limits) &&
          next?.isTotalBudget === view.isTotalBudget &&
          next?.areaTotals === view.areaTotals
        : only === "steps" &&
          JSON.stringify(next?.steps) === JSON.stringify(view.steps);
    if (next && !isSame) {
      draw(
        only === "limits"
          ? {
              ...view,
              limits: next.limits,
              isTotalBudget: next.isTotalBudget,
              areaTotals: next.areaTotals,
            }
          : only === "travel"
            ? { ...view, travel: next.travel, areaTotals: next.areaTotals }
            : { ...view, [PARTS[only]]: next[PARTS[only]] },
      );
    }
  }

  function isFocusEligible(
    originContainer: HTMLElement,
    trigger: PhoneChip,
  ): boolean {
    const activeEl = document.activeElement;
    return (
      activeEl === null ||
      activeEl === document.body ||
      originContainer.contains(activeEl) ||
      phoneBar.isFocused(trigger)
    );
  }

  function focusInspectorCloseIfEligible(
    options: SelectHexOptions | undefined,
    shortlistFocusEligible: boolean,
    comparisonFocusEligible: boolean,
  ): void {
    const shouldFocusFromShortlist =
      options?.focusInspectorOnNarrow &&
      shortlistFocusEligible &&
      (isMobileViewport() || getComputedStyle(shortlistEl).display === "none");
    const shouldFocusFromComparison =
      options?.focusInspectorClose && comparisonFocusEligible;
    if (shouldFocusFromShortlist || shouldFocusFromComparison) {
      const closeBtn = inspectorEl.querySelector<HTMLButtonElement>(
        ".inspector-card__close",
      );
      closeBtn?.focus();
    }
  }

  /** Focus the open card's Compare button, or its close button at the limit. */
  function focusCard(): boolean {
    if (!view) return false;
    const button =
      inspectorEl.querySelector<HTMLButtonElement>(
        ".inspector-card__compare:enabled",
      ) ??
      inspectorEl.querySelector<HTMLButtonElement>(".inspector-card__close");
    button?.focus();
    return button !== null;
  }

  /** Draw the area being opened, and move the focus to it if it should. */
  function showOpenedArea(options: SelectHexOptions | undefined): void {
    refreshOpenInspector();
    const shortlistFocusEligible = isFocusEligible(shortlistEl, "shortlist");
    const comparisonFocusEligible = isFocusEligible(comparisonEl, "compare");
    refreshShortlistPanel();
    comparedAreas.refreshComparisonPanel();
    refreshMobileChrome();
    focusInspectorCloseIfEligible(
      options,
      shortlistFocusEligible,
      comparisonFocusEligible,
    );
  }

  async function selectHex(
    h3Index: string,
    options?: SelectHexOptions,
  ): Promise<void> {
    if (state.loading || !state.cells.some((cell) => cell.h3Index === h3Index))
      return;
    pendingSelectionFocus =
      options?.focusInspectorOnNarrow || options?.focusInspectorClose
        ? { hexId: h3Index, options }
        : null;
    // Recompute instead of explaining against stale cells when a silent refresh is pending or failed.
    if (!times.isCurrent()) {
      setState({
        selectedHexId: h3Index,
        explanation: null,
      });
      mapController.setSelectedHex(h3Index);
      mapController.setRouteOverlay(null);
      hideCard();
      if (times.isRecomputing()) {
        refreshControlPanel();
      } else {
        void recomputeIsochrone({ preservePendingFocus: true });
      }
      return;
    }
    const current = times.revision;
    const { resolvedPinA, quickTripPlaces } = state;
    const routeRequest = getRouteRequest();
    if (!resolvedPinA) {
      pendingSelectionFocus = null;
      return;
    }

    // Re-opening an area replays its details until the request, the places
    // beside it, or the map's revision says they can no longer be right.
    const requestKey = getExplainKey(routeRequest);
    const replayed = explainedCache.get(h3Index);
    const cachedDetails =
      comparedAreas.getCurrentDetails(h3Index) ??
      (replayed &&
      replayed.request === requestKey &&
      replayed.revision === current
        ? remember(explainedCache, h3Index, replayed).explanation
        : undefined);
    if (cachedDetails) {
      pendingSelectionFocus = null;
      selectedExplainSeq += 1;
      activeSelectedExplainSeq = null;
      selectedExplanationRevision = current;
      mapController.setSelectedHex(h3Index);
      setState({
        selectedHexId: h3Index,
        explanation: cachedDetails,
        routingError: undefined,
      });
      mapController.setRouteOverlay(cachedDetails);
      refreshOpenInspector();
      const shortlistFocusEligible = isFocusEligible(shortlistEl, "shortlist");
      const comparisonFocusEligible = isFocusEligible(comparisonEl, "compare");
      refreshControlPanel();
      focusInspectorCloseIfEligible(
        options,
        shortlistFocusEligible,
        comparisonFocusEligible,
      );
      void comparedAreas.refreshComparedExplanations();
      return;
    }

    comparedAreas.pauseExplaining();
    const explainSeq = ++selectedExplainSeq;
    activeSelectedExplainSeq = explainSeq;
    mapController.setSelectedHex(h3Index);
    setState({
      selectedHexId: h3Index,
      explanation: null,
      routingError: undefined,
    });
    mapController.setRouteOverlay(null);
    refreshControlPanel();
    // Leave the last area's details up until then, instead of a flash. Its
    // name stays with its figures.
    setTimeout(() => {
      if (
        activeSelectedExplainSeq !== explainSeq ||
        state.selectedHexId !== h3Index
      ) {
        return;
      }
      const cell = state.cells.find((cell) => cell.h3Index === h3Index)!;
      earlyDetails = {
        seq: explainSeq,
        details: {
          ...cell,
          // Only the worker knows the route behind these times.
          bestStationName: undefined,
          walkMins: undefined,
          legs: [],
          degradationDriver: "",
          reliabilityNotice: "",
          loading: true,
        },
      };
      showOpenedArea(options);
    }, EARLY_DETAILS_MS);

    try {
      const explanation = await workerClient.explainHex({
        h3Index,
        ...routeRequest,
        quickTripPlaces,
      });
      if (current !== times.revision || state.selectedHexId !== h3Index) return;
      remember(explainedCache, h3Index, {
        request: requestKey,
        revision: current,
        explanation,
      });
      pendingSelectionFocus = null;
      if (activeSelectedExplainSeq === explainSeq) {
        activeSelectedExplainSeq = null;
      }
      selectedExplanationRevision = current;
      const inCompared = comparedAreas.getComparedHexIds().includes(h3Index);
      if (inCompared) {
        comparedAreas.markCurrent(h3Index);
      }
      setState({
        explanation,
        ...(inCompared
          ? {
              comparedExplanations: {
                ...state.comparedExplanations,
                [h3Index]: explanation,
              },
            }
          : {}),
      });
      mapController.setRouteOverlay(explanation);
      showOpenedArea(options);
      void comparedAreas.refreshComparedExplanations();
    } catch (error) {
      if (
        current !== times.revision ||
        state.selectedHexId !== h3Index ||
        error instanceof SupersededRequestError
      )
        return;
      pendingSelectionFocus = null;
      if (activeSelectedExplainSeq === explainSeq) {
        activeSelectedExplainSeq = null;
      }
      setState({
        selectedHexId: null,
        explanation: null,
        routingError:
          error instanceof Error ? error.message : "Route details unavailable.",
      });
      hideSelected();
      refreshControlPanel();
      void comparedAreas.refreshComparedExplanations();
    } finally {
      if (activeSelectedExplainSeq === explainSeq) {
        activeSelectedExplainSeq = null;
        if (state.selectedHexId !== h3Index) {
          void comparedAreas.refreshComparedExplanations();
        }
      }
    }
  }

  /** Get ready for new times, and keep the selected area open if asked to. */
  function prepareForNewTimes(options?: RecomputeOptions): void {
    const silent = options?.silent === true;
    if (!silent && options?.preservePendingFocus !== true) {
      pendingSelectionFocus = null;
    }
    // The worker drops an unfinished chart for a new map, so ask again.
    if (byTime?.times === undefined) byTime = undefined;
    byTimeCache.clear();
    explainedCache.clear();
    // Keep the selected area open, so that someone can go on typing in it, but
    // not another area that was about to make way for it.
    const isOpen = view?.details.h3Index === state.selectedHexId;
    if (silent && !isOpen) hideCard();
    else if (!silent && isOpen) keepOldDetails();
    else if (!silent) hideSelected();
    activeSelectedExplainSeq = null;
  }

  /** Take the old route off the map, and close an area that is no longer on it. */
  function hideOldDetails(): void {
    mapController.setRouteOverlay(null);
    // Opening the area again replaces its details in place.
    if (!state.cells.some((cell) => cell.h3Index === state.selectedHexId)) {
      hideCard();
    }
  }

  /** Open the selected area again on a new map, and return whether it can. */
  function reopenSelected(): boolean {
    let explainingSelected = false;
    if (state.selectedHexId) {
      if (state.cells.some((cell) => cell.h3Index === state.selectedHexId)) {
        explainingSelected = true;
        const deferredFocusOptions =
          pendingSelectionFocus?.hexId === state.selectedHexId
            ? pendingSelectionFocus.options
            : undefined;
        pendingSelectionFocus = null;
        void selectHex(state.selectedHexId, deferredFocusOptions);
      } else {
        hideSelected();
        if (!areBusesComing(state)) {
          clearSelected();
          refreshControlPanel();
        }
      }
    } else {
      pendingSelectionFocus = null;
    }
    return explainingSelected;
  }

  /** Open an area from an earlier step. */
  function openAgain(h3Index: string): void {
    if (!state.loading) return void selectHex(h3Index);
    // The new map opens it, or closes it if it has gone.
    setState({ selectedHexId: h3Index, explanation: null });
    mapController.setSelectedHex(h3Index);
  }

  return {
    openAgain,
    /** Return everything that the card shows, or null while it is hidden. */
    getView: (): AreaDetailsView | null => view,
    /** Whether the card is on screen, even with old details. */
    isOpen: (): boolean => view !== null,
    focusCard,
    getShownDetails,
    hasCurrentDetails,
    /** Whether an area's details are still on their way. */
    isOpening: (): boolean => activeSelectedExplainSeq !== null,
    selectHex,
    closeInspector,
    dismissInspectorForMobileSheet,
    clearUnmatchedSelectedHex,
    refreshOpenInspector,
    updateDetails,
    prepareForNewTimes,
    hideSelected,
    hideOldDetails,
    reopenSelected,
    forgetPendingFocus(): void {
      pendingSelectionFocus = null;
    },
    hideCard,
    /** Undo expanding the card, and return whether it was expanded. */
    shrink: (): boolean => panel.shrink(),
    /** Open the next area at the usual size, once this one is closed. */
    resetSize: (): void => panel.resetSize(),
  };
}
