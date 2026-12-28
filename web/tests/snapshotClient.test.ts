import { latLngToCell } from "h3-js";
import { describe, expect, it } from "vitest";
import {
  LCMD_HEADER_BYTES,
  LCMD_PROFILE_BYTES,
  LCMR_HEADER_BYTES,
  LCMT_HEADER_BYTES,
  LCMW_HEADER_BYTES,
  loadRemoteSnapshots,
  parseDelaysHeader,
  parseH3WalksBinary,
  parseRentsBinary,
  parseTimetableHeader,
} from "../src/worker/snapshotClient";

function writeAscii(bytes: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    bytes[offset + i] = text.charCodeAt(i);
  }
}

function buildRawLcmt(counts: {
  numStops: number;
  numRoutes: number;
  numTrips: number;
  numRouteStops: number;
  numStopTimes: number;
  numTransfers: number;
  numStopRoutes: number;
  version?: number;
  flags?: number;
  extraBytes?: number;
}): ArrayBuffer {
  const buf = new ArrayBuffer(LCMT_HEADER_BYTES + (counts.extraBytes ?? 0));
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  writeAscii(bytes, 0, "LCMT");
  view.setUint16(4, counts.version ?? 1, true);
  view.setUint16(6, counts.flags ?? 0, true);
  view.setUint32(8, counts.numStops, true);
  view.setUint32(12, counts.numRoutes, true);
  view.setUint32(16, counts.numTrips, true);
  view.setUint32(20, counts.numRouteStops, true);
  view.setUint32(24, counts.numStopTimes, true);
  view.setUint32(28, counts.numTransfers, true);
  view.setUint32(32, counts.numStopRoutes, true);
  return buf;
}

function buildRawLcmd(
  numProfiles: number,
  options?: { version?: number; flags?: number; byteLengthOverride?: number },
): ArrayBuffer {
  const byteLength =
    options?.byteLengthOverride ??
    LCMD_HEADER_BYTES + LCMD_PROFILE_BYTES * numProfiles;
  const buf = new ArrayBuffer(byteLength);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  writeAscii(bytes, 0, "LCMD");
  view.setUint16(4, options?.version ?? 1, true);
  view.setUint16(6, options?.flags ?? 0, true);
  view.setUint32(8, numProfiles, true);
  return buf;
}

function buildRawLcmr(params: {
  h3Values: readonly bigint[];
  medianRentGbp: readonly number[];
  medianPriceKGbp: readonly number[];
  version?: number;
  flags?: number;
}): ArrayBuffer {
  const n = params.h3Values.length;
  const buf = new ArrayBuffer(LCMR_HEADER_BYTES + 12 * n);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  writeAscii(bytes, 0, "LCMR");
  view.setUint16(4, params.version ?? 1, true);
  view.setUint16(6, params.flags ?? 0, true);
  view.setUint32(8, n, true);

  for (let i = 0; i < n; i += 1) {
    view.setBigUint64(12 + i * 8, params.h3Values[i]!, true);
  }
  const rentStart = 12 + 8 * n;
  for (let i = 0; i < n; i += 1) {
    view.setUint16(rentStart + i * 2, params.medianRentGbp[i]!, true);
  }
  const priceStart = rentStart + 2 * n;
  for (let i = 0; i < n; i += 1) {
    view.setUint16(priceStart + i * 2, params.medianPriceKGbp[i]!, true);
  }
  return buf;
}

function buildRawLcmw(params: {
  h3Values: readonly bigint[];
  stationEdgeOffsets: readonly number[];
  edgeHexIds: readonly number[];
  edgeWalkMins: readonly number[];
  version?: number;
  flags?: number;
}): ArrayBuffer {
  const numHexes = params.h3Values.length;
  const numStations = params.stationEdgeOffsets.length - 1;
  const numEdges = params.edgeHexIds.length;
  const totalBytes =
    LCMW_HEADER_BYTES + 8 * numHexes + 4 * (numStations + 1) + 3 * numEdges;
  const buf = new ArrayBuffer(totalBytes);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  writeAscii(bytes, 0, "LCMW");
  view.setUint16(4, params.version ?? 1, true);
  view.setUint16(6, params.flags ?? 0, true);
  view.setUint32(8, numHexes, true);
  view.setUint32(12, numStations, true);
  view.setUint32(16, numEdges, true);

  for (let i = 0; i < numHexes; i += 1) {
    view.setBigUint64(20 + i * 8, params.h3Values[i]!, true);
  }
  const offsetsStart = 20 + 8 * numHexes;
  for (let i = 0; i < params.stationEdgeOffsets.length; i += 1) {
    view.setUint32(offsetsStart + i * 4, params.stationEdgeOffsets[i]!, true);
  }
  const edgeHexStart = offsetsStart + 4 * (numStations + 1);
  for (let i = 0; i < numEdges; i += 1) {
    view.setUint16(edgeHexStart + i * 2, params.edgeHexIds[i]!, true);
  }
  const edgeWalkStart = edgeHexStart + 2 * numEdges;
  for (let i = 0; i < numEdges; i += 1) {
    view.setUint8(edgeWalkStart + i, params.edgeWalkMins[i]!);
  }
  return buf;
}

describe("snapshotClient v1 binary parsers", () => {
  const sortedHexes = [
    latLngToCell(51.5308, -0.1238, 9),
    latLngToCell(51.764, -0.2165, 9),
    latLngToCell(51.5035, -0.0195, 9),
  ].sort((a, b) => (BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1));
  const sortedBigInts = sortedHexes.map((hex) => BigInt(`0x${hex}`));

  it("parses valid empty 12-byte LCMR and 24-byte 1-hex LCMR", () => {
    const emptyBuf = buildRawLcmr({
      h3Values: [],
      medianRentGbp: [],
      medianPriceKGbp: [],
    });
    expect(emptyBuf.byteLength).toBe(12);
    const emptyParsed = parseRentsBinary(emptyBuf);
    expect(emptyParsed.header).toEqual({
      magic: "LCMR",
      version: 1,
      flags: 0,
      numHexes: 0,
    });
    expect(emptyParsed.hexH3Indices).toEqual([]);
    expect(Array.from(emptyParsed.medianRentGbp)).toEqual([]);
    expect(Array.from(emptyParsed.medianPriceKGbp)).toEqual([]);

    const oneHexBuf = buildRawLcmr({
      h3Values: [sortedBigInts[0]!],
      medianRentGbp: [2450],
      medianPriceKGbp: [0],
    });
    expect(oneHexBuf.byteLength).toBe(24);
    const oneParsed = parseRentsBinary(oneHexBuf);
    expect(oneParsed.header.numHexes).toBe(1);
    expect(oneParsed.hexH3Indices).toEqual([sortedHexes[0]]);
    expect(Array.from(oneParsed.medianRentGbp)).toEqual([2450]);
    expect(Array.from(oneParsed.medianPriceKGbp)).toEqual([0]);
  });

  it("parses valid empty 24-byte LCMW and multi-station CSR LCMW", () => {
    const emptyWalks = buildRawLcmw({
      h3Values: [],
      stationEdgeOffsets: [0],
      edgeHexIds: [],
      edgeWalkMins: [],
    });
    expect(emptyWalks.byteLength).toBe(24);
    const emptyParsed = parseH3WalksBinary(emptyWalks);
    expect(emptyParsed.header).toEqual({
      magic: "LCMW",
      version: 1,
      flags: 0,
      numHexes: 0,
      numStations: 0,
      numEdges: 0,
    });
    expect(emptyParsed.hexH3Indices).toEqual([]);
    expect(Array.from(emptyParsed.stationEdgeOffsets)).toEqual([0]);

    // 3 hexes, 3 stations (middle station has 0 edges), 4 total edges.
    const multiWalks = buildRawLcmw({
      h3Values: sortedBigInts,
      stationEdgeOffsets: [0, 2, 2, 4],
      edgeHexIds: [0, 1, 1, 2],
      edgeWalkMins: [0, 6, 12, 20],
    });
    expect(multiWalks.byteLength).toBe(20 + 8 * 3 + 4 * 4 + 3 * 4);
    const parsed = parseH3WalksBinary(multiWalks);
    expect(parsed.header).toEqual({
      magic: "LCMW",
      version: 1,
      flags: 0,
      numHexes: 3,
      numStations: 3,
      numEdges: 4,
    });
    expect(parsed.hexH3Indices).toEqual(sortedHexes);
    expect(Array.from(parsed.stationEdgeOffsets)).toEqual([0, 2, 2, 4]);
    expect(Array.from(parsed.edgeHexIds)).toEqual([0, 1, 1, 2]);
    expect(Array.from(parsed.edgeWalkMins)).toEqual([0, 6, 12, 20]);
  });

  it("parses 36-byte LCMT headers and 12-byte + 20*N LCMD files", () => {
    const lcmt = buildRawLcmt({
      numStops: 420,
      numRoutes: 85,
      numTrips: 9100,
      numRouteStops: 1600,
      numStopTimes: 145000,
      numTransfers: 1200,
      numStopRoutes: 1400,
      extraBytes: 64,
    });
    expect(parseTimetableHeader(lcmt)).toEqual({
      magic: "LCMT",
      version: 1,
      flags: 0,
      numStops: 420,
      numRoutes: 85,
      numTrips: 9100,
      numRouteStops: 1600,
      numStopTimes: 145000,
      numTransfers: 1200,
      numStopRoutes: 1400,
    });

    const lcmdEmpty = buildRawLcmd(0);
    expect(lcmdEmpty.byteLength).toBe(12);
    expect(parseDelaysHeader(lcmdEmpty)).toEqual({
      magic: "LCMD",
      version: 1,
      flags: 0,
      numProfiles: 0,
    });

    const lcmdThree = buildRawLcmd(3);
    expect(lcmdThree.byteLength).toBe(72);
    expect(parseDelaysHeader(lcmdThree).numProfiles).toBe(3);
  });

  it("rejects corrupt, truncated, trailing-byte, out-of-range, and non-monotonic snapshots", () => {
    // Truncated headers / wrong magic / wrong version / non-zero flags
    expect(() => parseTimetableHeader(new Uint8Array(20))).toThrow(/too short/i);
    expect(() => parseTimetableHeader(buildRawLcmd(2))).toThrow(/mismatch/i);
    expect(() =>
      parseTimetableHeader(
        buildRawLcmt({
          numStops: 1,
          numRoutes: 1,
          numTrips: 1,
          numRouteStops: 1,
          numStopTimes: 1,
          numTransfers: 0,
          numStopRoutes: 1,
          version: 2,
        }),
      ),
    ).toThrow(/version/i);
    expect(() =>
      parseDelaysHeader(buildRawLcmd(0, { flags: 1 })),
    ).toThrow(/flags/i);

    // Exact byte length enforcement on LCMD, LCMR, LCMW
    expect(() =>
      parseDelaysHeader(buildRawLcmd(2, { byteLengthOverride: 12 + 20 })),
    ).toThrow(/byte length/i);
    expect(() =>
      parseDelaysHeader(buildRawLcmd(1, { byteLengthOverride: 12 + 21 })),
    ).toThrow(/byte length/i);

    const validRent = new Uint8Array(
      buildRawLcmr({
        h3Values: [sortedBigInts[0]!],
        medianRentGbp: [2000],
        medianPriceKGbp: [500],
      }),
    );
    expect(() => parseRentsBinary(validRent.subarray(0, 23))).toThrow(
      /byte length/i,
    );
    const rentWithExtra = new Uint8Array(25);
    rentWithExtra.set(validRent);
    expect(() => parseRentsBinary(rentWithExtra)).toThrow(/byte length/i);

    // Non-ascending / duplicate hex_h3_indices in LCMR and LCMW
    expect(() =>
      parseRentsBinary(
        buildRawLcmr({
          h3Values: [sortedBigInts[1]!, sortedBigInts[0]!],
          medianRentGbp: [2000, 1800],
          medianPriceKGbp: [500, 450],
        }),
      ),
    ).toThrow(/strictly ascending/i);
    expect(() =>
      parseRentsBinary(
        buildRawLcmr({
          h3Values: [sortedBigInts[0]!, sortedBigInts[0]!],
          medianRentGbp: [2000, 2000],
          medianPriceKGbp: [500, 500],
        }),
      ),
    ).toThrow(/strictly ascending/i);
    expect(() =>
      parseH3WalksBinary(
        buildRawLcmw({
          h3Values: [sortedBigInts[1]!, sortedBigInts[0]!],
          stationEdgeOffsets: [0, 0],
          edgeHexIds: [],
          edgeWalkMins: [],
        }),
      ),
    ).toThrow(/strictly ascending/i);

    // LCMW num_hexes > 65535
    const overHexLimit = new ArrayBuffer(20);
    writeAscii(new Uint8Array(overHexLimit), 0, "LCMW");
    const overView = new DataView(overHexLimit);
    overView.setUint16(4, 1, true);
    overView.setUint16(6, 0, true);
    overView.setUint32(8, 65536, true);
    expect(() => parseH3WalksBinary(overHexLimit)).toThrow(/65535/);

    // LCMW bad CSR offsets: offsets[0] !== 0, non-monotonic, final !== num_edges
    expect(() =>
      parseH3WalksBinary(
        buildRawLcmw({
          h3Values: [sortedBigInts[0]!],
          stationEdgeOffsets: [1, 1],
          edgeHexIds: [0],
          edgeWalkMins: [5],
        }),
      ),
    ).toThrow(/station_edge_offsets\[0\]/);
    expect(() =>
      parseH3WalksBinary(
        buildRawLcmw({
          h3Values: [sortedBigInts[0]!],
          stationEdgeOffsets: [0, 2, 1],
          edgeHexIds: [0],
          edgeWalkMins: [5],
        }),
      ),
    ).toThrow(/monotonically non-decreasing/i);
    expect(() =>
      parseH3WalksBinary(
        buildRawLcmw({
          h3Values: [sortedBigInts[0]!],
          stationEdgeOffsets: [0, 2],
          edgeHexIds: [0],
          edgeWalkMins: [5],
        }),
      ),
    ).toThrow(/must equal num_edges/i);

    // LCMW out-of-range edge_hex_ids and edge_walk_mins > 20
    expect(() =>
      parseH3WalksBinary(
        buildRawLcmw({
          h3Values: [sortedBigInts[0]!],
          stationEdgeOffsets: [0, 1],
          edgeHexIds: [1],
          edgeWalkMins: [5],
        }),
      ),
    ).toThrow(/edge_hex_ids/);
    expect(() =>
      parseH3WalksBinary(
        buildRawLcmw({
          h3Values: [sortedBigInts[0]!],
          stationEdgeOffsets: [0, 1],
          edgeHexIds: [0],
          edgeWalkMins: [21],
        }),
      ),
    ).toThrow(/edge_walk_mins/);
  });

  it("loads and validates all four remote R2 snapshot assets together", async () => {
    const assets: Record<string, ArrayBuffer> = {
      "https://r2.example.test/v1/timetable.bin": buildRawLcmt({
        numStops: 10,
        numRoutes: 4,
        numTrips: 120,
        numRouteStops: 40,
        numStopTimes: 2400,
        numTransfers: 8,
        numStopRoutes: 18,
      }),
      "https://r2.example.test/v1/delays.bin": buildRawLcmd(5),
      "https://r2.example.test/v1/h3_walks.bin": buildRawLcmw({
        h3Values: [sortedBigInts[0]!, sortedBigInts[1]!],
        stationEdgeOffsets: [0, 1, 2],
        edgeHexIds: [0, 1],
        edgeWalkMins: [4, 9],
      }),
      "https://r2.example.test/v1/rents.bin": buildRawLcmr({
        h3Values: [sortedBigInts[0]!, sortedBigInts[1]!],
        medianRentGbp: [1320, 2780],
        medianPriceKGbp: [365, 760],
      }),
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      const data = assets[url];
      if (!data) {
        return new Response(null, { status: 404 });
      }
      return new Response(data.slice(0), { status: 200 });
    };

    const bundle = await loadRemoteSnapshots(
      "https://r2.example.test/v1/",
      mockFetch,
    );

    expect(bundle.timetable.numStops).toBe(10);
    expect(bundle.delays.numProfiles).toBe(5);
    expect(bundle.walks.header.numHexes).toBe(2);
    expect(bundle.walks.header.numStations).toBe(2);
    expect(bundle.walks.header.numEdges).toBe(2);
    expect(Array.from(bundle.walks.edgeWalkMins)).toEqual([4, 9]);
    expect(bundle.rents.header.numHexes).toBe(2);
    expect(Array.from(bundle.rents.medianRentGbp)).toEqual([1320, 2780]);
  });
});
