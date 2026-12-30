import {
  GATWICK_GATEWAYS,
  GATWICK_PIN,
  isAtGatwick,
  type Gateway,
} from "./gatwick";
import { getOfficeHub, hubToPinInput, type PinInput } from "./types";

export const HEATHROW_PIN: PinInput = {
  lat: 51.4713,
  lng: -0.4524,
  label: "Heathrow",
};

/**
 * Use Great Eastern Street at Curtain Road, in the middle of the bars and
 * restaurants. OpenStreetMap had 149 within 400 m on 30 December 2026, about
 * as many as anywhere in Shoreditch.
 */
export const SHOREDITCH_PIN: PinInput = {
  lat: 51.525,
  lng: -0.0805,
  label: "Shoreditch",
};

/**
 * List the stations people walk to Shoreditch from. The walks are from the
 * exact point above along OpenStreetMap paths at 4.8 km/h (6.7, 9.0 and 11.8
 * minutes on 30 December 2026). A dropped pin uses only its nearest rail
 * station and any others in its area. Here that is Shoreditch High Street,
 * which would make about half of areas at least 3 minutes too slow.
 */
const SHOREDITCH_GATEWAYS: readonly Gateway[] = [
  {
    stopNames: ["Shoreditch High Street"],
    allowanceMins: 7,
  },
  {
    demoStationId: "old_street",
    stopNames: ["Old Street"],
    allowanceMins: 9,
  },
  {
    demoStationId: "liverpool_street",
    stopNames: ["Liverpool Street"],
    allowanceMins: 12,
  },
];

/** Return the stations to time a place through, or none to use its own. */
export function findGateways(place: PinInput): readonly Gateway[] | undefined {
  if (isAtGatwick(place)) return GATWICK_GATEWAYS;
  return place === SHOREDITCH_PIN ? SHOREDITCH_GATEWAYS : undefined;
}

/** List the places timed from every area, in the order they are shown. */
export const QUICK_TRIP_PRESETS: readonly PinInput[] = [
  hubToPinInput(getOfficeHub("soho")),
  SHOREDITCH_PIN,
  HEATHROW_PIN,
  GATWICK_PIN,
];
