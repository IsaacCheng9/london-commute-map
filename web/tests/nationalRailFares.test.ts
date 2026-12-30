import { describe, expect, it } from "vitest";
import {
  getFareZone,
  isOneFareChange,
  NATIONAL_RAIL_WALKS,
  OUTSIDE_ZONES,
} from "../src/ui/fareZones";
import {
  getCheapestRange,
  getRailFareGbp,
  getRouteTravelCost,
} from "../src/ui/monthlyCost";
import {
  NATIONAL_RAIL_FARES,
  THROUGH_FARES,
  type RailRide,
} from "../src/ui/nationalRailFares";
import type { RouteLeg, TransitMode } from "../src/worker/types";

const MODES: Readonly<Record<string, TransitMode>> = {
  Tube: "tube",
  DLR: "dlr",
  Overground: "overground",
  Elizabeth: "elizabeth",
};
const UNCONFIRMED = "Fare not confirmed for this mix of National Rail and TfL";

/** Read rides such as "Southern: Balham; Clapham Junction; Victoria". */
function rides(route: string): RailRide[] {
  return route.split(" + ").map((ride) => {
    const [name, stops] = ride.split(": ") as [string, string];
    return {
      mode: MODES[name] ?? "national_rail",
      routeName: `${name} to Somewhere`,
      stops: stops.split("; "),
    };
  });
}

const legs = (route: string): RouteLeg[] =>
  rides(route).map(({ mode, routeName, stops }) => ({
    mode,
    routeName,
    fromStop: stops[0]!,
    toStop: stops.at(-1)!,
    viaStops: stops.slice(1, -1),
    durationMins: 10,
    cancelRatePct: 1,
    p90DelayMins: 2,
  }));

/** Run the same route from the other end. */
const reverse = (route: string) =>
  rides(route)
    .map((ride) => ({ ...ride, stops: [...ride.stops].reverse() }))
    .reverse();

describe("National Rail fare tables", () => {
  // Copy of the March 2026 "TOC" and "Through" peak columns of Table A1.
  it.each([
    [1, [3.7, 3.9, 4.6, 5.3, 6.6, 8.5], [5.5, 5.9, 6.6, 7.3, 8.8, 10.4]],
    [2, [3, 3.6, 4, 4.8, 5.5], [3, 3.6, 4, 4.8, 5.5]],
    [3, [3, 3.6, 4, 4.8], [3, 3.6, 4, 4.8]],
    [4, [3, 3.6, 4], [3, 3.6, 4]],
    [5, [3, 3.6], [3, 3.6]],
    [6, [3], [3]],
  ])("match TfL's table from Zone %i", (low, nationalRail, through) => {
    nationalRail.forEach((gbp, index) => {
      const zones = [String(low), String(low + index)];
      expect(getCheapestRange(zones, NATIONAL_RAIL_FARES.peak).gbp).toBe(gbp);
      expect(getCheapestRange(zones, THROUGH_FARES.peak).gbp).toBe(
        through[index],
      );
    });
  });
});

describe("off-peak fares", () => {
  // Copy of the March 2026 "TOC" and "Through" off-peak columns of Table A1.
  it.each([
    [1, [3, 3.2, 3.7, 4, 4.4, 5.2], [4.8, 5.1, 5.4, 5.9, 6.3, 7]],
    [2, [2.7, 3, 3.2, 3.7, 3.9], [2.7, 3, 3.2, 3.7, 3.9]],
    [3, [2.7, 3, 3.2, 3.7], [2.7, 3, 3.2, 3.7]],
    [4, [2.7, 3, 3.2], [2.7, 3, 3.2]],
    [5, [2.7, 3], [2.7, 3]],
    [6, [2.7], [2.7]],
  ])("match TfL's table from Zone %i", (low, nationalRail, through) => {
    expect(Object.values(NATIONAL_RAIL_FARES.offPeak[low]!)).toEqual(
      nationalRail,
    );
    expect(Object.values(THROUGH_FARES.offPeak[low]!)).toEqual(through);
  });

  // From TfL's fare finder, read on 30 December 2026.
  it.each([
    ["South Western Railway: Surbiton; Waterloo", 5.2],
    ["South Western Railway: Surbiton; Waterloo + Tube: Waterloo; Bank", 7],
    ["c2c: Upminster; Barking; Fenchurch Street", 4],
    // Changes on the edge of Zone 1, from Zones 3, 5 and 6.
    ["Southern: Balham; Vauxhall + Tube: Vauxhall; Oxford Circus", 5.4],
    ["Southern: East Croydon; Vauxhall + Tube: Vauxhall; Oxford Circus", 6.3],
    ["South Western Railway: Surbiton; Vauxhall + Tube: Vauxhall; Bank", 6.7],
  ])("prices %s at %d", (route, gbp) => {
    expect(getRailFareGbp(rides(route), true)).toBe(gbp);
  });
});

describe("getRailFareGbp", () => {
  // Peak fares from TfL's fare finder, read on 30 December 2026.
  it.each([
    // National Rail only.
    ["South Western Railway: Wimbledon; Clapham Junction; Waterloo", 4.6],
    ["Southeastern: Lewisham; Denmark Hill; Victoria", 3.9],
    ["Southeastern: London Waterloo East; Charing Cross", 3.7],
    ["Southeastern: Lewisham; Blackheath; Abbey Wood", 3.6],
    ["Southern: Norwood Junction; London Bridge", 5.3],
    ["Southern: East Croydon; Clapham Junction; Shepherd's Bush", 4.8],
    ["Great Northern: Alexandra Palace; Finsbury Park; Moorgate", 4.6],
    ["Thameslink: Cricklewood; West Hampstead Thameslink", 3.6],
    // National Rail and the Overground, with no Tube.
    ["Southern: Balham; Clapham Junction + Overground: Clapham Junction; Shepherd's Bush", 3.6],
    // A loop train that goes out to Zone 5 and back.
    ["Thameslink: Sutton Common; Sutton; Mitcham Junction; Blackfriars; King's Cross St Pancras", 5.3],
    // Lines and operators that charge TfL's fares.
    ["c2c: Upminster; Barking; Fenchurch Street", 5.9],
    ["c2c: Limehouse; London Fenchurch Street", 3.1],
    ["Greater Anglia: Northumberland Park; Tottenham Hale; Liverpool Street", 3.9],
    ["Chiltern: Northolt Park; Marylebone", 5.3],
    ["London Northwestern: Harrow & Wealdstone; Euston", 5.3],
    ["Great Western Railway: South Greenford; West Ealing", 2.5],
    ["Great Northern: Finsbury Park; Moorgate", 3.6],
    ["Thameslink: Elephant & Castle; Farringdon", 3.1],
    ["Southern: Clapham Junction; Shepherd's Bush", 2.3],
    ["Southern: Forest Hill; Norwood Junction", 2.5],
    ["Southeastern: Peckham Rye; Denmark Hill", 2.3],
    ["c2c: Barking; West Ham + Tube: West Ham; Bank", 4.8],
    // Outer stations that share gates with the Tube or DLR.
    ["Thameslink: Wimbledon; Blackfriars; Farringdon", 3.9],
    ["Thameslink: Abbey Wood; London Bridge; Farringdon", 4.8],
    // National Rail and TfL through Zone 1.
    ["South Western Railway: Surbiton; Waterloo + Tube: Waterloo; Bank", 10.4],
    ["South Western Railway: Wimbledon; Waterloo + Tube: Waterloo; Bank", 6.6],
    ["Southern: East Croydon; Victoria + Tube: Victoria; Oxford Circus", 8.8],
    ["Great Northern: Palmers Green; Highbury & Islington + Tube: Highbury & Islington; Oxford Circus", 7.3],
    ["Southeastern: Belvedere; Abbey Wood + Elizabeth: Abbey Wood; Tottenham Court Road", 8.8],
    // Changes on the edge of Zone 1.
    ["South Western Railway: Surbiton; Vauxhall + Tube: Vauxhall; Bank", 8.4],
    ["Southern: East Croydon; Battersea Park + Tube: Battersea Power Station; Oxford Circus", 7.7],
    ["Thameslink: Tulse Hill; Elephant & Castle + Tube: Elephant & Castle; Oxford Circus", 6.5],
    // The cheaper fare needs the rest of the trip to stay in Zone 1.
    ["South Western Railway: Surbiton; Vauxhall + Tube: Vauxhall; Victoria; Finsbury Park", 10.4],
    // The train must not have passed through Zone 1 already.
    ["Thameslink: Hendon; Farringdon; Elephant & Castle + Tube: Elephant & Castle; Waterloo", 6.6],
    // Short changes to the Tube in the City.
    ["Thameslink: Tulse Hill; Farringdon + Tube: Farringdon; Liverpool Street", 4.6],
    ["Great Northern: Palmers Green; Finsbury Park + Tube: Finsbury Park; King's Cross St Pancras", 5.3],
    ["Thameslink: Hendon; Kentish Town + Tube: Kentish Town; King's Cross St Pancras", 6.6],
    ["Great Northern: Palmers Green; Moorgate + Tube: Moorgate; Farringdon", 5.3],
    // TfL cannot see a change at Abbey Wood.
    ["Southeastern: Belvedere; Abbey Wood + Elizabeth: Abbey Wood; Farringdon", 6.6],
    ["Southeastern: Plumstead; Abbey Wood + Elizabeth: Abbey Wood; Liverpool Street", 5.3],
    ["Southeastern: Erith; Abbey Wood + Elizabeth: Abbey Wood; Liverpool Street + Tube: Liverpool Street; Moorgate", 8.5],
    // Changing at Farringdon has a price without Blackfriars or within Zone 1.
    ["Thameslink: Mill Hill Broadway; Farringdon + Elizabeth: Farringdon; Stratford", 7.3],
    ["Thameslink: Denmark Hill; Blackfriars; Farringdon + Elizabeth: Farringdon; Bond Street", 5.9],
    // Canary Wharf without Zone 1.
    ["Southeastern: Bexleyheath; Lewisham + DLR: Lewisham; Canary Wharf", 4.8],
    ["Southeastern: Erith; Abbey Wood + Elizabeth: Abbey Wood; Canary Wharf", 5.5],
  ])("prices %s at %d both ways", (route, gbp) => {
    expect(getRailFareGbp(rides(route))).toBeCloseTo(gbp);
    expect(getRailFareGbp(reverse(route))).toBeCloseTo(gbp);
  });

  it.each([
    // TfL charges 6.60 here even though the route avoids Zone 1.
    "South Western Railway: Mortlake; Richmond + Tube: Richmond; Hammersmith",
    // TfL's price is 4.00, not 4.80.
    "Southeastern: Belvedere; Abbey Wood + Elizabeth: Abbey Wood; Whitechapel; Stratford",
    // TfL cannot tell these from cheaper routes.
    "Thameslink: Denmark Hill; Blackfriars; Farringdon + Elizabeth: Farringdon; Stratford",
    "Thameslink: Wimbledon; Blackfriars; Farringdon + Elizabeth: Farringdon; Bond Street",
    "Southeastern: London Bridge; Greenwich + DLR: Greenwich; Crossharbour",
    "Thameslink: Wimbledon; Blackfriars; Farringdon + Tube: Farringdon; Liverpool Street",
    "Thameslink: Wimbledon; Blackfriars; Kentish Town + Tube: Kentish Town; Archway",
    "Southeastern: Woolwich Arsenal; Greenwich + DLR: Greenwich; Canary Wharf",
    "Southeastern: Woolwich Arsenal; Abbey Wood + Elizabeth: Abbey Wood; Bond Street",
  ])("gives no price for %s", (route) => {
    expect(getRailFareGbp(rides(route))).toBe(UNCONFIRMED);
    expect(getRailFareGbp(reverse(route))).toBe(UNCONFIRMED);
    expect(getRouteTravelCost(legs(route), 5)).toEqual({
      gbp: null,
      note: UNCONFIRMED,
    });
  });
});

describe("getRouteTravelCost with National Rail", () => {
  // Worked out by hand as fare x 2, up to the daily cap, x days x 52 / 12, then
  // compared with the monthly Travelcard.
  it.each([
    // 4.60: 9.20 a day, against 201.60.
    ["South Western Railway: Wimbledon; Waterloo", 39.87, 119.6, 199.33, "Pay as you go, Zones 1-3"],
    // 3.90: 7.80 a day, against 171.70.
    ["Southeastern: Lewisham; Peckham Rye; Victoria", 33.8, 101.4, 169, "Pay as you go, Zones 1-2"],
    // 6.60: 13.20 a day, against 293.40.
    ["Southern: East Croydon; Clapham Junction; Victoria", 57.2, 171.6, 286, "Pay as you go, Zones 1-5"],
    // 10.40: capped at 16.30 a day, against 313.40.
    ["South Western Railway: Surbiton; Waterloo + Tube: Waterloo; Bank", 70.63, 211.9, 313.4, "Zones 1-6 Travelcard"],
    // 7.70: capped at 15.30 a day, against 293.40.
    ["South Western Railway: Twickenham; Vauxhall + Tube: Vauxhall; Victoria", 66.3, 198.9, 293.4, "Zones 1-5 Travelcard"],
    // 5.30: 10.60 a day, against 246.60.
    ["Great Northern: Palmers Green; Finsbury Park; Moorgate", 45.93, 137.8, 229.67, "Pay as you go, Zones 1-4"],
    // 5.90: 11.80 a day, against 313.40.
    ["c2c: Upminster; Fenchurch Street", 51.13, 153.4, 255.67, "Pay as you go, Zones 1-6"],
    // 4.80: 9.60 a day, against 170.90.
    ["Southeastern: Bexleyheath; Lewisham + DLR: Lewisham; Canary Wharf", 41.6, 124.8, 170.9, "Zones 2-5 Travelcard"],
    // 6.60: capped at 10.50 a day, against 201.60.
    ["Southern: Norbury; Victoria + Tube: Victoria; Oxford Circus", 45.5, 136.5, 201.6, "Zones 1-3 Travelcard"],
    // 5.30: 10.60 a day, against 293.40.
    ["London Northwestern: Harrow & Wealdstone; Euston", 45.93, 137.8, 229.67, "Pay as you go, Zones 1-5"],
  ])("prices %s for 1, 3 and 5 days", (route, one, three, five, note) => {
    const price = (days: number) =>
      getRouteTravelCost(legs(route), 5, { officeDays: days });
    expect(price(1).gbp).toBe(one);
    expect(price(3).gbp).toBe(three);
    expect(price(5)).toEqual({ gbp: five, note });
  });

  it("adds a second fare when a bus separates two trains", () => {
    const [first, last] = legs(
      "Southern: Balham; Clapham Junction + South Western Railway: Vauxhall; Waterloo",
    ) as [RouteLeg, RouteLeg];
    const bus: RouteLeg = { ...first, mode: "bus", routeName: "77" };
    // 2 x (3.60 + 1.85 + 3.70) is 18.30, but the Zones 1-2 cap is 8.90. Balham
    // is in Zone 3, so the 10.50 cap applies.
    expect(getRouteTravelCost([first, bus, last], 5, { officeDays: 1 })).toEqual({
      gbp: 45.5,
      note: "Pay as you go, Zones 1-3 + bus",
    });
  });

  it.each([
    ["Heathrow Express: Heathrow Terminal 5; Paddington", "Special fares apply on the Heathrow Express"],
    ["Southeastern: Stratford International; King's Cross St Pancras", "Special fares apply on high-speed trains"],
    ["Gatwick Express: Gatwick Airport (Gatwick Express); Victoria", "Special fares apply on the Gatwick Express"],
    ["Southern: Gatwick Airport (Southern); Victoria", "Gatwick Airport is outside Zones 1-9"],
    ["Southeastern: Dartford; London Bridge", "Fare not confirmed for Dartford"],
    ["New Railway: Balham; Victoria", "Fares not confirmed for New Railway"],
  ])("gives a plain reason for no price on %s", (route, note) => {
    // Check from London too, because the reason must not depend on direction.
    const home = legs(route).map((leg) => ({
      ...leg,
      fromStop: leg.toStop,
      toStop: leg.fromStop,
    }));
    expect(getRouteTravelCost(legs(route), 5)).toEqual({ gbp: null, note });
    expect(getRouteTravelCost(home, 5)).toEqual({ gbp: null, note });
  });
});

describe("National Rail stations", () => {
  it.each([
    ["Lewisham (Southeastern)", "2/3"],
    ["London Waterloo East (Southeastern)", "1"],
    ["London Fenchurch Street (c2c)", "1"],
    ["Hayes (Kent) (Southeastern)", "5"],
    ["Queenstown Road (Battersea) (South Western Railway)", "2"],
    ["Brent Cross West (Thameslink)", "3"],
    ["Bethnal Green Rail (Weaver)", "2"],
    ["Bowes Park (Great Northern)", "3/4"],
    ["Purley Oaks (Southern)", "6"],
    ["Gatwick Airport (Thameslink)", OUTSIDE_ZONES],
    // Keep names that start with London but are not a terminus.
    ["London Bridge (Southern)", "1"],
    ["London Fields (Weaver)", "2"],
  ])("puts %s in Zone %s", (name, zone) => {
    expect(getFareZone(name)).toBe(zone);
  });

  it("continues one fare only through National Rail gates", () => {
    const walk = (from: string, to: string, nationalRail: boolean) =>
      [isOneFareChange(from, to, nationalRail), isOneFareChange(to, from, nationalRail)];
    expect(walk("London Waterloo East", "Waterloo (Jubilee)", true)).toEqual([true, true]);
    expect(walk("London Fenchurch Street (c2c)", "Tower Hill", true)).toEqual([true, true]);
    expect(walk("Baker Street", "Marylebone (Chiltern)", true)).toEqual([true, true]);
    expect(walk("Baker Street", "Marylebone (Bakerloo)", false)).toEqual([false, false]);
    expect(walk("Battersea Park", "Queenstown Road (Battersea)", true)).toEqual([false, false]);
    expect(walk("City Thameslink", "St. Paul's", true)).toEqual([false, false]);
  });

  it("only links stations it knows", () => {
    const names = [...NATIONAL_RAIL_WALKS].flatMap((pair) => pair.split(","));
    expect(names.filter((name) => !getFareZone(name))).toEqual([]);
  });
});
