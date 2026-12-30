import { describe, expect, it } from "vitest";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import {
  EMPTY_TRANSIT_NETWORK,
  TFL_LINE_COLORS,
  extractTransitNetworkFromTimetable,
  resolveTflLineStyle,
  stripPlatformSuffix,
} from "../src/worker/transitNetwork";

interface TestRoute {
  readonly name: string;
  readonly mode: number;
  readonly lineId: number;
  readonly stops: readonly number[];
  readonly trips?: readonly {
    readonly windowMask: number;
    readonly delayProfileId?: number;
    readonly arrivals: readonly number[];
    readonly departures: readonly number[];
  }[];
}

/**
 * Serialize a minimal valid LCMT v1 buffer matching
 * etl/src/commute_etl/timetable.py:serialize_timetable.
 */
function buildLcmtV1(
  stopNames: readonly string[],
  routes: readonly TestRoute[],
  transfers: readonly (readonly [number, number, number])[] = [],
): Uint8Array {
  const routesAtStop: number[][] = stopNames.map(() => []);
  routes.forEach((route, routeId) => {
    for (const stop of new Set(route.stops)) {
      routesAtStop[stop]!.push(routeId);
    }
  });
  const sortedTransfers = [...transfers].sort(
    (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2],
  );
  const edgesFromStop = new Array<number>(stopNames.length).fill(0);
  for (const [from] of sortedTransfers) {
    edgesFromStop[from] = (edgesFromStop[from] ?? 0) + 1;
  }

  const trips = routes.flatMap((route) => route.trips ?? []);
  const routeStops = routes.flatMap((route) => [...route.stops]);
  const arrivals = trips.flatMap((trip) => [...trip.arrivals]);
  const departures = trips.flatMap((trip) => [...trip.departures]);
  const stopRoutes = routesAtStop.flat();

  const encoder = new TextEncoder();
  const stopNameChunks = stopNames.map((name) => encoder.encode(name));
  const routeNameChunks = routes.map((route) => encoder.encode(route.name));

  const offsets = (lengths: readonly number[]): number[] => {
    const out = [0];
    let acc = 0;
    for (const len of lengths) {
      acc += len;
      out.push(acc);
    }
    return out;
  };

  const stopRouteOffsets = offsets(routesAtStop.map((r) => r.length));
  const routeStopOffsets = offsets(routes.map((r) => r.stops.length));
  const routeTripOffsets = offsets(routes.map((r) => (r.trips ?? []).length));
  const tripStopTimeOffsets = offsets(trips.map((t) => t.arrivals.length));
  const transferOffsets = offsets(edgesFromStop);
  const stopNameOffsets = offsets(stopNameChunks.map((c) => c.length));
  const routeNameOffsets = offsets(routeNameChunks.map((c) => c.length));

  const stopNameBytesLen = stopNameOffsets.at(-1)!;
  const routeNameBytesLen = routeNameOffsets.at(-1)!;

  const totalBytes =
    36 +
    4 * stopRouteOffsets.length +
    2 * stopRoutes.length +
    4 * routeStopOffsets.length +
    4 * routeTripOffsets.length +
    routes.length +
    2 * routes.length +
    2 * routeStops.length +
    4 * tripStopTimeOffsets.length +
    trips.length +
    2 * trips.length +
    2 * arrivals.length +
    2 * departures.length +
    4 * transferOffsets.length +
    2 * sortedTransfers.length +
    sortedTransfers.length +
    4 * stopNameOffsets.length +
    stopNameBytesLen +
    4 * routeNameOffsets.length +
    routeNameBytesLen;

  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  // Header (36 bytes)
  bytes.set([76, 67, 77, 84], 0); // "LCMT"
  view.setUint16(4, 1, true);
  view.setUint16(6, 0, true);
  view.setUint32(8, stopNames.length, true);
  view.setUint32(12, routes.length, true);
  view.setUint32(16, trips.length, true);
  view.setUint32(20, routeStops.length, true);
  view.setUint32(24, arrivals.length, true);
  view.setUint32(28, sortedTransfers.length, true);
  view.setUint32(32, stopRoutes.length, true);

  let offset = 36;
  const writeU32s = (values: readonly number[]) => {
    for (const v of values) {
      view.setUint32(offset, v, true);
      offset += 4;
    }
  };
  const writeU16s = (values: readonly number[]) => {
    for (const v of values) {
      view.setUint16(offset, v, true);
      offset += 2;
    }
  };
  const writeU8s = (values: readonly number[]) => {
    for (const v of values) {
      bytes[offset] = v;
      offset += 1;
    }
  };
  const writeChunks = (chunks: readonly Uint8Array[]) => {
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
  };

  writeU32s(stopRouteOffsets);
  writeU16s(stopRoutes);
  writeU32s(routeStopOffsets);
  writeU32s(routeTripOffsets);
  writeU8s(routes.map((r) => r.mode));
  writeU16s(routes.map((r) => r.lineId));
  writeU16s(routeStops);
  writeU32s(tripStopTimeOffsets);
  writeU8s(trips.map((t) => t.windowMask));
  writeU16s(trips.map((t) => t.delayProfileId ?? 0xffff));
  writeU16s(arrivals);
  writeU16s(departures);
  writeU32s(transferOffsets);
  writeU16s(sortedTransfers.map((t) => t[1]));
  writeU8s(sortedTransfers.map((t) => t[2]));
  writeU32s(stopNameOffsets);
  writeChunks(stopNameChunks);
  writeU32s(routeNameOffsets);
  writeChunks(routeNameChunks);

  expect(offset).toBe(totalBytes);
  return bytes;
}

describe("transitNetwork", () => {
  it("parses LCMT v1 timetable bytes, deduplicates bidirectional segments, maps platform names, and filters out National Rail and Bus", () => {
    const stopNames = [
      // Entrances (0..4)
      "King's Cross St. Pancras",
      "Oxford Circus",
      "Victoria",
      "Bank",
      "Canary Wharf",
      // Platforms (5..12)
      "King's Cross St. Pancras (Victoria)",
      "Oxford Circus (Victoria)",
      "Victoria (Victoria)",
      "Bank (DLR)",
      "Canary Wharf (DLR)",
      "Bank (Elizabeth)",
      "Canary Wharf (Elizabeth)",
      "Bank (Bus)",
    ];

    const coords = new Map<string, readonly [number, number]>([
      ["King's Cross St. Pancras", [-0.1238, 51.5308]],
      ["Oxford Circus", [-0.1415, 51.5152]],
      ["Victoria", [-0.1448, 51.4965]],
      ["Bank", [-0.0886, 51.5133]],
      ["Canary Wharf", [-0.0195, 51.5035]],
      ["Bank (Bus)", [-0.088, 51.513]],
    ]);

    const lcmt = buildLcmtV1(
      stopNames,
      [
        // Southbound Victoria line
        {
          name: "Victoria line to Brixton",
          mode: 0,
          lineId: 0,
          stops: [5, 6, 7],
          trips: [{ windowMask: 1, arrivals: [480, 485, 490], departures: [480, 485, 490] }],
        },
        // Northbound Victoria line (opposite direction -> must deduplicate!)
        {
          name: "Victoria line to Walthamstow Central",
          mode: 0,
          lineId: 0,
          stops: [7, 6, 5],
          trips: [{ windowMask: 1, arrivals: [480, 485, 490], departures: [480, 485, 490] }],
        },
        // DLR
        {
          name: "DLR to Lewisham",
          mode: 3,
          lineId: 1,
          stops: [8, 9],
        },
        // Elizabeth line sharing the same station pair (different line -> NOT deduplicated against DLR)
        {
          name: "Elizabeth line to Abbey Wood",
          mode: 1,
          lineId: 2,
          stops: [10, 11],
        },
        // National Rail (mode 4 -> skipped)
        {
          name: "Great Northern to Hatfield",
          mode: 4,
          lineId: 3,
          stops: [0, 3],
        },
        // Bus (mode 5 -> skipped)
        {
          name: "Bus 25 to Ilford",
          mode: 5,
          lineId: 4,
          stops: [12, 4],
        },
      ],
      [[0, 5, 4]],
    );

    const overlay = extractTransitNetworkFromTimetable(lcmt, coords);

    // 2 unique Victoria segments + 1 DLR segment + 1 Elizabeth segment = 4 segments total.
    expect(overlay.lines.features).toHaveLength(4);
    expect(
      overlay.lines.features.map((f) => ({
        lineName: f.properties.lineName,
        mode: f.properties.mode,
        color: f.properties.color,
      })),
    ).toEqual([
      { lineName: "Victoria", mode: "tube", color: TFL_LINE_COLORS.victoria },
      { lineName: "Victoria", mode: "tube", color: TFL_LINE_COLORS.victoria },
      { lineName: "DLR", mode: "dlr", color: TFL_LINE_COLORS.dlr },
      {
        lineName: "Elizabeth line",
        mode: "elizabeth",
        color: TFL_LINE_COLORS.elizabeth,
      },
    ]);

    // 5 unique stations across Victoria, DLR, and Elizabeth lines (no duplicates, no bus stops).
    expect(overlay.stations.features).toHaveLength(5);
    expect(
      overlay.stations.features.map((s) => s.properties.name).sort(),
    ).toEqual([
      "Bank",
      "Canary Wharf",
      "King's Cross St. Pancras",
      "Oxford Circus",
      "Victoria",
    ]);
  });

  it("maps official TfL hex colours for all Tube, DLR, Elizabeth, and Overground lines", () => {
    const cases: ReadonlyArray<
      readonly [
        string,
        "tube" | "elizabeth" | "overground" | "dlr",
        string,
        string,
      ]
    > = [
      ["Bakerloo line to Waterloo", "tube", "Bakerloo", "#B36305"],
      ["Central line to Epping", "tube", "Central", "#E32017"],
      ["Circle line to Edgware Road", "tube", "Circle", "#FFD300"],
      ["District line to Victoria", "tube", "District", "#00782A"],
      [
        "Hammersmith & City line to Barking",
        "tube",
        "Hammersmith & City",
        "#F3A9BB",
      ],
      ["Jubilee line to Stratford", "tube", "Jubilee", "#A0A5A9"],
      ["Metropolitan line to Aldgate", "tube", "Metropolitan", "#9B0056"],
      ["Northern line to Morden", "tube", "Northern", "#000000"],
      ["Piccadilly line to Heathrow", "tube", "Piccadilly", "#003688"],
      ["Victoria line to Brixton", "tube", "Victoria", "#0098D4"],
      [
        "Waterloo & City line to Bank",
        "tube",
        "Waterloo & City",
        "#95CDBA",
      ],
      ["DLR to Bank", "dlr", "DLR", "#00A4A7"],
      ["Elizabeth line to Shenfield", "elizabeth", "Elizabeth line", "#6950A1"],
      ["Liberty line to Romford", "overground", "Liberty", "#61686B"],
      ["Lioness line to Euston", "overground", "Lioness", "#FAA61A"],
      ["Mildmay line to Richmond", "overground", "Mildmay", "#006FE6"],
      ["Suffragette line to Barking", "overground", "Suffragette", "#18A95D"],
      ["Weaver line to Enfield Town", "overground", "Weaver", "#823A62"],
      ["Windrush line to West Croydon", "overground", "Windrush", "#DC241F"],
      [
        "London Overground to Clapham Junction",
        "overground",
        "London Overground",
        "#EE7C0E",
      ],
    ];

    for (const [rawName, mode, expectedLine, expectedColor] of cases) {
      expect(resolveTflLineStyle(rawName, mode)).toEqual({
        lineName: expectedLine,
        color: expectedColor,
      });
    }
  });

  it("strips platform suffixes while preserving (Bus) qualifiers", () => {
    expect(stripPlatformSuffix("King's Cross St. Pancras (Victoria)")).toBe(
      "King's Cross St. Pancras",
    );
    expect(stripPlatformSuffix("Bank (Northern, Central)")).toBe("Bank");
    expect(stripPlatformSuffix("Bank (Bus)")).toBeNull();
    expect(stripPlatformSuffix("Bank")).toBeNull();
  });

  it("returns an empty overlay gracefully for truncated or malformed buffers", () => {
    const coords = new Map<string, readonly [number, number]>([
      ["Bank", [-0.0886, 51.5133]],
      ["Canary Wharf", [-0.0195, 51.5035]],
    ]);
    const valid = buildLcmtV1(
      ["Bank", "Canary Wharf"],
      [{ name: "DLR to Bank", mode: 3, lineId: 0, stops: [0, 1] }],
    );
    expect(extractTransitNetworkFromTimetable(valid, coords).lines.features).toHaveLength(1);

    // Empty / too-short buffer
    expect(extractTransitNetworkFromTimetable(new Uint8Array(0), coords)).toEqual(
      EMPTY_TRANSIT_NETWORK,
    );
    expect(extractTransitNetworkFromTimetable(new Uint8Array(20), coords)).toEqual(
      EMPTY_TRANSIT_NETWORK,
    );

    // Truncated at every byte boundary below full length
    for (let len = 36; len < valid.byteLength; len += 7) {
      expect(
        extractTransitNetworkFromTimetable(valid.subarray(0, len), coords),
      ).toEqual(EMPTY_TRANSIT_NETWORK);
    }

    // Wrong magic
    const badMagic = valid.slice();
    badMagic[0] = 88; // "X"
    expect(extractTransitNetworkFromTimetable(badMagic, coords)).toEqual(
      EMPTY_TRANSIT_NETWORK,
    );

    // Unsupported version
    const badVersion = valid.slice();
    new DataView(badVersion.buffer).setUint16(4, 2, true);
    expect(extractTransitNetworkFromTimetable(badVersion, coords)).toEqual(
      EMPTY_TRANSIT_NETWORK,
    );

    // Non-zero flags
    const badFlags = valid.slice();
    new DataView(badFlags.buffer).setUint16(6, 1, true);
    expect(extractTransitNetworkFromTimetable(badFlags, coords)).toEqual(
      EMPTY_TRANSIT_NETWORK,
    );

    // Trailing unexpected bytes
    const trailing = new Uint8Array(valid.byteLength + 4);
    trailing.set(valid, 0);
    expect(extractTransitNetworkFromTimetable(trailing, coords)).toEqual(
      EMPTY_TRANSIT_NETWORK,
    );

    // Out-of-bounds stop ID inside route_stops
    const badStop = valid.slice();
    const view = new DataView(badStop.buffer);
    // route_stops sits after: 36 + 4*3 + 2*2 + 4*2 + 4*2 + 1 + 2 = 71 bytes
    view.setUint16(71, 999, true);
    expect(extractTransitNetworkFromTimetable(badStop, coords)).toEqual(
      EMPTY_TRANSIT_NETWORK,
    );
  });

  it("provides a realistic TfL Tube, DLR, Elizabeth, and Overground overlay in LondonDemoEngine", () => {
    const demo = new LondonDemoEngine();
    const overlay = demo.getTransitNetwork();

    expect(overlay.lines.features.length).toBeGreaterThan(40);
    expect(overlay.stations.features.length).toBeGreaterThan(25);

    const lineNames = new Set(
      overlay.lines.features.map((f) => f.properties.lineName),
    );
    expect(lineNames.has("Victoria")).toBe(true);
    expect(lineNames.has("Jubilee")).toBe(true);
    expect(lineNames.has("Northern")).toBe(true);
    expect(lineNames.has("Central")).toBe(true);
    expect(lineNames.has("Elizabeth line")).toBe(true);
    expect(lineNames.has("DLR")).toBe(true);

    // National Rail and Bus lines are excluded from the overlay.
    const modes = new Set(overlay.lines.features.map((f) => f.properties.mode));
    expect([...modes].every((m) => ["tube", "elizabeth", "overground", "dlr"].includes(m))).toBe(true);
  });
});
