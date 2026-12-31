import { buildAccessWays, formatWays } from "./accessWays";
import { explain, hints, notes } from "./figureInfo";
import { countMoreOptions } from "./filters/changed";
import { Header } from "./filters/header";
import { attachPanelDrag } from "./filters/panelDrag";
import { createSavedMenu } from "./filters/savedMenu";
import type { ControlPanelHandlers } from "./filters/view";
import { DEFAULTS, hasRoutingFailed } from "./filters/words";
import { buildFold } from "./fold";
import { describeAreaLimits } from "../map/areaLimits";
import {
  MAX_RENT_UNCAPPED_GBP,
  type ReachabilitySummary,
} from "../map/hexLayer";
import { AreaLimitsSection } from "./areaLimitsSection";
import type { AppState } from "../state/appState";
import { MAX_CUTOFF_MINS } from "../state/urlState";
import type { SavedSearch } from "./savedSearches";
import { buildOfficeWalkRow } from "./officeWalk";
import {
  createCurrentHomeSection,
  type CurrentHomeSection,
} from "./currentHomeSection";
import { createFlatsSection, type FlatsSection } from "./flatsSection";
import { createIsland } from "./island";
import { hasLimits } from "./mapKey";
import { buildParkingRow, formatParkingGbp } from "./parkingRow";
import { QuickTripsSection } from "./quickTripsSection";
import { buildWalkSpeedRow } from "./walkSpeedRow";
import { buildWhatMatters } from "./whatMattersSection";
import {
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
  hasWay,
  maxAccessMinsFor,
  nameWays,
  type PinInput,
  type ReliabilityMode,
  type RentBedroomBand,
  type ResolvedPin,
  type WeekdayTrip,
} from "../worker/types";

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
  if (state.maxAccessMins !== defaultMaxAccessMinsFor(state.accessMode)) {
    const limit = `\u2264${state.maxAccessMins}m ${nameWays(state.accessMode)}`;
    return [workplace, `${base} \u00b7 ${limit}`];
  }
  if (state.accessMode !== DEFAULTS.accessMode) {
    return [workplace, `${base} \u00b7 ${formatWays(state.accessMode)}`];
  }
  return [workplace, base];
}

/** Say what each group under More options is set to, in their order there. */
function describeGroups(state: AppState, flats: number): string[] {
  const { accessMode, parkingGbp, walkSpeed, maxChanges, quickTripPlaces } =
    state;
  const list = (...parts: (string | false)[]) =>
    parts.filter(Boolean).join(", ");
  const count = (n: number, name: string) =>
    n > 0 && `${n} ${name}${n === 1 ? "" : "s"}`;
  return [
    list(
      formatWays(accessMode),
      `up to ${state.maxAccessMins} min`,
      walkSpeed !== "normal" && `${walkSpeed} walking`,
      hasWay(accessMode, "drive") &&
        parkingGbp !== DEFAULTS.parkingGbp &&
        `\u00a3${formatParkingGbp(parkingGbp)} a day parking`,
    ),
    list(
      maxChanges === null
        ? "Any number of changes"
        : maxChanges === 0
          ? "Direct only"
          : `Up to ${count(maxChanges, "change")}`,
      state.hasBuses &&
        (!state.includeBuses
          ? "no buses"
          : state.busesLoading
            ? "buses loading"
            : "with buses"),
      state.hasHighSpeed && !state.includeHighSpeed && "no high-speed trains",
      state.showTransitLines && "lines on the map",
    ),
    describeAreaLimits(state.areaFigures, state.areaLimits, state.schoolKey),
    list(
      state.home ? "Home set" : "No home set",
      count(flats, "flat"),
      count(quickTripPlaces.length, "quick trip"),
    ),
  ];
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
  const { label, snappedStationName: station } = resolved;
  // Don't repeat a name, as in "King's Cross (via King's Cross St. Pancras)".
  if (walkMins <= 0 && station.startsWith(label)) return `${head}${label}`;
  const walk = walkMins > 0 ? `, ${walkMins} min walk` : "";
  return `${head}${label} (via ${station}${walk})`;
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
  private readonly sheetBody: HTMLDivElement;
  private readonly drag: ReturnType<typeof attachPanelDrag>;
  private readonly saved: ReturnType<typeof createSavedMenu>;
  private readonly drawInHeader: ReturnType<typeof createIsland>;
  private state = DEFAULTS;

  private readonly modeButtons = new Map<ReliabilityMode, HTMLButtonElement>();
  private readonly tripSelectEl: HTMLSelectElement;
  private readonly timeSelectEl: HTMLSelectElement;
  private activeTimeWindow: WeekdayTrip | null = null;
  private readonly tripNoteEl: HTMLElement;
  private readonly reachableCountEl: HTMLElement;
  private readonly reachableLabelEl: HTMLElement;
  private readonly reachInfo: HTMLButtonElement;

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
  private readonly accessWays = buildAccessWays((mode) =>
    this.handlers.onAccessModeChange(mode),
  );
  private readonly parkingRow = buildParkingRow((gbp) =>
    this.handlers.onParkingChange?.(gbp),
  );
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
  private readonly optionGroups: readonly HTMLDetailsElement[];

  private readonly rentBedroomsButtons = new Map<
    RentBedroomBand,
    HTMLButtonElement
  >();
  private readonly rentLabelEl: HTMLLabelElement;
  private readonly rentSlider: HTMLInputElement;
  private readonly rentValueEl: HTMLElement;

  private readonly areaLimits: AreaLimitsSection;
  private readonly whatMatters: ReturnType<typeof buildWhatMatters>;
  private readonly noticeEl: HTMLElement;

  constructor(container: HTMLElement, handlers: ControlPanelHandlers) {
    this.root = container;
    this.handlers = handlers;

    this.root.className = "control-panel";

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
    this.drawInHeader = createIsland(this.headerEl);
    this.saved = createSavedMenu(this.root, handlers, () => this.drawHeader());
    this.drawHeader();

    this.searchContainer = document.createElement("div");
    this.searchContainer.className = "control-panel__search";

    this.sheetBody = document.createElement("div");
    this.sheetBody.className = "control-panel__body";

    // When you travel
    const reliabilitySection = document.createElement("section");
    reliabilitySection.className = "panel-section";
    const relHeading = document.createElement("h2");
    relHeading.className = "panel-section__title";
    relHeading.textContent = "When you travel";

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

    const countStat = document.createElement("div");
    countStat.className = "reach-stat";
    this.reachableCountEl = document.createElement("strong");
    this.reachableCountEl.className = "reach-stat__value";
    this.reachableLabelEl = document.createElement("span");
    this.reachableLabelEl.className = "reach-stat__label";
    countStat.append(this.reachableCountEl, this.reachableLabelEl);
    this.reachInfo = explain(countStat, notes.reach, "areas that fit");

    reliabilitySection.append(relHeading, timeRow, this.tripNoteEl, modePills);

    // Where you work
    const hubsSection = document.createElement("section");
    hubsSection.className = "panel-section";

    const hubHeaderRow = document.createElement("div");
    hubHeaderRow.className = "panel-section__row";
    const hubsHeading = document.createElement("h2");
    hubsHeading.className = "panel-section__title";
    hubsHeading.textContent = "Where you work";

    this.dropPinABtn = document.createElement("button");
    this.dropPinABtn.type = "button";
    this.dropPinABtn.className = "pin-drop-btn";
    this.dropPinABtn.textContent = "Pick on map";
    this.dropPinABtn.addEventListener("click", () => {
      this.handlers.onToggleDropPin("drop_a");
    });
    hubHeaderRow.append(hubsHeading, this.dropPinABtn);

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
    coupleHint.textContent = "\u00b7 shows the longer commute";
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
    this.pinBSection.append(
      pinBHeader,
      hubBGrid,
      this.pinBSnapEl,
      this.officeWalkB.root,
    );

    hubsSection.append(
      hubHeaderRow,
      hubAGrid,
      this.pinASnapEl,
      this.officeWalkA.root,
      coupleRow,
      this.pinBSection,
    );

    this.quickTrips = new QuickTripsSection(
      () => this.handlers.onStartAddPlace?.(),
      (places) => this.handlers.onQuickTripsChange?.(places),
    );
    this.currentHome = createCurrentHomeSection(
      () => this.handlers.onStartSetHome?.(),
      (home) => this.handlers.onHomeChange?.(home),
    );
    this.flats = handlers.flats && createFlatsSection(handlers.flats);

    // Your limits
    const filterSection = document.createElement("section");
    filterSection.className = "panel-section";
    const filterHeading = document.createElement("h2");
    filterHeading.className = "panel-section__title";
    filterHeading.textContent = "Your limits";
    // Keep the result in view beside the limits that change it.
    const limitsHeader = document.createElement("div");
    limitsHeader.className = "panel-section__row";
    limitsHeader.append(filterHeading, countStat);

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
    const maxAccessLabel = document.createElement("label");
    maxAccessLabel.htmlFor = "max-access-slider";
    maxAccessLabel.textContent = "Max Time to Station";
    this.maxAccessValueEl = document.createElement("span");
    this.maxAccessValueEl.className = "slider-value";
    maxAccessRow.append(maxAccessLabel, this.maxAccessValueEl);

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
    transitLinesLabel.textContent = "Train & tube lines";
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
    rentBedroomsGroup.className =
      "segmented-control segmented-control--bedrooms";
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

    filterSection.append(
      limitsHeader,
      cutoffField,
      rentBedroomsGroup,
      rentField,
    );

    this.whatMatters = buildWhatMatters((matters) =>
      this.handlers.onWhatMattersChange?.(matters),
    );

    this.essentials = [
      this.pinASnapEl,
      hubAGrid,
      this.accessWays.root,
      cutoffField,
      rentBedroomsGroup,
      rentField,
    ];
    // Add less common settings here, count them in countMoreOptions, and say
    // what they are set to in describeGroups.
    const group = (title: string, ...content: (Node | string)[]) =>
      buildFold(title, { content });
    this.optionGroups = [
      group(
        "Getting to the station",
        this.accessWays.root,
        maxAccessField,
        this.parkingRow.root,
        this.walkSpeedRow.root,
      ),
      group("Trains and buses", changesRow, togglesRow),
      group("Cost, schools, parks and air", this.areaLimits.root),
      group(
        "Home, flats and quick trips",
        this.currentHome.root,
        this.flats?.root ?? "",
        this.quickTrips.root,
      ),
    ];
    this.moreOptions = buildFold(
      "More options",
      {
        line: "Getting to the station, schools, home, flats",
        content: this.optionGroups,
      },
      "h2",
    );
    this.moreOptions.classList.add("fold--group");

    this.noticeEl = document.createElement("p");
    this.noticeEl.className = "panel-footnote";

    this.sheetBody.append(
      hubsSection,
      reliabilitySection,
      filterSection,
      this.whatMatters.root,
      this.moreOptions,
      this.noticeEl,
    );
    this.root.append(
      this.sheetToggleBtn,
      this.headerEl,
      this.searchContainer,
      this.sheetBody,
    );

    this.drag = attachPanelDrag({
      root: this.root,
      toggle: this.sheetToggleBtn,
      header: this.headerEl,
      body: this.sheetBody,
      onToggle: this.handlers.onToggleMobileSheet,
    });
  }

  /** Re-attach the search mount container into its desktop panel slot. */
  public attachSearchContainer(): void {
    if (this.searchContainer.parentElement !== this.root) {
      this.root.insertBefore(this.searchContainer, this.sheetBody);
    }
  }

  private drawHeader(): void {
    this.drawInHeader(
      <Header
        state={this.state}
        handlers={this.handlers}
        menu={this.saved.menu}
      />,
    );
  }

  /** Update the list of saved searches rendered in the header popover. */
  public setSavedSearches(searches: readonly SavedSearch[]): void {
    this.saved.show({ searches });
  }

  /** Close the saved searches popover if it is currently open. */
  public closeSavedPopover(restoreFocus = false): void {
    this.saved.close(restoreFocus);
  }

  public update(state: AppState, summary: ReachabilitySummary): void {
    if (!state.mobileSheetExpanded && this.state.mobileSheetExpanded) {
      this.closeSavedPopover(false);
    }
    this.state = state;
    this.drawHeader();
    this.drag.setExpanded(state.mobileSheetExpanded);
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
    // Explain missing areas while the limits that hide them are out of sight.
    this.limitsMarkerEl.textContent = hasLimits(state) ? "Limits on" : "";
    const routingFailed = hasRoutingFailed(state);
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

    this.quickTrips.update(state.quickTripPlaces);
    this.currentHome.update(state);
    this.whatMatters.update(state);
    const changed = countMoreOptions(state);
    this.moreOptions.querySelector(".fold__value")!.textContent =
      changed > 0 ? `${changed} changed` : "";
    describeGroups(state, this.flats?.count ?? 0).forEach((line, index) => {
      this.optionGroups[index]!.querySelector(".fold__line")!.textContent =
        line;
    });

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
    this.reachableCountEl.textContent =
      routingFailed || state.loading
        ? "\u2014"
        : summary.reachableHexes.toLocaleString("en-GB");
    this.reachableLabelEl.textContent =
      summary.reachableHexes === 1 ? "area fits" : "areas fit";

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
    // The chosen button already names a preset, unless its station is called
    // something else. Go by the preset, so that nothing moves while it loads.
    const hub = OFFICE_HUBS.find(({ id }) => id === state.pinA.hubId);
    this.pinASnapEl.classList.toggle(
      "is-repeat",
      hub !== undefined &&
        this.pinASnapEl.textContent === hub.name &&
        hub.timetableStation.startsWith(hub.name),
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

    this.pinBSnapEl.textContent = formatWorkplaceCaption(
      state.pinB,
      state.resolvedPinB,
      "Workplace B",
    );
    this.officeWalkB.update(state.pinB);

    this.cutoffSlider.value = String(state.maxCutoffMins);
    this.cutoffValueEl.textContent = `${state.maxCutoffMins} mins`;

    this.accessWays.update(state);
    this.parkingRow.update(hasWay(state.accessMode, "drive"), state.parkingGbp);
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

    this.noticeEl.textContent = state.snapshotNotice ?? "";
    this.noticeEl.hidden = !state.snapshotNotice;
  }

  public dispose(): void {
    this.saved.destroy();
    this.drawInHeader(null);
    this.sheetToggleBtn.removeEventListener("click", this.handleToggleClick);
    this.drag.destroy();
  }

  private readonly handleToggleClick = (): void => {
    if (!this.drag.endsDrag()) this.handlers.onToggleMobileSheet();
  };
}
