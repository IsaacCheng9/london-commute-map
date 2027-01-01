import type { AreaFigures, SchoolKey } from "../worker/types";

const WALK_CHOICES = [5, 10, 15, 20, 30];

/** List the choices for each limit with a menu, under its name in links. */
export const AREA_LIMIT_CHOICES = {
  maxPrimary: WALK_CHOICES,
  maxSecondary: WALK_CHOICES,
  maxPark: WALK_CHOICES,
  // Split London usefully: these keep about 93%, 87%, 76% and 46% of mapped
  // areas. Few meet the WHO guideline of 10, and none are near the centre.
  maxNo2: [22, 20, 18, 15],
};
export type MenuLimitKey = keyof typeof AREA_LIMIT_CHOICES;
export const MENU_LIMIT_KEYS = Object.keys(
  AREA_LIMIT_CHOICES,
) as MenuLimitKey[];
/** The total cost has a slider instead, which it shares with the rent. */
export type AreaLimitKey = "maxTotal" | MenuLimitKey;
export const AREA_LIMIT_KEYS: readonly AreaLimitKey[] = [
  "maxTotal",
  ...MENU_LIMIT_KEYS,
];

/** Hold the chosen limits. A missing key means any value is fine. */
export type AreaLimits = Readonly<Partial<Record<AreaLimitKey, number>>>;

/** Match area details, which show Good or better if the data lacks a rating. */
export function limitSchoolRating(
  figures: AreaFigures,
  schoolKey: SchoolKey,
): string {
  const rating = schoolKey.split("_")[0]!;
  return figures.schoolWalkMins[`${rating}_any` as SchoolKey]
    ? rating
    : "good";
}

/** Find the figures a limit tests, or undefined if the data has none. */
export function findLimitColumn(
  figures: AreaFigures,
  key: AreaLimitKey,
  schoolKey: SchoolKey,
): Uint8Array | Uint16Array | undefined {
  // Totals need council tax. The rent and travel come from the map itself.
  if (key === "maxTotal") return figures.councilTaxBandDGbp;
  if (key === "maxPark") return figures.parkWalkMins;
  if (key === "maxNo2") return figures.no2Ugm3X10;
  const type = key === "maxPrimary" ? "primary" : "secondary";
  const rating = limitSchoolRating(figures, schoolKey);
  return figures.schoolWalkMins[`${rating}_${type}` as SchoolKey];
}

/**
 * Return a way to read the figure that a limit tests, by an area's place in
 * the data. Infinity marks one that is not known, so that it is over every
 * limit. Totals can't be read until they are worked out.
 */
export function getLimitReader(
  figures: AreaFigures,
  key: AreaLimitKey,
  schoolKey: SchoolKey,
  totals: ReadonlyMap<string, number> | null,
): ((area: number) => number) | undefined {
  if (key === "maxTotal") {
    return totals
      ? (area) => totals.get(figures.h3Indexes[area]!) ?? Infinity
      : undefined;
  }
  const column = findLimitColumn(figures, key, schoolKey);
  if (!column) return undefined;
  // Air is stored in tenths with 0 for unknown, while a 0-minute walk is real
  // and 255 means that there is none in range.
  return key === "maxNo2"
    ? (area) => (column[area] ?? 0) / 10 || Infinity
    : (area) => ((column[area] ?? 255) === 255 ? Infinity : column[area]!);
}

/** Explain why a total cost choice is off in a map without council tax. */
export const NO_TOTALS_TITLE = "Total cost unavailable in this snapshot";

/** Return true once the data has loaded without what a total cost needs. */
export function lacksTotals(figures: AreaFigures | null | undefined): boolean {
  return figures !== undefined && !figures?.councilTaxBandDGbp;
}

/**
 * Find the areas that meet every limit, or null when no limit applies. An area
 * without a figure is left out, as one without a rent is by the rent limit. The
 * total cost limit waits until the totals are worked out.
 */
export function findAllowedAreas(
  figures: AreaFigures | null | undefined,
  limits: AreaLimits,
  schoolKey: SchoolKey,
  totals: ReadonlyMap<string, number> | null = null,
): ReadonlySet<string> | null {
  if (!figures) return null;
  const checks = AREA_LIMIT_KEYS.flatMap((key) => {
    const max = limits[key];
    const read = getLimitReader(figures, key, schoolKey, totals);
    return read && max !== undefined ? [{ read, max }] : [];
  });
  if (checks.length === 0) return null;
  return new Set(
    figures.h3Indexes.filter((_, area) =>
      checks.every(({ read, max }) => read(area) <= max),
    ),
  );
}

export const LIMIT_NAMES: Readonly<Record<AreaLimitKey, string>> = {
  maxTotal: "total",
  maxPrimary: "primary school",
  maxSecondary: "secondary school",
  maxPark: "park",
  maxNo2: "NO\u2082",
};

/** Describe a total limit in the few words that every summary has room for. */
export const formatTotalLimit = (gbp: number): string =>
  `\u2264\u00a3${gbp.toLocaleString("en-GB")} total`;

/** Describe the chosen limits, saying so when the data cannot apply one. */
export function describeAreaLimits(
  figures: AreaFigures | null | undefined,
  limits: AreaLimits,
  schoolKey: SchoolKey,
): string {
  const text = AREA_LIMIT_KEYS.flatMap((key) => {
    const limit = limits[key];
    if (limit === undefined) return [];
    const name = LIMIT_NAMES[key];
    // The figures are null once their file has failed, as opposed to loading.
    if (figures === null || (figures && !findLimitColumn(figures, key, schoolKey))) {
      return [`${name} limit not available`];
    }
    return key === "maxTotal"
      ? [formatTotalLimit(limit)]
      : key === "maxNo2"
        ? [`${name} up to ${limit} \u00b5g/m\u00b3`]
        : [`${name} within ${limit} min`];
  }).join(", ");
  return text ? text[0]!.toUpperCase() + text.slice(1) : "No limits";
}
