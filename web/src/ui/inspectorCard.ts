import {
  DIRECT_WALK_ALTERNATIVE_MINS,
  DIRECT_WALK_CAP_MINS,
} from "../worker/directWalk";
import {
  DEFAULT_COMMUTE_TIMES,
  DEFAULT_RENT_BEDROOM_BAND,
  RELIABILITY_MODES,
  effectiveWeekdayTrip,
  formatClockMins,
  formatReliabilityLabel,
  formatRentBedroomMetricLabel,
  getRentForBand,
  isHomebound,
  resolveCommuteTimes,
  type CommuteTimes,
  type CrimeSummary,
  type EngineSource,
  type HexExplanation,
  type ReliabilityMode,
  type RentBedroomBand,
  type ResolvedAccessMode,
  type ResolvedPin,
  type RouteLeg,
  type TransitMode,
  type WeekdayTrip,
} from "../worker/types";
import { formatHousing, formatSoldPriceSample } from "./housing";

const MODE_LABELS: Readonly<Record<TransitMode, string>> = {
  national_rail: "National Rail",
  tube: "Tube",
  elizabeth: "Elizabeth Line",
  overground: "Overground",
  dlr: "DLR",
  bus: "Bus",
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

/**
 * Return true when a commuter route is a direct walk with no transit legs and
 * within the direct-walk cap.
 */
export function isDirectWalkOnly(
  legs: readonly RouteLeg[],
  walkMins: number | undefined,
  directWalkMins: number | undefined,
): boolean {
  return (
    legs.length === 0 &&
    directWalkMins !== undefined &&
    directWalkMins <= DIRECT_WALK_CAP_MINS &&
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

/** Format a positive integer with its English ordinal suffix (e.g. 1st, 2nd, 11th). */
export function formatOrdinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) {
    return `${n}th`;
  }
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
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
  return `${crime.monthsCovered} mo to ${monthLabel} ${year}`;
}

function formatMinutes(value: number | null): string {
  return value === null ? "Unreachable" : `${value} min`;
}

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
    case "sat_late":
      return exp.satLateMins;
  }
}

export interface InspectorCompareState {
  readonly pinned: boolean;
  readonly count: number;
  readonly max: number;
}

const INSPECTOR_DRAG_LOCK_PX = 6;
const INSPECTOR_DRAG_ABORT_X_PX = 10;
const INSPECTOR_DRAG_DISMISS_PX = 56;
const INSPECTOR_DRAG_FLICK_MIN_PX = 24;
const INSPECTOR_DRAG_FLICK_VELOCITY = 0.35;
const INSPECTOR_DRAG_MAX_Y = 180;
const INSPECTOR_NON_DRAG_SELECTOR =
  "button, a, input, select, textarea, [contenteditable='true']";

interface InspectorDragState {
  readonly source: "header" | "body";
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startTime: number;
  lockedVertical: boolean;
  horizontalAborted: boolean;
}

function findInspectorTouch(
  touches: TouchList,
  identifier: number,
): Touch | undefined {
  for (let i = 0; i < touches.length; i += 1) {
    const touch = touches.item(i);
    if (touch && touch.identifier === identifier) {
      return touch;
    }
  }
  return undefined;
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
  private readonly usePointerEvents: boolean;
  private activeDrag: InspectorDragState | null = null;

  constructor(
    container: HTMLElement,
    onClose: () => void,
    onToggleCompare?: (h3Index: string) => void,
  ) {
    this.root = container;
    this.onClose = onClose;
    this.onToggleCompare = onToggleCompare;
    this.root.className = "inspector-card";
    this.root.hidden = true;
    this.usePointerEvents = "PointerEvent" in window;

    if (this.usePointerEvents) {
      this.root.addEventListener("pointerdown", this.handleRootPointerDown);
      this.root.addEventListener("touchmove", this.handleRootTouchMoveGuard, {
        passive: false,
      });
    } else {
      this.root.addEventListener("touchstart", this.handleRootTouchStart, {
        passive: true,
      });
    }
  }

  public hide(): void {
    this.clearDragState();
    this.root.hidden = true;
    this.root.replaceChildren();
  }

  public dispose(): void {
    this.clearDragState();
    if (this.usePointerEvents) {
      this.root.removeEventListener("pointerdown", this.handleRootPointerDown);
      this.root.removeEventListener("touchmove", this.handleRootTouchMoveGuard);
    } else {
      this.root.removeEventListener("touchstart", this.handleRootTouchStart);
    }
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
  ): void {
    const resolvedTimes = resolveCommuteTimes(times);
    const homebound = isHomebound(activeMode, trip);
    const demo = engine === "demo";
    const activeEl = document.activeElement;
    const restoreCompareFocus =
      activeEl instanceof HTMLElement &&
      this.root.contains(activeEl) &&
      activeEl.classList.contains("inspector-card__compare");
    this.clearDragState();
    this.root.hidden = false;
    this.root.replaceChildren();

    // Mobile sheet drag handle (hidden on desktop via CSS).
    const handleBar = document.createElement("div");
    handleBar.className = "inspector-card__handle";
    handleBar.setAttribute("aria-hidden", "true");
    const handlePill = document.createElement("span");
    handlePill.className = "mobile-handle";
    handleBar.append(handlePill);

    // Header
    const header = document.createElement("header");
    header.className = "inspector-card__header";

    const titleBlock = document.createElement("div");
    titleBlock.className = "inspector-card__heading";
    const title = document.createElement("h2");
    title.className = "inspector-card__title";
    title.textContent = explanation.bestStationName ?? "No route available";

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
      : `${explanation.walkMins} min ${headerAccessMode === "cycle" ? "cycle" : "walk"} ${homebound ? "home" : "to station"}`;

    const h3Tag = document.createElement("code");
    h3Tag.className = "h3-chip";
    h3Tag.textContent = explanation.h3Index;

    if (explanation.walkMins !== undefined) meta.append(walkTag);
    meta.append(h3Tag);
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
    closeBtn.setAttribute("aria-label", "Close Hex Inspector");
    closeBtn.textContent = "\u00d7";
    closeBtn.addEventListener("click", () => this.onClose());

    actions.append(closeBtn);
    header.append(titleBlock, actions);

    // 4-Horizon Badges
    const horizonSection = document.createElement("section");
    horizonSection.className = "inspector-section";
    const horizonTitle = document.createElement("h3");
    horizonTitle.className = "inspector-section__title";
    const weekdayTrip = effectiveWeekdayTrip(activeMode, trip);
    const weekdaySuffix =
      weekdayTrip === "evening"
        ? resolvedTimes.eveningDepartMins !==
          DEFAULT_COMMUTE_TIMES.eveningDepartMins
          ? ` \u00b7 from ${formatClockMins(resolvedTimes.eveningDepartMins)}`
          : ""
        : resolvedTimes.morningArriveMins !==
            DEFAULT_COMMUTE_TIMES.morningArriveMins
          ? ` \u00b7 by ${formatClockMins(resolvedTimes.morningArriveMins)}`
          : "";
    horizonTitle.textContent = `Door-to-Door Horizons (Weekday ${weekdayTrip === "evening" ? "Evening" : "Morning"}${weekdaySuffix})`;

    const grid = document.createElement("div");
    grid.className = "horizon-grid";

    for (const mode of RELIABILITY_MODES) {
      const value = getExplanationMinutes(explanation, mode);
      const card = document.createElement("div");
      card.className = "horizon-stat";
      if (mode === activeMode) {
        card.classList.add("is-active");
      }

      const label = document.createElement("span");
      label.className = "horizon-stat__label";
      label.textContent = formatReliabilityLabel(mode, resolvedTimes);

      const mins = document.createElement("strong");
      mins.className = "horizon-stat__value";
      mins.textContent = formatMinutes(value);

      const delta = document.createElement("span");
      delta.className = "horizon-stat__delta";
      if (
        mode !== "scheduled" &&
        value !== null &&
        explanation.scheduledMins !== null
      ) {
        const diff = value - explanation.scheduledMins;
        delta.textContent = diff >= 0 ? `+${diff}m vs Sched` : `${diff}m`;
      } else {
        delta.textContent = mode === "scheduled" ? "Timetable" : "\u2014";
      }

      card.append(label, mins, delta);
      grid.appendChild(card);
    }

    horizonSection.append(horizonTitle, grid);

    // Housing Context
    const housingSection = document.createElement("section");
    housingSection.className = "inspector-section inspector-housing";

    const bedroomLabel = formatRentBedroomMetricLabel(rentBedrooms);
    const rentBox = document.createElement("div");
    rentBox.className = "housing-metric";
    const rentLabel = document.createElement("span");
    rentLabel.className = "housing-metric__label";
    rentLabel.textContent = demo
      ? `Illustrative ${bedroomLabel} Rent`
      : `${bedroomLabel} Median Rent`;
    const rentVal = document.createElement("strong");
    rentVal.className = "housing-metric__value";
    rentVal.textContent = formatHousing(
      getRentForBand(explanation, rentBedrooms),
      "/mo",
    );
    rentBox.append(rentLabel, rentVal);

    const priceBox = document.createElement("div");
    priceBox.className = "housing-metric";
    const priceLabel = document.createElement("span");
    priceLabel.className = "housing-metric__label";
    priceLabel.textContent = demo
      ? "Illustrative Sold Price (all types)"
      : "Median Sold Price (all types)";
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

    const crimeSection = explanation.crime
      ? this.renderCrimeSection(explanation.crime, demo)
      : null;

    // Degradation Driver Callout
    const driverSection = document.createElement("section");
    driverSection.className = "inspector-driver";
    const driverTitle = document.createElement("h3");
    driverTitle.className = "inspector-section__title";
    driverTitle.textContent = demo
      ? "Illustrative Reliability"
      : "Reliability Driver";
    const driverBody = document.createElement("p");
    driverBody.className = "inspector-driver__text";
    driverBody.textContent = explanation.degradationDriver;
    driverSection.append(driverTitle, driverBody);

    const cushionedNote = this.formatCushionedDriverNote(
      explanation,
      activeMode,
      pinB,
    );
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
    const legsTitle = document.createElement("h3");
    legsTitle.className = "inspector-section__title";
    legsTitle.textContent = pinB
      ? `Route Breakdown \u2013 Pin A (${pinA.label})`
      : `Route Breakdown (${pinA.label})`;
    legsSection.append(
      legsTitle,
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
      ),
    );
    const pinAAlternative = this.renderWalkAlternative(
      pinA,
      homebound,
      explanation.legs,
      explanation.directWalkMins,
    );
    if (pinAAlternative) legsSection.append(pinAAlternative);

    const bodySections: HTMLElement[] = [
      horizonSection,
      housingSection,
      ...(crimeSection ? [crimeSection] : []),
      driverSection,
      legsSection,
    ];

    // Optional Pin B Route Breakdown in Couple Overlap Mode
    if (pinB && explanation.pinBLegs) {
      const pinBAccessMode: ResolvedAccessMode =
        explanation.pinBAccessMode ?? "walk";
      const legsBSection = document.createElement("section");
      legsBSection.className = "inspector-section";
      const legsBTitle = document.createElement("h3");
      legsBTitle.className = "inspector-section__title";
      legsBTitle.textContent = `Route Breakdown \u2013 Pin B (${pinB.label})`;
      legsBSection.append(
        legsBTitle,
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
        ),
      );
      const pinBAlternative = this.renderWalkAlternative(
        pinB,
        homebound,
        explanation.pinBLegs,
        explanation.pinBDirectWalkMins,
      );
      if (pinBAlternative) legsBSection.append(pinBAlternative);
      bodySections.push(legsBSection);
    }

    // Methodology Disclosure Badge
    const disclosure = document.createElement("footer");
    disclosure.className = "inspector-disclosure";
    const notice = document.createElement("p");
    notice.className = "inspector-disclosure__text";
    notice.textContent = explanation.reliabilityNotice;
    disclosure.append(notice);
    bodySections.push(disclosure);

    const body = document.createElement("div");
    body.className = "inspector-card__body";
    body.append(...bodySections);

    this.root.append(handleBar, header, body);
    if (restoreCompareFocus) {
      const nextCompareBtn = this.root.querySelector<HTMLButtonElement>(
        ".inspector-card__compare",
      );
      if (nextCompareBtn && !nextCompareBtn.disabled) {
        nextCompareBtn.focus();
      } else {
        closeBtn.focus();
      }
    }
  }

  private renderCrimeSection(crime: CrimeSummary, demo: boolean): HTMLElement {
    const section = document.createElement("section");
    section.className = "inspector-section inspector-crime";

    const head = document.createElement("div");
    head.className = "inspector-crime__head";

    const title = document.createElement("h3");
    title.className = "inspector-section__title";
    title.textContent = "Residential Crime";
    head.append(title);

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
    rate.textContent = `${crime.residentialRatePer1k.toFixed(1)} / 1k`;
    headline.append(rate);

    if (crime.percentileRank >= 1 && crime.percentileRank <= 100) {
      const pct = document.createElement("span");
      pct.className = "inspector-crime__pct";
      pct.textContent = `${formatOrdinal(crime.percentileRank)} pct in London`;
      headline.append(pct);
    }

    const breakdown = document.createElement("p");
    breakdown.className = "inspector-crime__breakdown";
    breakdown.textContent =
      `Violence ${crime.violenceRatePer1k.toFixed(1)}` +
      ` \u00b7 ASB & order ${crime.asbOrderRatePer1k.toFixed(1)}` +
      ` \u00b7 Burglary/robbery ${crime.burglaryRobberyRatePer1k.toFixed(1)}` +
      ` \u00b7 Vehicle ${crime.vehicleRatePer1k.toFixed(1)}`;

    section.append(head, headline, breakdown);

    if (crime.totalRatePer1k > crime.residentialRatePer1k) {
      const total = document.createElement("p");
      total.className = "inspector-crime__total";
      total.textContent = `All crime incl. theft: ${crime.totalRatePer1k.toFixed(1)} / 1k`;
      section.append(total);
    }

    if (crime.highFootfall) {
      const caveat = document.createElement("p");
      caveat.className = "inspector-crime__caveat";
      caveat.textContent =
        "High-footfall area \u2013 resident-based rate may appear elevated";
      section.append(caveat);
    }

    return section;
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
            ? `Walk directly home from ${pin.label}`
            : `Walk directly to ${pin.label}`,
          walkMins,
        ),
      );
      return list;
    }

    const resolvedOfficeStationName =
      officeStationName ?? pin.snappedStationName;
    const resolvedOfficeWalkMins = officeWalkMins ?? pin.snapWalkMins;
    const homeAccessLabel =
      accessMode === "cycle"
        ? homebound
          ? `Cycle home from ${stationName}`
          : `Cycle to ${stationName}`
        : homebound
          ? `Walk home from ${stationName}`
          : `Walk to ${stationName}`;
    const homeWalk = this.walkItem(homeAccessLabel, walkMins);
    const officeWalk = this.walkItem(
      homebound
        ? `Walk to ${resolvedOfficeStationName}`
        : `Walk to ${pin.label}`,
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

      const dur = document.createElement("span");
      dur.className = "leg-item__mins";
      dur.textContent = `${leg.durationMins} min`;
      head.append(left, dur);

      const stops = document.createElement("div");
      stops.className = "leg-item__stops";
      stops.textContent = `${leg.fromStop} \u2192 ${leg.toStop}`;

      const metrics = document.createElement("div");
      metrics.className = "leg-item__metrics";
      metrics.title =
        "Whole-line single-trip delay profile; journey P90 can be lower when backup lines or routes exist";
      metrics.textContent = `Line profile: ${leg.cancelRatePct.toFixed(1)}% cancel \u00b7 +${Number(leg.p90DelayMins.toFixed(1))}m line P90`;

      item.append(head, stops);
      if (leg.mode) item.append(metrics);
      list.appendChild(item);
    }

    if (homebound) {
      list.append(homeWalk);
    } else if (resolvedOfficeWalkMins) {
      list.append(officeWalk);
    }
    return list;
  }

  private formatCushionedDriverNote(
    explanation: HexExplanation,
    mode: ReliabilityMode,
    pinB: ResolvedPin | null,
  ): string | null {
    if (
      mode === "sat_late" ||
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
    return `Overall P90 (+${spread}m) can be lower than one line's P90 when other departures or routes absorb worst-case delays.`;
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

  private renderWalkAlternative(
    pin: ResolvedPin,
    homebound: boolean,
    legs: readonly RouteLeg[],
    directWalkMins: number | undefined,
  ): HTMLParagraphElement | null {
    if (
      legs.length === 0 ||
      directWalkMins === undefined ||
      directWalkMins > DIRECT_WALK_ALTERNATIVE_MINS
    ) {
      return null;
    }
    const note = document.createElement("p");
    note.className = "inspector-disclosure__text walk-alternative";
    note.textContent = `Walk-only alternative: about ${directWalkMins} min directly ${homebound ? "from" : "to"} ${pin.label} (no rail delay risk).`;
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

  private isMobileSheetActive(): boolean {
    const handle = this.root.querySelector<HTMLElement>(
      ".inspector-card__handle",
    );
    return (
      handle !== null && window.getComputedStyle(handle).display !== "none"
    );
  }

  private getBodyScrollTop(): number {
    const body = this.root.querySelector<HTMLElement>(".inspector-card__body");
    return body ? body.scrollTop : 0;
  }

  private resolveDragSource(
    target: EventTarget | null,
  ): "header" | "body" | null {
    const el =
      target instanceof Element
        ? target
        : target instanceof Node
          ? target.parentElement
          : null;
    if (!el || el.closest(INSPECTOR_NON_DRAG_SELECTOR) !== null) {
      return null;
    }
    if (
      el.closest(".inspector-card__handle") !== null ||
      el.closest(".inspector-card__header") !== null
    ) {
      return "header";
    }
    if (el.closest(".inspector-card__body") !== null) {
      return this.getBodyScrollTop() <= 0 ? "body" : null;
    }
    return null;
  }

  private readonly handleRootPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    this.startDrag(event.target, event.pointerId, event.clientX, event.clientY);
  };

  private readonly handleRootTouchStart = (event: TouchEvent): void => {
    if (event.touches.length !== 1) {
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) {
      return;
    }
    this.startDrag(event.target, touch.identifier, touch.clientX, touch.clientY);
  };

  private startDrag(
    target: EventTarget | null,
    pointerId: number,
    clientX: number,
    clientY: number,
  ): void {
    if (this.root.hidden || !this.isMobileSheetActive() || this.activeDrag !== null) {
      return;
    }
    const source = this.resolveDragSource(target);
    if (!source) {
      return;
    }
    this.activeDrag = {
      source,
      pointerId,
      startX: clientX,
      startY: clientY,
      startTime: performance.now(),
      lockedVertical: false,
      horizontalAborted: false,
    };
    if (this.usePointerEvents) {
      window.addEventListener("pointermove", this.handleWindowPointerMove);
      window.addEventListener("pointerup", this.handleWindowPointerUp);
      window.addEventListener("pointercancel", this.handleWindowPointerCancel);
    } else {
      window.addEventListener("touchmove", this.handleWindowTouchMove, {
        passive: false,
      });
      window.addEventListener("touchend", this.handleWindowTouchEnd);
      window.addEventListener("touchcancel", this.handleWindowTouchCancel);
    }
  }

  private detachDragListeners(): void {
    window.removeEventListener("pointermove", this.handleWindowPointerMove);
    window.removeEventListener("pointerup", this.handleWindowPointerUp);
    window.removeEventListener("pointercancel", this.handleWindowPointerCancel);
    window.removeEventListener("touchmove", this.handleWindowTouchMove);
    window.removeEventListener("touchend", this.handleWindowTouchEnd);
    window.removeEventListener("touchcancel", this.handleWindowTouchCancel);
  }

  private clearDragState(): void {
    this.activeDrag = null;
    this.detachDragListeners();
    this.root.classList.remove("is-dragging");
    this.root.style.transform = "";
  }

  private readonly handleRootTouchMoveGuard = (event: TouchEvent): void => {
    const drag = this.activeDrag;
    if (!drag || drag.horizontalAborted || !event.cancelable || event.touches.length !== 1) {
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) {
      return;
    }
    const dx = touch.clientX - drag.startX;
    const dy = touch.clientY - drag.startY;
    if (
      dy > 0 &&
      Math.abs(dy) >= Math.abs(dx) &&
      (drag.source === "header" || this.getBodyScrollTop() <= 0)
    ) {
      event.preventDefault();
    }
  };

  private readonly handleWindowPointerMove = (event: PointerEvent): void => {
    this.updateDrag(event.pointerId, event.clientX, event.clientY);
  };

  private readonly handleWindowPointerUp = (event: PointerEvent): void => {
    this.finishDrag(event.pointerId, event.clientY, false);
  };

  private readonly handleWindowPointerCancel = (event: PointerEvent): void => {
    this.finishDrag(event.pointerId, event.clientY, true);
  };

  private readonly handleWindowTouchMove = (event: TouchEvent): void => {
    const drag = this.activeDrag;
    if (!drag) {
      return;
    }
    const touch = findInspectorTouch(event.touches, drag.pointerId);
    if (!touch) {
      return;
    }
    const locked = this.updateDrag(touch.identifier, touch.clientX, touch.clientY);
    if (locked && event.cancelable) {
      event.preventDefault();
    }
  };

  private readonly handleWindowTouchEnd = (event: TouchEvent): void => {
    const drag = this.activeDrag;
    if (!drag) {
      return;
    }
    const touch = findInspectorTouch(event.changedTouches, drag.pointerId);
    if (!touch) {
      return;
    }
    this.finishDrag(touch.identifier, touch.clientY, false);
  };

  private readonly handleWindowTouchCancel = (event: TouchEvent): void => {
    const drag = this.activeDrag;
    if (!drag) {
      return;
    }
    const touch = findInspectorTouch(event.changedTouches, drag.pointerId);
    if (!touch) {
      return;
    }
    this.finishDrag(touch.identifier, touch.clientY, true);
  };

  private updateDrag(
    pointerId: number,
    clientX: number,
    clientY: number,
  ): boolean {
    const drag = this.activeDrag;
    if (!drag || drag.pointerId !== pointerId || drag.horizontalAborted) {
      return false;
    }
    const dx = clientX - drag.startX;
    const dy = clientY - drag.startY;

    if (!drag.lockedVertical) {
      if (Math.abs(dx) >= INSPECTOR_DRAG_ABORT_X_PX && Math.abs(dx) > Math.abs(dy)) {
        drag.horizontalAborted = true;
        this.root.classList.remove("is-dragging");
        this.root.style.transform = "";
        return false;
      }
      if (drag.source === "body" && (dy < 0 || this.getBodyScrollTop() > 0)) {
        this.clearDragState();
        return false;
      }
      if (dy >= INSPECTOR_DRAG_LOCK_PX) {
        drag.lockedVertical = true;
        this.root.classList.add("is-dragging");
      }
    }

    if (!drag.lockedVertical) {
      return false;
    }

    if (dy <= 0 || (drag.source === "body" && this.getBodyScrollTop() > 0)) {
      this.clearDragState();
      return false;
    }

    const offsetY = Math.min(INSPECTOR_DRAG_MAX_Y, dy);
    this.root.style.transform = `translateY(${offsetY}px)`;
    return true;
  }

  private finishDrag(
    pointerId: number,
    clientY: number,
    cancelled: boolean,
  ): void {
    const drag = this.activeDrag;
    if (!drag || drag.pointerId !== pointerId) {
      return;
    }
    const dy = clientY - drag.startY;
    const elapsedMs = performance.now() - drag.startTime;
    const velocity = elapsedMs > 0 ? dy / elapsedMs : 0;
    const shouldDismiss =
      !cancelled &&
      !drag.horizontalAborted &&
      (dy >= INSPECTOR_DRAG_DISMISS_PX ||
        (dy >= INSPECTOR_DRAG_FLICK_MIN_PX &&
          velocity >= INSPECTOR_DRAG_FLICK_VELOCITY));

    this.clearDragState();
    if (shouldDismiss) {
      this.onClose();
    }
  }
}
