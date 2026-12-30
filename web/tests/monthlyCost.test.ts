// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { ComparisonPanel } from "../src/ui/comparisonPanel";
import { getFareZone, OUTSIDE_ZONES } from "../src/ui/fareZones";
import { HexInspectorCard } from "../src/ui/inspectorCard";
import {
  formatHomeZone,
  formatMonthlyGbp,
  getMonthlyTotal,
  getRouteTravelCost,
  getTravelCost,
  getTravelcard,
} from "../src/ui/monthlyCost";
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
} from "../src/worker/types";

function leg(
  fromStop: string,
  toStop: string,
  viaStops: readonly string[] | undefined = [],
  mode: TransitMode = "tube",
): RouteLeg {
  return {
    routeName: "Test line",
    mode,
    fromStop,
    toStop,
    viaStops,
    durationMins: 10,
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
    satLateMins: 30,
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
    ["Reading", OUTSIDE_ZONES],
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
    expect([...names].filter((n) => getFareZone(n) === undefined)).toEqual([]);
    expect(
      [...names].filter((n) => getFareZone(n) === OUTSIDE_ZONES).sort(),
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

describe("getTravelcard", () => {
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
  ])("prices every range starting at Zone %i", (low, prices) => {
    prices.forEach((gbp, index) => {
      const high = low + index;
      expect(getTravelcard([String(low), String(high)])).toEqual({
        gbp,
        low,
        high,
      });
    });
  });

  it("uses the cheaper zone of a boundary station for each journey", () => {
    expect(getTravelcard(["2/3", "1"])).toMatchObject({ low: 1, high: 2 });
    expect(getTravelcard(["2/3", "4"])).toMatchObject({ low: 3, high: 4 });
    expect(getTravelcard(["2/3", "2/3"])).toMatchObject({ gbp: 128.7 });
  });
});

describe("getRouteTravelCost", () => {
  it("includes zones passed on the way, not just where the ride ends", () => {
    expect(
      getRouteTravelCost([leg("Finsbury Park", "Brixton", ["Victoria"])], 5),
    ).toEqual({ gbp: 171.7, note: "Zones 1-2 Travelcard" });
    expect(getRouteTravelCost([leg("Stratford", "Canary Wharf")], 5)).toEqual({
      gbp: 128.7,
      note: "Zone 2 Travelcard",
    });
  });

  it("covers buses with the rail Travelcard and prices bus-only routes as a pass", () => {
    const bus = leg("Hill (Bus)", "Brixton (Bus)", undefined, "bus");
    expect(
      getRouteTravelCost([bus, leg("Brixton", "Victoria")], 5).gbp,
    ).toBe(171.7);
    expect(getRouteTravelCost([bus], 5)).toEqual({
      gbp: 100.3,
      note: "Bus & Tram Pass",
    });
  });

  const tram = leg("Wimbledon Tram", "West Croydon", [], "tram");
  const bus109 = {
    ...leg("West Croydon (Bus)", "Brixton (Bus)", [], "bus"),
    routeName: "109",
  };

  it("uses a Bus & Tram Pass for the tram alone or with a bus", () => {
    const pass = { gbp: 100.3, note: "Bus & Tram Pass" };
    expect(getRouteTravelCost([tram], 5)).toEqual(pass);
    expect(getRouteTravelCost([tram, bus109], 5)).toEqual(pass);
  });

  it("covers the tram with a Travelcard that already includes Zone 5", () => {
    const train = leg("West Croydon", "Norwood Junction", [], "overground");
    expect(getRouteTravelCost([tram, train], 5)).toEqual({
      gbp: 128.7,
      note: "Zones 4-5 Travelcard",
    });
  });

  it("includes Zone 3 when a bus connects a tram to the Zone 1-2 Tube", () => {
    const tube = leg("Brixton", "Victoria", ["Stockwell", "Vauxhall", "Pimlico"]);
    expect(getRouteTravelCost([tram, bus109, tube], 5)).toEqual({
      gbp: 201.6,
      note: "Zones 1-3 Travelcard",
    });
  });

  it("charges nothing for a walk", () => {
    expect(getRouteTravelCost([], 12).gbp).toBe(0);
  });

  it("gives a reason instead of a price when it cannot be sure", () => {
    const unknownStops = { ...leg("Finsbury Park", "Brixton") };
    delete (unknownStops as { viaStops?: unknown }).viaStops;
    const cases: [RouteLeg[], number | undefined, string][] = [
      [[], undefined, "No route available"],
      [[leg("Reading", "Paddington")], 5, "Reading is outside Zones 1-9"],
      [[leg("Nowhere", "Paddington")], 5, "Zone not known for Nowhere"],
      [[unknownStops], 5, "Stops on this route are not known"],
      [
        [leg("Putney Pier", "Bank", [], "river_bus")],
        5,
        "Travelcards do not cover River Bus",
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
    expect(getTravelCost(exp, false).gbp).toBe(201.6);
  });
});

describe("getTravelCost with two workplaces", () => {
  it("adds one ticket for each workplace", () => {
    expect(getTravelCost(TWO_WORKPLACES, true)).toEqual({
      gbp: 171.7 + 128.7,
      note: "A: Zones 1-2 Travelcard \u00b7 B: Zone 2 Travelcard",
    });
  });

  it("gives no price when either commute has none", () => {
    const exp = { ...TWO_WORKPLACES, pinBLegs: [leg("Slough", "Paddington")] };
    expect(getTravelCost(exp, true)).toEqual({
      gbp: null,
      note: "A: Zones 1-2 Travelcard \u00b7 B: Slough is outside Zones 1-9",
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

  function renderCard(exp: HexExplanation, pinB: ResolvedPin | null = null) {
    const root = document.createElement("aside");
    const card = new HexInspectorCard(root, () => {});
    card.render(exp, "p90", "morning", PIN_A, pinB, "wasm");
    return {
      zone: root.querySelector(".inspector-card__zone")?.textContent,
      travel: root.querySelector(".tax-metric--travel")?.textContent,
      total: root.querySelector(".tax-metric--total")?.textContent,
    };
  }

  function renderTable(a: HexExplanation, b: HexExplanation, coupleMode = false) {
    const root = document.createElement("aside");
    const panel = new ComparisonPanel(root, {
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
      travel: "Travel (Adult Monthly)\u00a3171.70/moZones 1-2 Travelcard",
      total: "Est. Monthly Total\u00a32,272/moRent + council tax + travel",
    });
  });

  it("never calls a partial total complete in the area details", () => {
    const noTax = renderCard(explanation({ neighbourhood: undefined }));
    expect(noTax.total).toBe(
      "Partial Monthly Total\u00a32,172/moRent + travel, without council tax",
    );
    const noTravel = renderCard(
      explanation({ legs: [leg("Reading", "Paddington")] }),
    );
    expect(noTravel.travel).toContain("No priceReading is outside Zones 1-9");
    expect(noTravel.total).toBe(
      "Partial Monthly Total\u00a32,100/moRent + council tax, without travel",
    );
  });

  it("labels travel to both workplaces in both views", () => {
    const card = renderCard(TWO_WORKPLACES, PIN_B);
    expect(card.travel).toContain("Both Workplaces");
    expect(card.travel).toContain("\u00a3300.40/mo");
    const row = renderTable(TWO_WORKPLACES, TWO_WORKPLACES, true);
    expect(row("travel").label).toBe(
      "Travel to both workplaces (adult monthly)",
    );
    expect(row("travel").cells[0]).toContain("\u00a3300.40/mo");
    expect(row("est-total").cells[0]).toContain("\u00a32,400/mo");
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
      "\u00a32,272/moRent + council tax + travel",
      "\u00a32,229/moRent + council tax + travel",
    ]);
    expect(row("est-total").best).toEqual([false, true]);
  });

  it("does not rank a partial total against a complete one", () => {
    const row = renderTable(
      explanation(),
      explanation({ legs: [leg("Reading", "Paddington")] }),
    );
    expect(row("est-total").cells[1]).toBe(
      "\u00a32,100/moRent + council tax, without travel",
    );
    expect(row("est-total").best).toEqual([false, false]);
  });
});
