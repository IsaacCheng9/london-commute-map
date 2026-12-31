import {
  airConditioningNote,
  buildAirConditioningLine,
} from "./airConditioning";
import { buildCrowdingLine, crowdingNote } from "./crowding";
import { describeTrips, explain, hints, notes, costNote, airReading, lineNote, tooLateNote, tripsStatusText } from "./figureInfo";
import { buildFold, readOpenFolds, rememberFold, setFoldSummary } from "./fold";
import { floodNote, floodReading, noiseNote, noiseReading } from "./noiseFlood";
import { MAX_RENT_UNCAPPED_GBP } from "../map/hexLayer";
import {
  DEFAULT_COMMUTE_TIMES,
  DEFAULT_RENT_BEDROOM_BAND,
  DEFAULT_SCHOOL_KEY,
  RELIABILITY_MODES,
  SATURDAY_HOME_LABEL,
  formatClockMins,
  formatCommuteMins,
  formatQuickTripLabel,
  formatReliabilityLabel,
  formatRentBedroomMetricLabel,
  formatSaturdayHome,
  getMonthlyCouncilTaxGbp,
  getQuickTripMins,
  getRentForBand,
  isHomebound,
  resolveCommuteTimes,
  type CommuteByTime,
  type CommuteTimes,
  type CrimeSummary,
  type EngineSource,
  type HexExplanation,
  type LastTrain,
  type NearestPlaces,
  type NeighbourhoodSummary,
  type QuickTripPlaceTime,
  type ReliabilityMode,
  type RentBedroomBand,
  type ResolvedAccessMode,
  type ResolvedPin,
  type RouteLeg,
  type SchoolKey,
  type SchoolWalks,
  type TransitMode,
  type WeekdayTrip,
} from "../worker/types";
import { buildCommuteByTime } from "./commuteByTime";
import { describeHome, type HomeView } from "./homeComparison";
import {
  formatHousing,
  formatRentTrend,
  formatSoldPriceSample,
} from "./housing";
import {
  DEFAULT_PARKING_GBP,
  formatHomeZone,
  formatMonthlyGbp,
  getMonthlyTotal,
  getTravelCost,
} from "./monthlyCost";
import { describeNormalRoute } from "./normalRoute";
import { buildPropertyLinks, normalizeOutcode } from "./propertyLinks";
import { DEFAULT_OFFICE_DAYS } from "./officeDays";
import { nameOffice } from "./officeWalk";
import { DEFAULT_RAILCARD } from "./railcard";
import { showLastTrain } from "./lastTrainLine";
import { formatPlaceMins, placeFigure, showPlaces } from "./placeFigure";
import { describeSchool, type SchoolTrigger } from "./schoolOptions";
import {
  attachSheetSwipeDismiss,
  createSheetHandle,
  type SheetSwipeDismissHandle,
} from "./sheetSwipe";
import { buildTflLink } from "./tflJourneyLink";
import { matchLineLiveStatus, type LineLiveStatus } from "./tflStatus";
import { addFrequency } from "./trainFrequency";
import {
  formatTravelOptions,
  formatUnusualOptions,
  type TravelMenus,
  type TravelOptions,
} from "./travelMenus";

const MODE_LABELS: Readonly<Record<TransitMode, string>> = {
  national_rail: "National Rail",
  tube: "Tube",
  elizabeth: "Elizabeth Line",
  overground: "Overground",
  dlr: "DLR",
  bus: "Bus",
  tram: "Tram",
  river_bus: "River Bus",
};

export const TUBE_LINE_SLUGS = [
  "bakerloo",
  "central",
  "circle",
  "district",
  "hammersmith-city",
  "jubilee",
  "metropolitan",
  "northern",
  "piccadilly",
  "victoria",
  "waterloo-city",
] as const;

export type TubeLineSlug = (typeof TUBE_LINE_SLUGS)[number];

const TUBE_LINE_PATTERNS: ReadonlyArray<readonly [TubeLineSlug, RegExp]> = [
  ["bakerloo", /^bakerloo\b/i],
  ["central", /^central\b/i],
  ["circle", /^circle\b/i],
  ["district", /^district\b/i],
  ["hammersmith-city", /^hammersmith\s*(?:&|and)\s*city\b/i],
  ["jubilee", /^jubilee\b/i],
  ["metropolitan", /^metropolitan\b/i],
  ["northern", /^northern\b/i],
  ["piccadilly", /^piccadilly\b/i],
  ["victoria", /^victoria\b/i],
  ["waterloo-city", /^waterloo\s*(?:&|and)\s*city\b/i],
];

/**
 * Match a London Underground line slug anchored at the start of a route name.
 * Start-anchoring avoids false matches on destination names such as
 * "Bakerloo line to Waterloo" or "District line to Victoria".
 */
export function getTubeLineSlug(routeName: string): TubeLineSlug | null {
  const trimmed = routeName.trim();
  for (const [slug, pattern] of TUBE_LINE_PATTERNS) {
    if (pattern.test(trimmed)) return slug;
  }
  return null;
}

function isTransitMode(value: string | undefined): value is TransitMode {
  return (
    value !== undefined &&
    Object.prototype.hasOwnProperty.call(MODE_LABELS, value)
  );
}

/** Name the source of a leg's delay figures. */
function legMetricsLabel(mode: TransitMode | undefined): string {
  if (mode === "national_rail") return "Operator estimate";
  return mode === "elizabeth" || mode === "overground"
    ? "Line or operator estimate"
    : "Line average";
}

/**
 * Return true when a commuter route is a direct walk with no transit legs.
 */
export function isDirectWalkOnly(
  legs: readonly RouteLeg[],
  walkMins: number | undefined,
  directWalkMins: number | undefined,
): boolean {
  return (
    legs.length === 0 &&
    directWalkMins !== undefined &&
    walkMins === directWalkMins
  );
}

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** Turn a 1 to 100 rank, where 100 is the most crime, into a comparison. */
export function formatCrimeRank(rank: number): string {
  return rank > 1
    ? `Above ${rank - 1}% of London`
    : "Lowest 1% in London";
}

function formatCrimePeriod(crime: CrimeSummary, demo: boolean): string | null {
  if (demo) {
    return "Illustrative";
  }
  if (crime.monthsCovered < 1 || crime.latestYearMonth <= 0) {
    return null;
  }
  const year = Math.floor(crime.latestYearMonth / 12);
  const monthLabel = SHORT_MONTHS[crime.latestYearMonth % 12];
  if (!monthLabel) {
    return null;
  }
  return `${crime.monthsCovered} months to ${monthLabel} ${year}`;
}

/** Name the lines or modes ridden, in order, to summarise a route. */
function describeRoute(
  legs: readonly RouteLeg[],
  walkMins: number | undefined,
  accessMode: ResolvedAccessMode,
  officeWalkMins: number,
  homebound: boolean,
): string {
  if (walkMins === undefined) return "No route available";
  const rides = legs.flatMap(({ mode, routeName }) => {
    if (!mode) return [];
    return mode === "tube" ? routeName.replace(/ to .*/, "") : MODE_LABELS[mode];
  });
  if (rides.length > 0) return rides.join(", then ");
  const access = { walk: "Walk", cycle: "Cycle", drive: "Drive" }[accessMode];
  // Any leg left here is a walk between two stops.
  const alsoWalks = officeWalkMins > 0 || legs.length > 0;
  if (accessMode === "walk" || !alsoWalks) return `${access} all the way`;
  return homebound
    ? `Walk, then ${access.toLowerCase()}`
    : `${access}, then walk`;
}

const LOADING = "Loading\u2026";

function getExplanationMinutes(
  exp: HexExplanation,
  mode: ReliabilityMode,
): number | null {
  switch (mode) {
    case "scheduled":
      return exp.scheduledMins;
    case "p50":
      return exp.p50Mins;
    case "p90":
      return exp.p90Mins;
  }
}

export interface InspectorHomeActions {
  readonly onSet: (h3Index: string, name: string) => void;
  readonly onEdit: () => void;
}

export interface InspectorCompareState {
  readonly pinned: boolean;
  readonly count: number;
  readonly max: number;
}

/**
 * Floating Hex Inspector Card displaying station walk time, 4-horizon
 * reliability breakdown, rent/price context, leg-by-leg route timeline,
 * plain-English degradation driver, and methodology disclosure.
 */
export class HexInspectorCard {
  private readonly root: HTMLElement;
  private readonly onClose: () => void;
  private readonly onToggleCompare?: (h3Index: string) => void;
  private readonly schoolTrigger?: SchoolTrigger;
  private readonly handleBar = createSheetHandle("inspector-card__handle");
  private readonly sheetSwipe: SheetSwipeDismissHandle;
  private schoolKey: SchoolKey = DEFAULT_SCHOOL_KEY;
  private schoolWalks: SchoolWalks | undefined;
  private travelOptions: TravelOptions = {
    officeDays: DEFAULT_OFFICE_DAYS,
    railcard: DEFAULT_RAILCARD,
    parkingGbp: DEFAULT_PARKING_GBP,
  };
  private redrawCosts?: () => void;
  private h3Index = "";
  /** The first workplace, if there are two, to say which one a train is from. */
  private firstOfTwo?: string;
  private readonly lastTrain = document.createElement("p");
  private homeView: HomeView = { home: null };
  private redrawHome?: () => void;
  private commuteByTime: CommuteByTime | null | undefined = null;
  private redrawByTime?: () => void;
  private readonly body = document.createElement("div");
  /** Keep these in the body too, so redrawing never loses a press or focus. */
  private readonly times = document.createElement("section");
  private readonly timeButtons = RELIABILITY_MODES.map((mode) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "horizon-stat";
    button.dataset.mode = mode;
    const label = document.createElement("span");
    label.className = "horizon-stat__label";
    label.textContent = formatReliabilityLabel(mode);
    label.dataset.hint = hints[mode];
    const mins = document.createElement("strong");
    mins.className = "horizon-stat__value";
    const delta = document.createElement("span");
    delta.className = "horizon-stat__delta";
    button.append(label, mins, delta);
    button.addEventListener("click", () => this.onModeChange?.(mode));
    return { mode, button, mins, delta };
  });
  private readonly openFolds = readOpenFolds();

  constructor(
    container: HTMLElement,
    onClose: () => void,
    onToggleCompare?: (h3Index: string) => void,
    schoolTrigger?: SchoolTrigger,
    private readonly travelMenus?: TravelMenus,
    private readonly getPlaces?: (h3Index: string) => NearestPlaces | undefined,
    private readonly homeActions?: InspectorHomeActions,
    private readonly onModeChange?: (mode: ReliabilityMode) => void,
    /** Stays in the body for good, so that redrawing keeps its focus. */
    private readonly flatsHere = document.createElement("div"),
    private readonly getLastTrain?: (h3Index: string) => LastTrain | undefined,
  ) {
    this.body.className = "inspector-card__body";
    this.lastTrain.className = "last-train";
    this.times.className = "inspector-section";
    const grid = document.createElement("div");
    grid.className = "horizon-grid";
    grid.append(...this.timeButtons.map(({ button }) => button));
    this.times.append(document.createElement("h3"), grid);
    this.body.append(this.times, this.flatsHere);
    this.schoolTrigger = schoolTrigger;
    this.root = container;
    this.onClose = onClose;
    this.onToggleCompare = onToggleCompare;
    this.root.className = "inspector-card";
    this.root.hidden = true;
    this.sheetSwipe = attachSheetSwipeDismiss({
      sheetEl: this.root,
      handleEl: this.handleBar,
      headerSelector: ".inspector-card__handle, .inspector-card__header",
      bodySelector: ".inspector-card__body",
      isActive: () => !this.root.hidden,
      onDismiss: () => this.onClose(),
    });
  }

  public hide(): void {
    this.sheetSwipe.clearDrag();
    this.root.hidden = true;
    this.root.replaceChildren();
  }

  /** Open the next area at the lower height, once this one is closed. */
  public resetHeight(): void {
    this.sheetSwipe.reset();
  }

  /** Hold a redraw while a finger drags the card, or return false. */
  public holdRedraw(redraw: () => void): boolean {
    return this.sheetSwipe.holdRedraw(redraw);
  }

  public dispose(): void {
    this.sheetSwipe.destroy();
  }

  /**
   * Sync live TfL disruption badges on already-rendered transit legs in place
   * so background status polls never reset focus or scroll position.
   */
  public updateLiveStatuses(
    liveStatuses?: ReadonlyMap<string, LineLiveStatus>,
  ): void {
    if (this.root.hidden) {
      return;
    }
    const legContainers = this.root.querySelectorAll<HTMLElement>(
      ".leg-item__left[data-live-route][data-live-mode]",
    );
    for (const left of legContainers) {
      const routeName = left.dataset.liveRoute;
      const mode = left.dataset.liveMode;
      if (routeName === undefined || !isTransitMode(mode)) {
        continue;
      }
      this.syncLegLiveBadge(left, routeName, mode, liveStatuses);
    }
    this.syncJourneyStatus();
  }

  /** Say that a line is disrupted even while the journey is closed. */
  private syncJourneyStatus(): void {
    const journey = this.root.querySelector('[data-section="journey"]')!;
    journey.querySelector(".fold__value")!.textContent =
      journey.querySelector(".leg-live-badge") ? "Disrupted now" : "";
  }

  private fold(
    key: string,
    ...parts: Parameters<typeof buildFold>
  ): HTMLDetailsElement {
    return rememberFold(buildFold(...parts), key, this.openFolds);
  }

  /** Redraw only the quick trips, so a click that commits a rename lands. */
  public updateQuickTrips(
    explanation: HexExplanation,
    mode: ReliabilityMode,
  ): boolean {
    const current = this.root.querySelector(".inspector-quick-trips");
    const next = this.renderQuickTripsSection(explanation, mode)?.querySelector(
      ".inspector-quick-trips",
    );
    if (!current || !next) return false;
    // Keep the section and its explanation as they are, open or closed.
    current.closest(".fold")!.querySelector(".fold__line")!.textContent =
      next.closest(".fold")!.querySelector(".fold__line")!.textContent;
    current.replaceChildren(...next.children);
    return true;
  }

  /** Return whether this area's details are on screen. */
  public shows(h3Index: string | null): boolean {
    return !this.root.hidden && this.h3Index === h3Index;
  }

  /** Mark the chosen commute time in place. */
  public setMode(chosen: ReliabilityMode): void {
    for (const { mode, button } of this.timeButtons) {
      button.classList.toggle("is-active", mode === chosen);
      button.setAttribute("aria-pressed", String(mode === chosen));
    }
  }

  /** Update the school figure in place, keeping the scroll position. */
  public setSchoolKey(key: SchoolKey): void {
    this.schoolKey = key;
    const figure = this.root.querySelector(".school-figure");
    const school = describeSchool(this.schoolWalks, key);
    if (figure && school) {
      figure.replaceChildren(
        placeFigure(school.key, `${school.label} ${school.value}`),
      );
      this.showPlaces();
    }
  }

  /** Name the place behind each walking time, once its name has loaded. */
  public showPlaces(): void {
    showPlaces(this.root, this.getPlaces?.(this.h3Index));
  }

  /** Show when to leave for the last train home, once it is known. */
  public showLastTrain(): void {
    const train = this.getLastTrain?.(this.h3Index);
    showLastTrain(this.lastTrain, train, this.firstOfTwo);
  }

  /** Update the costs in place, keeping the scroll position and focus. */
  public setTravelOptions({
    officeDays,
    railcard,
    parkingGbp,
  }: TravelOptions): void {
    const options = { officeDays, railcard, parkingGbp };
    if (JSON.stringify(options) === JSON.stringify(this.travelOptions)) return;
    this.travelOptions = options;
    const focused = document.activeElement;
    this.redrawCosts?.();
    this.redrawHome?.();
    if (focused instanceof HTMLElement && this.root.contains(focused)) {
      focused.focus({ preventScroll: true });
    }
  }

  /** Update the comparison with home in place. */
  public setHome({ home, homeDetails }: HomeView): void {
    this.homeView = { home, homeDetails };
    this.redrawHome?.();
  }

  /** Chart these times in place, or none, or show that they are loading. */
  public setCommuteByTime(times?: CommuteByTime | null): void {
    this.commuteByTime = times;
    this.redrawByTime?.();
  }

  public render(
    explanation: HexExplanation,
    activeMode: ReliabilityMode,
    trip: WeekdayTrip,
    pinA: ResolvedPin,
    pinB: ResolvedPin | null,
    engine: EngineSource,
    times: Partial<CommuteTimes> = DEFAULT_COMMUTE_TIMES,
    rentBedrooms: RentBedroomBand = DEFAULT_RENT_BEDROOM_BAND,
    compareState?: InspectorCompareState,
    maxRentGbp: number = MAX_RENT_UNCAPPED_GBP,
    liveStatuses?: ReadonlyMap<string, LineLiveStatus>,
  ): void {
    const resolvedTimes = resolveCommuteTimes(times);
    const homebound = isHomebound(trip);
    const demo = engine === "demo";
    const activeEl = document.activeElement;
    const loading = explanation.loading === true;
    const opening = this.root.hidden;
    const focusedControl = [
      ".inspector-card__compare",
      ".inspector-card__close",
      ".home-line > .home-link",
    ].find((selector) => this.root.querySelector(selector) === activeEl);
    const focusedSection = this.root.querySelector<HTMLElement>(
      ".fold:has(> .fold__summary:focus)",
    )?.dataset.section;
    this.root.hidden = false;
    this.h3Index = explanation.h3Index;

    // Header
    const header = document.createElement("header");
    header.className = "inspector-card__header";

    const titleBlock = document.createElement("div");
    titleBlock.className = "inspector-card__heading";
    const title = document.createElement("h2");
    title.className = "inspector-card__title";
    title.textContent = loading
      ? LOADING
      : (explanation.bestStationName ?? "No route available");

    const meta = document.createElement("div");
    meta.className = "inspector-card__meta";

    const pinAStation = pinB
      ? explanation.pinAStationName
      : explanation.bestStationName;
    const pinAWalkMins = pinB ? explanation.pinAWalkMins : explanation.walkMins;
    const pinADirectWalkOnly = isDirectWalkOnly(
      explanation.legs,
      pinAWalkMins,
      explanation.directWalkMins,
    );
    const pinBDirectWalkOnly =
      pinB !== null &&
      explanation.pinBLegs !== undefined &&
      isDirectWalkOnly(
        explanation.pinBLegs,
        explanation.pinBWalkMins,
        explanation.pinBDirectWalkMins,
      );
    const activeMins = getExplanationMinutes(explanation, activeMode);
    const headerDirectWalkOnly = pinB
      ? explanation.walkMins !== undefined &&
        activeMins === explanation.walkMins &&
        ((pinADirectWalkOnly &&
          explanation.bestStationName === pinAStation &&
          explanation.walkMins === pinAWalkMins) ||
          (pinBDirectWalkOnly &&
            explanation.bestStationName === explanation.pinBStationName &&
            explanation.walkMins === explanation.pinBWalkMins))
      : pinADirectWalkOnly;

    const headerAccessMode: ResolvedAccessMode =
      explanation.accessMode ?? "walk";
    const walkTag = document.createElement("span");
    walkTag.textContent = headerDirectWalkOnly
      ? `${explanation.walkMins} min direct walk${homebound ? " home" : ""}`
      : `${explanation.walkMins} min ${headerAccessMode} ${homebound ? "home" : "to station"}`;

    const areaParts = [
      explanation.neighbourhood?.boroughName?.trim(),
      normalizeOutcode(explanation.neighbourhood?.outcode) ??
        explanation.neighbourhood?.outcode?.trim(),
    ].filter((part): part is string => Boolean(part));
    if (areaParts.length > 0) {
      const areaTag = document.createElement("span");
      areaTag.className = "inspector-card__area";
      areaTag.textContent = areaParts.join(" \u00b7 ");
      meta.append(areaTag);
    }

    if (explanation.walkMins !== undefined) meta.append(walkTag);
    const homeZone = formatHomeZone(explanation);
    if (homeZone !== null) {
      const zoneTag = document.createElement("span");
      zoneTag.className = "inspector-card__zone";
      zoneTag.textContent = homeZone;
      meta.append(zoneTag);
    }
    const setHomeBtn = document.createElement("button");
    setHomeBtn.type = "button";
    setHomeBtn.className = "home-link home-link--set";
    setHomeBtn.textContent = "Set as home";
    setHomeBtn.title =
      "Compare other areas with this one. Kept only in this browser.";
    if (loading) {
      title.classList.add("loading-mark");
      // Hold the space of the two lines that most areas have here.
      meta.innerHTML = '<span class="is-line">\u00a0</span>'.repeat(2);
    }
    titleBlock.append(title, meta);

    const actions = document.createElement("div");
    actions.className = "inspector-card__actions";

    if (this.onToggleCompare) {
      const compare = compareState ?? { pinned: false, count: 0, max: 3 };
      const atLimit = !compare.pinned && compare.count >= compare.max;
      const compareBtn = document.createElement("button");
      compareBtn.type = "button";
      compareBtn.className = compare.pinned
        ? "inspector-card__compare is-pinned"
        : "inspector-card__compare";
      compareBtn.setAttribute("aria-pressed", String(compare.pinned));
      compareBtn.disabled = atLimit;
      if (compare.pinned) {
        compareBtn.textContent = "Pinned \u2713";
        compareBtn.title = "Remove this area from comparison";
      } else if (atLimit) {
        compareBtn.textContent = `Compare (${compare.count}/${compare.max})`;
        compareBtn.title =
          "Maximum 3 areas pinned \u2013 remove one to add another";
      } else {
        compareBtn.textContent = "+ Compare";
        compareBtn.title = "Pin this area for side-by-side comparison";
      }
      compareBtn.addEventListener("click", () => {
        this.onToggleCompare?.(explanation.h3Index);
      });
      actions.append(compareBtn);
    }

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "inspector-card__close";
    closeBtn.setAttribute("aria-label", "Close area details");
    closeBtn.textContent = "\u00d7";
    closeBtn.addEventListener("click", () => this.onClose());

    actions.append(closeBtn, setHomeBtn);
    header.append(titleBlock, actions);

    // 4-Horizon Badges
    const horizonTitle = document.createElement("h3");
    horizonTitle.className = "inspector-section__title";
    const weekdaySuffix =
      trip === "evening"
        ? resolvedTimes.eveningDepartMins !==
          DEFAULT_COMMUTE_TIMES.eveningDepartMins
          ? ` \u00b7 from ${formatClockMins(resolvedTimes.eveningDepartMins)}`
          : ""
        : resolvedTimes.morningArriveMins !==
            DEFAULT_COMMUTE_TIMES.morningArriveMins
          ? ` \u00b7 by ${formatClockMins(resolvedTimes.morningArriveMins)}`
          : "";
    horizonTitle.textContent = `Commute Times (Weekday ${trip === "evening" ? "Evening" : "Morning"}${weekdaySuffix})`;

    for (const { mode, mins, delta } of this.timeButtons) {
      const value = getExplanationMinutes(explanation, mode);
      mins.textContent = formatCommuteMins(value);
      if (
        mode !== "scheduled" &&
        value !== null &&
        explanation.scheduledMins !== null
      ) {
        const diff = value - explanation.scheduledMins;
        delta.textContent =
          diff === 0
            ? "Same time"
            : `${Math.abs(diff)} min ${diff > 0 ? "longer" : "shorter"}`;
      } else {
        delta.textContent =
          mode === "scheduled"
            ? "Timetable"
            : explanation.scheduledMins === null
              ? "\u2014"
              : "Too late to time";
      }
    }
    this.setMode(activeMode);

    if (RELIABILITY_MODES.some((mode) => getExplanationMinutes(explanation, mode) !== null)) {
      explain(horizonTitle, notes.times);
    }
    this.times.firstElementChild!.replaceWith(horizonTitle);

    const homeLine = document.createElement("div");
    homeLine.className = "home-line";
    homeLine.innerHTML = `<strong></strong><button type="button" class="home-link" aria-label="Edit current home">Edit</button><span></span>`;
    const [homeText, editHomeBtn, homeNote] = homeLine.children;
    editHomeBtn!.addEventListener("click", () => this.homeActions?.onEdit());
    setHomeBtn.addEventListener("click", () => {
      // A route that is only a walk names the workplace, not a station here.
      const station = headerDirectWalkOnly
        ? undefined
        : explanation.bestStationName;
      const name = station ?? areaParts[0] ?? "This area";
      this.homeActions?.onSet(explanation.h3Index, name);
      (editHomeBtn as HTMLElement).focus({ preventScroll: true });
    });
    this.redrawHome = () => {
      const { home, homeDetails } = this.homeView;
      const homeView = loading ? { home } : { home, homeDetails };
      const result = describeHome(explanation, homeView, {
        mode: activeMode,
        rentBedrooms,
        twoWorkplaces: pinB !== null,
        travel: { ...this.travelOptions, times: resolvedTimes, homebound },
      });
      setHomeBtn.hidden = result !== null || !this.homeActions || loading;
      homeLine.hidden = result === null;
      homeText!.textContent = result?.line ?? "";
      homeNote!.textContent = result?.typical ?? "";
    };
    this.redrawHome();

    // Housing Context
    const housingSection = document.createElement("section");
    housingSection.className = "inspector-section inspector-housing";

    const bedroomLabel = formatRentBedroomMetricLabel(rentBedrooms);
    const rentBox = document.createElement("div");
    rentBox.className = "housing-metric";
    const rentLabel = document.createElement("span");
    rentLabel.className = "housing-metric__label";
    rentLabel.textContent = `${demo ? "Illustrative" : "Typical"} ${bedroomLabel} Rent`;
    const typicalRent = getRentForBand(explanation, rentBedrooms);
    const rentVal = document.createElement("strong");
    rentVal.className = "housing-metric__value";
    rentVal.textContent = formatHousing(typicalRent, "/mo");
    rentBox.append(rentLabel, rentVal);
    const rentTrend = explanation.neighbourhood?.boroughRentTrend;
    if (rentTrend !== undefined) {
      const change = rentTrend && formatRentTrend(rentTrend);
      const trendEl = document.createElement("span");
      trendEl.className = "housing-metric__meta";
      trendEl.dataset.metric = "rent-trend";
      // Keep the month together when the figures fill the first line.
      trendEl.textContent = change
        ? `Borough rents: ${change.fiveYear} \u00b7 ${change.oneYear} ${`(to ${change.month})`.replaceAll(" ", "\u00a0")}`
        : "Borough rents: not available";
      rentBox.append(trendEl);
    }

    const priceBox = document.createElement("div");
    priceBox.className = "housing-metric";
    const priceLabel = document.createElement("span");
    priceLabel.className = "housing-metric__label";
    priceLabel.textContent = demo
      ? "Illustrative Sold Price (all types)"
      : "Typical Sold Price (all types)";
    const priceVal = document.createElement("strong");
    priceVal.className = "housing-metric__value";
    priceVal.textContent = formatHousing(explanation.medianPriceKGbp, "k");
    priceBox.append(priceLabel, priceVal);

    if (
      Number.isFinite(explanation.medianPriceKGbp) &&
      explanation.medianPriceKGbp > 0
    ) {
      const sampleText = formatSoldPriceSample(
        explanation.priceSalesCount,
        explanation.lastSoldDays,
      );
      if (sampleText !== null) {
        const priceMeta = document.createElement("span");
        priceMeta.className = "housing-metric__meta";
        priceMeta.textContent = sampleText;
        priceBox.append(priceMeta);
      }
    }

    housingSection.append(rentBox, priceBox);

    const costTrip = { times: resolvedTimes, homebound };
    const normalLine = document.createElement("p");
    normalLine.className = "normal-route";
    const drawCosts = () => {
      normalLine.textContent = describeNormalRoute(explanation, pinB !== null, {
        ...this.travelOptions,
        ...costTrip,
      });
      const section = loading
        ? this.loadingFold("cost", "Monthly cost", "", housingSection)
        : this.renderMonthlyCostSection(
            explanation,
            pinB !== null,
            costTrip,
            housingSection,
          );
      setFoldSummary(
        section,
        ...this.describeCosts(
          explanation,
          typicalRent,
          pinB !== null,
          costTrip,
        ),
      );
      return section;
    };
    let costSection = drawCosts();
    this.redrawCosts = () => {
      const next = drawCosts();
      costSection.replaceWith(next);
      costSection = next;
    };

    const neighbourhoodSection = explanation.neighbourhood
      ? this.renderNeighbourhoodSection(explanation.neighbourhood, demo)
      : null;

    const quickTripsSection = this.renderQuickTripsSection(
      explanation,
      activeMode,
    );

    const listingsSection = this.renderListingsSection(
      explanation.neighbourhood?.outcode,
      rentBedrooms,
      maxRentGbp,
    );

    const crimeSection = explanation.crime
      ? this.renderCrimeSection(explanation.crime, demo)
      : null;

    // Degradation Driver Callout
    const driverSection = document.createElement("section");
    driverSection.className = "inspector-driver";
    const driverBody = document.createElement("p");
    driverBody.className = "inspector-driver__text";
    driverBody.textContent = explanation.degradationDriver;
    driverSection.append(driverBody);

    const cushionedNote = this.formatCushionedDriverNote(explanation, pinB);
    if (cushionedNote !== null) {
      const driverNote = document.createElement("p");
      driverNote.className = "inspector-driver__note";
      driverNote.textContent = cushionedNote;
      driverSection.append(driverNote);
    }

    // Route Breakdown for Pin A
    const pinAAccessMode: ResolvedAccessMode = pinB
      ? (explanation.pinAAccessMode ?? "walk")
      : (explanation.pinAAccessMode ?? explanation.accessMode ?? "walk");
    const legsSection = document.createElement("section");
    legsSection.className = "inspector-section";
    const legsTitle = document.createElement("h4");
    legsTitle.className = "inspector-section__title";
    legsTitle.textContent = `Workplace A: ${pinA.label}`;
    if (pinB) legsSection.append(legsTitle);
    legsSection.append(
      this.renderLeaveArrive(explanation.leaveArriveMins),
      this.renderLegList(
        pinA,
        homebound,
        explanation.legs,
        pinAStation,
        pinAWalkMins,
        explanation.directWalkMins,
        pinAAccessMode,
        explanation.pinAOfficeStationName,
        explanation.pinAOfficeWalkMins,
        liveStatuses,
      ),
    );
    const pinAAlternative = this.renderWalkAlternative(
      pinA,
      homebound,
      explanation.legs,
      explanation.directWalkMins,
    );
    if (pinAAlternative) legsSection.append(pinAAlternative);
    const tripMins =
      resolvedTimes[homebound ? "eveningDepartMins" : "morningArriveMins"];
    legsSection.append(
      buildTflLink({
        pin: pinA,
        homebound,
        mins: tripMins,
        homeCoords: explanation.homeCoords,
        stationName: pinAStation,
        accessMode: pinAAccessMode,
        directWalkMins: explanation.directWalkMins,
        legs: explanation.legs,
      }),
    );

    const journeys = [legsSection];
    let journeyLine = describeRoute(
      explanation.legs,
      pinAWalkMins,
      pinAAccessMode,
      explanation.pinAOfficeWalkMins ?? pinA.snapWalkMins,
      homebound,
    );

    // Optional Pin B Route Breakdown in Couple Overlap Mode
    if (pinB && explanation.pinBLegs) {
      const pinBAccessMode: ResolvedAccessMode =
        explanation.pinBAccessMode ?? "walk";
      const legsBSection = document.createElement("section");
      legsBSection.className = "inspector-section";
      const legsBTitle = document.createElement("h4");
      legsBTitle.className = "inspector-section__title";
      legsBTitle.textContent = `Workplace B: ${pinB.label}`;
      legsBSection.append(
        legsBTitle,
        this.renderLeaveArrive(explanation.pinBLeaveArriveMins),
        this.renderLegList(
          pinB,
          homebound,
          explanation.pinBLegs,
          explanation.pinBStationName,
          explanation.pinBWalkMins,
          explanation.pinBDirectWalkMins,
          pinBAccessMode,
          explanation.pinBOfficeStationName,
          explanation.pinBOfficeWalkMins,
          liveStatuses,
        ),
      );
      const pinBAlternative = this.renderWalkAlternative(
        pinB,
        homebound,
        explanation.pinBLegs,
        explanation.pinBDirectWalkMins,
      );
      if (pinBAlternative) legsBSection.append(pinBAlternative);
      legsBSection.append(
        buildTflLink({
          pin: pinB,
          homebound,
          mins: tripMins,
          homeCoords: explanation.homeCoords,
          stationName: explanation.pinBStationName,
          accessMode: pinBAccessMode,
          directWalkMins: explanation.pinBDirectWalkMins,
          legs: explanation.pinBLegs,
        }),
      );
      journeys.push(legsBSection);
      const lineB = describeRoute(
        explanation.pinBLegs,
        explanation.pinBWalkMins,
        pinBAccessMode,
        explanation.pinBOfficeWalkMins ?? pinB.snapWalkMins,
        homebound,
      );
      journeyLine = `A: ${journeyLine} \u00b7 B: ${lineB}`;
    }

    const notice = document.createElement("p");
    notice.className = "inspector-disclosure__text";
    notice.textContent = explanation.reliabilityNotice;
    driverSection.append(notice);

    const drawByTime = () => {
      const title = `Other ${homebound ? "leaving" : "arrival"} times`;
      const byTime = this.commuteByTime;
      const hasNone = byTime?.times.every((mins) => mins === null);
      if (byTime === null || hasNone) return new Text();
      if (loading || !byTime) return this.loadingFold("by-time", title);
      const parts = buildCommuteByTime(byTime, trip, tripMins, pinB !== null);
      return this.fold("by-time", title, parts);
    };
    let byTimeSection = drawByTime();
    this.redrawByTime = () => {
      const old = byTimeSection;
      old.replaceWith((byTimeSection = drawByTime()));
    };

    const { legs, pinBLegs = [], p90Mins, scheduledMins } = explanation;
    const isTooLate = p90Mins === null && scheduledMins !== null;
    if (isTooLate) {
      const reason = document.createElement("p");
      reason.className = "inspector-disclosure__text";
      reason.textContent = tooLateNote(explanation.p50Mins === null, homebound);
      driverSection.prepend(reason);
    }
    const modes = [...legs, ...pinBLegs].flatMap(({ mode }) => mode ?? []);
    const hasCrowding = !demo && modes.length > 0;
    const airConditioning = demo ? "" : buildAirConditioningLine(explanation);
    const journeyTitle = `Journey ${homebound ? "from" : "to"} ${pinA.label}`;

    const reliabilityLine =
      p90Mins === null || scheduledMins === null
        ? isTooLate
          ? "A bad day (P90) is too late to time"
          : "No delay estimate"
        : `A bad day (P90) adds ${Math.max(0, p90Mins - scheduledMins)} min`;
    const journeysTitle = pinB ? "Journeys" : journeyTitle;
    const sections = loading
      ? [
          this.loadingListings(),
          this.loadingFold("journey", journeysTitle),
          byTimeSection,
          this.loadingFold("reliability", "Reliability", reliabilityLine),
          this.loadingFold("neighbourhood", "Neighbourhood"),
          this.loadingFold("crime", "Crime"),
          this.loadingFold("quick-trips", "Quick Trips"),
        ]
      : [
          listingsSection ?? "",
          this.fold("journey", journeysTitle, {
            line: journeyLine,
            note: [
              lineNote(modes),
              hasCrowding ? crowdingNote : "",
              airConditioning && airConditioningNote,
            ]
              .filter(Boolean)
              .join("\n\n"),
            content: [
              hasCrowding ? buildCrowdingLine(explanation) : "",
              airConditioning,
              ...journeys,
            ],
          }),
          byTimeSection,
          this.fold("reliability", "Reliability", {
            line: reliabilityLine,
            value: demo ? "Illustrative" : "",
            content: [driverSection],
          }),
          neighbourhoodSection ?? "",
          crimeSection ?? "",
          quickTripsSection ?? "",
        ];

    const { flatsHere } = this;
    for (const old of [...this.body.children]) {
      if (old !== flatsHere && old !== this.times) old.remove();
    }
    if (explanation.normalRoute) flatsHere.before(normalLine);
    this.firstOfTwo = pinB ? pinA.label : undefined;
    this.showLastTrain();
    flatsHere.before(this.lastTrain, homeLine, costSection);
    flatsHere.after(...sections);

    for (const old of [...this.root.children]) {
      // Moving the handle would take keyboard focus off it.
      if (old !== this.body && old !== this.handleBar) old.remove();
    }
    if (!this.body.isConnected) this.root.append(this.handleBar, this.body);
    this.body.before(header);
    this.root.setAttribute("aria-busy", String(loading));
    // Start at the top, but stay put when moving from one area to another.
    if (opening) this.root.scrollTop = this.body.scrollTop = 0;
    this.showPlaces();
    addFrequency(
      this.root.querySelector<HTMLElement>('[data-section="journey"]')!,
      explanation,
    );
    this.syncJourneyStatus();
    if (focusedControl) {
      const next = this.root.querySelector<HTMLButtonElement>(focusedControl);
      const usable = next && !next.disabled && !next.closest("[hidden]");
      (usable ? next : closeBtn).focus({ preventScroll: true });
    } else if (focusedSection) {
      this.root
        .querySelector<HTMLElement>(
          `[data-section="${focusedSection}"] > .fold__summary`,
        )
        ?.focus({ preventScroll: true });
    }
  }

  /** Name a section that is still loading, open or closed as it will be. */
  private loadingFold(
    key: string,
    title: string,
    line = LOADING,
    ...known: readonly HTMLElement[]
  ): HTMLDetailsElement {
    const text = document.createElement("p");
    text.className = "snap-caption loading-mark";
    text.textContent = LOADING;
    const fold = this.fold(key, title, {
      line,
      content: [...known, text],
    });
    if (line === LOADING) {
      fold.querySelector(".fold__line")!.classList.add("loading-mark");
    }
    // Hold the space the last area took, so the sections below stay still.
    const body = `[data-section="${key}"] > .fold__body`;
    const last = this.root.querySelector<HTMLElement>(body)?.offsetHeight;
    if (last) {
      fold.querySelector<HTMLElement>(".fold__body")!.style.minHeight =
        `${last}px`;
    }
    return fold;
  }

  /** Hold the space of the listing links, which need the postcode area. */
  private loadingListings(): HTMLElement {
    const section = document.createElement("section");
    section.className = "inspector-section inspector-listings";
    section.innerHTML = `<span class="inspector-listings__label">Listings</span><span class="listing-pill" style="visibility: hidden">\u00a0</span>`;
    return section;
  }

  /** List the council tax and travel, with the rent, under Monthly cost. */
  private renderMonthlyCostSection(
    explanation: HexExplanation,
    twoWorkplaces: boolean,
    trip: { readonly times: CommuteTimes; readonly homebound: boolean },
    housing: HTMLElement,
  ): HTMLDetailsElement {
    const section = document.createElement("section");
    section.className = "inspector-section inspector-tax";
    const addBox = (
      label: string,
      value: string,
      details: { readonly sub?: string; readonly meta?: string },
      modifier = "",
    ): void => {
      const box = document.createElement("div");
      box.className = `tax-metric ${modifier}`.trim();
      const add = (parent: HTMLElement, tag: string, part: string, text = "") => {
        const el = document.createElement(tag);
        el.className = `tax-metric__${part}`;
        el.textContent = text;
        parent.append(el);
        return el;
      };
      const labelEl = add(box, "span", "label", label);
      if (modifier === "tax-metric--travel") {
        this.travelMenus?.(labelEl, this.travelOptions);
      }
      const row = add(box, "div", "row");
      add(row, "strong", "value", value);
      if (details.sub) add(row, "span", "sub", details.sub);
      if (details.meta) add(box, "span", "meta", details.meta);
      section.append(box);
    };

    const bandD = explanation.neighbourhood?.councilTaxBandDGbp;
    const monthlyTax = getMonthlyCouncilTaxGbp(bandD);
    if (bandD === undefined || monthlyTax === null) {
      addBox("Council Tax (Band D)", "No data", {});
    } else {
      addBox("Council Tax (Band D)", formatMonthlyGbp(monthlyTax), {
        sub: ` \u00b7 \u00a3${bandD.toLocaleString("en-GB")}/yr`,
      });
    }

    const travel = getTravelCost(explanation, twoWorkplaces, {
      ...this.travelOptions,
      ...trip,
    });
    addBox(
      `Travel${twoWorkplaces ? " to Both Workplaces" : ""} (Adult), ${formatTravelOptions(this.travelOptions)}`,
      travel.gbp === null
        ? "No price"
        : formatMonthlyGbp(travel.gbp, travel.upTo),
      { meta: travel.note },
      "tax-metric--travel",
    );
    return this.fold("cost", "Monthly cost", {
      note: costNote(
        explanation.neighbourhood?.boroughRentTrend !== undefined,
        this.travelOptions.railcard !== DEFAULT_RAILCARD,
      ),
      content: [housing, section],
    });
  }

  /** Total the rent, council tax and travel, naming each one. */
  private describeCosts(
    explanation: HexExplanation,
    activeRent: number,
    twoWorkplaces: boolean,
    trip: { readonly times: CommuteTimes; readonly homebound: boolean },
  ): [title: string, value: string, line: string] {
    const bandD = explanation.neighbourhood?.councilTaxBandDGbp;
    const monthlyTax = getMonthlyCouncilTaxGbp(bandD);
    const travel = getTravelCost(explanation, twoWorkplaces, {
      ...this.travelOptions,
      ...trip,
    });
    const total = getMonthlyTotal(activeRent, bandD, travel.gbp);
    const parts = Object.entries({
      Rent: activeRent > 0 ? activeRent : null,
      "Council tax": monthlyTax,
      Travel: travel.gbp,
    }).map(([label, gbp]) =>
      gbp === null
        ? `no ${label.toLowerCase()} figure`
        : `${label} ${formatMonthlyGbp(gbp, label === "Travel" && travel.upTo).replace("/mo", "").replace("Up", "up")}`,
    );
    if (explanation.loading) {
      // Only the rent is known yet. Hold the space of the total beside it.
      return ["Monthly cost", "\u00a0", `${parts[0]} \u00b7 ${LOADING}`];
    }
    return [
      total?.complete === false ? "Partial monthly cost" : "Monthly cost",
      total ? formatMonthlyGbp(total.gbp, travel.upTo) : "No total",
      [
        parts.join(" \u00b7 "),
        ...(travel.gbp === null ? [] : formatUnusualOptions(this.travelOptions)),
      ].join(", "),
    ];
  }

  private renderNeighbourhoodSection(
    neighbourhood: NeighbourhoodSummary,
    demo: boolean,
  ): HTMLElement | null {
    const rows: {
      readonly key: string;
      readonly label: string;
      readonly value: string;
      readonly note: string;
      readonly figures?: readonly HTMLElement[];
    }[] = [];

    const amenityParts: HTMLElement[] = [];
    if (
      neighbourhood.parkWalkMins !== undefined &&
      Number.isFinite(neighbourhood.parkWalkMins) &&
      neighbourhood.parkWalkMins >= 0
    ) {
      amenityParts.push(
        placeFigure(
          "park",
          `Park ${formatPlaceMins(neighbourhood.parkWalkMins)}`,
        ),
      );
    }
    if (
      neighbourhood.supermarketWalkMins !== undefined &&
      Number.isFinite(neighbourhood.supermarketWalkMins) &&
      neighbourhood.supermarketWalkMins >= 0
    ) {
      amenityParts.push(
        placeFigure(
          "shop",
          `Shop ${formatPlaceMins(neighbourhood.supermarketWalkMins)}`,
        ),
      );
    }
    if (
      neighbourhood.gymWalkMins !== undefined &&
      Number.isFinite(neighbourhood.gymWalkMins) &&
      neighbourhood.gymWalkMins >= 0
    ) {
      amenityParts.push(
        placeFigure(
          "gym",
          `Gym ${formatPlaceMins(neighbourhood.gymWalkMins)}`,
        ),
      );
    }
    if (amenityParts.length > 0) {
      rows.push({
        key: "amenities",
        label: "Amenities",
        value: amenityParts.map((part) => part.textContent).join(" \u00b7 "),
        figures: amenityParts,
        note: notes.amenities,
      });
    }

    const { schoolWalks, gpWalkMins, hospitalWalkMins } = neighbourhood;
    const school = describeSchool(schoolWalks, this.schoolKey);
    const serviceParts: HTMLElement[] = [];
    if (school) {
      // Keep the figure in its own element so it can change in place.
      const figure = document.createElement("span");
      figure.className = "school-figure";
      figure.append(placeFigure(school.key, `${school.label} ${school.value}`));
      serviceParts.push(figure);
    }
    if (gpWalkMins !== undefined) {
      serviceParts.push(
        placeFigure("gp", `GP ${formatPlaceMins(gpWalkMins)}`),
      );
    }
    if (hospitalWalkMins !== undefined) {
      serviceParts.push(
        placeFigure(
          "hospital",
          `Hospital ${formatPlaceMins(hospitalWalkMins)}`,
        ),
      );
    }
    if (serviceParts.length > 0) {
      const hasHealth =
        gpWalkMins !== undefined || hospitalWalkMins !== undefined;
      rows.push({
        key: "schools-health",
        label:
          school === null
            ? "Health"
            : hasHealth
              ? "Schools & Health"
              : "Schools",
        value: serviceParts.map((part) => part.textContent).join(" \u00b7 "),
        figures: serviceParts,
        note: school === null ? notes.health : hasHealth ? notes.services : notes.school,
      });
    }

    const broadbandParts: string[] = [];
    if (
      neighbourhood.gigabitPct !== undefined &&
      Number.isFinite(neighbourhood.gigabitPct) &&
      neighbourhood.gigabitPct >= 0 &&
      neighbourhood.gigabitPct <= 100
    ) {
      broadbandParts.push(`Gigabit ${neighbourhood.gigabitPct}%`);
    }
    if (
      neighbourhood.medianDownloadMbps !== undefined &&
      Number.isFinite(neighbourhood.medianDownloadMbps) &&
      neighbourhood.medianDownloadMbps > 0
    ) {
      broadbandParts.push(
        `${neighbourhood.medianDownloadMbps.toLocaleString("en-GB")} Mbps median`,
      );
    }
    if (broadbandParts.length > 0) {
      rows.push({
        note: notes.broadband + ((neighbourhood.medianDownloadMbps ?? 0) > 0 ? notes.speed : ""),
        key: "broadband",
        label: "Broadband",
        value: broadbandParts.join(" \u00b7 "),
      });
    }

    const no2 = airReading("no2", neighbourhood.no2Ugm3);
    const pm25 = airReading("pm25", neighbourhood.pm25Ugm3);
    if (no2 || pm25) {
      rows.push({
        key: "air",
        label: "Air Quality",
        note: notes.air,
        value: [no2 && "NO\u2082 " + no2, pm25 && "PM2.5 " + pm25].filter(Boolean).join(" \u00b7 "),
      });
    }

    // Older data files leave these out. Say so when only this area is unknown.
    if (neighbourhood.noiseDb !== undefined) {
      const noise = noiseReading(neighbourhood.noiseDb);
      rows.push({
        key: "noise",
        label: "Road & Rail Noise",
        note: noiseNote,
        value: noise
          ? `${noise.band} (${noise.text}) \u00b7 excludes aircraft`
          : "Unavailable",
      });
    }
    if (neighbourhood.floodPct !== undefined) {
      const flood = floodReading(neighbourhood.floodPct);
      rows.push({
        key: "flood",
        label: "Flood Risk",
        note: floodNote,
        value: flood ? `${flood.band} (${flood.text})` : "Unavailable",
      });
    }

    if (rows.length === 0) {
      return null;
    }

    const section = document.createElement("section");
    section.className = "inspector-section inspector-neighbourhood";

    const list = document.createElement("dl");
    list.className = "neighbourhood-list";
    for (const row of rows) {
      const item = document.createElement("div");
      item.className = "neighbourhood-row";
      item.dataset.neighbourhoodRow = row.key;
      const dt = document.createElement("dt");
      dt.className = "neighbourhood-row__label";
      dt.textContent = row.label;
      // Explain school ratings beside them, and the other rows together.
      if (row.key === "schools-health") explain(dt, row.note);
      const dd = document.createElement("dd");
      dd.className = "neighbourhood-row__value";
      if (row.figures) {
        dd.append(...row.figures.flatMap((el, i) => (i ? [" \u00b7 ", el] : [el])));
      } else {
        dd.textContent = row.value;
      }
      if (row.key === "schools-health" && schoolWalks && school) {
        this.schoolWalks = schoolWalks;
        serviceParts[0]!.after(this.schoolTrigger?.(schoolWalks) ?? "");
      }
      item.append(dt, dd);
      list.append(item);
    }

    section.append(list);
    const others = rows.filter(({ key }) => key !== "schools-health");
    return this.fold("neighbourhood", "Neighbourhood", {
      line: others[0]?.value ?? rows[0]!.label,
      value: demo ? "Illustrative" : "",
      note: others.map(({ note }) => note).join("\n\n"),
      content: [section],
    });
  }

  private renderQuickTripsSection(
    { quickTrips, quickTripsStatus, weekdayQuickTrips }: HexExplanation,
    chosenMode: ReliabilityMode,
  ): HTMLElement | null {
    const trips = describeTrips(chosenMode, weekdayQuickTrips);
    const { mode } = trips;
    // Prefer the times it has, after failing to time only an added place.
    const status = quickTrips ? undefined : quickTripsStatus;
    if (!quickTrips && !status) return null;
    const { presets = [], places = [], saturdayHomeMins } = quickTrips ?? {};
    const format = (place: QuickTripPlaceTime) =>
      trips.format(getQuickTripMins(place.times, mode));
    const reached = presets.filter(
      ({ times }) => getQuickTripMins(times, mode) !== null,
    );
    // Keep each place, its time and the dot after it on one line.
    const separator = "\u00a0\u00b7 ";
    const parts = status
      ? [tripsStatusText[status]]
      : reached.map((place) =>
          `${place.label} ${format(place)}`.replaceAll(" ", "\u00a0"),
        );
    if (
      parts.length === 0 &&
      places.length === 0 &&
      saturdayHomeMins === undefined
    ) {
      return null;
    }

    const section = document.createElement("section");
    section.className = "inspector-section inspector-quick-trips";
    const value = document.createElement("strong");
    value.className = "inspector-quick-trips__value";
    value.textContent = parts.join(separator);
    section.append(value);
    const addRow = (kind: string, label: string, time: string) => {
      const row = document.createElement("div");
      row.className = `inspector-quick-trips__${kind}`;
      const name = document.createElement("span");
      name.textContent = label;
      const mins = document.createElement("strong");
      mins.textContent = time;
      row.append(name, mins);
      section.append(row);
      return `${label} ${time}`;
    };
    for (const place of places) {
      parts.push(addRow("place", place.label, format(place)));
    }
    const saturdayHome =
      !status &&
      addRow(
        "saturday",
        SATURDAY_HOME_LABEL,
        formatSaturdayHome(saturdayHomeMins),
      );
    return this.fold("quick-trips", formatQuickTripLabel("Quick Trips", mode), {
      // Save the short closed line for the places, unless there are none.
      line: parts.join(separator) || saturdayHome || "",
      value: trips.hint,
      note: `${trips.note}\n\n${notes.saturdayHome}`,
      content: [section],
    });
  }

  private renderListingsSection(
    outcode: string | undefined,
    rentBedrooms: RentBedroomBand,
    maxRentGbp: number,
  ): HTMLElement | null {
    const links = buildPropertyLinks(outcode, rentBedrooms, maxRentGbp);
    if (links.length === 0) {
      return null;
    }

    const cleanedOutcode = normalizeOutcode(outcode);
    const section = document.createElement("section");
    section.className = "inspector-section inspector-listings";

    const label = document.createElement("span");
    label.className = "inspector-listings__label";
    label.textContent = cleanedOutcode
      ? `Listings (${cleanedOutcode})`
      : "Search listings";

    const pills = document.createElement("div");
    pills.className = "inspector-listings__pills";
    for (const link of links) {
      const a = document.createElement("a");
      a.className = "listing-pill";
      a.href = link.href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = link.label;
      pills.append(a);
    }

    section.append(label, pills);
    return section;
  }

  private renderCrimeSection(crime: CrimeSummary, demo: boolean): HTMLElement {
    const section = document.createElement("section");
    section.className = "inspector-section inspector-crime";

    const head = document.createElement("div");
    head.className = "inspector-crime__head";

    const periodText = formatCrimePeriod(crime, demo);
    if (periodText) {
      const period = document.createElement("span");
      period.className = "inspector-crime__period";
      period.textContent = periodText;
      head.append(period);
    }

    const headline = document.createElement("div");
    headline.className = "inspector-crime__headline";

    const rate = document.createElement("strong");
    rate.className = "inspector-crime__rate";
    rate.textContent = `${crime.residentialRatePer1k.toFixed(1)} per 1,000 residents`;
    headline.append(rate);
    let line = rate.textContent;

    if (crime.percentileRank >= 1 && crime.percentileRank <= 100) {
      const pct = document.createElement("span");
      pct.className = "inspector-crime__pct";
      pct.textContent = formatCrimeRank(crime.percentileRank);
      headline.append(pct);
      line = pct.textContent;
    }

    const breakdown = document.createElement("p");
    breakdown.className = "inspector-crime__breakdown";
    breakdown.textContent =
      `Violence ${crime.violenceRatePer1k.toFixed(1)}` +
      ` \u00b7 Antisocial behaviour & public order ${crime.asbOrderRatePer1k.toFixed(1)}` +
      ` \u00b7 Burglary & robbery ${crime.burglaryRobberyRatePer1k.toFixed(1)}` +
      ` \u00b7 Vehicle ${crime.vehicleRatePer1k.toFixed(1)}`;

    section.append(head, headline, breakdown);

    if (crime.totalRatePer1k > crime.residentialRatePer1k) {
      const total = document.createElement("p");
      total.className = "inspector-crime__total";
      total.textContent = `All crime, including theft: ${crime.totalRatePer1k.toFixed(1)} per 1,000`;
      section.append(total);
    }

    if (crime.highFootfall) {
      const caveat = document.createElement("p");
      caveat.className = "inspector-crime__caveat";
      caveat.textContent =
        "Busy area: visitors can make this rate look higher";
      section.append(caveat);
      line += " \u00b7 Busy area";
    }

    return this.fold("crime", "Crime", {
      line,
      note: notes.crime,
      content: [section],
    });
  }

  private renderLegList(
    pin: ResolvedPin,
    homebound: boolean,
    legs: readonly RouteLeg[],
    stationName: string | undefined,
    walkMins: number | undefined,
    directWalkMins: number | undefined,
    accessMode: ResolvedAccessMode = "walk",
    officeStationName?: string,
    officeWalkMins?: number,
    liveStatuses?: ReadonlyMap<string, LineLiveStatus>,
  ): HTMLOListElement {
    const list = document.createElement("ol");
    list.className = "leg-list";

    if (stationName === undefined || walkMins === undefined) {
      const empty = document.createElement("li");
      empty.textContent = "No route available";
      list.append(empty);
      return list;
    }

    if (isDirectWalkOnly(legs, walkMins, directWalkMins)) {
      list.append(
        this.walkItem(
          homebound
            ? `Walk directly home from ${nameOffice(pin)}`
            : `Walk directly to ${nameOffice(pin)}`,
          walkMins,
        ),
      );
      return list;
    }

    const resolvedOfficeStationName =
      officeStationName ?? pin.snappedStationName;
    const resolvedOfficeWalkMins = officeWalkMins ?? pin.snapWalkMins;
    const verb = { walk: "Walk", cycle: "Cycle", drive: "Drive" }[accessMode];
    const homeWalk = this.walkItem(
      `${verb} ${homebound ? "home from" : "to"} ${stationName}`,
      walkMins,
    );
    if (accessMode === "drive") {
      const note = document.createElement("p");
      note.className = "snap-caption";
      note.textContent = `${homebound ? "Includes 5 min to walk to the car." : "Includes 5 min to park and walk in."} Leaves out traffic on the day and whether the car park is full.`;
      homeWalk.append(note);
    }
    const officeWalk = this.walkItem(
      homebound
        ? `Walk to ${resolvedOfficeStationName}`
        : `Walk to ${nameOffice(pin)}`,
      resolvedOfficeWalkMins,
    );
    if (homebound) {
      if (resolvedOfficeWalkMins) list.append(officeWalk);
    } else {
      list.append(homeWalk);
    }

    for (const leg of legs) {
      const item = document.createElement("li");
      item.className = "leg-item";

      const head = document.createElement("div");
      head.className = "leg-item__head";

      const left = document.createElement("div");
      left.className = "leg-item__left";
      const modePill = document.createElement("span");
      const tubeLineSlug =
        leg.mode === "tube" ? getTubeLineSlug(leg.routeName) : null;
      modePill.className = tubeLineSlug
        ? `mode-tag mode-tag--tube mode-tag--tube-${tubeLineSlug}`
        : `mode-tag mode-tag--${leg.mode}`;
      if (leg.mode) modePill.textContent = MODE_LABELS[leg.mode];

      const routeName = document.createElement("strong");
      routeName.className = "leg-item__route";
      routeName.textContent = leg.routeName;
      if (leg.mode) left.append(modePill);
      left.append(routeName);
      if (leg.mode) {
        left.dataset.liveRoute = leg.routeName;
        left.dataset.liveMode = leg.mode;
        this.syncLegLiveBadge(left, leg.routeName, leg.mode, liveStatuses);
      }

      const dur = document.createElement("span");
      dur.className = "leg-item__mins";
      dur.textContent = `${leg.durationMins} min`;
      head.append(left, dur);

      const stops = document.createElement("div");
      stops.className = "leg-item__stops";
      stops.textContent = `${leg.fromStop} \u2192 ${leg.toStop}`;

      const metrics = document.createElement("div");
      metrics.className = "leg-item__metrics";
      metrics.textContent = `${legMetricsLabel(leg.mode)}: ${leg.cancelRatePct.toFixed(1)}% cancelled \u00b7 ${Number(leg.p90DelayMins.toFixed(1))} min late on a bad day (P90)`;

      item.append(head, stops);
      if (leg.mode) {
        item.append(metrics);
      }
      list.appendChild(item);
    }

    if (homebound) {
      list.append(homeWalk);
    } else if (resolvedOfficeWalkMins) {
      list.append(officeWalk);
    }
    return list;
  }

  private syncLegLiveBadge(
    left: HTMLElement,
    routeName: string,
    mode: TransitMode,
    liveStatuses?: ReadonlyMap<string, LineLiveStatus>,
  ): void {
    const liveStatus = matchLineLiveStatus(routeName, mode, liveStatuses);
    const existing = left.querySelector<HTMLSpanElement>(".leg-live-badge");
    if (!liveStatus || liveStatus.severity === "good") {
      existing?.remove();
      return;
    }

    const badge = existing ?? left.ownerDocument.createElement("span");
    const nextClass = `leg-live-badge leg-live-badge--${liveStatus.severity}`;
    if (badge.className !== nextClass) {
      badge.className = nextClass;
    }
    if (badge.textContent !== liveStatus.statusDescription) {
      badge.textContent = liveStatus.statusDescription;
    }
    if (liveStatus.reason) {
      if (badge.title !== liveStatus.reason) {
        badge.title = liveStatus.reason;
      }
    } else if (badge.hasAttribute("title")) {
      badge.removeAttribute("title");
    }
    if (!existing) {
      left.append(badge);
    }
  }

  private formatCushionedDriverNote(
    explanation: HexExplanation,
    pinB: ResolvedPin | null,
  ): string | null {
    if (
      pinB !== null ||
      isDirectWalkOnly(
        explanation.legs,
        explanation.walkMins,
        explanation.directWalkMins,
      )
    ) {
      return null;
    }
    if (explanation.scheduledMins === null || explanation.p90Mins === null) {
      return null;
    }
    const spread = explanation.p90Mins - explanation.scheduledMins;
    if (spread < 0) {
      return null;
    }
    const maxLegP90 = this.getMaxDisplayedLegP90DelayMins(explanation);
    if (maxLegP90 === null || Math.round(maxLegP90) <= spread) {
      return null;
    }
    return `A bad day adds less to the whole journey (${spread} min) when other departures or routes can absorb one line's delays.`;
  }

  private getMaxDisplayedLegP90DelayMins(
    explanation: HexExplanation,
  ): number | null {
    let maxP90 = Number.NEGATIVE_INFINITY;
    for (const leg of explanation.legs) {
      if (
        leg.mode !== undefined &&
        Number.isFinite(leg.p90DelayMins) &&
        leg.p90DelayMins > maxP90
      ) {
        maxP90 = leg.p90DelayMins;
      }
    }
    return Number.isFinite(maxP90) ? maxP90 : null;
  }

  private renderLeaveArrive(
    times: readonly [number, number] | undefined,
  ): HTMLParagraphElement | string {
    if (!times) return "";
    const line = document.createElement("p");
    line.className = "inspector-disclosure__text leave-arrive";
    line.textContent = `Leave ${formatClockMins(times[0])}, arrive ${formatClockMins(times[1])} with no delays`;
    return line;
  }

  private renderWalkAlternative(
    pin: ResolvedPin,
    homebound: boolean,
    legs: readonly RouteLeg[],
    directWalkMins: number | undefined,
  ): HTMLParagraphElement | null {
    // The engine only sets directWalkMins for walks short enough to suggest.
    if (legs.length === 0 || directWalkMins === undefined) {
      return null;
    }
    const note = document.createElement("p");
    note.className = "inspector-disclosure__text walk-alternative";
    note.textContent = `Walk-only alternative: about ${directWalkMins} min directly ${homebound ? "from" : "to"} ${nameOffice(pin)} (no rail delay risk).`;
    return note;
  }

  private walkItem(label: string, minutes: number): HTMLLIElement {
    const walkItem = document.createElement("li");
    walkItem.className = "leg-item leg-item--walk";
    const walkHead = document.createElement("div");
    walkHead.className = "leg-item__head";
    const walkLabel = document.createElement("span");
    walkLabel.className = "leg-item__route";
    walkLabel.textContent = label;
    const walkDur = document.createElement("span");
    walkDur.className = "leg-item__mins";
    walkDur.textContent = `${minutes} min`;
    walkHead.append(walkLabel, walkDur);
    walkItem.appendChild(walkHead);
    return walkItem;
  }
}
