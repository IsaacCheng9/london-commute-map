// @vitest-environment jsdom
import { latLngToCell } from "h3-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_RENT_UNCAPPED_GBP } from "../src/map/hexLayer";
import { ComparisonPanel } from "../src/ui/comparisonPanel";
import { HexInspectorCard } from "../src/ui/inspectorCard";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { notes, tripsNote } from "../src/ui/figureInfo";
import { isAtGatwick } from "../src/worker/gatwick";
import type { RemoteSnapshotBundle } from "../src/worker/snapshotClient";
import {
  DEFAULT_COMMUTE_TIMES,
  getOfficeHub,
  hubToPinInput,
  type HexExplanation,
  type PinInput,
  type ReliabilityMode,
} from "../src/worker/types";
import { WasmEngine } from "../src/worker/wasmEngine";
import { NO_TIMES, presetTimes, timesFrom, tripLine, tripTo } from "./quickTripTimes";

const kingsCross = hubToPinInput(getOfficeHub("kings_cross"));
const northTerminal: PinInput = {
  lat: 51.1618,
  lng: -0.1773,
  label: "Flight",
};
// Share part of the name, but not the location.
const gatwickRoad: PinInput = {
  lat: 51.4464,
  lng: -0.2035,
  label: "Gatwick Road",
};

const NO_ROUTE = 65535;
const NINE_AM = 540;
/**
 * Build a real-data engine whose stops have fixed P90 minutes per area. P50 is
 * 2 minutes quicker and Scheduled is 5.
 */
function makeWasmEngine(
  stops: Record<string, [home: number, away: number]>,
  timetableBytes?: Uint8Array,
) {
  const hexes = [
    latLngToCell(51.4641, -0.1703, 9),
    latLngToCell(51.5035, -0.0195, 9),
  ].sort();
  const names = Object.keys(stops);
  const query = vi.fn((stop: number, ..._args: unknown[]) => {
    const mins = stops[names[stop]!]!;
    const lessBy = (gap: number) =>
      mins.map((value) => (value === NO_ROUTE ? value : value - gap));
    return {
      num_hexes: 2,
      scheduled_mins: lessBy(5),
      p50_mins: lessBy(2),
      p90_mins: mins,
    };
  });
  const router = {
    num_stops: () => names.length,
    num_hexes: () => 2,
    stop_name: (stop: number) => names[stop],
    load_cycles: vi.fn(),
    has_cycles: () => false,
    hex_h3_indices_for_access: () =>
      BigUint64Array.from(hexes.map((h3) => BigInt(`0x${h3}`))),
    query_isochrone_with_access: query,
    explain_hex_with_access: (id: number) => ({
      hex_index: id,
      h3_index: BigInt(`0x${hexes[id]!}`),
      scheduled_mins: 20,
      p50_mins: 20,
      p90_mins: 20,
      legs: [],
    }),
  };
  const none = new Uint16Array(2);
  const bundle = {
    timetableBytes,
    walks: {
      header: { numHexes: 2, numStations: 1, numEdges: 1 },
      hexH3Indices: hexes,
      stationEdgeOffsets: new Uint32Array([0, 1]),
      edgeHexIds: new Uint16Array([0]),
      edgeWalkMins: new Uint8Array([4]),
    },
    rents: {
      header: { numHexes: 2 },
      hexH3Indices: hexes,
      medianRentGbp: none,
      medianRent1BedGbp: none,
      medianRent2BedGbp: none,
      medianRent3BedGbp: none,
      medianPriceKGbp: none,
      priceSalesCount: none,
      lastSoldDays: none,
    },
  } as unknown as RemoteSnapshotBundle;
  const engine = new WasmEngine(
    {
      default: async () => undefined,
      WasmRouter: { from_snapshots: () => router },
    },
    bundle,
  );
  const tripsIn = (mode: ReliabilityMode, hex: number, ...places: PinInput[]) => {
    engine.quickCheckTrips(hexes[hex]!, "walk", 30, places);
    return engine.explainHex(
      hexes[hex]!,
      mode,
      "morning",
      kingsCross,
      null,
      undefined,
      "walk",
      30,
      places,
    ).quickTrips!;
  };
  const trips = (hex: number, ...places: PinInput[]) =>
    tripsIn("p90", hex, ...places);
  const gatwick = (hex: number) =>
    tripTo({ quickTrips: trips(hex) }, "Gatwick");
  const shoreditch = (hex: number) =>
    tripTo({ quickTrips: trips(hex) }, "Shoreditch");
  /** List the stop and arrival time of every quick-trip lookup so far. */
  const gatwickCalls = () =>
    query.mock.calls
      .map(([stop, , time]) => [names[stop], time])
      .filter(([name]) => name !== "King's Cross St. Pancras");
  return { gatwick, shoreditch, trips, tripsIn, query, gatwickCalls };
}

// Use OpenStreetMap's coordinates for each place.
it.each([
  ["Gatwick station", 51.1567346, -0.1609224, true],
  ["North Terminal", 51.1617304, -0.1770612, true],
  ["Gatwick Airport", 51.1540772, -0.1823226, true],
  ["Horley", 51.1716895, -0.1640754, false],
  ["Horley station", 51.1687913, -0.1609516, false],
  ["Manor Royal", 51.1321256, -0.1776546, false],
])("tells whether %s is at Gatwick", (label, lat, lng, expected) => {
  expect(isAtGatwick({ label, lat, lng })).toBe(expected);
});

describe("Gatwick estimate with real data", () => {
  const base = { "King's Cross St. Pancras": [20, 20] } as Record<
    string,
    [number, number]
  >;

  it("adds each station's allowance, keeps a 09:00 arrival and picks the quickest", () => {
    const { gatwick, gatwickCalls } = makeWasmEngine({
      ...base,
      Victoria: [20, 60],
      "London Bridge": [17, 10],
      "East Croydon": [90, 70],
    });
    // London Bridge is nearer in both areas, but its Gatwick trains leave less
    // often, so a small lead is not enough on a bad day.
    expect(gatwick(0)).toEqual({
      scheduledMins: 17 - 5 + 45,
      p50Mins: 17 - 2 + 45,
      p90Mins: 20 + 51,
    });
    expect(gatwick(1).p90Mins).toBe(10 + 55);
    expect(gatwickCalls()).toEqual([
      ["Victoria", NINE_AM - 51],
      ["London Bridge", NINE_AM - 55],
      ["East Croydon", NINE_AM - 27],
    ]);
  });

  it("reuses the result for other areas and for places at Gatwick", () => {
    const { gatwick, trips, query } = makeWasmEngine({
      ...base,
      Victoria: [20, 60],
      "London Bridge": [30, 10],
    });
    expect(gatwick(0).p90Mins).toBe(71);
    const calls = query.mock.calls.length;
    expect(trips(1, northTerminal, gatwickRoad).places).toMatchObject([
      { ...northTerminal, times: { p90Mins: 65 } },
      { ...gatwickRoad, times: NO_TIMES },
    ]);
    expect(gatwick(1).p90Mins).toBe(65);
    expect(query).toHaveBeenCalledTimes(calls);
  });

  it("answers every view from one search", () => {
    const { tripsIn, query } = makeWasmEngine({ ...base, Victoria: [20, 60] });
    const shown = tripsIn("p90", 0, northTerminal);
    expect(shown.places).toEqual([{ ...northTerminal, times: tripTo({ quickTrips: shown }, "Gatwick") }]);
    const calls = query.mock.calls.length;
    for (const mode of ["scheduled", "p50"] as const) {
      expect(tripsIn(mode, 0, northTerminal)).toEqual(shown);
    }
    expect(query).toHaveBeenCalledTimes(calls);
  });

  it("skips stations that are not loaded", () => {
    const { gatwick, gatwickCalls } = makeWasmEngine({
      ...base,
      "London Bridge": [30, 10],
    });
    expect(gatwick(0).p90Mins).toBe(30 + 55);
    expect(gatwickCalls()).toHaveLength(1);
  });

  it("uses the East Croydon bus stop only until trams are loaded", () => {
    const bus = "East Croydon Rail Station (Bus)";
    const busOnly = makeWasmEngine({ ...base, [bus]: [12, 40] });
    expect(busOnly.gatwick(0).p90Mins).toBe(12 + 27);
    const both = makeWasmEngine({
      ...base,
      [bus]: [12, 40],
      "East Croydon": [15, 40],
    });
    expect(both.gatwick(0).p90Mins).toBe(15 + 27);
    expect(both.gatwickCalls()).toHaveLength(1);
  });

  it("returns null when no station is loaded or reachable", () => {
    const missing = makeWasmEngine(base);
    expect(missing.gatwick(0)).toEqual(NO_TIMES);
    expect(missing.trips(0, northTerminal).places).toEqual([
      { ...northTerminal, times: NO_TIMES },
    ]);
    const cutOff = makeWasmEngine({ ...base, Victoria: [NO_ROUTE, 60] });
    expect(cutOff.gatwick(0)).toEqual(NO_TIMES);
    expect(cutOff.gatwick(1).p90Mins).toBe(60 + 51);
  });
});

describe("Shoreditch with real data", () => {
  it.each([
    ["Shoreditch High Street", 4],
    ["Old Street", 6],
    ["Liverpool Street", 11],
  ])("can be reached from %s", (station, walk) => {
    const stops: Record<string, [number, number]> = {
      "King's Cross St. Pancras": [20, 20],
      "Shoreditch High Street": [50, 50],
      "Old Street": [50, 50],
      "Liverpool Street": [50, 50],
    };
    stops[station] = [20, NO_ROUTE];
    const { shoreditch, trips, query, gatwickCalls } = makeWasmEngine(stops);
    expect(shoreditch(0)).toEqual({
      scheduledMins: 20 - 5 + walk,
      p50Mins: 20 - 2 + walk,
      p90Mins: 20 + walk,
    });
    expect(gatwickCalls()).toEqual([
      ["Shoreditch High Street", NINE_AM - 4],
      ["Old Street", NINE_AM - 6],
      ["Liverpool Street", NINE_AM - 11],
    ]);
    const calls = query.mock.calls.length;
    trips(1);
    expect(query).toHaveBeenCalledTimes(calls);
  });
});

describe("Gatwick estimate in the demo", () => {
  const engine = new LondonDemoEngine();
  const explain = (stationId: string, maxAccessMins = 30) =>
    engine.explainHex(
      engine.getStationHex(stationId)!,
      "p90",
      "morning",
      kingsCross,
      null,
      undefined,
      "walk",
      maxAccessMins,
      [northTerminal],
    ).quickTrips!;

  it.each([
    ["victoria", 47, 51],
    ["london_bridge", 45, 55],
    ["east_croydon", 23, 27],
  ])("goes by the nearest direct train from %s", (stationId, usual, badDay) => {
    const quickTrips = explain(stationId);
    const gatwick = tripTo({ quickTrips }, "Gatwick");
    for (const [mins, allowance] of [
      [gatwick.scheduledMins, usual],
      [gatwick.p50Mins, usual],
      [gatwick.p90Mins, badDay],
    ] as const) {
      expect(mins).toBeGreaterThanOrEqual(allowance);
      expect(mins).toBeLessThan(allowance + 10);
    }
    expect(quickTrips.places).toEqual([{ ...northTerminal, times: gatwick }]);
  });

  it("goes to Shoreditch by its quickest station or on foot", () => {
    const timesAt = (h3Index: string) => {
      const quickTrips = engine.quickCheckTrips(h3Index, "walk", 30, []);
      return Object.values(tripTo({ quickTrips }, "Shoreditch"));
    };
    const fromStation = (id: string) => timesAt(engine.getStationHex(id)!);
    expect(fromStation("old_street")).toEqual([8, 8, 8]);
    expect(fromStation("liverpool_street")).toEqual([13, 13, 13]);
    // Using only the station nearest the place would give 36, 40 and 51.
    expect(fromStation("stratford")).toEqual([26, 28, 34]);
    // The area beside it is a short walk away, without going by a station.
    expect(timesAt("89194ad346bffff")).toEqual([3, 3, 3]);
  });

  it("keeps the Heathrow time from each of its stations", () => {
    expect(
      ["paddington", "ealing_broadway", "hammersmith"].map(
        (stationId) => tripTo({ quickTrips: explain(stationId) }, "Heathrow").p90Mins,
      ),
    ).toEqual([24, 20, 35]);
  });
});

describe("Gatwick estimate text", () => {
  const explanation = (
    gatwick: number | null,
    others: number | null = 24,
  ): HexExplanation => ({
    h3Index: "89194ad1683ffff",
    bestStationName: "Brixton",
    walkMins: 5,
    scheduledMins: 20,
    p50Mins: 22,
    p90Mins: 26,
    medianRentGbp: 0,
    medianPriceKGbp: 0,
    legs: [],
    degradationDriver: "",
    reliabilityNotice: "",
    quickTrips: {
      saturdayHomeMins: 48,
      presets: presetTimes({
        Soho: others,
        Shoreditch: others && others + 6,
        Heathrow: others,
        Gatwick: gatwick,
      }),
      places:
        others === null
          ? []
          : [
              {
                ...northTerminal,
                times: gatwick === null ? NO_TIMES : timesFrom(gatwick),
              },
              { ...gatwickRoad, times: timesFrom(31) },
            ],
    },
  });

  beforeEach(() => {
    document.body.innerHTML = "";
  });

  function renderCard(value: HexExplanation, mode: ReliabilityMode = "p90") {
    const host = document.createElement("div");
    document.body.append(host);
    new HexInspectorCard(host, vi.fn()).render(
      value,
      mode,
      "morning",
      {
        ...kingsCross,
        snappedStationId: "0",
        snappedStationName: "King's Cross St. Pancras",
        snapWalkMins: 0,
      },
      null,
      "wasm",
    );
    return host;
  }

  function renderTable(value: HexExplanation, mode: ReliabilityMode = "p90") {
    const root = document.createElement("aside");
    new ComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    }).update({
      comparedHexIds: [value.h3Index],
      comparedExplanations: { [value.h3Index]: value },
      cells: [],
      open: true,
      activeMode: mode,
      trip: "morning",
      times: DEFAULT_COMMUTE_TIMES,
      rentBedrooms: "1bed",
      maxRentGbp: MAX_RENT_UNCAPPED_GBP,
      coupleMode: false,
      pinALabel: "King's Cross",
      pinBLabel: "",
      selectedHexId: null,
      inspectorOpen: false,
      mapPickActive: false,
      loading: false,
      engineSource: "wasm",
      quickTripPlaces: value.quickTrips?.places,
    });
    const rows = (metric: string) =>
      [...root.querySelectorAll(`tr[data-metric="${metric}"]`)].map((row) =>
        [...row.children].map((cell) => cell.textContent),
      );
    return { root, rows };
  }

  it("marks the estimate in area details", () => {
    const host = renderCard(explanation(74));
    const value = host.querySelector<HTMLElement>(
      ".inspector-quick-trips__value",
    )!;
    expect(value.textContent).toBe(
      tripLine(
        "Soho 24m",
        "Shoreditch 30m",
        "Heathrow 24m",
        "Gatwick est. 74m",
      ),
    );
    const info = host.querySelector('[data-section="quick-trips"] .figure-info')!;
    expect(info.getAttribute("aria-description")).toBe(
      `${tripsNote("p90", true)}\n\n${notes.saturdayHome}`,
    );
    expect(tripsNote("p90", true)).toContain("the longest usual wait");
    expect(tripsNote("p90", true)).toContain(
      "doesn't include delays to the Gatwick train",
    );
    expect(
      [...host.querySelectorAll(".inspector-quick-trips__place")].map(
        (row) => row.textContent,
      ),
    ).toEqual(["Flightest. 74m", "Gatwick Road31m"]);
  });

  it("leaves Gatwick out of area details when it has no route", () => {
    const host = renderCard(explanation(null));
    const value = host.querySelector(".inspector-quick-trips__value")!;
    expect(value.textContent).toBe(
      tripLine("Soho 24m", "Shoreditch 30m", "Heathrow 24m"),
    );
    const info = host.querySelector('[data-section="quick-trips"] .figure-info')!;
    expect(info.getAttribute("aria-description")).toBe(
      `${tripsNote("p90", false)}\n\n${notes.saturdayHome}`,
    );
  });

  it("labels the estimate in the comparison table", () => {
    const { root, rows } = renderTable(explanation(74));
    expect(rows("quick-trips")).toEqual([
      [
        "Soho / Shoreditch / Heathrow / Gatwick est. (P90)",
        "24m / 30m / 24m / 74m",
      ],
    ]);
    expect(
      root
        .querySelector('[data-metric="quick-trips"] .figure-info')!
        .getAttribute("aria-description"),
    ).toBe(tripsNote("p90", true));
    expect(rows("quick-trip-place")).toEqual([
      ["Flight (P90)", "est. 74m"],
      ["Gatwick Road (P90)", "31m"],
    ]);
  });

  it.each([
    ["scheduled", "Scheduled", 12, 62, 19, "no delays"],
    ["p50", "P50", 17, 67, 24, "typical weekday"],
    ["p90", "P90", 24, 74, 31, "bad weekday"],
  ] as const)(
    "matches the %s view everywhere",
    (mode, label, soho, gatwick, road, note) => {
      const saturday = ["Home from Soho, Saturday 23:30", "48m"];
      const line = tripLine(
        `Soho ${soho}m`,
        `Shoreditch ${soho + 6}m`,
        `Heathrow ${soho}m`,
        `Gatwick est. ${gatwick}m`,
      );
      const section = renderCard(explanation(74), mode).querySelector(
        '[data-section="quick-trips"]',
      )!;
      expect(section.querySelector("h3")!.textContent).toBe(
        `Quick Trips (${label})`,
      );
      expect(section.querySelector(".fold__value")!.textContent).toBe(
        "weekday by 09:00",
      );
      expect(section.querySelector(".fold__line")!.textContent).toBe(
        `${line}\u00a0\u00b7 Flight est. ${gatwick}m\u00a0\u00b7 Gatwick Road ${road}m`,
      );
      expect(
        section.querySelector(".inspector-quick-trips")!.textContent,
      ).toBe(
        `${line}Flightest. ${gatwick}mGatwick Road${road}m${saturday.join("")}`,
      );

      const { root, rows } = renderTable(explanation(74), mode);
      expect([...rows("quick-trips"), ...rows("quick-trip-place")]).toEqual([
        [
          `Soho / Shoreditch / Heathrow / Gatwick est. (${label})`,
          `${soho}m / ${soho + 6}m / ${soho}m / ${gatwick}m`,
        ],
        [`Flight (${label})`, `est. ${gatwick}m`],
        [`Gatwick Road (${label})`, `${road}m`],
      ]);
      expect(
        root.querySelector<HTMLElement>('[data-metric="quick-trips"] [title]')!
          .title,
      ).toBe(
        `Soho ${soho}m \u00b7 Shoreditch ${soho + 6}m \u00b7 Heathrow ${soho}m \u00b7 Gatwick est. ${gatwick}m`,
      );
      // Saturday stays on the timetable, whichever view is chosen.
      expect(rows("saturday-home")).toEqual([saturday]);
      const hinted = root.querySelectorAll('[data-hint="weekday by 09:00"]');
      expect(hinted).toHaveLength(1);
      expect(hinted[0]!.textContent).toContain("Soho");
      const text = tripsNote(mode, true);
      expect(text).toContain(note);
      expect(text).toContain(`the ${label} journey to Victoria`);
      for (const info of [
        section.querySelector(".figure-info"),
        root.querySelector('[data-metric="quick-trips"] .figure-info'),
      ]) {
        expect(info!.getAttribute("aria-description")).toContain(text);
      }
    },
  );

  it("shows a dash, or the only known time, in the comparison table", () => {
    expect(renderTable(explanation(null)).rows("quick-trips")[0]![1]).toBe(
      "24m / 30m / 24m / \u2014",
    );
    expect(renderTable(explanation(74, null)).rows("quick-trips")[0]![1]).toBe(
      "\u2014 / \u2014 / \u2014 / 74m",
    );
    // Without that row, the added places have to say when they are for.
    const { quickTrips, ...area } = explanation(74);
    const { root, rows } = renderTable({
      ...area,
      quickTrips: { ...quickTrips!, presets: presetTimes({}) },
    });
    expect(rows("quick-trips")).toEqual([]);
    expect(
      [...root.querySelectorAll<HTMLElement>('[data-metric="quick-trip-place"] th')].map(
        (label) => label.dataset.hint,
      ),
    ).toEqual(["weekday by 09:00", "weekday by 09:00"]);
  });
});
