/**
 * A railcard that can be added to an Oyster card, or none. Senior and Gold cards
 * differ from "anytime" ones only in not cutting tickets in the morning peak.
 * Leave out the HM Forces Railcard, whose terms rule out commuting:
 * https://www.hmforces-railcard.co.uk/terms-and-conditions
 */
export type Railcard = "none" | "anytime" | "senior" | "disabled";

export const DEFAULT_RAILCARD: Railcard = "none";

/** Menu choices, named in full because only some railcards work on Oyster. */
export const RAILCARD_OPTIONS: Readonly<Record<Railcard, string>> = {
  none: "No railcard",
  // Links from 0.85.0 say "standard", which also meant Senior and Gold cards.
  // Ignore it, so that they never show a ticket those cannot buy.
  anytime: "16-25, 26-30 or Veterans Railcard",
  senior: "Senior Railcard or Annual Gold Card",
  disabled: "Disabled Persons Railcard",
};

const LABELS: Readonly<Record<Railcard, string>> = {
  none: "no railcard",
  anytime: "with railcard",
  senior: "with Senior or Gold Card",
  disabled: "with Disabled Persons Railcard",
};

/** Read a railcard from a link, or return null unless it is a known one. */
export function parseRailcard(raw: string | null): Railcard | null {
  return raw !== null && Object.hasOwn(LABELS, raw) ? (raw as Railcard) : null;
}

export function formatRailcard(railcard: Railcard): string {
  return LABELS[railcard];
}

/**
 * Take a railcard's discount off a train fare or daily cap. Most railcards cut
 * only off-peak prices, but the Disabled Persons Railcard cuts peak ones too.
 * None of them cut bus and tram fares, Travelcards or weekly caps:
 * https://tfl.gov.uk/fares/free-and-discounted-travel/national-railcard-discount
 *
 * TfL calls the discount a third, but 33.4% rounded down to 5p is what matches
 * its cap tables and every fare checked in its fare finder on 30 December 2026.
 * Check again by 2027-02-20: railcard discount and which prices it cuts
 */
export function applyRailcard(
  gbp: number,
  offPeak: boolean,
  railcard: Railcard,
): number {
  if (railcard === "none" || (railcard !== "disabled" && !offPeak)) return gbp;
  const pence = Math.round(gbp * 100);
  return (Math.floor((pence * 666) / 5000) * 5) / 100;
}
