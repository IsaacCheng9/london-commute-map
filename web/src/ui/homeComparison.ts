import { getCouncilTaxGbp } from "../state/councilTax";
import {
  getHomeHex,
  type CurrentHome,
  type HomeDetails,
} from "../state/currentHome";
import {
  formatRentBedroomShortLabel,
  getModeMinutes,
  getMonthlyCouncilTaxGbp,
  getRentForBand,
  type HexExplanation,
  type ReliabilityMode,
  type RentBedroomBand,
} from "../worker/types";
import {
  getMonthlyTotal,
  getTravelCost,
  type RouteCostOptions,
} from "./monthlyCost";

/**
 * Smallest differences worth showing. Commutes are estimates that can move by a
 * minute or two, and typical rents are modelled, so neither is exact enough for
 * a smaller gap to mean much.
 */
const MIN_SHOWN_MINS = 3;
const MIN_SHOWN_GBP = 50;

/** Current home, with its details once the worker has answered. */
export interface HomeView {
  readonly home: CurrentHome | null;
  readonly homeDetails?: HomeDetails;
}

/** Settings shared by both sides, so that the comparison is fair. */
export interface HomeSettings {
  readonly mode: ReliabilityMode;
  readonly rentBedrooms: RentBedroomBand;
  readonly twoWorkplaces: boolean;
  readonly travel: Omit<RouteCostOptions, "officeWalkMins">;
}

/** Area minus home for each figure, or the reason it is not known. */
export interface HomeGaps {
  readonly mins: number | string;
  readonly gbp: number | string;
  /** Side whose travel may cost less, such as with a season ticket. */
  readonly upTo?: "area" | "home";
}

export interface HomeText {
  /** One line for area details. */
  readonly line: string;
  /** The same result in two short parts, for a table cell. */
  readonly text: string;
  readonly sub?: string;
  /** Set when home's own rent and council tax are not known. */
  readonly typical?: string;
}

/** Add up a month's costs, or say which parts are missing. */
function getMonthlyGbp(
  exp: HexExplanation,
  place: string,
  travelGbp: number | null,
  { rentBedrooms }: HomeSettings,
  housingGbp: number | null = null,
): number | string {
  const rent = getRentForBand(exp, rentBedrooms);
  const tax = getCouncilTaxGbp(exp);
  const typical = housingGbp === null;
  const missing = [
    ...(typical && !(rent > 0) ? ["rent"] : []),
    ...(typical && getMonthlyCouncilTaxGbp(tax) === null
      ? ["council tax"]
      : []),
    ...(travelGbp === null ? ["travel cost"] : []),
  ];
  if (missing.length > 0) return `no ${missing.join(" or ")} for ${place}`;
  return typical
    ? getMonthlyTotal(rent, tax, travelGbp)!.gbp
    : Math.round(housingGbp + travelGbp!);
}

/** Subtract home's figures from an area's, using the same settings for both. */
export function getHomeGaps(
  area: HexExplanation,
  home: HexExplanation,
  housingGbp: number | null,
  settings: HomeSettings,
): HomeGaps {
  const subtract = (a: number | string, b: number | string) => {
    const missing = [a, b].filter((side) => typeof side === "string");
    return missing.length > 0 ? missing.join(" and ") : Number(a) - Number(b);
  };
  const getMins = (exp: HexExplanation, place: string) =>
    getModeMinutes(exp, settings.mode) ?? `no commute time for ${place}`;
  const { twoWorkplaces, travel } = settings;
  const areaTravel = getTravelCost(area, twoWorkplaces, travel);
  const homeTravel = getTravelCost(home, twoWorkplaces, travel);
  // Parking has a known price, so only the fares can leave out a saving.
  const [areaFare, homeFare] = [area, home].map((exp) =>
    getTravelCost(exp, twoWorkplaces, { ...travel, parkingGbp: 0 }),
  );
  const mins = subtract(getMins(area, "this area"), getMins(home, "home"));
  const gbp = subtract(
    getMonthlyGbp(area, "this area", areaTravel.gbp, settings),
    getMonthlyGbp(home, "home", homeTravel.gbp, settings, housingGbp),
  );
  // The same travel leaves out the same saving, so the gap is still right.
  if (areaFare!.gbp === homeFare!.gbp && areaFare!.note === homeFare!.note) {
    return { mins, gbp };
  }
  // Two costs that may both be lower say nothing about the gap between them.
  if (areaTravel.upTo && homeTravel.upTo && typeof gbp === "number") {
    return { mins, gbp: "both may cost less than shown" };
  }
  const upTo = areaTravel.upTo ? "area" : homeTravel.upTo ? "home" : undefined;
  return { mins, gbp, upTo };
}

/** Compare costs, allowing for one side that may cost less than its figure. */
function describeCost(gbp: number, upTo: HomeGaps["upTo"]): string {
  if (Math.abs(gbp) < MIN_SHOWN_GBP) {
    const extra = { area: " or less", home: " or more" };
    return `About the same cost${upTo ? extra[upTo] : ""}`;
  }
  const text = `\u00a3${Math.abs(gbp).toLocaleString("en-GB")} a month ${gbp < 0 ? "less" : "more"}`;
  if (!upTo) return text;
  return `${(upTo === "area") === (gbp > 0) ? "Up to" : "At least"} ${text}`;
}

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** Put the differences into words. */
export function describeHomeGaps({ mins, gbp, upTo }: HomeGaps): HomeText {
  const time =
    typeof mins === "string"
      ? null
      : Math.abs(mins) < MIN_SHOWN_MINS
        ? "About the same commute"
        : `${Math.abs(mins)} min ${mins < 0 ? "quicker" : "slower"}`;
  const cost = typeof gbp === "string" ? null : describeCost(gbp, upTo);
  const known = time ?? cost;
  // Without a commute there is no travel cost either, so one reason is enough.
  if (known === null) return cannotCompare(String(mins));
  const toHome = `${known} ${known.startsWith("About") ? "as" : "than"} home`;
  if (time === null || cost === null) {
    const sub = time
      ? `Cost not compared: ${gbp}`
      : `Commute not compared: ${mins}`;
    return { line: `${toHome}. ${sub}`, text: known, sub };
  }
  const bothDiffer = !`${time}${cost}`.includes("About");
  return {
    line: bothDiffer
      ? `${time} and ${lowerFirst(cost)} than home`
      : `${toHome}, ${lowerFirst(cost)}`,
    text: time,
    sub: cost,
  };
}

function cannotCompare(reason: string): HomeText {
  const text = "Can't compare";
  return { line: `${text} with home: ${reason}`, text, sub: reason };
}

/**
 * Compare an area with home, or say why that is not possible yet. Leave out
 * home's name, which can be an address, because these words can be printed.
 */
export function describeHome(
  area: HexExplanation,
  { home, homeDetails }: HomeView,
  settings: HomeSettings,
): HomeText | null {
  if (!home) return null;
  // A flat near home can still cost more or less than home does.
  const homeHex = getHomeHex(home);
  if (homeHex && area.h3Index === homeHex && area.flatRentGbp === undefined) {
    return { line: "Your current home is in this area", text: "Your home" };
  }
  if (homeDetails === undefined) {
    return { line: "Comparing with home\u2026", text: "\u2026" };
  }
  if (homeDetails === "failed") return cannotCompare("its details didn't load");
  if (homeDetails === "off-map") {
    return cannotCompare("the map doesn't cover it");
  }
  const gaps = getHomeGaps(area, homeDetails, home.housingGbp, settings);
  const beds =
    settings.rentBedrooms === "all"
      ? "typical"
      : `typical ${formatRentBedroomShortLabel(settings.rentBedrooms)}`;
  const words = describeHomeGaps(gaps);
  return {
    ...words,
    ...(home.housingGbp === null && typeof gaps.gbp === "number"
      ? { typical: `Home uses ${beds} costs for its area` }
      : {}),
  };
}
