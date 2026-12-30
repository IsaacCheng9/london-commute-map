import { MAX_RENT_UNCAPPED_GBP } from "../map/hexLayer";
import type { RentBedroomBand } from "../worker/types";

export interface PropertyListingLink {
  readonly label: "Rightmove" | "Zoopla" | "OpenRent";
  readonly href: string;
}

const UK_OUTCODE_RE = /^[A-Z]{1,2}\d[A-Z\d]?$/;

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
 * Build external rental listing search links for Rightmove, Zoopla, and
 * OpenRent using a validated UK postcode outcode and active rent filters.
 */
export function buildPropertyLinks(
  outcode: string | undefined,
  rentBedrooms: RentBedroomBand,
  maxRentGbp: number,
): readonly PropertyListingLink[] {
  const cleaned = normalizeOutcode(outcode);
  if (!cleaned) {
    return [];
  }

  const lower = cleaned.toLowerCase();
  const beds = bedroomCountForBand(rentBedrooms);
  const cappedRent =
    Number.isFinite(maxRentGbp) &&
    maxRentGbp > 0 &&
    maxRentGbp < MAX_RENT_UNCAPPED_GBP
      ? Math.round(maxRentGbp)
      : null;

  const rightmoveHref = `https://www.rightmove.co.uk/property-to-rent/search.html?searchLocation=${encodeURIComponent(cleaned)}`;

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
