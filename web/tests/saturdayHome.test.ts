// @vitest-environment jsdom
import { latLngToCell } from "h3-js";
import { describe, expect, it, vi } from "vitest";
import { MAX_RENT_UNCAPPED_GBP } from "../src/map/hexLayer";
import { createComparisonPanel } from "../src/ui/comparison/panel";
import { notes } from "../src/ui/figureInfo";
import { TestCard as HexInspectorCard } from "./areaCard";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import type { RemoteSnapshotBundle } from "../src/worker/snapshotClient";
import {
  DEFAULT_COMMUTE_TIMES,
  RELIABILITY_MODES,
  getOfficeHub,
  hubToPinInput,
  type AccessMode,
  type HexExplanation,
  type LastTrain,
  type ReliabilityMode,
} from "../src/worker/types";
import { WasmEngine } from "../src/worker/wasmEngine";
import { readGoldenTimetable } from "./goldenTimetable";
import { presetTimes } from "./quickTripTimes";

const LABEL = "Home from Soho, Saturday 23:30";
const kingsCross = hubToPinInput(getOfficeHub("kings_cross"));
const NO_ROUTE = 65535;
const SATURDAY = 2;
/** The same window in searches that allow high-speed trains. */
const SATURDAY_HIGH_SPEED = 32;

/** Build a real-data engine that gets home on Saturday only to one area. */
function makeWasmEngine(timetableBytes: Uint8Array) {
  const hexes = [
    latLngToCell(51.4641, -0.1703, 9),
    latLngToCell(51.5035, -0.0195, 9),
  ].sort();
  const query = vi.fn((...args: unknown[]) => {
    const isSaturday = args[3] === SATURDAY || args[3] === SATURDAY_HIGH_SPEED;
    const mins = isSaturday ? [41, NO_ROUTE] : [20, 20];
    return {
      num_hexes: 2,
      scheduled_mins: mins,
      p50_mins: isSaturday ? [NO_ROUTE, NO_ROUTE] : mins,
      p90_mins: isSaturday ? [NO_ROUTE, NO_ROUTE] : mins,
    };
  });
  const router = {
    num_stops: () => 1,
    num_hexes: () => 2,
    stop_name: () => "Tottenham Court Road",
    load_walks: vi.fn(),
    load_cycles: vi.fn(),
    has_cycles: () => false,
    hex_h3_indices_for_access: () =>
      BigUint64Array.from(hexes.map((h3) => BigInt(`0x${h3}`))),
    query_isochrone_with_access: query,
    explain_hex_with_access: vi.fn(),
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
  const homeMins = (hex: number, maxAccessMins = 30) =>
    engine.quickCheckTrips(hexes[hex]!, "walk", maxAccessMins, [])
      .saturdayHomeMins;
  const saturdayCalls = () =>
    query.mock.calls.filter((args) => args[3] === SATURDAY);
  return { homeMins, saturdayCalls, query };
}

describe("trip home from Soho with real data", () => {
  it("leaves Soho at 23:30 on Saturday and skips the simulated delays", async () => {
    const { homeMins, saturdayCalls } = makeWasmEngine(
      await readGoldenTimetable([1, SATURDAY]),
    );
    expect(homeMins(0)).toBe(41);
    // Search homebound from 23:30, with no delay draws and a 30-minute walk.
    expect(saturdayCalls()).toEqual([[0, 1, 1410, 2, 0, 42n, 0, 30]]);
  });

  it("allows high-speed trains if the data has any", async () => {
    const { homeMins, query } = makeWasmEngine(
      await readGoldenTimetable([17, SATURDAY + SATURDAY_HIGH_SPEED]),
    );
    expect(homeMins(0)).toBe(41);
    expect(query.mock.calls.at(-1)).toEqual([0, 1, 1410, 32, 0, 42n, 0, 30]);
  });

  it("says when there is no way home", async () => {
    const { homeMins } = makeWasmEngine(
      await readGoldenTimetable([1, SATURDAY]),
    );
    expect(homeMins(1)).toBeNull();
  });

  it("searches once for every area until the walking limit changes", async () => {
    const { homeMins, saturdayCalls } = makeWasmEngine(
      await readGoldenTimetable([1, SATURDAY]),
    );
    homeMins(0);
    homeMins(1);
    expect(saturdayCalls()).toHaveLength(1);
    homeMins(0, 15);
    expect(saturdayCalls().map((args) => args.at(-1))).toEqual([30, 15]);
  });

  it("gives no time without a Saturday timetable", async () => {
    const { homeMins, saturdayCalls } = makeWasmEngine(
      await readGoldenTimetable(),
    );
    expect(homeMins(0)).toBeUndefined();
    expect(saturdayCalls()).toEqual([]);
  });
});

it("times the trip home in the demo within the walking limit", () => {
  const demo = new LondonDemoEngine();
  const hex = demo.getStationHex("clapham_junction")!;
  const trips = (h3Index: string, maxAccessMins: number) =>
    demo.quickCheckTrips(h3Index, "walk", maxAccessMins, []);
  const home = trips(hex, 30);
  const soho = home.presets[0]!;
  expect(soho.label).toBe("Soho");
  // Late trains run less often, so it is slower than the weekday timetable.
  expect(home.saturdayHomeMins).toBeGreaterThan(soho.times.scheduledMins!);
  const far = demo
    .computeIsochrone({
      requestId: 1,
      mode: "scheduled",
      trip: "morning",
      pinA: kingsCross,
      pinB: null,
      maxCutoffMins: 120,
    })
    .cells.find(({ walkMins }) => walkMins! > 10)!;
  expect(trips(far.h3Index, 30).saturdayHomeMins).toBeGreaterThan(0);
  expect(trips(far.h3Index, 5).saturdayHomeMins).toBeNull();
});

it("drives home in the demo only to save 10 minutes", () => {
  const demo = new LondonDemoEngine();
  const homeBy = (h3Index: string, mode: AccessMode) =>
    demo.quickCheckTrips(h3Index, mode, mode === "drive" ? 20 : 30, [])
      .saturdayHomeMins ?? Infinity;
  const { cells } = demo.computeIsochrone({
    ...{ requestId: 1, mode: "scheduled", trip: "morning", maxCutoffMins: 120 },
    ...{ pinA: kingsCross, pinB: null, accessMode: "walk,drive", maxAccessMins: 30 },
  });
  const savings = cells.flatMap(({ h3Index }) => {
    const walk = homeBy(h3Index, "walk");
    // The rule compares ways to a station, not a walk all the way home.
    if (walk <= 30) return [];
    const drive = homeBy(h3Index, "drive");
    const saved = walk === drive ? 0 : walk - drive;
    expect(homeBy(h3Index, "walk,drive"), h3Index).toBe(saved >= 10 ? drive : walk);
    return saved;
  });
  // Cover drives that are quicker, but not by enough, as well as worthwhile ones.
  expect(savings.some((saved) => saved > 0 && saved < 10)).toBe(true);
  expect(savings.some((saved) => saved >= 10)).toBe(true);
});

describe("trip home from Soho text", () => {
  const explanation = (
    saturdayHomeMins: number | null | undefined,
    presets = presetTimes({ Soho: 24 }),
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
    quickTrips: { presets, saturdayHomeMins },
  });

  function renderCard(
    value: HexExplanation,
    mode: ReliabilityMode = "p90",
    saturday?: LastTrain,
  ) {
    const host = document.createElement("div");
    const card = new HexInspectorCard(host, vi.fn());
    card.render(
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
    if (saturday) card.change({ lastTrain: { saturday } });
    return host.querySelector('[data-section="quick-trips"]');
  }

  function renderRow(
    value: HexExplanation,
    mode: ReliabilityMode = "p90",
    saturday?: LastTrain,
    metric = "saturday-home",
  ) {
    const root = document.createElement("aside");
    createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
      getLastTrain: () => ({ saturday }),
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
    });
    return root.querySelector(`[data-metric="${metric}"]`)!;
  }

  it.each([
    [48, "48m"],
    [null, "No route"],
    [undefined, "No Saturday timetable"],
  ])("shows %s in area details and the comparison, in every view", (mins, text) => {
    for (const mode of RELIABILITY_MODES) {
      const card = renderCard(explanation(mins), mode)!;
      expect(
        card.querySelector(".inspector-quick-trips__saturday")!.textContent,
      ).toBe(LABEL + text);
      const row = renderRow(explanation(mins), mode);
      expect([...row.children].map((cell) => cell.textContent)).toEqual([
        LABEL,
        text,
      ]);
      for (const info of [card, row]) {
        expect(
          info.querySelector(".figure-info")!.getAttribute("aria-description"),
        ).toContain(notes.saturdayHome);
      }
    }
  });

  it.each([
    [{ leaveMins: 1464 }, "Last Saturday train from Soho: leave by about 00:20", "00:20"],
    [
      { leaveMins: 1630, nightGapMins: 17 },
      "Saturday trains from Soho run all night, up to 20 min apart",
      "All night",
    ],
  ])("follows it with the last train %#", (train, line, figure) => {
    const card = renderCard(explanation(48), "p90", train)!;
    const lastRow = card.querySelector(".inspector-quick-trips__saturday + *")!;
    expect(
      lastRow.querySelector(".inspector-quick-trips__last-text")!.textContent,
    ).toBe(line);
    expect(
      lastRow.querySelector(".mv-all-night-pill")?.textContent ?? null,
    ).toBe(figure === "All night" ? "All night" : null);
    const row = renderRow(explanation(48), "p90", train, "last-saturday-train");
    expect([...row.children].map((cell) => cell.textContent)).toEqual([
      "Last Saturday train from Soho",
      figure,
    ]);
    expect(row.previousElementSibling!.getAttribute("data-metric")).toBe("saturday-home");
    for (const info of [card, row]) {
      const note = info.querySelector(".figure-info")!.getAttribute("aria-description");
      expect(note).toContain(notes.lastSaturdayTrain);
    }
    for (const text of [
      "one ordinary Saturday's timetable",
      "without night buses",
      "Engineering work is common at weekends, so check before you travel",
    ]) {
      expect(notes.lastSaturdayTrain).toContain(text);
    }
  });

  it("says nothing about a last train that isn't known", () => {
    const card = renderCard(explanation(48))!;
    expect(card.querySelector(".inspector-quick-trips__last")).toBeNull();
    expect(
      card.querySelector(".figure-info")!.getAttribute("aria-description"),
    ).not.toContain(notes.lastSaturdayTrain);
    expect(
      renderRow(explanation(48), "p90", undefined, "last-saturday-train"),
    ).toBeNull();
  });

  it("waits for the trip home before giving the last train", () => {
    const timing = {
      ...explanation(48),
      quickTrips: undefined,
      quickTripsStatus: "timing" as const,
    };
    const card = renderCard(timing, "p90", { leaveMins: 1464 })!;
    expect(card.querySelector(".inspector-quick-trips__last")).toBeNull();
  });

  it("keeps the section when only the trip home is known", () => {
    const none = presetTimes({});
    expect(
      renderCard(explanation(48, none))!.querySelector(".fold__line")!.textContent,
    ).toBe(`${LABEL} 48m`);
    expect(renderCard(explanation(undefined, none))).toBeNull();
  });
});
