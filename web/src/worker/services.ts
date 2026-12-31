/** Whether a name in brackets is a line's, as in "Hammersmith (H&C Line)". */
const LINE_IN_BRACKETS = / \(([^()]* lines?|District and Piccadilly)\)$/i;

/**
 * Split a stop's name from what runs there, which the timetable adds in
 * brackets, as in "Waterloo (Northern)" or "Kensington (Olympia) (Mildmay)".
 */
export function splitStop(
  stop: string,
): readonly [place: string, service: string | undefined] {
  const [, name = stop, service] = /^(.+) \(([^()]+)\)$/.exec(stop) ?? [];
  return [dropLineName(name), service];
}

/** Drop a line that tells two stations apart, once the ride's line is known. */
export const dropLineName = (name: string): string =>
  name.replace(LINE_IN_BRACKETS, "");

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
