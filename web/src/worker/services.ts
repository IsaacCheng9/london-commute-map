/** Finds a line in a station's name, as in "Hammersmith (H&C Line)". */
const LINE_IN_NAME = / (DLR|\(([^()]* lines?|District and Piccadilly)\))$/i;

/**
 * Split a stop's name from what runs there, which the timetable adds in
 * brackets, as in "Waterloo (Northern)" or "Kensington (Olympia) (Mildmay)".
 */
export function splitStop(
  stop: string,
): readonly [place: string, service: string | undefined] {
  const [, name = stop, service] = /^(.+) \(([^()]+)\)$/.exec(stop) ?? [];
  // On a bus, "Shadwell DLR" says which stop it is, not what the ride is on.
  const isDlrBusStop = service === "Bus" && name.endsWith(" DLR");
  return [isDlrBusStop ? name : dropLineName(name), service];
}

/** Drop a line that tells two stations apart, once the ride's line is known. */
export const dropLineName = (name: string): string =>
  name.replace(LINE_IN_NAME, "");

const OVERGROUND = /^(Liberty|Lioness|Mildmay|Suffragette|Weaver|Windrush)$/;

/**
 * Split a route's name into its line and where it ends, as in "Victoria line"
 * and "to Brixton". Buses, and some lines in the demo, only have the first.
 */
export function splitRoute(
  routeName: string,
): readonly [line: string, towards: string | undefined] {
  const [, line = routeName, towards] = /^(.+?) (to .+)$/.exec(routeName) ?? [];
  return [OVERGROUND.test(line) ? `${line} line` : line, towards];
}

/**
 * Name everything that stops running with a route: a whole line such as
 * "Victoria line", a train company such as "Thameslink", or a bus such as
 * "Bus 73".
 */
export function nameService(routeName: string): string {
  const [line] = splitRoute(routeName);
  // The same company runs both, but its high-speed trains have their own fares.
  return line === "Southeastern High Speed" ? "Southeastern" : line;
}
