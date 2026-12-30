/** How far rents across one borough have moved, from the ONS rent index. */
export interface RentTrend {
  /** Newest month in the figures, as YYYY-MM. */
  readonly month: string;
  readonly oneYearPct: number;
  readonly fiveYearPct: number;
}

/**
 * Read `rentTrends` from manifest.json into a lookup by borough name.
 *
 * Return undefined for a missing or malformed value, because an optional
 * figure must not stop the rest of the manifest from loading.
 */
export function parseRentTrends(
  raw: unknown,
): ReadonlyMap<string, RentTrend> | undefined {
  const { month, boroughs } = (raw ?? {}) as {
    readonly month?: unknown;
    readonly boroughs?: unknown;
  };
  if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return undefined;
  }
  const trends = new Map<string, RentTrend>();
  for (const [name, change] of Object.entries(boroughs ?? {})) {
    const { oneYearPct, fiveYearPct } = (change ?? {}) as Partial<RentTrend>;
    if (Number.isFinite(oneYearPct) && Number.isFinite(fiveYearPct)) {
      trends.set(name, {
        month,
        oneYearPct: oneYearPct!,
        fiveYearPct: fiveYearPct!,
      });
    }
  }
  return trends.size > 0 ? trends : undefined;
}
