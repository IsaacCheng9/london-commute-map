import { GATWICK_PIN } from "./gatwick";
import { getOfficeHub, hubToPinInput, type PinInput } from "./types";

export const HEATHROW_PIN: PinInput = {
  lat: 51.4713,
  lng: -0.4524,
  label: "Heathrow",
};

/** List the places timed from every area, in the order they are shown. */
export const QUICK_TRIP_PRESETS: readonly PinInput[] = [
  hubToPinInput(getOfficeHub("soho")),
  HEATHROW_PIN,
  GATWICK_PIN,
];
