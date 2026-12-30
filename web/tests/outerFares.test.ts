import { describe, expect, it } from "vitest";
import { getFareZone } from "../src/ui/fareZones";
import {
  getRouteTravelCost,
  type RouteCostOptions,
} from "../src/ui/monthlyCost";
import { getHomeZone, OUTSIDE_ZONES } from "../src/ui/outerFares";
import data from "../src/ui/outerFares.json";
import {
  DEFAULT_COMMUTE_TIMES,
  type RouteLeg,
  type TransitMode,
} from "../src/worker/types";

const MODES: Readonly<Record<string, TransitMode>> = {
  Bus: "bus",
  Tube: "tube",
  Overground: "overground",
  Elizabeth: "elizabeth",
};

/** Read legs such as "Thameslink: St Albans City; St Pancras + Tube: ...". */
const legs = (route: string): RouteLeg[] =>
  route.split(" + ").map((ride) => {
    const [name, stops] = ride.split(": ") as [string, string];
    const names = stops.split("; ");
    return {
      mode: MODES[name] ?? "national_rail",
      routeName: `${name} to Somewhere`,
      fromStop: names[0]!,
      toStop: names.at(-1)!,
      viaStops: names.slice(1, -1),
      durationMins: 10,
      cancelRatePct: 1,
      p90DelayMins: 2,
    };
  });

const price = (route: string, options: RouteCostOptions = {}) =>
  getRouteTravelCost(legs(route), 5, options);

/** Price one day, by asking for one day a week in a month of 52/12 weeks. */
const daily = (route: string, options: RouteCostOptions = {}) =>
  Math.round((price(route, { ...options, officeDays: 1 }).gbp! * 1200) / 52) /
  100;

/** Peak morning and evening trips, or neither. */
const OFF_PEAK = {
  ...DEFAULT_COMMUTE_TIMES,
  morningArriveMins: 11 * 60,
  eveningDepartMins: 20 * 60,
};
const HATFIELD =
  "Great Northern: Hatfield (Herts) (Great Northern); King's Cross St. Pancras (Great Northern)";
const ST_ALBANS =
  "Thameslink: St Albans City (Thameslink); West Hampstead Thameslink (Thameslink); King's Cross St. Pancras (Thameslink)";
const TO_OXFORD_CIRCUS =
  "Tube: King's Cross St. Pancras (Victoria); Warren Street (Victoria); Oxford Circus (Victoria)";

describe("fares beyond the zones", () => {
  // Peak and off-peak fares each way from TfL's fare finder, read by hand on
  // 30 December 2026.
  it.each([
    [HATFIELD, 11, 8.4],
    [ST_ALBANS, 13.5, 10],
    [`${ST_ALBANS} + ${TO_OXFORD_CIRCUS}`, 16.4, 12.8],
    ["Great Northern: Welwyn Garden City; King's Cross St Pancras", 11.6, 8.4],
    ["Great Northern: Potters Bar; King's Cross St Pancras", 9.5, 6.2],
    ["Elizabeth: Slough; Paddington", 10.8, 7.1],
    ["Overground: Watford Junction; Euston", 11.1, 7.2],
    // TfL lists Bushey by another ID, which made it look closed to contactless.
    ["Overground: Bushey; Euston", 8.3, 5.2],
    // Dartford is in Zone 8, but its trains do not charge zone fares.
    ["Southeastern: Dartford; London Bridge; Charing Cross", 9.6, 5.7],
  ])("charges both ways on %s", (route, peak, offPeak) => {
    expect(daily(route)).toBeCloseTo(2 * peak, 2);
    expect(daily(route, { times: OFF_PEAK })).toBeCloseTo(2 * offPeak, 2);
  });

  it("says what each trip costs and what may cost less", () => {
    expect(price(`${ST_ALBANS} + ${TO_OXFORD_CIRCUS}`)).toEqual({
      gbp: 710.67,
      upTo: true,
      note: "Weekly cap not included, so you will often pay less. Contactless, \u00a316.40 each way. A season ticket may cost less",
    });
    expect(price(HATFIELD, { officeDays: 3 }).note).toBe(
      "Contactless, \u00a311.00 each way. A season ticket may cost less",
    );
    // A season ticket cannot win at two days, but a day return still can.
    expect(price(HATFIELD, { officeDays: 2 }).note).toBe(
      "Contactless, \u00a311.00 each way",
    );
    expect(
      price(ST_ALBANS.replace("St Albans City", "Luton"), {
        officeDays: 2,
        railcard: "anytime",
      }).note,
    ).toMatch(/way\. A day return with a railcard may cost less$/);
    expect(
      price(HATFIELD, {
        times: { ...OFF_PEAK, morningArriveMins: 540 },
        officeDays: 1,
      }).note,
    ).toBe(
      "Contactless, \u00a311.00 there, \u00a38.40 back",
    );
  });

  it("marks every price from four days, as a season ticket may cost less", () => {
    const slough = "Elizabeth: Slough; Paddington";
    expect(price(slough)).toEqual({
      gbp: 468,
      upTo: true,
      note: "Contactless, \u00a310.80 each way. A season ticket may cost less",
    });
    for (const [route, options] of [
      [slough, {}],
      [ST_ALBANS, {}],
      ["Thameslink: Luton; St Albans City", {}],
      [HATFIELD, { railcard: "anytime" }],
      ["Overground: Watford Junction; Euston + Tube: Euston; Bank", {}],
    ] as const) {
      expect(price(route, { ...options, officeDays: 4 }).upTo).toBe(true);
      expect(price(route, { ...options, officeDays: 3 }).upTo).toBe(false);
    }
    // Reading reaches its weekly cap of 177.80 in three days of 60.80.
    expect(price("Elizabeth: Reading; Paddington", { officeDays: 3 })).toEqual({
      gbp: 770.47,
      upTo: true,
      note: "Contactless, \u00a330.40 each way, up to the weekly cap. A season ticket may cost less",
    });
    expect(
      price("Elizabeth: Reading; Paddington", { officeDays: 2 }).upTo,
    ).toBe(false);
    // Trips inside the zones have Travelcards for the same journeys.
    expect(price("Tube: Brixton; Victoria").upTo).toBeUndefined();
  });

  it("says when a price leaves out a weekly cap", () => {
    // Weekly caps can matter from four days, on trips to London.
    const missesCap = (route: string, options: RouteCostOptions = {}) =>
      price(route, options).note.startsWith("Weekly cap not included");
    expect(missesCap(ST_ALBANS, { officeDays: 4 })).toBe(true);
    expect(missesCap(ST_ALBANS, { officeDays: 3 })).toBe(false);
    expect(missesCap("Thameslink: Luton; St Albans City")).toBe(false);
    // This cap is known, and a day return costs less than one.
    expect(missesCap("Elizabeth: Slough; Paddington")).toBe(false);
    expect(missesCap(HATFIELD, { railcard: "anytime" })).toBe(false);
  });

  it("charges a morning peak only where TfL does", () => {
    // Euston to Watford Junction has a peak fare in the evening only, and the
    // trip back has one in the morning only.
    const route = "Overground: Euston; Watford Junction";
    expect(price(route, { officeDays: 1 }).note).toContain(
      "\u00a37.20 each way",
    );
    expect(daily(route)).toBeCloseTo(14.4, 2);
    expect(daily(route, { homebound: true })).toBeCloseTo(22.2, 2);
  });

  it("charges an evening peak only where TfL does", () => {
    const evening = (route: string) =>
      daily(route, {
        times: { ...OFF_PEAK, eveningDepartMins: 17 * 60 },
        homebound: false,
      });
    // Home to Hatfield from London has one, but not a trip into Zone 1.
    expect(evening(HATFIELD)).toBeCloseTo(8.4 + 11, 2);
    expect(
      evening("Great Northern: King's Cross St Pancras; Hatfield"),
    ).toBeCloseTo(8.4 + 8.4, 2);
    // St Albans to West Hampstead has one too, but Slough to Ealing does not.
    expect(
      evening("Thameslink: West Hampstead Thameslink; St Albans City"),
    ).toBeCloseTo(7.4 + 12.8, 2);
    expect(evening("Elizabeth: Ealing Broadway; Slough")).toBeCloseTo(9, 2);
    // Trips back to Prittlewell have none from its terminal, unlike Stratford.
    expect(
      evening("Greater Anglia: Prittlewell; Liverpool Street"),
    ).toBeCloseTo(13.2 + 13.2, 2);
    expect(evening("Greater Anglia: Prittlewell; Stratford")).toBeCloseTo(
      10.7 + 16.6,
      2,
    );
  });

  it("prices the same commute the same way in either direction", () => {
    const home = legs(`${ST_ALBANS} + ${TO_OXFORD_CIRCUS}`)
      .reverse()
      .map((leg) => ({
        ...leg,
        fromStop: leg.toStop,
        toStop: leg.fromStop,
        viaStops: [...leg.viaStops!].reverse(),
      }));
    for (const times of [DEFAULT_COMMUTE_TIMES, OFF_PEAK]) {
      expect(getRouteTravelCost(home, 5, { homebound: true, times })).toEqual(
        price(`${ST_ALBANS} + ${TO_OXFORD_CIRCUS}`, { times }),
      );
    }
  });

  it("stops at the caps that TfL publishes", () => {
    const route = "Elizabeth: Slough; Paddington; Tottenham Court Road";
    expect(price(route)).toEqual({
      // The weekly cap of 113.40 is less than five days at 27.40.
      gbp: 491.4,
      upTo: true,
      note: "Contactless, \u00a313.70 each way, up to the weekly cap. A season ticket may cost less",
    });
    expect(price(route, { officeDays: 4 }).gbp).toBe(474.93);
    expect(
      price("Overground: Watford Junction; Euston + Tube: Euston; Bank"),
    ).toEqual({
      gbp: 449.3,
      upTo: true,
      note: "Monthly Travelcard to Zones 1-8. A season ticket may cost less",
    });
  });

  it("uses the off-peak daily cap unless a trip starts in the morning peak", () => {
    // Trips home at 17:30 cost the peak fare, but still count towards it.
    const times = { ...DEFAULT_COMMUTE_TIMES, morningArriveMins: 11 * 60 };
    for (const [route, gbp] of [
      ["Elizabeth: Reading; Paddington", 37.2],
      ["Southern: Gatwick Airport; Victoria", 24.1],
      ["Southern: Epsom; Victoria + Tube: Victoria; Oxford Circus", 18],
    ] as const) {
      expect(daily(route, { times })).toBeCloseTo(gbp, 2);
      expect(price(route, { times, officeDays: 1 }).note).toMatch(
        /(way|back), up to the daily cap$/,
      );
      expect(daily(route)).toBeGreaterThan(gbp);
    }
    expect(price("Elizabeth: Slough; Paddington").note).not.toContain("cap");
  });

  it("uses the peak daily cap", () => {
    // Two fares of 22.10 would be 44.20.
    const route =
      "Southern: Gatwick Airport; Victoria + Tube: Victoria; Oxford Circus";
    expect(daily(route)).toBeCloseTo(40.8, 2);
    expect(price(route, { officeDays: 3 }).note).toBe(
      "Pay as you go, \u00a322.10 each way, up to the daily cap. A season ticket may cost less",
    );
  });

  it("only uses caps that cover the whole trip", () => {
    // Radlett's caps stop at Zone 6, but Dartford is in Zone 8. They would make
    // five days at 29.20 cost 475.80 a month.
    expect(price("Thameslink: Radlett; Dartford")).toMatchObject({
      gbp: 632.67,
      upTo: true,
    });
    // Neither station's caps cover the other. Gatwick's would make it 40.80.
    expect(
      daily("Great Western Railway: Gatwick Airport; Reading"),
    ).toBeCloseTo(46.1 + 22.1, 2);
  });

  it("uses cheaper tickets for trips that stay out of Zone 1", () => {
    expect(
      price("Greater Anglia: Hertford East; Hackney Downs"),
    ).toMatchObject({
      gbp: 367.9,
      note: "Monthly Travelcard to Zones 2-8. A season ticket may cost less",
    });
    expect(
      price("Greater Anglia: Hertford East; Hackney Downs; Liverpool Street"),
    ).toMatchObject({ gbp: 459.33 });
  });

  it("adds buses", () => {
    const { gbp, note } = price(`Bus: Hill; Hatfield Station + ${HATFIELD}`, {
      officeDays: 1,
    });
    expect((gbp! * 12) / 52).toBeCloseTo(22 + 2 * 1.85, 2);
    expect(note).toMatch(/\u00a311\.00 each way \+ bus$/);
  });

  it("uses separate fares for some Tube stations", () => {
    // These share their fare with trains from Luton Airport to Farringdon.
    const route =
      "Thameslink: Luton Airport Parkway; King's Cross St Pancras + Tube: King's Cross St Pancras";
    expect(daily(`${route}; Holborn`)).toBeCloseTo(39, 2);
    expect(daily(`${route}; Moorgate`)).toBeCloseTo(33.2, 2);
    expect(price(`${route}; Barbican`)).toEqual({
      gbp: null,
      note: "Fare not known for this route to Barbican",
    });
    // Fares beyond Zone 1 change by station, so only a few have one.
    const zone2 = `${ST_ALBANS} + Tube: King's Cross St. Pancras`;
    expect(daily(`${zone2}; London Bridge; Canary Wharf`)).toBeCloseTo(32.8, 2);
    expect(price(`${zone2}; Camden Town`).gbp).toBeNull();
  });

  it("uses a separate fare for the Elizabeth line to Canary Wharf", () => {
    const gatwick = "Thameslink: Gatwick Airport; Farringdon";
    expect(
      daily(`${gatwick} + Elizabeth: Farringdon; Canary Wharf`),
    ).toBeCloseTo(38.4, 2);
    // The Tube there costs 22.10 each way, up to the daily cap.
    expect(
      daily(
        "Thameslink: Gatwick Airport; London Bridge + Tube: London Bridge; Canary Wharf",
      ),
    ).toBeCloseTo(40.8, 2);
    expect(
      price(
        "Thameslink: Gatwick Airport; London Bridge + Tube: London Bridge; Bond Street + Elizabeth: Bond Street; Canary Wharf",
      ).gbp,
    ).toBeNull();
  });

  it("gives no price for routes that may cost something else", () => {
    // Changing at Finsbury Park costs the same as further in for a trip to
    // Zone 1, but there is no price for other trips that never enter it.
    const change = "Great Northern: Hatfield; Finsbury Park + Tube: Finsbury Park";
    expect(daily(`${change}; Oxford Circus`)).toBeCloseTo(27.8, 2);
    expect(price(`${change}; Seven Sisters`)).toEqual({
      gbp: null,
      note: "Fare not known for this route to Seven Sisters",
    });
    // Changing at the edge of Zone 1 can cost less from Dorking, unlike Hatfield.
    const dorking = "South Western Railway: Dorking; Vauxhall";
    expect(price(`${dorking} + Tube: Vauxhall; Oxford Circus`).gbp).toBeNull();
    expect(
      daily(`${dorking}; Waterloo + Tube: Waterloo; Oxford Circus`),
    ).toBeCloseTo(35, 2);
    // This fare is for the direct train only, as other ways can cost less.
    expect(
      daily("Thameslink: St Albans City; Blackfriars; Herne Hill"),
    ).toBeCloseTo(27, 2);
    expect(
      price(
        "Thameslink: St Albans City; Blackfriars + Southeastern: Blackfriars; Herne Hill",
      ).gbp,
    ).toBeNull();
    // TfL prices trips that go back to National Rail by their exact route.
    expect(
      price(
        `${ST_ALBANS} + Tube: King's Cross St. Pancras; London Bridge + Southeastern: London Bridge; Charing Cross`,
      ),
    ).toEqual({
      gbp: null,
      note: "Fare not known for this route to Charing Cross",
    });
    expect(price("South Western Railway: Guildford; Waterloo")).toEqual({
      gbp: null,
      note: "Fare not known, as Guildford has no contactless",
    });
    expect(price("Great Northern: Nowhere; King's Cross St Pancras").note).toBe(
      "Zone not known for Nowhere",
    );
  });

  it("does not mistake a far station for a London one with the same name", () => {
    expect(getFareZone("Rainham")).toBe("6");
    expect(getHomeZone("Rainham (Kent) (Southeastern)")).toBe(OUTSIDE_ZONES);
    expect(getFareZone("St Margarets (District)")).toBe("4");
    expect(getHomeZone("St Margarets (Herts)")).toBe(OUTSIDE_ZONES);
    expect(getHomeZone("Hayes (Kent)")).toBe("5");
    expect(getHomeZone("Hatfield (Bus)")).toBeUndefined();
  });
});

describe("railcards beyond the zones", () => {
  it("uses a day return where its price is known", () => {
    for (const railcard of ["anytime", "disabled"] as const) {
      expect(price(HATFIELD, { railcard })).toEqual({
        gbp: 321.75,
        upTo: true,
        note: "Anytime Day Return with railcard, \u00a314.85 a day. A season ticket may cost less",
      });
    }
    // Thameslink trains use St Pancras, which has a dearer ticket.
    const toStPancras = "Thameslink: Hatfield; King's Cross St Pancras";
    expect(daily(toStPancras, { railcard: "anytime" })).toBe(16.15);
    expect(daily(ST_ALBANS, { railcard: "anytime" })).toBe(18.1);
  });

  it("never cuts a contactless fare", () => {
    // Senior and Gold cards cannot buy that ticket in the morning peak, and
    // nor is it priced for a route with a change.
    const changing = `${ST_ALBANS} + ${TO_OXFORD_CIRCUS}`;
    for (const [route, railcard] of [
      [HATFIELD, "senior"],
      [changing, "anytime"],
      [changing, "disabled"],
    ] as const) {
      const { gbp, note } = price(route, { railcard, times: OFF_PEAK });
      expect(gbp).toBe(price(route, { times: OFF_PEAK }).gbp);
      expect(note).toContain(
        "A season ticket or day return with a railcard may cost less",
      );
    }
  });

  it("cuts pay as you go fares where Oyster works", () => {
    // TfL's fare finder gives these prices for Potters Bar to King's Cross.
    const route = "Great Northern: Potters Bar; King's Cross St Pancras";
    expect(daily(route, { railcard: "anytime" })).toBeCloseTo(19, 2);
    expect(
      daily(route, { railcard: "anytime", times: OFF_PEAK }),
    ).toBeCloseTo(8.2, 2);
    expect(daily(route, { railcard: "disabled" })).toBeCloseTo(12.6, 2);
    expect(price(route, { railcard: "anytime" }).note).toContain(
      "(no railcard saving). A season ticket or day return",
    );
  });
});

describe("outerFares.json", () => {
  const stations = Object.entries<{
    trains?: Record<string, string>;
    direct?: Record<string, string>;
    tubeZone1?: string;
    tubeStations?: Record<string, string>;
    canaryWharf?: string;
  }>(data.stations);

  it("uses only names that the map knows", () => {
    expect(stations.length).toBeGreaterThan(150);
    const names = stations.flatMap(([name, { trains, direct, tubeStations }]) => [
      name,
      ...[trains, direct, tubeStations].flatMap((prices) =>
        Object.values(prices ?? {}).flatMap((all) => all.split("; ")),
      ),
    ]);
    const other = names.filter(
      (name) =>
        // The map gives both stations one name.
        name !== "St Pancras" &&
        name !== "Kings Cross" &&
        getHomeZone(name) === undefined,
    );
    expect([...new Set(other)]).toEqual([]);
  });

  it("never has a dearer off-peak price", () => {
    for (const [name, station] of stations) {
      const { trains, direct, tubeZone1, tubeStations, canaryWharf } = station;
      const prices = [
        ...Object.keys({ ...trains, ...direct, ...tubeStations }),
        ...[tubeZone1, canaryWharf].filter((text) => text !== undefined),
      ];
      for (const text of prices) {
        expect(text, name).toMatch(
          /^\d+(\.\d)?\/\d+(\.\d)?( (am|pm|ampm|never)){2}$/,
        );
        const [peak, offPeak] = text.split(" ")[0]!.split("/").map(Number);
        expect(offPeak!, `${name} ${text}`).toBeLessThanOrEqual(peak!);
      }
    }
  });
});
