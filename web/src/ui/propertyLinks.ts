import { MAX_RENT_UNCAPPED_GBP } from "../map/hexLayer";
import type { RentBedroomBand } from "../worker/types";

export interface PropertyListingLink {
  readonly label: "Rightmove" | "Zoopla" | "OpenRent";
  readonly href: string;
}

const UK_OUTCODE_RE = /^[A-Z]{1,2}\d[A-Z\d]?$/;

// Rightmove monthly rent dropdown options up to MAX_RENT_UNCAPPED_GBP.
const RIGHTMOVE_MAX_PRICES = [
  100, 150, 200, 250, 300, 350, 400, 450, 500, 600, 700, 800, 900,
  1000, 1100, 1200, 1250, 1300, 1400, 1500, 1750, 2000, 2250, 2500, 2750, 3000,
  3500, 4000,
] as const;

/** Normalise and validate a UK postcode outcode (e.g. "sw4 " -> "SW4"). */
export function normalizeOutcode(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toUpperCase();
  return UK_OUTCODE_RE.test(cleaned) ? cleaned : null;
}

function bedroomCountForBand(band: RentBedroomBand): number | null {
  switch (band) {
    case "1bed":
      return 1;
    case "2bed":
      return 2;
    case "3bed":
      return 3;
    case "all":
      return null;
  }
}

/**
 * Snap a monthly rent cap up to the next Rightmove dropdown step so unlisted
 * maxPrice query values are not silently ignored.
 */
function snapRightmoveMaxPrice(maxRentGbp: number): number {
  for (const step of RIGHTMOVE_MAX_PRICES) {
    if (step >= maxRentGbp) {
      return step;
    }
  }
  return RIGHTMOVE_MAX_PRICES[RIGHTMOVE_MAX_PRICES.length - 1]!;
}

/**
 * Build external rental listing search links for Rightmove, Zoopla, and
 * OpenRent using a validated UK postcode outcode and active rent filters. If a
 * total limit leaves less for rent than the rent limit, round that down to a
 * price each site offers, so that every home found is within the total. Leave
 * the price out if nothing is left.
 */
export function buildPropertyLinks(
  outcode: string | undefined,
  rentBedrooms: RentBedroomBand,
  maxRentGbp: number,
  rentLeftGbp?: number,
): readonly PropertyListingLink[] {
  const cleaned = normalizeOutcode(outcode);
  if (!cleaned) {
    return [];
  }

  const lower = cleaned.toLowerCase();
  const beds = bedroomCountForBand(rentBedrooms);
  const rentLimit =
    Number.isFinite(maxRentGbp) &&
    maxRentGbp > 0 &&
    maxRentGbp < MAX_RENT_UNCAPPED_GBP
      ? Math.round(maxRentGbp)
      : null;
  const isLeft = rentLeftGbp !== undefined && rentLeftGbp < (rentLimit ?? Infinity);
  const cappedRent = isLeft
    ? Math.max(0, Math.floor(rentLeftGbp / 100) * 100) || null
    : rentLimit;
  const rightmoveRent = isLeft
    ? RIGHTMOVE_MAX_PRICES.filter((price) => price <= rentLeftGbp).at(-1)
    : rentLimit && snapRightmoveMaxPrice(rentLimit);

  const rightmoveParams = new URLSearchParams();
  rightmoveParams.set("searchLocation", cleaned);
  if (beds !== null) {
    rightmoveParams.set("minBedrooms", String(beds));
    rightmoveParams.set("maxBedrooms", String(beds));
  }
  if (rightmoveRent) {
    rightmoveParams.set("maxPrice", String(rightmoveRent));
  }
  const rightmoveHref = `https://www.rightmove.co.uk/property-to-rent/search.html?${rightmoveParams.toString()}`;

  const zooplaParams = new URLSearchParams();
  if (beds !== null) {
    zooplaParams.set("beds_min", String(beds));
    zooplaParams.set("beds_max", String(beds));
  }
  if (cappedRent !== null) {
    zooplaParams.set("price_max", String(cappedRent));
  }
  const zooplaQuery = zooplaParams.toString();
  const zooplaHref = `https://www.zoopla.co.uk/to-rent/property/${encodeURIComponent(lower)}/${zooplaQuery ? `?${zooplaQuery}` : ""}`;

  const openRentParams = new URLSearchParams();
  openRentParams.set("term", cleaned);
  if (beds !== null) {
    openRentParams.set("bedrooms_min", String(beds));
    openRentParams.set("bedrooms_max", String(beds));
  }
  if (cappedRent !== null) {
    openRentParams.set("prices_max", String(cappedRent));
  }
  const openRentHref = `https://www.openrent.co.uk/properties-to-rent/${encodeURIComponent(lower)}?${openRentParams.toString()}`;

  return [
    { label: "Rightmove", href: rightmoveHref },
    { label: "Zoopla", href: zooplaHref },
    { label: "OpenRent", href: openRentHref },
  ];
}
