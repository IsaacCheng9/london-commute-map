import { tidyAreaName } from "./areaName";
import { explain, notes } from "./figureInfo";
import { cellToLatLng } from "h3-js";
import { NO_TOTALS_TITLE } from "../map/areaLimits";
import {
  MAX_CRIME_FILTER_OPTIONS,
  isWithinCrimeLimit,
} from "../map/hexLayer";
import {
  DEFAULT_RENT_BEDROOM_BAND,
  formatMaxChanges,
  formatFullReliabilityLabel,
  formatRentBedroomShortLabel,
  getModeMinutes,
  getRentForBand,
  type HexCommuteCell,
  type MaxChanges,
  type ReliabilityMode,
  type RentBedroomBand,
  type ResolvedAccessMode,
} from "../worker/types";
import {
  buildExportFilename,
  copyTextToClipboard,
  downloadTextFile,
  formatShortlistCsv,
  formatShortlistMarkdown,
  type ShortlistExportContext,
} from "./exportData";
import { formatHousing } from "./housing";
import type { Railcard } from "./railcard";
import {
  attachSheetSwipeDismiss,
  createSheetHandle,
  type SheetSwipeDismissHandle,
} from "./sheetSwipe";

export type ShortlistSortBy = "best" | "rent" | "commute" | "total";

export type ShortlistWeightPresetId =
  | "balanced"
  | "budget"
  | "commute"
  | "safety";

export interface ShortlistWeights {
  readonly commute: number;
  readonly rent: number;
  readonly crime: number;
}

export interface ShortlistWeightPreset {
  readonly id: ShortlistWeightPresetId;
  readonly label: string;
  readonly weights: ShortlistWeights;
}

export const DEFAULT_SHORTLIST_WEIGHTS: ShortlistWeights = {
  commute: 45,
  rent: 35,
  crime: 20,
};

export const SHORTLIST_WEIGHT_PRESETS: readonly ShortlistWeightPreset[] = [
  {
    id: "balanced",
    label: "Balanced",
    weights: DEFAULT_SHORTLIST_WEIGHTS,
  },
  {
    id: "budget",
    label: "Budget",
    weights: { commute: 25, rent: 60, crime: 15 },
  },
  {
    id: "commute",
    label: "Commute",
    weights: { commute: 65, rent: 25, crime: 10 },
  },
  {
    id: "safety",
    label: "Low crime",
    weights: { commute: 35, rent: 25, crime: 40 },
  },
];

export interface ShortlistArea {
  readonly hexId: string;
  readonly stationId: string;
  readonly stationName: string;
  readonly isApproximateStation: boolean;
  readonly activeMins: number;
  readonly walkMins: number | null;
  readonly accessMode: ResolvedAccessMode | null;
  readonly rentGbp: number;
  /** Rent, council tax and travel, left out unless all are known. */
  readonly totalGbp?: number;
  /** Whether a season ticket or weekly cap may make the total less. */
  readonly upTo?: boolean;
  readonly crimeRatePer1k: number;
  readonly lat: number;
  readonly lon: number;
}

export interface BuildTopAreasShortlistOptions {
  readonly mode: ReliabilityMode;
  readonly maxCutoffMins: number;
  readonly maxRentGbp: number | null;
  readonly rentBedrooms?: RentBedroomBand;
  readonly maxCrimePer1k?: number | null;
  readonly hasCrime?: boolean;
  readonly sortBy?: ShortlistSortBy;
  readonly weights?: ShortlistWeights;
  readonly limit?: number;
  readonly allowedAreas?: ReadonlySet<string> | null;
  /** Monthly total by area where known, or null until worked out. */
  readonly areaTotals?: ReadonlyMap<string, number> | null;
  readonly upTo?: ReadonlySet<string>;
}

export interface ShortlistPanelHandlers {
  readonly onSelectArea: (area: ShortlistArea) => void;
  readonly onSortChange?: (sortBy: ShortlistSortBy) => void;
  readonly onWeightsChange?: (weights: ShortlistWeights) => void;
  readonly onMaxCrimeChange?: (maxCrimePer1k: number | null) => void;
  readonly onExpandChange?: (expanded: boolean) => void;
  /** Optional hook to restore focus (e.g. mobile chip); returns true if handled. */
  readonly onRestoreFocus?: () => boolean;
}

export interface ShortlistPanelViewState {
  readonly cells: readonly HexCommuteCell[];
  readonly mode: ReliabilityMode;
  readonly maxCutoffMins: number;
  readonly maxChanges: MaxChanges;
  readonly maxRentGbp: number | null;
  readonly rentBedrooms: RentBedroomBand;
  readonly maxCrimePer1k?: number | null;
  readonly hasCrime?: boolean;
  readonly allowedAreas?: ReadonlySet<string> | null;
  readonly areaTotals?: ReadonlyMap<string, number> | null;
  readonly upTo?: ReadonlySet<string>;
  /** Find the areas that meet every area limit except the one on totals. */
  readonly findAreasIgnoringTotal?: () => ReadonlySet<string> | null;
  /** Say when the data lacks a part of the total, so it cannot rank by it. */
  readonly totalsUnavailable?: boolean;
  /** Describe the area limits when any apply. */
  readonly areaLimitsLabel?: string;
  readonly sortBy?: ShortlistSortBy;
  readonly weights?: ShortlistWeights;
  readonly officeDays?: number;
  readonly railcard?: Railcard;
  /** Daily parking price, while driving is on. */
  readonly parkingGbp?: number;
  readonly coupleMode: boolean;
  readonly workplaceLabel?: string;
  readonly secondWorkplaceLabel?: string;
  readonly loading: boolean;
  readonly selectedHexId: string | null;
  readonly inspectorOpen: boolean;
  readonly mapPickActive?: boolean;
}

interface CandidateArea extends Omit<ShortlistArea, "lat" | "lon"> {
  readonly walkSort: number;
  bestScore: number;
}

const DEFAULT_LIMIT = 8;
const MISSING_RENT_PENALTY = 0.75;
const MISSING_CRIME_NEUTRAL = 0.5;
const WEIGHT_COMMUTE_NO_CRIME = 0.55;
const WEIGHT_RENT_NO_CRIME = 0.45;

function clampWeight(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(100, Math.max(0, Math.round(value)));
}

/** Clamp Best match slider weights to integer 0..100 values. */
export function sanitizeShortlistWeights(
  weights: ShortlistWeights | undefined,
): ShortlistWeights {
  if (!weights) {
    return DEFAULT_SHORTLIST_WEIGHTS;
  }
  return {
    commute: clampWeight(weights.commute),
    rent: clampWeight(weights.rent),
    crime: clampWeight(weights.crime),
  };
}

/** Return true when two Best match weight triples have identical values. */
export function areShortlistWeightsEqual(
  a: ShortlistWeights,
  b: ShortlistWeights,
): boolean {
  return a.commute === b.commute && a.rent === b.rent && a.crime === b.crime;
}

/** Return true when weights match the default Balanced preset. */
export function isDefaultShortlistWeights(
  weights: ShortlistWeights | undefined,
): boolean {
  return areShortlistWeightsEqual(
    sanitizeShortlistWeights(weights),
    DEFAULT_SHORTLIST_WEIGHTS,
  );
}

/** Return the matching preset ID for weights, or null for custom sliders. */
export function getShortlistWeightPresetId(
  weights: ShortlistWeights | undefined,
): ShortlistWeightPresetId | null {
  const sanitized = sanitizeShortlistWeights(weights);
  for (const preset of SHORTLIST_WEIGHT_PRESETS) {
    if (areShortlistWeightsEqual(sanitized, preset.weights)) {
      return preset.id;
    }
  }
  return null;
}

/**
 * Resolve normalized Best match weights summing to 1. Preserves the exact
 * 55/45 split for Balanced when crime data is absent and falls back cleanly
 * to Balanced if all active sliders are set to 0.
 */
export function resolveEffectiveShortlistWeights(
  weights: ShortlistWeights | undefined,
  hasCrimeValues: boolean,
): ShortlistWeights {
  const sum = (w: ShortlistWeights): number =>
    w.commute + w.rent + (hasCrimeValues ? w.crime : 0);
  const sanitized = sanitizeShortlistWeights(weights);
  const active = sum(sanitized) > 0 ? sanitized : DEFAULT_SHORTLIST_WEIGHTS;
  // Keep the original split because 45:35 alone would normalize to 56/44.
  if (!hasCrimeValues && isDefaultShortlistWeights(active)) {
    return {
      commute: WEIGHT_COMMUTE_NO_CRIME,
      rent: WEIGHT_RENT_NO_CRIME,
      crime: 0,
    };
  }
  const total = sum(active);
  return {
    commute: active.commute / total,
    rent: active.rent / total,
    crime: hasCrimeValues ? active.crime / total : 0,
  };
}

function effectiveRent(rentGbp: number): number {
  return rentGbp > 0 ? rentGbp : Number.POSITIVE_INFINITY;
}

function effectiveCrime(crimeRatePer1k: number): number {
  return crimeRatePer1k > 0 ? crimeRatePer1k : Number.POSITIVE_INFINITY;
}

function compareNumberAsc(a: number, b: number): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareEffectiveRent(aRentGbp: number, bRentGbp: number): number {
  return compareNumberAsc(effectiveRent(aRentGbp), effectiveRent(bRentGbp));
}

/** Compare rents, or totals when ranking by total cost. */
function compareCost(
  a: CandidateArea,
  b: CandidateArea,
  sortBy: ShortlistSortBy,
): number {
  return sortBy === "total"
    ? compareNumberAsc(a.totalGbp!, b.totalGbp!)
    : compareEffectiveRent(a.rentGbp, b.rentGbp);
}

function compareEffectiveCrime(
  aCrimeRatePer1k: number,
  bCrimeRatePer1k: number,
): number {
  return compareNumberAsc(
    effectiveCrime(aCrimeRatePer1k),
    effectiveCrime(bCrimeRatePer1k),
  );
}

function compareBestMatch(a: CandidateArea, b: CandidateArea): number {
  return (
    compareNumberAsc(a.bestScore, b.bestScore) ||
    a.activeMins - b.activeMins ||
    compareEffectiveRent(a.rentGbp, b.rentGbp) ||
    compareEffectiveCrime(a.crimeRatePer1k, b.crimeRatePer1k) ||
    a.stationName.localeCompare(b.stationName) ||
    compareNumberAsc(a.walkSort, b.walkSort) ||
    a.hexId.localeCompare(b.hexId)
  );
}

function compareWithinStation(
  a: CandidateArea,
  b: CandidateArea,
  sortBy: ShortlistSortBy,
): number {
  if (sortBy === "best") {
    return compareBestMatch(a, b);
  }
  if (sortBy === "commute") {
    return (
      a.activeMins - b.activeMins ||
      compareEffectiveRent(a.rentGbp, b.rentGbp) ||
      compareNumberAsc(a.walkSort, b.walkSort) ||
      a.hexId.localeCompare(b.hexId)
    );
  }
  return (
    compareCost(a, b, sortBy) ||
    a.activeMins - b.activeMins ||
    compareNumberAsc(a.walkSort, b.walkSort) ||
    a.hexId.localeCompare(b.hexId)
  );
}

function compareAcrossStations(
  a: CandidateArea,
  b: CandidateArea,
  sortBy: ShortlistSortBy,
): number {
  if (sortBy === "best") {
    return compareBestMatch(a, b);
  }
  if (sortBy === "commute") {
    return (
      a.activeMins - b.activeMins ||
      compareEffectiveRent(a.rentGbp, b.rentGbp) ||
      a.stationName.localeCompare(b.stationName) ||
      compareNumberAsc(a.walkSort, b.walkSort) ||
      a.stationId.localeCompare(b.stationId)
    );
  }
  return (
    compareCost(a, b, sortBy) ||
    a.activeMins - b.activeMins ||
    a.stationName.localeCompare(b.stationName) ||
    compareNumberAsc(a.walkSort, b.walkSort) ||
    a.stationId.localeCompare(b.stationId)
  );
}

/**
 * Score eligible candidates for Best match ranking using normalized commute,
 * rent, and (when present) residential crime rate. Lower score is better.
 */
function assignBestMatchScores(
  candidates: CandidateArea[],
  maxCutoffMins: number,
  weights: ShortlistWeights | undefined,
): void {
  let minRent = Number.POSITIVE_INFINITY;
  let maxRent = Number.NEGATIVE_INFINITY;
  let minCrime = Number.POSITIVE_INFINITY;
  let maxCrime = Number.NEGATIVE_INFINITY;

  for (const candidate of candidates) {
    if (candidate.rentGbp > 0) {
      if (candidate.rentGbp < minRent) minRent = candidate.rentGbp;
      if (candidate.rentGbp > maxRent) maxRent = candidate.rentGbp;
    }
    if (candidate.crimeRatePer1k > 0) {
      if (candidate.crimeRatePer1k < minCrime) {
        minCrime = candidate.crimeRatePer1k;
      }
      if (candidate.crimeRatePer1k > maxCrime) {
        maxCrime = candidate.crimeRatePer1k;
      }
    }
  }

  const hasCrimeValues = minCrime <= maxCrime;
  const effectiveWeights = resolveEffectiveShortlistWeights(
    weights,
    hasCrimeValues,
  );
  const cutoffDenom = Math.max(1, maxCutoffMins);
  const rentSpan = maxRent - minRent;
  const crimeSpan = maxCrime - minCrime;

  for (const candidate of candidates) {
    const commuteNorm = Math.min(
      1,
      Math.max(0, candidate.activeMins / cutoffDenom),
    );
    const rentNorm =
      candidate.rentGbp > 0
        ? rentSpan === 0
          ? 0
          : (candidate.rentGbp - minRent) / rentSpan
        : MISSING_RENT_PENALTY;

    if (hasCrimeValues) {
      const crimeNorm =
        candidate.crimeRatePer1k > 0
          ? crimeSpan === 0
            ? 0
            : (candidate.crimeRatePer1k - minCrime) / crimeSpan
          : MISSING_CRIME_NEUTRAL;
      candidate.bestScore =
        effectiveWeights.commute * commuteNorm +
        effectiveWeights.rent * rentNorm +
        effectiveWeights.crime * crimeNorm;
    } else {
      candidate.bestScore =
        effectiveWeights.commute * commuteNorm +
        effectiveWeights.rent * rentNorm;
    }
  }
}

/**
 * Aggregate reachable cells by station and rank the best matching areas.
 *
 * Groups cells by routed bestStationId when available, falling back to
 * nearestStationId for approximate station labels when routing only resolves
 * the station per inspected hex or when a cell walks directly to work.
 */
export function buildTopAreasShortlist(
  cells: readonly HexCommuteCell[],
  options: BuildTopAreasShortlistOptions,
): ShortlistArea[] {
  const limit = options.limit ?? DEFAULT_LIMIT;
  if (limit <= 0 || cells.length === 0) {
    return [];
  }

  const rentBedrooms = options.rentBedrooms ?? DEFAULT_RENT_BEDROOM_BAND;
  const sortBy = options.sortBy ?? "rent";
  const maxRentGbp = options.maxRentGbp;
  const maxCrimePer1k = options.maxCrimePer1k ?? null;
  const hasCrime = options.hasCrime ?? true;

  const eligible: CandidateArea[] = [];

  for (const cell of cells) {
    const activeMins = getModeMinutes(cell, options.mode);
    if (activeMins === null || activeMins > options.maxCutoffMins) {
      continue;
    }

    const routedId = cell.bestStationId?.trim();
    const routedName = cell.bestStationName?.trim();
    const hasRoutedStation = Boolean(routedId && routedName);

    const nearestId = cell.nearestStationId?.trim();
    const nearestName = cell.nearestStationName?.trim();
    const hasNearestStation = Boolean(nearestId && nearestName);

    if (!hasRoutedStation && !hasNearestStation) {
      continue;
    }

    const stationId = hasRoutedStation ? routedId! : nearestId!;
    const stationName = hasRoutedStation ? routedName! : nearestName!;
    const isApproximateStation = !hasRoutedStation;

    const rentGbp = getRentForBand(cell, rentBedrooms);
    if (maxRentGbp !== null && (rentGbp <= 0 || rentGbp > maxRentGbp)) {
      continue;
    }

    if (!isWithinCrimeLimit(cell.crimeRatePer1k, maxCrimePer1k, hasCrime)) {
      continue;
    }

    if (options.allowedAreas?.has(cell.h3Index) === false) {
      continue;
    }

    const totalGbp = options.areaTotals?.get(cell.h3Index);
    if (sortBy === "total" && totalGbp === undefined) {
      continue;
    }

    const rawCrime = hasCrime ? (cell.crimeRatePer1k ?? 0) : 0;
    const crimeRatePer1k =
      Number.isFinite(rawCrime) && rawCrime > 0 ? rawCrime : 0;

    const walkMins =
      !isApproximateStation &&
      cell.walkMins !== undefined &&
      cell.walkMins <= activeMins
        ? cell.walkMins
        : null;
    const accessMode: ResolvedAccessMode | null =
      walkMins === null
        ? null
        : (cell.accessMode ?? "walk");

    eligible.push({
      hexId: cell.h3Index,
      stationId,
      stationName,
      isApproximateStation,
      activeMins,
      walkMins,
      accessMode,
      walkSort: walkMins ?? Number.POSITIVE_INFINITY,
      rentGbp,
      ...(totalGbp === undefined
        ? {}
        : { totalGbp, upTo: options.upTo?.has(cell.h3Index) }),
      crimeRatePer1k,
      bestScore: 0,
    });
  }

  if (eligible.length === 0) {
    return [];
  }

  if (sortBy === "best") {
    assignBestMatchScores(eligible, options.maxCutoffMins, options.weights);
  }

  const bestByStation = new Map<string, CandidateArea>();
  for (const candidate of eligible) {
    const existing = bestByStation.get(candidate.stationId);
    if (!existing || compareWithinStation(candidate, existing, sortBy) < 0) {
      bestByStation.set(candidate.stationId, candidate);
    }
  }

  const ranked = [...bestByStation.values()]
    .sort((a, b) => compareAcrossStations(a, b, sortBy))
    .slice(0, limit);

  return ranked.map((item) => {
    const [lat, lon] = cellToLatLng(item.hexId);
    return {
      hexId: item.hexId,
      stationId: item.stationId,
      stationName: item.stationName,
      isApproximateStation: item.isApproximateStation,
      activeMins: item.activeMins,
      walkMins: item.walkMins,
      accessMode: item.accessMode,
      rentGbp: item.rentGbp,
      ...(item.totalGbp === undefined
        ? {}
        : { totalGbp: item.totalGbp, upTo: item.upTo }),
      crimeRatePer1k: item.crimeRatePer1k,
      lat,
      lon,
    };
  });
}

/**
 * Return whether areas match every other filter, but none has a known total.
 * Relaxing the total cost limit would not help then.
 */
function onlyTotalsMissing(
  { cells, areaTotals, findAreasIgnoringTotal }: ShortlistPanelViewState,
  options: BuildTopAreasShortlistOptions,
): boolean {
  if (!areaTotals || !findAreasIgnoringTotal) return false;
  const allowedAreas = findAreasIgnoringTotal();
  const anyMatch = (candidates: readonly HexCommuteCell[]) =>
    buildTopAreasShortlist(candidates, {
      ...options,
      allowedAreas,
      sortBy: "rent",
    }).length > 0;
  return (
    anyMatch(cells) &&
    !anyMatch(cells.filter(({ h3Index }) => areaTotals.has(h3Index)))
  );
}

/**
 * Collapsible floating shortlist drawer highlighting the best-matching,
 * cheapest, or fastest reachable station neighbourhoods, or those with the
 * lowest total cost, under the active filters.
 */
export class ShortlistPanel {
  private readonly root: HTMLElement;
  private readonly handlers: ShortlistPanelHandlers;
  private readonly toggleBtn: HTMLButtonElement;
  private readonly toggleLabelEl: HTMLSpanElement;
  private readonly toggleChevronEl: HTMLSpanElement;
  private readonly drawerEl: HTMLElement;
  private readonly subtitleEl: HTMLParagraphElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly sortBestBtn: HTMLButtonElement;
  private readonly sortCheapestBtn: HTMLButtonElement;
  private readonly sortFastestBtn: HTMLButtonElement;
  private readonly sortTotalBtn: HTMLButtonElement;
  private readonly weightsSection: HTMLDivElement;
  private readonly weightPresetButtons = new Map<
    ShortlistWeightPresetId,
    HTMLButtonElement
  >();
  private readonly tuneWeightsBtn: HTMLButtonElement;
  private readonly weightsSlidersEl: HTMLDivElement;
  private readonly commuteWeightSlider: HTMLInputElement;
  private readonly commuteWeightValueEl: HTMLSpanElement;
  private readonly rentWeightSlider: HTMLInputElement;
  private readonly rentWeightValueEl: HTMLSpanElement;
  private readonly crimeWeightRow: HTMLDivElement;
  private readonly crimeWeightSlider: HTMLInputElement;
  private readonly crimeWeightValueEl: HTMLSpanElement;
  private readonly crimeFilterRow: HTMLDivElement;
  private readonly crimeFilterButtons = new Map<
    number | null,
    HTMLButtonElement
  >();
  private readonly listEl: HTMLOListElement;
  private readonly emptyEl: HTMLParagraphElement;
  private readonly footerEl: HTMLDivElement;
  private readonly exportCsvBtn: HTMLButtonElement;
  private readonly copyMdBtn: HTMLButtonElement;
  private readonly exportStatusEl: HTMLSpanElement;

  private expanded = false;
  private itemCount = 0;
  private lastItems: ShortlistArea[] = [];
  private sortBy: ShortlistSortBy = "rent";
  private weights: ShortlistWeights = DEFAULT_SHORTLIST_WEIGHTS;
  private tuneExpanded = false;
  private maxCrimePer1k: number | null = null;
  private view: ShortlistPanelViewState | null = null;
  private copyMdFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  private copyMdFeedbackSeq = 0;
  private readonly handleBar: HTMLButtonElement;
  private readonly sheetSwipe: SheetSwipeDismissHandle;

  private readonly onWindowKeyDown: (event: KeyboardEvent) => void;

  constructor(container: HTMLElement, handlers: ShortlistPanelHandlers) {
    this.root = container;
    this.handlers = handlers;
    this.root.className = "shortlist-panel";

    // Collapsed pill toggle button (first in DOM for logical keyboard focus).
    this.toggleBtn = document.createElement("button");
    this.toggleBtn.type = "button";
    this.toggleBtn.className = "shortlist-toggle";
    this.toggleBtn.setAttribute("aria-expanded", "false");
    this.toggleBtn.setAttribute("aria-controls", "shortlist-drawer");

    this.toggleLabelEl = document.createElement("span");
    this.toggleLabelEl.className = "shortlist-toggle__label";
    this.toggleLabelEl.textContent = "Top areas (0)";

    this.toggleChevronEl = document.createElement("span");
    this.toggleChevronEl.className = "shortlist-toggle__chevron";
    this.toggleChevronEl.setAttribute("aria-hidden", "true");
    this.toggleChevronEl.textContent = "\u25b4";

    this.toggleBtn.append(this.toggleLabelEl, this.toggleChevronEl);
    this.toggleBtn.addEventListener("click", () => {
      if (this.expanded) {
        this.collapse();
      } else {
        this.expand();
      }
    });

    // Expandable shortlist card.
    this.drawerEl = document.createElement("section");
    this.drawerEl.id = "shortlist-drawer";
    this.drawerEl.className = "shortlist-drawer";
    this.drawerEl.setAttribute("aria-label", "Top areas");
    this.drawerEl.hidden = true;

    this.handleBar = createSheetHandle("sheet-handle shortlist-drawer__handle");

    const header = document.createElement("header");
    header.className = "shortlist-drawer__header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "shortlist-drawer__heading";

    const title = document.createElement("h2");
    title.className = "shortlist-drawer__title";
    title.textContent = "Top areas";
    explain(title, notes.best);

    this.subtitleEl = document.createElement("p");
    this.subtitleEl.className = "shortlist-drawer__subtitle";

    titleWrap.append(title, this.subtitleEl);

    this.closeBtn = document.createElement("button");
    this.closeBtn.type = "button";
    this.closeBtn.className = "shortlist-drawer__close";
    this.closeBtn.setAttribute("aria-label", "Close top areas");
    this.closeBtn.textContent = "\u00d7";
    this.closeBtn.addEventListener("click", () => {
      this.collapse(true);
    });

    header.append(titleWrap, this.closeBtn);

    const sortGroup = document.createElement("div");
    sortGroup.className = "shortlist-sort";
    sortGroup.setAttribute("role", "group");
    sortGroup.setAttribute("aria-label", "Sort top areas by");

    this.sortBestBtn = document.createElement("button");
    this.sortBestBtn.type = "button";
    this.sortBestBtn.className = "shortlist-sort__btn";
    this.sortBestBtn.dataset.shortlistSort = "best";
    this.sortBestBtn.textContent = "Best match";
    this.sortBestBtn.setAttribute("aria-pressed", "false");
    this.sortBestBtn.addEventListener("click", () => this.setSortBy("best"));

    this.sortCheapestBtn = document.createElement("button");
    this.sortCheapestBtn.type = "button";
    this.sortCheapestBtn.className = "shortlist-sort__btn is-active";
    this.sortCheapestBtn.dataset.shortlistSort = "rent";
    this.sortCheapestBtn.textContent = "Cheapest";
    this.sortCheapestBtn.setAttribute("aria-pressed", "true");
    this.sortCheapestBtn.addEventListener("click", () =>
      this.setSortBy("rent"),
    );

    this.sortFastestBtn = document.createElement("button");
    this.sortFastestBtn.type = "button";
    this.sortFastestBtn.className = "shortlist-sort__btn";
    this.sortFastestBtn.dataset.shortlistSort = "commute";
    this.sortFastestBtn.textContent = "Fastest";
    this.sortFastestBtn.setAttribute("aria-pressed", "false");
    this.sortFastestBtn.addEventListener("click", () =>
      this.setSortBy("commute"),
    );

    this.sortTotalBtn = document.createElement("button");
    this.sortTotalBtn.type = "button";
    this.sortTotalBtn.className = "shortlist-sort__btn";
    this.sortTotalBtn.dataset.shortlistSort = "total";
    this.sortTotalBtn.textContent = "Total cost";
    this.sortTotalBtn.setAttribute("aria-pressed", "false");
    this.sortTotalBtn.addEventListener("click", () => this.setSortBy("total"));

    sortGroup.append(
      this.sortBestBtn,
      this.sortCheapestBtn,
      this.sortFastestBtn,
      this.sortTotalBtn,
    );

    // Best match weight presets and collapsible fine-tune sliders (shown only for Best match).
    this.weightsSection = document.createElement("div");
    this.weightsSection.className = "shortlist-weights";
    this.weightsSection.hidden = true;

    const weightsBar = document.createElement("div");
    weightsBar.className = "shortlist-weights__bar";

    const presetsGroup = document.createElement("div");
    presetsGroup.className = "shortlist-weights__presets";
    presetsGroup.setAttribute("role", "group");
    presetsGroup.setAttribute("aria-label", "Best match weight presets");

    for (const preset of SHORTLIST_WEIGHT_PRESETS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className =
        preset.id === "balanced"
          ? "shortlist-weights__preset is-active"
          : "shortlist-weights__preset";
      btn.dataset.weightPreset = preset.id;
      btn.textContent = preset.label;
      btn.setAttribute("aria-pressed", String(preset.id === "balanced"));
      btn.addEventListener("click", () => {
        this.setWeights(preset.weights);
      });
      this.weightPresetButtons.set(preset.id, btn);
      presetsGroup.appendChild(btn);
    }

    this.tuneWeightsBtn = document.createElement("button");
    this.tuneWeightsBtn.type = "button";
    this.tuneWeightsBtn.className = "shortlist-weights__tune";
    this.tuneWeightsBtn.textContent = "Tune";
    this.tuneWeightsBtn.setAttribute("aria-expanded", "false");
    this.tuneWeightsBtn.setAttribute("aria-controls", "shortlist-weights-sliders");
    this.tuneWeightsBtn.addEventListener("click", () => {
      this.tuneExpanded = !this.tuneExpanded;
      this.syncWeightsControls();
    });

    weightsBar.append(presetsGroup, this.tuneWeightsBtn);

    this.weightsSlidersEl = document.createElement("div");
    this.weightsSlidersEl.id = "shortlist-weights-sliders";
    this.weightsSlidersEl.className = "shortlist-weights__sliders";
    this.weightsSlidersEl.hidden = true;

    const makeWeightSliderRow = (
      key: "commute" | "rent" | "crime",
      labelText: string,
      inputId: string,
    ): {
      row: HTMLDivElement;
      slider: HTMLInputElement;
      valueEl: HTMLSpanElement;
    } => {
      const row = document.createElement("div");
      row.className = "shortlist-weight-row";

      const label = document.createElement("label");
      label.className = "shortlist-weight-row__label";
      label.htmlFor = inputId;
      label.textContent = labelText;

      const slider = document.createElement("input");
      slider.id = inputId;
      slider.type = "range";
      slider.min = "0";
      slider.max = "100";
      slider.step = "5";
      slider.className = "shortlist-weight-row__slider";
      slider.dataset.weightSlider = key;
      slider.setAttribute("aria-label", `${labelText} weight`);
      slider.addEventListener("input", () => {
        const nextValue = Number(slider.value);
        this.setWeights({
          ...this.weights,
          [key]: nextValue,
        });
      });

      const valueEl = document.createElement("span");
      valueEl.className = "shortlist-weight-row__value";

      row.append(label, slider, valueEl);
      return { row, slider, valueEl };
    };

    const commuteRow = makeWeightSliderRow(
      "commute",
      "Commute",
      "shortlist-weight-commute",
    );
    this.commuteWeightSlider = commuteRow.slider;
    this.commuteWeightValueEl = commuteRow.valueEl;

    const rentRow = makeWeightSliderRow("rent", "Rent", "shortlist-weight-rent");
    this.rentWeightSlider = rentRow.slider;
    this.rentWeightValueEl = rentRow.valueEl;

    const crimeRow = makeWeightSliderRow(
      "crime",
      "Crime",
      "shortlist-weight-crime",
    );
    this.crimeWeightRow = crimeRow.row;
    this.crimeWeightSlider = crimeRow.slider;
    this.crimeWeightValueEl = crimeRow.valueEl;

    this.weightsSlidersEl.append(commuteRow.row, rentRow.row, crimeRow.row);
    this.weightsSection.append(weightsBar, this.weightsSlidersEl);

    // Compact 1-line Max crime segmented filter row inside the drawer.
    this.crimeFilterRow = document.createElement("div");
    this.crimeFilterRow.className = "shortlist-crime-filter";

    const crimeFilterLabel = document.createElement("span");
    crimeFilterLabel.className = "shortlist-crime-filter__label";
    crimeFilterLabel.textContent = "Max crime";
    explain(crimeFilterLabel, notes.crime);

    const crimeFilterGroup = document.createElement("div");
    crimeFilterGroup.className = "shortlist-crime-filter__group";
    crimeFilterGroup.setAttribute("role", "group");
    crimeFilterGroup.setAttribute(
      "aria-label",
      "Max residential crime rate per 1,000 residents",
    );

    const crimeChoices: ReadonlyArray<readonly [number | null, string]> = [
      [null, "Any"],
      ...MAX_CRIME_FILTER_OPTIONS.map(
        (cap) => [cap, `\u2264${cap}`] as const,
      ),
    ];
    for (const [cap, label] of crimeChoices) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className =
        cap === null
          ? "shortlist-crime-filter__btn is-active"
          : "shortlist-crime-filter__btn";
      btn.dataset.maxCrime = cap === null ? "any" : String(cap);
      btn.textContent = label;
      btn.setAttribute("aria-pressed", String(cap === null));
      btn.addEventListener("click", () => this.setMaxCrimePer1k(cap));
      this.crimeFilterButtons.set(cap, btn);
      crimeFilterGroup.appendChild(btn);
    }

    this.crimeFilterRow.append(crimeFilterLabel, crimeFilterGroup);

    this.listEl = document.createElement("ol");
    this.listEl.className = "shortlist-list";

    this.emptyEl = document.createElement("p");
    this.emptyEl.className = "shortlist-empty";
    this.emptyEl.hidden = true;

    this.footerEl = document.createElement("div");
    this.footerEl.className = "shortlist-drawer__footer";

    this.exportCsvBtn = document.createElement("button");
    this.exportCsvBtn.type = "button";
    this.exportCsvBtn.className = "shortlist-export-btn";
    this.exportCsvBtn.dataset.shortlistExport = "csv";
    this.exportCsvBtn.textContent = "Export CSV";
    this.exportCsvBtn.disabled = true;
    this.exportCsvBtn.addEventListener("click", () => {
      this.handleExportCsv();
    });

    this.copyMdBtn = document.createElement("button");
    this.copyMdBtn.type = "button";
    this.copyMdBtn.className = "shortlist-export-btn";
    this.copyMdBtn.dataset.shortlistExport = "markdown";
    this.copyMdBtn.textContent = "Copy MD";
    this.copyMdBtn.disabled = true;
    this.copyMdBtn.addEventListener("click", () => {
      void this.handleCopyMarkdown();
    });

    this.exportStatusEl = document.createElement("span");
    this.exportStatusEl.className = "sr-only";
    this.exportStatusEl.setAttribute("role", "status");
    this.exportStatusEl.setAttribute("aria-live", "polite");

    this.footerEl.append(
      this.exportCsvBtn,
      this.copyMdBtn,
      this.exportStatusEl,
    );

    this.drawerEl.append(
      this.handleBar,
      header,
      sortGroup,
      this.weightsSection,
      this.crimeFilterRow,
      this.listEl,
      this.emptyEl,
      this.footerEl,
    );
    this.root.replaceChildren(this.toggleBtn, this.drawerEl);

    this.sheetSwipe = attachSheetSwipeDismiss({
      sheetEl: this.drawerEl,
      handleEl: this.handleBar,
      headerSelector: ".shortlist-drawer__handle, .shortlist-drawer__header",
      isActive: () =>
        this.expanded &&
        !this.root.hidden &&
        !this.drawerEl.hidden,
      onDismiss: () => {
        const active = document.activeElement;
        this.collapse(active instanceof Node && this.root.contains(active));
      },
    });

    // Close an expanded drawer on Escape without clobbering unrelated window
    // Escape handlers (inspector or map-pick mode). Ignore Escape if the
    // drawer is hidden via attribute or media query.
    this.onWindowKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        this.expanded &&
        !this.root.hidden &&
        !this.drawerEl.hidden &&
        getComputedStyle(this.root).display !== "none" &&
        getComputedStyle(this.drawerEl).display !== "none"
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const focusInside =
          document.activeElement instanceof Node &&
          this.root.contains(document.activeElement);
        this.collapse(focusInside);
      }
    };
    window.addEventListener("keydown", this.onWindowKeyDown);
  }

  public update(view: ShortlistPanelViewState): void {
    this.view = view;
    if (view.sortBy !== undefined) {
      this.sortBy = view.sortBy;
      this.syncSortButtons();
    }
    if (view.weights !== undefined) {
      this.weights = sanitizeShortlistWeights(view.weights);
    }
    if (view.maxCrimePer1k !== undefined) {
      this.maxCrimePer1k = view.maxCrimePer1k;
      this.syncCrimeFilterButtons();
    }
    const hasCrime = view.hasCrime ?? true;
    this.crimeFilterRow.hidden = !hasCrime;
    this.syncWeightsControls();

    this.sortTotalBtn.disabled = Boolean(view.totalsUnavailable);
    this.sortTotalBtn.title = view.totalsUnavailable ? NO_TOTALS_TITLE : "";

    const mapPickActive = Boolean(view.mapPickActive);
    if (mapPickActive && this.expanded) {
      this.collapse(false);
    }
    this.root.hidden = mapPickActive;
    this.root.classList.toggle(
      "shortlist-panel--inspector-open",
      view.inspectorOpen,
    );
    this.recomputeAndRender();
  }

  public isExpanded(): boolean {
    return this.expanded;
  }

  public getItemCount(): number {
    return this.itemCount;
  }

  public expand(): void {
    if (this.expanded) {
      return;
    }
    this.expanded = true;
    this.syncExpandedState();
    this.handlers.onExpandChange?.(true);
  }

  public collapse(restoreFocus = false): void {
    this.sheetSwipe.reset();
    if (!this.expanded) {
      return;
    }
    this.expanded = false;
    this.syncExpandedState();
    this.handlers.onExpandChange?.(false);
    if (restoreFocus && !this.root.hidden) {
      if (!this.handlers.onRestoreFocus?.()) {
        this.toggleBtn.focus();
      }
    }
  }

  public reset(): void {
    this.sortBy = "rent";
    this.weights = DEFAULT_SHORTLIST_WEIGHTS;
    this.tuneExpanded = false;
    this.maxCrimePer1k = null;
    this.syncSortButtons();
    this.syncWeightsControls();
    this.syncCrimeFilterButtons();
    this.collapse(false);
    if (this.view) {
      this.recomputeAndRender();
    }
  }

  public dispose(): void {
    this.copyMdFeedbackSeq += 1;
    this.clearCopyMdFeedbackTimer();
    this.sheetSwipe.destroy();
    window.removeEventListener("keydown", this.onWindowKeyDown);
  }

  private clearCopyMdFeedbackTimer(): void {
    if (this.copyMdFeedbackTimer !== null) {
      clearTimeout(this.copyMdFeedbackTimer);
      this.copyMdFeedbackTimer = null;
    }
  }

  private setCopyMdFeedback(mode: "idle" | "copied" | "error"): void {
    this.copyMdBtn.classList.toggle("is-copied", mode === "copied");
    this.copyMdBtn.classList.toggle("is-error", mode === "error");
    if (mode === "copied") {
      this.copyMdBtn.textContent = "Copied";
      this.exportStatusEl.textContent = "Shortlist copied as Markdown.";
    } else if (mode === "error") {
      this.copyMdBtn.textContent = "Copy failed";
      this.exportStatusEl.textContent = "Could not copy shortlist to clipboard.";
    } else {
      this.copyMdBtn.textContent = "Copy MD";
      this.exportStatusEl.textContent = "";
    }
  }

  private buildExportContext(): ShortlistExportContext {
    const view = this.view;
    if (!view) {
      return {};
    }
    const hasCrime = view.hasCrime ?? true;
    const sortLabel =
      this.sortBy === "best"
        ? "Best match"
        : this.sortBy === "commute"
          ? "Fastest"
          : this.sortBy === "total"
            ? "Total cost"
            : "Cheapest";
    return {
      workplaceLabel: view.workplaceLabel,
      secondWorkplaceLabel: view.coupleMode
        ? view.secondWorkplaceLabel
        : undefined,
      modeLabel: formatFullReliabilityLabel(view.mode),
      rentBedroomsLabel: formatRentBedroomShortLabel(view.rentBedrooms),
      sortLabel,
      officeDays: view.officeDays,
      railcard: view.railcard,
      parkingGbp: view.parkingGbp,
      maxCutoffMins: view.maxCutoffMins,
      maxChanges: view.maxChanges,
      maxRentGbp: view.maxRentGbp,
      maxCrimePer1k: hasCrime ? this.maxCrimePer1k : null,
      hasCrime,
      areaLimitsLabel: view.areaLimitsLabel,
    };
  }

  private handleExportCsv(): void {
    if (this.lastItems.length === 0) {
      return;
    }
    const context = this.buildExportContext();
    const csv = formatShortlistCsv(this.lastItems, context);
    const filename = buildExportFilename(
      "london-commute-top-areas",
      context.workplaceLabel,
    );
    downloadTextFile(csv, filename, "text/csv;charset=utf-8");
  }

  private async handleCopyMarkdown(): Promise<void> {
    if (this.lastItems.length === 0) {
      return;
    }
    this.clearCopyMdFeedbackTimer();
    const seq = ++this.copyMdFeedbackSeq;
    const context = this.buildExportContext();
    const markdown = formatShortlistMarkdown(this.lastItems, context);
    const copied = await copyTextToClipboard(markdown);
    if (seq !== this.copyMdFeedbackSeq || !this.root.isConnected) {
      return;
    }
    this.setCopyMdFeedback(copied ? "copied" : "error");
    this.copyMdFeedbackTimer = setTimeout(() => {
      this.copyMdFeedbackTimer = null;
      if (seq !== this.copyMdFeedbackSeq || !this.root.isConnected) {
        return;
      }
      this.setCopyMdFeedback("idle");
    }, 2000);
  }

  private setSortBy(next: ShortlistSortBy): void {
    if (this.sortBy === next) {
      return;
    }
    if (this.handlers.onSortChange) {
      this.handlers.onSortChange(next);
      return;
    }
    this.sortBy = next;
    this.syncSortButtons();
    this.syncWeightsControls();
    this.recomputeAndRender();
  }

  private setWeights(next: ShortlistWeights): void {
    const sanitized = sanitizeShortlistWeights(next);
    if (areShortlistWeightsEqual(this.weights, sanitized)) {
      return;
    }
    if (this.handlers.onWeightsChange) {
      this.handlers.onWeightsChange(sanitized);
      return;
    }
    this.weights = sanitized;
    this.syncWeightsControls();
    this.recomputeAndRender();
  }

  private syncWeightsControls(): void {
    const hasCrime = this.view?.hasCrime ?? true;
    const isBest = this.sortBy === "best";
    this.weightsSection.hidden = !isBest;

    const activePresetId = getShortlistWeightPresetId(this.weights);
    for (const [presetId, btn] of this.weightPresetButtons.entries()) {
      const hidden = presetId === "safety" && !hasCrime;
      btn.hidden = hidden;
      btn.disabled = hidden;
      const active = !hidden && activePresetId === presetId;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    }

    const isCustom = activePresetId === null;
    this.tuneWeightsBtn.classList.toggle("is-active", this.tuneExpanded);
    this.tuneWeightsBtn.classList.toggle("is-custom", isCustom);
    this.tuneWeightsBtn.setAttribute("aria-expanded", String(this.tuneExpanded));
    this.weightsSlidersEl.hidden = !isBest || !this.tuneExpanded;

    this.crimeWeightRow.hidden = !hasCrime;
    this.commuteWeightSlider.value = String(this.weights.commute);
    this.rentWeightSlider.value = String(this.weights.rent);
    this.crimeWeightSlider.value = String(this.weights.crime);

    const effective = resolveEffectiveShortlistWeights(this.weights, hasCrime);
    this.commuteWeightValueEl.textContent = `${Math.round(effective.commute * 100)}%`;
    this.rentWeightValueEl.textContent = `${Math.round(effective.rent * 100)}%`;
    this.crimeWeightValueEl.textContent = `${Math.round(effective.crime * 100)}%`;
  }

  private setMaxCrimePer1k(next: number | null): void {
    if (this.maxCrimePer1k === next) {
      return;
    }
    if (this.handlers.onMaxCrimeChange) {
      this.handlers.onMaxCrimeChange(next);
      return;
    }
    this.maxCrimePer1k = next;
    this.syncCrimeFilterButtons();
    this.recomputeAndRender();
  }

  private syncSortButtons(): void {
    const isBest = this.sortBy === "best";
    const isCheapest = this.sortBy === "rent";
    const isFastest = this.sortBy === "commute";
    this.sortBestBtn.classList.toggle("is-active", isBest);
    this.sortBestBtn.setAttribute("aria-pressed", String(isBest));
    this.sortCheapestBtn.classList.toggle("is-active", isCheapest);
    this.sortCheapestBtn.setAttribute("aria-pressed", String(isCheapest));
    this.sortFastestBtn.classList.toggle("is-active", isFastest);
    this.sortFastestBtn.setAttribute("aria-pressed", String(isFastest));
    const isTotal = this.sortBy === "total";
    this.sortTotalBtn.classList.toggle("is-active", isTotal);
    this.sortTotalBtn.setAttribute("aria-pressed", String(isTotal));
  }

  private syncCrimeFilterButtons(): void {
    for (const [cap, btn] of this.crimeFilterButtons.entries()) {
      const active = this.maxCrimePer1k === cap;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    }
  }

  private syncExpandedState(): void {
    this.root.classList.toggle("shortlist-panel--expanded", this.expanded);
    this.drawerEl.hidden = !this.expanded;
    this.toggleBtn.setAttribute("aria-expanded", String(this.expanded));
    this.toggleChevronEl.textContent = this.expanded ? "\u25be" : "\u25b4";
  }

  private recomputeAndRender(): void {
    if (!this.view) {
      return;
    }

    const hasCrime = this.view.hasCrime ?? true;
    const activeMaxCrime = hasCrime ? this.maxCrimePer1k : null;

    const options: BuildTopAreasShortlistOptions = {
      mode: this.view.mode,
      maxCutoffMins: this.view.maxCutoffMins,
      maxRentGbp: this.view.maxRentGbp,
      rentBedrooms: this.view.rentBedrooms,
      maxCrimePer1k: activeMaxCrime,
      hasCrime,
      allowedAreas: this.view.allowedAreas,
      areaTotals: this.view.areaTotals,
      upTo: this.view.upTo,
      sortBy: this.sortBy,
      weights: this.weights,
    };
    const items = buildTopAreasShortlist(this.view.cells, options);
    this.itemCount = items.length;
    this.lastItems = items;
    const hasItems = items.length > 0;
    this.exportCsvBtn.disabled = !hasItems;
    this.copyMdBtn.disabled = !hasItems;

    this.toggleLabelEl.textContent =
      this.view.loading && items.length === 0
        ? "Top areas"
        : `Top areas (${items.length})`;

    const parts: string[] = [
      formatRentBedroomShortLabel(this.view.rentBedrooms),
      `\u2264${this.view.maxCutoffMins}m`,
    ];
    if (this.view.maxChanges !== null) {
      parts.push(formatMaxChanges(this.view.maxChanges));
    }
    if (this.view.maxRentGbp !== null) {
      parts.push(`\u2264\u00a3${this.view.maxRentGbp.toLocaleString("en-GB")}/mo`);
    }
    if (activeMaxCrime !== null) {
      parts.push(`\u2264${activeMaxCrime}/1k`);
    }
    if (this.view.coupleMode) {
      parts.push("Both pins");
    }
    if (this.view.areaLimitsLabel) {
      parts.push(this.view.areaLimitsLabel);
    }
    this.subtitleEl.textContent = parts.join(" \u00b7 ");

    this.listEl.replaceChildren();

    if (items.length === 0) {
      this.listEl.hidden = true;
      this.emptyEl.hidden = false;
      this.emptyEl.textContent = this.view.loading
        ? "Updating reachable areas..."
        : onlyTotalsMissing(this.view, options)
          ? "Total cost isn't known for any area that matches your filters."
          : this.view.areaLimitsLabel
            ? "No areas match all your filters. Try relaxing one."
            : activeMaxCrime !== null
              ? "No areas match the active commute, rent, and crime filters."
              : "No station areas match your current commute and rent filters.";
      return;
    }

    this.listEl.hidden = false;
    this.emptyEl.hidden = true;

    const fragment = document.createDocumentFragment();
    items.forEach((area, index) => {
      const itemEl = document.createElement("li");
      itemEl.className = "shortlist-item";

      const rowBtn = document.createElement("button");
      rowBtn.type = "button";
      rowBtn.className = "shortlist-row";
      if (this.view?.selectedHexId === area.hexId) {
        rowBtn.classList.add("is-selected");
      }

      const rankEl = document.createElement("span");
      rankEl.className = "shortlist-row__rank";
      rankEl.textContent = String(index + 1);

      const mainEl = document.createElement("span");
      mainEl.className = "shortlist-row__main";

      const nameEl = document.createElement("span");
      nameEl.className = "shortlist-row__station";
      nameEl.textContent = area.isApproximateStation
        ? `Near ${tidyAreaName(area.stationName)}`
        : tidyAreaName(area.stationName);

      const metaEl = document.createElement("span");
      metaEl.className = "shortlist-row__meta";

      const commuteEl = document.createElement("span");
      commuteEl.className =
        this.sortBy === "commute"
          ? "shortlist-row__commute is-primary"
          : "shortlist-row__commute";
      commuteEl.textContent = `${area.activeMins}m`;

      metaEl.append(commuteEl);
      if (area.walkMins !== null) {
        const sepEl = document.createElement("span");
        sepEl.textContent = " \u00b7 ";

        const walkEl = document.createElement("span");
        walkEl.className = "shortlist-row__walk";
        walkEl.textContent = `${area.walkMins}m ${area.accessMode ?? "walk"}`;

        metaEl.append(sepEl, walkEl);
      }
      if (area.crimeRatePer1k > 0) {
        const crimeSepEl = document.createElement("span");
        crimeSepEl.textContent = " \u00b7 ";

        const crimeEl = document.createElement("span");
        crimeEl.className = "shortlist-row__crime";
        crimeEl.textContent = `${Math.max(1, Math.round(area.crimeRatePer1k))}/1k`;

        metaEl.append(crimeSepEl, crimeEl);
      }
      mainEl.append(nameEl, metaEl);

      const rentEl = document.createElement("span");
      rentEl.className =
        area.rentGbp <= 0
          ? "shortlist-row__rent is-missing"
          : this.sortBy === "rent"
            ? "shortlist-row__rent is-primary"
            : "shortlist-row__rent";
      rentEl.textContent = formatHousing(area.rentGbp, "/mo");

      const costEl = document.createElement("span");
      costEl.className = "shortlist-row__cost";
      costEl.append(rentEl);
      if (area.totalGbp !== undefined) {
        const totalEl = document.createElement("span");
        totalEl.className =
          this.sortBy === "total"
            ? "shortlist-row__total is-primary"
            : "shortlist-row__total";
        totalEl.textContent = `${area.upTo ? "Up to " : ""}\u00a3${area.totalGbp.toLocaleString("en-GB")} total`;
        costEl.append(totalEl);
      }

      rowBtn.append(rankEl, mainEl, costEl);
      rowBtn.addEventListener("click", () => {
        this.collapse(true);
        this.handlers.onSelectArea(area);
      });

      itemEl.appendChild(rowBtn);
      fragment.appendChild(itemEl);
    });

    this.listEl.appendChild(fragment);
  }
}
