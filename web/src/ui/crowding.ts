import { stripPlatformSuffix } from "../worker/transitNetwork";
import type { HexExplanation, RouteLeg } from "../worker/types";

interface CrowdingFigures {
  /** Minutes past midnight on a weekday. */
  readonly times: readonly number[];
  /** Passengers per train at each time, in tens, by line and "A > B". */
  readonly lines: Readonly<
    Record<string, Readonly<Record<string, readonly (number | null)[]>>>
  >;
}

/**
 * Seats on each line's trains, and the floor area for standing passengers in
 * square metres. Leave out the DLR, Lioness and Weaver lines, which mix long
 * and short trains, so the number of seats depends on the train.
 *
 * Tube sources: TfL's rolling stock information sheets, 4th edition
 * (https://foi.tfl.gov.uk/FOI-0237-2223/RS%20Info%20Sheets%204%20Edition.pdf).
 * These count fixed seats, as the floor area includes tip-up ones. Newer
 * Piccadilly line trains had no published figures in December 2026.
 */
const TRAINS: Readonly<
  Record<string, { readonly seats: number; readonly standingM2: number }>
> = {
  // 1972 stock.
  "Bakerloo line": { seats: 268, standingM2: 116.6 },
  // 1992 stock.
  "Central line": { seats: 272, standingM2: 155 },
  // S7 stock. The sheet allows 789 people at 5 per square metre.
  "Circle line": { seats: 256, standingM2: 157.8 },
  "District line": { seats: 256, standingM2: 157.8 },
  "Hammersmith & City line": { seats: 256, standingM2: 157.8 },
  // 1996 stock.
  "Jubilee line": { seats: 234, standingM2: 145.9 },
  // S8 stock. The sheet allows 870 people at 5 per square metre.
  "Metropolitan line": { seats: 306, standingM2: 174 },
  // 1995 stock.
  "Northern line": { seats: 200, standingM2: 110.4 },
  // 1973 stock.
  "Piccadilly line": { seats: 228, standingM2: 114 },
  // 2009 stock. The sheet allows 734 people at 5 per square metre.
  "Victoria line": { seats: 252, standingM2: 146.8 },
  // 1992 stock with four cars.
  "Waterloo & City line": { seats: 136, standingM2: 74 },
  // Class 345 with 1,043 standing, at 4 people per square metre. The sheet
  // counts 42 tip-up and perch seats among the 454.
  // https://foi.tfl.gov.uk/FOI-0416-2223/Class%20345%20Data%20Sheet%20ver%203.pdf
  // https://board.tfl.gov.uk/documents/s20504/elc-20230725-part-1-item10-elizabeth-line-passenger-usage-insight.pdf
  "Elizabeth line": { seats: 454, standingM2: 260.8 },
  // Class 378 with 906 standing, at 7 people per square metre by the doors and
  // 6 elsewhere, so take 6.5. The area is between 129 and 151.
  // https://foi.tfl.gov.uk/FOI-0117-2425/Class%20378%20Data%20Sheet.pdf
  Mildmay: { seats: 186, standingM2: 139.4 },
  Windrush: { seats: 186, standingM2: 139.4 },
  // Class 710 with four cars and 489 standing. The sheet gives no density, so
  // assume 4 people per square metre, as for the same maker's Class 345.
  // https://foi.tfl.gov.uk/FOI-0117-2425/Class%20710%20Stock%20Information%20Sheet.pdf
  Suffragette: { seats: 189, standingM2: 122.3 },
};

export const crowdingNote =
  "How busy is the fullest part of the journey at the time you would be there. It is an average for a typical autumn 2025 day from Transport for London (TfL), estimated from ticket data, not a prediction for one train. Standing likely starts with a quarter of the seats free, as people don't spread out evenly. Busy means 1 to 2 people standing in each square metre, Very busy 2 to 3 and Packed even more. There are no figures for National Rail, buses, trams or River Bus, or for the DLR, Liberty, Lioness and Weaver lines. Stretches with fewer than three trains an hour are not known either.";

interface BusiestHop {
  readonly from: string;
  readonly to: string;
  readonly passengers: number;
  readonly seats: number;
  /** People standing per square metre, or below 0 while seats are left. */
  readonly density: number;
}

/** Name the band for a number of people standing per square metre. */
function nameBand(density: number): string {
  if (density < -0.25) return "Seats usually free";
  if (density < 1) return "Standing likely";
  if (density < 2) return "Busy";
  return density < 3 ? "Very busy" : "Packed";
}

export const stationName = (stop: string) => stripPlatformSuffix(stop) ?? stop;
/** Drop the destination, as in "Victoria line to Brixton". */
export const lineName = (leg: RouteLeg) => leg.routeName.replace(/ to .*/, "");

/** Name a ride that has no figures, for "National Rail part not known". */
function nameRide(leg: RouteLeg): string {
  if (leg.mode === "national_rail") return "National Rail";
  if (leg.mode === "bus" || leg.mode === "tram") return leg.mode;
  if (leg.mode === "river_bus") return "River Bus";
  const line = lineName(leg);
  return leg.mode === "overground" ? `${line} line` : line;
}

/** Find the fullest hop of a ride, or null unless every hop is known. */
function findBusiestHop(
  leg: RouteLeg,
  figures: CrowdingFigures,
): BusiestHop | null {
  const line = lineName(leg);
  const train = TRAINS[line];
  // Circle trains share figures with Hammersmith & City ones.
  const hops =
    figures.lines[line === "Circle line" ? "Hammersmith & City line" : line];
  const { departureMins, viaStops, viaDepartureMins } = leg;
  // Without the real train, the stops and times would be guesses.
  if (!train || !hops || !viaStops || !viaDepartureMins) return null;
  if (departureMins === undefined) return null;
  const stops = [leg.fromStop, ...viaStops, leg.toStop].map(stationName);
  const departures = [departureMins, ...viaDepartureMins];
  let busiest: BusiestHop | null = null;
  for (const [index, mins] of departures.entries()) {
    const [from, to] = [stops[index]!, stops[index + 1]!];
    const column = figures.times.findIndex((time) => Math.abs(time - mins) <= 15);
    const tens = hops[`${from} > ${to}`]?.[column] ?? null;
    if (tens === null) return null;
    const passengers = tens * 10;
    const spare = passengers - train.seats;
    const density = spare / (spare < 0 ? train.seats : train.standingM2);
    if (!busiest || density > busiest.density) {
      busiest = { from, to, passengers, seats: train.seats, density };
    }
  }
  return busiest;
}

interface CrowdingSummary {
  readonly band: string;
  /** Name the fullest hop and its train, unless nothing is known. */
  readonly hop?: BusiestHop;
  /** Say which parts of the journeys have no figures. */
  readonly gaps: string;
}

/**
 * Describe the fullest part of a journey, or of the busier of two, or return
 * null when nobody rides anything.
 */
export function summariseCrowding(
  { legs, pinBLegs }: Pick<HexExplanation, "legs" | "pinBLegs">,
  figures: CrowdingFigures | undefined,
): CrowdingSummary | null {
  let hop: BusiestHop | undefined;
  let busier = "";
  const gaps: string[] = [];
  for (const [index, journey] of [legs, pinBLegs ?? []].entries()) {
    const workplace = pinBLegs ? `${index ? "B" : "A"}: ` : "";
    const unknown = new Set<string>();
    for (const leg of journey) {
      if (!leg.mode) continue;
      const busiest = figures && findBusiestHop(leg, figures);
      if (!busiest) unknown.add(nameRide(leg));
      else if (!hop || busiest.density > hop.density) {
        hop = busiest;
        busier = workplace;
      }
    }
    if (unknown.size > 0) {
      const names = [...unknown].join(" and ");
      const text = `${names} part${unknown.size > 1 ? "s" : ""} not known`;
      const gap = text.charAt(0).toUpperCase() + text.slice(1);
      // Say a gap that both workplaces share only once.
      if (gaps[0] === `A: ${gap}`) gaps[0] = `${gap} for A or B`;
      else gaps.push(workplace + gap);
    }
  }
  if (hop) {
    return { band: busier + nameBand(hop.density), hop, gaps: gaps.join(". ") };
  }
  return gaps.length > 0 ? { band: "Not known", gaps: "" } : null;
}

/** Round to what an average can support, such as "about 600 people". */
function formatPeople({ passengers }: BusiestHop): string {
  if (passengers < 10) return "fewer than 10 people";
  const step = passengers < 100 ? 10 : 50;
  const people = Math.round(passengers / step) * step;
  return `about ${people.toLocaleString("en-GB")} people`;
}

let figures: CrowdingFigures | undefined;

/**
 * Pass the summary of a journey to a function. Download the figures for the
 * first journey that could have any, and go without them if that fails.
 */
function withSummary(
  explanation: HexExplanation,
  use: (summary: CrowdingSummary | null) => void,
): void {
  const { legs, pinBLegs = [] } = explanation;
  const finish = () => use(summariseCrowding(explanation, figures));
  if (figures || ![...legs, ...pinBLegs].some((leg) => TRAINS[lineName(leg)])) {
    return finish();
  }
  import("./crowding.json")
    .then((module) => {
      figures = module.default as CrowdingFigures;
    })
    .catch(() => {})
    .then(finish);
}

/** Build the line in area details, or nothing for a journey without rides. */
export function buildCrowdingLine(explanation: HexExplanation): HTMLElement | "" {
  // Every ride counts as unknown without figures, so null means no rides.
  if (!summariseCrowding(explanation, undefined)) return "";
  const line = document.createElement("p");
  line.className = "inspector-disclosure__text inspector-crowding";
  line.textContent = "How busy: \u2026";
  withSummary(explanation, (summary) => {
    const { band, hop, gaps } = summary!;
    const value = document.createElement("strong");
    value.textContent = band;
    const place = hop
      ? ` between ${hop.from} and ${hop.to}, ${formatPeople(hop)} on a train with ${hop.seats} seats`
      : "";
    line.replaceChildren("How busy: ", value, `${place}.${gaps && ` ${gaps}.`}`);
  });
  return line;
}

/** Fill a comparison cell with the band, and the figures behind it below. */
export function fillCrowdingCell(
  cell: HTMLElement,
  explanation: HexExplanation,
): void {
  const value = cell.querySelector(".comparison-cell__value")!;
  withSummary(explanation, (summary) => {
    value.textContent = summary?.band ?? "No trains";
    value.classList.toggle("is-muted", !summary?.hop);
    if (!summary?.hop) return;
    const { hop, gaps } = summary;
    const sub = document.createElement("span");
    sub.className = "comparison-cell__sub";
    sub.textContent = `${hop.from} to ${hop.to}, ${formatPeople(hop)}, ${hop.seats} seats${gaps && `. ${gaps}`}`;
    cell.append(sub);
  });
}
