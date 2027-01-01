// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  describeAirConditioning,
  summariseAirConditioning,
} from "../src/ui/airConditioning";
import type { RouteLeg, TransitMode } from "../src/worker/types";

function ride(
  mode: TransitMode,
  routeName: string,
  ...stops: readonly string[]
): RouteLeg {
  return {
    mode,
    routeName,
    fromStop: stops[0]!,
    toStop: stops.at(-1)!,
    viaStops: stops.slice(1, -1),
    durationMins: 10,
    cancelRatePct: 0,
    p90DelayMins: 0,
  };
}

const nationalRail = (company: string, route: string, ...stops: string[]) =>
  ride(
    "national_rail",
    `${company} to ${route}`,
    ...stops.map((stop) => `${stop} (${company})`),
  );
const victoria = ride("tube", "Victoria line to Brixton", "Euston", "Victoria");
const elizabeth = ride("elizabeth", "Elizabeth line to Abbey Wood", "Paddington", "Whitechapel");
const mildmay = ride("overground", "Mildmay to Stratford", "Gospel Oak", "Stratford");
const dlr = ride("dlr", "DLR to Lewisham", "Bank", "Lewisham");
const tram = ride("tram", "Tram to Wimbledon Tram", "East Croydon", "Wimbledon");
const bus = ride("bus", "25 to City Thameslink", "Ilford (Bus)", "Stratford (Bus)");
const boat = ride("river_bus", "RB1 to Westminster Pier", "Greenwich", "Bankside");
const walk: RouteLeg = { ...bus, mode: undefined, routeName: "Transfer" };

/** Say every answer, or return null when there is none. */
function readLine(legs: RouteLeg[], pinBLegs?: RouteLeg[]): string | null {
  const answers = describeAirConditioning({ legs, ...(pinBLegs && { pinBLegs }) });
  return answers.map((one) => one.join("")).join(", ") || null;
}
const describeLegs = (...legs: RouteLeg[]) => readLine(legs);

describe("the air conditioning line", () => {
  it.each([
    ["Yes", [walk, elizabeth, walk, mildmay]],
    ["No", [victoria]],
    ["Yes", [nationalRail("Southeastern High Speed", "King's Cross", "Rochester", "King's Cross")]],
    ["Some trains", [dlr]],
    ["Some trams", [tram]],
    ["Yes on Mildmay line, no on Victoria line", [mildmay, victoria]],
    [
      "Some trains on DLR, yes on Elizabeth line and Mildmay line, some trams",
      [dlr, elizabeth, mildmay, tram],
    ],
  ])("says %s", (text, legs) => {
    expect(describeLegs(...legs)).toBe(text);
  });

  it.each([
    [[victoria], "No", ""],
    [[bus, victoria], "No", "on Victoria line"],
    [[mildmay, victoria], "On some lines", "Yes on Mildmay line, no on Victoria line"],
    // These don't promise it on any line.
    [[dlr, victoria], "Some trains", "Some trains on DLR, no on Victoria line"],
    [[victoria, tram], "Some trams", "No on Victoria line, some trams"],
    [
      [victoria, nationalRail("New Railway", "Euston", "Watford", "Euston")],
      ...["None known", "No on Victoria line, not known on New Railway"],
    ],
  ] as [RouteLeg[], string, string][])("leads with one answer for %#", (legs, value, sub) => {
    expect(summariseAirConditioning(describeAirConditioning({ legs }))).toEqual({ value, sub });
  });

  it("names the train when a bus or boat has no answer", () => {
    expect(describeLegs(bus, victoria)).toBe("No on Victoria line");
    expect(describeLegs(boat, dlr)).toBe("Some trains on DLR");
    expect(describeLegs(bus, boat, walk)).toBeNull();
    expect(describeLegs()).toBeNull();
  });

  it("covers both workplaces", () => {
    expect(readLine([victoria], [elizabeth, victoria])).toBe(
      "No on Victoria line, yes on Elizabeth line",
    );
  });

  it("doesn't lead with an answer that is wrong for both workplaces", () => {
    const answers = describeAirConditioning({
      legs: [victoria],
      pinBLegs: [elizabeth],
    });
    // "Part of the way" would be true of neither journey.
    expect(summariseAirConditioning(answers).value).toBe("On some lines");
  });

  it("admits when a new company is not in the table", () => {
    const unknown = nationalRail("New Railway", "Euston", "Watford", "Euston");
    expect(describeLegs(unknown)).toBeNull();
    expect(describeLegs(unknown, victoria)).toBe(
      "Not known on New Railway, no on Victoria line",
    );
  });

  const GWR = "Great Western Railway";
  it.each([
    [GWR, "Paddington", ["Slough", "Paddington"], "Yes"],
    [GWR, "Reading", ["Maidenhead", "Twyford", "Reading"], "Yes"],
    [GWR, "Slough", ["Windsor & Eton Central", "Slough"], "No"],
    [GWR, "Reading", ["Guildford", "Reading"], "No"],
    [GWR, "Reading West", ["Reading", "Reading West"], "Some trains"],
    // Through trains to Reading West only use main line trains.
    [GWR, "Reading West", ["Paddington", "Slough"], "Yes"],
    ["Southeastern", "Hayes (Kent)", ["Charing Cross", "Hayes (Kent)"], "Some trains"],
    ["Southeastern", "Grove Park", ["Bromley North", "Grove Park"], "No"],
    ["Southeastern", "Victoria", ["Orpington", "Penge East", "Victoria"], "No"],
    ["Southeastern", "Charing Cross", ["Marden", "Charing Cross"], "Yes"],
    // Trains that carry on to Marden are the newer ones all the way.
    ["Southeastern", "Marden", ["Charing Cross", "Sevenoaks"], "Yes"],
  ])("tells the trains of %s to %s apart", (company, route, stops, text) => {
    expect(describeLegs(nationalRail(company, route, ...stops))).toBe(text);
  });

  it.each([
    ["Beckton", ["Limehouse", "Blackwall", "Custom House"], "No"],
    ["Canary Wharf DLR", ["Stratford DLR", "Bow Church", "Canary Wharf DLR"], "No"],
    ["Woolwich Arsenal", ["Star Lane", "Canning Town DLR"], "Some trains"],
    [
      "Woolwich Arsenal",
      ["Stratford International DLR", "Stratford DLR", "Canning Town DLR"],
      "Some trains",
    ],
    [
      "Stratford International",
      ["Canning Town DLR", "Stratford DLR", "Stratford International DLR"],
      "Some trains",
    ],
  ])("tells the DLR trains to %s apart", (route, stops, text) => {
    const stations = stops.map((stop) => `${stop} (DLR)`);
    expect(describeLegs(ride("dlr", `DLR to ${route}`, ...stations))).toBe(text);
  });

  it("says where each ride goes when one company has two answers", () => {
    expect(
      describeLegs(
        nationalRail(GWR, "Twyford", "Henley-on-Thames", "Twyford"),
        nationalRail(GWR, "Paddington", "Twyford", "Paddington"),
      ),
    ).toBe(
      "No on Great Western Railway to Twyford, yes on Great Western Railway to Paddington",
    );
  });
});
