import { estimateDirectWalkMins } from "./directWalk";
import type { PinInput } from "./types";

/** Locate Gatwick by its railway station, which is in the South Terminal. */
export const GATWICK_PIN: PinInput = {
  lat: 51.1565,
  lng: -0.161,
  label: "Gatwick",
};

/**
 * List stations with direct Gatwick trains and the minutes to allow from each.
 *
 * Only National Rail serves Gatwick and its timetables are not loaded, so add
 * the rail feed's minimum change (15, 10 and 5 minutes) less the walk out of
 * the station that the route already counts (4, 4 and 1), the longest usual gap
 * between trains and the longest usual journey: Victoria 11 + 8 + 32, London
 * Bridge 6 + 20 + 29, East Croydon 4 + 8 + 15. Train delays are not included.
 *
 * Sources, checked on 30 December 2026: the National Rail timetable feed
 * (RJTTF066) for direct weekday trains reaching Gatwick between 08:00 and
 * 09:15 in January and February 2027, skipping slower ones that a later train
 * overtakes, and the journey times and frequencies on southernrailway.com and
 * thameslinkrailway.com.
 *
 * If a timetable with Gatwick trains is loaded, route to its Gatwick stop
 * instead and drop the estimate wording from both views.
 */
export const GATWICK_GATEWAYS: readonly {
  readonly demoStationId: string;
  // Use the first name loaded. The bus stop covers data without trams.
  readonly stopNames: readonly string[];
  readonly allowanceMins: number;
}[] = [
  { demoStationId: "victoria", stopNames: ["Victoria"], allowanceMins: 51 },
  {
    demoStationId: "london_bridge",
    stopNames: ["London Bridge"],
    allowanceMins: 55,
  },
  {
    demoStationId: "east_croydon",
    stopNames: ["East Croydon", "East Croydon Rail Station (Bus)"],
    allowanceMins: 27,
  },
];

export const GATWICK_ESTIMATE_NOTE =
  "Gatwick is an estimate: the bad-day (P90) journey to Victoria, London Bridge or East Croydon, plus time to change, the longest usual wait and a direct train to Gatwick Airport station. It doesn't include National Rail delays.";

const NORTH_TERMINAL = { lat: 51.1618, lng: -0.1773 };

/** Match places within 20 minutes' walk of a terminal, to leave out Horley. */
export function isAtGatwick({ lat, lng }: PinInput): boolean {
  return [GATWICK_PIN, NORTH_TERMINAL].some(
    (at) => estimateDirectWalkMins(lat, lng, at.lat, at.lng) <= 20,
  );
}
