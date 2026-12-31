/** Open an area, load its details, and say what they show. */
import { cellToLatLng } from "h3-js";
import type { CommuteMapController } from "../map/mapController";
import { MAX_COMPARED_HEXES, cleanQuickTripName } from "../state/appState";
import type { FlatStore } from "../state/flats";
import { FlatsHere } from "../ui/flatsSection";
import type { HomeView } from "../ui/homeComparison";
import {
  HexInspectorCard,
  type InspectorCompareState,
} from "../ui/inspectorCard";
import type { SchoolTrigger } from "../ui/schoolOptions";
import { getKnownTiming, getTiming } from "../ui/trainFrequency";
import type { TravelMenus, TravelOptions } from "../ui/travelMenus";
import type { RideTiming } from "../worker/rideTiming";
import type {
  CommuteByTime,
  CommuteTimes,
  EngineSource,
  HexExplanation,
  LastTrain,
  NearestPlaces,
  ReliabilityMode,
  RentBedroomBand,
  ResolvedPin,
  SchoolKey,
  WeekdayTrip,
} from "../worker/types";
import {
  SupersededRequestError,
  type RouterWorkerClient,
} from "../worker/workerClient";
import type { AreaFacts } from "./areaFacts";
import type { ComparedAreas } from "./comparedAreas";
import type { createHome } from "./home";
import type { MapTimes } from "./mapTimes";
import type { PhoneBar, PhoneChip } from "./phoneBar";
import { withCurrentPlaces } from "./quickTrips";
import { getRouteRequest } from "./routeRequest";
import type { SavedFlats } from "./savedFlats";
import type { LineStatuses } from "./statusPills";
import { state, type SetState } from "./store";
import { isCompactViewport, isMobileViewport } from "./viewport";

/** Longer than most details take, so that few areas are drawn twice. */
const EARLY_DETAILS_MS = 50;
/** Everything that an open area's details show. */
export interface AreaDetailsView {
  readonly details: HexExplanation;
  readonly mode: ReliabilityMode;
  /** Marked as chosen at once, while the rest waits for new details. */
  readonly chosenMode: ReliabilityMode;
  readonly trip: WeekdayTrip;
  readonly pinA: ResolvedPin;
  readonly pinB: ResolvedPin | null;
  readonly engineSource: EngineSource;
  readonly times: CommuteTimes;
  readonly rentBedrooms: RentBedroomBand;
  readonly compare: InspectorCompareState;
  readonly maxRentGbp: number;
  readonly lineStatuses?: LineStatuses;
  readonly schoolKey: SchoolKey;
  readonly travel: TravelOptions;
  readonly home: HomeView;
  /** Undefined while it loads, and null if there is nothing to chart. */
  readonly commuteByTime: CommuteByTime | null | undefined;
  /** Undefined while it loads, and null if unknown or for no train. */
  readonly trainFrequency: RideTiming | null | undefined;
  /** The flats saved in this area, and whether there is room for more. */
  readonly flatsHere: Pick<FlatStore, "flats" | "full">;
  /** These arrive later, so the card also looks them up for itself. */
  readonly places?: NearestPlaces;
  readonly lastTrain?: LastTrain;
}

/** What can change in the details without drawing them all again. */
const PARTS = {
  mode: "chosenMode",
  school: "schoolKey",
  travel: "travel",
  home: "home",
  lines: "lineStatuses",
  flats: "flatsHere",
  "by-time": "commuteByTime",
  "train-frequency": "trainFrequency",
  places: "places",
  "last-train": "lastTrain",
  quickTrips: "details",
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
    "getLastTrain" | "getPlaces" | "loadNearestPlaces"
  >;
  readonly savedFlats: Pick<
    SavedFlats,
    "addFlatIn" | "getFlatsIn" | "openFlat"
  >;
  readonly phoneBar: Pick<PhoneBar, "focusChip" | "isFocused" | "isShown">;
  readonly schoolTrigger: SchoolTrigger;
  readonly travelMenus: TravelMenus;
  readonly changeMode: (mode: ReliabilityMode) => void;
  readonly setHome: ReturnType<typeof createHome>["setHome"];
  readonly editHome: () => void;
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
  areaFacts: { getPlaces, getLastTrain, loadNearestPlaces },
  savedFlats,
  phoneBar,
  schoolTrigger,
  travelMenus,
  changeMode,
  setHome,
  editHome,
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
  /** What the card shows now, even if it is old, or null while it is hidden. */
  let view: AreaDetailsView | null = null;
  const flatsHere = new FlatsHere(savedFlats.addFlatIn, savedFlats.openFlat);
  const inspectorCard = new HexInspectorCard(
    inspectorEl,
    () => {
      closeInspector();
    },
    (h3Index: string) => {
      comparedAreas.toggleComparedHex(h3Index);
    },
    schoolTrigger,
    travelMenus,
    getPlaces,
    {
      onSet: (h3Index, name) => {
        const [lat, lng] = cellToLatLng(h3Index);
        setHome({
          lat,
          lng,
          label: cleanQuickTripName(name),
          housingGbp: null,
        });
      },
      onEdit: editHome,
    },
    changeMode,
    flatsHere.root,
    getLastTrain,
  );

  function hideCard(): void {
    inspectorCard.hide();
    view = null;
  }

  function hideSelected(): void {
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

  /** Name what the open area's times depend on, whichever time is chosen. */
  function getByTimeKey(): string {
    const { selectedHexId, walkSpeed, busesReady } = state;
    const anyTime = { mode: 0, morningArriveMins: 0, eveningDepartMins: 0 };
    const request = { ...getRouteRequest(), ...anyTime };
    return JSON.stringify([selectedHexId, walkSpeed, busesReady, request]);
  }

  /** Chart the open area's commute at other times, once its details show. */
  async function loadCommuteByTime(): Promise<void> {
    const key = getByTimeKey();
    const isOld = !hasCurrentDetails();
    if (state.engineSource === "demo" || isOld || key === byTime?.key) return;
    byTime = { key };
    // After a failure, leave the chart out, as the details work without it.
    const found = await workerClient
      .commuteByTime(state.selectedHexId!, getRouteRequest())
      .catch((error) => (error instanceof SupersededRequestError ? undefined : null));
    if (found === undefined) return;
    byTime = { key, times: found };
    if (!inspectorCard.holdRedraw(refreshOpenInspector)) {
      updateDetails("by-time");
    }
  }

  /** Time the open area's trains, sharing the card's questions and answers. */
  async function loadTrainFrequency(): Promise<void> {
    const request = view?.details.ridesRequest;
    if (!request || view!.trainFrequency !== undefined) return;
    await getTiming(request, () => view?.details.ridesRequest === request);
    updateDetails("train-frequency");
  }

  /** Return the open area's chart, undefined while it loads, or null. */
  function getCommuteByTime(): CommuteByTime | null | undefined {
    if (state.engineSource === "demo") return null;
    return byTime?.key === getByTimeKey() ? byTime.times : undefined;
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

  /** Work out what to draw, or return null to leave the card as it is. */
  function getNextView(details = getShownDetails()): AreaDetailsView | null {
    if (!details || !state.resolvedPinA) {
      return null;
    }
    return {
      details,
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
        max: MAX_COMPARED_HEXES,
      },
      maxRentGbp: state.maxRentGbp,
      lineStatuses: getLineStatuses(),
      schoolKey: state.schoolKey,
      travel: state,
      home: state,
      commuteByTime: getCommuteByTime(),
      trainFrequency: getKnownTiming(details),
      flatsHere: savedFlats.getFlatsIn(details.h3Index),
      places: getPlaces(details.h3Index),
      lastTrain: getLastTrain(details.h3Index),
    };
  }

  /** Draw the whole card. Only this file knows how it takes its figures. */
  function draw(next: AreaDetailsView): void {
    view = next;
    inspectorCard.setSchoolKey(view.schoolKey);
    inspectorCard.setTravelOptions(view.travel);
    inspectorCard.setHome(view.home);
    inspectorCard.setCommuteByTime(view.commuteByTime);
    flatsHere.update(view.flatsHere, view.details.h3Index);
    inspectorCard.render(
      view.details,
      view.mode,
      view.trip,
      view.pinA,
      view.pinB,
      view.engineSource,
      view.times,
      view.rentBedrooms,
      view.compare,
      view.maxRentGbp,
      view.lineStatuses,
    );
  }

  function refreshOpenInspector(): void {
    const next = getNextView();
    if (!next) return;
    // Look up the details again afterwards, as another area can open first.
    if (inspectorCard.holdRedraw(refreshOpenInspector)) return;
    draw(next);
    void loadNearestPlaces();
    void loadCommuteByTime();
    void loadTrainFrequency();
  }

  function refreshShownQuickTrips(): void {
    // Safari can miss the end of a touch if its row is replaced meanwhile.
    if (inspectorCard.holdRedraw(refreshOpenInspector)) return;
    const shown = state.explanation && withCurrentPlaces(state.explanation);
    // Match the times on screen, as those for a new choice may still load.
    const mode = view?.mode ?? state.mode;
    if (shown && !inspectorCard.updateQuickTrips(shown, mode)) {
      refreshOpenInspector();
    } else if (shown && view) {
      view = { ...view, details: shown };
    }
  }

  /** Redraw one thing in the area details, keeping the rest in place. */
  function updateDetails(only: DetailsPart): void {
    if (only === "quickTrips") return refreshShownQuickTrips();
    // Opening the card draws everything, so skip it while it is hidden.
    const next = view && getNextView(view.details);
    if (!next) return;
    // Change only this, as the card shows the rest as it was drawn.
    view = { ...view!, [PARTS[only]]: next[PARTS[only]] };
    if (only === "mode") inspectorCard.setMode(state.mode);
    else if (only === "school") inspectorCard.setSchoolKey(state.schoolKey);
    else if (only === "travel") inspectorCard.setTravelOptions(state);
    else if (only === "home") inspectorCard.setHome(state);
    else if (only === "lines")
      inspectorCard.updateLiveStatuses(getLineStatuses());
    else if (only === "flats")
      flatsHere.update(view.flatsHere, view.details.h3Index);
    else if (only === "by-time")
      inspectorCard.setCommuteByTime(view.commuteByTime);
    else if (only === "places") inspectorCard.showPlaces();
    else if (only === "last-train") inspectorCard.showLastTrain();
    // The card writes the train frequency itself, from the same answer.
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

    const cachedCompared = comparedAreas.getCurrentDetails(h3Index);
    if (cachedCompared) {
      pendingSelectionFocus = null;
      selectedExplainSeq += 1;
      activeSelectedExplainSeq = null;
      selectedExplanationRevision = current;
      mapController.setSelectedHex(h3Index);
      setState({
        selectedHexId: h3Index,
        explanation: cachedCompared,
        routingError: undefined,
      });
      mapController.setRouteOverlay(cachedCompared);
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
    // Keep the selected area open, so that someone can go on typing in it, but
    // not another area that was about to make way for it.
    if (silent && !inspectorCard.shows(state.selectedHexId)) {
      hideCard();
    }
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
      } else if (!(state.busesLoading && state.includeBuses)) {
        clearSelected();
        refreshControlPanel();
      }
    } else {
      pendingSelectionFocus = null;
    }
    return explainingSelected;
  }

  return {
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
    /** Open the next area at the lower height, once this one is closed. */
    resetHeight: (): void => inspectorCard.resetHeight(),
  };
}
