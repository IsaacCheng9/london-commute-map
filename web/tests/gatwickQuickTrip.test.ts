// @vitest-environment jsdom
import { latLngToCell } from "h3-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_RENT_UNCAPPED_GBP } from "../src/map/hexLayer";
import { createComparisonPanel } from "../src/ui/comparison/panel";
import { TestCard as HexInspectorCard } from "./areaCard";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { describeTrips, notes } from "../src/ui/figureInfo";
import { GATWICK_PIN, isAtGatwick } from "../src/worker/gatwick";
import type { RemoteSnapshotBundle } from "../src/worker/snapshotClient";
import {
  ACCESS_MODES,
  DEFAULT_COMMUTE_TIMES,
  RELIABILITY_MODES,
  getOfficeHub,
  hubToPinInput,
  type AccessMode,
  type HexExplanation,
  type PinInput,
  type ReliabilityMode,
  type WalkSpeed,
} from "../src/worker/types";
import { WasmEngine } from "../src/worker/wasmEngine";
import { readGoldenTimetable } from "./goldenTimetable";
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
  walkSpeed?: WalkSpeed,
) {
  const hexes = [
    latLngToCell(51.4641, -0.1703, 9),
    latLngToCell(51.5035, -0.0195, 9),
  ].sort();
  hexes.push(latLngToCell(GATWICK_PIN.lat, GATWICK_PIN.lng, 9));
  const names = Object.keys(stops);
  const airport = names.indexOf("Gatwick Airport");
  const edges = airport < 0 ? [0] : [0, 2];
  const query = vi.fn((stop: number, ..._args: unknown[]) => {
    const mins = [...stops[names[stop]!]!, NO_ROUTE];
    const lessBy = (gap: number) =>
      mins.map((value) => (value === NO_ROUTE ? value : value - gap));
    return {
      num_hexes: 3,
      scheduled_mins: lessBy(5),
      p50_mins: lessBy(2),
      p90_mins: mins,
    };
  });
  const router = {
    num_stops: () => names.length,
    num_hexes: () => 3,
    stop_name: (stop: number) => names[stop],
    load_walks: vi.fn(),
    load_cycles: vi.fn(),
    load_drives: vi.fn(),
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
  const none = new Uint16Array(3);
  const bundle = {
    timetableBytes,
    walksBytes: new Uint8Array(),
    walks: {
      header: {
        numHexes: 3,
        numStations: names.length,
        numEdges: edges.length,
      },
      hexH3Indices: hexes,
      stationEdgeOffsets: Uint32Array.from(
        { length: names.length + 1 },
        (_, stop) => (stop === 0 ? 0 : airport >= 0 && stop > airport ? 2 : 1),
      ),
      edgeHexIds: Uint16Array.from(edges),
      edgeWalkMins: new Uint8Array(edges.length),
    },
    rents: {
      header: { numHexes: 3 },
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
    { walkSpeed },
  );
  const explain = (
    hex: number,
    mode: ReliabilityMode = "p90",
    places: PinInput[] = [],
  ) =>
    engine.explainHex(
      hexes[hex]!,
      mode,
      "morning",
      kingsCross,
      null,
      undefined,
      "walk",
      30,
      places,
    );
  const tripsIn = (mode: ReliabilityMode, hex: number, ...places: PinInput[]) => {
    engine.quickCheckTrips(hexes[hex]!, "walk", 30, places);
    return explain(hex, mode, places).quickTrips!;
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
  return {
    ...{ gatwick, shoreditch, explain, trips, tripsIn, query, gatwickCalls },
    ...{ engine, router, hexes, walks: bundle.walks },
  };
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

describe("Gatwick with real data", () => {
  // Leave the way to Victoria far slower than the direct train, as it is from
  // Crawley, so going by Victoria would show.
  const stops: Record<string, [number, number]> = {
    "King's Cross St. Pancras": [20, 20],
    Victoria: [70, 60],
    "Gatwick Airport": [12, 45],
  };

  it("uses the timetable's own trains, for a 09:00 arrival", () => {
    const { gatwick, gatwickCalls } = makeWasmEngine(stops);
    expect(gatwick(0)).toEqual({ scheduledMins: 7, p50Mins: 10, p90Mins: 12 });
    expect(gatwick(1).p90Mins).toBe(45);
    expect(gatwickCalls()).toEqual([["Gatwick Airport", NINE_AM]]);
  });

  it("reuses the result for other areas and for places at Gatwick", () => {
    const { gatwick, trips, query } = makeWasmEngine(stops);
    expect(gatwick(0).p90Mins).toBe(12);
    const calls = query.mock.calls.length;
    expect(trips(1, northTerminal, gatwickRoad).places).toMatchObject([
      { ...northTerminal, times: { p90Mins: 45 } },
      { ...gatwickRoad, times: NO_TIMES },
    ]);
    expect(query).toHaveBeenCalledTimes(calls);
  });

  it("answers every view from one search", () => {
    const { tripsIn, query } = makeWasmEngine(stops);
    const shown = tripsIn("p90", 0, northTerminal);
    expect(shown.places).toEqual([
      { ...northTerminal, times: tripTo({ quickTrips: shown }, "Gatwick") },
    ]);
    const calls = query.mock.calls.length;
    for (const mode of ["scheduled", "p50"] as const) {
      expect(tripsIn(mode, 0, northTerminal)).toEqual(shown);
    }
    expect(query).toHaveBeenCalledTimes(calls);
  });

  it.each([
    ["without high-speed trains", [1, 8], 8],
    ["allowing high-speed trains", [17, 136], 128],
  ] as const)(
    "arrives by 14:00 on a Saturday, with no simulated delays, %s",
    async (_, windows, mask) => {
      const saturday = await readGoldenTimetable(windows);
      const { gatwick, explain, query } = makeWasmEngine(stops, saturday);
      expect(gatwick(0).scheduledMins).toBe(7);
      const trips = () =>
        query.mock.calls.filter(([, , , window]) => window === mask);
      expect(trips()).toEqual([[2, 0, 840, mask, 0, 42n, 0, 30]]);
      gatwick(1);
      expect(trips()).toHaveLength(1);
      expect(explain(0).weekdayQuickTrips).toBeUndefined();
    },
  );

  it.each([undefined, [1, 2]] as const)(
    "falls back to a weekday when the data has no Saturday afternoon (%s)",
    async (windows) => {
      const { gatwick, explain, query } = makeWasmEngine(
        stops,
        await readGoldenTimetable(windows),
      );
      expect(gatwick(0).p90Mins).toBe(12);
      expect(query.mock.calls.some(([, , , window]) => window === 8)).toBe(false);
      expect(explain(0).weekdayQuickTrips).toBe(true);
    },
  );

  it("returns null when Gatwick is not loaded or reachable", () => {
    const { "Gatwick Airport": _gatwick, ...withoutRail } = stops;
    const missing = makeWasmEngine(withoutRail);
    expect(missing.gatwick(0)).toEqual(NO_TIMES);
    expect(missing.trips(0, northTerminal).places).toEqual([
      { ...northTerminal, times: NO_TIMES },
    ]);
    const cutOff = makeWasmEngine({ ...stops, "Gatwick Airport": [NO_ROUTE, 60] });
    expect(cutOff.gatwick(0)).toEqual(NO_TIMES);
    expect(cutOff.gatwick(1).p90Mins).toBe(60);
  });
});

describe("Shoreditch with real data", () => {
  it.each([
    ["Shoreditch High Street", 7],
    ["Old Street", 9],
    ["Liverpool Street", 12],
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
      ["Shoreditch High Street", NINE_AM - 7],
      ["Old Street", NINE_AM - 9],
      ["Liverpool Street", NINE_AM - 12],
    ]);
    const calls = query.mock.calls.length;
    trips(1);
    expect(query).toHaveBeenCalledTimes(calls);
  });

  it.each([
    [9, 30, { scheduledMins: 36, p50Mins: 39, p90Mins: 41 }],
    [10, 30, { scheduledMins: 26, p50Mins: 31, p90Mins: 37 }],
    // Drive on a bad day too, although a walk to Old Street is quicker then.
    [10, 45, { scheduledMins: 26, p50Mins: 31, p90Mins: 52 }],
  ])("drives to one station if that saves %i of 10 minutes over all, with %i on a bad day", (saved, badDay, times) => {
    const { engine, router, hexes, walks, query } = makeWasmEngine({
      "King's Cross St. Pancras": [20, 20],
      "Shoreditch High Street": [45, 45],
      "Old Street": [32, 32],
    });
    // Number areas differently for driving, as the router does.
    router.hex_h3_indices_for_access = (code?: number) =>
      BigUint64Array.from(
        ACCESS_MODES[code!] === "drive" ? hexes.slice(1) : hexes,
        (h3) => BigInt(`0x${h3}`),
      );
    const onFoot = query.getMockImplementation()!;
    // Driving helps only by Shoreditch High Street, where it saves plenty over
    // a walk.
    query.mockImplementation((stop, ...args) => {
      const mode = ACCESS_MODES[args[5] as number]!;
      if (mode === "walk" || (mode === "walk,drive" && stop !== 1)) {
        return onFoot(stop, ...args);
      }
      const count = mode === "drive" ? 2 : 3;
      const fill = (mins: number) =>
        Array<number>(count).fill(stop === 1 ? mins : NO_ROUTE);
      return {
        ...{ num_hexes: count, scheduled_mins: fill(29 - saved) },
        ...{ p50_mins: fill(24), p90_mins: fill(badDay) },
      };
    });
    engine.addDrives({ bytes: new Uint8Array(), snapshot: walks }, engine);
    const quickTrips = engine.quickCheckTrips(hexes[1]!, "walk,drive", 30, []);
    expect(tripTo({ quickTrips }, "Shoreditch")).toEqual(times);
    // The router turns down limits past the end of a table.
    for (const args of query.mock.calls) {
      if (ACCESS_MODES[args[6] as number] === "drive") expect(args[7]).toBe(20);
    }
  });

  it.each([
    ["slower", 8, 10, 14],
    ["faster", 6, 8, 10],
  ] as const)(
    "times the last walk for a %s walker",
    (speed, highStreet, oldStreet, liverpoolStreet) => {
      const { shoreditch, gatwickCalls } = makeWasmEngine(
        {
          "King's Cross St. Pancras": [20, 20],
          "Shoreditch High Street": [50, 50],
          "Old Street": [20, 20],
          "Liverpool Street": [50, 50],
        },
        undefined,
        speed,
      );
      expect(shoreditch(0).p90Mins).toBe(20 + oldStreet);
      expect(gatwickCalls()).toEqual([
        ["Shoreditch High Street", NINE_AM - highStreet],
        ["Old Street", NINE_AM - oldStreet],
        ["Liverpool Street", NINE_AM - liverpoolStreet],
      ]);
    },
  );

  it("leaves time for the last walk before 14:00 on a Saturday", async () => {
    const { shoreditch, gatwickCalls } = makeWasmEngine(
      { "King's Cross St. Pancras": [20, 20], "Old Street": [20, 20] },
      await readGoldenTimetable([1, 8]),
    );
    expect(shoreditch(0).scheduledMins).toBe(20 - 5 + 9);
    expect(gatwickCalls()).toEqual([["Old Street", 840 - 9]]);
  });
});

it("goes to Shoreditch one way on every kind of day in the demo", () => {
  const engine = new LondonDemoEngine();
  const { cells } = engine.computeIsochrone({
    ...{ requestId: 1, mode: "p90", trip: "morning", maxCutoffMins: 120 },
    ...{ pinA: kingsCross, pinB: null, accessMode: "walk,drive", maxAccessMins: 30 },
  });
  let numDriven = 0;
  for (const { h3Index } of cells) {
    const timesBy = (mode: AccessMode, mins: number) =>
      tripTo(
        { quickTrips: engine.quickCheckTrips(h3Index, mode, mins, []) },
        "Shoreditch",
      );
    const walked = timesBy("walk", 30);
    // The rule compares ways to a station, not a walk of up to 30 minutes all
    // the way there.
    if ((walked.scheduledMins ?? Infinity) <= 30) continue;
    const driven = timesBy("drive", 20);
    const isDriven =
      (walked.scheduledMins ?? Infinity) - (driven.scheduledMins ?? Infinity) >= 10;
    if (isDriven) numDriven++;
    expect(timesBy("walk,drive", 30), h3Index).toEqual(isDriven ? driven : walked);
  }
  expect(numDriven).toBeGreaterThan(0);
});

describe("Gatwick in the demo", () => {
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
    ["victoria", 47],
    ["london_bridge", 45],
    ["east_croydon", 23],
  ])("goes by the nearest direct train from %s", (stationId, allowance) => {
    const quickTrips = explain(stationId);
    const gatwick = tripTo({ quickTrips }, "Gatwick");
    for (const mins of Object.values(gatwick)) {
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
    expect(fromStation("old_street")).toEqual([9, 9, 9]);
    expect(fromStation("liverpool_street")).toEqual([14, 14, 14]);
    // Using only the station nearest the place would give 36, 40 and 51.
    expect(fromStation("stratford")).toEqual([27, 29, 35]);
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

describe("Gatwick text", () => {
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
    weekdayQuickTrips: true,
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
    createComparisonPanel(root, {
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

  it("shows Gatwick in area details", () => {
    const host = renderCard(explanation(74));
    const value = host.querySelector<HTMLElement>(
      ".inspector-quick-trips__value",
    )!;
    expect(value.textContent).toBe(
      tripLine(
        "Soho 24m",
        "Shoreditch 30m",
        "Heathrow 24m",
        "Gatwick 74m",
      ),
    );
    const info = host.querySelector('[data-section="quick-trips"] .figure-info')!;
    expect(info.getAttribute("aria-description")).toBe(
      `${describeTrips("p90", true).note}\n\n${notes.saturdayHome}`,
    );
    expect(
      [...host.querySelectorAll(".inspector-quick-trips__place")].map(
        (row) => row.textContent,
      ),
    ).toEqual(["Flight74m", "Gatwick Road31m"]);
  });

  it("leaves Gatwick out of area details when it has no route", () => {
    const host = renderCard(explanation(null));
    const value = host.querySelector(".inspector-quick-trips__value")!;
    expect(value.textContent).toBe(
      tripLine("Soho 24m", "Shoreditch 30m", "Heathrow 24m"),
    );
    const info = host.querySelector('[data-section="quick-trips"] .figure-info')!;
    expect(info.getAttribute("aria-description")).toBe(
      `${describeTrips("p90", true).note}\n\n${notes.saturdayHome}`,
    );
  });

  it("shows Gatwick in the comparison table", () => {
    const { root, rows } = renderTable(explanation(74));
    expect(rows("quick-trips")).toEqual([
      [
        "Soho / Shoreditch / Heathrow / Gatwick (Bad day)",
        "24m / 30m / 24m / 74m",
      ],
    ]);
    expect(
      root
        .querySelector('[data-metric="quick-trips"] .figure-info')!
        .getAttribute("aria-description"),
    ).toBe(describeTrips("p90", true).note);
    expect(rows("quick-trip-place")).toEqual([
      ["Flight (Bad day)", "74m"],
      ["Gatwick Road (Bad day)", "31m"],
    ]);
  });

  it.each([
    ["scheduled", "Scheduled", 12, 62, 19, "no delays"],
    ["p50", "Typical day", 17, 67, 24, "typical weekday"],
    ["p90", "Bad day", 24, 74, 31, "bad weekday"],
  ] as const)(
    "matches the %s view everywhere",
    (mode, label, soho, gatwick, road, note) => {
      const saturday = ["Home from Soho, Saturday 23:30", "48m"];
      const line = tripLine(
        `Soho ${soho}m`,
        `Shoreditch ${soho + 6}m`,
        `Heathrow ${soho}m`,
        `Gatwick ${gatwick}m`,
      );
      const section = renderCard(explanation(74), mode).querySelector(
        '[data-section="quick-trips"]',
      )!;
      expect(section.querySelector("h3")!.textContent).toBe(
        mode === "scheduled" ? "Quick Trips" : `Quick Trips (${label})`,
      );
      expect(section.querySelector(".fold__value")!.textContent).toBe(
        "weekday by 09:00",
      );
      expect(section.querySelector(".fold__line")!.textContent).toBe(
        `${line}\u00a0\u00b7 Flight ${gatwick}m\u00a0\u00b7 Gatwick Road ${road}m`,
      );
      expect(
        section.querySelector(".inspector-quick-trips")!.textContent,
      ).toBe(
        `${line}Flight${gatwick}mGatwick Road${road}m${saturday.join("")}`,
      );

      const { root, rows } = renderTable(explanation(74), mode);
      expect([...rows("quick-trips"), ...rows("quick-trip-place")]).toEqual([
        [
          `Soho / Shoreditch / Heathrow / Gatwick (${label})`,
          `${soho}m / ${soho + 6}m / ${soho}m / ${gatwick}m`,
        ],
        [`Flight (${label})`, `${gatwick}m`],
        [`Gatwick Road (${label})`, `${road}m`],
      ]);
      expect(
        root.querySelector<HTMLElement>('[data-metric="quick-trips"] [title]')!
          .title,
      ).toBe(
        `Soho ${soho}m \u00b7 Shoreditch ${soho + 6}m \u00b7 Heathrow ${soho}m \u00b7 Gatwick ${gatwick}m`,
      );
      // Saturday stays on the timetable, whichever view is chosen.
      expect(rows("saturday-home")).toEqual([saturday]);
      const hinted = root.querySelectorAll('[data-hint="weekday by 09:00"]');
      expect(hinted).toHaveLength(1);
      expect(hinted[0]!.textContent).toContain("Soho");
      const text = describeTrips(mode, true).note;
      expect(text).toContain(note);
      for (const info of [
        section.querySelector(".figure-info"),
        root.querySelector('[data-metric="quick-trips"] .figure-info'),
      ]) {
        expect(info!.getAttribute("aria-description")).toContain(text);
      }
    },
  );

  it.each(RELIABILITY_MODES)(
    "shows timetabled Saturday times in the %s view, and none over 2 hours",
    (mode) => {
      const { weekdayQuickTrips: _weekday, ...saturday } = explanation(133);
      const section = renderCard(saturday, mode).querySelector(
        '[data-section="quick-trips"]',
      )!;
      expect(section.querySelector("h3")!.textContent).toBe("Quick Trips");
      expect(section.querySelector(".fold__value")!.textContent).toBe(
        "Saturday by 14:00",
      );
      // While loading, the day isn't known yet, so the view may not apply.
      const loading = renderCard({ ...saturday, loading: true }, mode);
      expect(
        loading.querySelector('[data-section="quick-trips"] h3')!.textContent,
      ).toBe("Quick Trips");
      const line = tripLine(
        ...["Soho 12m", "Shoreditch 18m", "Heathrow 12m"],
        "Gatwick No trip after 12:00",
      );
      expect(
        section.querySelector(".inspector-quick-trips__value")!.textContent,
      ).toBe(line);
      expect(
        [...section.querySelectorAll(".inspector-quick-trips__place")].map(
          (row) => row.textContent,
        ),
      ).toEqual(["FlightNo trip after 12:00", "Gatwick Road19m"]);

      const { root, rows } = renderTable(saturday, mode);
      expect([...rows("quick-trips"), ...rows("quick-trip-place")]).toEqual([
        [
          "Soho / Shoreditch / Heathrow / Gatwick (Scheduled)",
          "12m / 18m / 12m / No trip after 12:00",
        ],
        ["Flight (Scheduled)", "No trip after 12:00"],
        ["Gatwick Road (Scheduled)", "19m"],
      ]);
      expect(root.querySelectorAll('[data-hint="Saturday by 14:00"]')).toHaveLength(1);
      expect(root.querySelector('[data-hint^="weekday"]')).toBeNull();
      expect(
        root
          .querySelector('[data-metric="quick-trips"] .figure-info')!
          .getAttribute("aria-description"),
      ).toContain("Saturday delays aren't known");
    },
  );

  it("quotes a Saturday trip of exactly 2 hours, and admits its limit", () => {
    const { weekdayQuickTrips: _weekday, ...saturday } = explanation(132);
    expect(renderTable(saturday).rows("quick-trip-place")[0]![1]).toBe("120m");
    const { weekdayQuickTrips: _none, ...unreachable } = explanation(null);
    expect(renderTable(unreachable).rows("quick-trip-place")[0]![1]).toBe(
      "No trip after 12:00",
    );
  });

  it("shows a dash, the only known time or no route in the comparison table", () => {
    expect(renderTable(explanation(null)).rows("quick-trips")[0]![1]).toBe(
      "24m / 30m / 24m / \u2014",
    );
    expect(renderTable(explanation(74, null)).rows("quick-trips")[0]![1]).toBe(
      "\u2014 / \u2014 / \u2014 / 74m",
    );
    const { quickTrips, ...area } = explanation(74);
    const { rows } = renderTable({
      ...area,
      quickTrips: { ...quickTrips!, presets: presetTimes({}) },
    });
    expect(rows("quick-trips")[0]![1]).toBe("No route");
  });
});
