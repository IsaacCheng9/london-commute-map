import { estimateDirectWalkMins } from "./directWalk";
import type { PinInput } from "./types";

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
}

const NORTH_TERMINAL = { lat: 51.1618, lng: -0.1773 };

/** Match places within 20 minutes' walk of a terminal, to leave out Horley. */
export function isAtGatwick({ lat, lng }: PinInput): boolean {
  return [GATWICK_PIN, NORTH_TERMINAL].some(
    (at) => estimateDirectWalkMins(lat, lng, at.lat, at.lng) <= 20,
  );
}
