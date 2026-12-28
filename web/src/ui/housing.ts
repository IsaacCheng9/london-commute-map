/** Format LCMR values, reserving zero for missing observations. */
export function formatHousing(value: number, unit: "/mo" | "k"): string {
  return value > 0 ? `\u00a3${value.toLocaleString("en-GB")}${unit}` : "No data";
}
