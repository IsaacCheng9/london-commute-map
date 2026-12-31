/** Work out what several parts of the area details need. */
import type { AreaDetailsView } from "../../app/areaDetails";
import {
  getModeMinutes,
  getMonthlyCouncilTaxGbp,
  getRentForBand,
  isHomebound,
} from "../../worker/types";
import { getJourneys, isDirectWalkOnly, type Journey } from "../journeys";
import {
  getMonthlyTotal,
  getTravelCost,
  type MonthlyTotal,
  type TravelCost,
} from "../monthlyCost";
import { normalizeOutcode } from "../propertyLinks";

/** What an area costs a month, with null for each part that is not known. */
export interface AreaCosts {
  readonly rent: number | null;
  readonly monthlyTax: number | null;
  readonly travel: TravelCost;
  readonly total: MonthlyTotal | null;
}

/** List what sets the price of a commute, apart from its route. */
export function getTravelOptions({ travel, times, trip }: AreaDetailsView) {
  const { officeDays, railcard, parkingGbp } = travel;
  const homebound = isHomebound(trip);
  return { officeDays, railcard, parkingGbp, times, homebound };
}

/** Price each part of living here, and add up the parts that are known. */
export function getCosts(view: AreaDetailsView): AreaCosts {
  const { details, rentBedrooms, pinB } = view;
  const rent = getRentForBand(details, rentBedrooms);
  const bandD = details.neighbourhood?.councilTaxBandDGbp;
  const travel = getTravelCost(details, pinB !== null, getTravelOptions(view));
  return {
    rent: rent > 0 ? rent : null,
    monthlyTax: getMonthlyCouncilTaxGbp(bandD),
    travel,
    total: getMonthlyTotal(rent, bandD, travel.gbp),
  };
}

/** Return the chosen time to arrive at work, or to leave it. */
export const getTripMins = ({ trip, times }: AreaDetailsView): number =>
  times[isHomebound(trip) ? "eveningDepartMins" : "morningArriveMins"];

export const isWalkOnly = ({ legs, walkMins, directWalkMins }: Journey): boolean =>
  isDirectWalkOnly(legs, walkMins, directWalkMins);

/** Tell whether the way shown in the heading is a walk without a ride. */
export function isShownWalkOnly({
  details,
  mode,
  pinA,
  pinB,
}: AreaDetailsView): boolean {
  const { bestStationName, walkMins } = details;
  const journeys = getJourneys(details, pinA, pinB);
  if (!pinB) return isWalkOnly(journeys[0]);
  return (
    getModeMinutes(details, mode) === walkMins &&
    journeys.some(
      (journey) =>
        isWalkOnly(journey) &&
        journey.stationName === bestStationName &&
        journey.walkMins === walkMins,
    )
  );
}

/** Name the borough and postcode area, as far as they are known. */
export function getAreaNames({
  details: { neighbourhood },
}: AreaDetailsView): string[] {
  const outcode = neighbourhood?.outcode;
  return [
    neighbourhood?.boroughName?.trim(),
    normalizeOutcode(outcode) ?? outcode?.trim(),
  ].filter((name): name is string => Boolean(name));
}
