import type { HexExplanation } from "../worker/types";
import {
  formatMonthlyGbp,
  getTravelCost,
  type RouteCostOptions,
} from "./monthlyCost";

/**
 * Compare a route that uses high-speed trains with the best one that doesn't,
 * because the time saved can cost far more. Return null for other routes.
 */
export function describeNormalRoute(
  { normalRoute }: HexExplanation,
  twoWorkplaces: boolean,
  options: Omit<RouteCostOptions, "officeWalkMins">,
): string | null {
  if (!normalRoute) return null;
  const { gbp, upTo } = getTravelCost(normalRoute, twoWorkplaces, options);
  // Say that the price is for travel, as the total cost is shown just below.
  const price =
    gbp === null
      ? "no travel price"
      : `travel ${formatMonthlyGbp(gbp, upTo).replace("Up", "up")}`;
  return `Without high-speed trains: ${normalRoute.mins} min, ${price}`;
}
