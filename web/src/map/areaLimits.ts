import type { AreaFigures, SchoolKey } from "../worker/types";

const WALK_CHOICES = [5, 10, 15, 20, 30];

/** List the choices for each limit under the name used in links. */
export const AREA_LIMIT_CHOICES = {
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
  if (key === "maxPark") return figures.parkWalkMins;
  if (key === "maxNo2") return figures.no2Ugm3X10;
  const type = key === "maxPrimary" ? "primary" : "secondary";
  const rating = limitSchoolRating(figures, schoolKey);
  return figures.schoolWalkMins[`${rating}_${type}` as SchoolKey];
}

/**
 * Find the areas that meet every limit, or null when no limit applies. An area
 * without a figure is left out, as one without a rent is by the rent limit.
 */
export function findAllowedAreas(
  figures: AreaFigures | null | undefined,
  limits: AreaLimits,
  schoolKey: SchoolKey,
): ReadonlySet<string> | null {
  if (!figures) return null;
  const checks = AREA_LIMIT_KEYS.flatMap((key) => {
    const column = findLimitColumn(figures, key, schoolKey);
    const limit = limits[key];
    if (!column || limit === undefined) return [];
    // Air is stored in tenths with 0 for unknown, while a 0-minute walk is
    // real and an unknown walk (255) is over every limit.
    return key === "maxNo2"
      ? [{ column, min: 1, max: limit * 10 }]
      : [{ column, min: 0, max: limit }];
  });
  if (checks.length === 0) return null;
  return new Set(
    figures.h3Indexes.filter((_, i) =>
      checks.every(
        ({ column, min, max }) => column[i]! >= min && column[i]! <= max,
      ),
    ),
  );
}

const LIMIT_NAMES: Readonly<Record<AreaLimitKey, string>> = {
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
    if (figures && !findLimitColumn(figures, key, schoolKey)) {
      return [`${name} limit not available`];
    }
    return key === "maxNo2"
      ? [`${name} up to ${limit} \u00b5g/m\u00b3`]
      : [`${name} within ${limit} min`];
  }).join(", ");
  return text ? text[0]!.toUpperCase() + text.slice(1) : "No limits";
}
