// @vitest-environment jsdom
import { latLngToCell } from "h3-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_RENT_UNCAPPED_GBP } from "../src/map/hexLayer";
import { ComparisonPanel } from "../src/ui/comparisonPanel";
import { HexInspectorCard } from "../src/ui/inspectorCard";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { notes } from "../src/ui/figureInfo";
import { GATWICK_ESTIMATE_NOTE, isAtGatwick } from "../src/worker/gatwick";
import type { RemoteSnapshotBundle } from "../src/worker/snapshotClient";
import {
  DEFAULT_COMMUTE_TIMES,
  getOfficeHub,
  hubToPinInput,
  type HexExplanation,
  type PinInput,
} from "../src/worker/types";
import { WasmEngine } from "../src/worker/wasmEngine";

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

/** Build a real-data engine whose stops have fixed P90 minutes per area. */
function makeWasmEngine(stops: Record<string, [home: number, away: number]>) {
  const hexes = [
    latLngToCell(51.4641, -0.1703, 9),
    latLngToCell(51.5035, -0.0195, 9),
  ].sort();
  const names = Object.keys(stops);
  const query = vi.fn((stop: number, ..._args: unknown[]) => {
    const mins = stops[names[stop]!]!;
    return {
      num_hexes: 2,
      scheduled_mins: mins,
      p50_mins: mins,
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
  const trips = (hex: number, ...places: PinInput[]) =>
    engine.explainHex(
      hexes[hex]!,
      "p90",
      "morning",
      kingsCross,
      null,
      undefined,
      "walk",
      30,
      places,
    ).quickTrips!;
  /** List the stop and arrival time of every quick-trip lookup so far. */
  const gatwickCalls = () =>
    query.mock.calls
      .map(([stop, , time]) => [names[stop], time])
      .filter(([name]) => name !== "King's Cross St. Pancras");
  return { trips, query, gatwickCalls };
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
    const { trips, gatwickCalls } = makeWasmEngine({
      ...base,
      Victoria: [20, 60],
      "London Bridge": [17, 10],
      "East Croydon": [90, 70],
    });
    // London Bridge is nearer in both areas, but Victoria's trains take less
    // time, so a small lead is not enough.
    expect(trips(0).gatwickP90Mins).toBe(20 + 51);
    expect(trips(1).gatwickP90Mins).toBe(10 + 55);
    expect(gatwickCalls()).toEqual([
      ["Victoria", NINE_AM - 51],
      ["London Bridge", NINE_AM - 55],
      ["East Croydon", NINE_AM - 27],
    ]);
  });

  it("reuses the result for other areas and for places at Gatwick", () => {
    const { trips, query } = makeWasmEngine({
      ...base,
      Victoria: [20, 60],
      "London Bridge": [30, 10],
    });
    expect(trips(0).gatwickP90Mins).toBe(71);
    const calls = query.mock.calls.length;
    expect(trips(1, northTerminal, gatwickRoad)).toMatchObject({
      gatwickP90Mins: 65,
      places: [
        { ...northTerminal, p90Mins: 65 },
        { ...gatwickRoad, p90Mins: null },
      ],
    });
    expect(query).toHaveBeenCalledTimes(calls);
  });

  it("skips stations that are not loaded", () => {
    const { trips, gatwickCalls } = makeWasmEngine({
      ...base,
      "London Bridge": [30, 10],
    });
    expect(trips(0).gatwickP90Mins).toBe(30 + 55);
    expect(gatwickCalls()).toHaveLength(1);
  });

  it("uses the East Croydon bus stop only until trams are loaded", () => {
    const bus = "East Croydon Rail Station (Bus)";
    const busOnly = makeWasmEngine({ ...base, [bus]: [12, 40] });
    expect(busOnly.trips(0).gatwickP90Mins).toBe(12 + 27);
    const both = makeWasmEngine({
      ...base,
      [bus]: [12, 40],
      "East Croydon": [15, 40],
    });
    expect(both.trips(0).gatwickP90Mins).toBe(15 + 27);
    expect(both.gatwickCalls()).toHaveLength(1);
  });

  it("returns null when no station is loaded or reachable", () => {
    const missing = makeWasmEngine(base);
    expect(missing.trips(0, northTerminal)).toMatchObject({
      gatwickP90Mins: null,
      places: [{ p90Mins: null }],
    });
    const cutOff = makeWasmEngine({ ...base, Victoria: [NO_ROUTE, 60] });
    expect(cutOff.trips(0).gatwickP90Mins).toBeNull();
    expect(cutOff.trips(1).gatwickP90Mins).toBe(60 + 51);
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
    ["victoria", 51],
    ["london_bridge", 55],
    ["east_croydon", 27],
  ])("goes by the nearest direct train from %s", (stationId, allowance) => {
    const { gatwickP90Mins, places } = explain(stationId);
    expect(gatwickP90Mins).toBeGreaterThanOrEqual(allowance);
    expect(gatwickP90Mins).toBeLessThan(allowance + 10);
    expect(places).toEqual([{ ...northTerminal, p90Mins: gatwickP90Mins }]);
  });

  it("keeps the Heathrow time from each of its stations", () => {
    expect(
      ["paddington", "ealing_broadway", "hammersmith"].map(
        (stationId) => explain(stationId).heathrowP90Mins,
      ),
    ).toEqual([24, 20, 35]);
  });
});

describe("Gatwick estimate text", () => {
  const explanation = (
    gatwickP90Mins: number | null,
    others: number | null = 24,
  ): HexExplanation => ({
    h3Index: "89194ad1683ffff",
    bestStationName: "Brixton",
    walkMins: 5,
    scheduledMins: 20,
    p50Mins: 22,
    p90Mins: 26,
    satLateMins: 30,
    medianRentGbp: 0,
    medianPriceKGbp: 0,
    legs: [],
    degradationDriver: "",
    reliabilityNotice: "",
    quickTrips: {
      sohoP90Mins: others,
      heathrowP90Mins: others,
      gatwickP90Mins,
      places:
        others === null
          ? []
          : [
              { ...northTerminal, p90Mins: gatwickP90Mins },
              { ...gatwickRoad, p90Mins: 31 },
            ],
    },
  });

  beforeEach(() => {
    document.body.innerHTML = "";
  });

  function renderCard(value: HexExplanation) {
    const host = document.createElement("div");
    document.body.append(host);
    new HexInspectorCard(host, vi.fn()).render(
      value,
      "p90",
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

  function renderTable(value: HexExplanation) {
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
      activeMode: "p90",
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
      "Soho 24m \u00b7 Heathrow 24m \u00b7 Gatwick est. 74m",
    );
    const info = host.querySelector('[data-section="quick-trips"] .figure-info')!;
    expect(info.getAttribute("aria-description")).toBe(
      `${notes.trips} ${GATWICK_ESTIMATE_NOTE}`,
    );
    expect(GATWICK_ESTIMATE_NOTE).toContain(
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
    expect(value.textContent).toBe("Soho 24m \u00b7 Heathrow 24m");
    const info = host.querySelector('[data-section="quick-trips"] .figure-info')!;
    expect(info.getAttribute("aria-description")).toBe(notes.trips);
  });

  it("labels the estimate in the comparison table", () => {
    const { root, rows } = renderTable(explanation(74));
    expect(rows("quick-trips")).toEqual([
      ["Soho / Heathrow / Gatwick est. (P90)", "24m / 24m / 74m"],
    ]);
    expect(
      root
        .querySelector('[data-metric="quick-trips"] .figure-info')!
        .getAttribute("aria-description"),
    ).toBe(`${notes.trips} ${GATWICK_ESTIMATE_NOTE}`);
    expect(rows("quick-trip-place")).toEqual([
      ["Flight (P90)", "est. 74m"],
      ["Gatwick Road (P90)", "31m"],
    ]);
  });

  it("shows a dash, or the only known time, in the comparison table", () => {
    expect(renderTable(explanation(null)).rows("quick-trips")[0]![1]).toBe(
      "24m / 24m / \u2014",
    );
    expect(renderTable(explanation(74, null)).rows("quick-trips")[0]![1]).toBe(
      "\u2014 / \u2014 / 74m",
    );
    expect(renderTable(explanation(null, null)).rows("quick-trips")).toEqual(
      [],
    );
  });
});
