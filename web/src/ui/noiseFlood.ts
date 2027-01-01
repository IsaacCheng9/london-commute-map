import { SCALES, findStep } from "../map/figureScales";

export interface Reading {
  readonly band: string;
  readonly text: string;
}

const NOISE_BANDS = ["Very low", "Low", "Average", "Fairly high", "High"];
// An average risk could sound like a safe one, so don't call it that.
const FLOOD_BANDS = ["Very low", "Low", "Medium", "Fairly high", "High"];

const { noise, flood } = SCALES;

// Defra's aircraft map covers 2021, when Heathrow's noisy area was less than
// half its usual size, so leave aircraft out rather than show them as quiet.
export const noiseNote =
  `Noise is the typical outdoor level from roads and railways in 2021. Average is ${noise.starts[1]} to ${noise.starts[2] - 1} decibels (dB), and High is ${noise.starts[3]} or more. Homes facing a busy road or railway will be louder. Aircraft aren't included, so check flight paths separately.`;
export const floodNote =
  `Flood risk is the share of land with at least a 1 in 100 chance of flooding each year from rivers, the sea or heavy rain, allowing for flood defences but not sewers or groundwater. Medium is ${flood.starts[1]}% to ${flood.starts[2] - 1}%, and High is ${flood.starts[3]}% or more. It can't tell you about one home, so check the postcode on GOV.UK.`;

/** Label typical road and rail noise. */
export function noiseReading(db: number | null | undefined): Reading | null {
  if (db === null || db === undefined) return null;
  return {
    band: NOISE_BANDS[findStep(noise, db) - 1]!,
    text: db === 0 ? "<40 dB" : `${db} dB`,
  };
}

/** Label the share of land likely enough to flood to matter to a renter. */
export function floodReading(pct: number | null | undefined): Reading | null {
  if (pct === null || pct === undefined) return null;
  return {
    band: FLOOD_BANDS[findStep(flood, pct) - 1]!,
    text: `${pct === 0 ? "<1" : pct}% of land`,
  };
}
