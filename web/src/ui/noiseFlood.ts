type Band = "Low" | "Medium" | "High";

export interface Reading {
  readonly band: Band;
  readonly text: string;
}

// Defra's aircraft map covers 2021, when Heathrow's noisy area was less than
// half its usual size, so leave aircraft out rather than show them as quiet.
export const noiseNote =
  "Noise is the typical outdoor level from roads and railways over a year, modelled by the government (Defra) from 2021 traffic. Low is under 55 decibels (dB), Medium is 55 to 59 and High is 60 or more. Homes facing a busy road or railway will be louder. Aircraft aren't included, as 2021 had unusually few flights, so check flight paths separately.";
export const floodNote =
  "Flood risk is the share of land with at least a 1 in 100 chance each year of flooding from rivers, the sea or heavy rain, estimated by the Environment Agency. Low is under 10%, Medium is 10% to 29% and High is 30% or more. It allows for flood defences, but not sewers or groundwater. It can't tell you about one home, so check the postcode on GOV.UK.";

/** Label typical road and rail noise, using official 5 dB steps. */
export function noiseReading(db: number | null | undefined): Reading | null {
  if (db === null || db === undefined) return null;
  return {
    band: db < 55 ? "Low" : db < 60 ? "Medium" : "High",
    text: db === 0 ? "<40 dB" : `${db} dB`,
  };
}

/** Label the share of land likely enough to flood to matter to a renter. */
export function floodReading(pct: number | null | undefined): Reading | null {
  if (pct === null || pct === undefined) return null;
  return {
    band: pct < 10 ? "Low" : pct < 30 ? "Medium" : "High",
    text: `${pct === 0 ? "<1" : pct}% of land`,
  };
}
