const OVERGROUND = /^(Liberty|Lioness|Mildmay|Suffragette|Weaver|Windrush)$/;

/**
 * Name everything that stops running with a route: a whole line such as
 * "Victoria line", a train company such as "Thameslink", or a bus such as
 * "Bus 73". Routes are named after it and where they end, as in "Victoria
 * line to Brixton".
 */
export function nameService(routeName: string): string {
  const name = routeName.split(" to ")[0]!;
  // The same company runs both, but its high-speed trains have their own fares.
  if (name === "Southeastern High Speed") return "Southeastern";
  return OVERGROUND.test(name) ? `${name} line` : name;
}
