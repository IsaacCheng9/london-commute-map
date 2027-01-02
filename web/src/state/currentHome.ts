import { findRegisteredHexAt, isValidRes9Cell } from "../shared/h3";
import { isWithinLondonBounds } from "../ui/search/places";
import type { HexExplanation, PinInput } from "../worker/types";
import { cleanQuickTripName } from "./appState";

/** Where the user lives now. Never put this in a link or a saved search. */
export interface CurrentHome extends PinInput {
  /** Monthly rent and council tax, or null to use the area's typical ones. */
  readonly housingGbp: number | null;
  /** Cached resolution-9 H3 cell when already resolved. */
  readonly h3Index?: string;
}

/** Home's own area details, or why there are none. */
export type HomeDetails = HexExplanation | "off-map" | "failed";

export const CURRENT_HOME_STORAGE_KEY = "lcm.currentHome.v1";
export const MAX_HOUSING_GBP = 20_000;

/**
 * Find a place's area by cached H3 index or registered hex boundaries, so that
 * it still works if the map grows and never imports h3-js on the main thread.
 */
export function getHomeHex(
  place: Pick<PinInput, "lat" | "lng"> & { readonly h3Index?: string },
): string {
  if (place.h3Index && isValidRes9Cell(place.h3Index)) {
    return place.h3Index;
  }
  return findRegisteredHexAt(place.lat, place.lng) ?? "";
}

/**
 * Read a typed price such as "1,250". Return null when it is empty, or
 * undefined when it is not a sensible amount.
 */
export function parsePounds(
  text: string,
  max: number,
): number | null | undefined {
  const typed = text.replace(/[\s\u00a3]/g, "");
  if (typed === "") return null;
  // Allow commas between thousands only, as "100,00" may mean 100.
  const isPrice = /^(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(typed);
  const gbp = isPrice ? Number(typed.replaceAll(",", "")) : NaN;
  return gbp <= max ? gbp : undefined;
}

/** Read a typed monthly rent or council tax, as `parsePounds` does. */
export const parseHousingGbp = (text: string) =>
  parsePounds(text, MAX_HOUSING_GBP);

/** Read a value kept in this browser, or null when there is none to trust. */
export function readPrivate(key: string): any {
  try {
    return JSON.parse(window.localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

/**
 * Keep a value in this browser only, or forget it when given null. Return
 * false if storage is blocked or full, when the value lasts until a reload.
 */
export function savePrivate(key: string, value: object | null): boolean {
  try {
    if (value) window.localStorage.setItem(key, JSON.stringify(value));
    else window.localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** Read home from this browser, ignoring anything malformed. */
export function readCurrentHome(): CurrentHome | null {
  try {
    const { lat, lng, label, housingGbp, h3Index } = readPrivate(
      CURRENT_HOME_STORAGE_KEY,
    );
    const name = typeof label === "string" ? cleanQuickTripName(label) : "";
    if (!name || !isWithinLondonBounds(lat, lng)) return null;
    const known = typeof housingGbp === "number";
    const gbp = known ? parseHousingGbp(String(housingGbp)) : null;
    const validHex =
      typeof h3Index === "string" && isValidRes9Cell(h3Index)
        ? h3Index
        : undefined;
    return {
      lat,
      lng,
      label: name,
      housingGbp: gbp ?? null,
      ...(validHex ? { h3Index: validHex } : {}),
    };
  } catch {
    return null;
  }
}

/** Keep home in this browser only, or forget it when given null. */
export function saveCurrentHome(home: CurrentHome | null): void {
  savePrivate(CURRENT_HOME_STORAGE_KEY, home);
}
