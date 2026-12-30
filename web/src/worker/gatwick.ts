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
 * 5 minutes to change (an assumption), the longest usual gap between trains
 * and the longest usual journey after it: Victoria 5 + 8 + 32, London Bridge
 * 5 + 20 + 29 and East Croydon 5 + 8 + 15. Train delays are not included.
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
  { demoStationId: "victoria", stopNames: ["Victoria"], allowanceMins: 45 },
  {
    demoStationId: "london_bridge",
    stopNames: ["London Bridge"],
    allowanceMins: 54,
  },
  {
    demoStationId: "east_croydon",
    stopNames: ["East Croydon", "East Croydon Rail Station (Bus)"],
    allowanceMins: 28,
  },
];

export const GATWICK_ESTIMATE_NOTE =
  "Gatwick is an estimate: the bad-day (P90) journey to Victoria, London Bridge or East Croydon, plus typical times to change, wait and take a direct train. It doesn't include National Rail delays.";

const NORTH_TERMINAL = { lat: 51.1618, lng: -0.1773 };

/** Match places within 20 minutes' walk of a terminal, to leave out Horley. */
export function isAtGatwick({ lat, lng }: PinInput): boolean {
  return [GATWICK_PIN, NORTH_TERMINAL].some(
    (at) => estimateDirectWalkMins(lat, lng, at.lat, at.lng) <= 20,
  );
}
