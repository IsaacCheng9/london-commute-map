import { explain, hints, notes } from "./figureInfo";
import { buildFold } from "./fold";
import {
  AREA_LIMIT_KEYS,
  NO_TOTALS_TITLE,
  findLimitColumn,
  lacksTotals,
  type AreaLimits,
} from "../map/areaLimits";
import {
  COMMUTE_LEGEND_STOPS,
  CRIME_LEGEND_STOPS,
  FRAGILITY_LEGEND_STOPS,
  MAX_RENT_UNCAPPED_GBP,
  NO_CRIME_FILL,
  NO_FRAGILITY_FILL,
  NO_RENT_FILL,
  NO_TOTAL_FILL,
  RENT_EXCLUDED_FILL,
  RENT_LEGEND_STOPS,
  TOTAL_LEGEND_STOPS,
  UNREACHABLE_FILL,
  type HexFillStyle,
  type MapOverlayMode,
  type ReachabilitySummary,
} from "../map/hexLayer";
import type { MapInteractionMode } from "../map/mapController";
import { AreaLimitsSection } from "./areaLimitsSection";
import { createInitialAppState, type AppState } from "../state/appState";
import { MAX_CUTOFF_MINS } from "../state/urlState";
import {
  MAX_SAVED_SEARCHES,
  MAX_SAVED_SEARCH_NAME_LENGTH,
  formatDefaultSavedSearchName,
  type SavedSearch,
} from "./savedSearches";
import type { CurrentHome } from "../state/currentHome";
import { buildOfficeWalkRow } from "./officeWalk";
import { CurrentHomeSection } from "./currentHomeSection";
import { FlatsSection, type FlatsSectionHandlers } from "./flatsSection";
import { DEFAULT_PARKING_GBP } from "./monthlyCost";
import { buildParkingRow } from "./parkingRow";
import { QuickTripsSection } from "./quickTripsSection";
import { isDefaultShortlistWeights } from "./shortlistPanel";
import { buildWalkSpeedRow } from "./walkSpeedRow";
import {
  ACCESS_MODES,
  DEFAULT_COMMUTE_TIMES,
  EVENING_DEPART_OPTIONS,
  MAX_CHANGES_OPTIONS,
  MIN_ACCESS_MINS,
  MORNING_ARRIVE_OPTIONS,
  OFFICE_HUBS,
  RELIABILITY_MODES,
  RENT_BEDROOM_BANDS,
  formatClockMins,
  formatReliabilityLabel,
  formatRentBedroomMetricLabel,
  formatRentBedroomShortLabel,
  defaultMaxAccessMinsFor,
  maxAccessMinsFor,
  type AccessMode,
  type MaxChanges,
  type OfficeHub,
  type PinInput,
  type ReliabilityMode,
  type RentBedroomBand,
  type ResolvedPin,
  type WalkSpeed,
  type WeekdayTrip,
} from "../worker/types";

const DEFAULT_APP_STATE = createInitialAppState();

const DRAG_LOCK_PX = 6;
const DRAG_TAP_MAX_PX = 10;
const DRAG_COMMIT_PX = 36;
const DRAG_FLICK_MIN_PX = 18;
const DRAG_FLICK_VELOCITY_PX_PER_MS = 0.35;
const COLLAPSED_DRAG_MIN_Y = -56;
const COLLAPSED_DRAG_MAX_Y = 24;
const EXPANDED_DRAG_MAX_Y = 96;
const SUPPRESS_CLICK_TIMEOUT_MS = 400;
const NON_DRAG_HEADER_SELECTOR =
  "button, a, input, select, textarea, .saved-searches-popover";
const NON_DRAG_BODY_SELECTOR =
  "input, select, textarea, button, a, label, [contenteditable='true']";

interface SheetDragState {
  readonly source: "toggle" | "header" | "body";
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startTime: number;
  readonly expandedAtStart: boolean;
  maxMove: number;
  lockedVertical: boolean;
  horizontalAborted: boolean;
}

/** Each way to a station: its button, the name of its limit, and a hint. */
const ACCESS_TEXT: Record<AccessMode, readonly [string, string, string]> = {
  walk: ["Walk", "Max Walk", ""],
  cycle: ["Cycle", "Max Cycle", ""],
  both: ["Both", "Max Access", "Walk or cycle to station"],
  drive: ["Drive", "Max Drive and Parking", "Drive or walk to station"],
};

const TRIP_OPTIONS: readonly (readonly [WeekdayTrip, string])[] = [
  ["morning", "To work (arrive)"],
  ["evening", "Home (leave)"],
];

/** Return the workplace, which shortens first on phones, and the settings. */
function formatMobileSummary(state: AppState): [string, string] {
  // End with the dot, so that it goes too when there is no room for the name.
  const workplace = `${
    state.coupleMode ? "2 workplaces" : state.pinA.label.trim() || "Workplace"
  } \u00b7`;
  const horizon = formatReliabilityLabel(state.mode);
  // Keep this short and first, so that phones never cut it off.
  const changes = { 0: "Direct", 1: "\u22641 change", 2: "\u22642 changes" };
  const limit =
    state.maxChanges === null ? "" : `${changes[state.maxChanges]} \u00b7 `;
  const base = ` ${limit}${horizon} \u00b7 ${state.maxCutoffMins}m`;
  const accessChanged = state.accessMode !== DEFAULT_APP_STATE.accessMode;
  const maxAccessChanged =
    state.maxAccessMins !== defaultMaxAccessMinsFor(state.accessMode);
  if (!accessChanged && !maxAccessChanged) {
    return [workplace, base];
  }
  if (maxAccessChanged) {
    const unit = state.accessMode === "both" ? "walk/cycle" : state.accessMode;
    return [workplace, `${base} \u00b7 \u2264${state.maxAccessMins}m ${unit}`];
  }
  const modeLabel =
    state.accessMode === "both"
      ? "Walk/Cycle"
      : ACCESS_TEXT[state.accessMode][0];
  return [workplace, `${base} \u00b7 ${modeLabel}`];
}

function findTouchById(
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

function isSamePinInput(a: PinInput, b: PinInput): boolean {
  return (
    a.hubId !== undefined &&
    a.hubId === b.hubId &&
    a.officeWalkMins === b.officeWalkMins
  );
}

/** Count the settings under More options that differ from their defaults. */
function countMoreOptions(state: AppState): number {
  const changed = [
    // Omit pinB: it is only active when coupleMode is enabled (default false).
    state.coupleMode !== DEFAULT_APP_STATE.coupleMode,
    state.quickTripPlaces.length > 0,
    state.accessMode !== DEFAULT_APP_STATE.accessMode,
    state.maxAccessMins !== defaultMaxAccessMinsFor(state.accessMode),
    state.accessMode === "drive" &&
      state.parkingGbp !== DEFAULT_APP_STATE.parkingGbp,
    state.walkSpeed !== DEFAULT_APP_STATE.walkSpeed,
    state.maxChanges !== DEFAULT_APP_STATE.maxChanges,
    state.hasBuses && state.includeBuses !== DEFAULT_APP_STATE.includeBuses,
    state.hasHighSpeed &&
      state.includeHighSpeed !== DEFAULT_APP_STATE.includeHighSpeed,
    state.showTransitLines !== DEFAULT_APP_STATE.showTransitLines,
    state.overlayMode !== DEFAULT_APP_STATE.overlayMode,
  ].filter(Boolean);
  return changed.length + Object.keys(state.areaLimits).length;
}

/**
 * Return true when any filter, horizon, overlay, or workplace setting differs
 * from initial defaults (excluding hex selection and comparison pins).
 */
export function hasNonDefaultFilters(state: AppState): boolean {
  return (
    countMoreOptions(state) > 0 ||
    state.mode !== DEFAULT_APP_STATE.mode ||
    state.trip !== DEFAULT_APP_STATE.trip ||
    state.morningArriveMins !== DEFAULT_APP_STATE.morningArriveMins ||
    state.eveningDepartMins !== DEFAULT_APP_STATE.eveningDepartMins ||
    state.maxCutoffMins !== DEFAULT_APP_STATE.maxCutoffMins ||
    state.maxRentGbp !== DEFAULT_APP_STATE.maxRentGbp ||
    state.rentBedrooms !== DEFAULT_APP_STATE.rentBedrooms ||
    (state.hasCrime &&
      state.maxCrimePer1k !== DEFAULT_APP_STATE.maxCrimePer1k) ||
    !isSamePinInput(state.pinA, DEFAULT_APP_STATE.pinA)
  );
}

/** Return true when any URL-synced setting differs from initial defaults. */
export function hasNonDefaultState(state: AppState): boolean {
  return (
    hasNonDefaultFilters(state) ||
    state.schoolKey !== DEFAULT_APP_STATE.schoolKey ||
    state.officeDays !== DEFAULT_APP_STATE.officeDays ||
    state.railcard !== DEFAULT_APP_STATE.railcard ||
    state.shortlistSort !== DEFAULT_APP_STATE.shortlistSort ||
    !isDefaultShortlistWeights(state.shortlistWeights) ||
    state.selectedHexId !== DEFAULT_APP_STATE.selectedHexId ||
    state.comparedHexIds.length > 0
  );
}

function formatWorkplaceCaption(
  pin: PinInput,
  resolved: ResolvedPin | null,
  prefix: string | null,
): string {
  const head = prefix ? `${prefix}: ` : "";
  if (!resolved) {
    return `${head}${pin.label}`;
  }
  // The menu beside a preset already shows a walk added to it.
  const walkMins = pin.officeWalkMins ? 0 : resolved.snapWalkMins;
  const walk = walkMins > 0 ? `, ${walkMins} min walk` : "";
  return `${head}${resolved.label} (via ${resolved.snappedStationName}${walk})`;
}

export interface ControlPanelHandlers {
  readonly onModeChange: (mode: ReliabilityMode) => void;
  readonly onTripChange: (trip: WeekdayTrip) => void;
  readonly onMorningArriveChange: (mins: number) => void;
  readonly onEveningDepartChange: (mins: number) => void;
  readonly onCutoffChange: (mins: number) => void;
  readonly onAccessModeChange: (mode: AccessMode) => void;
  readonly onParkingChange?: (gbpPerDay: number) => void;
  readonly onMaxAccessMinsChange: (mins: number) => void;
  readonly onWalkSpeedChange?: (walkSpeed: WalkSpeed) => void;
  readonly onMaxChangesChange?: (maxChanges: MaxChanges) => void;
  readonly onToggleIncludeBuses: (enabled: boolean) => void;
  readonly onToggleIncludeHighSpeed?: (enabled: boolean) => void;
  readonly onToggleTransitLines: (enabled: boolean) => void;
  readonly onMaxRentChange: (rentGbp: number) => void;
  readonly onRentBedroomsChange: (band: RentBedroomBand) => void;
  readonly onOverlayModeChange: (overlay: MapOverlayMode) => void;
  readonly onSelectHubA: (hub: OfficeHub) => void;
  readonly onSelectHubB: (hub: OfficeHub) => void;
  readonly onOfficeWalkChange?: (pin: "pinA" | "pinB", mins: string) => void;
  readonly onToggleCoupleMode: (enabled: boolean) => void;
  readonly onToggleDropPin: (mode: MapInteractionMode) => void;
  readonly onToggleMobileSheet: () => void;
  readonly onShareLink: () => Promise<boolean> | boolean;
  readonly onReset: () => void;
  readonly onSaveSearch?: (name: string) => boolean | void;
  readonly onApplySavedSearch?: (search: SavedSearch) => void;
  readonly onDeleteSavedSearch?: (id: string) => boolean | void;
  readonly onSavedPopoverOpenChange?: (open: boolean) => void;
  readonly onStartAddPlace?: () => void;
  readonly onStartSetHome?: () => void;
  readonly onHomeChange?: (home: CurrentHome | null) => void;
  readonly flats?: FlatsSectionHandlers;
  readonly onAreaLimitsChange?: (limits: AreaLimits) => void;
  readonly onQuickTripsChange?: (places: readonly PinInput[]) => void;
}

/**
 * Editorial floating control panel on desktop and collapsible bottom sheet on mobile.
 */
export class ControlPanel {
  private readonly root: HTMLElement;
  private readonly handlers: ControlPanelHandlers;

  public readonly searchContainer: HTMLDivElement;
  /** Controls that the opening screen borrows, in the order it needs them. */
  public readonly essentials: readonly HTMLElement[];
  public readonly quickTrips: QuickTripsSection;
  public readonly currentHome: CurrentHomeSection;
  public readonly flats?: FlatsSection;

  private readonly sheetToggleBtn: HTMLButtonElement;
  private readonly headerEl: HTMLElement;
  private readonly toggleLabelEl: HTMLSpanElement;
  private readonly mobileCountEl: HTMLSpanElement;
  private readonly mobileSummaryEl: HTMLSpanElement;
  private readonly limitsMarkerEl: HTMLSpanElement;
  private readonly homeSummaryEl: HTMLSpanElement;
  private readonly mobileCloseBtn: HTMLButtonElement;
  private readonly sheetBody: HTMLDivElement;
  private readonly usePointerEvents: boolean;
  private mobileSheetExpanded = false;
  private activeDrag: SheetDragState | null = null;
  private suppressNextToggleClick = false;
  private suppressClickTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly subtitle: HTMLElement;
  private readonly statusRow: HTMLDivElement;
  private readonly demoBadge: HTMLSpanElement;
  private readonly statusBadge: HTMLSpanElement;
  private readonly savedBtn: HTMLButtonElement;
  private readonly savedPopoverEl: HTMLDivElement;
  private readonly savedCountEl: HTMLSpanElement;
  private readonly savedFormEl: HTMLFormElement;
  private readonly savedInputEl: HTMLInputElement;
  private readonly savedSubmitBtn: HTMLButtonElement;
  private readonly savedListEl: HTMLUListElement;
  private readonly savedEmptyEl: HTMLParagraphElement;
  private readonly savedNoteEl: HTMLParagraphElement;
  private savedPopoverOpen = false;
  private savedSearches: readonly SavedSearch[] = [];
  private defaultSavedSearchName = formatDefaultSavedSearchName(
    DEFAULT_APP_STATE,
  );
  private readonly shareBtn: HTMLButtonElement;
  private readonly resetBtn: HTMLButtonElement;
  private readonly shareStatusEl: HTMLSpanElement;
  private shareFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  private shareFeedbackSeq = 0;

  private readonly modeButtons = new Map<ReliabilityMode, HTMLButtonElement>();
  private readonly tripSelectEl: HTMLSelectElement;
  private readonly timeSelectEl: HTMLSelectElement;
  private activeTimeWindow: WeekdayTrip | null = null;
  private readonly tripNoteEl: HTMLElement;
  private readonly reachableCountEl: HTMLElement;
  private readonly reachableAreaEl: HTMLElement;
  private readonly reachInfo: HTMLButtonElement;
  private readonly deltaBadgeEl: HTMLElement;

  private readonly hubsHeading: HTMLHeadingElement;
  private readonly hubAButtons = new Map<string, HTMLButtonElement>();
  private readonly dropPinABtn: HTMLButtonElement;
  private readonly pinASnapEl: HTMLElement;
  private readonly officeWalkA = buildOfficeWalkRow((mins) =>
    this.handlers.onOfficeWalkChange?.("pinA", mins),
  );

  private readonly coupleToggle: HTMLInputElement;
  private readonly pinBSection: HTMLDivElement;
  private readonly hubBButtons = new Map<string, HTMLButtonElement>();
  private readonly dropPinBBtn: HTMLButtonElement;
  private readonly pinBSnapEl: HTMLElement;
  private readonly officeWalkB = buildOfficeWalkRow((mins) =>
    this.handlers.onOfficeWalkChange?.("pinB", mins),
  );

  private readonly cutoffSlider: HTMLInputElement;
  private readonly cutoffValueEl: HTMLElement;

  private readonly walkSpeedRow = buildWalkSpeedRow((walkSpeed) =>
    this.handlers.onWalkSpeedChange?.(walkSpeed),
  );
  private readonly maxChangesSelect: HTMLSelectElement;
  private readonly accessModeButtons = new Map<AccessMode, HTMLButtonElement>();
  private readonly driveNote = document.createElement("p");
  private readonly parkingRow = buildParkingRow((gbp) =>
    this.handlers.onParkingChange?.(gbp),
  );
  private readonly maxAccessLabelEl: HTMLLabelElement;
  private readonly maxAccessSlider: HTMLInputElement;
  private readonly maxAccessValueEl: HTMLElement;
  private readonly busToggleRow: HTMLLabelElement;
  private readonly highSpeedToggleRow: HTMLLabelElement;
  private readonly highSpeedToggle: HTMLInputElement;
  private readonly busToggle: HTMLInputElement;
  private readonly busToggleHintEl: HTMLSpanElement;
  private readonly transitLinesToggleRow: HTMLLabelElement;
  private readonly transitLinesToggle: HTMLInputElement;
  private readonly moreOptions: HTMLDetailsElement;

  private readonly rentBedroomsButtons = new Map<
    RentBedroomBand,
    HTMLButtonElement
  >();
  private readonly rentLabelEl: HTMLLabelElement;
  private readonly rentSlider: HTMLInputElement;
  private readonly rentValueEl: HTMLElement;

  private readonly areaLimits: AreaLimitsSection;
  private readonly overlayCommuteBtn: HTMLButtonElement;
  private readonly overlayRentBtn: HTMLButtonElement;
  private readonly overlayTotalBtn: HTMLButtonElement;
  private readonly overlayCrimeBtn: HTMLButtonElement;
  private readonly overlayFragilityBtn: HTMLButtonElement;
  private readonly legendTitleEl: HTMLElement;
  private readonly legendBarEl: HTMLDivElement;
  private readonly legendLabelsEl: HTMLDivElement;
  private readonly legendKeysEl: HTMLDivElement;
  private readonly errorEl: HTMLElement;
  private readonly noticeEl: HTMLElement;

  constructor(container: HTMLElement, handlers: ControlPanelHandlers) {
    this.root = container;
    this.handlers = handlers;

    this.root.className = "control-panel";

    this.usePointerEvents = "PointerEvent" in window;

    // Mobile handle and summary bar.
    this.sheetToggleBtn = document.createElement("button");
    this.sheetToggleBtn.type = "button";
    this.sheetToggleBtn.className = "control-panel__mobile-toggle";
    this.sheetToggleBtn.setAttribute("aria-expanded", "false");

    const mobileHandle = document.createElement("span");
    mobileHandle.className = "mobile-handle";
    mobileHandle.setAttribute("aria-hidden", "true");

    const mobileToggleRow = document.createElement("span");
    mobileToggleRow.className = "mobile-toggle-row";

    const mobileToggleCopy = document.createElement("span");
    mobileToggleCopy.className = "mobile-toggle-copy";

    const mobileToggleLabel = document.createElement("span");
    mobileToggleLabel.className = "mobile-toggle-label";
    mobileToggleLabel.textContent = "Filters";
    this.toggleLabelEl = mobileToggleLabel;

    const mobileSummaryLine = document.createElement("span");
    mobileSummaryLine.className = "mobile-toggle-line";

    this.mobileCountEl = document.createElement("span");
    this.mobileCountEl.className = "mobile-toggle-count";
    this.mobileCountEl.hidden = true;

    this.mobileSummaryEl = document.createElement("span");
    this.mobileSummaryEl.className = "mobile-toggle-summary";
    this.mobileSummaryEl.innerHTML = "<span></span><span></span>";

    // Show the home settings too where the folded bar has room for them.
    this.homeSummaryEl = document.createElement("span");
    this.homeSummaryEl.className = "mobile-toggle-home";

    mobileSummaryLine.append(
      this.mobileCountEl,
      this.mobileSummaryEl,
      this.homeSummaryEl,
    );
    mobileToggleCopy.append(mobileToggleLabel, mobileSummaryLine);

    const mobileChevron = document.createElement("span");
    mobileChevron.className = "mobile-toggle-chevron";
    mobileChevron.setAttribute("aria-hidden", "true");
    mobileChevron.innerHTML =
      '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 10L8 5.5L12.5 10"/></svg>';

    this.limitsMarkerEl = document.createElement("span");
    this.limitsMarkerEl.className = "pill mobile-toggle-limits";
    mobileToggleCopy.append(this.limitsMarkerEl);

    mobileToggleRow.append(mobileToggleCopy, mobileChevron);
    this.sheetToggleBtn.append(mobileHandle, mobileToggleRow);
    this.sheetToggleBtn.addEventListener("click", this.handleToggleClick);

    this.headerEl = document.createElement("header");
    this.headerEl.className = "control-panel__header";
    const header = this.headerEl;

    const titleRow = document.createElement("div");
    titleRow.className = "header-title-row";
    const title = document.createElement("h1");
    title.className = "control-panel__title";
    title.textContent = "London Commute Map";

    const mobileSheetTitle = document.createElement("h2");
    mobileSheetTitle.className = "control-panel__mobile-title";
    mobileSheetTitle.textContent = "Filters";

    const actionsRow = document.createElement("div");
    actionsRow.className = "header-actions";

    this.savedBtn = document.createElement("button");
    this.savedBtn.type = "button";
    this.savedBtn.className = "header-action-btn header-action-btn--saved";
    this.savedBtn.textContent = "Saved";
    this.savedBtn.title = "Saved searches";
    this.savedBtn.setAttribute("aria-expanded", "false");
    this.savedBtn.setAttribute("aria-controls", "saved-searches-popover");
    this.savedBtn.addEventListener("click", () => {
      if (this.savedPopoverOpen) {
        this.closeSavedPopover(false);
      } else {
        this.openSavedPopover();
      }
    });

    this.shareBtn = document.createElement("button");
    this.shareBtn.type = "button";
    this.shareBtn.className = "header-action-btn header-action-btn--share";
    this.shareBtn.textContent = "Share link";
    this.shareBtn.title = "Copy link to current view";
    this.shareBtn.addEventListener("click", () => {
      void this.handleShareClick();
    });

    this.resetBtn = document.createElement("button");
    this.resetBtn.type = "button";
    this.resetBtn.className = "header-action-btn header-action-btn--reset";
    this.resetBtn.textContent = "Reset";
    this.resetBtn.disabled = true;
    this.resetBtn.title = "All filters are at defaults";
    this.resetBtn.addEventListener("click", () => {
      this.handlers.onReset();
    });

    this.mobileCloseBtn = document.createElement("button");
    this.mobileCloseBtn.type = "button";
    this.mobileCloseBtn.className =
      "header-action-btn header-action-btn--close";
    this.mobileCloseBtn.setAttribute("aria-label", "Close filters");
    this.mobileCloseBtn.textContent = "\u00d7";
    this.mobileCloseBtn.addEventListener("click", () => {
      if (this.mobileSheetExpanded) {
        this.handlers.onToggleMobileSheet();
      }
    });

    this.shareStatusEl = document.createElement("span");
    this.shareStatusEl.className = "sr-only";
    this.shareStatusEl.setAttribute("role", "status");
    this.shareStatusEl.setAttribute("aria-live", "polite");

    actionsRow.append(
      this.savedBtn,
      this.shareBtn,
      this.resetBtn,
      this.mobileCloseBtn,
      this.shareStatusEl,
    );
    titleRow.append(title, mobileSheetTitle, actionsRow);

    this.savedPopoverEl = document.createElement("div");
    this.savedPopoverEl.id = "saved-searches-popover";
    this.savedPopoverEl.className = "saved-searches-popover";
    this.savedPopoverEl.setAttribute("role", "region");
    this.savedPopoverEl.setAttribute("aria-label", "Saved searches");
    this.savedPopoverEl.hidden = true;

    const savedHeader = document.createElement("div");
    savedHeader.className = "saved-searches-popover__header";
    const savedTitle = document.createElement("span");
    savedTitle.className = "saved-searches-popover__title";
    savedTitle.textContent = "Saved searches";
    this.savedCountEl = document.createElement("span");
    this.savedCountEl.className = "saved-searches-popover__count";
    this.savedCountEl.textContent = `0/${MAX_SAVED_SEARCHES}`;
    savedHeader.append(savedTitle, this.savedCountEl);

    this.savedFormEl = document.createElement("form");
    this.savedFormEl.className = "saved-searches-form";
    this.savedInputEl = document.createElement("input");
    this.savedInputEl.type = "text";
    this.savedInputEl.className = "saved-searches-form__input";
    this.savedInputEl.maxLength = MAX_SAVED_SEARCH_NAME_LENGTH;
    this.savedInputEl.setAttribute("aria-label", "Saved search name");
    this.savedInputEl.placeholder = this.defaultSavedSearchName;

    this.savedSubmitBtn = document.createElement("button");
    this.savedSubmitBtn.type = "submit";
    this.savedSubmitBtn.className = "saved-searches-form__submit";
    this.savedSubmitBtn.textContent = "Save current";

    this.savedFormEl.append(this.savedInputEl, this.savedSubmitBtn);
    this.savedFormEl.addEventListener("submit", (event) => {
      event.preventDefault();
      const rawName = this.savedInputEl.value;
      const result = this.handlers.onSaveSearch?.(rawName);
      this.savedInputEl.value = "";
      this.savedNoteEl.hidden = result !== false;
    });

    this.savedListEl = document.createElement("ul");
    this.savedListEl.className = "saved-searches-list";
    this.savedListEl.hidden = true;

    this.savedEmptyEl = document.createElement("p");
    this.savedEmptyEl.className = "saved-searches-empty";
    this.savedEmptyEl.textContent =
      "Save your current filters and workplace to jump back anytime.";

    this.savedNoteEl = document.createElement("p");
    this.savedNoteEl.className = "saved-searches-note";
    this.savedNoteEl.textContent =
      "Browser storage is unavailable, so changes only last for this session.";
    this.savedNoteEl.hidden = true;

    this.savedPopoverEl.append(
      savedHeader,
      this.savedFormEl,
      this.savedNoteEl,
      this.savedListEl,
      this.savedEmptyEl,
    );

    const metaRow = document.createElement("div");
    metaRow.className = "header-meta-row";

    this.subtitle = document.createElement("p");
    this.subtitle.className = "control-panel__subtitle";

    this.statusRow = document.createElement("div");
    this.statusRow.className = "status-pills";
    this.statusRow.hidden = true;
    this.demoBadge = document.createElement("span");
    this.demoBadge.className = "pill pill--demo";
    this.demoBadge.hidden = true;
    this.statusBadge = document.createElement("span");
    this.statusBadge.className = "pill pill--status";
    this.statusBadge.hidden = true;
    this.statusRow.append(this.demoBadge, this.statusBadge);

    metaRow.append(this.subtitle, this.statusRow);

    this.errorEl = document.createElement("div");
    this.errorEl.setAttribute("role", "alert");
    this.errorEl.className = "routing-error";
    header.append(titleRow, metaRow, this.errorEl, this.savedPopoverEl);

    document.addEventListener("click", this.handleSavedOutsideClick);
    window.addEventListener("keydown", this.handleSavedKeyDown);

    this.searchContainer = document.createElement("div");
    this.searchContainer.className = "control-panel__search";

    this.sheetBody = document.createElement("div");
    this.sheetBody.className = "control-panel__body";

    // Section 1: Reliability Horizon
    const reliabilitySection = document.createElement("section");
    reliabilitySection.className = "panel-section";
    const relHeading = document.createElement("h2");
    relHeading.className = "panel-section__title";
    relHeading.textContent = "Time and Reliability";

    explain(relHeading, notes.times);
    const modePills = document.createElement("div");
    modePills.className = "horizon-pills";
    for (const mode of RELIABILITY_MODES) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "horizon-pill";
      btn.textContent = formatReliabilityLabel(mode);
      btn.dataset.hint = hints[mode];
      btn.addEventListener("click", () => this.handlers.onModeChange(mode));
      this.modeButtons.set(mode, btn);
      modePills.appendChild(btn);
    }

    const timeRow = document.createElement("div");
    timeRow.className = "time-row";
    this.tripSelectEl = document.createElement("select");
    this.tripSelectEl.id = "trip-select";
    this.tripSelectEl.className = "time-row__select time-row__trip-select";
    this.tripSelectEl.setAttribute("aria-label", "Trip");
    this.tripSelectEl.append(
      ...TRIP_OPTIONS.map(([trip, label]) => new Option(label, trip)),
    );
    this.tripSelectEl.addEventListener("change", () => {
      const next = this.tripSelectEl.value;
      if (next === "morning" || next === "evening") {
        this.handlers.onTripChange(next);
      }
    });

    this.timeSelectEl = document.createElement("select");
    this.timeSelectEl.id = "commute-time-select";
    this.timeSelectEl.className = "time-row__select time-row__time-select";
    this.timeSelectEl.setAttribute("aria-label", "Arrive by");
    this.timeSelectEl.addEventListener("change", () => {
      const mins = Number(this.timeSelectEl.value);
      if (!Number.isFinite(mins)) {
        return;
      }
      if (this.activeTimeWindow === "evening") {
        this.handlers.onEveningDepartChange(mins);
      } else {
        this.handlers.onMorningArriveChange(mins);
      }
    });
    timeRow.append(this.tripSelectEl, this.timeSelectEl);

    this.tripNoteEl = document.createElement("p");
    this.tripNoteEl.className = "trip-note";
    this.tripNoteEl.id = "trip-note";
    this.tripSelectEl.setAttribute("aria-describedby", this.tripNoteEl.id);

    const statsStrip = document.createElement("div");
    statsStrip.className = "reach-strip";

    const countStat = document.createElement("div");
    countStat.className = "reach-stat";
    this.reachableCountEl = document.createElement("strong");
    this.reachableCountEl.className = "reach-stat__value";
    const countLabel = document.createElement("span");
    countLabel.className = "reach-stat__label";
    countLabel.textContent = "areas";
    this.reachInfo = explain(countLabel, notes.reach);
    countStat.append(this.reachableCountEl, countLabel);

    const areaStat = document.createElement("div");
    areaStat.className = "reach-stat";
    this.reachableAreaEl = document.createElement("strong");
    this.reachableAreaEl.className = "reach-stat__value";
    areaStat.append(this.reachableAreaEl);

    this.deltaBadgeEl = document.createElement("div");
    this.deltaBadgeEl.className = "reach-delta";

    statsStrip.append(countStat, areaStat, this.deltaBadgeEl);
    reliabilitySection.append(
      relHeading,
      modePills,
      timeRow,
      this.tripNoteEl,
      statsStrip,
    );

    // Section 2: Workplace & Second Workplace
    const hubsSection = document.createElement("section");
    hubsSection.className = "panel-section";

    const hubHeaderRow = document.createElement("div");
    hubHeaderRow.className = "panel-section__row";
    this.hubsHeading = document.createElement("h2");
    this.hubsHeading.className = "panel-section__title";
    this.hubsHeading.textContent = "Workplace";

    this.dropPinABtn = document.createElement("button");
    this.dropPinABtn.type = "button";
    this.dropPinABtn.className = "pin-drop-btn";
    this.dropPinABtn.textContent = "Pick on map";
    this.dropPinABtn.addEventListener("click", () => {
      this.handlers.onToggleDropPin("drop_a");
    });
    hubHeaderRow.append(this.hubsHeading, this.dropPinABtn);

    const hubAGrid = document.createElement("div");
    hubAGrid.className = "hub-grid";
    for (const hub of OFFICE_HUBS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "hub-chip";
      btn.textContent = hub.shortName;
      btn.addEventListener("click", () => this.handlers.onSelectHubA(hub));
      this.hubAButtons.set(hub.id, btn);
      hubAGrid.appendChild(btn);
    }

    this.pinASnapEl = document.createElement("p");
    this.pinASnapEl.className = "snap-caption";

    // Second workplace toggle
    const coupleRow = document.createElement("label");
    coupleRow.className = "couple-toggle";
    coupleRow.title = "Shows the longer commute of the two";
    this.coupleToggle = document.createElement("input");
    this.coupleToggle.type = "checkbox";
    this.coupleToggle.addEventListener("change", () => {
      this.handlers.onToggleCoupleMode(this.coupleToggle.checked);
    });
    const coupleCopy = document.createElement("span");
    coupleCopy.className = "couple-toggle__copy";
    const coupleText = document.createElement("span");
    coupleText.className = "couple-toggle__label";
    coupleText.textContent = "Add a second workplace";
    const coupleHint = document.createElement("span");
    coupleHint.className = "couple-toggle__hint";
    coupleHint.textContent = "\u00b7 longer of two";
    coupleCopy.append(coupleText, coupleHint);
    coupleRow.append(this.coupleToggle, coupleCopy);

    this.pinBSection = document.createElement("div");
    this.pinBSection.className = "pin-b-section";
    this.pinBSection.hidden = true;

    const pinBHeader = document.createElement("div");
    pinBHeader.className = "panel-section__row";
    const pinBTitle = document.createElement("h3");
    pinBTitle.className = "panel-subsection__title";
    pinBTitle.textContent = "Second Workplace";
    this.dropPinBBtn = document.createElement("button");
    this.dropPinBBtn.type = "button";
    this.dropPinBBtn.className = "pin-drop-btn pin-drop-btn--b";
    this.dropPinBBtn.textContent = "Pick on map";
    this.dropPinBBtn.addEventListener("click", () => {
      this.handlers.onToggleDropPin("drop_b");
    });
    pinBHeader.append(pinBTitle, this.dropPinBBtn);

    const hubBGrid = document.createElement("div");
    hubBGrid.className = "hub-grid";
    for (const hub of OFFICE_HUBS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "hub-chip hub-chip--b";
      btn.textContent = hub.shortName;
      btn.addEventListener("click", () => this.handlers.onSelectHubB(hub));
      this.hubBButtons.set(hub.id, btn);
      hubBGrid.appendChild(btn);
    }

    this.pinBSnapEl = document.createElement("p");
    this.pinBSnapEl.className = "snap-caption";
    this.pinBSection.append(pinBHeader, hubBGrid);

    // Name both workplaces here, as the second one is set under More options.
    hubsSection.append(
      hubHeaderRow,
      hubAGrid,
      this.pinASnapEl,
      this.officeWalkA.root,
      this.pinBSnapEl,
      this.officeWalkB.root,
    );

    this.quickTrips = new QuickTripsSection(
      () => this.handlers.onStartAddPlace?.(),
      (places) => this.handlers.onQuickTripsChange?.(places),
    );
    this.currentHome = new CurrentHomeSection(
      () => this.handlers.onStartSetHome?.(),
      (home) => this.handlers.onHomeChange?.(home),
    );
    this.flats = handlers.flats && new FlatsSection(handlers.flats);

    // Section 3: Commute & Rent Filters
    const filterSection = document.createElement("section");
    filterSection.className = "panel-section";
    const filterHeading = document.createElement("h2");
    filterHeading.className = "panel-section__title";
    filterHeading.textContent = "Commute and Rent";

    const cutoffField = document.createElement("div");
    cutoffField.className = "slider-field";
    const cutoffRow = document.createElement("div");
    cutoffRow.className = "slider-row";
    const cutoffLabel = document.createElement("label");
    cutoffLabel.htmlFor = "cutoff-slider";
    cutoffLabel.textContent = "Max Commute";
    cutoffLabel.title = "Max Commute Cutoff";
    this.cutoffValueEl = document.createElement("span");
    this.cutoffValueEl.className = "slider-value";
    cutoffRow.append(cutoffLabel, this.cutoffValueEl);

    this.cutoffSlider = document.createElement("input");
    this.cutoffSlider.id = "cutoff-slider";
    this.cutoffSlider.type = "range";
    this.cutoffSlider.min = "15";
    this.cutoffSlider.max = String(MAX_CUTOFF_MINS);
    this.cutoffSlider.step = "5";
    this.cutoffSlider.className = "range-input";
    this.cutoffSlider.addEventListener("input", () => {
      this.handlers.onCutoffChange(Number(this.cutoffSlider.value));
    });
    cutoffField.append(cutoffRow, this.cutoffSlider);

    const maxAccessField = document.createElement("div");
    maxAccessField.className = "slider-field";
    const maxAccessRow = document.createElement("div");
    maxAccessRow.className = "slider-row";
    this.maxAccessLabelEl = document.createElement("label");
    this.maxAccessLabelEl.htmlFor = "max-access-slider";
    this.maxAccessValueEl = document.createElement("span");
    this.maxAccessValueEl.className = "slider-value";
    maxAccessRow.append(this.maxAccessLabelEl, this.maxAccessValueEl);

    this.maxAccessSlider = document.createElement("input");
    this.maxAccessSlider.id = "max-access-slider";
    this.maxAccessSlider.type = "range";
    this.maxAccessSlider.min = String(MIN_ACCESS_MINS);
    this.maxAccessSlider.step = "5";
    this.maxAccessSlider.className = "range-input";
    this.maxAccessSlider.addEventListener("input", () => {
      this.handlers.onMaxAccessMinsChange(Number(this.maxAccessSlider.value));
    });
    maxAccessField.append(maxAccessRow, this.maxAccessSlider);

    const accessRow = document.createElement("div");
    accessRow.className = "inline-control-row";
    const accessModeLabel = document.createElement("span");
    accessModeLabel.className = "inline-control-row__label";
    accessModeLabel.textContent = "Access";

    const accessModeGroup = document.createElement("div");
    accessModeGroup.className = "segmented-control segmented-control--access";
    accessModeGroup.setAttribute("role", "group");
    accessModeGroup.setAttribute("aria-label", "Station Access");
    for (const mode of ACCESS_MODES) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "segmented-control__btn";
      btn.dataset.accessMode = mode;
      btn.textContent = ACCESS_TEXT[mode][0];
      btn.addEventListener("click", () =>
        this.handlers.onAccessModeChange(mode),
      );
      this.accessModeButtons.set(mode, btn);
      accessModeGroup.appendChild(btn);
    }
    accessRow.append(accessModeLabel, accessModeGroup);
    this.driveNote.className = "snap-caption";
    this.driveNote.setAttribute("role", "status");

    const changesRow = document.createElement("div");
    changesRow.className = "inline-control-row";
    const changesLabel = document.createElement("label");
    changesLabel.className = "inline-control-row__label";
    changesLabel.htmlFor = "max-changes-select";
    changesLabel.textContent = "Changes";
    changesRow.title = "Most changes on each commute";
    this.maxChangesSelect = document.createElement("select");
    this.maxChangesSelect.id = changesLabel.htmlFor;
    this.maxChangesSelect.className = "time-row__select time-row__trip-select";
    this.maxChangesSelect.append(
      new Option("Any", ""),
      ...MAX_CHANGES_OPTIONS.map(
        (n) => new Option(n === 0 ? "Direct only" : `Up to ${n}`, String(n)),
      ),
    );
    this.maxChangesSelect.addEventListener("change", () => {
      const { value } = this.maxChangesSelect;
      this.handlers.onMaxChangesChange?.(
        MAX_CHANGES_OPTIONS.find((n) => String(n) === value) ?? null,
      );
    });
    changesRow.append(changesLabel, this.maxChangesSelect);

    const togglesRow = document.createElement("div");
    togglesRow.className = "panel-toggles-row";

    this.busToggleRow = document.createElement("label");
    this.busToggleRow.className = "bus-toggle";
    this.busToggleRow.hidden = true;
    this.busToggle = document.createElement("input");
    this.busToggle.type = "checkbox";
    this.busToggle.className = "bus-toggle__input";
    this.busToggle.addEventListener("change", () => {
      this.handlers.onToggleIncludeBuses(this.busToggle.checked);
    });
    const busCopy = document.createElement("span");
    busCopy.className = "bus-toggle__copy";
    const busLabel = document.createElement("span");
    busLabel.className = "bus-toggle__label";
    busLabel.textContent = "Include buses";
    this.busToggleHintEl = document.createElement("span");
    this.busToggleHintEl.className = "bus-toggle__hint";
    this.busToggleHintEl.hidden = true;
    busCopy.append(busLabel, this.busToggleHintEl);
    this.busToggleRow.append(this.busToggle, busCopy);

    this.highSpeedToggleRow = document.createElement("label");
    this.highSpeedToggleRow.className = "bus-toggle";
    this.highSpeedToggleRow.hidden = true;
    this.highSpeedToggleRow.title =
      "Include Southeastern's trains to and from St Pancras, which cost more";
    this.highSpeedToggle = document.createElement("input");
    this.highSpeedToggle.type = "checkbox";
    this.highSpeedToggle.className = "bus-toggle__input";
    this.highSpeedToggle.addEventListener("change", () => {
      this.handlers.onToggleIncludeHighSpeed?.(this.highSpeedToggle.checked);
    });
    const highSpeedLabel = document.createElement("span");
    highSpeedLabel.className = "bus-toggle__label";
    highSpeedLabel.textContent = "High-speed trains";
    this.highSpeedToggleRow.append(this.highSpeedToggle, highSpeedLabel);

    this.transitLinesToggleRow = document.createElement("label");
    this.transitLinesToggleRow.className = "transit-lines-toggle";
    this.transitLinesToggleRow.title =
      "Overlay TfL and National Rail lines and stations";
    this.transitLinesToggle = document.createElement("input");
    this.transitLinesToggle.type = "checkbox";
    this.transitLinesToggle.className = "transit-lines-toggle__input";
    this.transitLinesToggle.addEventListener("change", () => {
      this.handlers.onToggleTransitLines(this.transitLinesToggle.checked);
    });
    const transitLinesLabel = document.createElement("span");
    transitLinesLabel.className = "transit-lines-toggle__label";
    transitLinesLabel.textContent = "Transport lines";
    this.transitLinesToggleRow.append(
      this.transitLinesToggle,
      transitLinesLabel,
    );

    togglesRow.append(
      this.busToggleRow,
      this.highSpeedToggleRow,
      this.transitLinesToggleRow,
    );

    const rentBedroomsGroup = document.createElement("div");
    rentBedroomsGroup.className = "segmented-control segmented-control--bedrooms";
    rentBedroomsGroup.setAttribute("role", "group");
    rentBedroomsGroup.setAttribute(
      "aria-label",
      "Property size for monthly rent",
    );
    for (const band of RENT_BEDROOM_BANDS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "segmented-control__btn";
      btn.textContent = formatRentBedroomShortLabel(band);
      btn.addEventListener("click", () =>
        this.handlers.onRentBedroomsChange(band),
      );
      this.rentBedroomsButtons.set(band, btn);
      rentBedroomsGroup.appendChild(btn);
    }

    const rentField = document.createElement("div");
    rentField.className = "slider-field";
    const rentRow = document.createElement("div");
    rentRow.className = "slider-row";
    this.rentLabelEl = document.createElement("label");
    this.rentLabelEl.htmlFor = "rent-slider";
    this.rentLabelEl.textContent = "Max 1-Bed Monthly Rent";
    this.rentValueEl = document.createElement("span");
    this.rentValueEl.className = "slider-value";
    rentRow.append(this.rentLabelEl, this.rentValueEl);

    this.rentSlider = document.createElement("input");
    this.rentSlider.id = "rent-slider";
    this.rentSlider.type = "range";
    this.rentSlider.min = "1000";
    this.rentSlider.max = String(MAX_RENT_UNCAPPED_GBP);
    this.rentSlider.step = "100";
    this.rentSlider.className = "range-input";
    this.rentSlider.addEventListener("input", () => {
      this.handlers.onMaxRentChange(Number(this.rentSlider.value));
    });
    rentField.append(rentRow, this.rentSlider);

    this.areaLimits = new AreaLimitsSection((limits) =>
      this.handlers.onAreaLimitsChange?.(limits),
    );

    const overlayRow = document.createElement("div");
    overlayRow.className = "inline-control-row inline-control-row--overlay";
    const overlayLabel = document.createElement("span");
    overlayLabel.className = "inline-control-row__label";
    overlayLabel.textContent = "Colour by";
    explain(overlayLabel, notes.fragility);

    const overlayToggle = document.createElement("div");
    overlayToggle.className = "segmented-control segmented-control--overlay";
    overlayToggle.setAttribute("role", "group");
    overlayToggle.setAttribute("aria-label", "Colour map by");
    this.overlayCommuteBtn = document.createElement("button");
    this.overlayCommuteBtn.type = "button";
    this.overlayCommuteBtn.className = "segmented-control__btn";
    this.overlayCommuteBtn.dataset.overlayMode = "commute";
    this.overlayCommuteBtn.textContent = "Commute";
    this.overlayCommuteBtn.addEventListener("click", () => {
      this.handlers.onOverlayModeChange("commute");
    });

    this.overlayRentBtn = document.createElement("button");
    this.overlayRentBtn.type = "button";
    this.overlayRentBtn.className = "segmented-control__btn";
    this.overlayRentBtn.dataset.overlayMode = "rent";
    this.overlayRentBtn.textContent = "Rent";
    this.overlayRentBtn.addEventListener("click", () => {
      this.handlers.onOverlayModeChange("rent");
    });

    this.overlayTotalBtn = document.createElement("button");
    this.overlayTotalBtn.type = "button";
    this.overlayTotalBtn.className = "segmented-control__btn";
    this.overlayTotalBtn.dataset.overlayMode = "total";
    this.overlayTotalBtn.textContent = "Total cost";
    this.overlayTotalBtn.addEventListener("click", () => {
      this.handlers.onOverlayModeChange("total");
    });

    this.overlayCrimeBtn = document.createElement("button");
    this.overlayCrimeBtn.type = "button";
    this.overlayCrimeBtn.className = "segmented-control__btn";
    this.overlayCrimeBtn.dataset.overlayMode = "crime";
    this.overlayCrimeBtn.textContent = "Crime";
    this.overlayCrimeBtn.addEventListener("click", () => {
      this.handlers.onOverlayModeChange("crime");
    });

    this.overlayFragilityBtn = document.createElement("button");
    this.overlayFragilityBtn.type = "button";
    this.overlayFragilityBtn.className = "segmented-control__btn";
    this.overlayFragilityBtn.dataset.overlayMode = "fragility";
    this.overlayFragilityBtn.textContent = "Delay risk";
    this.overlayFragilityBtn.addEventListener("click", () => {
      this.handlers.onOverlayModeChange("fragility");
    });

    overlayToggle.append(
      this.overlayCommuteBtn,
      this.overlayRentBtn,
      this.overlayTotalBtn,
      this.overlayCrimeBtn,
      this.overlayFragilityBtn,
    );
    overlayRow.append(overlayLabel, overlayToggle);

    filterSection.append(
      filterHeading,
      cutoffField,
      rentBedroomsGroup,
      rentField,
    );

    this.essentials = [this.pinASnapEl, hubAGrid, cutoffField, rentBedroomsGroup, rentField];
    // Add less common settings here, and count them in countMoreOptions.
    this.moreOptions = buildFold(
      "More options",
      {
        line: "Second workplace, total cost, schools, map colours",
        content: [
          coupleRow,
          this.pinBSection,
          this.quickTrips.root,
          this.currentHome.root,
          this.flats?.root ?? "",
          accessRow,
          this.driveNote,
          maxAccessField,
          this.parkingRow.root,
          this.walkSpeedRow.root,
          changesRow,
          togglesRow,
          this.areaLimits.root,
          overlayRow,
        ],
      },
      "h2",
    );

    // Legend & Snapshot Notice
    const legendSection = document.createElement("section");
    legendSection.className = "panel-section panel-section--legend";
    this.legendTitleEl = document.createElement("h2");
    this.legendTitleEl.className = "panel-section__title";
    this.legendBarEl = document.createElement("div");
    this.legendBarEl.className = "legend-bar";
    this.legendLabelsEl = document.createElement("div");
    this.legendLabelsEl.className = "legend-labels";

    this.legendKeysEl = document.createElement("div");
    this.legendKeysEl.className = "legend-keys";

    this.noticeEl = document.createElement("p");
    this.noticeEl.className = "panel-footnote";

    legendSection.append(
      this.legendTitleEl,
      this.legendBarEl,
      this.legendLabelsEl,
      this.legendKeysEl,
      this.noticeEl,
    );

    this.sheetBody.append(
      reliabilitySection,
      hubsSection,
      filterSection,
      this.moreOptions,
      legendSection,
    );
    this.root.append(
      this.sheetToggleBtn,
      header,
      this.searchContainer,
      this.sheetBody,
    );

    if (this.usePointerEvents) {
      this.sheetToggleBtn.addEventListener(
        "pointerdown",
        this.handleTogglePointerDown,
      );
      this.headerEl.addEventListener(
        "pointerdown",
        this.handleHeaderPointerDown,
      );
      this.sheetBody.addEventListener(
        "pointerdown",
        this.handleBodyPointerDown,
      );
      // Prevent iOS/Android overscroll from cancelling a downward collapse drag.
      this.sheetBody.addEventListener(
        "touchmove",
        this.handleBodyTouchMoveGuard,
        { passive: false },
      );
    } else {
      this.sheetToggleBtn.addEventListener(
        "touchstart",
        this.handleToggleTouchStart,
        { passive: true },
      );
      this.headerEl.addEventListener("touchstart", this.handleHeaderTouchStart, {
        passive: true,
      });
      this.sheetBody.addEventListener("touchstart", this.handleBodyTouchStart, {
        passive: true,
      });
    }
  }

  /** Re-attach the search mount container into its desktop panel slot. */
  public attachSearchContainer(): void {
    if (this.searchContainer.parentElement !== this.root) {
      this.root.insertBefore(this.searchContainer, this.sheetBody);
    }
  }

  /** Update the list of saved searches rendered in the header popover. */
  public setSavedSearches(searches: readonly SavedSearch[]): void {
    this.savedSearches = searches;
    this.renderSavedSearches();
  }

  /** Close the saved searches popover if it is currently open. */
  public closeSavedPopover(restoreFocus = false): void {
    if (!this.savedPopoverOpen) {
      return;
    }
    this.savedPopoverOpen = false;
    this.savedPopoverEl.hidden = true;
    this.savedBtn.setAttribute("aria-expanded", "false");
    this.savedBtn.classList.remove("is-active");
    this.handlers.onSavedPopoverOpenChange?.(false);
    if (restoreFocus && this.root.isConnected) {
      this.savedBtn.focus();
    }
  }

  private openSavedPopover(): void {
    if (this.savedPopoverOpen) {
      return;
    }
    this.savedPopoverOpen = true;
    this.savedInputEl.placeholder = this.defaultSavedSearchName;
    this.savedPopoverEl.hidden = false;
    this.savedBtn.setAttribute("aria-expanded", "true");
    this.savedBtn.classList.add("is-active");
    this.handlers.onSavedPopoverOpenChange?.(true);
    this.savedInputEl.focus();
  }

  private readonly handleSavedOutsideClick = (event: MouseEvent): void => {
    if (!this.savedPopoverOpen || !this.root.isConnected) {
      return;
    }
    const target = event.target;
    if (
      target instanceof Node &&
      (this.savedBtn.contains(target) || this.savedPopoverEl.contains(target))
    ) {
      return;
    }
    this.closeSavedPopover(false);
  };

  private readonly handleSavedKeyDown = (event: KeyboardEvent): void => {
    if (
      !this.savedPopoverOpen ||
      event.key !== "Escape" ||
      !this.root.isConnected ||
      this.savedPopoverEl.hidden
    ) {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    this.closeSavedPopover(true);
  };

  private renderSavedSearches(): void {
    const count = this.savedSearches.length;
    this.savedCountEl.textContent = `${count}/${MAX_SAVED_SEARCHES}`;
    this.savedBtn.classList.toggle("has-saved", count > 0);
    this.savedBtn.title =
      count > 0 ? `Saved searches (${count})` : "Saved searches";

    this.savedListEl.replaceChildren();
    if (count === 0) {
      this.savedListEl.hidden = true;
      this.savedEmptyEl.hidden = false;
      return;
    }

    this.savedListEl.hidden = false;
    this.savedEmptyEl.hidden = true;

    const fragment = document.createDocumentFragment();
    for (const search of this.savedSearches) {
      const li = document.createElement("li");
      li.className = "saved-searches-item";

      const applyBtn = document.createElement("button");
      applyBtn.type = "button";
      applyBtn.className = "saved-searches-item__apply";
      applyBtn.textContent = search.name;
      applyBtn.title = search.name;
      applyBtn.addEventListener("click", () => {
        // Move focus first because hiding the popover would drop it on BODY.
        this.closeSavedPopover(true);
        this.handlers.onApplySavedSearch?.(search);
      });

      const deleteBtn = document.createElement("button");
      deleteBtn.type = "button";
      deleteBtn.className = "saved-searches-item__delete";
      deleteBtn.setAttribute("aria-label", `Delete ${search.name}`);
      deleteBtn.textContent = "\u00d7";
      deleteBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        const focusWasHere = document.activeElement === deleteBtn;
        const result = this.handlers.onDeleteSavedSearch?.(search.id);
        this.savedNoteEl.hidden = result !== false;
        if (focusWasHere && this.savedPopoverOpen) {
          const nextFocus =
            this.savedListEl.querySelector<HTMLButtonElement>(
              ".saved-searches-item__apply",
            ) ?? this.savedInputEl;
          nextFocus.focus();
        }
      });

      li.append(applyBtn, deleteBtn);
      fragment.appendChild(li);
    }
    this.savedListEl.appendChild(fragment);
  }

  public update(
    state: AppState,
    summary: ReachabilitySummary,
    totalsDrawn = false,
  ): void {
    this.defaultSavedSearchName = formatDefaultSavedSearchName(state);
    this.savedInputEl.placeholder = this.defaultSavedSearchName;
    if (!state.mobileSheetExpanded && this.mobileSheetExpanded) {
      this.closeSavedPopover(false);
    }
    this.mobileSheetExpanded = state.mobileSheetExpanded;
    if (
      this.activeDrag !== null &&
      state.mobileSheetExpanded !== this.activeDrag.expandedAtStart
    ) {
      this.clearDragState();
    }
    this.root.classList.toggle(
      "control-panel--expanded",
      state.mobileSheetExpanded,
    );
    this.sheetToggleBtn.setAttribute(
      "aria-expanded",
      String(state.mobileSheetExpanded),
    );
    if (state.mobileSheetExpanded) {
      // Only mid-sized windows keep an area selected behind open filters.
      const back = state.selectedHexId !== null;
      this.toggleLabelEl.textContent = back ? "Back to details" : "Filters";
      this.sheetToggleBtn.setAttribute(
        "aria-label",
        back ? "Back to details" : "Collapse filters",
      );
    } else {
      this.toggleLabelEl.textContent = "Filters";
      this.sheetToggleBtn.removeAttribute("aria-label");
    }
    formatMobileSummary(state).forEach((text, index) => {
      this.mobileSummaryEl.children[index]!.textContent = text;
    });
    this.homeSummaryEl.textContent = `\u00a0\u00b7 ${formatRentBedroomShortLabel(state.rentBedrooms)}${
      state.maxRentGbp < MAX_RENT_UNCAPPED_GBP
        ? ` \u2264\u00a3${state.maxRentGbp.toLocaleString("en-GB")}`
        : ""
    }`;
    const rentLimited = state.maxRentGbp < MAX_RENT_UNCAPPED_GBP;
    const crimeLimited = state.hasCrime && state.maxCrimePer1k !== null;
    const areaLimited = AREA_LIMIT_KEYS.some(
      (key) =>
        state.areaLimits[key] !== undefined &&
        state.areaFigures &&
        findLimitColumn(state.areaFigures, key, state.schoolKey),
    );
    // Explain missing areas while the limits that hide them are out of sight.
    this.limitsMarkerEl.textContent =
      rentLimited || crimeLimited || areaLimited ? "Limits on" : "";
    const routingFailed = Boolean(state.routingError && !state.cells.length);
    this.mobileCountEl.classList.toggle("is-loading", state.loading);
    if (state.loading) {
      this.mobileCountEl.textContent = "Updating... \u00b7";
      this.mobileCountEl.hidden = false;
    } else if (!routingFailed && summary.reachableHexes > 0) {
      this.mobileCountEl.textContent = `${summary.reachableHexes.toLocaleString("en-GB")} areas \u00b7`;
      this.mobileCountEl.hidden = false;
    } else {
      this.mobileCountEl.textContent = "";
      this.mobileCountEl.hidden = true;
    }

    const isDemo = state.engineSource === "demo";
    this.subtitle.textContent = isDemo
      ? "Demo reliability, housing and crime figures are illustrative."
      : "Door-to-door commute times, including bad days";
    this.demoBadge.hidden = !isDemo;
    this.demoBadge.textContent = isDemo ? "Demo mode" : "";
    // Show this at every width, as More options and the filters may be closed.
    const error =
      state.routingError ??
      (state.drivesFailed
        ? "Drive times didn't load. To try again, choose Drive under More options."
        : "");
    this.errorEl.hidden = !error;
    this.errorEl.textContent = error;
    const statusText = state.loading
      ? "Updating..."
      : routingFailed
        ? "Routing failed"
        : "";
    this.statusBadge.hidden = !statusText;
    this.statusBadge.textContent = statusText;
    this.statusBadge.classList.toggle(
      "pill--error",
      !state.loading && routingFailed,
    );
    this.statusRow.hidden = !isDemo && !statusText;

    this.quickTrips.update(state.quickTripPlaces);
    this.currentHome.update(state);
    const changed = countMoreOptions(state);
    this.moreOptions.querySelector(".fold__value")!.textContent =
      changed > 0 ? `${changed} changed` : "";

    const canReset = hasNonDefaultState(state) || state.drivesFailed;
    this.resetBtn.disabled = !canReset;
    this.resetBtn.title = canReset
      ? "Reset filters, workplaces, and selection to defaults"
      : "All filters are at defaults";

    for (const [mode, btn] of this.modeButtons.entries()) {
      btn.classList.toggle("is-active", mode === state.mode);
      btn.setAttribute("aria-pressed", String(mode === state.mode));
    }

    const timeWindow = state.trip;
    this.tripSelectEl.value = timeWindow;
    if (timeWindow !== this.activeTimeWindow) {
      this.activeTimeWindow = timeWindow;
      this.timeSelectEl.setAttribute(
        "aria-label",
        timeWindow === "morning" ? "Arrive by" : "Leave at",
      );
      const options =
        timeWindow === "evening"
          ? EVENING_DEPART_OPTIONS
          : MORNING_ARRIVE_OPTIONS;
      this.timeSelectEl.replaceChildren(
        ...options.map((mins) => {
          const opt = document.createElement("option");
          opt.value = String(mins);
          opt.textContent = formatClockMins(mins);
          return opt;
        }),
      );
    }
    const activeTimeMins =
      timeWindow === "evening"
        ? state.eveningDepartMins
        : state.morningArriveMins;
    const defaultTimeMins =
      timeWindow === "evening"
        ? DEFAULT_COMMUTE_TIMES.eveningDepartMins
        : DEFAULT_COMMUTE_TIMES.morningArriveMins;
    this.timeSelectEl.value = String(activeTimeMins);

    const demoNonDefaultTime =
      state.engineSource === "demo" && activeTimeMins !== defaultTimeMins;
    const demoTimeCaveat =
      "Demo network uses fixed synthetic times; live snapshots route by the selected clock time.";
    if (demoNonDefaultTime) {
      this.tripNoteEl.textContent = demoTimeCaveat;
    } else if (state.engineSource === "demo" && state.trip === "evening") {
      this.tripNoteEl.textContent =
        "The demo assumes trips home take as long as trips to work.";
    } else {
      this.tripNoteEl.textContent = "";
    }
    this.tripNoteEl.hidden = !this.tripNoteEl.textContent;

    this.reachInfo.hidden = routingFailed || state.loading;
    this.deltaBadgeEl.hidden = routingFailed || state.loading;
    this.reachableCountEl.textContent =
      routingFailed || state.loading
        ? "\u2014"
        : summary.reachableHexes.toLocaleString("en-GB");
    this.reachableAreaEl.textContent =
      routingFailed || state.loading
        ? "\u2014"
        : `${summary.reachableAreaKm2.toFixed(1)} km\u00b2`;

    if (state.mode === "scheduled") {
      this.deltaBadgeEl.textContent = "Baseline (Scheduled)";
      this.deltaBadgeEl.className = "reach-delta reach-delta--neutral";
    } else {
      this.deltaBadgeEl.textContent = `${summary.deltaPctVsScheduled}% vs Scheduled`;
      this.deltaBadgeEl.className =
        summary.deltaPctVsScheduled < 0
          ? "reach-delta reach-delta--negative"
          : "reach-delta reach-delta--neutral";
    }

    this.hubsHeading.textContent = state.coupleMode
      ? "Workplaces"
      : "Workplace";

    for (const [hubId, btn] of this.hubAButtons.entries()) {
      btn.classList.toggle("is-active", state.pinA.hubId === hubId);
    }
    const armedA = state.interactionMode === "drop_a";
    this.dropPinABtn.classList.toggle("is-armed", armedA);
    this.dropPinABtn.setAttribute("aria-pressed", String(armedA));
    this.dropPinABtn.textContent = armedA ? "Cancel map pick" : "Pick on map";

    this.pinASnapEl.textContent = formatWorkplaceCaption(
      state.pinA,
      state.resolvedPinA,
      state.coupleMode ? "Workplace A" : null,
    );

    this.officeWalkA.update(state.pinA);
    this.coupleToggle.checked = state.coupleMode;
    this.pinBSection.hidden = !state.coupleMode;

    for (const [hubId, btn] of this.hubBButtons.entries()) {
      btn.classList.toggle("is-active", state.pinB.hubId === hubId);
    }
    const armedB = state.interactionMode === "drop_b";
    this.dropPinBBtn.classList.toggle("is-armed", armedB);
    this.dropPinBBtn.setAttribute("aria-pressed", String(armedB));
    this.dropPinBBtn.textContent = armedB ? "Cancel map pick" : "Pick on map";

    this.pinBSnapEl.hidden = !state.coupleMode;
    this.pinBSnapEl.textContent = state.coupleMode
      ? formatWorkplaceCaption(state.pinB, state.resolvedPinB, "Workplace B")
      : "";
    this.officeWalkB.update(state.pinB, state.coupleMode);

    this.cutoffSlider.value = String(state.maxCutoffMins);
    this.cutoffValueEl.textContent = `${state.maxCutoffMins} mins`;

    for (const [mode, btn] of this.accessModeButtons.entries()) {
      const active = mode === state.accessMode;
      const disabled =
        (mode === "cycle" || mode === "both") && !state.hasCycles;
      if (mode === "drive") btn.hidden = !state.hasDrives;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
      btn.disabled = disabled;
      btn.title = disabled
        ? "Cycling data unavailable in this snapshot"
        : ACCESS_TEXT[mode][2];
    }
    const isDrive = state.accessMode === "drive";
    this.driveNote.textContent = !isDrive
      ? ""
      : state.drivesReady
        ? `Uses whichever is quicker: a drive to a station outside London, with 5 min to park and walk in, or a walk of up to 30 min. Parking is often about \u00a3${DEFAULT_PARKING_GBP} a day. Enter your own price, or 0 for a lift.`
        : "Loading drive times\u2026";
    this.parkingRow.update(isDrive, state.parkingGbp);
    const [, limitName] = ACCESS_TEXT[state.accessMode];
    this.maxAccessLabelEl.textContent = limitName;
    this.maxAccessLabelEl.title = `${limitName} to Station`;
    this.maxAccessSlider.max = String(maxAccessMinsFor(state.accessMode));
    this.maxAccessSlider.value = String(state.maxAccessMins);
    this.maxAccessValueEl.textContent = `${state.maxAccessMins} mins`;

    this.walkSpeedRow.update(state);
    this.maxChangesSelect.value = String(state.maxChanges ?? "");

    this.busToggleRow.hidden = !state.hasBuses;
    this.busToggle.checked = state.includeBuses;
    this.highSpeedToggleRow.hidden = !state.hasHighSpeed;
    this.highSpeedToggle.checked = state.includeHighSpeed;
    this.busToggleHintEl.hidden = !state.busesLoading;
    this.busToggleHintEl.textContent = state.busesLoading
      ? "\u00b7 Loading..."
      : "";
    this.busToggleRow.title = state.busesLoading
      ? "Loading London bus routes in the background"
      : "Include London bus routes in door-to-door commutes";
    this.transitLinesToggle.checked = state.showTransitLines;

    for (const [band, btn] of this.rentBedroomsButtons.entries()) {
      const active = band === state.rentBedrooms;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    }
    this.rentLabelEl.textContent = `Max ${formatRentBedroomMetricLabel(state.rentBedrooms)} Monthly Rent`;

    this.rentSlider.value = String(state.maxRentGbp);
    this.rentValueEl.textContent =
      state.maxRentGbp >= MAX_RENT_UNCAPPED_GBP
        ? "All rents"
        : `\u2264\u00a3${state.maxRentGbp.toLocaleString("en-GB")}/mo`;

    this.areaLimits.update(state);

    this.overlayCommuteBtn.classList.toggle(
      "is-active",
      state.overlayMode === "commute",
    );
    this.overlayCommuteBtn.setAttribute(
      "aria-pressed",
      String(state.overlayMode === "commute"),
    );
    this.overlayRentBtn.classList.toggle(
      "is-active",
      state.overlayMode === "rent",
    );
    this.overlayRentBtn.setAttribute(
      "aria-pressed",
      String(state.overlayMode === "rent"),
    );
    this.overlayTotalBtn.classList.toggle(
      "is-active",
      state.overlayMode === "total",
    );
    this.overlayTotalBtn.setAttribute(
      "aria-pressed",
      String(state.overlayMode === "total"),
    );
    this.overlayTotalBtn.disabled = lacksTotals(state.areaFigures);
    this.overlayTotalBtn.title = this.overlayTotalBtn.disabled
      ? NO_TOTALS_TITLE
      : "";
    this.overlayCrimeBtn.classList.toggle(
      "is-active",
      state.overlayMode === "crime",
    );
    this.overlayCrimeBtn.setAttribute(
      "aria-pressed",
      String(state.overlayMode === "crime"),
    );
    this.overlayCrimeBtn.disabled = !state.hasCrime;
    this.overlayCrimeBtn.title = !state.hasCrime
      ? "Crime data unavailable in this snapshot"
      : "";
    this.overlayFragilityBtn.classList.toggle(
      "is-active",
      state.overlayMode === "fragility",
    );
    this.overlayFragilityBtn.setAttribute(
      "aria-pressed",
      String(state.overlayMode === "fragility"),
    );

    this.renderLegend(
      // Match the map, which shows commutes until the totals are worked out.
      state.overlayMode === "total" && !totalsDrawn
        ? "commute"
        : state.overlayMode,
      state.maxRentGbp < MAX_RENT_UNCAPPED_GBP,
      crimeLimited,
      areaLimited,
      state.areaLimits.maxTotal !== undefined,
      state.rentBedrooms,
    );

    this.noticeEl.textContent =
      state.snapshotNotice ??
      "Click any hexagon on the map to inspect station walks, leg delays, and rent bands.";
  }

  public dispose(): void {
    this.shareFeedbackSeq += 1;
    this.clearShareFeedbackTimer();
    this.closeSavedPopover(false);
    document.removeEventListener("click", this.handleSavedOutsideClick);
    window.removeEventListener("keydown", this.handleSavedKeyDown);
    this.clearDragState();
    this.clearSuppressNextToggleClick();
    this.sheetToggleBtn.removeEventListener("click", this.handleToggleClick);
    if (this.usePointerEvents) {
      this.sheetToggleBtn.removeEventListener(
        "pointerdown",
        this.handleTogglePointerDown,
      );
      this.headerEl.removeEventListener(
        "pointerdown",
        this.handleHeaderPointerDown,
      );
      this.sheetBody.removeEventListener(
        "pointerdown",
        this.handleBodyPointerDown,
      );
      this.sheetBody.removeEventListener(
        "touchmove",
        this.handleBodyTouchMoveGuard,
      );
    } else {
      this.sheetToggleBtn.removeEventListener(
        "touchstart",
        this.handleToggleTouchStart,
      );
      this.headerEl.removeEventListener(
        "touchstart",
        this.handleHeaderTouchStart,
      );
      this.sheetBody.removeEventListener(
        "touchstart",
        this.handleBodyTouchStart,
      );
    }
  }

  private isMobileSheetActive(): boolean {
    // Mid-sized windows fold the panel with a click, not a drag.
    return (
      !window.matchMedia?.("(min-width: 769px)").matches &&
      window.getComputedStyle(this.sheetToggleBtn).display !== "none"
    );
  }

  private isNonDragTarget(
    target: EventTarget | null,
    selector: string,
  ): boolean {
    const element =
      target instanceof Element
        ? target
        : target instanceof Node
          ? target.parentElement
          : null;
    return element !== null && element.closest(selector) !== null;
  }

  private isNonDragBodyTarget(target: EventTarget | null): boolean {
    return this.isNonDragTarget(target, NON_DRAG_BODY_SELECTOR);
  }

  private isNonDragHeaderTarget(target: EventTarget | null): boolean {
    return this.isNonDragTarget(target, NON_DRAG_HEADER_SELECTOR);
  }

  private readonly handleToggleClick = (): void => {
    if (this.suppressNextToggleClick) {
      this.clearSuppressNextToggleClick();
      return;
    }
    this.handlers.onToggleMobileSheet();
  };

  private armSuppressNextToggleClick(): void {
    this.clearSuppressNextToggleClick();
    this.suppressNextToggleClick = true;
    this.suppressClickTimer = setTimeout(() => {
      this.suppressNextToggleClick = false;
      this.suppressClickTimer = null;
    }, SUPPRESS_CLICK_TIMEOUT_MS);
  }

  private clearSuppressNextToggleClick(): void {
    this.suppressNextToggleClick = false;
    if (this.suppressClickTimer !== null) {
      clearTimeout(this.suppressClickTimer);
      this.suppressClickTimer = null;
    }
  }

  private readonly handleTogglePointerDown = (event: PointerEvent): void => {
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    this.startDrag("toggle", event.pointerId, event.clientX, event.clientY);
  };

  private readonly handleHeaderPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    if (this.isNonDragHeaderTarget(event.target)) {
      return;
    }
    this.startDrag("header", event.pointerId, event.clientX, event.clientY);
  };

  private readonly handleBodyPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    if (this.isNonDragBodyTarget(event.target)) {
      return;
    }
    this.startDrag("body", event.pointerId, event.clientX, event.clientY);
  };

  private readonly handleToggleTouchStart = (event: TouchEvent): void => {
    if (event.touches.length !== 1) {
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) {
      return;
    }
    this.startDrag("toggle", touch.identifier, touch.clientX, touch.clientY);
  };

  private readonly handleHeaderTouchStart = (event: TouchEvent): void => {
    if (
      event.touches.length !== 1 ||
      this.isNonDragHeaderTarget(event.target)
    ) {
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) {
      return;
    }
    this.startDrag("header", touch.identifier, touch.clientX, touch.clientY);
  };

  private readonly handleBodyTouchStart = (event: TouchEvent): void => {
    if (event.touches.length !== 1 || this.isNonDragBodyTarget(event.target)) {
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) {
      return;
    }
    this.startDrag("body", touch.identifier, touch.clientX, touch.clientY);
  };

  private startDrag(
    source: "toggle" | "header" | "body",
    pointerId: number,
    clientX: number,
    clientY: number,
  ): void {
    this.clearSuppressNextToggleClick();
    if (!this.isMobileSheetActive() || this.activeDrag !== null) {
      return;
    }
    if (source === "header" && !this.mobileSheetExpanded) {
      return;
    }
    if (
      source === "body" &&
      (!this.mobileSheetExpanded || this.sheetBody.scrollTop > 0)
    ) {
      return;
    }
    this.activeDrag = {
      source,
      pointerId,
      startX: clientX,
      startY: clientY,
      startTime: performance.now(),
      expandedAtStart: this.mobileSheetExpanded,
      maxMove: 0,
      lockedVertical: false,
      horizontalAborted: false,
    };
    this.attachDragWindowListeners();
  }

  private attachDragWindowListeners(): void {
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

  private detachDragWindowListeners(): void {
    window.removeEventListener("pointermove", this.handleWindowPointerMove);
    window.removeEventListener("pointerup", this.handleWindowPointerUp);
    window.removeEventListener("pointercancel", this.handleWindowPointerCancel);
    window.removeEventListener("touchmove", this.handleWindowTouchMove);
    window.removeEventListener("touchend", this.handleWindowTouchEnd);
    window.removeEventListener("touchcancel", this.handleWindowTouchCancel);
  }

  private clearDragState(): void {
    this.activeDrag = null;
    this.detachDragWindowListeners();
    this.root.classList.remove("is-dragging");
    this.root.style.transform = "";
  }

  private shouldGuardBodyOverscroll(
    drag: SheetDragState,
    clientX: number,
    clientY: number,
  ): boolean {
    if (drag.source !== "body" || drag.horizontalAborted) {
      return false;
    }
    const dx = clientX - drag.startX;
    const dy = clientY - drag.startY;
    return (
      dy > 0 && Math.abs(dy) >= Math.abs(dx) && this.sheetBody.scrollTop <= 0
    );
  }

  private readonly handleBodyTouchMoveGuard = (event: TouchEvent): void => {
    const drag = this.activeDrag;
    if (!drag || !event.cancelable || event.touches.length !== 1) {
      return;
    }
    const touch = event.touches.item(0);
    if (
      touch &&
      this.shouldGuardBodyOverscroll(drag, touch.clientX, touch.clientY)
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
    const touch = findTouchById(event.touches, drag.pointerId);
    if (!touch) {
      return;
    }
    const guardOverscroll = this.shouldGuardBodyOverscroll(
      drag,
      touch.clientX,
      touch.clientY,
    );
    const locked = this.updateDrag(
      touch.identifier,
      touch.clientX,
      touch.clientY,
    );
    if ((locked || guardOverscroll) && event.cancelable) {
      event.preventDefault();
    }
  };

  private readonly handleWindowTouchEnd = (event: TouchEvent): void => {
    const drag = this.activeDrag;
    if (!drag) {
      return;
    }
    const touch = findTouchById(event.changedTouches, drag.pointerId);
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
    const touch = findTouchById(event.changedTouches, drag.pointerId);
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
    const distance = Math.hypot(dx, dy);
    if (distance > drag.maxMove) {
      drag.maxMove = distance;
    }

    if (!drag.lockedVertical) {
      if (Math.abs(dx) >= DRAG_TAP_MAX_PX && Math.abs(dx) > Math.abs(dy)) {
        drag.horizontalAborted = true;
        this.root.classList.remove("is-dragging");
        this.root.style.transform = "";
        return false;
      }
      if (
        drag.source === "body" &&
        (dy < 0 || this.sheetBody.scrollTop > 0)
      ) {
        this.clearDragState();
        return false;
      }
      if (Math.abs(dy) >= DRAG_LOCK_PX) {
        drag.lockedVertical = true;
        this.root.classList.add("is-dragging");
      }
    }

    if (!drag.lockedVertical) {
      return false;
    }

    if (drag.source === "body" && (dy <= 0 || this.sheetBody.scrollTop > 0)) {
      this.clearDragState();
      return false;
    }

    const offsetY = drag.expandedAtStart
      ? dy > 0
        ? Math.min(EXPANDED_DRAG_MAX_Y, dy)
        : 0
      : dy < 0
        ? Math.max(COLLAPSED_DRAG_MIN_Y, dy)
        : Math.min(COLLAPSED_DRAG_MAX_Y, Math.round(dy * 0.4));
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
    const velocity = elapsedMs > 0 ? Math.abs(dy) / elapsedMs : 0;
    const wasDrag =
      drag.maxMove >= DRAG_TAP_MAX_PX || Math.abs(dy) >= DRAG_TAP_MAX_PX;

    this.clearDragState();
    if (drag.horizontalAborted) {
      if (drag.source === "toggle") {
        this.armSuppressNextToggleClick();
      }
      return;
    }
    if (cancelled) {
      if (drag.source === "toggle" && wasDrag) {
        this.armSuppressNextToggleClick();
      }
      return;
    }

    const shouldToggle = drag.expandedAtStart
      ? dy >= DRAG_COMMIT_PX ||
        (dy >= DRAG_FLICK_MIN_PX && velocity >= DRAG_FLICK_VELOCITY_PX_PER_MS)
      : dy <= -DRAG_COMMIT_PX ||
        (dy <= -DRAG_FLICK_MIN_PX &&
          velocity >= DRAG_FLICK_VELOCITY_PX_PER_MS);

    if (drag.source === "toggle" && (shouldToggle || wasDrag)) {
      this.armSuppressNextToggleClick();
    }
    if (shouldToggle) {
      this.handlers.onToggleMobileSheet();
    }
  }

  private clearShareFeedbackTimer(): void {
    if (this.shareFeedbackTimer !== null) {
      clearTimeout(this.shareFeedbackTimer);
      this.shareFeedbackTimer = null;
    }
  }

  private setShareFeedback(mode: "idle" | "copied" | "error"): void {
    this.shareBtn.classList.toggle("is-copied", mode === "copied");
    this.shareBtn.classList.toggle("is-error", mode === "error");
    if (mode === "copied") {
      this.shareBtn.textContent = "Link copied";
      this.shareStatusEl.textContent = "Link copied to clipboard.";
    } else if (mode === "error") {
      this.shareBtn.textContent = "Copy failed";
      this.shareStatusEl.textContent = "Could not copy link to clipboard.";
    } else {
      this.shareBtn.textContent = "Share link";
      this.shareStatusEl.textContent = "";
    }
  }

  private async handleShareClick(): Promise<void> {
    this.clearShareFeedbackTimer();
    const seq = ++this.shareFeedbackSeq;
    let copied = false;
    try {
      copied = Boolean(await this.handlers.onShareLink());
    } catch {
      copied = false;
    }
    if (seq !== this.shareFeedbackSeq || !this.root.isConnected) {
      return;
    }
    this.setShareFeedback(copied ? "copied" : "error");
    this.shareFeedbackTimer = setTimeout(() => {
      this.shareFeedbackTimer = null;
      if (seq !== this.shareFeedbackSeq || !this.root.isConnected) {
        return;
      }
      this.setShareFeedback("idle");
    }, 2000);
  }

  private renderLegend(
    overlayMode: MapOverlayMode,
    rentCapped: boolean,
    crimeCapped: boolean,
    areaLimited: boolean,
    totalCapped: boolean,
    rentBedrooms: RentBedroomBand,
  ): void {
    const stops =
      overlayMode === "commute"
        ? COMMUTE_LEGEND_STOPS
        : overlayMode === "crime"
          ? CRIME_LEGEND_STOPS
          : overlayMode === "fragility"
            ? FRAGILITY_LEGEND_STOPS
            : overlayMode === "total"
              ? TOTAL_LEGEND_STOPS
              : RENT_LEGEND_STOPS;
    const title =
      overlayMode === "commute"
        ? "Door-to-Door Commute Scale"
        : overlayMode === "crime"
          ? "Crimes a Year per 1,000 Residents"
          : overlayMode === "fragility"
            ? "Delay Risk: Minutes Added on a Bad Day (P90)"
            : overlayMode === "total"
              ? `${formatRentBedroomMetricLabel(rentBedrooms)} Total Cost (GBP/mo)`
              : `${formatRentBedroomMetricLabel(rentBedrooms)} Monthly Rent Band (GBP/mo)`;

    // Keep an open explanation and its focus through background refreshes.
    if (this.legendTitleEl.textContent !== title) {
      this.legendTitleEl.textContent = title;
      explain(
        this.legendTitleEl,
        notes[overlayMode === "total" ? "areaTotal" : overlayMode],
      );
    }
    const gradient = stops.map((stop) => stop.color).join(", ");
    this.legendBarEl.style.background = `linear-gradient(90deg, ${gradient})`;

    this.legendLabelsEl.replaceChildren();
    for (const stop of stops) {
      const span = document.createElement("span");
      span.textContent = stop.label;
      this.legendLabelsEl.appendChild(span);
    }

    const excludedLabel =
      areaLimited || (rentCapped && crimeCapped)
        ? "Excluded by Filters"
        : rentCapped
          ? "Excluded by Rent Filter"
          : crimeCapped
            ? "Excluded by Crime Filter"
            : null;

    this.legendKeysEl.replaceChildren(
      this.legendKey("Unreachable", UNREACHABLE_FILL),
      ...(overlayMode === "rent"
        ? [this.legendKey("No Rent Data", NO_RENT_FILL)]
        : []),
      ...(overlayMode === "total" && !totalCapped
        ? [this.legendKey("Total Not Known", NO_TOTAL_FILL)]
        : []),
      ...(overlayMode === "crime" && !crimeCapped
        ? [this.legendKey("No Crime Data", NO_CRIME_FILL)]
        : []),
      ...(overlayMode === "fragility"
        ? [this.legendKey("No Delay Risk Data", NO_FRAGILITY_FILL)]
        : []),
      ...(excludedLabel
        ? [this.legendKey(excludedLabel, RENT_EXCLUDED_FILL)]
        : []),
    );
  }

  private legendKey(label: string, fill: HexFillStyle): HTMLSpanElement {
    const key = document.createElement("span");
    key.className = "legend-key";
    const swatch = document.createElement("span");
    swatch.className = "legend-key__swatch";
    swatch.style.backgroundColor = fill.color;
    swatch.style.borderColor = fill.outline;
    swatch.style.opacity = String(fill.opacity);
    key.append(swatch, label);
    return key;
  }
}
