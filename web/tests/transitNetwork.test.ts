import { describe, expect, it } from "vitest";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import {
  EMPTY_TRANSIT_NETWORK,
  NATIONAL_RAIL_COLOR,
  TFL_LINE_COLORS,
  buildTransitNetworkOverlay,
  extractTransitNetworkFromTimetable,
  resolveTflLineStyle,
  stripPlatformSuffix,
  type TransitNetworkMode,
  type TransitSegmentInput,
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

function makeTrips(count: number, stopCount: number) {
  return Array.from({ length: count }, (_, idx) => ({
    windowMask: 1,
    arrivals: Array.from({ length: stopCount }, (_, s) => 480 + idx + s * 2),
    departures: Array.from({ length: stopCount }, (_, s) => 480 + idx + s * 2),
  }));
}

describe("transitNetwork", () => {
  it("parses LCMT v1 timetable bytes, deduplicates bidirectional segments, maps platform names, and filters out Bus", () => {
    const stopNames = [
      // Entrances (0..6)
      "King's Cross St. Pancras",
      "Oxford Circus",
      "Victoria",
      "Bank",
      "Canary Wharf",
      "Highbury & Islington",
      "Stratford",
      // Platforms (7..16)
      "King's Cross St. Pancras (Victoria)",
      "Oxford Circus (Victoria)",
      "Victoria (Victoria)",
      "Bank (DLR)",
      "Canary Wharf (DLR)",
      "Bank (Elizabeth)",
      "Canary Wharf (Elizabeth)",
      "Highbury & Islington (Mildmay)",
      "Stratford (Mildmay)",
      "Bank (Bus)",
    ];

    const coords = new Map<string, readonly [number, number]>([
      ["King's Cross St. Pancras", [-0.1238, 51.5308]],
      ["Oxford Circus", [-0.1415, 51.5152]],
      ["Victoria", [-0.1448, 51.4965]],
      ["Bank", [-0.0886, 51.5133]],
      ["Canary Wharf", [-0.0195, 51.5035]],
      ["Highbury & Islington", [-0.1038, 51.5461]],
      ["Stratford", [-0.0042, 51.5416]],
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
          stops: [7, 8, 9],
          trips: [{ windowMask: 1, arrivals: [480, 485, 490], departures: [480, 485, 490] }],
        },
        // Northbound Victoria line (opposite direction -> must deduplicate!)
        {
          name: "Victoria line to Walthamstow Central",
          mode: 0,
          lineId: 0,
          stops: [9, 8, 7],
          trips: [{ windowMask: 1, arrivals: [480, 485, 490], departures: [480, 485, 490] }],
        },
        // DLR
        {
          name: "DLR to Lewisham",
          mode: 3,
          lineId: 1,
          stops: [10, 11],
        },
        // Elizabeth line sharing the same station pair (different line -> NOT deduplicated against DLR)
        {
          name: "Elizabeth line to Abbey Wood",
          mode: 1,
          lineId: 2,
          stops: [12, 13],
        },
        // Overground (mode 2)
        {
          name: "Mildmay line to Stratford",
          mode: 2,
          lineId: 3,
          stops: [14, 15],
        },
        // National Rail (mode 4 -> drawn first, underneath the TfL lines)
        {
          name: "Great Northern to Hatfield",
          mode: 4,
          lineId: 4,
          stops: [0, 3],
        },
        // Bus (mode 5 -> skipped)
        {
          name: "Bus 25 to Ilford",
          mode: 5,
          lineId: 5,
          stops: [16, 4],
        },
      ],
      [[0, 7, 4]],
    );

    const overlay = extractTransitNetworkFromTimetable(lcmt, coords);

    // 1 National Rail + 2 unique Victoria segments + 1 DLR + 1 Elizabeth + 1 Overground = 6 segments total.
    expect(overlay.lines.features).toHaveLength(6);
    expect(
      overlay.lines.features.map((f) => ({
        lineName: f.properties.lineName,
        mode: f.properties.mode,
        color: f.properties.color,
      })),
    ).toEqual([
      {
        lineName: "National Rail",
        mode: "national_rail",
        color: NATIONAL_RAIL_COLOR,
      },
      { lineName: "Victoria", mode: "tube", color: TFL_LINE_COLORS.victoria },
      { lineName: "Victoria", mode: "tube", color: TFL_LINE_COLORS.victoria },
      { lineName: "DLR", mode: "dlr", color: TFL_LINE_COLORS.dlr },
      {
        lineName: "Elizabeth line",
        mode: "elizabeth",
        color: TFL_LINE_COLORS.elizabeth,
      },
      {
        lineName: "Mildmay",
        mode: "overground",
        color: TFL_LINE_COLORS.mildmay,
      },
    ]);

    // 7 unique stations across Victoria, DLR, Elizabeth, and Overground lines (no duplicates, no bus stops).
    expect(overlay.stations.features).toHaveLength(7);
    expect(
      overlay.stations.features.map((s) => s.properties.name).sort(),
    ).toEqual([
      "Bank",
      "Canary Wharf",
      "Highbury & Islington",
      "King's Cross St. Pancras",
      "Oxford Circus",
      "Stratford",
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
    for (let len = 36; len < valid.byteLength; len += 1) {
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

    // Invalid route_trip_offsets (total does not match header.numTrips)
    const badTripTotal = valid.slice();
    // route_trip_offsets sits after: 36 + 4*3 + 2*2 + 4*2 = 60 bytes; index 1 at +4 = 64.
    new DataView(badTripTotal.buffer).setUint32(64, 5, true);
    expect(extractTransitNetworkFromTimetable(badTripTotal, coords)).toEqual(
      EMPTY_TRANSIT_NETWORK,
    );

    // Non-monotonic route_trip_offsets across two routes
    const twoRoutes = buildLcmtV1(
      ["Bank", "Canary Wharf"],
      [
        {
          name: "DLR to Bank",
          mode: 3,
          lineId: 0,
          stops: [0, 1],
          trips: [{ windowMask: 1, arrivals: [480, 485], departures: [480, 485] }],
        },
        {
          name: "DLR to Canary Wharf",
          mode: 3,
          lineId: 0,
          stops: [1, 0],
          trips: [{ windowMask: 1, arrivals: [490, 495], departures: [490, 495] }],
        },
      ],
    );
    expect(extractTransitNetworkFromTimetable(twoRoutes, coords).lines.features).toHaveLength(1);
    const nonMonotonicTripOffsets = twoRoutes.slice();
    // route_trip_offsets sits after: 36 + 4*3 + 2*4 + 4*3 = 68 bytes; [0, 3, 2] is non-monotonic.
    new DataView(nonMonotonicTripOffsets.buffer).setUint32(68 + 4, 3, true);
    expect(
      extractTransitNetworkFromTimetable(nonMonotonicTripOffsets, coords),
    ).toEqual(EMPTY_TRANSIT_NETWORK);
  });

  it("drops rare positioning-trip segments (< 5% on shared pairs, < 1% unshared) and their orphan stations while keeping real branches", () => {
    const stopNames = [
      "Earl's Court",
      "High Street Kensington",
      "Kensington (Olympia) (District)",
      "Aldgate",
      "Barking",
      "Upminster",
      "Hammersmith",
      "Aldgate East",
      "Upminster Depot",
    ];
    const coords = new Map<string, readonly [number, number]>([
      ["Earl's Court", [-0.1933, 51.492]],
      ["High Street Kensington", [-0.1925, 51.5009]],
      ["Kensington (Olympia)", [-0.21, 51.4976]],
      ["Aldgate", [-0.0755, 51.5143]],
      ["Barking", [0.0809, 51.5396]],
      ["Upminster", [0.251, 51.559]],
      ["Hammersmith", [-0.2244, 51.4936]],
      ["Aldgate East", [-0.0726, 51.5154]],
      ["Upminster Depot", [0.26, 51.56]],
    ]);

    const lcmt = buildLcmtV1(stopNames, [
      // Hammersmith & City trunk: 165 trips.
      {
        name: "Hammersmith & City line to Aldgate East",
        mode: 0,
        lineId: 2,
        stops: [6, 7],
        trips: makeTrips(165, 2),
      },
      // H&C on Barking-Upminster: 6 / 165 = 3.64% (< 5% on a pair dominated by District with 150 trips) -> dropped.
      // Listed before District so Upminster would inherit H&C pink if this segment were kept.
      {
        name: "Hammersmith & City line to Upminster",
        mode: 0,
        lineId: 2,
        stops: [4, 5],
        trips: makeTrips(6, 2),
      },
      // H&C unshared 1-trip stray: 1 / 165 = 0.61% (< 1%) -> dropped with its orphan station.
      {
        name: "Hammersmith & City line to Upminster Depot",
        mode: 0,
        lineId: 2,
        stops: [5, 8],
        trips: makeTrips(1, 2),
      },
      // District trunk: 270 eastbound + 269 westbound = 539 trips total.
      {
        name: "District line to High Street Kensington",
        mode: 0,
        lineId: 0,
        stops: [0, 1],
        trips: makeTrips(270, 2),
      },
      {
        name: "District line to Earl's Court",
        mode: 0,
        lineId: 0,
        stops: [1, 0],
        trips: makeTrips(269, 2),
      },
      // District dominant branch on Barking-Upminster: 150 / 539 = 27.8% -> retained.
      {
        name: "District line to Upminster",
        mode: 0,
        lineId: 0,
        stops: [4, 5],
        trips: makeTrips(150, 2),
      },
      // District unshared Olympia branch: 17 / 539 = 3.15% (>= 1%) -> retained.
      {
        name: "District line to Kensington (Olympia)",
        mode: 0,
        lineId: 0,
        stops: [0, 2],
        trips: makeTrips(17, 2),
      },
      // Circle trunk: 173 trips.
      {
        name: "Circle line to Aldgate",
        mode: 0,
        lineId: 1,
        stops: [1, 3],
        trips: makeTrips(173, 2),
      },
      // Circle unshared positioning trip to Barking: 1 / 173 = 0.58% (< 1%) -> dropped.
      {
        name: "Circle line to Barking",
        mode: 0,
        lineId: 1,
        stops: [3, 4],
        trips: makeTrips(1, 2),
      },
    ]);

    const overlay = extractTransitNetworkFromTimetable(lcmt, coords);

    expect(
      overlay.lines.features.map((f) => ({
        lineName: f.properties.lineName,
        coordinates: f.geometry.coordinates,
      })),
    ).toEqual([
      {
        lineName: "Hammersmith & City",
        coordinates: [coords.get("Hammersmith"), coords.get("Aldgate East")],
      },
      {
        lineName: "District",
        coordinates: [
          coords.get("Earl's Court"),
          coords.get("High Street Kensington"),
        ],
      },
      {
        lineName: "District",
        coordinates: [coords.get("Barking"), coords.get("Upminster")],
      },
      {
        lineName: "District",
        coordinates: [
          coords.get("Earl's Court"),
          coords.get("Kensington (Olympia)"),
        ],
      },
      {
        lineName: "Circle",
        coordinates: [
          coords.get("High Street Kensington"),
          coords.get("Aldgate"),
        ],
      },
    ]);

    // Upminster Depot was only reached by a dropped stray trip so it must not appear.
    expect(
      overlay.stations.features.map((s) => s.properties.name).sort(),
    ).toEqual([
      "Aldgate",
      "Aldgate East",
      "Barking",
      "Earl's Court",
      "Hammersmith",
      "High Street Kensington",
      "Kensington (Olympia)",
      "Upminster",
    ]);

    // Barking and Upminster carry District green, not dropped H&C pink.
    const upminsterStation = overlay.stations.features.find(
      (s) => s.properties.name === "Upminster",
    );
    expect(upminsterStation?.properties.color).toBe(TFL_LINE_COLORS.district);
  });

  it("sums trip counts across multiple routes on the same line before applying thresholds", () => {
    const stopNames = [
      "Earl's Court",
      "High Street Kensington",
      "Kensington (Olympia) (District)",
      "Hammersmith",
      "Aldgate East",
      "Barking",
      "Upminster",
    ];
    const coords = new Map<string, readonly [number, number]>([
      ["Earl's Court", [-0.1933, 51.492]],
      ["High Street Kensington", [-0.1925, 51.5009]],
      ["Kensington (Olympia)", [-0.21, 51.4976]],
      ["Hammersmith", [-0.2244, 51.4936]],
      ["Aldgate East", [-0.0726, 51.5154]],
      ["Barking", [0.0809, 51.5396]],
      ["Upminster", [0.251, 51.559]],
    ]);

    const lcmt = buildLcmtV1(stopNames, [
      // District trunk: 400 trips.
      {
        name: "District line to High Street Kensington",
        mode: 0,
        lineId: 0,
        stops: [0, 1],
        trips: makeTrips(400, 2),
      },
      // Unshared District branch split across two directions: 2/400 (0.5%) and 3/400 (0.75%)
      // are each below 1%, but summed 5/400 (1.25%) exceeds 1% -> retained.
      {
        name: "District line to Kensington (Olympia)",
        mode: 0,
        lineId: 0,
        stops: [0, 2],
        trips: makeTrips(2, 2),
      },
      {
        name: "District line to Earl's Court",
        mode: 0,
        lineId: 0,
        stops: [2, 0],
        trips: makeTrips(3, 2),
      },
      // Dominant District service on Barking-Upminster: 150 trips.
      {
        name: "District line to Upminster",
        mode: 0,
        lineId: 0,
        stops: [5, 6],
        trips: makeTrips(150, 2),
      },
      // Hammersmith & City trunk: 165 trips.
      {
        name: "Hammersmith & City line to Aldgate East",
        mode: 0,
        lineId: 1,
        stops: [3, 4],
        trips: makeTrips(165, 2),
      },
      // Shared H&C branch split across two directions: 5/165 (3.03%) each is below 5%,
      // but summed 10/165 (6.06%) exceeds 5% -> retained.
      {
        name: "Hammersmith & City line to Upminster",
        mode: 0,
        lineId: 1,
        stops: [5, 6],
        trips: makeTrips(5, 2),
      },
      {
        name: "Hammersmith & City line to Barking",
        mode: 0,
        lineId: 1,
        stops: [6, 5],
        trips: makeTrips(5, 2),
      },
    ]);

    const overlay = extractTransitNetworkFromTimetable(lcmt, coords);

    expect(
      overlay.lines.features.map((f) => ({
        lineName: f.properties.lineName,
        coordinates: f.geometry.coordinates,
      })),
    ).toEqual([
      {
        lineName: "District",
        coordinates: [
          coords.get("Earl's Court"),
          coords.get("High Street Kensington"),
        ],
      },
      {
        lineName: "District",
        coordinates: [
          coords.get("Earl's Court"),
          coords.get("Kensington (Olympia)"),
        ],
      },
      {
        lineName: "District",
        coordinates: [coords.get("Barking"), coords.get("Upminster")],
      },
      {
        lineName: "Hammersmith & City",
        coordinates: [coords.get("Hammersmith"), coords.get("Aldgate East")],
      },
      {
        lineName: "Hammersmith & City",
        coordinates: [coords.get("Barking"), coords.get("Upminster")],
      },
    ]);
  });

  it("preserves full parenthesised entrance names when no platform suffix matches", () => {
    const stopNames = [
      "Earl's Court",
      "Kensington (Olympia)",
      "Kensington (Olympia) (District)",
    ];
    const coords = new Map<string, readonly [number, number]>([
      ["Earl's Court", [-0.1933, 51.492]],
      ["Kensington (Olympia)", [-0.21, 51.4976]],
    ]);

    const lcmt = buildLcmtV1(stopNames, [
      // Entrance stop with parenthesised name directly in route_stops.
      {
        name: "District line to Kensington (Olympia)",
        mode: 0,
        lineId: 0,
        stops: [0, 1],
      },
      // Opposite direction using the platform-suffixed stop name -> deduplicates onto the same station.
      {
        name: "District line to Earl's Court",
        mode: 0,
        lineId: 0,
        stops: [2, 0],
      },
    ]);

    const overlay = extractTransitNetworkFromTimetable(lcmt, coords);

    expect(overlay.lines.features).toHaveLength(1);
    expect(
      overlay.stations.features.map((s) => s.properties.name).sort(),
    ).toEqual(["Earl's Court", "Kensington (Olympia)"]);
  });

  it("provides a realistic Tube, DLR, Elizabeth, Overground, and National Rail overlay in LondonDemoEngine", () => {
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

    expect(lineNames.has("National Rail")).toBe(true);

    // Bus lines are excluded from the overlay.
    const modes = new Set(overlay.lines.features.map((f) => f.properties.mode));
    expect([...modes].every((m) => ["tube", "elizabeth", "overground", "dlr", "national_rail"].includes(m))).toBe(true);
  });

  it("extracts Tram (mode 6) and River Bus (mode 7) routes with official TfL colours", () => {
    expect(resolveTflLineStyle("TRM to Wimbledon", "tram")).toEqual({
      lineName: "Tram",
      color: "#84B817",
    });
    expect(resolveTflLineStyle("RB1 to Woolwich", "river_bus")).toEqual({
      lineName: "River Bus",
      color: "#00A0E2",
    });

    const stopNames = [
      "Wimbledon Tram",
      "East Croydon",
      "Greenwich Pier",
      "Canary Wharf Pier",
    ];
    const coords = new Map<string, readonly [number, number]>([
      ["Wimbledon Tram", [-0.2064, 51.4214]],
      ["East Croydon", [-0.0926, 51.3755]],
      ["Greenwich Pier", [-0.0101, 51.4839]],
      ["Canary Wharf Pier", [-0.0294, 51.5055]],
    ]);

    const lcmt = buildLcmtV1(stopNames, [
      { name: "Tram to East Croydon", mode: 6, lineId: 0, stops: [0, 1] },
      { name: "RB1 to Canary Wharf", mode: 7, lineId: 1, stops: [2, 3] },
      { name: "RB6 to Canary Wharf", mode: 7, lineId: 2, stops: [2, 3] },
    ]);

    const overlay = extractTransitNetworkFromTimetable(lcmt, coords);
    expect(
      overlay.lines.features.map((f) => ({
        lineName: f.properties.lineName,
        mode: f.properties.mode,
        color: f.properties.color,
      })),
    ).toEqual([
      { lineName: "Tram", mode: "tram", color: TFL_LINE_COLORS.tram },
      {
        lineName: "River Bus",
        mode: "river_bus",
        color: TFL_LINE_COLORS.riverBus,
      },
    ]);
    expect(
      overlay.stations.features.map((s) => s.properties.name).sort(),
    ).toEqual([
      "Canary Wharf Pier",
      "East Croydon",
      "Greenwich Pier",
      "Wimbledon Tram",
    ]);
  });
});

describe("National Rail lines", () => {
  // Lay stations out by kilometres east and north of a point in London.
  const place = (east: number, north: number): readonly [number, number] => [
    -0.1 + east / 69.3,
    51.5 + north / 111.2,
  ];
  const places: Record<string, readonly [number, number]> = {
    Terminus: place(0, 0),
    // Make the stopping route 1.25 times as long, like the longest real one.
    Inner: place(3, 3),
    Middle: place(6, 0),
    Outer: place(10, 0),
    // Make the way round 1.4 times as long, like the Hounslow loop.
    Loop: place(5, 4.9),
    Branch: place(10, 3),
    "Outer Twin": place(10, 0),
  };
  const link = (
    fromName: string,
    toName: string,
    tripCount = 100,
    mode: TransitNetworkMode = "national_rail",
    rawLineName = "Southern to Outer",
  ): TransitSegmentInput => ({
    rawLineName,
    mode,
    fromName,
    toName,
    fromCoords: places[fromName]!,
    toCoords: places[toName]!,
    tripCount,
  });
  const drawn = (segments: readonly TransitSegmentInput[]) => {
    const { lines, stations } = buildTransitNetworkOverlay(segments);
    const nameAt = new Map(
      Object.entries(places)
        .reverse()
        .map(([name, coords]) => [coords.join(), name]),
    );
    return {
      links: lines.features
        .filter((line) => line.properties.mode === "national_rail")
        .map((line) =>
          line.geometry.coordinates
            .map((coords) => nameAt.get(coords.join()))
            .join(" - "),
        ),
      stations: stations.features.map((station) => station.properties.name),
    };
  };

  it("replaces a fast link with the stopping links that follow the same route", () => {
    const stopping = [
      link("Terminus", "Inner"),
      link("Inner", "Middle"),
      link("Outer", "Middle"),
    ];
    const { links } = drawn([
      link("Terminus", "Outer", 300),
      link("Outer", "Terminus", 300, "national_rail", "Thameslink to Inner"),
      ...stopping,
    ]);
    expect(links.sort()).toEqual([
      "Inner - Middle",
      "Outer - Middle",
      "Terminus - Inner",
    ]);
  });

  it("keeps a fast link when only a much longer route joins its ends", () => {
    const { links } = drawn([
      link("Terminus", "Loop"),
      link("Loop", "Outer"),
      link("Terminus", "Outer"),
    ]);
    expect(links).toContain("Terminus - Outer");
    expect(links).toHaveLength(3);
  });

  it("counts Overground and Elizabeth line tracks as the route, but not the Tube", () => {
    const via = (mode: TransitNetworkMode, name: string) =>
      drawn([
        link("Terminus", "Outer"),
        link("Terminus", "Middle", 100, mode, name),
        link("Middle", "Outer", 100, mode, name),
      ]).links;
    expect(via("overground", "Windrush line")).toEqual([]);
    expect(via("elizabeth", "Elizabeth line")).toEqual([]);
    expect(via("tube", "District line")).toEqual(["Terminus - Outer"]);
  });

  it("keeps a link with a single train between busy stations", () => {
    const { links } = drawn([
      link("Terminus", "Middle", 600),
      link("Middle", "Outer", 600),
      link("Outer", "Branch", 4),
      link("Terminus", "Loop", 100),
      link("Middle", "Loop", 1),
    ]);
    expect(links).toContain("Outer - Branch");
    expect(links).toContain("Middle - Loop");
  });

  it("draws one station per place and leaves TfL lines and stations unchanged", () => {
    const tfl = [
      link("Terminus", "Middle", 2, "tube", "District line"),
      link("Middle", "Outer", 100, "tube", "District line"),
    ];
    const before = buildTransitNetworkOverlay(tfl);
    const after = buildTransitNetworkOverlay([
      link("Terminus", "Middle", 900),
      link("Middle", "Outer Twin", 900),
      link("Outer Twin", "Branch", 900),
      ...tfl,
    ]);
    expect(
      after.lines.features.filter((f) => f.properties.mode === "tube"),
    ).toEqual(before.lines.features);
    expect(after.lines.features.at(-1)?.properties.mode).toBe("tube");
    expect(after.stations.features.map((s) => s.properties)).toEqual([
      ...before.stations.features.map((s) => s.properties),
      { name: "Branch", color: NATIONAL_RAIL_COLOR },
    ]);
  });
});
