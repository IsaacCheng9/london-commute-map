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
  { rentBedrooms, twoWorkplaces, travel }: HomeSettings,
  housingGbp: number | null = null,
): number | string {
  const travelGbp = getTravelCost(exp, twoWorkplaces, travel).gbp;
  const rent = getRentForBand(exp, rentBedrooms);
  const bandD = exp.neighbourhood?.councilTaxBandDGbp;
  const typical = housingGbp === null;
  const missing = [
    ...(typical && !(rent > 0) ? ["rent"] : []),
    ...(typical && getMonthlyCouncilTaxGbp(bandD) === null
      ? ["council tax"]
      : []),
    ...(travelGbp === null ? ["travel cost"] : []),
  ];
  if (missing.length > 0) return `no ${missing.join(" or ")} for ${place}`;
  return typical
    ? getMonthlyTotal(rent, bandD, travelGbp)!.gbp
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
  return {
    mins: subtract(getMins(area, "this area"), getMins(home, "home")),
    gbp: subtract(
      getMonthlyGbp(area, "this area", settings),
      getMonthlyGbp(home, "home", settings, housingGbp),
    ),
  };
}

/** Put the differences into words. */
export function describeHomeGaps({ mins, gbp }: HomeGaps): HomeText {
  const time =
    typeof mins === "string"
      ? null
      : Math.abs(mins) < MIN_SHOWN_MINS
        ? "About the same commute"
        : `${Math.abs(mins)} min ${mins < 0 ? "quicker" : "slower"}`;
  const cost =
    typeof gbp === "string"
      ? null
      : Math.abs(gbp) < MIN_SHOWN_GBP
        ? "About the same cost"
        : `\u00a3${Math.abs(gbp).toLocaleString("en-GB")} a month ${gbp < 0 ? "less" : "more"}`;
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
      ? `${time} and ${cost} than home`
      : `${toHome}, ${cost.replace("About", "about")}`,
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
  // A listing near home can still cost more or less than home does.
  if (
    area.h3Index === getHomeHex(home) &&
    area.listingRentGbp === undefined
  ) {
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
  const usesListing =
    area.listingRentGbp !== undefined && typeof gaps.gbp === "number";
  return {
    ...words,
    ...(usesListing && {
      sub: [words.sub, "Listing's rent"].filter(Boolean).join(" \u00b7 "),
    }),
    ...(home.housingGbp === null && typeof gaps.gbp === "number"
      ? { typical: `Home uses ${beds} costs for its area` }
      : {}),
  };
}
