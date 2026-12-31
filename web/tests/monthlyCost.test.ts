// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createComparisonPanel,
  type ComparisonPanelViewState,
} from "../src/ui/comparison/panel";
import {
  getFareZone,
  isOneFareChange,
  ONE_FARE_WALKS,
  ZONE_1_FARE_PAIRS,
} from "../src/ui/fareZones";
import { notes } from "../src/ui/figureInfo";
import { TestCard as HexInspectorCard } from "./areaCard";
import {
  BUS_TRAM_DAILY_CAP_GBP,
  BUS_TRAM_FARE_GBP,
  BUS_TRAM_PASS_GBP,
  DAILY_CAP_GBP,
  formatHomeZone,
  formatMonthlyGbp,
  getCheapestRange,
  getMonthlyTotal,
  getRailFareGbp,
  getRouteTravelCost,
  getTravelCost,
  TFL_FARES,
  TRAVELCARD_GBP,
} from "../src/ui/monthlyCost";
import { getHomeZone, OUTSIDE_ZONES } from "../src/ui/outerFares";
import { applyRailcard, type Railcard } from "../src/ui/railcard";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import {
  DEFAULT_COMMUTE_TIMES,
  OFFICE_HUBS,
  getOfficeHub,
  hubToPinInput,
  type HexExplanation,
  type ResolvedPin,
  type RouteLeg,
  type TransitMode,
  type WeekdayTrip,
} from "../src/worker/types";

function leg(
  fromStop: string,
  toStop: string,
  viaStops: readonly string[] | undefined = [],
  mode: TransitMode = "tube",
  durationMins = 10,
): RouteLeg {
  return {
    routeName: "Test line",
    mode,
    fromStop,
    toStop,
    viaStops,
    durationMins,
    cancelRatePct: 1,
    p90DelayMins: 2,
  };
}

function explanation(overrides: Partial<HexExplanation> = {}): HexExplanation {
  return {
    h3Index: "89194ad1683ffff",
    bestStationName: "Brixton",
    walkMins: 5,
    scheduledMins: 20,
    p50Mins: 22,
    p90Mins: 25,
    medianRentGbp: 2000,
    medianRent1BedGbp: 2000,
    medianPriceKGbp: 500,
    neighbourhood: { councilTaxBandDGbp: 1200 },
    legs: [leg("Brixton", "Victoria")],
    degradationDriver: "",
    reliabilityNotice: "",
    ...overrides,
  };
}

const NO_CONTACTLESS = "Fare not known, as Guildford has no contactless";

const PIN_A: ResolvedPin = {
  lng: 0,
  lat: 51.5,
  label: "Victoria",
  snappedStationId: "victoria",
  snappedStationName: "Victoria",
  snapWalkMins: 0,
};
const PIN_B: ResolvedPin = { ...PIN_A, label: "Canary Wharf" };

/** Commute from Brixton to Victoria and Stratford to Canary Wharf. */
const TWO_WORKPLACES = explanation({
  pinAStationName: "Brixton",
  pinAWalkMins: 5,
  pinBStationName: "Stratford",
  pinBWalkMins: 6,
  pinBLegs: [leg("Stratford", "Canary Wharf")],
});

describe("getFareZone", () => {
  it.each([
    ["Bank", "1"],
    ["Tottenham Court Road", "1"],
    ["King's Cross St. Pancras", "1"],
    ["King's Cross St Pancras", "1"],
    ["Bank DLR (DLR)", "1"],
    ["Edgware Road (Circle line) (Circle, District, Hammersmith & City)", "1"],
    ["Kensington (Olympia) (District)", "2"],
    ["Stratford", "2/3"],
    ["Amersham (Metropolitan)", "9"],
    ["Reading", undefined],
    ["Wimbledon Tram", "3"],
    ["Wimbledon Tram (Tram)", "3"],
    ["Stratford (Bus)", undefined],
    ["Nowhere", undefined],
  ])("matches %s to %s", (name, zone) => {
    expect(getFareZone(name)).toBe(zone);
  });

  it("knows every demo station and office hub station", () => {
    const engine = new LondonDemoEngine();
    const names = new Set(
      engine
        .computeIsochrone({
          requestId: 1,
          mode: "p90",
          trip: "morning",
          pinA: hubToPinInput(getOfficeHub("bank_monument")),
          pinB: null,
          maxCutoffMins: 60,
        })
        .cells.map((cell) => cell.nearestStationName ?? "missing name"),
    );
    // Guard against the lookup passing because only a few names were found.
    expect(names.size).toBeGreaterThanOrEqual(61);
    expect([...names].filter((n) => getHomeZone(n) === undefined)).toEqual([]);
    expect(
      [...names].filter((n) => getHomeZone(n) === OUTSIDE_ZONES).sort(),
    ).toEqual([
      "Guildford",
      "Hatfield",
      "Maidenhead",
      "Potters Bar",
      "Reading",
      "Sevenoaks",
      "Shenfield",
      "Slough",
      "St Albans City",
      "Watford Junction",
      "Welwyn Garden City",
    ]);
    for (const hub of OFFICE_HUBS) {
      expect(getFareZone(hub.timetableStation)).toMatch(/^\d/);
    }
  });
});

describe("getCheapestRange", () => {
  // Copy of the Monthly column of TfL's "Adult rate prices 2026" PDF.
  it.each([
    [1, [171.7, 171.7, 201.6, 246.6, 293.4, 313.4, 341.4, 402.9, 447]],
    [2, [128.7, 128.7, 142.5, 170.9, 214.7, 222.4, 303, 303]],
    [3, [128.7, 128.7, 142.5, 170.9, 222.4, 303, 303]],
    [4, [128.7, 128.7, 142.5, 160.9, 271.5, 271.5]],
    [5, [128.7, 128.7, 160.9, 271.5, 271.5]],
    [6, [128.7, 160.9, 271.5, 271.5]],
    [7, [160.9, 271.5, 271.5]],
    [8, [271.5, 271.5]],
    [9, [271.5]],
  ])("prices every Travelcard starting at Zone %i", (low, prices) => {
    prices.forEach((gbp, index) => {
      const high = low + index;
      expect(
        getCheapestRange([String(low), String(high)], TRAVELCARD_GBP),
      ).toEqual({ gbp, low, high });
    });
  });

  // Copy of the March 2026 peak column of Tables A1 and A4 in TfL's fares
  // advice, laid out by lowest then highest zone.
  it.each([
    [1, [3.1, 3.6, 3.9, 4.8, 5.3, 5.9, 7.1, 8.7, 8.8]],
    [2, [2.3, 2.5, 3.2, 3.4, 3.8, 5.2, 5.9, 5.9]],
    [3, [2.3, 2.5, 3.2, 3.4, 4.2, 5.1, 5.3]],
    [4, [2.3, 2.5, 3.2, 3.4, 4.2, 4.3]],
    [5, [2.3, 2.5, 3.1, 3.4, 3.7]],
    [6, [2.3, 2.3, 3.1, 3.2]],
    [7, [2.1, 2.3, 2.4]],
    [8, [2.1, 2.3]],
    [9, [2.1]],
  ])("prices every peak fare starting at Zone %i", (low, prices) => {
    prices.forEach((gbp, index) => {
      const zones = [String(low), String(low + index)];
      expect(getCheapestRange(zones, TFL_FARES.peak).gbp).toBe(gbp);
    });
  });

  it("uses the cheaper zone of a boundary station for each journey", () => {
    const range = (...zones: string[]) =>
      getCheapestRange(zones, TRAVELCARD_GBP);
    expect(range("2/3", "1")).toMatchObject({ low: 1, high: 2 });
    expect(range("2/3", "4")).toMatchObject({ low: 3, high: 4 });
    expect(range("2/3", "2/3")).toMatchObject({ gbp: 128.7 });
  });
});

/** One Tube station in each of Zones 1-9. */
const ZONE_STATIONS = [
  "Victoria",
  "Brixton",
  "Tooting Bec",
  "Morden",
  "Stanmore",
  "Uxbridge",
  "Watford",
  "Chalfont & Latimer",
  "Amersham",
];

describe("caps", () => {
  it("has a station in every zone to price", () => {
    expect(ZONE_STATIONS.map(getFareZone)).toEqual([..."123456789"]);
  });

  // Copy of the Monday to Sunday caps in TfL's "Adult rate prices 2026" PDF.
  const WEEKLY_CAPS = [
    [44.7, 44.7, 52.5, 64.2, 76.4, 81.6, 88.9, 104.9, 116.4],
    [33.5, 33.5, 37.1, 44.5, 55.9, 57.9, 78.9, 78.9],
    [33.5, 33.5, 37.1, 44.5, 57.9, 78.9, 78.9],
    [33.5, 33.5, 37.1, 41.9, 70.7, 70.7],
    [33.5, 33.5, 41.9, 70.7, 70.7],
    [33.5, 41.9, 70.7, 70.7],
    [41.9, 70.7, 70.7],
    [70.7, 70.7],
    // Like the Travelcard, use the Zones 8-9 price for Zone 9 only.
    [70.7],
  ];
  const WEEKLY_BUS_CAP = 26.1;

  it("only leaves out caps that cost more than the monthly ticket", () => {
    WEEKLY_CAPS.forEach((caps, index) => {
      const low = index + 1;
      caps.forEach((cap, offset) => {
        expect((cap * 52) / 12).toBeGreaterThan(
          TRAVELCARD_GBP[low]![low + offset]!,
        );
      });
    });
    expect((WEEKLY_BUS_CAP * 52) / 12).toBeGreaterThan(BUS_TRAM_PASS_GBP);
    // A tram can need a wider Travelcard than the cap, but five days at the
    // Zones 1-2 daily cap stay below the weekly one.
    expect(5 * DAILY_CAP_GBP[1]).toBeLessThan(WEEKLY_CAPS[0]![1]!);
  });

  it.each([1, 2, 3, 4, 5])(
    "matches every fare table with weekly caps added for %i days",
    (days) => {
      const pence = (gbp: number) => Math.round(gbp * 100);
      const bus = leg("A (Bus)", "B (Bus)", [], "bus", 61);
      // Leave at 16:00, so that trains after two long bus rides are still peak.
      const times = { ...DEFAULT_COMMUTE_TIMES, eveningDepartMins: 960 };
      const tooHigh: string[] = [];
      let checked = 0;
      // Try up to two fares each way on buses, trams or both with every range
      // of rail zones, and with no rail at all.
      for (const rides of [[], [bus], [bus, bus]]) {
        for (const tram of rides.length > 0 ? [false, true] : [false]) {
          const buses = rides.map((ride, index) =>
            tram && index === 0 ? { ...ride, mode: "tram" as const } : ride,
          );
          const busPence = Math.min(
            2 * buses.length * pence(BUS_TRAM_FARE_GBP),
            pence(BUS_TRAM_DAILY_CAP_GBP),
          );
          const cappedBus = Math.min(days * busPence, pence(WEEKLY_BUS_CAP));
          const check = (
            zones: string,
            legs: RouteLeg[],
            weekly: number,
            ticket: number,
          ) => {
            // A month is 52/12 = 13/3 weeks, so no price ends in half a penny.
            const expected = Math.min(Math.round((weekly * 13) / 3), ticket);
            const extra =
              pence(
                getRouteTravelCost(legs, 5, { officeDays: days, times }).gbp!,
              ) - expected;
            checked += 1;
            if (extra !== 0) tooHigh.push(`${zones} ${rides.length} ${extra}`);
          };
          if (buses.length > 0) {
            check("none", buses, cappedBus, pence(BUS_TRAM_PASS_GBP));
          }
          for (let low = 1; low <= 9; low += 1) {
            for (let high = low; high <= 9; high += 1) {
              const fare = 2 * pence(TFL_FARES.peak[low]![high]!);
              const daily = Math.min(
                busPence + fare,
                pence(DAILY_CAP_GBP[high - 1]!),
              );
              const zones = [String(low), String(high)];
              check(
                `${low}-${high}`,
                [leg(ZONE_STATIONS[high - 1]!, ZONE_STATIONS[low - 1]!), ...buses],
                Math.min(
                  days * daily,
                  pence(WEEKLY_CAPS[low - 1]![high - low]!),
                ),
                pence(
                  getCheapestRange(
                    tram ? [...zones, "3/4/5/6"] : zones,
                    TRAVELCARD_GBP,
                  ).gbp,
                ),
              );
            }
          }
        }
      }
      expect(checked).toBe(229);
      expect(tooHigh).toEqual([]);
    },
  );
});

// Work out expected prices as fare x 2 trips x 5 days x 52 weeks / 12 months.
describe("getRouteTravelCost", () => {
  const bus = leg("Hill (Bus)", "Brixton (Bus)", undefined, "bus");
  const walk = { ...leg("Hill", "Hill"), mode: undefined };
  const tram = leg("Wimbledon Tram", "West Croydon", [], "tram");
  const bus109 = {
    ...leg("West Croydon (Bus)", "Brixton (Bus)", [], "bus"),
    routeName: "109",
  };

  it("uses pay as you go when it is cheaper than the Travelcard", () => {
    // 3.60 a trip is 156.00 a month, against 171.70.
    expect(getRouteTravelCost([leg("Brixton", "Victoria")], 5)).toEqual({
      gbp: 156,
      note: "Pay as you go, Zones 1-2",
    });
  });

  it.each([
    [1, 31.2, "Pay as you go, Zones 1-2"],
    [2, 62.4, "Pay as you go, Zones 1-2"],
    [3, 93.6, "Pay as you go, Zones 1-2"],
    [4, 124.8, "Pay as you go, Zones 1-2"],
    [5, 156, "Pay as you go, Zones 1-2"],
  ])("prices %i days a week from Brixton to Victoria", (days, gbp, note) => {
    const legs = [leg("Brixton", "Victoria")];
    expect(getRouteTravelCost(legs, 5, { officeDays: days })).toEqual({ gbp, note });
  });

  it("switches to a monthly ticket only when enough days are travelled", () => {
    // 5.45 a trip meets the 8.90 daily cap, or 154.27 a month for four days.
    const mixed = [bus, leg("Brixton", "Victoria")];
    expect(getRouteTravelCost(mixed, 5, { officeDays: 4 })).toEqual({
      gbp: 154.27,
      note: "Pay as you go, Zones 1-2 + bus",
    });
    expect(getRouteTravelCost(mixed, 5, { officeDays: 5 }).note).toBe("Zones 1-2 Travelcard");
    // Two bus fares each way meet the 5.55 daily cap: 96.20 a month for four
    // days, against 100.30.
    const ride = leg("A (Bus)", "B (Bus)", [], "bus", 61);
    expect(getRouteTravelCost([ride, ride], 5, { officeDays: 4 })).toEqual({
      gbp: 96.2,
      note: "Pay as you go, bus",
    });
    expect(getRouteTravelCost([ride, ride], 5, { officeDays: 5 }).note).toBe("Bus & Tram Pass");
  });

  it("uses the Travelcard when it is cheaper than pay as you go", () => {
    // 5.20 a trip is 225.33 a month, against 222.40.
    expect(
      getRouteTravelCost([leg("Watford", "Finchley Road", ["Moor Park"])], 5),
    ).toEqual({ gbp: 222.4, note: "Zones 2-7 Travelcard" });
  });

  it("includes zones passed on the way, not just where the ride ends", () => {
    expect(
      getRouteTravelCost([leg("Finsbury Park", "Brixton", ["Victoria"])], 5),
    ).toEqual({ gbp: 156, note: "Pay as you go, Zones 1-2" });
  });

  it("charges less for a route that avoids Zone 1", () => {
    // 2.50 a trip through Zones 2-3, against 3.90 through Zones 1-3.
    const direct = leg("Tooting Bec", "Stockwell", ["Clapham South"]);
    const viaBank = leg("Tooting Bec", "Mile End", ["Bank"]);
    expect(getRouteTravelCost([direct], 5)).toEqual({
      gbp: 108.33,
      note: "Pay as you go, Zones 2-3",
    });
    expect(getRouteTravelCost([viaBank], 5)).toEqual({
      gbp: 169,
      note: "Pay as you go, Zones 1-3",
    });
  });

  it.each([
    ["Camden Town", "Tottenham Court Road", 134.33],
    ["Highbury & Islington (Victoria)", "King's Cross St. Pancras", 134.33],
    ["Oval", "Waterloo", 134.33],
    ["Shadwell (DLR)", "Tower Gateway (DLR)", 134.33],
    ["Stepney Green", "Moorgate", 134.33],
    ["Whitechapel", "Bank / Monument", 134.33],
    ["Brixton", "Victoria", 156],
    ["Camden Town", "Leicester Square", 156],
  ])("charges TfL's fare from %s to %s both ways round", (from, to, gbp) => {
    // Short trips into Zone 1 can cost 3.10 instead of 3.60.
    const note = "Pay as you go, Zones 1-2";
    expect(getRouteTravelCost([leg(from, to)], 5)).toEqual({ gbp, note });
    expect(
      getRouteTravelCost([leg(to, from)], 5, { homebound: true }),
    ).toEqual({ gbp, note });
  });

  it("uses the first and last station when a cheaper pair changes trains", () => {
    const legs = [leg("Camden Town", "Euston"), leg("Euston", "Oxford Circus")];
    expect(getRouteTravelCost(legs, 5).gbp).toBe(134.33);
    // Neither part of this trip sets the fare, even though each is a pair.
    const longer = [leg("Camden Town", "Euston"), leg("Euston", "Brixton")];
    expect(getRouteTravelCost(longer, 5).gbp).toBe(156);
  });

  it("still applies the cap and Travelcard to a cheaper pair", () => {
    // 1.85 + 3.10 a trip meets the 8.90 daily cap, or 192.83 a month.
    const tube = leg("Oval", "Waterloo", ["Kennington"]);
    expect(getRouteTravelCost([bus, tube], 5).gbp).toBe(171.7);
    expect(getRouteTravelCost([tram, bus109, tube], 5).gbp).toBe(192.83);
  });

  it("only lists cheaper pairs between stations it knows", () => {
    expect(ZONE_1_FARE_PAIRS.size).toBe(167);
    const names = [...ZONE_1_FARE_PAIRS].flatMap((pair) => pair.split(","));
    expect(names.filter((name) => !getFareZone(name))).toEqual([]);
  });

  it("counts a boundary station as its cheaper zone", () => {
    // Stratford is in Zones 2 and 3: 2.30, 3.60 and 2.30 a trip.
    const price = (to: string) =>
      getRouteTravelCost([leg("Stratford", to)], 5);
    expect(price("Canary Wharf")).toEqual({
      gbp: 99.67,
      note: "Pay as you go, Zone 2",
    });
    expect(price("Bank")).toEqual({
      gbp: 156,
      note: "Pay as you go, Zones 1-2",
    });
    expect(price("Leyton")).toEqual({
      gbp: 99.67,
      note: "Pay as you go, Zone 3",
    });
  });

  it("charges one fare for changing trains, even on foot", () => {
    const legs = [leg("Brixton", "Stockwell"), walk, leg("Stockwell", "Bank")];
    expect(getRouteTravelCost(legs, 5).gbp).toBe(156);
  });

  it("charges a second fare for a walk that TfL does not link", () => {
    // 3.10 + 5.90 a trip meets the 16.30 daily cap, or 353.17 a month, so the
    // Travelcard wins. One 5.90 fare would be 255.67.
    const work = leg("Victoria (Victoria)", "Warren Street (Victoria)");
    const met = "(Circle, Hammersmith & City, Metropolitan)";
    const from = (stop: string) =>
      leg(`${stop} ${met}`, "Northwood Hills (Metropolitan)");
    const legs = [work, walk, from("Great Portland Street")];
    const card = { gbp: 313.4, note: "Zones 1-6 Travelcard" };
    expect(getRouteTravelCost(legs, 5, { homebound: true })).toEqual(card);
    const linked = [work, walk, from("Euston Square")];
    expect(getRouteTravelCost(linked, 5, { homebound: true })).toEqual({
      gbp: 255.67,
      note: "Pay as you go, Zones 1-6",
    });
  });

  it("adds both pay as you go fares either side of an unlinked walk", () => {
    // 2.10 + 2.10 a trip is 182.00 a month, against 271.50.
    const legs = [
      leg("Chesham", "Amersham"),
      walk,
      leg("Bushey", "Watford High Street"),
    ];
    expect(getRouteTravelCost(legs, 5)).toEqual({
      gbp: 182,
      note: "Pay as you go, Zones 8-9",
    });
  });

  it.each([
    // Different platforms, entrances or names for one station.
    ["Bank (Northern)", "Bank DLR (DLR)", true],
    [
      "Edgware Road (Bakerloo line) (Bakerloo)",
      "Edgware Road (Circle line) (Circle, District, Hammersmith & City)",
      true,
    ],
    ["Canary Wharf (Jubilee)", "Canary Wharf (Elizabeth line) (Elizabeth)", true],
    // Stations on TfL's list.
    ["Bank DLR (DLR)", "Monument (Circle, District)", true],
    ["Tower Gateway (DLR)", "Aldgate (Circle, Metropolitan)", true],
    ["Walthamstow Central (Weaver)", "Walthamstow Queens Road (Suffragette)", true],
    ["Forest Gate (Elizabeth)", "Wanstead Park (Suffragette)", true],
    ["Woolwich (Elizabeth line) (Elizabeth)", "Woolwich Arsenal (DLR)", true],
    // Only the Elizabeth line's gates are on the list.
    ["Lancaster Gate (Central)", "Paddington (Elizabeth)", true],
    ["Lancaster Gate (Central)", "Paddington (Bakerloo)", false],
    ["Canary Wharf (Elizabeth line) (Elizabeth)", "Poplar (DLR)", true],
    ["Canary Wharf (Jubilee)", "Poplar (DLR)", false],
    // The Elizabeth line joins these inside the gates.
    ["Farringdon (Elizabeth line) (Elizabeth)", "Barbican (Circle, Metropolitan)", true],
    ["Farringdon (Circle, Metropolitan)", "Barbican (Circle, Metropolitan)", false],
    // Only the National Rail gates are on the list.
    ["Baker Street (Jubilee)", "Marylebone (Bakerloo)", false],
    ["Charing Cross (Northern)", "Embankment (Circle, District)", false],
    ["Aldgate (Circle, Metropolitan)", "Tower Hill (Circle, District)", false],
    ["Great Portland Street", "Regent's Park (Bakerloo)", false],
  ])("treats %s to %s as one fare: %s", (from, to, expected) => {
    expect(isOneFareChange(from, to)).toBe(expected);
    expect(isOneFareChange(to, from)).toBe(expected);
  });

  it("only links stations it knows", () => {
    expect(ONE_FARE_WALKS.size).toBe(35);
    const names = [...ONE_FARE_WALKS].flatMap((pair) => pair.split(","));
    expect(
      names.filter((name) => !getFareZone(name.replace(/elizabeth$/, ""))),
    ).toEqual([]);
  });

  it("limits buses to their daily cap before adding rail fares", () => {
    // Two bus fares each way would be 7.40 a day but stop at 5.55. With two
    // rail fares of 2.30 that is 10.15 a day, against a 271.50 Travelcard.
    const ride = leg("A (Bus)", "B (Bus)", [], "bus", 61);
    const legs = [ride, walk, ride, leg("Amersham", "Chalfont & Latimer")];
    expect(getRouteTravelCost(legs, 5)).toEqual({
      gbp: 219.92,
      note: "Pay as you go, Zones 8-9 + bus",
    });
  });

  it("charges two rail fares when a bus separates them", () => {
    // 2.30 + 1.85 + 2.10 a trip is 270.83 a month, against 271.50.
    const legs = [
      leg("Amersham", "Chalfont & Latimer"),
      bus,
      leg("Chesham", "Amersham"),
    ];
    expect(getRouteTravelCost(legs, 5)).toEqual({
      gbp: 270.83,
      note: "Pay as you go, Zones 8-9 + bus",
    });
  });

  it("covers a bus with the Travelcard when it follows the Tube", () => {
    // 1.85 + 3.60 a trip meets the 8.90 daily cap, or 192.83 a month.
    expect(getRouteTravelCost([bus, leg("Brixton", "Victoria")], 5)).toEqual({
      gbp: 171.7,
      note: "Zones 1-2 Travelcard",
    });
  });

  it("charges one Hopper fare for buses and trams within an hour", () => {
    // 1.85 a trip is 80.17 a month, against 100.30.
    expect(getRouteTravelCost([bus], 5)).toEqual({
      gbp: 80.17,
      note: "Pay as you go, bus",
    });
    expect(getRouteTravelCost([tram], 5)).toEqual({
      gbp: 80.17,
      note: "Pay as you go, tram",
    });
    expect(getRouteTravelCost([tram, walk, bus109], 5)).toEqual({
      gbp: 80.17,
      note: "Pay as you go, bus + tram",
    });
  });

  it("uses the pass when a second bus starts after the Hopper hour", () => {
    const ride = (mins: number) =>
      leg("Hill (Bus)", "Brixton (Bus)", [], "bus", mins);
    expect(getRouteTravelCost([ride(49), walk, ride(5)], 5).gbp).toBe(80.17);
    // 3.70 a trip is 160.33 a month, against 100.30.
    expect(getRouteTravelCost([ride(50), walk, ride(5)], 5)).toEqual({
      gbp: 100.3,
      note: "Bus & Tram Pass",
    });
  });

  it("costs the same whichever way round the buses run", () => {
    // Going out, the second bus starts after 16 minutes. Coming back it starts
    // after 62, so the day has three fares and the pass is cheaper.
    const ride = (mins: number) => leg("A (Bus)", "B (Bus)", [], "bus", mins);
    const legs = [ride(12), { ...walk, durationMins: 4 }, ride(58)];
    const pass = { gbp: 100.3, note: "Bus & Tram Pass" };
    expect(getRouteTravelCost(legs, 5)).toEqual(pass);
    expect(getRouteTravelCost([...legs].reverse(), 5)).toEqual(pass);
  });

  it("counts waiting time towards the Hopper hour", () => {
    const at = (departureMins: number) => ({ ...bus, departureMins });
    expect(getRouteTravelCost([at(500), walk, at(559)], 5).gbp).toBe(80.17);
    expect(getRouteTravelCost([at(500), walk, at(560)], 5).gbp).toBe(100.3);
  });

  it("covers the tram with a Travelcard that already includes Zone 5", () => {
    // 1.85 + 2.50 a trip is 188.50 a month, against 128.70.
    const train = leg("West Croydon", "Norwood Junction", [], "overground");
    expect(getRouteTravelCost([tram, train], 5)).toEqual({
      gbp: 128.7,
      note: "Zones 4-5 Travelcard",
    });
  });

  it("caps pay as you go when a tram would need a wider Travelcard", () => {
    // 1.85 + 3.60 a trip is 236.17 a month, but the Zones 1-2 cap of 8.90 a
    // day makes it 192.83. The tram needs a Zones 1-3 Travelcard at 201.60.
    const tube = leg("Brixton", "Victoria", ["Stockwell", "Vauxhall", "Pimlico"]);
    expect(getRouteTravelCost([tram, bus109, tube], 5)).toEqual({
      gbp: 192.83,
      note: "Pay as you go, Zones 1-2 + bus + tram",
    });
  });

  it("never prices National Rail as if it were the Tube", () => {
    const train = {
      ...leg("Clapham Junction", "Victoria", [], "national_rail"),
      routeName: "Southern",
    };
    const tube = leg("Clapham Common", "Victoria");
    expect(getRouteTravelCost([train], 5).gbp).toBe(169);
    expect(getRouteTravelCost([tube], 5).gbp).toBe(156);
  });

  it("gives no price where TfL's zone fares may not apply", () => {
    const price = (from: string, to: string, mode: TransitMode) =>
      getRouteTravelCost([leg(from, to, [], mode)], 5);
    expect(price("Heathrow Terminal 5", "Paddington", "elizabeth")).toEqual({
      gbp: null,
      note: "Special fares apply at Heathrow Terminal 5",
    });
    // The Tube to Heathrow and TfL trains inside Zone 6 use the normal fares.
    expect(price("Heathrow Terminal 5", "Holborn", "tube").gbp).toBe(255.67);
    expect(price("Romford", "Liverpool Street", "elizabeth").gbp).toBe(255.67);
  });

  it("charges nothing for a route that is all walking or cycling", () => {
    expect(getRouteTravelCost([], 12)).toEqual({
      gbp: 0,
      note: "No ticket needed",
    });
  });

  it("gives a reason instead of a price when it cannot be sure", () => {
    const unknownStops = { ...leg("Finsbury Park", "Brixton") };
    delete (unknownStops as { viaStops?: unknown }).viaStops;
    const cases: [RouteLeg[], number | undefined, string][] = [
      [[], undefined, "No route available"],
      [[leg("Guildford", "Waterloo")], 5, NO_CONTACTLESS],
      [[leg("Nowhere", "Paddington")], 5, "Zone not known for Nowhere"],
      [[unknownStops], 5, "Stops on this route are not known"],
      [
        [leg("Putney Pier", "Bank", [], "river_bus")],
        5,
        "River Bus fares are not included",
      ],
    ];
    for (const [legs, walkMins, note] of cases) {
      expect(getRouteTravelCost(legs, walkMins)).toEqual({ gbp: null, note });
    }
  });

  it("records the stops between boarding and alighting in the demo", () => {
    const engine = new LondonDemoEngine();
    const pin = hubToPinInput(getOfficeHub("victoria"));
    const cell = engine
      .computeIsochrone({
        requestId: 1,
        mode: "scheduled",
        trip: "morning",
        pinA: pin,
        pinB: null,
        maxCutoffMins: 90,
      })
      .cells.find((c) => c.nearestStationName === "Walthamstow Central")!;
    const exp = engine.explainHex(
      cell.h3Index,
      "scheduled",
      "morning",
      pin,
      null,
    );
    const ride = exp.legs.find((l) => l.fromStop === "Walthamstow Central");
    expect(ride?.viaStops).toContain("Finsbury Park");
    expect(getTravelCost(exp, false)).toEqual({
      gbp: 169,
      note: "Pay as you go, Zones 1-3",
    });
  });
});

describe("off-peak fares and railcards", () => {
  const at = (morning: string, evening: string) => {
    const mins = (time: string) => {
      const [hours, minutes] = time.split(":").map(Number);
      return hours! * 60 + minutes!;
    };
    return {
      ...DEFAULT_COMMUTE_TIMES,
      morningArriveMins: mins(morning),
      eveningDepartMins: mins(evening),
    };
  };
  const daily = (
    legs: RouteLeg[],
    options: Parameters<typeof getRouteTravelCost>[2],
  ) => {
    // One day a week is 52/12 days a month.
    const { gbp } = getRouteTravelCost(legs, 5, { officeDays: 1, ...options });
    return Math.round((gbp! * 12 * 20) / 52) / 20;
  };
  // Zones 1-6 cost 5.90 at peak times and 4.00 at others, and take 40 minutes.
  const uxbridge = [leg("Uxbridge", "Victoria", [], "tube", 40)];

  // The router gives rides a departure time, but not walks.
  const untimed = (durationMins: number): RouteLeg => ({
    ...leg("Hill", "Hill", [], "tube", durationMins),
    mode: undefined,
  });

  // Copy of the March 2026 off-peak columns of Tables A1 and A4, apart from
  // the fares for National Rail.
  it.each([
    [1, [3, 3.1, 3.3, 3.6, 3.8, 4, 5.2, 5.2, 5.3]],
    [2, [2.2, 2.3, 2.4, 2.5, 2.6, 3.7, 3.8, 3.8]],
    [3, [2.2, 2.3, 2.4, 2.5, 2.4, 2.4, 2.4]],
    [4, [2.2, 2.3, 2.4, 2.4, 2.4, 2.4]],
    [5, [2.2, 2.3, 2.4, 2.4, 2.4]],
    [6, [2.2, 2.1, 2.3, 2.4]],
    [7, [2, 2.1, 2.2]],
    [8, [2, 2.1]],
    [9, [2]],
  ])("prices every off-peak fare starting at Zone %i", (low, prices) => {
    prices.forEach((gbp, index) => {
      const ride = {
        ...{ mode: "tube" as const, routeName: "Test line" },
        stops: [ZONE_STATIONS[low - 1]!, ZONE_STATIONS[low - 1 + index]!],
      };
      expect(getRailFareGbp([ride], true)).toBe(gbp);
    });
  });

  it.each([
    // Peak fares start at 06:30 and 16:00, and stop at 09:30 and 19:00.
    ["09:00", "17:30", 11.8],
    ["10:09", "17:30", 11.8],
    ["10:10", "17:30", 9.9],
    ["07:09", "17:30", 9.9],
    ["07:10", "17:30", 11.8],
    ["09:00", "18:59", 11.8],
    ["09:00", "19:00", 9.9],
    ["10:15", "19:00", 8],
  ])("charges by when each trip starts for %s and %s", (am, pm, gbp) => {
    const times = at(am, pm);
    expect(daily(uxbridge, { times })).toBe(gbp);
    const home = [leg("Victoria", "Uxbridge", [], "tube", 40)];
    expect(daily(home, { times, homebound: true })).toBe(gbp);
  });

  it("counts the walk at work and the time of each separate fare", () => {
    // A 10-minute walk means setting off by 09:20 and boarding at 19:00.
    const walkAtWork = { officeWalkMins: 10 };
    expect(daily(uxbridge, { times: at("10:10", "18:45"), ...walkAtWork })).toBe(11.8);
    expect(daily(uxbridge, { times: at("10:20", "18:50"), ...walkAtWork })).toBe(8);
    // The first train is at peak time and the second, after a bus, is not.
    const bus = leg("A (Bus)", "B (Bus)", [], "bus", 20);
    const legs = [leg("Morden", "Brixton"), bus, leg("Oval", "Victoria")];
    expect(daily(legs, { times: at("09:45", "17:30") })).toBeCloseTo(
      Math.min(3.2 + 3.1 + 1.85 + 3.2 + 3.6 + 1.85, 12.8),
    );
    expect(daily(legs, { times: at("09:45", "19:00") })).toBeCloseTo(
      Math.min(3.2 + 3.1 + 1.85 + 2.4 + 3.1 + 1.85, 12.8),
    );
  });

  it("uses the timetable's own times for waits", () => {
    const legs = [
      { ...leg("Uxbridge", "Baker Street"), departureMins: 565 },
      { ...leg("Baker Street", "Victoria"), departureMins: 580 },
    ];
    // The trip takes 25 minutes with the wait, so it starts at 09:30 or 09:29.
    expect(daily(legs, { times: at("09:55", "17:30") })).toBe(9.9);
    expect(daily(legs, { times: at("09:54", "17:30") })).toBe(11.8);
  });

  it("prices a trip home the same when its first walk has no time", () => {
    const home = [
      untimed(2),
      { ...leg("Victoria", "Baker Street", [], "tube", 10), departureMins: 1055 },
      { ...leg("Baker Street", "Uxbridge", [], "tube", 30), departureMins: 1070 },
      untimed(3),
    ];
    const cost = (am: string, pm: string) =>
      daily(home, { times: at(am, pm), homebound: true });
    expect(cost("09:00", "17:30")).toBe(11.8);
    // The trip to work boards 45 minutes before it ends, plus a 2-minute walk.
    expect(cost("10:16", "17:30")).toBe(11.8);
    expect(cost("10:17", "17:30")).toBe(9.9);
    // The trip home boards 2 minutes after leaving work.
    expect(cost("09:00", "18:57")).toBe(11.8);
    expect(cost("09:00", "18:58")).toBe(9.9);
  });

  it("times each fare from the right end of a trip home", () => {
    const home = [leg("Victoria", "Brixton"), untimed(50), leg("Tooting Bec", "Morden")];
    // Arriving at 10:20 means boarding at Morden at 09:10 for 2.50, then at
    // Brixton at 10:10 for 3.10. The trip home costs 3.60 and 2.50.
    expect(daily(home, { times: at("10:20", "17:30"), homebound: true })).toBe(11.7);
  });

  it("charges the peak fare all day between Heathrow and Zone 1", () => {
    const times = at("10:15", "19:00");
    const heathrow = (to: string) => [
      leg("Heathrow Terminals 2 & 3 (Piccadilly)", to, [], "tube", 40),
    ];
    // TfL's fare finder gave 5.90 at any time, or 3.90 with either railcard.
    expect(daily(heathrow("Green Park"), { times })).toBe(11.8);
    for (const railcard of ["anytime", "senior", "disabled"] as const) {
      expect(daily(heathrow("Green Park"), { times, railcard })).toBe(7.8);
    }
    // Trips that avoid Zone 1 still have off-peak fares.
    expect(daily(heathrow("Hammersmith"), { times })).toBe(5.2);
  });

  it("charges off-peak fares in the evening to people who live in Zone 1", () => {
    const legs = [leg("Victoria", "Brixton")];
    expect(daily(legs, {})).toBe(6.7);
    expect(daily([leg("Brixton", "Victoria")], { homebound: true })).toBe(6.7);
    // Homes on the edge count too, but only if the trip goes through Zone 1.
    const vauxhall = (work: string, via: string[]) => [
      leg("Vauxhall", work, via),
    ];
    expect(daily(vauxhall("Canary Wharf", ["Waterloo"]), {})).toBe(6.7);
    expect(daily(vauxhall("Stockwell", []), {})).toBe(4.6);
    // Nor does it apply to trips that start on the edge of Zone 1, or stay in
    // Zone 1.
    expect(daily([leg("Green Park", "Vauxhall", ["Victoria"])], {})).toBe(6.2);
    expect(daily([leg("Victoria", "Green Park")], {})).toBe(6.2);
  });

  it.each([
    // Most railcards cut only the off-peak trip: 4.00 becomes 2.65.
    ["anytime", "09:00", "17:30", 11.8, " (no railcard saving)"],
    ["anytime", "09:00", "19:00", 8.55, " with railcard"],
    ["anytime", "10:15", "19:00", 5.3, " with railcard"],
    ["senior", "09:00", "17:30", 11.8, " (no railcard saving)"],
    ["senior", "09:00", "19:00", 8.55, " with railcard"],
    // The Disabled Persons Railcard also cuts 5.90 to 3.90.
    ["disabled", "09:00", "17:30", 7.8, " with railcard"],
    ["disabled", "09:00", "19:00", 6.55, " with railcard"],
  ] as const)("prices a %s railcard for %s and %s", (railcard, am, pm, gbp, note) => {
    const options = { railcard, times: at(am, pm) };
    expect(daily(uxbridge, options)).toBe(gbp);
    expect(getRouteTravelCost(uxbridge, 5, options).note).toBe(
      `Pay as you go, Zones 1-6${note}`,
    );
  });

  // Copy of the 2026 cap tables for each railcard:
  // https://content.tfl.gov.uk/railcard-fares.pdf
  // https://content.tfl.gov.uk/disabled-persons-railcard-fares.pdf
  it("matches TfL's railcard caps", () => {
    const caps = (offPeak: boolean, railcard: Railcard) =>
      DAILY_CAP_GBP.map((cap) =>
        applyRailcard(offPeak ? Math.min(cap, 16.3) : cap, offPeak, railcard),
      );
    const offPeak = [5.9, 5.9, 6.95, 8.5, 10.15, 10.85, 10.85, 10.85, 10.85];
    const peak = [5.9, 5.9, 6.95, 8.5, 10.15, 10.85, 11.85, 13.95, 15.5];
    expect(caps(true, "anytime")).toEqual(offPeak);
    expect(caps(false, "anytime")).toEqual([...DAILY_CAP_GBP]);
    expect(caps(true, "disabled")).toEqual(offPeak);
    expect(caps(false, "disabled")).toEqual(peak);
  });

  it("caps off-peak trips on their own", () => {
    const legs = [
      { ...leg("Brixton", "Victoria", [], "national_rail"), routeName: "Southern to Victoria" },
      leg("Victoria", "Oxford Circus"),
    ];
    // Two 5.10 fares become 3.35 each, above the 5.90 off-peak cap.
    const times = at("10:00", "19:00");
    expect(daily(legs, { times })).toBe(8.9);
    expect(daily(legs, { times, railcard: "anytime" })).toBe(5.9);
    // Off-peak buses count towards the off-peak cap, but peak ones do not.
    const withBus = [leg("A (Bus)", "B (Bus)", [], "bus", 5), ...legs];
    expect(daily(withBus, { times, railcard: "anytime" })).toBe(5.9);
    // A day of off-peak trips stops at 16.30 however far it goes, so this is
    // 16.30 instead of four fares of 5.30 and 3.80.
    const far = [
      leg("Amersham", "Victoria"),
      leg("A (Bus)", "B (Bus)", [], "bus", 5),
      leg("Brixton", "Amersham"),
    ];
    expect(daily(far, { times })).toBe(16.3);
    // One peak fare of 5.90 is added to the off-peak one.
    const late = at("09:00", "19:00");
    expect(daily(legs, { times: late, railcard: "anytime" })).toBe(8.9);
  });

  // Prices from brfares.com on 30 December 2026, with a 26-30 Railcard.
  const train = (from: string, to: string, via: string[] = []): RouteLeg => ({
    ...leg(from, to, via, "national_rail", 30),
    routeName: `Southern to ${to}`,
  });
  const surbiton = [train("Surbiton", "Waterloo")];

  it("uses a day return at peak times when a railcard makes it cheaper", () => {
    const railcard = "anytime" as const;
    const price = (legs: RouteLeg[], officeDays: number, card: Railcard = railcard) =>
      getRouteTravelCost(legs, 5, { railcard: card, officeDays });
    // Pay as you go stops at the 16.30 cap, or is 13.20 from Zone 5.
    expect(price(surbiton, 3)).toEqual({
      gbp: 159.9,
      note: "Anytime Day Return, Zones 1-6 with railcard",
    });
    expect(price(surbiton, 3, "none").gbp).toBe(211.9);
    expect(price([train("East Croydon", "Victoria")], 3).gbp).toBe(156);
    // Oyster is cheaper the other way, as evening trips home to Zone 1 are
    // off-peak: 6.60 and 2.90.
    expect(price([train("Victoria", "East Croydon")], 3).gbp).toBe(123.5);
    // It also beats the 313.40 Travelcard for five days.
    expect(price(surbiton, 5).gbp).toBe(266.5);
    // Buses are paid for on top.
    const withBus = [leg("A (Bus)", "B (Bus)", [], "bus", 5), ...surbiton];
    expect(price(withBus, 1).gbp).toBe(69.33);
    expect(price(withBus, 1).note).toBe(
      "Anytime Day Return, Zones 1-6 + bus with railcard",
    );
    // With the bus, five days cost less on a Travelcard.
    expect(price(withBus, 5).gbp).toBe(313.4);
    // Direct trains across London cost the same as those into it.
    const acrossLondon = [train("Mill Hill Broadway", "East Croydon", ["Farringdon"])];
    expect(price(acrossLondon, 3).gbp).toBe(156);
  });

  it("keeps pay as you go where a day return costs more or is not allowed", () => {
    const note = (legs: RouteLeg[], options: Parameters<typeof daily>[1]) =>
      getRouteTravelCost(legs, 5, { officeDays: 1, ...options }).note;
    // Senior Railcards and Gold Cards don't work in the morning peak, and
    // Oyster is cheaper with a Disabled Persons Railcard.
    expect(daily(surbiton, { railcard: "senior" })).toBe(16.3);
    expect(daily(surbiton, { railcard: "disabled" })).toBe(10.85);
    // 12.00 is the least a ticket costs before 10:00, so nearer trips, trips
    // that avoid Zone 1 and one off-peak trip are cheaper on Oyster.
    const railcard = "anytime" as const;
    expect(daily([train("New Malden", "Waterloo")], { railcard })).toBe(10.6);
    expect(daily([train("Surbiton", "Wimbledon")], { railcard })).toBe(9.6);
    expect(daily(surbiton, { railcard, times: at("09:00", "19:00") })).toBe(11.95);
    // The ticket doesn't cover the Tube.
    expect(note([...surbiton, leg("Waterloo", "Oxford Circus")], { railcard })).toBe(
      "Pay as you go, Zones 1-6 (no railcard saving)",
    );
    expect(
      note([train("Crews Hill", "Finsbury Park"), leg("Finsbury Park", "Moorgate")], {
        railcard,
      }),
    ).toContain("Pay as you go");
    // It doesn't cover a second train after a bus either.
    const twoTrains = [
      ...surbiton,
      leg("Waterloo (Bus)", "London Bridge (Bus)", [], "bus", 10),
      train("London Bridge", "Greenwich"),
    ];
    expect(daily(twoTrains, { railcard })).toBe(16.3);
    // It isn't valid through Petts Wood from Bickley, in either direction.
    const viaPettsWood = [train("Bickley", "Petts Wood"), train("Petts Wood", "London Bridge")];
    const home = [train("London Bridge", "Petts Wood"), train("Petts Wood", "Bickley")];
    expect(daily(viaPettsWood, { railcard })).toBe(13.2);
    expect(daily(home, { railcard, homebound: true })).toBe(13.2);
    // TfL's own fares, such as from Upminster, are lower than any ticket.
    const c2c = [{ ...train("Upminster", "Fenchurch Street"), routeName: "c2c to Fenchurch Street" }];
    expect(daily(c2c, { railcard })).toBe(11.8);
  });

  it("says when a railcard cannot help", () => {
    const railcard = "disabled" as const;
    const note = (legs: RouteLeg[], officeDays: number) =>
      getRouteTravelCost(legs, 5, { railcard, officeDays });
    // Buses and Travelcards have no railcard discount.
    expect(note([leg("A (Bus)", "B (Bus)", [], "bus", 61)], 5)).toEqual({
      gbp: 80.17,
      note: "Pay as you go, bus (no railcard saving)",
    });
    expect(getRouteTravelCost([], 5, { railcard })).toEqual({
      gbp: 0,
      note: "No ticket needed",
    });
  });
});

describe("getTravelCost with two workplaces", () => {
  it("times each trip with the walk at its own workplace", () => {
    // Leaving at 18:50, only a walk of 10 minutes or more reaches 19:00.
    const times = { ...DEFAULT_COMMUTE_TIMES, eveningDepartMins: 1130 };
    const cost = (pinAOfficeWalkMins: number, pinBOfficeWalkMins: number) =>
      getTravelCost(
        { ...TWO_WORKPLACES, pinAOfficeWalkMins, pinBOfficeWalkMins },
        true,
        { times },
      ).gbp;
    // An off-peak trip home saves 0.50 a day for A and 0.10 for B.
    expect(cost(0, 0)).toBeCloseTo(156 + 99.67);
    expect(cost(10, 0)).toBeCloseTo(145.17 + 99.67);
    expect(cost(0, 10)).toBeCloseTo(156 + 97.5);
  });

  it("counts the walk at each workplace and uses the same railcard", () => {
    const times = {
      ...DEFAULT_COMMUTE_TIMES,
      eveningDepartMins: 1135,
    };
    const exp = {
      ...TWO_WORKPLACES,
      pinAOfficeWalkMins: 5,
      pinBOfficeWalkMins: 4,
    };
    expect(getTravelCost(exp, true, { times, railcard: "anytime" }).note).toBe(
      "A: Pay as you go, Zones 1-2 with railcard \u00b7 B: Pay as you go, Zone 2 (no railcard saving)",
    );
  });

  it("adds the cheaper option for each workplace", () => {
    expect(getTravelCost(TWO_WORKPLACES, true)).toEqual({
      gbp: 156 + 99.67,
      note: "A: Pay as you go, Zones 1-2 \u00b7 B: Pay as you go, Zone 2",
    });
    const bus = leg("Hill (Bus)", "Stratford (Bus)", [], "bus");
    const pinBLegs = [bus, ...TWO_WORKPLACES.pinBLegs!];
    expect(getTravelCost({ ...TWO_WORKPLACES, pinBLegs }, true)).toEqual({
      gbp: 156 + 128.7,
      note: "A: Pay as you go, Zones 1-2 \u00b7 B: Zone 2 Travelcard",
    });
  });

  it("uses the same number of days for both", () => {
    // 7.20 and 4.60 a day for two days a week.
    expect(getTravelCost(TWO_WORKPLACES, true, { officeDays: 2 }).gbp).toBeCloseTo(
      62.4 + 39.87,
    );
  });

  it("gives no price when either commute has none", () => {
    const exp = { ...TWO_WORKPLACES, pinBLegs: [leg("Guildford", "Waterloo")] };
    expect(getTravelCost(exp, true)).toEqual({
      gbp: null,
      note: `A: Pay as you go, Zones 1-2 \u00b7 B: ${NO_CONTACTLESS}`,
    });
  });
});

describe("getMonthlyTotal", () => {
  it("names what is included and marks partial totals", () => {
    expect(getMonthlyTotal(2000, 1200, 171.7)).toEqual({
      gbp: 2272,
      complete: true,
      parts: "Rent + council tax + travel",
    });
    expect(getMonthlyTotal(2000, 1200, null)).toEqual({
      gbp: 2100,
      complete: false,
      parts: "Rent + council tax, without travel",
    });
    expect(getMonthlyTotal(2000, undefined, 0)).toEqual({
      gbp: 2000,
      complete: false,
      parts: "Rent + travel, without council tax",
    });
  });

  it("gives no total without rent or anything to add to it", () => {
    expect(getMonthlyTotal(0, 1200, 171.7)).toBeNull();
    expect(getMonthlyTotal(2000, undefined, null)).toBeNull();
  });

  it("shows pence only when needed", () => {
    expect(formatMonthlyGbp(171.7)).toBe("\u00a3171.70/mo");
    expect(formatMonthlyGbp(2272)).toBe("\u00a32,272/mo");
  });
});

describe("formatHomeZone", () => {
  it("describes numbered, boundary, outside and unknown zones", () => {
    const zoneAt = (bestStationName: string) =>
      formatHomeZone(
        explanation({ bestStationName, legs: [leg(bestStationName, "Bank")] }),
      );
    expect(zoneAt("Brixton")).toBe("Zone 2");
    expect(zoneAt("Stratford")).toBe("Zone 2/3");
    expect(zoneAt("Reading")).toBe("Outside Zones 1-9");
    expect(zoneAt("Nowhere")).toBeNull();
  });

  it("uses the station reached on foot from a bus stop, but not by bus", () => {
    const stop = "Walthamstow Bus Station (Bus)";
    const station = "Walthamstow Central (Victoria)";
    const walk = { ...leg(stop, station), mode: undefined };
    const zoneFor = (legs: RouteLeg[]) =>
      formatHomeZone(explanation({ bestStationName: stop, legs }));
    expect(zoneFor([walk, leg(station, "Victoria")])).toBe("Zone 3");
    expect(zoneFor([leg(stop, "Brixton (Bus)", [], "bus")])).toBeNull();
  });

  it("does not show the workplace's zone for a direct walk", () => {
    const walk = { bestStationName: "Victoria", legs: [], directWalkMins: 5 };
    expect(formatHomeZone(explanation(walk))).toBeNull();
  });
});

describe("monthly cost display", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  function renderCard(
    exp: HexExplanation,
    pinB: ResolvedPin | null = null,
    trip: WeekdayTrip = "morning",
    times = DEFAULT_COMMUTE_TIMES,
  ) {
    const root = document.createElement("aside");
    const card = new HexInspectorCard(root, () => {});
    card.render(exp, "p90", trip, PIN_A, pinB, "wasm", times);
    // Leave each menu's chosen words, but not its other choices.
    for (const menu of root.querySelectorAll("select")) menu.remove();
    return {
      zone: root.querySelector(".inspector-card__zone")?.textContent,
      travel: root.querySelector(".tax-metric--travel")?.textContent,
      total: root.querySelector(".area-answer__cost strong")?.textContent,
      parts: root.querySelector('[data-section="cost"] > summary')?.textContent,
    };
  }

  function renderTable(
    a: HexExplanation,
    b: HexExplanation,
    coupleMode = false,
    overrides: Partial<ComparisonPanelViewState> = {},
  ) {
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });
    panel.update({
      comparedHexIds: ["a", "b"],
      comparedExplanations: { a, b },
      cells: [],
      open: true,
      activeMode: "p90",
      trip: "morning",
      times: DEFAULT_COMMUTE_TIMES,
      rentBedrooms: "1bed",
      maxRentGbp: 4000,
      coupleMode,
      pinALabel: "Victoria",
      pinBLabel: "Canary Wharf",
      selectedHexId: null,
      inspectorOpen: false,
      loading: false,
      engineSource: "wasm",
      ...overrides,
    });
    return (metric: string) => {
      const row = root.querySelector(`tr[data-metric="${metric}"]`)!;
      return {
        label: row.querySelector("th")?.textContent,
        cells: [...row.querySelectorAll("td")].map((td) => td.textContent),
        best: [...row.querySelectorAll("td")].map((td) =>
          td.classList.contains("is-best"),
        ),
      };
    };
  }

  it("shows the zone, ticket and complete total in the area details", () => {
    expect(renderCard(explanation())).toEqual({
      zone: "Zone 2",
      travel:
        "Travel (Adult), 5 days a week, no railcard\u00a3156/moPay as you go, Zones 1-2",
      total: "\u00a32,256 a month",
      parts: "Monthly costRent \u00a32,000 \u00b7 Council tax \u00a3100 \u00b7 Travel \u00a3156",
    });
  });

  it("prices both views by the chosen times and direction", () => {
    const late = { ...DEFAULT_COMMUTE_TIMES, eveningDepartMins: 1140 };
    const toWork = explanation();
    // One peak fare of 3.60 and one off-peak fare of 3.10.
    expect(renderCard(toWork, null, "morning", late).travel).toContain(
      "\u00a3145.17/mo",
    );
    const row = renderTable(toWork, toWork, false, { times: late });
    expect(row("travel").cells[0]).toContain("\u00a3145.17/mo");

    // Two peak fares, as the evening trip into Zone 2 has no cheaper fare. Read
    // the wrong way round, this would look like a home in Zone 1.
    const toHome = explanation({ legs: [leg("Victoria", "Brixton")] });
    expect(renderCard(toHome, null, "evening").travel).toContain("\u00a3156/mo");
    const homeRow = renderTable(toHome, toHome, false, { trip: "evening" });
    expect(homeRow("travel").cells[0]).toContain("\u00a3156/mo");
  });

  it("explains railcards in both views only when one is chosen", () => {
    const root = document.createElement("aside");
    const card = new HexInspectorCard(root, () => {});
    const explained = () => {
      card.render(explanation(), "p90", "morning", PIN_A, null, "wasm");
      return root
        .querySelector('[data-section="cost"] .figure-info')!
        .getAttribute("aria-description");
    };
    expect(explained()).not.toContain(notes.railcard);
    card.setTravelOptions({ officeDays: 5, railcard: "anytime", parkingGbp: 8 });
    expect(explained()).toContain(notes.railcard);
  });

  it("prices the slower route again when travel options change", () => {
    const root = document.createElement("aside");
    const card = new HexInspectorCard(root, () => {});
    const { legs, walkMins } = explanation();
    const area = explanation({ normalRoute: { mins: 41, legs, walkMins } });
    card.render(area, "p90", "morning", PIN_A, null, "wasm");
    const line = () => root.querySelector(".normal-route")!.textContent;
    expect(line()).toContain("41 min, travel \u00a3156/mo");
    card.setTravelOptions({ officeDays: 1, railcard: "none", parkingGbp: 8 });
    expect(line()).toContain("41 min, travel \u00a331.20/mo");
    card.setTravelOptions({ officeDays: 1, railcard: "disabled", parkingGbp: 8 });
    expect(line()).toContain("41 min, travel \u00a320.37/mo");
  });

  it("never calls a partial total complete in the area details", () => {
    const noTax = renderCard(explanation({ neighbourhood: undefined }));
    expect(noTax.total).toBe("\u00a32,156 a month");
    expect(noTax.parts).toBe(
      "Partial monthly costRent \u00a32,000 \u00b7 no council tax figure \u00b7 Travel \u00a3156",
    );
    const noTravel = renderCard(
      explanation({ legs: [leg("Guildford", "Waterloo")] }),
    );
    expect(noTravel.travel).toContain(`No price${NO_CONTACTLESS}`);
    expect(noTravel.total).toBe("\u00a32,100 a month");
    expect(noTravel.parts).toBe(
      "Partial monthly costRent \u00a32,000 \u00b7 Council tax \u00a3100 \u00b7 no travel figure",
    );
  });

  it("labels travel to both workplaces in both views", () => {
    const card = renderCard(TWO_WORKPLACES, PIN_B);
    expect(card.travel).toContain("Both Workplaces");
    expect(card.travel).toContain("\u00a3255.67/mo");
    const row = renderTable(TWO_WORKPLACES, TWO_WORKPLACES, true);
    expect(row("travel").label).toBe(
      "Travel to both workplaces (adult), 5 days a week, no railcard",
    );
    expect(row("travel").cells[0]).toContain("\u00a3255.67/mo");
    expect(row("est-total").cells[0]).toContain("\u00a32,356/mo");
  });

  it("compares zones, travel and complete totals side by side", () => {
    const row = renderTable(
      explanation(),
      explanation({
        bestStationName: "Stratford",
        legs: [leg("Stratford", "Canary Wharf")],
      }),
    );
    expect(row("fare-zone").cells).toEqual(["Zone 2", "Zone 2/3"]);
    expect(row("travel").best).toEqual([false, true]);
    expect(row("est-total").cells).toEqual([
      "\u00a32,256/mo",
      "\u00a32,200/mo",
    ]);
    expect(row("est-total").best).toEqual([false, true]);
  });

  it("marks prices and totals that may be less in both views", () => {
    const outer = {
      ...leg("St Albans City", "St Pancras", [], "national_rail"),
      routeName: "Thameslink to Brighton",
    };
    const exp = explanation({ legs: [outer] });
    const card = renderCard(exp);
    expect(card.travel).toContain("Up to \u00a3585/moWeekly cap not included");
    expect(card.total).toBe("Up to \u00a32,685 a month");
    expect(card.parts).toBe(
      "Monthly costRent \u00a32,000 \u00b7 Council tax \u00a3100 \u00b7 Travel up to \u00a3585",
    );
    const row = renderTable(exp, explanation());
    expect(row("travel").cells[0]).toMatch(/^Up to \u00a3585\/mo/);
    expect(row("est-total").cells).toEqual([
      "Up to \u00a32,685/mo",
      "\u00a32,256/mo",
    ]);
    // An exact price for the other workplace does not make the sum exact.
    for (const [part, gbp] of [
      [{ legs: [outer] }, 684.67],
      [{ pinBLegs: [outer] }, 741],
    ] as const) {
      const both = getTravelCost({ ...TWO_WORKPLACES, ...part }, true);
      expect(both).toMatchObject({ gbp, upTo: true });
    }
  });

  it("does not mark a total that leaves travel out", () => {
    const marked = {
      ...leg("St Albans City", "St Pancras", [], "national_rail"),
      routeName: "Thameslink to Brighton",
    };
    const unpriced = leg("Guildford", "Waterloo");
    for (const [legs, pinBLegs] of [
      [[marked], [unpriced]],
      [[unpriced], [marked]],
    ] as const) {
      const exp = { ...TWO_WORKPLACES, legs, pinBLegs };
      const card = renderCard(exp, PIN_B);
      expect(card.travel).toContain("No price");
      expect(card.total).toBe("\u00a32,100 a month");
      expect(card.parts).toMatch(/^Partial monthly costRent /);
      const row = renderTable(exp, exp, true);
      expect(row("est-total").cells[0]).toBe(
        "\u00a32,100/moRent + council tax, without travel",
      );
    }
  });

  it("does not rank a partial total against a complete one", () => {
    const row = renderTable(
      explanation(),
      explanation({ legs: [leg("Guildford", "Waterloo")] }),
    );
    expect(row("est-total").cells[1]).toBe(
      "\u00a32,100/moRent + council tax, without travel",
    );
    expect(row("est-total").best).toEqual([false, false]);
  });
});
