/** Find which one limit to loosen, and by how much, when no area fits. */
import { findArea } from "../map/areaAspects";
import {
  AREA_LIMIT_CHOICES,
  AREA_LIMIT_KEYS,
  LIMIT_NAMES,
  getLimitReader,
} from "../map/areaLimits";
import {
  MAX_CRIME_FILTER_OPTIONS,
  MAX_RENT_UNCAPPED_GBP,
} from "../map/hexLayer";
import type { AppState } from "../state/appState";
import { MAX_CUTOFF_MINS } from "../state/urlState";
import {
  MAX_CHANGES_OPTIONS,
  formatMaxChanges,
  getModeMinutes,
  getRentForBand,
  type HexCommuteCell,
} from "../worker/types";

/** Enough areas to choose from, so more don't justify a bigger change. */
const ENOUGH_AREAS = 10;
const MAX_PICKS = 3;
/** Leave out going far for little, such as an hour more for one area. */
const MIN_AREAS_PER_STEP = 0.25;

export interface LooserLimit {
  readonly label: string;
  readonly settings: Partial<AppState>;
}

export interface LooserLimits {
  /** Up to three single changes, starting with what helps most. */
  readonly picks: readonly LooserLimit[];
  /** The two limits that most often hide an area together. */
  readonly pair?: string;
  /** The lowest total that meets every other limit, if a total limit is on. */
  readonly cheapestTotal?: number;
}

/** What the engine finds with a looser limit on changes. */
export interface Trial {
  /** Minutes in the order of the map's areas, or Infinity without a route. */
  readonly mins: ArrayLike<number>;
  readonly totals: ReadonlyMap<string, number> | null;
}

interface Limit {
  readonly name: string;
  readonly max: number;
  /** Read an area's figure, or Infinity if it is not known. */
  readonly read: (cell: HexCommuteCell, index: number) => number;
  /** Each looser choice on its control, nearest first. Infinity is no limit. */
  readonly steps: readonly (LooserLimit & { readonly upTo: number })[];
  /** Describe an area that only returns once there is no limit. */
  readonly unknown?: string;
}

/** List a slider's places above its value. */
function listStops(value: number, max: number, step: number): number[] {
  const stops: number[] = [];
  const next = (Math.floor(value / step) + 1) * step;
  for (let stop = next; stop <= max; stop += step) stops.push(stop);
  return stops;
}

const moreMins = (mins: number) => `${mins} more minute${mins === 1 ? "" : "s"}`;
const formatGbp = (gbp: number) => `\u00a3${gbp.toLocaleString("en-GB")}`;

/** List the limits that hide areas, by the map's times or a trial's. */
function listLimits(state: AppState, totals: Trial["totals"], mins?: Trial["mins"]) {
  const { maxCutoffMins, maxRentGbp, maxCrimePer1k, areaLimits } = state;
  const { areaFigures: figures } = state;
  const limits: Limit[] = [
    {
      name: "commute",
      max: maxCutoffMins,
      read: (cell, i) =>
        (mins ? mins[i] : getModeMinutes(cell, state.mode)) ?? Infinity,
      steps: listStops(maxCutoffMins, MAX_CUTOFF_MINS, 5).map((upTo) => ({
        upTo,
        label: moreMins(upTo - maxCutoffMins),
        settings: { maxCutoffMins: upTo },
      })),
    },
  ];
  if (maxRentGbp < MAX_RENT_UNCAPPED_GBP) {
    limits.push({
      name: "rent",
      max: maxRentGbp,
      read: (cell) => getRentForBand(cell, state.rentBedrooms) || Infinity,
      steps: listStops(maxRentGbp, MAX_RENT_UNCAPPED_GBP, 100).map((gbp) => ({
        // The end of the slider turns the limit off.
        ...(gbp === MAX_RENT_UNCAPPED_GBP
          ? { upTo: Infinity, label: "Any rent" }
          : { upTo: gbp, label: `${formatGbp(gbp - maxRentGbp)} more rent` }),
        settings: { maxRentGbp: gbp },
      })),
      unknown: "no known rent",
    });
  }
  if (state.hasCrime && maxCrimePer1k !== null) {
    limits.push({
      name: "crime",
      max: maxCrimePer1k,
      read: (cell) => cell.crimeRatePer1k || Infinity,
      steps: [...MAX_CRIME_FILTER_OPTIONS, null]
        .filter((cap) => cap === null || cap > maxCrimePer1k)
        .map((cap) => ({
          upTo: cap ?? Infinity,
          label: cap === null ? "Any crime rate" : `Crime rate up to ${cap}`,
          settings: { maxCrimePer1k: cap },
        })),
      unknown: "no known crime rate",
    });
  }
  for (const key of figures ? AREA_LIMIT_KEYS : []) {
    const { [key]: max, ...others } = areaLimits;
    const read = getLimitReader(figures!, key, state.schoolKey, totals);
    if (max === undefined || !read) continue;
    const name = LIMIT_NAMES[key];
    const isWalk = key !== "maxTotal" && key !== "maxNo2";
    limits.push({
      name,
      max,
      read: ({ h3Index }) => read(findArea(figures!, h3Index) ?? -1),
      steps: [
        ...(key === "maxTotal"
          ? listStops(max, MAX_RENT_UNCAPPED_GBP - 100, 100)
          : AREA_LIMIT_CHOICES[key]),
        Infinity,
      ]
        .filter((choice) => choice > max)
        .sort((a, b) => a - b)
        .map((upTo) =>
          upTo === Infinity
            ? {
                upTo,
                label: isWalk ? `Any walk to a ${name}` : `Any ${name}`,
                settings: { areaLimits: others },
              }
            : {
                upTo,
                label: isWalk
                  ? `${moreMins(upTo - max)} to a ${name}`
                  : key === "maxTotal"
                    ? `${formatGbp(upTo - max)} more in total`
                    : `${name} up to ${upTo} \u00b5g/m\u00b3`,
                settings: { areaLimits: { ...others, [key]: upTo } },
              },
        ),
      unknown: isWalk ? "none in range" : `no known ${name}`,
    });
  }
  return limits;
}

/** Find the next looser limit on changes, which only the engine can try. */
export function findNextChanges({ maxChanges }: AppState): LooserLimit | undefined {
  if (maxChanges === null) return undefined;
  const next = MAX_CHANGES_OPTIONS.find((n) => n > maxChanges) ?? null;
  return {
    label: next === null ? "Any number of changes" : formatMaxChanges(next),
    settings: { maxChanges: next },
  };
}

interface Found extends LooserLimit {
  readonly areas: number;
  /** How many areas it adds for how far it goes. */
  readonly gain?: number;
}

/**
 * Pick the step that adds the most for how far it goes, given every step from
 * the next one. The next one alone often adds a single area where one more
 * would add dozens, while going far for a few extra helps nobody.
 */
function pickStep(steps: readonly Found[]): readonly Found[] {
  return steps
    .map((step, i) => ({
      ...step,
      gain: Math.min(step.areas, ENOUGH_AREAS) / (i + 1),
    }))
    .filter(({ gain }) => gain >= MIN_AREAS_PER_STEP)
    // Leave equal ones in order, to go no further than needed.
    .sort((a, b) => b.gain - a.gain)
    .slice(0, 1);
}

const countAreas = (areas: number) =>
  `${areas.toLocaleString("en-GB")} area${areas === 1 ? "" : "s"}`;

/**
 * Find what would bring areas back, assuming that none fit now. The trial is
 * for the next looser limit on changes, if there is one.
 */
export function findLooserLimits(
  state: AppState,
  totals: Trial["totals"],
  trial?: Trial,
): LooserLimits {
  const found: Found[] = [];
  const changes = trial && findNextChanges(state);
  if (changes) {
    const limits = listLimits(state, trial.totals, trial.mins);
    const areas = state.cells.filter((cell, i) =>
      limits.every(({ read, max }) => read(cell, i) <= max),
    ).length;
    const label = `${changes.label}: ${countAreas(areas)}`;
    found.push(...pickStep([{ ...changes, areas, label }]));
  }

  const limits = listLimits(state, totals);
  // Keep the figure of each area that a limit hides on its own.
  const hidden = new Map(limits.map((limit) => [limit, [] as number[]]));
  const pairs = new Map<string, number>();
  state.cells.forEach((cell, i) => {
    // No choice brings back an area without a route in time.
    if (limits[0]!.read(cell, i) > MAX_CUTOFF_MINS) return;
    const [first, second, third] = limits.filter(
      ({ read, max }) => read(cell, i) > max,
    );
    if (first && !second) hidden.get(first)!.push(first.read(cell, i));
    if (!second || third) return;
    const pair = `${first!.name} and ${second.name}`;
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  });
  for (const [{ steps, unknown }, figures] of hidden) {
    const known = figures.filter((figure) => figure < Infinity).length;
    const counted = steps.map((step) => {
      const areas = figures.filter((figure) => figure <= step.upTo).length;
      const missing = areas - Math.min(areas, known);
      const reason =
        missing === 0
          ? ""
          : `${missing < areas ? `, ${missing.toLocaleString("en-GB")}` : ""} with ${unknown}`;
      const label = `${step.label}: ${countAreas(areas)}${reason}`;
      return { ...step, areas, label };
    });
    found.push(...pickStep(counted));
  }
  const totalLimit = limits.find(({ name }) => name === LIMIT_NAMES.maxTotal);
  const cheapestTotal = (totalLimit ? hidden.get(totalLimit)! : []).reduce(
    (lowest, total) => Math.min(lowest, total),
    Infinity,
  );
  return {
    ...(cheapestTotal < Infinity && { cheapestTotal }),
    picks: found
      .sort((a, b) => b.gain! - a.gain! || b.areas - a.areas)
      .slice(0, MAX_PICKS),
    pair: [...pairs].sort(([, a], [, b]) => b - a)[0]?.[0],
  };
}
