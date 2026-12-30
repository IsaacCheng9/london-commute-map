import { latLngToCell } from "h3-js";
import { isWithinLondonBounds } from "../ui/search";
import type { HexExplanation, PinInput } from "../worker/types";
import { cleanQuickTripName } from "./appState";

/** Where the user lives now. Never put this in a link or a saved search. */
export interface CurrentHome extends PinInput {
  /** Monthly rent and council tax, or null to use the area's typical ones. */
  readonly housingGbp: number | null;
}

/** Home's own area details, or why there are none. */
export type HomeDetails = HexExplanation | "off-map" | "failed";

export const CURRENT_HOME_STORAGE_KEY = "lcm.currentHome.v1";
const MAX_HOUSING_GBP = 20_000;

/** Find home's area by location, so that it still works if the map grows. */
export function getHomeHex({ lat, lng }: PinInput): string {
  return latLngToCell(lat, lng, 9);
}

/**
 * Read a typed monthly cost such as "1,250". Return null when it is empty, or
 * undefined when it is not a sensible amount.
 */
export function parseHousingGbp(text: string): number | null | undefined {
  const digits = text.replace(/[\s,\u00a3]/g, "");
  if (digits === "") return null;
  const gbp = /^\d+(\.\d{1,2})?$/.test(digits) ? Number(digits) : NaN;
  return gbp <= MAX_HOUSING_GBP ? gbp : undefined;
}

/** Read home from this browser, ignoring anything malformed. */
export function readCurrentHome(): CurrentHome | null {
  try {
    const saved = JSON.parse(
      window.localStorage.getItem(CURRENT_HOME_STORAGE_KEY) ?? "null",
    );
    const { lat, lng, label, housingGbp } = saved;
    const name = typeof label === "string" ? cleanQuickTripName(label) : "";
    if (!name || !isWithinLondonBounds(lat, lng)) return null;
    const known = typeof housingGbp === "number";
    const gbp = known ? parseHousingGbp(String(housingGbp)) : null;
    return { lat, lng, label: name, housingGbp: gbp ?? null };
  } catch {
    return null;
  }
}

/** Keep home in this browser only, or forget it when given null. */
export function saveCurrentHome(home: CurrentHome | null): void {
  try {
    if (home) {
      const saved = JSON.stringify(home);
      window.localStorage.setItem(CURRENT_HOME_STORAGE_KEY, saved);
    } else {
      window.localStorage.removeItem(CURRENT_HOME_STORAGE_KEY);
    }
  } catch {
    // Ignore blocked or full storage: home lasts until a reload.
  }
}
