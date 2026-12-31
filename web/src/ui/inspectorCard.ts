import {
  airConditioningNote,
  buildAirConditioningLine,
} from "./airConditioning";
import { drawAnswer, type AreaCosts } from "./areaAnswer";
import { isBusStop, tidyAreaName } from "./areaName";
import { buildCrowdingLine, crowdingNote } from "./crowding";
import type { AreaDetailsView } from "../app/areaDetails";
import type { LineStatuses } from "../app/statusPills";
import { closeTip, describeTrips, explain, hints, notes, costNote, airReading, lineNote, tooLateNote, tripsStatusText } from "./figureInfo";
import {
  buildFold,
  closedKey,
  readOpenFolds,
  rememberFolds,
  type FoldParts,
} from "./fold";
import { floodNote, floodReading, noiseNote, noiseReading } from "./noiseFlood";
import {
  DEFAULT_COMMUTE_TIMES,
  RELIABILITY_MODES,
  SATURDAY_HOME_LABEL,
  formatClockMins,
  formatCommuteMins,
  formatQuickTripLabel,
  formatReliabilityLabel,
  formatRentBedroomMetricLabel,
  formatSaturdayHome,
  getModeMinutes,
  getMonthlyCouncilTaxGbp,
  getQuickTripMins,
  getRentForBand,
  isHomebound,
  type CrimeSummary,
  type HexExplanation,
  type QuickTripPlaceTime,
  type ReliabilityMode,
  type ResolvedPin,
  type RouteLeg,
  type TransitMode,
} from "../worker/types";
import { buildCommuteByTime } from "./commuteByTime";
import { describeHome, type HomeText } from "./homeComparison";
import {
  formatHousing,
  formatRentTrend,
  formatSoldPriceSample,
} from "./housing";
import {
  formatHomeZone,
  formatMonthlyGbp,
  getMonthlyTotal,
  getTravelCost,
} from "./monthlyCost";
import { describeNormalRoute } from "./normalRoute";
import { buildPropertyLinks, normalizeOutcode } from "./propertyLinks";
import { getJourneys, isDirectWalkOnly, type Journey } from "./journeys";
import { nameOffice } from "./officeWalk";
import { DEFAULT_RAILCARD } from "./railcard";
import { showLastTrain } from "./lastTrainLine";
import { formatPlaceMins, placeFigure, showPlaces } from "./placeFigure";
import { hold, make, redraw } from "./redraw";
import { describeSchool, type SchoolTrigger } from "./schoolOptions";
import {
  attachSheetSwipeDismiss,
  createSheetHandle,
  type SheetSwipeDismissHandle,
} from "./sheetSwipe";
import { buildTflLink } from "./tflJourneyLink";
import { matchLineLiveStatus } from "./tflStatus";
import { formatTiming } from "./trainFrequency";
import {
  formatTravelOptions,
  formatUnusualOptions,
  type TravelMenus,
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

/** Name the source of a leg's delay figures. */
function legMetricsLabel(mode: TransitMode | undefined): string {
  if (mode === "national_rail") return "Operator estimate";
  return mode === "elizabeth" || mode === "overground"
    ? "Line or operator estimate"
    : "Line average";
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
  { legs, walkMins, accessMode, officeWalkMins }: Journey,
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

const isWalkOnly = ({ legs, walkMins, directWalkMins }: Journey): boolean =>
  isDirectWalkOnly(legs, walkMins, directWalkMins);

const LOADING = "Loading\u2026";

export interface InspectorCompareState {
  readonly pinned: boolean;
  readonly count: number;
  readonly max: number;
}

/** What pressing something in the area details does. */
export interface InspectorActions {
  readonly onClose: () => void;
  readonly onToggleCompare: (h3Index: string) => void;
  readonly onModeChange: (mode: ReliabilityMode) => void;
  readonly onSetHome: (h3Index: string, name: string) => void;
  readonly onEditHome: () => void;
  readonly schoolTrigger?: SchoolTrigger;
  readonly travelMenus?: TravelMenus;
}

/** A part that opens and closes. */
interface Section extends FoldParts {
  /** Remember under this name whether it is open. */
  readonly key: string;
  readonly title: string;
  /** Name it now, though what else it holds is still on its way. */
  readonly loading?: boolean;
  /** Say how often trains run, in a second line below the first. */
  readonly frequency?: string;
  /** Show it as soon as the group around it opens, until someone closes it. */
  readonly startsOpen?: boolean;
  /** The sections of a group, below what the group holds itself. */
  readonly sections?: readonly (Section | null)[];
}

/** Name a section that is still on its way, with what is known already. */
const loadingSection = (
  key: string,
  title: string,
  known: Partial<Section> = {},
): Section => ({ key, title, line: LOADING, content: [], loading: true, ...known });

/** List what sets the price of a commute, apart from its route. */
function getTravelOptions({ travel, times, trip }: AreaDetailsView) {
  const { officeDays, railcard, parkingGbp } = travel;
  const homebound = isHomebound(trip);
  return { officeDays, railcard, parkingGbp, times, homebound };
}

/** Price each part of living here, and add up the parts that are known. */
function getCosts(view: AreaDetailsView): AreaCosts {
  const { details, rentBedrooms, pinB } = view;
  const rent = getRentForBand(details, rentBedrooms);
  const bandD = details.neighbourhood?.councilTaxBandDGbp;
  const travel = getTravelCost(details, pinB !== null, getTravelOptions(view));
  return {
    rent: rent > 0 ? rent : null,
    monthlyTax: getMonthlyCouncilTaxGbp(bandD),
    travel,
    total: getMonthlyTotal(rent, bandD, travel.gbp),
  };
}

/** Return the chosen time to arrive at work, or to leave it. */
const getTripMins = ({ trip, times }: AreaDetailsView): number =>
  times[isHomebound(trip) ? "eveningDepartMins" : "morningArriveMins"];

/** Tell whether the way shown in the heading is a walk without a ride. */
function isShownWalkOnly({ details, mode, pinA, pinB }: AreaDetailsView): boolean {
  const { bestStationName, walkMins } = details;
  const journeys = getJourneys(details, pinA, pinB);
  if (!pinB) return isWalkOnly(journeys[0]);
  return (
    getModeMinutes(details, mode) === walkMins &&
    journeys.some(
      (journey) =>
        isWalkOnly(journey) &&
        journey.stationName === bestStationName &&
        journey.walkMins === walkMins,
    )
  );
}

/** Name the borough and postcode area, as far as they are known. */
function getAreaNames({ details: { neighbourhood } }: AreaDetailsView): string[] {
  const outcode = neighbourhood?.outcode;
  return [
    neighbourhood?.boroughName?.trim(),
    normalizeOutcode(outcode) ?? outcode?.trim(),
  ].filter((name): name is string => Boolean(name));
}

/** The area details: a panel on a computer, and a sheet on a phone. */
export class HexInspectorCard {
  private readonly handleBar = createSheetHandle("inspector-card__handle");
  private readonly sheetSwipe: SheetSwipeDismissHandle;
  private readonly openFolds = readOpenFolds();
  /** What is on screen. Listeners read it, as they outlast each redraw. */
  private view!: AreaDetailsView;

  constructor(
    private readonly root: HTMLElement,
    private readonly actions: InspectorActions,
    /** Draws itself, and stays in place. */
    private readonly flatsHere: HTMLElement,
  ) {
    this.root.className = "inspector-card";
    this.root.hidden = true;
    rememberFolds(this.root, this.openFolds);
    this.sheetSwipe = attachSheetSwipeDismiss({
      sheetEl: this.root,
      handleEl: this.handleBar,
      headerSelector: ".inspector-card__handle, .inspector-card__header",
      bodySelector: ".inspector-card__body",
      isActive: () => !this.root.hidden,
      onDismiss: () => this.actions.onClose(),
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

  /** Show these details, leaving alone whatever they don't change. */
  public draw(view: AreaDetailsView): void {
    const { root } = this;
    const opening = root.hidden;
    const focused = root.contains(document.activeElement)
      ? document.activeElement
      : null;
    if (!opening && view.details.h3Index !== this.view.details.h3Index) {
      closeTip();
    }
    this.view = view;
    const costs = getCosts(view);
    const body = make(
      "div",
      "inspector-card__body",
      drawAnswer(view, costs),
      this.drawHomeLine(),
      ...[
        this.describeCommute(),
        this.describeCosts(costs),
        this.describeNeighbourhood(),
        this.describeQuickTrips(),
      ].map((section) => section && this.drawSection(section)),
      this.drawListings(),
      hold(this.flatsHere),
    );
    showPlaces(body, view.places);
    redraw(root, [hold(this.handleBar), this.drawHeader(), body]);
    root.hidden = false;
    root.setAttribute("aria-busy", String(view.details.loading === true));
    // Start at the top, but stay put when moving from one area to another.
    if (opening) root.scrollTop = root.children[2]!.scrollTop = 0;
    if (focused && (!root.contains(focused) || focused.matches(":disabled"))) {
      this.focus(".inspector-card__close");
    }
  }

  private focus(selector: string): void {
    this.root.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  }

  /** Build a button that does this whenever it is pressed. */
  private button(
    className: string,
    text: string,
    onClick: () => void,
  ): HTMLButtonElement {
    const button = make("button", className, text);
    button.type = "button";
    button.addEventListener("click", onClick);
    return button;
  }

  private drawSection(
    section: Section,
    headingTag?: "h3" | "h4",
  ): HTMLDetailsElement {
    const { key, title, line, loading, frequency, content, sections } = section;
    const mark = loading && make("p", "snap-caption loading-mark", LOADING);
    const fold = buildFold(
      title,
      { ...section, content: mark ? [...content, mark] : content },
      headingTag,
    );
    fold.dataset.section = key;
    fold.open = this.openFolds.has(key);
    if (section.startsOpen) {
      fold.dataset.startsOpen = "";
      fold.open = !this.openFolds.has(closedKey(key));
    }
    if (sections) {
      fold.classList.add("fold--group");
      for (const part of sections) {
        if (part) fold.lastElementChild!.append(this.drawSection(part, "h4"));
      }
    }
    if (frequency) {
      const row = make("span", "fold__frequency", frequency);
      fold.querySelector(".fold__summary")!.append(row);
    }
    if (loading) {
      const lineEl = fold.querySelector(".fold__line")!;
      lineEl.classList.toggle("loading-mark", line === LOADING);
      // Hold the space the last area took, so the sections below stay still.
      const own = sections ? " > :not(.fold, .figure-info)" : "";
      const selector = `[data-section="${key}"] > .fold__body${own}`;
      const last = this.root.querySelector<HTMLElement>(selector)?.offsetHeight;
      const space = sections && mark ? mark : fold.querySelector("div")!;
      if (last) space.style.minHeight = `${last}px`;
    }
    return fold;
  }

  private drawHeader(): HTMLElement {
    const { view, actions } = this;
    const { details, compare } = view;
    const { loading, walkMins, accessMode = "walk" } = details;
    const homebound = isHomebound(view.trip);
    const title = make(
      "h2",
      `inspector-card__title${loading ? " loading-mark" : ""}`,
      loading
        ? LOADING
        : tidyAreaName(details.bestStationName ?? "No route available"),
    );
    const names = getAreaNames(view);
    const zone = formatHomeZone(details);
    const stop = isBusStop(details.bestStationName) ? "the bus stop" : "station";
    const access = isShownWalkOnly(view)
      ? `direct walk${homebound ? " home" : ""}`
      : `${accessMode} ${homebound ? "home" : `to ${stop}`}`;
    const meta = make(
      "div",
      "inspector-card__meta",
      ...(loading
        ? // Hold the space of the two lines that most areas have here.
          [1, 2].map(() => make("span", "is-line", "\u00a0"))
        : [
            names.length > 0 &&
              make("span", "inspector-card__area", names.join(" \u00b7 ")),
            walkMins !== undefined && make("span", "", `${walkMins} min ${access}`),
            zone !== null && make("span", "inspector-card__zone", zone),
          ]),
    );

    const { pinned, count, max } = compare;
    const isFull = !pinned && count >= max;
    const compareBtn = this.button(
      `inspector-card__compare${pinned ? " is-pinned" : ""}`,
      pinned ? "Pinned \u2713" : isFull ? `Compare (${count}/${max})` : "+ Compare",
      () => actions.onToggleCompare(this.view.details.h3Index),
    );
    compareBtn.setAttribute("aria-pressed", String(pinned));
    compareBtn.disabled = isFull;
    compareBtn.title = pinned
      ? "Remove this area from comparison"
      : isFull
        ? "Maximum 3 areas pinned \u2013 remove one to add another"
        : "Pin this area for side-by-side comparison";
    const closeBtn = this.button("inspector-card__close", "\u00d7", () =>
      actions.onClose(),
    );
    closeBtn.setAttribute("aria-label", "Close area details");
    const setHomeBtn = this.button("home-link home-link--set", "Set as home", () =>
      this.setHome(),
    );
    setHomeBtn.title =
      "Compare other areas with this one. Kept only in this browser.";
    const hasHome = this.describeHome() !== null;
    return make(
      "header",
      "inspector-card__header",
      make("div", "inspector-card__heading", title, meta),
      make(
        "div",
        "inspector-card__actions",
        compareBtn,
        closeBtn,
        !hasHome && !loading && setHomeBtn,
      ),
    );
  }

  private setHome(): void {
    const { view } = this;
    const { h3Index, bestStationName } = view.details;
    // A route that is only a walk names the workplace, not a station here.
    const station =
      !isShownWalkOnly(view) && bestStationName && tidyAreaName(bestStationName);
    this.actions.onSetHome(
      h3Index,
      station || (getAreaNames(view)[0] ?? "This area"),
    );
    this.focus(".home-line > .home-link");
  }

  private describeHome(): HomeText | null {
    const { view } = this;
    const { details, mode, rentBedrooms, pinB } = view;
    const { home, homeDetails } = view.home;
    return describeHome(details, details.loading ? { home } : { home, homeDetails }, {
      mode,
      rentBedrooms,
      twoWorkplaces: pinB !== null,
      travel: getTravelOptions(view),
    });
  }

  private drawHomeLine(): HTMLElement | null {
    const text = this.describeHome();
    if (!text) return null;
    const edit = this.button("home-link", "Edit", () => this.actions.onEditHome());
    edit.setAttribute("aria-label", "Edit current home");
    return make(
      "div",
      "home-line",
      make("strong", "", text.line),
      edit,
      make("span", "", text.typical ?? ""),
    );
  }

  /** Group the times with the journey behind them and how it can vary. */
  private describeCommute(): Section {
    const { view } = this;
    const { details, pinA, pinB } = view;
    const journeys = this.describeJourneys();
    const normalRoute = describeNormalRoute(
      details,
      pinB !== null,
      getTravelOptions(view),
    );
    const lastTrain = make("p", "last-train");
    showLastTrain(lastTrain, view.lastTrain, pinB ? pinA.label : undefined);
    return {
      key: "commute",
      title: "Commute",
      line: journeys.line,
      value: journeys.value,
      content: [
        this.drawTimes(),
        normalRoute ? make("p", "normal-route", normalRoute) : "",
        lastTrain,
      ],
      sections: [journeys, this.describeByTime(), this.describeDelays()],
    };
  }

  private drawTimes(): HTMLElement {
    const { details, trip, chosenMode } = this.view;
    const { scheduledMins } = details;
    const tripMins = getTripMins(this.view);
    const evening = isHomebound(trip);
    const usual =
      DEFAULT_COMMUTE_TIMES[evening ? "eveningDepartMins" : "morningArriveMins"];
    const suffix =
      tripMins === usual
        ? ""
        : ` \u00b7 ${evening ? "from" : "by"} ${formatClockMins(tripMins)}`;
    const title = make(
      "h4",
      "inspector-section__title",
      `Commute Times (Weekday ${evening ? "Evening" : "Morning"}${suffix})`,
    );
    const hasTimes = RELIABILITY_MODES.some(
      (mode) => getModeMinutes(details, mode) !== null,
    );
    if (hasTimes) explain(title, notes.times);

    const describeDelta = (mode: ReliabilityMode, mins: number | null) => {
      if (mode === "scheduled") return "Timetable";
      if (scheduledMins === null) return "\u2014";
      if (mins === null) return "Too late to time";
      const diff = mins - scheduledMins;
      return diff === 0
        ? "Same time"
        : `${Math.abs(diff)} min ${diff > 0 ? "longer" : "shorter"}`;
    };
    const stats = RELIABILITY_MODES.map((mode) => {
      const mins = getModeMinutes(details, mode);
      const chosen = mode === chosenMode;
      const stat = this.button(
        `horizon-stat${chosen ? " is-active" : ""}`,
        "",
        () => this.actions.onModeChange(mode),
      );
      stat.dataset.mode = mode;
      stat.setAttribute("aria-pressed", String(chosen));
      const label = make("span", "horizon-stat__label", formatReliabilityLabel(mode));
      label.dataset.hint = hints[mode];
      stat.append(
        label,
        make("strong", "horizon-stat__value", formatCommuteMins(mins)),
        make("span", "horizon-stat__delta", describeDelta(mode, mins)),
      );
      return stat;
    });
    return make(
      "section",
      "inspector-section",
      title,
      make("div", "horizon-grid", ...stats),
    );
  }

  /** Total the rent, council tax and travel, and list each one. */
  private describeCosts({ rent, monthlyTax, travel, total }: AreaCosts): Section {
    const { view } = this;
    const { details, rentBedrooms, pinB } = view;
    const demo = view.engineSource === "demo";
    const { neighbourhood, medianPriceKGbp } = details;
    const options = getTravelOptions(view);
    const bandD = neighbourhood?.councilTaxBandDGbp;

    const kind = demo ? "Illustrative" : "Typical";
    const trend = neighbourhood?.boroughRentTrend;
    const change = trend && formatRentTrend(trend);
    // Keep the month together when the figures fill the first line.
    const trendEl =
      trend !== undefined &&
      make(
        "span",
        "housing-metric__meta",
        change
          ? `Borough rents: ${change.fiveYear} \u00b7 ${change.oneYear} ${`(to ${change.month})`.replaceAll(" ", "\u00a0")}`
          : "Borough rents: not available",
      );
    if (trendEl) trendEl.dataset.metric = "rent-trend";
    const sample =
      Number.isFinite(medianPriceKGbp) &&
      medianPriceKGbp > 0 &&
      formatSoldPriceSample(details.priceSalesCount, details.lastSoldDays);
    const housing = make(
      "section",
      "inspector-section inspector-housing",
      make(
        "div",
        "housing-metric",
        make(
          "span",
          "housing-metric__label",
          `${kind} ${formatRentBedroomMetricLabel(rentBedrooms)} Rent`,
        ),
        make("strong", "housing-metric__value", formatHousing(rent ?? 0, "/mo")),
        trendEl,
      ),
      make(
        "div",
        "housing-metric",
        make("span", "housing-metric__label", `${kind} Sold Price (all types)`),
        make("strong", "housing-metric__value", formatHousing(medianPriceKGbp, "k")),
        sample && make("span", "housing-metric__meta", sample),
      ),
    );

    const parts = Object.entries({
      Rent: rent,
      "Council tax": monthlyTax,
      Travel: travel.gbp,
    }).map(([label, gbp]) =>
      gbp === null
        ? `no ${label.toLowerCase()} figure`
        : `${label} ${formatMonthlyGbp(gbp, label === "Travel" && travel.upTo).replace("/mo", "").replace("Up", "up")}`,
    );
    if (details.loading) {
      // Only the rent is known yet. Hold the space of the total beside it.
      return loadingSection("cost", "Monthly cost", {
        value: "\u00a0",
        line: `${parts[0]} \u00b7 ${LOADING}`,
        content: [housing],
      });
    }

    const row = (value: string, sub = "") =>
      make(
        "div",
        "tax-metric__row",
        make("strong", "tax-metric__value", value),
        sub && make("span", "tax-metric__sub", sub),
      );
    const travelLabel = make(
      "span",
      "tax-metric__label",
      `Travel${pinB ? " to Both Workplaces" : ""} (Adult), ${formatTravelOptions(options)}`,
    );
    this.actions.travelMenus?.(travelLabel, options, hold);
    const others = make(
      "section",
      "inspector-section inspector-tax",
      make(
        "div",
        "tax-metric",
        make("span", "tax-metric__label", "Council Tax (Band D)"),
        bandD === undefined || monthlyTax === null
          ? row("No data")
          : row(
              formatMonthlyGbp(monthlyTax),
              ` \u00b7 \u00a3${bandD.toLocaleString("en-GB")}/yr`,
            ),
      ),
      make(
        "div",
        "tax-metric tax-metric--travel",
        travelLabel,
        row(
          travel.gbp === null
            ? "No price"
            : formatMonthlyGbp(travel.gbp, travel.upTo),
        ),
        travel.note && make("span", "tax-metric__meta", travel.note),
      ),
    );
    return {
      key: "cost",
      title: total?.complete === false ? "Partial monthly cost" : "Monthly cost",
      value: total ? formatMonthlyGbp(total.gbp, travel.upTo) : "No total",
      line: [
        parts.join(" \u00b7 "),
        ...(travel.gbp === null ? [] : formatUnusualOptions(options)),
      ].join(", "),
      note: costNote(trend !== undefined, options.railcard !== DEFAULT_RAILCARD),
      content: [housing, others],
    };
  }

  private drawListings(): HTMLElement | null {
    const { details, rentBedrooms, limits } = this.view;
    const outcode = details.neighbourhood?.outcode;
    const label = (text: string) =>
      make("span", "inspector-listings__label", text);
    const className = "inspector-section inspector-listings";
    if (details.loading) {
      // Hold the space of the links, which need the postcode area.
      const space = make("span", "listing-pill", "\u00a0");
      space.style.visibility = "hidden";
      return make("section", className, label("Homes to rent"), space);
    }
    const links = buildPropertyLinks(outcode, rentBedrooms, limits.maxRentGbp);
    if (links.length === 0) return null;
    const pills = links.map((link) => {
      const pill = make("a", "listing-pill", link.label);
      pill.href = link.href;
      pill.target = "_blank";
      pill.rel = "noopener noreferrer";
      return pill;
    });
    const cleaned = normalizeOutcode(outcode);
    return make(
      "section",
      className,
      label(cleaned ? `Rent in ${cleaned}` : "Homes to rent"),
      make("div", "inspector-listings__pills", ...pills),
    );
  }

  private describeJourneys(): Section {
    const { details, trip, pinA, pinB, engineSource, trainFrequency } = this.view;
    const homebound = isHomebound(trip);
    const key = "journey";
    const title = pinB
      ? "Journeys"
      : `Journey ${homebound ? "from" : "to"} ${pinA.label}`;
    const startsOpen = true;
    if (details.loading) return loadingSection(key, title, { startsOpen });
    const [first, second] = getJourneys(details, pinA, pinB);
    const demo = engineSource === "demo";
    const modes = [...first.legs, ...(second?.legs ?? [])].flatMap(
      ({ mode }) => mode ?? [],
    );
    const hasCrowding = !demo && modes.length > 0;
    const airConditioning = demo ? "" : buildAirConditioningLine(details);
    const lineA = describeRoute(first, homebound);
    const content = [
      hasCrowding ? buildCrowdingLine(details) : "",
      airConditioning,
      this.drawJourney(first, pinB && `Workplace A: ${first.pin.label}`),
      second
        ? this.drawJourney(second, `Workplace B: ${second.pin.label}`)
        : "",
    ];
    const isDisrupted = content.some(
      (part) => part instanceof Element && part.querySelector(".leg-live-badge"),
    );
    return {
      key,
      title,
      startsOpen,
      line: second
        ? `A: ${lineA} \u00b7 B: ${describeRoute(second, homebound)}`
        : lineA,
      // Say so even while the journey is closed.
      value: isDisrupted ? "Disrupted now" : "",
      note: [
        trainFrequency && notes.frequency,
        lineNote(modes),
        hasCrowding && crowdingNote,
        airConditioning && airConditioningNote,
      ]
        .filter(Boolean)
        .join("\n\n"),
      // Keep a line for how often trains run until that is known.
      frequency: trainFrequency
        ? formatTiming(trainFrequency)
        : trainFrequency === undefined
          ? "\u2026"
          : "",
      content,
    };
  }

  private describeByTime(): Section | null {
    const { view } = this;
    const { details, trip, pinB, commuteByTime } = view;
    const key = "by-time";
    const title = `Other ${isHomebound(trip) ? "leaving" : "arrival"} times`;
    if (
      commuteByTime === null ||
      commuteByTime?.times.every((mins) => mins === null)
    ) {
      return null;
    }
    if (details.loading || !commuteByTime) return loadingSection(key, title);
    const chosen = getTripMins(view);
    return {
      key,
      title,
      ...buildCommuteByTime(commuteByTime, trip, chosen, pinB !== null),
    };
  }

  private describeDelays(): Section {
    const { details, trip, pinB, engineSource } = this.view;
    const { scheduledMins, p50Mins, p90Mins } = details;
    const isTooLate = p90Mins === null && scheduledMins !== null;
    const key = "reliability";
    const title = "Delays";
    const line = isTooLate
      ? "A bad day (P90) is too late to time"
      : p90Mins === null || scheduledMins === null
        ? "No delay estimate"
        : `A bad day (P90) adds ${Math.max(0, p90Mins - scheduledMins)} min`;
    if (details.loading) return loadingSection(key, title, { line });
    const text = "inspector-disclosure__text";
    const cushioned = describeCushion(details, pinB);
    return {
      key,
      title,
      line,
      value: engineSource === "demo" ? "Illustrative" : "",
      content: [
        make(
          "section",
          "inspector-driver",
          isTooLate &&
            make("p", text, tooLateNote(p50Mins === null, isHomebound(trip))),
          make("p", "inspector-driver__text", details.degradationDriver),
          cushioned && make("p", "inspector-driver__note", cushioned),
          make("p", text, details.reliabilityNotice),
        ),
      ],
    };
  }

  private describeNeighbourhood(): Section | null {
    const { details, schoolKey, engineSource } = this.view;
    const key = "neighbourhood";
    const title = "Neighbourhood";
    const crime = this.describeCrime();
    if (details.loading) return loadingSection(key, title, { sections: [crime] });
    const crimeLine = crime?.line && `Crime ${crime.line[0]!.toLowerCase()}${crime.line.slice(1)}`;
    const alone = crime && { key, title, line: crimeLine!, content: [], sections: [crime] };
    const { neighbourhood } = details;
    if (!neighbourhood) return alone;
    const rows: {
      readonly key: string;
      readonly label: string;
      readonly value: string | readonly HTMLElement[];
      readonly note: string;
    }[] = [];

    const { parkWalkMins, supermarketWalkMins, gymWalkMins } = neighbourhood;
    const amenities = (
      [
        ["park", "Park", parkWalkMins],
        ["shop", "Shop", supermarketWalkMins],
        ["gym", "Gym", gymWalkMins],
      ] as const
    ).flatMap(([place, label, mins = -1]) =>
      Number.isFinite(mins) && mins >= 0
        ? [placeFigure(place, `${label} ${formatPlaceMins(mins)}`)]
        : [],
    );
    if (amenities.length > 0) {
      rows.push({
        key: "amenities",
        label: "Amenities",
        value: amenities,
        note: notes.amenities,
      });
    }

    const { schoolWalks, gpWalkMins, hospitalWalkMins } = neighbourhood;
    const school = describeSchool(schoolWalks, schoolKey);
    const services: HTMLElement[] = [];
    if (school) {
      const figure = placeFigure(school.key, `${school.label} ${school.value}`);
      services.push(make("span", "school-figure", figure));
    }
    if (gpWalkMins !== undefined) {
      services.push(placeFigure("gp", `GP ${formatPlaceMins(gpWalkMins)}`));
    }
    if (hospitalWalkMins !== undefined) {
      services.push(
        placeFigure("hospital", `Hospital ${formatPlaceMins(hospitalWalkMins)}`),
      );
    }
    if (services.length > 0) {
      const hasHealth =
        gpWalkMins !== undefined || hospitalWalkMins !== undefined;
      rows.push({
        key: "schools-health",
        label:
          school === null ? "Health" : hasHealth ? "Schools & Health" : "Schools",
        value: services,
        note:
          school === null
            ? notes.health
            : hasHealth
              ? notes.services
              : notes.school,
      });
    }

    const { gigabitPct = -1, medianDownloadMbps = 0 } = neighbourhood;
    const hasSpeed = Number.isFinite(medianDownloadMbps) && medianDownloadMbps > 0;
    const broadband = [
      gigabitPct >= 0 && gigabitPct <= 100 && `Gigabit ${gigabitPct}%`,
      hasSpeed && `${medianDownloadMbps.toLocaleString("en-GB")} Mbps median`,
    ].filter(Boolean);
    if (broadband.length > 0) {
      rows.push({
        key: "broadband",
        label: "Broadband",
        value: broadband.join(" \u00b7 "),
        note: notes.broadband + (hasSpeed ? notes.speed : ""),
      });
    }

    const no2 = airReading("no2", neighbourhood.no2Ugm3);
    const pm25 = airReading("pm25", neighbourhood.pm25Ugm3);
    if (no2 || pm25) {
      rows.push({
        key: "air",
        label: "Air Quality",
        value: [no2 && `NO\u2082 ${no2}`, pm25 && `PM2.5 ${pm25}`]
          .filter(Boolean)
          .join(" \u00b7 "),
        note: notes.air,
      });
    }

    // Older data files leave these out. Say so when only this area is unknown.
    if (neighbourhood.noiseDb !== undefined) {
      const noise = noiseReading(neighbourhood.noiseDb);
      rows.push({
        key: "noise",
        label: "Road & Rail Noise",
        value: noise
          ? `${noise.band} (${noise.text}) \u00b7 excludes aircraft`
          : "Unavailable",
        note: noiseNote,
      });
    }
    if (neighbourhood.floodPct !== undefined) {
      const flood = floodReading(neighbourhood.floodPct);
      rows.push({
        key: "flood",
        label: "Flood Risk",
        value: flood ? `${flood.band} (${flood.text})` : "Unavailable",
        note: floodNote,
      });
    }
    if (rows.length === 0) return alone;

    const list = make("dl", "neighbourhood-list");
    for (const row of rows) {
      const label = make("dt", "neighbourhood-row__label", row.label);
      // Explain school ratings beside them, and the other rows together.
      if (row.key === "schools-health") explain(label, row.note);
      const value = make("dd", "neighbourhood-row__value");
      if (typeof row.value === "string") value.append(row.value);
      else value.append(...row.value.flatMap((el, i) => (i ? [" \u00b7 ", el] : [el])));
      const item = make("div", "neighbourhood-row", label, value);
      item.dataset.neighbourhoodRow = row.key;
      list.append(item);
    }
    if (school) {
      const trigger = this.actions.schoolTrigger?.(schoolWalks!);
      if (trigger) services[0]!.after(hold(trigger));
    }
    const others = rows.filter((row) => row.key !== "schools-health");
    const [main] = others;
    const mainLine = !main
      ? rows[0]!.label
      : typeof main.value === "string"
        ? main.value
        : main.value.map((el) => el.textContent).join(" \u00b7 ");
    return {
      key,
      title,
      line: [mainLine, crimeLine].filter(Boolean).join(" \u00b7 "),
      value: engineSource === "demo" ? "Illustrative" : "",
      note: others.map(({ note }) => note).join("\n\n"),
      content: [make("section", "inspector-section inspector-neighbourhood", list)],
      sections: [crime],
    };
  }

  private describeCrime(): Section | null {
    const { details, engineSource } = this.view;
    const key = "crime";
    const title = "Crime";
    const startsOpen = true;
    if (details.loading) return loadingSection(key, title, { startsOpen });
    const { crime } = details;
    if (!crime) return null;
    const period = formatCrimePeriod(crime, engineSource === "demo");
    const rate = `${crime.residentialRatePer1k.toFixed(1)} per 1,000 residents`;
    const { percentileRank } = crime;
    const rank =
      percentileRank >= 1 && percentileRank <= 100
        ? formatCrimeRank(percentileRank)
        : "";
    const breakdown = [
      `Violence ${crime.violenceRatePer1k.toFixed(1)}`,
      `Antisocial behaviour & public order ${crime.asbOrderRatePer1k.toFixed(1)}`,
      `Burglary & robbery ${crime.burglaryRobberyRatePer1k.toFixed(1)}`,
      `Vehicle ${crime.vehicleRatePer1k.toFixed(1)}`,
    ].join(" \u00b7 ");
    const content = make(
      "section",
      "inspector-section inspector-crime",
      make(
        "div",
        "inspector-crime__head",
        period && make("span", "inspector-crime__period", period),
      ),
      make(
        "div",
        "inspector-crime__headline",
        make("strong", "inspector-crime__rate", rate),
        rank && make("span", "inspector-crime__pct", rank),
      ),
      make("p", "inspector-crime__breakdown", breakdown),
      crime.totalRatePer1k > crime.residentialRatePer1k &&
        make(
          "p",
          "inspector-crime__total",
          `All crime, including theft: ${crime.totalRatePer1k.toFixed(1)} per 1,000`,
        ),
      crime.highFootfall &&
        make(
          "p",
          "inspector-crime__caveat",
          "Busy area: visitors can make this rate look higher",
        ),
    );
    return {
      key,
      title,
      startsOpen,
      line: `${rank || rate}${crime.highFootfall ? " \u00b7 Busy area" : ""}`,
      note: notes.crime,
      content: [content],
    };
  }

  private describeQuickTrips(): Section | null {
    const { details, mode: chosen } = this.view;
    const key = "quick-trips";
    if (details.loading) return loadingSection(key, "Quick Trips");
    const { quickTrips, weekdayQuickTrips } = details;
    const trips = describeTrips(chosen, weekdayQuickTrips);
    const { mode } = trips;
    // Prefer the times it has, after failing to time only an added place.
    const status = quickTrips ? undefined : details.quickTripsStatus;
    if (!quickTrips && !status) return null;
    const { presets = [], places = [], saturdayHomeMins } = quickTrips ?? {};
    const format = (place: QuickTripPlaceTime) =>
      trips.format(getQuickTripMins(place.times, mode));
    // Keep each place, its time and the dot after it on one line.
    const separator = "\u00a0\u00b7 ";
    const main = status
      ? [tripsStatusText[status]]
      : presets
          .filter(({ times }) => getQuickTripMins(times, mode) !== null)
          .map((place) =>
            `${place.label} ${format(place)}`.replaceAll(" ", "\u00a0"),
          );
    if (
      main.length === 0 &&
      places.length === 0 &&
      saturdayHomeMins === undefined
    ) {
      return null;
    }
    const row = (kind: string, label: string, time: string) =>
      make(
        "div",
        `inspector-quick-trips__${kind}`,
        make("span", "", label),
        make("strong", "", time),
      );
    const homeTime = formatSaturdayHome(saturdayHomeMins);
    const line = [
      ...main,
      ...places.map((place) => `${place.label} ${format(place)}`),
    ].join(separator);
    return {
      key,
      title: formatQuickTripLabel("Quick Trips", mode),
      // Save the short closed line for the places, unless there are none.
      line: line || `${SATURDAY_HOME_LABEL} ${homeTime}`,
      value: trips.hint,
      note: `${trips.note}\n\n${notes.saturdayHome}`,
      content: [
        make(
          "section",
          "inspector-section inspector-quick-trips",
          make("strong", "inspector-quick-trips__value", main.join(separator)),
          ...places.map((place) => row("place", place.label, format(place))),
          !status && row("saturday", SATURDAY_HOME_LABEL, homeTime),
        ),
      ],
    };
  }

  /** Draw one workplace's route, ending with how to check it. */
  private drawJourney(journey: Journey, title: string | null): HTMLElement {
    const { pin, legs, directWalkMins, leaveArriveMins: times } = journey;
    const { view } = this;
    const homebound = isHomebound(view.trip);
    return make(
      "section",
      "inspector-section",
      title && make("h5", "inspector-section__title", title),
      times &&
        make(
          "p",
          "inspector-disclosure__text leave-arrive",
          `Leave ${formatClockMins(times[0])}, arrive ${formatClockMins(times[1])} with no delays`,
        ),
      drawSteps(journey, homebound, view.lineStatuses),
      // The engine only times walks that are short enough to suggest.
      legs.length > 0 &&
        directWalkMins !== undefined &&
        make(
          "p",
          "inspector-disclosure__text walk-alternative",
          `Walk-only alternative: about ${directWalkMins} min directly ${homebound ? "from" : "to"} ${nameOffice(pin)} (no rail delay risk).`,
        ),
      buildTflLink({
        ...journey,
        homebound,
        mins: getTripMins(view),
        homeCoords: view.details.homeCoords,
      }),
    );
  }
}

/** List the walks and rides of a journey, in order. */
function drawSteps(
  journey: Journey,
  homebound: boolean,
  liveStatuses: LineStatuses | undefined,
): HTMLOListElement {
  const { pin, legs, stationName, walkMins, accessMode } = journey;
  const { officeStationName, officeWalkMins } = journey;
  const list = (...steps: readonly (HTMLElement | false)[]) =>
    make("ol", "leg-list", ...steps);
  const walkStep = (label: string, mins: number) =>
    make(
      "li",
      "leg-item leg-item--walk",
      make(
        "div",
        "leg-item__head",
        make("span", "leg-item__route", label),
        make("span", "leg-item__mins", `${mins} min`),
      ),
    );
  if (stationName === undefined || walkMins === undefined) {
    return list(make("li", "", "No route available"));
  }
  if (isWalkOnly(journey)) {
    const way = homebound ? "home from" : "to";
    return list(walkStep(`Walk directly ${way} ${nameOffice(pin)}`, walkMins));
  }
  const verb = { walk: "Walk", cycle: "Cycle", drive: "Drive" }[accessMode];
  const homeStep = walkStep(
    `${verb} ${homebound ? "home from" : "to"} ${stationName}`,
    walkMins,
  );
  if (accessMode === "drive") {
    const extra = homebound
      ? "Includes 5 min to walk to the car."
      : "Includes 5 min to park and walk in.";
    const left = "Leaves out traffic on the day and whether the car park is full.";
    homeStep.append(make("p", "snap-caption", `${extra} ${left}`));
  }
  const officeStep =
    officeWalkMins > 0 &&
    walkStep(
      `Walk to ${homebound ? officeStationName : nameOffice(pin)}`,
      officeWalkMins,
    );
  const rides = legs.map((leg) => drawRide(leg, liveStatuses));
  return homebound
    ? list(officeStep, ...rides, homeStep)
    : list(homeStep, ...rides, officeStep);
}

/** Draw one ride, or a walk between two stops. */
function drawRide(
  leg: RouteLeg,
  liveStatuses: LineStatuses | undefined,
): HTMLElement {
  const { mode, routeName } = leg;
  const slug = mode === "tube" ? getTubeLineSlug(routeName) : null;
  const status = mode && matchLineLiveStatus(routeName, mode, liveStatuses);
  const badge =
    status &&
    status.severity !== "good" &&
    make(
      "span",
      `leg-live-badge leg-live-badge--${status.severity}`,
      status.statusDescription,
    );
  if (badge && status.reason) badge.title = status.reason;
  return make(
    "li",
    "leg-item",
    make(
      "div",
      "leg-item__head",
      make(
        "div",
        "leg-item__left",
        mode &&
          make(
            "span",
            `mode-tag mode-tag--${mode}${slug ? ` mode-tag--tube-${slug}` : ""}`,
            MODE_LABELS[mode],
          ),
        make("strong", "leg-item__route", routeName),
        badge,
      ),
      make("span", "leg-item__mins", `${leg.durationMins} min`),
    ),
    make("div", "leg-item__stops", `${leg.fromStop} \u2192 ${leg.toStop}`),
    mode !== undefined &&
      make(
        "div",
        "leg-item__metrics",
        `${legMetricsLabel(mode)}: ${leg.cancelRatePct.toFixed(1)}% cancelled \u00b7 ${Number(leg.p90DelayMins.toFixed(1))} min late on a bad day (P90)`,
      ),
  );
}

/** Say why a bad day adds less than the worst delay on one line would. */
function describeCushion(
  { legs, walkMins, directWalkMins, scheduledMins, p90Mins }: HexExplanation,
  pinB: ResolvedPin | null,
): string | null {
  if (pinB || isDirectWalkOnly(legs, walkMins, directWalkMins)) return null;
  if (scheduledMins === null || p90Mins === null) return null;
  const spread = p90Mins - scheduledMins;
  const delays = legs.flatMap(({ mode, p90DelayMins }) =>
    mode !== undefined && Number.isFinite(p90DelayMins) ? [p90DelayMins] : [],
  );
  if (spread < 0 || Math.round(Math.max(...delays)) <= spread) return null;
  return `A bad day adds less to the whole journey (${spread} min) when other departures or routes can absorb one line's delays.`;
}
