import type { RentTrend } from "../worker/rentTrends";

const MS_PER_DAY = 86_400_000;
const MAX_UINT16_DAYS = 65535;
const LAST_SOLD_DATE_FORMAT = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/** Format LCMR housing values, showing GBP 1M+ sold prices in millions. */
export function formatHousing(value: number, unit: "/mo" | "k"): string {
  if (!Number.isFinite(value) || value <= 0) return "No data";
  if (unit === "k" && value >= 1000) {
    // Round at the 10k boundary first so binary64 avoids 1.255 -> 1.25.
    const millions = Math.round(value / 10) / 100;
    return `\u00a3${millions.toFixed(2)}M`;
  }
  // Only a rent typed by the user has pence.
  const minimumFractionDigits = Number.isInteger(value) ? 0 : 2;
  return `\u00a3${value.toLocaleString("en-GB", { minimumFractionDigits })}${unit}`;
}

/** Format UTC days since 1970-01-01 as a UK short date (e.g. "14 Oct 2026"). */
export function formatLastSoldDate(daysSinceEpoch: number): string | null {
  if (
    !Number.isInteger(daysSinceEpoch) ||
    daysSinceEpoch < 1 ||
    daysSinceEpoch > MAX_UINT16_DAYS
  ) {
    return null;
  }
  return LAST_SOLD_DATE_FORMAT.format(new Date(daysSinceEpoch * MS_PER_DAY));
}

/** Format sold-price sample count and last sold date for the inspector card. */
export function formatSoldPriceSample(
  salesCount?: number,
  lastSoldDays?: number,
): string | null {
  const validCount =
    salesCount !== undefined && Number.isInteger(salesCount) && salesCount > 0
      ? salesCount
      : null;
  const dateLabel =
    lastSoldDays !== undefined ? formatLastSoldDate(lastSoldDays) : null;

  if (validCount !== null) {
    const countLabel =
      validCount === 1
        ? "1 sale"
        : `${validCount.toLocaleString("en-GB")} sales`;
    return dateLabel !== null
      ? `${countLabel} \u00b7 last ${dateLabel}`
      : countLabel;
  }

  if (dateLabel !== null) {
    return `Last sold ${dateLabel}`;
  }

  return null;
}

const TREND_MONTH_FORMAT = new Intl.DateTimeFormat("en-GB", {
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/** Round to whole percentages, because ONS warns that local figures wobble. */
function formatRentChange(pct: number): string {
  const rounded = Math.round(Math.abs(pct));
  if (rounded === 0) return "About the same";
  return `${pct > 0 ? "+" : "\u2212"}${rounded}%`;
}

/** Describe a borough's rent changes and the month they run to. */
export function formatRentTrend(trend: RentTrend): {
  readonly oneYear: string;
  readonly fiveYear: string;
  readonly month: string;
} {
  return {
    oneYear: `${formatRentChange(trend.oneYearPct)} in a year`,
    fiveYear: `${formatRentChange(trend.fiveYearPct)} in 5 years`,
    month: TREND_MONTH_FORMAT.format(new Date(`${trend.month}-01T00:00:00Z`)),
  };
}
