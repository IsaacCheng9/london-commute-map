import type { AreaFigures, SchoolKey } from "../worker/types";

const WALK_CHOICES = [5, 10, 15, 20, 30];

/** List the choices for each limit under the name used in links. */
export const AREA_LIMIT_CHOICES = {
  // Within an hour of King's Cross in December 2026, half of areas cost under
  // about 2,000 with one bedroom, 2,350 with two and 2,700 with three.
  maxTotal: [1750, 2000, 2250, 2500, 2750, 3000, 3500],
  maxPrimary: WALK_CHOICES,
  maxSecondary: WALK_CHOICES,
  maxPark: WALK_CHOICES,
  // Split London usefully: these keep about 93%, 87%, 76% and 46% of mapped
  // areas. Few meet the WHO guideline of 10, and none are near the centre.
  maxNo2: [22, 20, 18, 15],
};
export type AreaLimitKey = keyof typeof AREA_LIMIT_CHOICES;
export const AREA_LIMIT_KEYS = Object.keys(
  AREA_LIMIT_CHOICES,
) as AreaLimitKey[];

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
  const maxTotal = totals ? limits.maxTotal : undefined;
  const checks = AREA_LIMIT_KEYS.flatMap((key) => {
    if (key === "maxTotal") return [];
    const column = findLimitColumn(figures, key, schoolKey);
    const limit = limits[key];
    if (!column || limit === undefined) return [];
    // Air is stored in tenths with 0 for unknown, while a 0-minute walk is
    // real and an unknown walk (255) is over every limit.
    return key === "maxNo2"
      ? [{ column, min: 1, max: limit * 10 }]
      : [{ column, min: 0, max: limit }];
  });
  if (checks.length === 0 && maxTotal === undefined) return null;
  return new Set(
    figures.h3Indexes.filter(
      (h3Index, i) =>
        (maxTotal === undefined ||
          (totals!.get(h3Index) ?? Infinity) <= maxTotal) &&
        checks.every(
          ({ column, min, max }) => column[i]! >= min && column[i]! <= max,
        ),
    ),
  );
}

const LIMIT_NAMES: Readonly<Record<AreaLimitKey, string>> = {
  maxTotal: "total cost",
  maxPrimary: "primary school",
  maxSecondary: "secondary school",
  maxPark: "park",
  maxNo2: "NO\u2082",
};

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
      ? [`${name} up to \u00a3${limit.toLocaleString("en-GB")}/mo`]
      : key === "maxNo2"
        ? [`${name} up to ${limit} \u00b5g/m\u00b3`]
        : [`${name} within ${limit} min`];
  }).join(", ");
  return text ? text[0]!.toUpperCase() + text.slice(1) : "No limits";
}
