import { estimateDirectWalkMins } from "./directWalk";
import {
  formatReliabilityLabel,
  type PinInput,
  type ReliabilityMode,
} from "./types";

/** Locate Gatwick by its railway station, which is in the South Terminal. */
export const GATWICK_PIN: PinInput = {
  lat: 51.1565,
  lng: -0.161,
  label: "Gatwick",
};

/** A station to go through, and the minutes to allow after reaching it. */
export interface Gateway {
  /** Leave out for a station that the demo doesn't have. */
  readonly demoStationId?: string;
  // Use the first name loaded.
  readonly stopNames: readonly string[];
  readonly allowanceMins: number;
  /** Set only when a bad day needs longer. */
  readonly badDayAllowanceMins?: number;
}

/**
 * List stations with direct Gatwick trains and the minutes to allow from each.
 *
 * Only National Rail serves Gatwick, and not every snapshot has it, so add
 * the rail feed's minimum change (15, 10 and 5 minutes) less the walk out of
 * the station that the route already counts (4, 4 and 1), and the longest usual
 * wait and train time together: Victoria 11 + 8 + 32, London Bridge 6 + 20 + 29,
 * East Croydon 4 + 8 + 15. Delays to the Gatwick train are not included.
 *
 * Someone arriving at any moment waits half the longest wait on average, so
 * allow that for Scheduled and P50, and keep the longest wait for P90. Against
 * the timetable for the snapshot's own Gatwick stop on 30 December 2026, half
 * the longest wait cut the typical Scheduled error from 10 minutes to 6.
 *
 * Sources, checked on 30 December 2026: the National Rail timetable feed
 * (RJTTF066) for direct weekday trains reaching Gatwick between 08:00 and
 * 09:15 in January and February 2027, skipping slower ones that a later train
 * overtakes, and the journey times and frequencies on southernrailway.com and
 * thameslinkrailway.com.
 *
 * Check again by 2027-05-31: train times to Gatwick, which change in May
 *
 * Snapshots with rail have a Gatwick stop, but this estimate does not use it
 * yet. Once it does, drop the estimate wording from both views.
 */
export const GATWICK_GATEWAYS: readonly Gateway[] = [
  {
    demoStationId: "victoria",
    stopNames: ["Victoria"],
    allowanceMins: 47,
    badDayAllowanceMins: 51,
  },
  {
    demoStationId: "london_bridge",
    stopNames: ["London Bridge"],
    allowanceMins: 45,
    badDayAllowanceMins: 55,
  },
  {
    demoStationId: "east_croydon",
    // The bus stop covers data without trams.
    stopNames: ["East Croydon", "East Croydon Rail Station (Bus)"],
    allowanceMins: 23,
    badDayAllowanceMins: 27,
  },
];

/** Explain the Gatwick estimate in the view it is shown in. */
export function gatwickNote(mode: ReliabilityMode): string {
  const wait = mode === "p90" ? "the longest usual wait" : "an average wait";
  const delays =
    mode === "scheduled"
      ? ""
      : " It doesn't include delays to the Gatwick train.";
  return `Gatwick is an estimate: the ${formatReliabilityLabel(mode)} journey to Victoria, London Bridge or East Croydon, plus time to change, ${wait} and a direct train to Gatwick Airport station.${delays}`;
}

const NORTH_TERMINAL = { lat: 51.1618, lng: -0.1773 };

/** Match places within 20 minutes' walk of a terminal, to leave out Horley. */
export function isAtGatwick({ lat, lng }: PinInput): boolean {
  return [GATWICK_PIN, NORTH_TERMINAL].some(
    (at) => estimateDirectWalkMins(lat, lng, at.lat, at.lng) <= 20,
  );
}
