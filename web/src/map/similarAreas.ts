/** Find places much like an area that cost less a month. */
import { getHexCenter, greatCircleDistance } from "../shared/h3";
import {
  DEFAULT_SCHOOL_KEY,
  getModeMinutes,
  getRentForBand,
  type AreaFigures,
  type HexCommuteCell,
  type ReliabilityMode,
  type RentBedroomBand,
} from "../worker/types";
import { readAspect } from "./areaAspects";
import {
  isWithinRentBudget,
  meetsOtherLimits,
  type OtherLimits,
} from "./hexLayer";

/**
 * How much worse a place can be and still count as similar. These suit the
 * live data of December 2026, where areas around one station already differ by
 * about 10 minutes, 15 dB and 12 points of green space.
 */
export const MAX_EXTRA_MINS = 5;
/** People only just notice a change of 3 dB. */
const MAX_EXTRA_DB = 2;
/** Half of areas have 7% to 17%, so a fixed gap alone would suit few. */
const MIN_GREEN_SHARE = 0.8;
const MAX_LOST_GREEN_PCT = 2;
/** A tenth more moves a typical area past only about 7% of the others. */
const MAX_CRIME_SHARE = 1.1;

/** Ignore small savings, as rents are estimates for a whole district. */
export const MIN_SAVING_GBP = 50;
/** Ignore a lone hexagon by a station but just inside a cheaper borough. */
const MIN_HEXES = 3;
const MAX_AREAS = 3;

/** How a place compares, once anything too small to matter is left out. */
export interface SimilarArea {
  readonly h3Index: string;
  readonly stationName: string;
  /** Pounds a month to the nearest 10, from the totals or only the rent. */
  readonly savingGbp: number;
  readonly rentSavingGbp: number;
  /** Which side's travel may cost less than its figure, if one does. */
  readonly upTo?: "here" | "there";
  /** Below zero if it is quicker. */
  readonly extraMins: number;
  readonly hasMoreGreen: boolean;
  readonly hasLessNoise: boolean;
}

export interface SimilarAreas {
  /** Whether the savings count council tax and travel, not only rent. */
  readonly usesTotals: boolean;
  readonly areas: readonly SimilarArea[];
}

export interface SimilarAreasOptions extends OtherLimits {
  readonly mode: ReliabilityMode;
  readonly maxCutoffMins: number;
  readonly maxRentGbp: number;
  readonly rentBedrooms: RentBedroomBand;
  readonly figures: AreaFigures;
  /** Monthly total by area where known, or null if none can be. */
  readonly totals: ReadonlyMap<string, number> | null;
  /** Areas where travel may cost less than the total says. */
  readonly upTo?: ReadonlySet<string>;
}

const roundTo10 = (gbp: number): number => Math.round(gbp / 10) * 10;
/** Return the least green space that is about the same as this much. */
const leastGreen = (pct: number): number =>
  Math.min(pct * MIN_GREEN_SHARE, pct - MAX_LOST_GREEN_PCT);

/**
 * List the biggest savings among places that are no worse in any way that
 * people would notice. Return null if a figure for this area isn't known, and
 * leave out any place without one, as neither could be called similar.
 */
export function findSimilarAreas(
  cells: readonly HexCommuteCell[],
  h3Index: string,
  options: SimilarAreasOptions,
): SimilarAreas | null {
  const { mode, rentBedrooms, figures, totals, upTo } = options;
  const readGreen = readAspect(figures, "green", DEFAULT_SCHOOL_KEY);
  const readNoise = readAspect(figures, "quiet", DEFAULT_SCHOOL_KEY);
  const here = cells.find((cell) => cell.h3Index === h3Index);
  const mins = here && getModeMinutes(here, mode);
  const rent = here ? getRentForBand(here, rentBedrooms) : 0;
  const crime = here?.crimeRatePer1k ?? 0;
  const green = readGreen(h3Index);
  const noise = readNoise(h3Index);
  if (mins == null || !(rent > 0 && crime > 0) || green < 0 || noise < 0) {
    return null;
  }
  const total = totals?.get(h3Index);
  const slowest = Math.min(options.maxCutoffMins, mins + MAX_EXTRA_MINS);
  const byStation = new Map<string, (SimilarArea & { rent: number })[]>();
  for (const cell of cells) {
    const { h3Index: id, nearestStationId, nearestStationName } = cell;
    const cellMins = getModeMinutes(cell, mode);
    const cellCrime = cell.crimeRatePer1k ?? 0;
    // Check these first, as they are the quickest to rule places out.
    if (cellMins === null || cellMins > slowest) continue;
    if (!(cellCrime > 0) || cellCrime > crime * MAX_CRIME_SHARE) continue;
    if (!nearestStationId || !nearestStationName) continue;
    if (nearestStationName === here!.nearestStationName) continue;
    const cellRent = getRentForBand(cell, rentBedrooms);
    if (!(cellRent > 0)) continue;
    const rentSaving = rent - cellRent;
    const saving =
      total === undefined ? rentSaving : total - (totals!.get(id) ?? Infinity);
    if (saving < MIN_SAVING_GBP) continue;
    const isUpToHere = total !== undefined && upTo?.has(h3Index);
    const isUpToThere = total !== undefined && upTo?.has(id);
    // Two totals that may both be lower say nothing about the gap.
    if (isUpToHere && isUpToThere) continue;
    const cellGreen = readGreen(id);
    const cellNoise = readNoise(id);
    if (cellGreen < Math.max(0, leastGreen(green))) continue;
    if (cellNoise < 0 || cellNoise > noise + MAX_EXTRA_DB) continue;
    if (!isWithinRentBudget(cellRent, options.maxRentGbp)) continue;
    if (!meetsOtherLimits(cell, options)) continue;
    const found = byStation.get(nearestStationId) ?? [];
    byStation.set(nearestStationId, found);
    found.push({
      h3Index: id,
      stationName: nearestStationName,
      savingGbp: roundTo10(saving),
      rentSavingGbp: roundTo10(rentSaving),
      upTo: isUpToHere ? "here" : isUpToThere ? "there" : undefined,
      extraMins: cellMins - mins,
      hasMoreGreen: green < leastGreen(cellGreen),
      hasLessNoise: cellNoise < noise - MAX_EXTRA_DB,
      rent: cellRent,
    });
  }
  const compare = (a: SimilarArea, b: SimilarArea) =>
    b.savingGbp - a.savingGbp || a.extraMins - b.extraMins;
  const best = [...byStation.values()].flatMap((found) => {
    found.sort(compare);
    const least = found[MIN_HEXES - 1]?.savingGbp;
    return found.find(({ savingGbp }) => savingGbp === least) ?? [];
  });
  best.sort(compare);
  // The same rent means the same district, so show it only once.
  const biggest = best
    .filter(({ rent: own }, i) => i === best.findIndex(({ rent }) => rent === own))
    .slice(0, MAX_AREAS - 1);
  // The biggest savings are often far across London, and much the same from
  // everywhere, so keep room for the nearest place too.
  const from = getHexCenter(h3Index);
  const measure = ({ h3Index: id }: SimilarArea) =>
    greatCircleDistance(from, getHexCenter(id), "km");
  const [nearest] = best
    .filter(({ rent: own }) => !biggest.some(({ rent }) => rent === own))
    .sort((a, b) => measure(a) - measure(b));
  const areas = [...biggest, ...(nearest ? [nearest] : [])].map(
    ({ rent: _, ...area }) => area,
  );
  return { usesTotals: total !== undefined, areas };
}
