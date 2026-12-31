/** Rank areas by the things that people say matter to them. */
import {
  ASPECTS,
  dropArticle,
  findArea,
  getWords,
  rankAspect,
  type Aspect,
  type AspectKey,
} from "./areaAspects";
import type { AreaFigures, SchoolKey } from "../worker/types";

/** How much of the new score comes from what matters. */
const MATTERS_SHARE = 0.4;
/**
 * Treat the best 30% of areas alike, as people want somewhere quiet, not the
 * quietest place there is. Otherwise remote areas with long commutes win.
 */
const GOOD_ENOUGH_RANK = 0.7;
/** Count an unknown figure as halfway, as it is neither good nor bad. */
const UNKNOWN_SCORE = 0.5;

/** Say why something can't be ticked, or return nothing if it can. */
export function whyOff(
  figures: AreaFigures | null | undefined,
  key: AspectKey,
  school: SchoolKey,
): string | undefined {
  // The figures are null once their file has failed, as opposed to loading.
  const canTick =
    figures === undefined || (figures && rankAspect(figures, key, school));
  return canTick ? undefined : "Not available in this map's data";
}

export interface WhatMattersRanking {
  /** Name these, such as 'Quiet streets, A park nearby'. */
  readonly label: string;
  /** Blend an area's Best match score, where lower is better, with these. */
  readonly blend: (score: number, h3Index: string) => number;
  /** Give an area's figure for each, such as '54 dB, park 6 min'. */
  readonly explain: (h3Index: string) => string;
}

/**
 * Compare areas on the things that matter to someone. Return null if nothing
 * is ticked that the map's data can answer, so that Best match stays as it is.
 */
export function rankWhatMatters(
  figures: AreaFigures | null | undefined,
  matters: readonly AspectKey[],
  school: SchoolKey,
): WhatMattersRanking | null {
  if (!figures) return null;
  const columns = matters.flatMap((key) => {
    const column = rankAspect(figures, key, school);
    return column ? [{ aspect: ASPECTS[key] as Aspect, column }] : [];
  });
  if (columns.length === 0) return null;
  return {
    label: columns.map(({ aspect }) => aspect.label).join(", "),
    blend(score, h3Index) {
      const area = findArea(figures, h3Index) ?? -1;
      let total = 0;
      for (const { column } of columns) {
        const rank = column.ranks[area] ?? NaN;
        total += Number.isNaN(rank)
          ? UNKNOWN_SCORE
          : Math.min(1, rank / GOOD_ENOUGH_RANK);
      }
      const missed = 1 - total / columns.length;
      return (1 - MATTERS_SHARE) * score + MATTERS_SHARE * missed;
    },
    explain(h3Index) {
      const area = findArea(figures, h3Index) ?? -1;
      return columns
        .map(({ aspect, column }) => {
          const value = column.values[area];
          const { figure, good } = aspect;
          if (figure) {
            return value === undefined || value === column.unknown
              ? `${figure.name} unknown`
              : figure.format(value);
          }
          const place = dropArticle(getWords(good, figures, school));
          if (value === undefined) return `${place} unknown`;
          return value === column.tooFar
            ? `no ${place} within 5 km`
            : `${place} ${value || "<1"} min`;
        })
        .join(", ");
    },
  };
}
