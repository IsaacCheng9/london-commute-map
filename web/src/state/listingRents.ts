import { isValidCell } from "h3-js";
import {
  MAX_HOUSING_GBP,
  parseHousingGbp,
  readPrivate,
  savePrivate,
} from "./currentHome";

/**
 * Monthly rent the user entered for a listing, by its area. Never put these in
 * a link, a saved search or an export.
 */
export type ListingRents = Readonly<Record<string, number>>;

export const LISTING_RENTS_STORAGE_KEY = "lcm.listingRents.v1";
/** Low enough for any room, but high enough to catch "1.65" for "1,650". */
const MIN_RENT_GBP = 100;

export const RENT_RULE = `Enter a monthly rent from \u00a3${MIN_RENT_GBP} to \u00a3${MAX_HOUSING_GBP.toLocaleString("en-GB")}, in numbers only, such as 1,650.`;

/** Read a typed rent: null when empty, or undefined when it breaks the rule. */
export function parseListingRent(text: string): number | null | undefined {
  const gbp = parseHousingGbp(text);
  return typeof gbp === "number" && gbp < MIN_RENT_GBP ? undefined : gbp;
}

/** Read listing rents from this browser, ignoring anything malformed. */
export function readListingRents(): ListingRents {
  return Object.fromEntries(
    Object.entries(readPrivate(LISTING_RENTS_STORAGE_KEY) ?? {}).filter(
      (entry): entry is [string, number] =>
        isValidCell(entry[0]) &&
        typeof entry[1] === "number" &&
        typeof parseListingRent(String(entry[1])) === "number",
    ),
  );
}

export function saveListingRents(rents: ListingRents): void {
  const empty = Object.keys(rents).length === 0;
  savePrivate(LISTING_RENTS_STORAGE_KEY, empty ? null : rents);
}

/** Replace an area's rent, or remove it when given null. */
export function setListingRent(
  rents: ListingRents,
  h3Index: string,
  gbp: number | null,
): ListingRents {
  const { [h3Index]: _, ...others } = rents;
  return gbp === null ? others : { ...others, [h3Index]: gbp };
}

/** Give an area its listing's rent, if the user entered one. */
export function withListingRent<T extends { readonly h3Index: string }>(
  area: T,
  rents: ListingRents = {},
): T & { readonly listingRentGbp?: number } {
  const listingRentGbp = rents[area.h3Index];
  return listingRentGbp === undefined ? area : { ...area, listingRentGbp };
}
