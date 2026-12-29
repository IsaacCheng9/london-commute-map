/** Format LCMR housing values, showing GBP 1M+ sold prices in millions. */
export function formatHousing(value: number, unit: "/mo" | "k"): string {
  if (!Number.isFinite(value) || value <= 0) return "No data";
  if (unit === "k" && value >= 1000) {
    // Round at the 10k boundary first so binary64 avoids 1.255 -> 1.25.
    const millions = Math.round(value / 10) / 100;
    return `\u00a3${millions.toFixed(2)}M`;
  }
  return `\u00a3${value.toLocaleString("en-GB")}${unit}`;
}
