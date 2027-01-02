/**
 * Compute and cache commute, rent and monthly total percentiles across the
 * current map, so Area Details can show a colour-coded dot in O(log N) time.
 */
import {
  getModeMinutes,
  getRentForBand,
  type HexCommuteCell,
  type ReliabilityMode,
  type RentBedroomBand,
} from "../../worker/types";

/** Require enough areas on the map before showing a relative rank dot. */
export const MIN_PERCENTILE_SAMPLE = 5;

/** Five rank bands from best (1, green/teal) to worst (5, coral/red). */
export type PercentileBand = 1 | 2 | 3 | 4 | 5;

/**
 * Colour scale from green/teal (faster/cheaper) through amber to coral/red
 * (slower/pricier), tuned to match the map palette and stay crisp on white.
 */
export const PERCENTILE_DOT_COLOURS: readonly [
  string,
  string,
  string,
  string,
  string,
] = ["#0b6e6e", "#2fa880", "#d98a12", "#df6520", "#c44536"];

export interface PercentileDotInfo {
  /** Share of areas strictly slower or pricier (0 to 99). */
  readonly betterPct: number;
  readonly band: PercentileBand;
  readonly color: string;
  readonly title: string;
}

type RentCacheKey = `${ReliabilityMode}:${RentBedroomBand}`;

interface CellDistributions {
  readonly commute: Partial<Record<ReliabilityMode, Uint16Array>>;
  readonly rent: Partial<Record<RentCacheKey, Uint32Array>>;
}

const distributionCache = new WeakMap<
  readonly HexCommuteCell[],
  CellDistributions
>();

const totalDistributionCache = new WeakMap<
  ReadonlyMap<string, number>,
  Uint32Array
>();

function getCache(cells: readonly HexCommuteCell[]): CellDistributions {
  let cached = distributionCache.get(cells);
  if (!cached) {
    cached = { commute: {}, rent: {} };
    distributionCache.set(cells, cached);
  }
  return cached;
}

function isReachable(cell: HexCommuteCell, mode: ReliabilityMode): boolean {
  const mins = getModeMinutes(cell, mode);
  return mins !== null && Number.isFinite(mins) && mins >= 0;
}

/** Return the sorted commute times (minutes) for all reachable cells. */
function getSortedCommutes(
  cells: readonly HexCommuteCell[],
  mode: ReliabilityMode,
): Uint16Array {
  const cache = getCache(cells);
  const existing = cache.commute[mode];
  if (existing) return existing;

  let count = 0;
  for (let i = 0; i < cells.length; i++) {
    if (isReachable(cells[i]!, mode)) count += 1;
  }
  const values = new Uint16Array(count);
  let idx = 0;
  for (let i = 0; i < cells.length; i++) {
    const mins = getModeMinutes(cells[i]!, mode);
    if (mins !== null && Number.isFinite(mins) && mins >= 0) {
      values[idx++] = Math.min(65535, Math.round(mins));
    }
  }
  values.sort();
  cache.commute[mode] = values;
  return values;
}

/** Return the sorted positive monthly rents for reachable cells in a mode and band. */
function getSortedRents(
  cells: readonly HexCommuteCell[],
  mode: ReliabilityMode,
  band: RentBedroomBand,
): Uint32Array {
  const cache = getCache(cells);
  const key: RentCacheKey = `${mode}:${band}`;
  const existing = cache.rent[key];
  if (existing) return existing;

  let count = 0;
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]!;
    if (!isReachable(cell, mode)) continue;
    const rent = getRentForBand(cell, band);
    if (Number.isFinite(rent) && rent > 0) count += 1;
  }
  const values = new Uint32Array(count);
  let idx = 0;
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]!;
    if (!isReachable(cell, mode)) continue;
    const rent = getRentForBand(cell, band);
    if (Number.isFinite(rent) && rent > 0) {
      values[idx++] = Math.round(rent);
    }
  }
  values.sort();
  cache.rent[key] = values;
  return values;
}

/** Return the sorted positive monthly totals across all priced areas. */
function getSortedTotals(areaTotals: ReadonlyMap<string, number>): Uint32Array {
  const existing = totalDistributionCache.get(areaTotals);
  if (existing) return existing;

  let count = 0;
  for (const total of areaTotals.values()) {
    if (Number.isFinite(total) && total > 0) count += 1;
  }
  const values = new Uint32Array(count);
  let idx = 0;
  for (const total of areaTotals.values()) {
    if (Number.isFinite(total) && total > 0) {
      values[idx++] = Math.round(total);
    }
  }
  values.sort();
  totalDistributionCache.set(areaTotals, values);
  return values;
}

/** Return the first index whose element is strictly greater than target. */
function upperBound(sorted: Uint16Array | Uint32Array, target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function toBand(betterPct: number): PercentileBand {
  if (betterPct >= 80) return 1;
  if (betterPct >= 60) return 2;
  if (betterPct >= 40) return 3;
  if (betterPct >= 20) return 4;
  return 5;
}

function buildDotInfo(
  sorted: Uint16Array | Uint32Array,
  value: number,
  formatTitle: (pctLabel: string) => string,
): PercentileDotInfo | null {
  if (sorted.length < MIN_PERCENTILE_SAMPLE || !Number.isFinite(value)) {
    return null;
  }
  const worseCount = sorted.length - upperBound(sorted, Math.round(value));
  const rawPct = (worseCount / sorted.length) * 100;
  const betterPct = rawPct < 1 ? 0 : Math.min(99, Math.round(rawPct));
  const pctLabel = rawPct < 1 ? "under 1" : String(betterPct);
  const band = toBand(betterPct);
  return {
    betterPct,
    band,
    color: PERCENTILE_DOT_COLOURS[band - 1]!,
    title: formatTitle(pctLabel),
  };
}

/** Rate an area's commute against reachable areas on the current map. */
export function getCommutePercentile(
  cells: readonly HexCommuteCell[] | undefined,
  mode: ReliabilityMode,
  mins: number | null,
): PercentileDotInfo | null {
  if (!cells || mins === null || mins < 0) return null;
  const sorted = getSortedCommutes(cells, mode);
  return buildDotInfo(
    sorted,
    mins,
    (pct) => `Faster than ${pct}% of reachable areas`,
  );
}

/** Rate an area's rent against reachable areas with rent for the same band. */
export function getRentPercentile(
  cells: readonly HexCommuteCell[] | undefined,
  mode: ReliabilityMode,
  band: RentBedroomBand,
  rentGbp: number | null,
): PercentileDotInfo | null {
  if (!cells || rentGbp === null || rentGbp <= 0) return null;
  const sorted = getSortedRents(cells, mode, band);
  return buildDotInfo(
    sorted,
    rentGbp,
    (pct) => `Cheaper than ${pct}% of reachable areas`,
  );
}

/** Rate an area's monthly total against all areas with a known total. */
export function getTotalPercentile(
  areaTotals: ReadonlyMap<string, number> | null | undefined,
  totalGbp: number | null,
): PercentileDotInfo | null {
  if (
    !areaTotals ||
    totalGbp === null ||
    !Number.isFinite(totalGbp) ||
    totalGbp <= 0
  ) {
    return null;
  }
  const sorted = getSortedTotals(areaTotals);
  return buildDotInfo(
    sorted,
    totalGbp,
    (pct) => `Cheaper total than ${pct}% of priced areas`,
  );
}
