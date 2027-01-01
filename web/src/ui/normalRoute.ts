import type { HexExplanation } from "../worker/types";
import {
  formatMonthlyGbp,
  getTravelCost,
  type RouteCostOptions,
} from "./monthlyCost";

/** Say which end of the trip has the drive. */
export const describeDrive = (homebound = false): string =>
  `driving ${homebound ? "from" : "to"} the station`;

/**
 * Compare a route that uses high-speed trains with the best one that doesn't,
 * because the time saved can cost far more. Return null for other routes.
 */
export function describeNormalRoute(
  details: HexExplanation,
  twoWorkplaces: boolean,
  options: Omit<RouteCostOptions, "officeWalkMins">,
): string | null {
  const { normalRoute } = details;
  if (!normalRoute) return null;
  const { gbp, upTo } = getTravelCost(normalRoute, twoWorkplaces, options);
  // Say that the price is for travel, as the total cost is shown just below.
  const price =
    gbp === null
      ? "no travel price"
      : `travel ${formatMonthlyGbp(gbp, upTo).replace("Up", "up")}`;
  // Driving can make this route the quicker one, which looks wrong unless the
  // line says so.
  const [drivesA, drivesB] = (["pinAAccessMode", "pinBAccessMode"] as const).map(
    (way) => normalRoute[way] === "drive" && details[way] !== "drive",
  );
  const workplace =
    drivesA && drivesB ? "both workplaces" : `Workplace ${drivesB ? "B" : "A"}`;
  const drive =
    drivesA || drivesB
      ? `${describeDrive(options.homebound)}${twoWorkplaces ? ` for ${workplace}` : ""}, `
      : "";
  return `Without high-speed trains: ${normalRoute.mins} min, ${drive}${price}`;
}
