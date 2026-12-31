/** Pick the best area around each station, and rank those. */
import { cellToLatLng } from "h3-js";
import { isWithinCrimeLimit } from "../../map/hexLayer";
import type { WhatMattersRanking } from "../../map/whatMatters";
import {
  DEFAULT_RENT_BEDROOM_BAND,
  getModeMinutes,
  getRentForBand,
  type HexCommuteCell,
  type ReliabilityMode,
  type RentBedroomBand,
  type ResolvedAccessMode,
} from "../../worker/types";
import {
  resolveEffectiveShortlistWeights,
  type ShortlistWeights,
} from "./weights";

/** Name each way to rank areas, in the order that people see them. */
export const SORT_LABELS = {
  best: "Best match",
  rent: "Cheapest",
  commute: "Fastest",
  total: "Total cost",
} as const;

export type ShortlistSortBy = keyof typeof SORT_LABELS;

export const SORT_CHOICES = Object.keys(
  SORT_LABELS,
) as readonly ShortlistSortBy[];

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
  /** What else Best match counts, or null for nothing. */
  readonly whatMatters?: WhatMattersRanking | null;
  readonly limit?: number;
  readonly allowedAreas?: ReadonlySet<string> | null;
  /** Monthly total by area where known, or null until worked out. */
  readonly areaTotals?: ReadonlyMap<string, number> | null;
  readonly upTo?: ReadonlySet<string>;
}

interface CandidateArea extends Omit<ShortlistArea, "lat" | "lon"> {
  readonly walkSort: number;
  bestScore: number;
}

const DEFAULT_LIMIT = 8;
const MISSING_RENT_PENALTY = 0.75;
const MISSING_CRIME_NEUTRAL = 0.5;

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
    if (options.whatMatters) {
      const { blend } = options.whatMatters;
      for (const area of eligible) {
        area.bestScore = blend(area.bestScore, area.hexId);
      }
    }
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
