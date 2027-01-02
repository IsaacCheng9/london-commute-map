import { latLngToCell } from "h3-js";
import { describe, expect, it, vi } from "vitest";
import publicHeaders from "../public/_headers?raw";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  CRIME_FLAG_HIGH_FOOTFALL,
  formatSnapshotManifestNotice,
  isValidRes9H3,
  LCMC_BYTES_PER_HEX,
  LCMC_HEADER_BYTES,
  LCMC_VERSION_V1,
  LCMD_HEADER_BYTES,
  LCMD_PROFILE_BYTES,
  LCMN_BYTES_PER_HEX,
  LCMN_HEADER_BYTES,
  LCMN_VERSION_V1,
  LCMN_VERSION_V2,
  LCMN_VERSION_V3,
  LCMN_VERSION_V4,
  LCMN_VERSION_V5,
  LCMN_VERSION_V6,
  LCMN_VERSION_V7,
  LCMN_VERSION_V8,
  LCMR_HEADER_BYTES,
  LCMR_VERSION_V1,
  LCMR_VERSION_V2,
  LCMR_VERSION_V3,
  LCMT_HEADER_BYTES,
  LCMW_HEADER_BYTES,
  NEIGHBOURHOOD_NO_DATA_U16,
  NEIGHBOURHOOD_NO_DATA_U8,
  loadRemoteBusSnapshots,
  loadRemoteDrives,
  loadRemoteSnapshots,
  pinnedBaseUrl,
  parseCrimeBinary,
  parseDelaysHeader,
  parseH3WalksBinary,
  parseNeighbourhoodBinary,
  parseRentsBinary,
  parseSnapshotManifest,
  parseTimetableHeader,
  type SnapshotManifest,
} from "../src/worker/snapshotClient";
import {
  getOfficeHub,
  hubToPinInput,
  type WorkerResponse,
} from "../src/worker/types";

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
  view.setUint16(4, params.version ?? LCMR_VERSION_V1, true);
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

function buildRawLcmrV2(params: {
  h3Values: readonly bigint[];
  medianRentGbp: readonly number[];
  medianRent1BedGbp: readonly number[];
  medianRent2BedGbp: readonly number[];
  medianRent3BedGbp: readonly number[];
  medianPriceKGbp: readonly number[];
  version?: number;
  flags?: number;
}): ArrayBuffer {
  const n = params.h3Values.length;
  const buf = new ArrayBuffer(LCMR_HEADER_BYTES + 18 * n);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  writeAscii(bytes, 0, "LCMR");
  view.setUint16(4, params.version ?? LCMR_VERSION_V2, true);
  view.setUint16(6, params.flags ?? 0, true);
  view.setUint32(8, n, true);

  for (let i = 0; i < n; i += 1) {
    view.setBigUint64(12 + i * 8, params.h3Values[i]!, true);
  }
  const columns = [
    params.medianRentGbp,
    params.medianRent1BedGbp,
    params.medianRent2BedGbp,
    params.medianRent3BedGbp,
    params.medianPriceKGbp,
  ];
  let offset = 12 + 8 * n;
  for (const col of columns) {
    for (let i = 0; i < n; i += 1) {
      view.setUint16(offset + i * 2, col[i]!, true);
    }
    offset += 2 * n;
  }
  return buf;
}

function buildRawLcmrV3(params: {
  h3Values: readonly bigint[];
  medianRentGbp: readonly number[];
  medianRent1BedGbp: readonly number[];
  medianRent2BedGbp: readonly number[];
  medianRent3BedGbp: readonly number[];
  medianPriceKGbp: readonly number[];
  priceSalesCount: readonly number[];
  lastSoldDays: readonly number[];
  version?: number;
  flags?: number;
}): ArrayBuffer {
  const n = params.h3Values.length;
  const buf = new ArrayBuffer(LCMR_HEADER_BYTES + 22 * n);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  writeAscii(bytes, 0, "LCMR");
  view.setUint16(4, params.version ?? LCMR_VERSION_V3, true);
  view.setUint16(6, params.flags ?? 0, true);
  view.setUint32(8, n, true);

  for (let i = 0; i < n; i += 1) {
    view.setBigUint64(12 + i * 8, params.h3Values[i]!, true);
  }
  const columns = [
    params.medianRentGbp,
    params.medianRent1BedGbp,
    params.medianRent2BedGbp,
    params.medianRent3BedGbp,
    params.medianPriceKGbp,
    params.priceSalesCount,
    params.lastSoldDays,
  ];
  let offset = 12 + 8 * n;
  for (const col of columns) {
    for (let i = 0; i < n; i += 1) {
      view.setUint16(offset + i * 2, col[i]!, true);
    }
    offset += 2 * n;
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

function buildRawLcmc(params: {
  h3Values: readonly bigint[];
  residentialRateX10: readonly number[];
  totalRateX10: readonly number[];
  violenceRateX10: readonly number[];
  asbOrderRateX10: readonly number[];
  burglaryRobberyRateX10: readonly number[];
  vehicleRateX10: readonly number[];
  percentileRank: readonly number[];
  hexFlags: readonly number[];
  monthsCovered?: number;
  latestYearMonth?: number;
  version?: number;
  flags?: number;
}): ArrayBuffer {
  const n = params.h3Values.length;
  const buf = new ArrayBuffer(LCMC_HEADER_BYTES + LCMC_BYTES_PER_HEX * n);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  writeAscii(bytes, 0, "LCMC");
  view.setUint16(4, params.version ?? LCMC_VERSION_V1, true);
  view.setUint16(6, params.flags ?? 0, true);
  view.setUint32(8, n, true);
  view.setUint16(12, params.monthsCovered ?? (n > 0 ? 12 : 0), true);
  view.setUint16(
    14,
    params.latestYearMonth ?? (n > 0 ? 2026 * 12 + 9 : 0),
    true,
  );

  for (let i = 0; i < n; i += 1) {
    view.setBigUint64(LCMC_HEADER_BYTES + i * 8, params.h3Values[i]!, true);
  }
  const u16Columns = [
    params.residentialRateX10,
    params.totalRateX10,
    params.violenceRateX10,
    params.asbOrderRateX10,
    params.burglaryRobberyRateX10,
    params.vehicleRateX10,
  ];
  let offset = LCMC_HEADER_BYTES + 8 * n;
  for (const col of u16Columns) {
    for (let i = 0; i < n; i += 1) {
      view.setUint16(offset + i * 2, col[i]!, true);
    }
    offset += 2 * n;
  }
  for (let i = 0; i < n; i += 1) {
    view.setUint8(offset + i, params.percentileRank[i]!);
  }
  offset += n;
  for (let i = 0; i < n; i += 1) {
    view.setUint8(offset + i, params.hexFlags[i]!);
  }
  return buf;
}

function buildRawLcmn(params: {
  h3Values: readonly bigint[];
  boroughNameIdx: readonly number[];
  outcodeIdx: readonly number[];
  councilTaxBandDGbp: readonly number[];
  parkWalkMins: readonly number[];
  supermarketWalkMins: readonly number[];
  gymWalkMins: readonly number[];
  gigabitPct: readonly number[];
  medianDownloadMbps: readonly number[];
  no2Ugm3X10: readonly number[];
  pm25Ugm3X10: readonly number[];
  schoolWalkMins?: readonly number[];
  gpWalkMins?: readonly number[];
  hospitalWalkMins?: readonly number[];
  schoolColumnsV3?: readonly (readonly number[])[];
  columnsV4?: readonly (readonly number[])[];
  convenienceWalkMins?: readonly number[];
  columnsV6?: readonly (readonly number[])[];
  /** Two bytes each, unlike the columns before them. */
  columnsV7?: readonly (readonly number[])[];
  greenSpacePct?: readonly number[];
  stringTable: readonly string[];
  version?: number;
  flags?: number;
  rawStringTableBytes?: Uint8Array;
}): ArrayBuffer {
  const n = params.h3Values.length;
  const version = params.version ?? LCMN_VERSION_V1;
  let strBytes: Uint8Array;
  if (params.rawStringTableBytes) {
    strBytes = params.rawStringTableBytes;
  } else {
    const encoder = new TextEncoder();
    const encoded = params.stringTable.map((s) => encoder.encode(s));
    const totalStrLen =
      2 + encoded.reduce((sum, item) => sum + 1 + item.byteLength, 0);
    strBytes = new Uint8Array(totalStrLen);
    const strView = new DataView(strBytes.buffer);
    strView.setUint16(0, encoded.length, true);
    let pos = 2;
    for (const item of encoded) {
      strBytes[pos] = item.byteLength;
      pos += 1;
      strBytes.set(item, pos);
      pos += item.byteLength;
    }
  }

  const bytesPerHex = LCMN_BYTES_PER_HEX.get(version) ?? 24;
  const totalBytes =
    LCMN_HEADER_BYTES + bytesPerHex * n + strBytes.byteLength;
  const buf = new ArrayBuffer(totalBytes);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  writeAscii(bytes, 0, "LCMN");
  view.setUint16(4, version, true);
  view.setUint16(6, params.flags ?? 0, true);
  view.setUint32(8, n, true);
  view.setUint32(12, strBytes.byteLength, true);

  for (let i = 0; i < n; i += 1) {
    view.setBigUint64(LCMN_HEADER_BYTES + i * 8, params.h3Values[i]!, true);
  }
  let offset = LCMN_HEADER_BYTES + 8 * n;
  for (const col of [
    params.boroughNameIdx,
    params.outcodeIdx,
    params.councilTaxBandDGbp,
  ]) {
    for (let i = 0; i < n; i += 1) {
      view.setUint16(offset + i * 2, col[i]!, true);
    }
    offset += 2 * n;
  }
  for (const col of [
    params.parkWalkMins,
    params.supermarketWalkMins,
    params.gymWalkMins,
    params.gigabitPct,
  ]) {
    for (let i = 0; i < n; i += 1) {
      view.setUint8(offset + i, col[i]!);
    }
    offset += n;
  }
  for (const col of [
    params.medianDownloadMbps,
    params.no2Ugm3X10,
    params.pm25Ugm3X10,
  ]) {
    for (let i = 0; i < n; i += 1) {
      view.setUint16(offset + i * 2, col[i]!, true);
    }
    offset += 2 * n;
  }
  if (version >= LCMN_VERSION_V2 && version <= LCMN_VERSION_V8) {
    for (const col of [
      params.schoolWalkMins ?? new Array(n).fill(NEIGHBOURHOOD_NO_DATA_U8),
      params.gpWalkMins ?? new Array(n).fill(NEIGHBOURHOOD_NO_DATA_U8),
      params.hospitalWalkMins ?? new Array(n).fill(NEIGHBOURHOOD_NO_DATA_U8),
      ...(version >= LCMN_VERSION_V3 ? params.schoolColumnsV3! : []),
      ...(version >= LCMN_VERSION_V4 ? params.columnsV4! : []),
      ...(version >= LCMN_VERSION_V5 ? [params.convenienceWalkMins!] : []),
      ...(version >= LCMN_VERSION_V6 ? params.columnsV6! : []),
    ]) {
      for (let i = 0; i < n; i += 1) {
        view.setUint8(offset + i, col[i]!);
      }
      offset += n;
    }
  }
  if (version >= LCMN_VERSION_V7 && version <= LCMN_VERSION_V8) {
    for (const value of params.columnsV7!.flat()) {
      view.setUint16(offset, value, true);
      offset += 2;
    }
  }
  if (version === LCMN_VERSION_V8) {
    bytes.set(params.greenSpacePct!, offset);
    offset += n;
  }
  bytes.set(strBytes, offset);
  return buf;
}

describe("snapshotClient binary parsers", () => {
  const sortedHexes = [
    latLngToCell(51.5308, -0.1238, 9),
    latLngToCell(51.764, -0.2165, 9),
    latLngToCell(51.5035, -0.0195, 9),
  ].sort((a, b) => (BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1));
  const sortedBigInts = sortedHexes.map((hex) => BigInt(`0x${hex}`));

  it("parses valid empty 12-byte LCMR v1 and 24-byte 1-hex LCMR v1 with zero-filled bedroom arrays", () => {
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
    expect(Array.from(emptyParsed.medianRent1BedGbp)).toEqual([]);
    expect(Array.from(emptyParsed.medianRent2BedGbp)).toEqual([]);
    expect(Array.from(emptyParsed.medianRent3BedGbp)).toEqual([]);
    expect(Array.from(emptyParsed.medianPriceKGbp)).toEqual([]);
    expect(Array.from(emptyParsed.priceSalesCount)).toEqual([]);
    expect(Array.from(emptyParsed.lastSoldDays)).toEqual([]);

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
    expect(Array.from(oneParsed.medianRent1BedGbp)).toEqual([0]);
    expect(Array.from(oneParsed.medianRent2BedGbp)).toEqual([0]);
    expect(Array.from(oneParsed.medianRent3BedGbp)).toEqual([0]);
    expect(Array.from(oneParsed.medianPriceKGbp)).toEqual([0]);
    expect(Array.from(oneParsed.priceSalesCount)).toEqual([0]);
    expect(Array.from(oneParsed.lastSoldDays)).toEqual([0]);
  });

  it("parses valid empty 12-byte and multi-hex LCMR v2 buffers with zero-filled sample arrays", () => {
    const emptyV2 = buildRawLcmrV2({
      h3Values: [],
      medianRentGbp: [],
      medianRent1BedGbp: [],
      medianRent2BedGbp: [],
      medianRent3BedGbp: [],
      medianPriceKGbp: [],
    });
    expect(emptyV2.byteLength).toBe(12);
    const parsedEmpty = parseRentsBinary(emptyV2);
    expect(parsedEmpty.header).toEqual({
      magic: "LCMR",
      version: LCMR_VERSION_V2,
      flags: 0,
      numHexes: 0,
    });
    expect(parsedEmpty.hexH3Indices).toEqual([]);
    expect(Array.from(parsedEmpty.medianRentGbp)).toEqual([]);
    expect(Array.from(parsedEmpty.medianRent1BedGbp)).toEqual([]);
    expect(Array.from(parsedEmpty.medianRent2BedGbp)).toEqual([]);
    expect(Array.from(parsedEmpty.medianRent3BedGbp)).toEqual([]);
    expect(Array.from(parsedEmpty.medianPriceKGbp)).toEqual([]);
    expect(Array.from(parsedEmpty.priceSalesCount)).toEqual([]);
    expect(Array.from(parsedEmpty.lastSoldDays)).toEqual([]);

    const multiV2 = buildRawLcmrV2({
      h3Values: sortedBigInts,
      medianRentGbp: [2100, 1450, 2950],
      medianRent1BedGbp: [1600, 1100, 2200],
      medianRent2BedGbp: [2150, 1500, 3000],
      medianRent3BedGbp: [2850, 0, 3900],
      medianPriceKGbp: [540, 390, 810],
    });
    expect(multiV2.byteLength).toBe(LCMR_HEADER_BYTES + 18 * 3);
    const parsed = parseRentsBinary(multiV2);
    expect(parsed.header).toEqual({
      magic: "LCMR",
      version: LCMR_VERSION_V2,
      flags: 0,
      numHexes: 3,
    });
    expect(parsed.hexH3Indices).toEqual(sortedHexes);
    expect(Array.from(parsed.medianRentGbp)).toEqual([2100, 1450, 2950]);
    expect(Array.from(parsed.medianRent1BedGbp)).toEqual([1600, 1100, 2200]);
    expect(Array.from(parsed.medianRent2BedGbp)).toEqual([2150, 1500, 3000]);
    expect(Array.from(parsed.medianRent3BedGbp)).toEqual([2850, 0, 3900]);
    expect(Array.from(parsed.medianPriceKGbp)).toEqual([540, 390, 810]);
    expect(Array.from(parsed.priceSalesCount)).toEqual([0, 0, 0]);
    expect(Array.from(parsed.lastSoldDays)).toEqual([0, 0, 0]);
  });

  it("parses valid empty 12-byte and multi-hex LCMR v3 buffers", () => {
    const emptyV3 = buildRawLcmrV3({
      h3Values: [],
      medianRentGbp: [],
      medianRent1BedGbp: [],
      medianRent2BedGbp: [],
      medianRent3BedGbp: [],
      medianPriceKGbp: [],
      priceSalesCount: [],
      lastSoldDays: [],
    });
    expect(emptyV3.byteLength).toBe(12);
    const parsedEmpty = parseRentsBinary(emptyV3);
    expect(parsedEmpty.header).toEqual({
      magic: "LCMR",
      version: LCMR_VERSION_V3,
      flags: 0,
      numHexes: 0,
    });
    expect(parsedEmpty.hexH3Indices).toEqual([]);
    expect(Array.from(parsedEmpty.priceSalesCount)).toEqual([]);
    expect(Array.from(parsedEmpty.lastSoldDays)).toEqual([]);

    const multiV3 = buildRawLcmrV3({
      h3Values: sortedBigInts,
      medianRentGbp: [2100, 1450, 2950],
      medianRent1BedGbp: [1600, 1100, 2200],
      medianRent2BedGbp: [2150, 1500, 3000],
      medianRent3BedGbp: [2850, 0, 3900],
      medianPriceKGbp: [540, 0, 810],
      priceSalesCount: [14, 0, 1250],
      lastSoldDays: [20740, 0, 20755],
    });
    expect(multiV3.byteLength).toBe(LCMR_HEADER_BYTES + 22 * 3);
    const parsed = parseRentsBinary(multiV3);
    expect(parsed.header).toEqual({
      magic: "LCMR",
      version: LCMR_VERSION_V3,
      flags: 0,
      numHexes: 3,
    });
    expect(parsed.hexH3Indices).toEqual(sortedHexes);
    expect(Array.from(parsed.medianRentGbp)).toEqual([2100, 1450, 2950]);
    expect(Array.from(parsed.medianRent1BedGbp)).toEqual([1600, 1100, 2200]);
    expect(Array.from(parsed.medianRent2BedGbp)).toEqual([2150, 1500, 3000]);
    expect(Array.from(parsed.medianRent3BedGbp)).toEqual([2850, 0, 3900]);
    expect(Array.from(parsed.medianPriceKGbp)).toEqual([540, 0, 810]);
    expect(Array.from(parsed.priceSalesCount)).toEqual([14, 0, 1250]);
    expect(Array.from(parsed.lastSoldDays)).toEqual([20740, 0, 20755]);
  });

  async function readGoldenFile(filename: string): Promise<Uint8Array> {
    const nodeFsModule = "node:fs";
    const { readFileSync } = (await import(nodeFsModule)) as {
      readFileSync(path: URL): Uint8Array;
    };
    const goldenUrl = new URL(
      `../../engine/router-core/tests/golden/${filename}`,
      import.meta.url,
    );
    const raw = readFileSync(goldenUrl);
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }

  it("decodes the shared Rust/Python LCMR v2 golden file identically", async () => {
    const bytes = await readGoldenFile("rents_v2.bin");

    expect(bytes.byteLength).toBe(LCMR_HEADER_BYTES + 18 * 2);
    const parsed = parseRentsBinary(bytes);
    expect(parsed.header).toEqual({
      magic: "LCMR",
      version: LCMR_VERSION_V2,
      flags: 0,
      numHexes: 2,
    });
    expect(parsed.hexH3Indices).toEqual([
      "89194ad1683ffff",
      "89194ad229bffff",
    ]);
    expect(Array.from(parsed.medianRentGbp)).toEqual([2000, 0]);
    expect(Array.from(parsed.medianRent1BedGbp)).toEqual([1550, 0]);
    expect(Array.from(parsed.medianRent2BedGbp)).toEqual([2100, 0]);
    expect(Array.from(parsed.medianRent3BedGbp)).toEqual([2700, 0]);
    expect(Array.from(parsed.medianPriceKGbp)).toEqual([500, 0]);
  });

  it("decodes the shared Rust/Python LCMW v1 golden file identically", async () => {
    const bytes = await readGoldenFile("walks_v1.bin");

    expect(bytes.byteLength).toBe(LCMW_HEADER_BYTES + 8 * 3 + 4 * 4 + 3 * 3);
    const parsed = parseH3WalksBinary(bytes);
    expect(parsed.header).toEqual({
      magic: "LCMW",
      version: 1,
      flags: 0,
      numHexes: 3,
      numStations: 3,
      numEdges: 3,
    });
    expect(parsed.hexH3Indices).toEqual([
      "89194ad1683ffff",
      "89194ad229bffff",
      "89195da4d8fffff",
    ]);
    expect(Array.from(parsed.stationEdgeOffsets)).toEqual([0, 2, 2, 3]);
    expect(Array.from(parsed.edgeHexIds)).toEqual([0, 2, 1]);
    expect(Array.from(parsed.edgeWalkMins)).toEqual([0, 12, 20]);
  });

  it("decodes the shared Rust/Python LCMD v1 golden file identically", async () => {
    const bytes = await readGoldenFile("delays_v1.bin");

    expect(bytes.byteLength).toBe(LCMD_HEADER_BYTES + LCMD_PROFILE_BYTES * 2);
    expect(parseDelaysHeader(bytes)).toEqual({
      magic: "LCMD",
      version: 1,
      flags: 0,
      numProfiles: 2,
    });
  });

  it("decodes the shared Rust/Python LCMT v1 golden file identically", async () => {
    const bytes = await readGoldenFile("timetable.bin");

    expect(bytes.byteLength).toBe(178);
    expect(parseTimetableHeader(bytes)).toEqual({
      magic: "LCMT",
      version: 1,
      flags: 0,
      numStops: 3,
      numRoutes: 1,
      numTrips: 2,
      numRouteStops: 3,
      numStopTimes: 6,
      numTransfers: 3,
      numStopRoutes: 3,
    });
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
      edgeWalkMins: [0, 6, 12, 30],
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
    expect(Array.from(parsed.edgeWalkMins)).toEqual([0, 6, 12, 30]);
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

    // Unsupported LCMR versions, non-zero flags, and truncated/overlong v2/v3 buffers
    for (const badVersion of [0, 4]) {
      expect(() =>
        parseRentsBinary(
          buildRawLcmrV2({
            h3Values: [sortedBigInts[0]!],
            medianRentGbp: [2000],
            medianRent1BedGbp: [1550],
            medianRent2BedGbp: [2100],
            medianRent3BedGbp: [2700],
            medianPriceKGbp: [500],
            version: badVersion,
          }),
        ),
      ).toThrow(/version/i);
    }
    expect(() =>
      parseRentsBinary(
        buildRawLcmr({
          h3Values: [sortedBigInts[0]!],
          medianRentGbp: [2000],
          medianPriceKGbp: [500],
          flags: 1,
        }),
      ),
    ).toThrow(/flags/i);
    expect(() =>
      parseRentsBinary(
        buildRawLcmrV2({
          h3Values: [sortedBigInts[0]!],
          medianRentGbp: [2000],
          medianRent1BedGbp: [1550],
          medianRent2BedGbp: [2100],
          medianRent3BedGbp: [2700],
          medianPriceKGbp: [500],
          flags: 1,
        }),
      ),
    ).toThrow(/flags/i);
    expect(() =>
      parseRentsBinary(
        buildRawLcmrV3({
          h3Values: [sortedBigInts[0]!],
          medianRentGbp: [2000],
          medianRent1BedGbp: [1550],
          medianRent2BedGbp: [2100],
          medianRent3BedGbp: [2700],
          medianPriceKGbp: [500],
          priceSalesCount: [14],
          lastSoldDays: [20740],
          flags: 1,
        }),
      ),
    ).toThrow(/flags/i);

    const validRentV2 = new Uint8Array(
      buildRawLcmrV2({
        h3Values: [sortedBigInts[0]!],
        medianRentGbp: [2000],
        medianRent1BedGbp: [1550],
        medianRent2BedGbp: [2100],
        medianRent3BedGbp: [2700],
        medianPriceKGbp: [500],
      }),
    );
    expect(validRentV2.byteLength).toBe(30);
    expect(() => parseRentsBinary(validRentV2.subarray(0, 29))).toThrow(
      /byte length/i,
    );
    expect(() => parseRentsBinary(validRentV2.subarray(0, 24))).toThrow(
      /byte length/i,
    );
    const rentV2WithExtra = new Uint8Array(31);
    rentV2WithExtra.set(validRentV2);
    expect(() => parseRentsBinary(rentV2WithExtra)).toThrow(/byte length/i);

    const validRentV3 = new Uint8Array(
      buildRawLcmrV3({
        h3Values: [sortedBigInts[0]!],
        medianRentGbp: [2000],
        medianRent1BedGbp: [1550],
        medianRent2BedGbp: [2100],
        medianRent3BedGbp: [2700],
        medianPriceKGbp: [500],
        priceSalesCount: [14],
        lastSoldDays: [20740],
      }),
    );
    expect(validRentV3.byteLength).toBe(34);
    expect(() => parseRentsBinary(validRentV3.subarray(0, 33))).toThrow(
      /byte length/i,
    );
    expect(() => parseRentsBinary(validRentV3.subarray(0, 30))).toThrow(
      /byte length/i,
    );
    const rentV3WithExtra = new Uint8Array(35);
    rentV3WithExtra.set(validRentV3);
    expect(() => parseRentsBinary(rentV3WithExtra)).toThrow(/byte length/i);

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

    // LCMW out-of-range edge_hex_ids and edge_walk_mins > 45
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
          edgeWalkMins: [46],
        }),
      ),
    ).toThrow(/edge_walk_mins/);
    for (const mins of [30, 45]) {
      expect(
        parseH3WalksBinary(
          buildRawLcmw({
            h3Values: [sortedBigInts[0]!],
            stationEdgeOffsets: [0, 1],
            edgeHexIds: [0],
            edgeWalkMins: [mins],
          }),
        ).edgeWalkMins[0],
      ).toBe(mins);
    }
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
    expect(bundle.manifest).toBeUndefined();
  });

  it("loads and validates remote R2 snapshots when rents.bin is LCMR v2", async () => {
    const assets: Record<string, ArrayBuffer> = {
      "https://r2.example.test/v2/timetable.bin": buildRawLcmt({
        numStops: 10,
        numRoutes: 4,
        numTrips: 120,
        numRouteStops: 40,
        numStopTimes: 2400,
        numTransfers: 8,
        numStopRoutes: 18,
      }),
      "https://r2.example.test/v2/delays.bin": buildRawLcmd(5),
      "https://r2.example.test/v2/h3_walks.bin": buildRawLcmw({
        h3Values: [sortedBigInts[0]!, sortedBigInts[1]!],
        stationEdgeOffsets: [0, 1, 2],
        edgeHexIds: [0, 1],
        edgeWalkMins: [4, 9],
      }),
      "https://r2.example.test/v2/rents.bin": buildRawLcmrV2({
        h3Values: [sortedBigInts[0]!, sortedBigInts[1]!],
        medianRentGbp: [1320, 2780],
        medianRent1BedGbp: [1050, 2100],
        medianRent2BedGbp: [1380, 2850],
        medianRent3BedGbp: [1750, 3600],
        medianPriceKGbp: [365, 760],
      }),
    };

    const mockFetch: typeof fetch = async (input) => {
      const data = assets[String(input)];
      if (!data) {
        return new Response(null, { status: 404 });
      }
      return new Response(data.slice(0), { status: 200 });
    };

    const bundle = await loadRemoteSnapshots(
      "https://r2.example.test/v2",
      mockFetch,
    );

    expect(bundle.rents.header.version).toBe(LCMR_VERSION_V2);
    expect(bundle.rents.header.numHexes).toBe(2);
    expect(Array.from(bundle.rents.medianRentGbp)).toEqual([1320, 2780]);
    expect(Array.from(bundle.rents.medianRent1BedGbp)).toEqual([1050, 2100]);
    expect(Array.from(bundle.rents.medianRent2BedGbp)).toEqual([1380, 2850]);
    expect(Array.from(bundle.rents.medianRent3BedGbp)).toEqual([1750, 3600]);
    expect(Array.from(bundle.rents.medianPriceKGbp)).toEqual([365, 760]);
    expect(Array.from(bundle.rents.priceSalesCount)).toEqual([0, 0]);
    expect(Array.from(bundle.rents.lastSoldDays)).toEqual([0, 0]);
  });

  it("loads and validates remote R2 snapshots when rents.bin is LCMR v3", async () => {
    const assets: Record<string, ArrayBuffer> = {
      "https://r2.example.test/v3/timetable.bin": buildRawLcmt({
        numStops: 10,
        numRoutes: 4,
        numTrips: 120,
        numRouteStops: 40,
        numStopTimes: 2400,
        numTransfers: 8,
        numStopRoutes: 18,
      }),
      "https://r2.example.test/v3/delays.bin": buildRawLcmd(5),
      "https://r2.example.test/v3/h3_walks.bin": buildRawLcmw({
        h3Values: [sortedBigInts[0]!, sortedBigInts[1]!],
        stationEdgeOffsets: [0, 1, 2],
        edgeHexIds: [0, 1],
        edgeWalkMins: [4, 9],
      }),
      "https://r2.example.test/v3/rents.bin": buildRawLcmrV3({
        h3Values: [sortedBigInts[0]!, sortedBigInts[1]!],
        medianRentGbp: [1320, 2780],
        medianRent1BedGbp: [1050, 2100],
        medianRent2BedGbp: [1380, 2850],
        medianRent3BedGbp: [1750, 3600],
        medianPriceKGbp: [365, 760],
        priceSalesCount: [12, 37],
        lastSoldDays: [20740, 20762],
      }),
    };

    const mockFetch: typeof fetch = async (input) => {
      const data = assets[String(input)];
      if (!data) {
        return new Response(null, { status: 404 });
      }
      return new Response(data.slice(0), { status: 200 });
    };

    const bundle = await loadRemoteSnapshots(
      "https://r2.example.test/v3",
      mockFetch,
    );

    expect(bundle.rents.header.version).toBe(LCMR_VERSION_V3);
    expect(bundle.rents.header.numHexes).toBe(2);
    expect(Array.from(bundle.rents.medianPriceKGbp)).toEqual([365, 760]);
    expect(Array.from(bundle.rents.priceSalesCount)).toEqual([12, 37]);
    expect(Array.from(bundle.rents.lastSoldDays)).toEqual([20740, 20762]);
  });
});

describe("snapshotClient manifest parsing and optional loading", () => {
  const sortedHexes = [
    latLngToCell(51.5308, -0.1238, 9),
    latLngToCell(51.5035, -0.0195, 9),
  ].sort((a, b) => (BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1));
  const sortedBigInts = sortedHexes.map((hex) => BigInt(`0x${hex}`));

  const validManifestInput: SnapshotManifest = {
    schemaVersion: 1,
    snapshotId: "2026-12-28-tfl-v1",
    builtAtUtc: "2026-12-28T06:15:00Z",
    modes: ["tube", "dlr"],
    coverageNote: "Tube & DLR timetables",
    stations: 317,
    hexes: 14820,
    delayProfiles: 28,
    sources: {
      timetable: "TfL Unified API",
      rents: "ONS Private Rental Market",
    },
  };

  function makeBinaryAssets(): Record<string, ArrayBuffer> {
    return {
      "https://r2.example.test/v1/timetable.bin": buildRawLcmt({
        numStops: 2,
        numRoutes: 2,
        numTrips: 20,
        numRouteStops: 8,
        numStopTimes: 200,
        numTransfers: 2,
        numStopRoutes: 4,
      }),
      "https://r2.example.test/v1/delays.bin": buildRawLcmd(3),
      "https://r2.example.test/v1/h3_walks.bin": buildRawLcmw({
        h3Values: [sortedBigInts[0]!, sortedBigInts[1]!],
        stationEdgeOffsets: [0, 1, 2],
        edgeHexIds: [0, 1],
        edgeWalkMins: [4, 7],
      }),
      "https://r2.example.test/v1/rents.bin": buildRawLcmr({
        h3Values: [sortedBigInts[0]!, sortedBigInts[1]!],
        medianRentGbp: [1950, 2450],
        medianPriceKGbp: [480, 620],
      }),
    };
  }

  it("parses valid manifests with and without optional sources", () => {
    const withSources = parseSnapshotManifest({
      ...validManifestInput,
      snapshotId: "  2026-12-28-tfl-v1  ",
      modes: [" tube ", "dlr"],
      coverageNote: "  Tube & DLR timetables  ",
      sources: {
        timetable: "  TfL Unified API  ",
      },
    });
    expect(withSources).toEqual({
      ...validManifestInput,
      sources: { timetable: "TfL Unified API" },
    });

    const { sources: _unused, ...withoutSourcesInput } = validManifestInput;
    const withoutSources = parseSnapshotManifest(withoutSourcesInput);
    expect(withoutSources).toEqual(withoutSourcesInput);
    expect(withoutSources.sources).toBeUndefined();
  });

  it("rejects wrong schemaVersion and missing or malformed manifest fields", () => {
    expect(() => parseSnapshotManifest(null)).toThrow(/JSON object/i);
    expect(() => parseSnapshotManifest([])).toThrow(/JSON object/i);
    expect(() => parseSnapshotManifest("manifest")).toThrow(/JSON object/i);

    expect(() =>
      parseSnapshotManifest({ ...validManifestInput, schemaVersion: 2 }),
    ).toThrow(/schemaVersion/i);
    expect(() =>
      parseSnapshotManifest({ ...validManifestInput, schemaVersion: "1" }),
    ).toThrow(/schemaVersion/i);

    expect(() =>
      parseSnapshotManifest({ ...validManifestInput, snapshotId: "   " }),
    ).toThrow(/snapshotId/i);
    expect(() =>
      parseSnapshotManifest({ ...validManifestInput, builtAtUtc: "" }),
    ).toThrow(/builtAtUtc/i);
    expect(() =>
      parseSnapshotManifest({ ...validManifestInput, coverageNote: 123 }),
    ).toThrow(/coverageNote/i);

    expect(() =>
      parseSnapshotManifest({ ...validManifestInput, modes: "tube" }),
    ).toThrow(/modes/i);
    expect(() =>
      parseSnapshotManifest({ ...validManifestInput, modes: ["tube", ""] }),
    ).toThrow(/modes\[1\]/i);

    expect(() =>
      parseSnapshotManifest({ ...validManifestInput, stations: -1 }),
    ).toThrow(/stations/i);
    expect(() =>
      parseSnapshotManifest({ ...validManifestInput, hexes: 12.5 }),
    ).toThrow(/hexes/i);
    expect(() =>
      parseSnapshotManifest({ ...validManifestInput, delayProfiles: "28" }),
    ).toThrow(/delayProfiles/i);

    expect(() =>
      parseSnapshotManifest({ ...validManifestInput, sources: ["tfl"] }),
    ).toThrow(/sources/i);
    expect(() =>
      parseSnapshotManifest({
        ...validManifestInput,
        sources: { timetable: "" },
      }),
    ).toThrow(/sources\.timetable/i);
  });

  it("says only when the data was updated, as a clean UTC date", () => {
    expect(formatSnapshotManifestNotice(validManifestInput)).toBe(
      "Data updated 2026-12-28.",
    );

    expect(
      formatSnapshotManifestNotice({
        ...validManifestInput,
        builtAtUtc: "2026-12-29T00:30:00+02:00",
      }),
    ).toBe(
      "Data updated 2026-12-28.",
    );

    expect(
      formatSnapshotManifestNotice({
        ...validManifestInput,
        builtAtUtc: "Dec 2026",
      }),
    ).toBe(
      "Data updated Dec 2026.",
    );
  });

  it("parses naive ISO timestamps as UTC and collapses newlines in fallback dates", () => {
    const parseSpy = vi.spyOn(Date, "parse");
    try {
      for (const [naiveIso, expectedUtcMs] of [
        ["2026-12-28T00:15:00", Date.UTC(2026, 11, 28, 0, 15, 0)],
        ["2026-12-28T23:45:00", Date.UTC(2026, 11, 28, 23, 45, 0)],
      ] as const) {
        parseSpy.mockClear();
        expect(
          formatSnapshotManifestNotice({
            ...validManifestInput,
            builtAtUtc: naiveIso,
          }),
        ).toBe(
          "Data updated 2026-12-28.",
        );
        expect(parseSpy).toHaveBeenCalledTimes(1);
        expect(parseSpy).toHaveBeenCalledWith(`${naiveIso}Z`);
        expect(parseSpy).toHaveReturnedWith(expectedUtcMs);
      }
    } finally {
      parseSpy.mockRestore();
    }

    expect(
      formatSnapshotManifestNotice({
        ...validManifestInput,
        builtAtUtc: "Dec\n  2026",
      }),
    ).toBe(
      "Data updated Dec 2026.",
    );
  });

  it("attaches parsed manifest when manifest.json returns 200 OK", async () => {
    const assets = makeBinaryAssets();
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://r2.example.test/v1/manifest.json") {
        return new Response(JSON.stringify(validManifestInput), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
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
    expect(bundle.manifest).toEqual(validManifestInput);
  });

  it("ignores station areas that don't match the walks, as during a refresh", async () => {
    const assets = makeBinaryAssets();
    const load = async (stationAreas: string[]) => {
      const { manifest } = await loadRemoteSnapshots(
        "https://r2.example.test/v1",
        async (input) => {
          const url = String(input);
          if (url.endsWith("/manifest.json")) {
            return Response.json({ ...validManifestInput, stationAreas });
          }
          const data = assets[url];
          return new Response(data?.slice(0) ?? null, {
            status: data ? 200 : 404,
          });
        },
      );
      expect(manifest?.snapshotId).toBe(validManifestInput.snapshotId);
      return manifest?.stationAreas;
    };

    expect(await load(sortedHexes)).toEqual(sortedHexes);
    expect(await load(sortedHexes.slice(1))).toBeUndefined();
  });

  it("succeeds without manifest when manifest.json returns 404, malformed JSON, invalid schema, or fetch error", async () => {
    const assets = makeBinaryAssets();
    const manifestResponses: Array<() => Promise<Response>> = [
      async () => new Response(null, { status: 404 }),
      async () => new Response("{not valid json", { status: 200 }),
      async () =>
        new Response(JSON.stringify({ schemaVersion: 99 }), { status: 200 }),
      async () => {
        throw new Error("Transient manifest network error");
      },
    ];

    for (const respondManifest of manifestResponses) {
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url === "https://r2.example.test/v1/manifest.json") {
          return respondManifest();
        }
        const data = assets[url];
        if (!data) {
          return new Response(null, { status: 404 });
        }
        return new Response(data.slice(0), { status: 200 });
      };

      const bundle = await loadRemoteSnapshots(
        "https://r2.example.test/v1",
        mockFetch,
      );
      expect(bundle.timetable.numStops).toBe(2);
      expect(bundle.walks.header.numHexes).toBe(2);
      expect(bundle.manifest).toBeUndefined();
    }
  });

  it("surfaces the manifest notice in routerWorker INIT_READY and keeps fallback when absent", async () => {
    const assets = makeBinaryAssets();
    const baseBundle = await loadRemoteSnapshots(
      "https://r2.example.test/v1",
      async (input) => {
        const data = assets[String(input)];
        return data
          ? new Response(data.slice(0), { status: 200 })
          : new Response(null, { status: 404 });
      },
    );

    const makeBindings = () => ({
      default: vi.fn(async () => undefined),
      WasmRouter: {
        from_snapshots: vi.fn(() => ({
          num_stops: () => 2,
          num_hexes: () => 2,
          stop_name: (id: number) =>
            ["Canary Wharf", "King's Cross St. Pancras"][id],
          load_walks: vi.fn(),
          load_cycles: vi.fn(),
          has_cycles: () => false,
          hex_h3_indices_for_access: vi.fn(() =>
            BigUint64Array.from(
              baseBundle.walks.hexH3Indices.map((h) => BigInt(`0x${h}`)),
            ),
          ),
          query_isochrone_with_access: vi.fn(() => ({
            num_hexes: 2,
            scheduled_mins: [15, 20],
            p50_mins: [18, 23],
            p90_mins: [25, 30],
          })),
          explain_hex_with_access: vi.fn(),
        })),
      },
    });

    const expectedManifestNotice =
      formatSnapshotManifestNotice(validManifestInput);
    const expectedFallbackNotice =
      "Connected to router-wasm (2 H3 hexes, 2 stations, 2 walk edges, 2 rent cells).";
    const isochronePayload = {
      requestId: 10,
      mode: "p50" as const,
      trip: "morning" as const,
      pinA: hubToPinInput(getOfficeHub("canary_wharf")),
      pinB: null,
      maxCutoffMins: 60,
    };

    const withManifestMessages: WorkerResponse[] = [];
    const withManifestHandler = createRouterWorkerHandler({
      postMessage: (msg) => withManifestMessages.push(msg),
      loadSnapshots: async () => ({
        ...baseBundle,
        manifest: validManifestInput,
      }),
      importWasm: async () => makeBindings(),
    });
    await withManifestHandler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1" },
    });
    expect(withManifestMessages[0]).toEqual({
      type: "INIT_READY",
      requestId: 1,
      engineSource: "wasm",
      hasCycles: false,
      hasDrives: false,
      hasBuses: false,
      hasCrime: false,
      transitNetwork: {
        lines: { type: "FeatureCollection", features: [] },
        stations: { type: "FeatureCollection", features: [] },
      },
      nearStations: { byStation: expect.any(Map), southBank: new Set() },
      notice: expectedManifestNotice,
    });
    await withManifestHandler({
      type: "COMPUTE_ISOCHRONE",
      payload: isochronePayload,
    });
    expect(withManifestMessages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        requestId: 10,
        snapshotNotice: expectedManifestNotice,
      },
    });

    const withoutManifestMessages: WorkerResponse[] = [];
    const withoutManifestHandler = createRouterWorkerHandler({
      postMessage: (msg) => withoutManifestMessages.push(msg),
      loadSnapshots: async () => baseBundle,
      importWasm: async () => makeBindings(),
    });
    await withoutManifestHandler({
      type: "INIT",
      requestId: 2,
      config: { snapshotBaseUrl: "https://r2.example.test/v1" },
    });
    expect(withoutManifestMessages[0]).toEqual({
      type: "INIT_READY",
      requestId: 2,
      engineSource: "wasm",
      hasCycles: false,
      hasDrives: false,
      hasBuses: false,
      hasCrime: false,
      transitNetwork: {
        lines: { type: "FeatureCollection", features: [] },
        stations: { type: "FeatureCollection", features: [] },
      },
      nearStations: { byStation: expect.any(Map), southBank: new Set() },
      notice: expectedFallbackNotice,
    });
    await withoutManifestHandler({
      type: "COMPUTE_ISOCHRONE",
      payload: isochronePayload,
    });
    expect(withoutManifestMessages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        requestId: 10,
        snapshotNotice: expectedFallbackNotice,
      },
    });
  });

  it("validates optional hasCycles boolean on manifest.json", () => {
    const withCyclesTrue = parseSnapshotManifest({
      ...validManifestInput,
      hasCycles: true,
    });
    expect(withCyclesTrue.hasCycles).toBe(true);

    const withCyclesFalse = parseSnapshotManifest({
      ...validManifestInput,
      hasCycles: false,
    });
    expect(withCyclesFalse.hasCycles).toBe(false);

    const omitted = parseSnapshotManifest(validManifestInput);
    expect(omitted.hasCycles).toBeUndefined();
    expect("hasCycles" in omitted).toBe(false);

    for (const invalid of ["true", 1, null, {}]) {
      expect(() =>
        parseSnapshotManifest({
          ...validManifestInput,
          hasCycles: invalid,
        }),
      ).toThrow(/Invalid snapshot manifest.*"hasCycles"/);
    }
  });

  it("loads h3_cycles.bin when manifest.hasCycles is true and degrades gracefully on failure", async () => {
    const assets = makeBinaryAssets();
    const cycleH3 = latLngToCell(51.5035, -0.0195, 9);
    const cyclesBuf = buildRawLcmw({
      h3Values: [BigInt(`0x${cycleH3}`)],
      stationEdgeOffsets: [0, 1, 1],
      edgeHexIds: [0],
      edgeWalkMins: [6],
    });

    const requestedUrls: string[] = [];
    const mockFetchWithCycles: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "https://r2.example.test/v1/manifest.json") {
        return new Response(
          JSON.stringify({ ...validManifestInput, hasCycles: true }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://r2.example.test/v1/h3_cycles.bin") {
        return new Response(cyclesBuf.slice(0), { status: 200 });
      }
      const data = assets[url];
      return data
        ? new Response(data.slice(0), { status: 200 })
        : new Response(null, { status: 404 });
    };

    const withCycles = await loadRemoteSnapshots(
      "https://r2.example.test/v1/",
      mockFetchWithCycles,
    );
    expect(withCycles.manifest?.hasCycles).toBe(true);
    expect(withCycles.cyclesBytes).toBeInstanceOf(Uint8Array);
    expect(withCycles.cycles).toBeDefined();
    expect(withCycles.cycles!.hexH3Indices).toEqual([cycleH3]);
    expect(Array.from(withCycles.cycles!.edgeWalkMins)).toEqual([6]);
    const parsedCycles = parseH3WalksBinary(withCycles.cyclesBytes!);
    expect(parsedCycles.hexH3Indices).toEqual([cycleH3]);
    expect(Array.from(parsedCycles.edgeWalkMins)).toEqual([6]);
    expect(requestedUrls).toContain("https://r2.example.test/v1/h3_cycles.bin");

    // Do not request h3_cycles.bin when manifest.hasCycles is false.
    const skippedUrls: string[] = [];
    const withoutCycles = await loadRemoteSnapshots(
      "https://r2.example.test/v1",
      async (input) => {
        const url = String(input);
        skippedUrls.push(url);
        if (url === "https://r2.example.test/v1/manifest.json") {
          return new Response(
            JSON.stringify({ ...validManifestInput, hasCycles: false }),
            { status: 200 },
          );
        }
        const data = assets[url];
        return data
          ? new Response(data.slice(0), { status: 200 })
          : new Response(null, { status: 404 });
      },
    );
    expect(withoutCycles.cyclesBytes).toBeUndefined();
    expect(withoutCycles.cycles).toBeUndefined();
    expect(skippedUrls).not.toContain(
      "https://r2.example.test/v1/h3_cycles.bin",
    );

    // Degrade gracefully to walk-only if h3_cycles.bin 404s, throws, or is corrupt.
    const failureModes: Array<() => Promise<Response>> = [
      async () => new Response(null, { status: 404 }),
      async () => {
        throw new Error("Network reset");
      },
      async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
    ];

    for (const respondCycles of failureModes) {
      const degraded = await loadRemoteSnapshots(
        "https://r2.example.test/v1",
        async (input) => {
          const url = String(input);
          if (url === "https://r2.example.test/v1/manifest.json") {
            return new Response(
              JSON.stringify({ ...validManifestInput, hasCycles: true }),
              { status: 200 },
            );
          }
          if (url === "https://r2.example.test/v1/h3_cycles.bin") {
            return respondCycles();
          }
          const data = assets[url];
          return data
            ? new Response(data.slice(0), { status: 200 })
            : new Response(null, { status: 404 });
        },
      );
      expect(degraded.walks.header.numHexes).toBe(2);
      expect(degraded.cyclesBytes).toBeUndefined();
      expect(degraded.cycles).toBeUndefined();
    }
  });

  it("validates optional hasBuses boolean on manifest.json", () => {
    const withBusesTrue = parseSnapshotManifest({
      ...validManifestInput,
      hasBuses: true,
    });
    expect(withBusesTrue.hasBuses).toBe(true);

    const withBusesFalse = parseSnapshotManifest({
      ...validManifestInput,
      hasBuses: false,
    });
    expect(withBusesFalse.hasBuses).toBe(false);

    const omitted = parseSnapshotManifest(validManifestInput);
    expect(omitted.hasBuses).toBeUndefined();
    expect("hasBuses" in omitted).toBe(false);

    for (const invalid of ["true", 1, null, {}]) {
      expect(() =>
        parseSnapshotManifest({
          ...validManifestInput,
          hasBuses: invalid,
        }),
      ).toThrow(/Invalid snapshot manifest.*"hasBuses"/);
    }
  });

  it("loads and validates timetable_buses.bin and h3_walks_buses.bin via loadRemoteBusSnapshots", async () => {
    const h3a = latLngToCell(51.5308, -0.1238, 9);
    const h3b = latLngToCell(51.5462, -0.0755, 9);
    const sortedH3 = [BigInt(`0x${h3a}`), BigInt(`0x${h3b}`)].sort((x, y) =>
      x < y ? -1 : x > y ? 1 : 0,
    );

    const busTimetable = buildRawLcmt({
      numStops: 5,
      numRoutes: 40,
      numTrips: 1200,
      numRouteStops: 600,
      numStopTimes: 24000,
      numTransfers: 90,
      numStopRoutes: 400,
    });
    const busWalks = buildRawLcmw({
      h3Values: sortedH3,
      stationEdgeOffsets: [0, 1, 2, 2],
      edgeHexIds: [0, 1],
      edgeWalkMins: [3, 5],
    });

    const requestedUrls: string[] = [];
    const bundle = await loadRemoteBusSnapshots(
      "https://r2.example.test/v1/",
      async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url === "https://r2.example.test/v1/timetable_buses.bin") {
          return new Response(busTimetable.slice(0), { status: 200 });
        }
        if (url === "https://r2.example.test/v1/h3_walks_buses.bin") {
          return new Response(busWalks.slice(0), { status: 200 });
        }
        return new Response(null, { status: 404 });
      },
    );

    expect(
      requestedUrls.filter((url) => !url.endsWith(".compact.bin")).sort(),
    ).toEqual([
      "https://r2.example.test/v1/h3_walks_buses.bin",
      "https://r2.example.test/v1/timetable_buses.bin",
    ]);
    expect(bundle.timetable.numStops).toBe(5);
    expect(bundle.walks.header.numStations).toBe(3);
    expect(bundle.walks.header.numHexes).toBe(2);
    expect(bundle.timetableBytes.byteLength).toBe(busTimetable.byteLength);
    expect(bundle.walksBytes.byteLength).toBe(busWalks.byteLength);

    // Reject HTTP failure on either bus asset.
    await expect(
      loadRemoteBusSnapshots("https://r2.example.test/v1", async (input) => {
        const url = String(input);
        if (url.endsWith("/timetable_buses.bin")) {
          return new Response(busTimetable.slice(0), { status: 200 });
        }
        return new Response(null, { status: 404 });
      }),
    ).rejects.toThrow(/HTTP 404/);

    // Reject malformed binary header.
    await expect(
      loadRemoteBusSnapshots("https://r2.example.test/v1", async (input) => {
        const url = String(input);
        if (url.endsWith("/timetable_buses.bin")) {
          return new Response(new Uint8Array(40), { status: 200 });
        }
        return new Response(busWalks.slice(0), { status: 200 });
      }),
    ).rejects.toThrow(/magic mismatch/i);

    // Reject station count exceeding timetable stop count.
    const tooFewStops = buildRawLcmt({
      numStops: 2,
      numRoutes: 10,
      numTrips: 100,
      numRouteStops: 50,
      numStopTimes: 1000,
      numTransfers: 10,
      numStopRoutes: 30,
    });
    await expect(
      loadRemoteBusSnapshots("https://r2.example.test/v1", async (input) => {
        const url = String(input);
        if (url.endsWith("/timetable_buses.bin")) {
          return new Response(tooFewStops.slice(0), { status: 200 });
        }
        return new Response(busWalks.slice(0), { status: 200 });
      }),
    ).rejects.toThrow(/station count \(3\) exceeds bus timetable stop count \(2\)/i);
  });

  it("parses valid empty and multi-hex LCMC v1 buffers and rejects corrupt payloads", () => {
    const emptyBuf = buildRawLcmc({
      h3Values: [],
      residentialRateX10: [],
      totalRateX10: [],
      violenceRateX10: [],
      asbOrderRateX10: [],
      burglaryRobberyRateX10: [],
      vehicleRateX10: [],
      percentileRank: [],
      hexFlags: [],
      monthsCovered: 0,
      latestYearMonth: 0,
    });
    expect(emptyBuf.byteLength).toBe(LCMC_HEADER_BYTES);
    const parsedEmpty = parseCrimeBinary(emptyBuf);
    expect(parsedEmpty.header).toEqual({
      magic: "LCMC",
      version: LCMC_VERSION_V1,
      flags: 0,
      numHexes: 0,
      monthsCovered: 0,
      latestYearMonth: 0,
    });
    expect(parsedEmpty.hexH3Indices).toEqual([]);
    expect(Array.from(parsedEmpty.residentialRateX10)).toEqual([]);

    const multiBuf = buildRawLcmc({
      h3Values: sortedBigInts,
      residentialRateX10: [542, 1685],
      totalRateX10: [648, 2520],
      violenceRateX10: [214, 610],
      asbOrderRateX10: [181, 595],
      burglaryRobberyRateX10: [75, 290],
      vehicleRateX10: [72, 190],
      percentileRank: [42, 98],
      hexFlags: [0, CRIME_FLAG_HIGH_FOOTFALL],
      monthsCovered: 12,
      latestYearMonth: 2026 * 12 + 9,
    });
    expect(multiBuf.byteLength).toBe(
      LCMC_HEADER_BYTES + 2 * LCMC_BYTES_PER_HEX,
    );
    const parsed = parseCrimeBinary(multiBuf);
    expect(parsed.header).toEqual({
      magic: "LCMC",
      version: 1,
      flags: 0,
      numHexes: 2,
      monthsCovered: 12,
      latestYearMonth: 24321,
    });
    expect(parsed.hexH3Indices).toEqual(sortedHexes);
    expect(Array.from(parsed.residentialRateX10)).toEqual([542, 1685]);
    expect(Array.from(parsed.totalRateX10)).toEqual([648, 2520]);
    expect(Array.from(parsed.violenceRateX10)).toEqual([214, 610]);
    expect(Array.from(parsed.asbOrderRateX10)).toEqual([181, 595]);
    expect(Array.from(parsed.burglaryRobberyRateX10)).toEqual([75, 290]);
    expect(Array.from(parsed.vehicleRateX10)).toEqual([72, 190]);
    expect(Array.from(parsed.percentileRank)).toEqual([42, 98]);
    expect(Array.from(parsed.hexFlags)).toEqual([0, CRIME_FLAG_HIGH_FOOTFALL]);

    // Truncated header, bad magic, bad version, bad flags.
    expect(() => parseCrimeBinary(new Uint8Array(12))).toThrow(/too short/i);
    expect(() => parseCrimeBinary(buildRawLcmd(1))).toThrow(/mismatch/i);
    expect(() =>
      parseCrimeBinary(
        buildRawLcmc({
          h3Values: [sortedBigInts[0]!],
          residentialRateX10: [500],
          totalRateX10: [600],
          violenceRateX10: [200],
          asbOrderRateX10: [150],
          burglaryRobberyRateX10: [80],
          vehicleRateX10: [70],
          percentileRank: [50],
          hexFlags: [0],
          version: 2,
        }),
      ),
    ).toThrow(/version/i);
    expect(() =>
      parseCrimeBinary(
        buildRawLcmc({
          h3Values: [sortedBigInts[0]!],
          residentialRateX10: [500],
          totalRateX10: [600],
          violenceRateX10: [200],
          asbOrderRateX10: [150],
          burglaryRobberyRateX10: [80],
          vehicleRateX10: [70],
          percentileRank: [50],
          hexFlags: [0],
          flags: 1,
        }),
      ),
    ).toThrow(/flags/i);

    // Exact byte length (truncated and extra trailing bytes).
    const validBytes = new Uint8Array(multiBuf);
    expect(() => parseCrimeBinary(validBytes.subarray(0, validBytes.byteLength - 1))).toThrow(
      /byte length/i,
    );
    const extraBytes = new Uint8Array(validBytes.byteLength + 1);
    extraBytes.set(validBytes);
    expect(() => parseCrimeBinary(extraBytes)).toThrow(/byte length/i);

    // Non-ascending and duplicate H3 indices.
    expect(() =>
      parseCrimeBinary(
        buildRawLcmc({
          h3Values: [sortedBigInts[1]!, sortedBigInts[0]!],
          residentialRateX10: [500, 600],
          totalRateX10: [600, 700],
          violenceRateX10: [200, 220],
          asbOrderRateX10: [150, 180],
          burglaryRobberyRateX10: [80, 100],
          vehicleRateX10: [70, 100],
          percentileRank: [40, 60],
          hexFlags: [0, 0],
        }),
      ),
    ).toThrow(/strictly ascending/i);
    expect(() =>
      parseCrimeBinary(
        buildRawLcmc({
          h3Values: [sortedBigInts[0]!, sortedBigInts[0]!],
          residentialRateX10: [500, 500],
          totalRateX10: [600, 600],
          violenceRateX10: [200, 200],
          asbOrderRateX10: [150, 150],
          burglaryRobberyRateX10: [80, 80],
          vehicleRateX10: [70, 70],
          percentileRank: [40, 40],
          hexFlags: [0, 0],
        }),
      ),
    ).toThrow(/strictly ascending/i);

    // percentileRank > 100.
    expect(() =>
      parseCrimeBinary(
        buildRawLcmc({
          h3Values: [sortedBigInts[0]!],
          residentialRateX10: [500],
          totalRateX10: [600],
          violenceRateX10: [200],
          asbOrderRateX10: [150],
          burglaryRobberyRateX10: [80],
          vehicleRateX10: [70],
          percentileRank: [101],
          hexFlags: [0],
        }),
      ),
    ).toThrow(/percentile_rank/);

    // Unknown hexFlags upper bits.
    expect(() =>
      parseCrimeBinary(
        buildRawLcmc({
          h3Values: [sortedBigInts[0]!],
          residentialRateX10: [500],
          totalRateX10: [600],
          violenceRateX10: [200],
          asbOrderRateX10: [150],
          burglaryRobberyRateX10: [80],
          vehicleRateX10: [70],
          percentileRank: [50],
          hexFlags: [2],
        }),
      ),
    ).toThrow(/hex_flags/);

    // monthsCovered === 0 or latestYearMonth out of [2000*12, 2999*12+11] when numHexes > 0.
    expect(() =>
      parseCrimeBinary(
        buildRawLcmc({
          h3Values: [sortedBigInts[0]!],
          residentialRateX10: [500],
          totalRateX10: [600],
          violenceRateX10: [200],
          asbOrderRateX10: [150],
          burglaryRobberyRateX10: [80],
          vehicleRateX10: [70],
          percentileRank: [50],
          hexFlags: [0],
          monthsCovered: 0,
        }),
      ),
    ).toThrow(/months_covered/);
    for (const badYearMonth of [0, 1, 2000 * 12 - 1, 36000]) {
      expect(() =>
        parseCrimeBinary(
          buildRawLcmc({
            h3Values: [sortedBigInts[0]!],
            residentialRateX10: [500],
            totalRateX10: [600],
            violenceRateX10: [200],
            asbOrderRateX10: [150],
            burglaryRobberyRateX10: [80],
            vehicleRateX10: [70],
            percentileRank: [50],
            hexFlags: [0],
            latestYearMonth: badYearMonth,
          }),
        ),
      ).toThrow(/latest_year_month/);
    }
    for (const badEmptyYearMonth of [1, 36000]) {
      expect(() =>
        parseCrimeBinary(
          buildRawLcmc({
            h3Values: [],
            residentialRateX10: [],
            totalRateX10: [],
            violenceRateX10: [],
            asbOrderRateX10: [],
            burglaryRobberyRateX10: [],
            vehicleRateX10: [],
            percentileRank: [],
            hexFlags: [],
            monthsCovered: 0,
            latestYearMonth: badEmptyYearMonth,
          }),
        ),
      ).toThrow(/latest_year_month/);
    }
    for (const validYearMonth of [2000 * 12, 2999 * 12 + 11]) {
      expect(
        parseCrimeBinary(
          buildRawLcmc({
            h3Values: [sortedBigInts[0]!],
            residentialRateX10: [500],
            totalRateX10: [600],
            violenceRateX10: [200],
            asbOrderRateX10: [150],
            burglaryRobberyRateX10: [80],
            vehicleRateX10: [70],
            percentileRank: [50],
            hexFlags: [0],
            latestYearMonth: validYearMonth,
          }),
        ).header.latestYearMonth,
      ).toBe(validYearMonth);
    }

    // Invalid H3 cell (0n) and non-resolution-9 H3 cell (Res-8).
    const res8BigInt = BigInt(`0x${latLngToCell(51.5308, -0.1238, 8)}`);
    for (const badH3 of [0n, res8BigInt]) {
      expect(() =>
        parseCrimeBinary(
          buildRawLcmc({
            h3Values: [badH3],
            residentialRateX10: [500],
            totalRateX10: [600],
            violenceRateX10: [200],
            asbOrderRateX10: [150],
            burglaryRobberyRateX10: [80],
            vehicleRateX10: [70],
            percentileRank: [50],
            hexFlags: [0],
          }),
        ),
      ).toThrow(/resolution-9/);
    }

    // numHexes > 65535.
    const overHexes = new ArrayBuffer(LCMC_HEADER_BYTES);
    writeAscii(new Uint8Array(overHexes), 0, "LCMC");
    const overView = new DataView(overHexes);
    overView.setUint16(4, 1, true);
    overView.setUint16(6, 0, true);
    overView.setUint32(8, 65536, true);
    overView.setUint16(12, 12, true);
    overView.setUint16(14, 24321, true);
    expect(() => parseCrimeBinary(overHexes)).toThrow(/65535/);
  });

  it("validates optional hasCrime on manifest.json and loads crime.bin gracefully", async () => {
    expect(
      parseSnapshotManifest({ ...validManifestInput, hasCrime: true }).hasCrime,
    ).toBe(true);
    expect(
      parseSnapshotManifest({ ...validManifestInput, hasCrime: false })
        .hasCrime,
    ).toBe(false);
    expect("hasCrime" in parseSnapshotManifest(validManifestInput)).toBe(false);
    for (const invalid of ["true", 1, null, {}]) {
      expect(() =>
        parseSnapshotManifest({ ...validManifestInput, hasCrime: invalid }),
      ).toThrow(/Invalid snapshot manifest.*"hasCrime"/);
    }

    const assets = makeBinaryAssets();
    const crimeBuf = buildRawLcmc({
      h3Values: sortedBigInts,
      residentialRateX10: [542, 1685],
      totalRateX10: [648, 2520],
      violenceRateX10: [214, 610],
      asbOrderRateX10: [181, 595],
      burglaryRobberyRateX10: [75, 290],
      vehicleRateX10: [72, 190],
      percentileRank: [42, 98],
      hexFlags: [0, CRIME_FLAG_HIGH_FOOTFALL],
    });

    const requestedUrls: string[] = [];
    const withCrime = await loadRemoteSnapshots(
      "https://r2.example.test/v1/",
      async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url === "https://r2.example.test/v1/manifest.json") {
          return new Response(
            JSON.stringify({ ...validManifestInput, hasCrime: true }),
            { status: 200 },
          );
        }
        if (url === "https://r2.example.test/v1/crime.bin") {
          return new Response(crimeBuf.slice(0), { status: 200 });
        }
        const data = assets[url];
        return data
          ? new Response(data.slice(0), { status: 200 })
          : new Response(null, { status: 404 });
      },
    );
    expect(requestedUrls).toContain("https://r2.example.test/v1/crime.bin");
    expect("crimeBytes" in withCrime).toBe(false);
    expect(withCrime.crime?.hexH3Indices).toEqual(sortedHexes);
    expect(Array.from(withCrime.crime!.residentialRateX10)).toEqual([
      542, 1685,
    ]);

    // Do not request crime.bin when manifest.hasCrime is false.
    const skippedUrls: string[] = [];
    const withoutCrime = await loadRemoteSnapshots(
      "https://r2.example.test/v1",
      async (input) => {
        const url = String(input);
        skippedUrls.push(url);
        if (url === "https://r2.example.test/v1/manifest.json") {
          return new Response(
            JSON.stringify({ ...validManifestInput, hasCrime: false }),
            { status: 200 },
          );
        }
        const data = assets[url];
        return data
          ? new Response(data.slice(0), { status: 200 })
          : new Response(null, { status: 404 });
      },
    );
    expect(skippedUrls).not.toContain("https://r2.example.test/v1/crime.bin");
    expect(withoutCrime.crime).toBeUndefined();

    // Never fail snapshot load when crime.bin 404s, throws, or is corrupt.
    const failureModes: Array<() => Promise<Response>> = [
      async () => new Response(null, { status: 404 }),
      async () => {
        throw new Error("Network reset");
      },
      async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
    ];
    for (const respondCrime of failureModes) {
      const degraded = await loadRemoteSnapshots(
        "https://r2.example.test/v1",
        async (input) => {
          const url = String(input);
          if (url === "https://r2.example.test/v1/manifest.json") {
            return new Response(
              JSON.stringify({ ...validManifestInput, hasCrime: true }),
              { status: 200 },
            );
          }
          if (url === "https://r2.example.test/v1/crime.bin") {
            return respondCrime();
          }
          const data = assets[url];
          return data
            ? new Response(data.slice(0), { status: 200 })
            : new Response(null, { status: 404 });
        },
      );
      expect(degraded.walks.header.numHexes).toBe(2);
      expect(degraded.crime).toBeUndefined();
    }
  });

  it("gives the first map's files before it asks for the others", async () => {
    const assets = makeBinaryAssets();
    const late = ["h3_cycles.bin", "crime.bin", "neighbourhood.bin"];
    const load = async (stationAreas: string[] | undefined, broken: string) => {
      const asked: string[] = [];
      const bundle = await loadRemoteSnapshots(
        "https://r2.example.test/v1",
        async (input) => {
          const url = String(input);
          const name = url.split("/").pop()!;
          asked.push(name);
          if (name === "manifest.json") {
            return Response.json({
              ...validManifestInput,
              hasCycles: true,
              hasCrime: true,
              hasNeighbourhood: true,
              stationAreas,
            });
          }
          const data = name === broken ? undefined : assets[url];
          return new Response(data?.slice(0) ?? null, {
            status: data ? 200 : 404,
          });
        },
      );
      return { bundle, asked };
    };
    assets["https://r2.example.test/v1/h3_cycles.bin"] =
      assets["https://r2.example.test/v1/h3_walks.bin"]!;

    const { bundle, asked } = await load(sortedHexes, "");
    const files = asked.map((name) => name.replace(".compact", ""));
    const start = files.findIndex((name) => late.includes(name));
    expect(files.slice(0, start)).toContain("h3_walks.bin");
    expect(new Set(files.slice(start))).toEqual(new Set(late));
    expect(bundle.cycles).toBeUndefined();
    const { complete, ...core } = bundle;
    const loaded = await complete!;
    expect(loaded).toMatchObject(core);
    expect(loaded.cycles?.header.numStations).toBe(2);
    expect(loaded.complete).toBeUndefined();

    // A missing file ends the wait like any other.
    const failed = await load(sortedHexes, "h3_cycles.bin");
    expect((await failed.bundle.complete)?.cycles).toBeUndefined();
    // Older data needs cycling times to place its stations.
    const older = await load(undefined, "");
    expect(older.bundle.complete).toBeUndefined();
    expect(older.bundle.cycles).toBeDefined();
  });

  it("gives up on both copies of a stalled cycling file after 30 seconds", async () => {
    vi.useFakeTimers();
    try {
      const assets = makeBinaryAssets();
      const signals: AbortSignal[] = [];
      const bundle = await loadRemoteSnapshots(
        "https://r2.example.test/v1",
        async (input, init) => {
          const url = String(input);
          if (url.includes("h3_cycles")) {
            signals.push(init!.signal!);
            return new Promise<Response>(() => {});
          }
          if (url.endsWith("manifest.json")) {
            return Response.json({
              ...validManifestInput,
              hasCycles: true,
              hasCrime: true,
              stationAreas: sortedHexes,
              compactFiles: { "h3_cycles.bin": { sha256: "", steps: [] } },
            });
          }
          const data = assets[url];
          return new Response(data?.slice(0) ?? null, {
            status: data ? 200 : 404,
          });
        },
      );
      const done = vi.fn();
      void bundle.complete!.then(done);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_010);
      expect(done).toHaveBeenCalledOnce();
      expect(done.mock.calls[0]![0].cycles).toBeUndefined();
      // The stalled compact copy is aborted and the expired deadline skips the fallback fetch.
      expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives crime and neighbourhood figures 30 seconds to arrive", async () => {
    vi.useFakeTimers();
    try {
      const assets = makeBinaryAssets();
      const signals: AbortSignal[] = [];
      const { complete } = await loadRemoteSnapshots(
        "https://r2.example.test/v1",
        async (input, init) => {
          const url = String(input);
          if (/crime|neighbourhood/.test(url)) {
            signals.push(init!.signal!);
            return new Promise<Response>(() => {});
          }
          return url.endsWith("manifest.json")
            ? Response.json({
                ...validManifestInput,
                hasCrime: true,
                hasNeighbourhood: true,
                stationAreas: sortedHexes,
              })
            : new Response(assets[url]!.slice(0));
        },
      );
      const stopped = () => signals.map((signal) => signal.aborted);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(stopped()).toEqual([false, false]);
      await vi.advanceTimersByTimeAsync(1_010);
      expect(stopped()).toEqual([true, true]);
      expect(await complete).not.toHaveProperty("crime");
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts stalled crime.bin fetch and body reads after timeout without blocking loadRemoteSnapshots", async () => {
    const assets = makeBinaryAssets();

    // Case 1: stalled fetch() never resolves on its own.
    let stalledFetchSignal: AbortSignal | undefined;
    const fromStalledFetch = await loadRemoteSnapshots(
      "https://r2.example.test/v1",
      async (input, init) => {
        const url = String(input);
        if (url === "https://r2.example.test/v1/manifest.json") {
          return new Response(
            JSON.stringify({ ...validManifestInput, hasCrime: true }),
            { status: 200 },
          );
        }
        if (url === "https://r2.example.test/v1/crime.bin") {
          stalledFetchSignal = init?.signal ?? undefined;
          return new Promise<Response>(() => {});
        }
        const data = assets[url];
        return data
          ? new Response(data.slice(0), { status: 200 })
          : new Response(null, { status: 404 });
      },
      { optionalCrimeTimeoutMs: 25 },
    );
    expect(fromStalledFetch.walks.header.numHexes).toBe(2);
    expect(fromStalledFetch.crime).toBeUndefined();
    expect(stalledFetchSignal?.aborted).toBe(true);

    // Case 2: 200 OK response arrives immediately, but arrayBuffer() body stalls.
    let stalledBodySignal: AbortSignal | undefined;
    const fromStalledBody = await loadRemoteSnapshots(
      "https://r2.example.test/v1",
      async (input, init) => {
        const url = String(input);
        if (url === "https://r2.example.test/v1/manifest.json") {
          return new Response(
            JSON.stringify({ ...validManifestInput, hasCrime: true }),
            { status: 200 },
          );
        }
        if (url === "https://r2.example.test/v1/crime.bin") {
          stalledBodySignal = init?.signal ?? undefined;
          return new Response(
            new ReadableStream<Uint8Array>({
              start() {
                // Intentionally never enqueue or close to simulate a hung body.
              },
            }),
            { status: 200 },
          );
        }
        const data = assets[url];
        return data
          ? new Response(data.slice(0), { status: 200 })
          : new Response(null, { status: 404 });
      },
      { optionalCrimeTimeoutMs: 25 },
    );
    expect(fromStalledBody.walks.header.numHexes).toBe(2);
    expect(fromStalledBody.crime).toBeUndefined();
    expect(stalledBodySignal?.aborted).toBe(true);
  });

  it("parses valid empty and multi-hex LCMN v1 buffers and rejects corrupt payloads", () => {
    const emptyBuf = buildRawLcmn({
      h3Values: [],
      boroughNameIdx: [],
      outcodeIdx: [],
      councilTaxBandDGbp: [],
      parkWalkMins: [],
      supermarketWalkMins: [],
      gymWalkMins: [],
      gigabitPct: [],
      medianDownloadMbps: [],
      no2Ugm3X10: [],
      pm25Ugm3X10: [],
      stringTable: [""],
    });
    expect(emptyBuf.byteLength).toBe(LCMN_HEADER_BYTES + 3);
    const parsedEmpty = parseNeighbourhoodBinary(emptyBuf);
    expect(parsedEmpty.header).toEqual({
      magic: "LCMN",
      version: LCMN_VERSION_V1,
      flags: 0,
      numHexes: 0,
      stringTableBytes: 3,
    });
    expect(parsedEmpty.hexH3Indices).toEqual([]);
    expect(parsedEmpty.stringTable).toEqual([""]);

    const multiBuf = buildRawLcmn({
      h3Values: sortedBigInts,
      boroughNameIdx: [4, 3],
      outcodeIdx: [2, 1],
      councilTaxBandDGbp: [1015, 0],
      parkWalkMins: [0, NEIGHBOURHOOD_NO_DATA_U8],
      supermarketWalkMins: [2, 5],
      gymWalkMins: [6, NEIGHBOURHOOD_NO_DATA_U8],
      gigabitPct: [92, NEIGHBOURHOOD_NO_DATA_U8],
      medianDownloadMbps: [0, 145],
      no2Ugm3X10: [224, 0],
      pm25Ugm3X10: [98, 106],
      stringTable: ["", "E14", "SW11", "Tower Hamlets", "Wandsworth"],
    });
    const parsed = parseNeighbourhoodBinary(multiBuf);
    expect(parsed.header.magic).toBe("LCMN");
    expect(parsed.header.version).toBe(1);
    expect(parsed.header.flags).toBe(0);
    expect(parsed.header.numHexes).toBe(2);
    expect(parsed.hexH3Indices).toEqual(sortedHexes);
    expect(Array.from(parsed.boroughNameIdx)).toEqual([4, 3]);
    expect(Array.from(parsed.outcodeIdx)).toEqual([2, 1]);
    expect(Array.from(parsed.councilTaxBandDGbp)).toEqual([1015, 0]);
    expect(Array.from(parsed.parkWalkMins)).toEqual([
      0,
      NEIGHBOURHOOD_NO_DATA_U8,
    ]);
    expect(Array.from(parsed.supermarketWalkMins)).toEqual([2, 5]);
    expect(Array.from(parsed.gymWalkMins)).toEqual([
      6,
      NEIGHBOURHOOD_NO_DATA_U8,
    ]);
    expect(Array.from(parsed.gigabitPct)).toEqual([
      92,
      NEIGHBOURHOOD_NO_DATA_U8,
    ]);
    expect(Array.from(parsed.medianDownloadMbps)).toEqual([0, 145]);
    expect(Array.from(parsed.no2Ugm3X10)).toEqual([224, 0]);
    expect(Array.from(parsed.pm25Ugm3X10)).toEqual([98, 106]);
    expect(parsed.schoolWalkMins).toBeUndefined();
    expect(parsed.gpWalkMins).toBeUndefined();
    expect(parsed.hospitalWalkMins).toBeUndefined();
    expect(parsed.stringTable).toEqual([
      "",
      "E14",
      "SW11",
      "Tower Hamlets",
      "Wandsworth",
    ]);

    const oneHexBase = {
      h3Values: [sortedBigInts[0]!],
      boroughNameIdx: [2],
      outcodeIdx: [1],
      councilTaxBandDGbp: [1015],
      parkWalkMins: [4],
      supermarketWalkMins: [2],
      gymWalkMins: [6],
      gigabitPct: [92],
      medianDownloadMbps: [0],
      no2Ugm3X10: [224],
      pm25Ugm3X10: [98],
      stringTable: ["", "SW11", "Wandsworth"],
    };

    // Truncated header, wrong magic, version, flags.
    expect(() => parseNeighbourhoodBinary(new Uint8Array(12))).toThrow(
      /too short/i,
    );
    expect(() => parseNeighbourhoodBinary(buildRawLcmd(1))).toThrow(
      /mismatch/i,
    );
    expect(() =>
      parseNeighbourhoodBinary(buildRawLcmn({ ...oneHexBase, version: 9 })),
    ).toThrow(/version/i);
    expect(() =>
      parseNeighbourhoodBinary(buildRawLcmn({ ...oneHexBase, version: 0 })),
    ).toThrow(/version/i);
    expect(() =>
      parseNeighbourhoodBinary(buildRawLcmn({ ...oneHexBase, flags: 1 })),
    ).toThrow(/flags/i);

    // Truncated and extra trailing bytes.
    const validBytes = new Uint8Array(multiBuf);
    expect(() =>
      parseNeighbourhoodBinary(
        validBytes.subarray(0, validBytes.byteLength - 1),
      ),
    ).toThrow(/byte length/i);
    const extraBytes = new Uint8Array(validBytes.byteLength + 1);
    extraBytes.set(validBytes);
    expect(() => parseNeighbourhoodBinary(extraBytes)).toThrow(/byte length/i);

    // Non-ascending / duplicate H3 and non-Res-9 H3.
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({
          h3Values: [sortedBigInts[1]!, sortedBigInts[0]!],
          boroughNameIdx: [2, 2],
          outcodeIdx: [1, 1],
          councilTaxBandDGbp: [1015, 1015],
          parkWalkMins: [4, 4],
          supermarketWalkMins: [2, 2],
          gymWalkMins: [6, 6],
          gigabitPct: [90, 90],
          medianDownloadMbps: [0, 0],
          no2Ugm3X10: [200, 200],
          pm25Ugm3X10: [90, 90],
          stringTable: ["", "SW11", "Wandsworth"],
        }),
      ),
    ).toThrow(/strictly ascending/i);
    const res8BigInt = BigInt(`0x${latLngToCell(51.5308, -0.1238, 8)}`);
    for (const badH3 of [0n, res8BigInt]) {
      expect(() =>
        parseNeighbourhoodBinary(
          buildRawLcmn({ ...oneHexBase, h3Values: [badH3] }),
        ),
      ).toThrow(/resolution-9/);
    }

    // gigabitPct > 100 and != 255 rejected.
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({ ...oneHexBase, gigabitPct: [101] }),
      ),
    ).toThrow(/gigabit_pct/);

    // Out-of-range boroughNameIdx / outcodeIdx.
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({ ...oneHexBase, boroughNameIdx: [3] }),
      ),
    ).toThrow(/borough_name_idx/);
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({ ...oneHexBase, outcodeIdx: [3] }),
      ),
    ).toThrow(/outcode_idx/);

    // Empty / invalid string table variants.
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({
          ...oneHexBase,
          rawStringTableBytes: new Uint8Array([0, 0]),
        }),
      ),
    ).toThrow(/count must be >= 1/i);
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({
          ...oneHexBase,
          stringTable: ["NonEmpty0", "Wandsworth", "SW11"],
        }),
      ),
    ).toThrow(/string_table\[0\]/i);
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({
          ...oneHexBase,
          // count = 1, entry 0 = 3-byte UTF-8 BOM (must not be silently stripped to "")
          rawStringTableBytes: new Uint8Array([1, 0, 3, 0xef, 0xbb, 0xbf]),
          boroughNameIdx: [0],
          outcodeIdx: [0],
        }),
      ),
    ).toThrow(/string_table\[0\]/i);
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({
          ...oneHexBase,
          stringTable: ["", "", "SW11"],
        }),
      ),
    ).toThrow(/string_table\[1\]/i);
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({
          ...oneHexBase,
          stringTable: ["", "Wandsworth", "SW11"],
        }),
      ),
    ).toThrow(/unique and sorted at index 2/);
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({
          ...oneHexBase,
          stringTable: ["", "SW11", "SW11"],
        }),
      ),
    ).toThrow(/unique and sorted at index 2/);
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({
          ...oneHexBase,
          // count = 1, entry 0 = "", plus 1 trailing byte inside stringTableBytes
          rawStringTableBytes: new Uint8Array([1, 0, 0, 99]),
          boroughNameIdx: [0],
          outcodeIdx: [0],
        }),
      ),
    ).toThrow(/trailing bytes/i);
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({
          ...oneHexBase,
          // count = 2, entry 0 = "", entry 1 = invalid UTF-8 [0xff]
          rawStringTableBytes: new Uint8Array([2, 0, 0, 1, 0xff]),
          boroughNameIdx: [0],
          outcodeIdx: [0],
        }),
      ),
    ).toThrow(/UTF-8/i);
    // string_table_bytes < 2 and num_hexes > 65535.
    const shortStrBuf = new ArrayBuffer(LCMN_HEADER_BYTES + 1);
    writeAscii(new Uint8Array(shortStrBuf), 0, "LCMN");
    const shortStrView = new DataView(shortStrBuf);
    shortStrView.setUint16(4, 1, true);
    shortStrView.setUint16(6, 0, true);
    shortStrView.setUint32(8, 0, true);
    shortStrView.setUint32(12, 1, true);
    expect(() => parseNeighbourhoodBinary(shortStrBuf)).toThrow(
      /string_table_bytes/,
    );

    const tooManyHexesBuf = new ArrayBuffer(LCMN_HEADER_BYTES);
    writeAscii(new Uint8Array(tooManyHexesBuf), 0, "LCMN");
    const tooManyHexesView = new DataView(tooManyHexesBuf);
    tooManyHexesView.setUint16(4, LCMN_VERSION_V1, true);
    tooManyHexesView.setUint16(6, 0, true);
    tooManyHexesView.setUint32(8, 65536, true);
    tooManyHexesView.setUint32(12, 3, true);
    expect(() => parseNeighbourhoodBinary(tooManyHexesBuf)).toThrow(
      /num_hexes exceeds u16 index limit/,
    );

    // Truncated string table (stringCount exceeds remaining entries) and truncated entry byteLen.
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({
          ...oneHexBase,
          // count = 3, entry 0 = "", no bytes left for entry 1
          rawStringTableBytes: new Uint8Array([3, 0, 0]),
          boroughNameIdx: [0],
          outcodeIdx: [0],
        }),
      ),
    ).toThrow(/Truncated LCMN string table at entry 1/);
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({
          ...oneHexBase,
          // count = 2, entry 0 = "", entry 1 declares 5 bytes with only 2 present
          rawStringTableBytes: new Uint8Array([2, 0, 0, 5, 0x41, 0x42]),
          boroughNameIdx: [0],
          outcodeIdx: [0],
        }),
      ),
    ).toThrow(/Truncated LCMN string entry 1/);
  });

  it("parses valid empty and multi-hex LCMN v2 buffers and rejects corrupt/truncated v2 payloads", () => {
    const emptyV2 = buildRawLcmn({
      version: LCMN_VERSION_V2,
      h3Values: [],
      boroughNameIdx: [],
      outcodeIdx: [],
      councilTaxBandDGbp: [],
      parkWalkMins: [],
      supermarketWalkMins: [],
      gymWalkMins: [],
      gigabitPct: [],
      medianDownloadMbps: [],
      no2Ugm3X10: [],
      pm25Ugm3X10: [],
      schoolWalkMins: [],
      gpWalkMins: [],
      hospitalWalkMins: [],
      stringTable: [""],
    });
    expect(emptyV2.byteLength).toBe(LCMN_HEADER_BYTES + 3);
    const parsedEmptyV2 = parseNeighbourhoodBinary(emptyV2);
    expect(parsedEmptyV2.header.version).toBe(LCMN_VERSION_V2);
    expect(Array.from(parsedEmptyV2.schoolWalkMins!)).toEqual([]);
    expect(Array.from(parsedEmptyV2.gpWalkMins!)).toEqual([]);
    expect(Array.from(parsedEmptyV2.hospitalWalkMins!)).toEqual([]);

    const multiV2 = buildRawLcmn({
      version: LCMN_VERSION_V2,
      h3Values: sortedBigInts,
      boroughNameIdx: [4, 3],
      outcodeIdx: [2, 1],
      councilTaxBandDGbp: [1015, 1740],
      parkWalkMins: [4, 5],
      supermarketWalkMins: [2, 3],
      gymWalkMins: [6, 2],
      gigabitPct: [92, 97],
      medianDownloadMbps: [0, 145],
      no2Ugm3X10: [224, 251],
      pm25Ugm3X10: [98, 106],
      schoolWalkMins: [5, NEIGHBOURHOOD_NO_DATA_U8],
      gpWalkMins: [0, 7],
      hospitalWalkMins: [NEIGHBOURHOOD_NO_DATA_U8, 16],
      stringTable: ["", "E14", "SW11", "Tower Hamlets", "Wandsworth"],
    });
    const parsedV2 = parseNeighbourhoodBinary(multiV2);
    expect(parsedV2.schoolOptionWalkMins).toBeUndefined();
    expect(parsedV2.header.version).toBe(LCMN_VERSION_V2);
    expect(parsedV2.header.numHexes).toBe(2);
    expect(Array.from(parsedV2.schoolWalkMins!)).toEqual([
      5,
      NEIGHBOURHOOD_NO_DATA_U8,
    ]);
    expect(Array.from(parsedV2.gpWalkMins!)).toEqual([0, 7]);
    expect(Array.from(parsedV2.hospitalWalkMins!)).toEqual([
      NEIGHBOURHOOD_NO_DATA_U8,
      16,
    ]);
    expect(parsedV2.stringTable).toEqual([
      "",
      "E14",
      "SW11",
      "Tower Hamlets",
      "Wandsworth",
    ]);

    // Truncated v2 (including v1-sized buffer tagged as version 2) and extra trailing byte rejected.
    const validV2Bytes = new Uint8Array(multiV2);
    expect(() =>
      parseNeighbourhoodBinary(
        validV2Bytes.subarray(0, validV2Bytes.byteLength - 1),
      ),
    ).toThrow(/LCMN v2 byte length mismatch/);
    expect(() =>
      parseNeighbourhoodBinary(
        validV2Bytes.subarray(0, validV2Bytes.byteLength - 6),
      ),
    ).toThrow(/LCMN v2 byte length mismatch/);
    const extraV2Bytes = new Uint8Array(validV2Bytes.byteLength + 1);
    extraV2Bytes.set(validV2Bytes);
    expect(() => parseNeighbourhoodBinary(extraV2Bytes)).toThrow(
      /LCMN v2 byte length mismatch/,
    );
  });

  it("reads the LCMN v3 to v8 columns in order and rejects damaged files", () => {
    const params = {
      version: LCMN_VERSION_V3,
      h3Values: sortedBigInts.slice(0, 2),
      boroughNameIdx: [0, 0],
      outcodeIdx: [0, 0],
      councilTaxBandDGbp: [0, 0],
      parkWalkMins: [4, 5],
      supermarketWalkMins: [2, 3],
      gymWalkMins: [6, 2],
      gigabitPct: [92, 97],
      medianDownloadMbps: [0, 0],
      no2Ugm3X10: [0, 0],
      pm25Ugm3X10: [0, 0],
      schoolWalkMins: [5, 6],
      gpWalkMins: [3, 4],
      hospitalWalkMins: [17, 18],
      schoolColumnsV3: [
        [7, 8],
        [9, 10],
        [11, 12],
        [13, NEIGHBOURHOOD_NO_DATA_U8],
        [20, 21],
        [1, 2],
        [3, 4],
        [15, 16],
      ],
      stringTable: [""],
    };
    const v3 = buildRawLcmn(params);
    expect(v3.byteLength).toBe(LCMN_HEADER_BYTES + 2 * 35 + 3);
    const parsed = parseNeighbourhoodBinary(v3);
    expect(parsed.header.version).toBe(3);
    expect([...parsed.schoolWalkMins!]).toEqual([5, 6]);
    expect([...parsed.hospitalWalkMins!]).toEqual([17, 18]);
    expect(parsed.schoolOptionWalkMins).toEqual({
      good_primary: new Uint8Array([7, 8]),
      good_secondary: new Uint8Array([9, 10]),
      outstanding_any: new Uint8Array([11, 12]),
      outstanding_primary: new Uint8Array([13, NEIGHBOURHOOD_NO_DATA_U8]),
      outstanding_secondary: new Uint8Array([20, 21]),
      expected_any: new Uint8Array([1, 2]),
      expected_primary: new Uint8Array([3, 4]),
      expected_secondary: new Uint8Array([15, 16]),
    });

    const bytes = new Uint8Array(v3);
    expect(() => parseNeighbourhoodBinary(bytes.subarray(0, -1))).toThrow(
      /LCMN v3 byte length mismatch/,
    );
    const relabelled = bytes.slice();
    relabelled[4] = LCMN_VERSION_V2;
    expect(() => parseNeighbourhoodBinary(relabelled)).toThrow(
      /LCMN v2 byte length mismatch/,
    );
    relabelled[4] = LCMN_VERSION_V4;
    expect(() => parseNeighbourhoodBinary(relabelled)).toThrow(
      /LCMN v4 byte length mismatch/,
    );
    relabelled[4] = LCMN_VERSION_V5;
    expect(() => parseNeighbourhoodBinary(relabelled)).toThrow(
      /LCMN v5 byte length mismatch/,
    );
    relabelled[4] = LCMN_VERSION_V6;
    expect(() => parseNeighbourhoodBinary(relabelled)).toThrow(
      /LCMN v6 byte length mismatch/,
    );
    relabelled[4] = LCMN_VERSION_V7;
    expect(() => parseNeighbourhoodBinary(relabelled)).toThrow(
      /LCMN v7 byte length mismatch/,
    );
    relabelled[4] = LCMN_VERSION_V8;
    expect(() => parseNeighbourhoodBinary(relabelled)).toThrow(
      /LCMN v8 byte length mismatch/,
    );
    relabelled[4] = 9;
    expect(() => parseNeighbourhoodBinary(relabelled)).toThrow(/version/i);

    // An older file says nothing about noise or flooding.
    expect(parsed.noiseDb).toBeUndefined();
    expect(parsed.floodPct).toBeUndefined();
    const v4 = {
      ...params,
      version: LCMN_VERSION_V4,
      columnsV4: [[0, 63], [NEIGHBOURHOOD_NO_DATA_U8, 100]],
    };
    const parsedV4 = parseNeighbourhoodBinary(buildRawLcmn(v4));
    const { header, noiseDb, floodPct, ...rest } = parsedV4;
    expect(header.version).toBe(4);
    expect(noiseDb).toEqual(new Uint8Array([0, 63]));
    expect(floodPct).toEqual(new Uint8Array([NEIGHBOURHOOD_NO_DATA_U8, 100]));
    const { header: _, ...v3Rest } = parsed;
    expect(rest).toEqual(v3Rest);
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({ ...v4, columnsV4: [[0, 63], [101, 100]] }),
      ),
    ).toThrow(/flood_pct/);

    // Nor does it say anything about convenience stores.
    expect(parsedV4.convenienceWalkMins).toBeUndefined();
    const v5Params = {
      ...v4,
      version: LCMN_VERSION_V5,
      convenienceWalkMins: [1, NEIGHBOURHOOD_NO_DATA_U8],
    };
    const v5 = buildRawLcmn(v5Params);
    expect(v5.byteLength).toBe(LCMN_HEADER_BYTES + 2 * 38 + 3);
    const parsedV5 = parseNeighbourhoodBinary(v5);
    expect(parsedV5).toEqual({
      ...parsedV4,
      header: { ...header, version: 5 },
      convenienceWalkMins: new Uint8Array([1, NEIGHBOURHOOD_NO_DATA_U8]),
    });

    // Nor who can get 100 or 30 Mbps, which isn't the same as nobody.
    expect(parsedV5).not.toHaveProperty("broadband100Pct");
    expect(parsedV5).not.toHaveProperty("broadband30Pct");
    const v6 = {
      ...v5Params,
      version: LCMN_VERSION_V6,
      columnsV6: [
        [0, 62],
        [NEIGHBOURHOOD_NO_DATA_U8, 100],
      ],
    };
    const v6Bytes = buildRawLcmn(v6);
    expect(v6Bytes.byteLength).toBe(LCMN_HEADER_BYTES + 2 * 40 + 3);
    const parsedV6 = parseNeighbourhoodBinary(v6Bytes);
    expect(parsedV6).toEqual({
      ...parsedV5,
      header: { ...header, version: 6 },
      broadband100Pct: new Uint8Array([0, 62]),
      broadband30Pct: new Uint8Array([NEIGHBOURHOOD_NO_DATA_U8, 100]),
    });
    expect(() =>
      parseNeighbourhoodBinary(
        buildRawLcmn({ ...v6, columnsV6: [[0, 62], [101, 100]] }),
      ),
    ).toThrow(/broadband percentages/);

    // Nor how many pubs, restaurants and cafes are nearby. A count of 255 is
    // not a gap, as these columns have two bytes.
    expect(parsedV6).not.toHaveProperty("goingOut");
    const v7 = {
      ...v6,
      version: LCMN_VERSION_V7,
      columnsV7: [
        [0, 323],
        [255, 896],
        [NEIGHBOURHOOD_NO_DATA_U16, 1],
      ],
    };
    const v7Bytes = buildRawLcmn(v7);
    expect(v7Bytes.byteLength).toBe(LCMN_HEADER_BYTES + 2 * 46 + 3);
    const parsedV7 = parseNeighbourhoodBinary(v7Bytes);
    expect(parsedV7).toEqual({
      ...parsedV6,
      header: { ...header, version: 7 },
      goingOut: {
        pubs: new Uint16Array([0, 323]),
        restaurants: new Uint16Array([255, 896]),
        cafes: new Uint16Array([NEIGHBOURHOOD_NO_DATA_U16, 1]),
      },
    });

    // Nor how much of the land nearby is green space, where 0 is not a gap.
    expect(parsedV7).not.toHaveProperty("greenSpacePct");
    const v8 = {
      ...v7,
      version: LCMN_VERSION_V8,
      greenSpacePct: [0, NEIGHBOURHOOD_NO_DATA_U8],
    };
    const v8Bytes = buildRawLcmn(v8);
    expect(v8Bytes.byteLength).toBe(LCMN_HEADER_BYTES + 2 * 47 + 3);
    expect(parseNeighbourhoodBinary(v8Bytes)).toEqual({
      ...parsedV7,
      header: { ...header, version: 8 },
      greenSpacePct: new Uint8Array([0, NEIGHBOURHOOD_NO_DATA_U8]),
    });
    expect(() =>
      parseNeighbourhoodBinary(buildRawLcmn({ ...v8, greenSpacePct: [0, 101] })),
    ).toThrow(/green_space_pct/);
  });

  it("reads station areas and ignores malformed ones without rejecting the manifest", () => {
    const parse = (stationAreas: unknown) =>
      parseSnapshotManifest({ ...validManifestInput, stationAreas });
    const areas = ["89194ad32abffff", "89194ad30cfffff"];

    expect(parse(areas).stationAreas).toEqual(areas);
    for (const bad of [undefined, null, "89194ad32abffff", {}]) {
      expect("stationAreas" in parse(bad)).toBe(false);
    }
  });

  it("reads borough rent trends and ignores malformed ones without rejecting the manifest", () => {
    const camden = { oneYearPct: 3.9, fiveYearPct: 39.1 };
    const parse = (rentTrends: unknown) =>
      parseSnapshotManifest({ ...validManifestInput, rentTrends }).rentTrends;

    expect(
      parse({ month: "2026-11", boroughs: { Camden: camden, Brent: {} } }),
    ).toEqual(new Map([["Camden", { month: "2026-11", ...camden }]]));
    expect("rentTrends" in parseSnapshotManifest(validManifestInput)).toBe(false);
    for (const bad of [
      null,
      "text",
      { month: "2026-13", boroughs: { Camden: camden } },
      { month: "2026-11" },
      { month: "2026-11", boroughs: { Camden: null } },
      { month: "2026-11", boroughs: { Camden: { ...camden, oneYearPct: "4" } } },
    ]) {
      expect(parse(bad)).toBeUndefined();
    }
  });

  it("validates optional placesSha256 on manifest.json", () => {
    const parse = (extra: object) =>
      parseSnapshotManifest({ ...validManifestInput, ...extra });
    const placesSha256 = "0f".repeat(32);
    expect(parse({ placesSha256 }).placesSha256).toBe(placesSha256);
    expect("placesSha256" in parse({})).toBe(false);
    for (const bad of [true, null, "", "0F".repeat(32), "0f".repeat(31)]) {
      expect(() => parse({ placesSha256: bad })).toThrow("placesSha256");
    }
  });

  it("validates optional hasNeighbourhood on manifest.json and loads neighbourhood.bin gracefully", async () => {
    expect(
      parseSnapshotManifest({
        ...validManifestInput,
        hasNeighbourhood: true,
      }).hasNeighbourhood,
    ).toBe(true);
    expect(
      parseSnapshotManifest({
        ...validManifestInput,
        hasNeighbourhood: false,
      }).hasNeighbourhood,
    ).toBe(false);
    expect(
      "hasNeighbourhood" in parseSnapshotManifest(validManifestInput),
    ).toBe(false);
    for (const invalid of ["true", 1, null, {}]) {
      expect(() =>
        parseSnapshotManifest({
          ...validManifestInput,
          hasNeighbourhood: invalid,
        }),
      ).toThrow(/Invalid snapshot manifest.*"hasNeighbourhood"/);
    }

    const assets = makeBinaryAssets();
    const nbBuf = buildRawLcmn({
      h3Values: sortedBigInts,
      boroughNameIdx: [4, 3],
      outcodeIdx: [2, 1],
      councilTaxBandDGbp: [1015, 1740],
      parkWalkMins: [4, 5],
      supermarketWalkMins: [2, 3],
      gymWalkMins: [6, 2],
      gigabitPct: [92, 97],
      medianDownloadMbps: [0, 0],
      no2Ugm3X10: [224, 251],
      pm25Ugm3X10: [98, 106],
      stringTable: ["", "E14", "SW11", "Tower Hamlets", "Wandsworth"],
    });

    const requestedUrls: string[] = [];
    const withNb = await loadRemoteSnapshots(
      "https://r2.example.test/v1/",
      async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url === "https://r2.example.test/v1/manifest.json") {
          return new Response(
            JSON.stringify({ ...validManifestInput, hasNeighbourhood: true }),
            { status: 200 },
          );
        }
        if (url === "https://r2.example.test/v1/neighbourhood.bin") {
          return new Response(nbBuf.slice(0), { status: 200 });
        }
        const data = assets[url];
        return data
          ? new Response(data.slice(0), { status: 200 })
          : new Response(null, { status: 404 });
      },
    );
    expect(requestedUrls).toContain(
      "https://r2.example.test/v1/neighbourhood.bin",
    );
    expect(withNb.neighbourhood?.hexH3Indices).toEqual(sortedHexes);
    expect(withNb.neighbourhood?.stringTable).toEqual([
      "",
      "E14",
      "SW11",
      "Tower Hamlets",
      "Wandsworth",
    ]);

    // Skip neighbourhood.bin when manifest.hasNeighbourhood is false.
    const skippedUrls: string[] = [];
    const withoutNb = await loadRemoteSnapshots(
      "https://r2.example.test/v1",
      async (input) => {
        const url = String(input);
        skippedUrls.push(url);
        if (url === "https://r2.example.test/v1/manifest.json") {
          return new Response(
            JSON.stringify({ ...validManifestInput, hasNeighbourhood: false }),
            { status: 200 },
          );
        }
        const data = assets[url];
        return data
          ? new Response(data.slice(0), { status: 200 })
          : new Response(null, { status: 404 });
      },
    );
    expect(skippedUrls).not.toContain(
      "https://r2.example.test/v1/neighbourhood.bin",
    );
    expect(withoutNb.neighbourhood).toBeUndefined();

    // 404, network error, corrupt payload, and timeout degrade gracefully.
    const failureModes: Array<() => Promise<Response>> = [
      async () => new Response(null, { status: 404 }),
      async () => {
        throw new Error("Network reset");
      },
      async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
    ];
    for (const respondNb of failureModes) {
      const degraded = await loadRemoteSnapshots(
        "https://r2.example.test/v1",
        async (input) => {
          const url = String(input);
          if (url === "https://r2.example.test/v1/manifest.json") {
            return new Response(
              JSON.stringify({
                ...validManifestInput,
                hasNeighbourhood: true,
              }),
              { status: 200 },
            );
          }
          if (url === "https://r2.example.test/v1/neighbourhood.bin") {
            return respondNb();
          }
          const data = assets[url];
          return data
            ? new Response(data.slice(0), { status: 200 })
            : new Response(null, { status: 404 });
        },
      );
      expect(degraded.walks.header.numHexes).toBe(2);
      expect(degraded.neighbourhood).toBeUndefined();
    }

    let stalledSignal: AbortSignal | undefined;
    const fromTimeout = await loadRemoteSnapshots(
      "https://r2.example.test/v1",
      async (input, init) => {
        const url = String(input);
        if (url === "https://r2.example.test/v1/manifest.json") {
          return new Response(
            JSON.stringify({ ...validManifestInput, hasNeighbourhood: true }),
            { status: 200 },
          );
        }
        if (url === "https://r2.example.test/v1/neighbourhood.bin") {
          stalledSignal = init?.signal ?? undefined;
          return new Promise<Response>(() => {});
        }
        const data = assets[url];
        return data
          ? new Response(data.slice(0), { status: 200 })
          : new Response(null, { status: 404 });
      },
      { optionalNeighbourhoodTimeoutMs: 25 },
    );
    expect(fromTimeout.walks.header.numHexes).toBe(2);
    expect(fromTimeout.neighbourhood).toBeUndefined();
    expect(stalledSignal?.aborted).toBe(true);
  });

  it("validates H3 resolution-9 bitfields strictly in parseCrimeBinary and parseNeighbourhoodBinary", () => {
    const valid = BigInt(`0x${latLngToCell(51.5074, -0.1278, 9)}`);
    const check = (v: bigint) =>
      isValidRes9H3(
        Number(v & 0xffff_ffffn),
        Number((v >> 32n) & 0xffff_ffffn),
      );
    expect(check(valid)).toBe(true);

    // Valid pentagon res-9 cell (base cell 4, all zero digits) and valid child (first non-zero digit 2).
    const validPentagon = (0x089n << 52n) | (4n << 45n) | 0x3ffffn;
    const validPentagonChild =
      (0x089n << 52n) | (4n << 45n) | (2n << 42n) | 0x3ffffn;
    expect(check(validPentagon)).toBe(true);
    expect(check(validPentagonChild)).toBe(true);

    const invalidCases: readonly [string, bigint][] = [
      ["zero", 0n],
      ["reserved bit 63 set", valid | (1n << 63n)],
      ["wrong mode (2)", (valid & ~(0xfn << 59n)) | (2n << 59n)],
      ["reserved mode-dep bit set", valid | (1n << 56n)],
      ["resolution 8", BigInt(`0x${latLngToCell(51.5074, -0.1278, 8)}`)],
      ["resolution 10", BigInt(`0x${latLngToCell(51.5074, -0.1278, 10)}`)],
      ["base cell 122 out of range", (0x089n << 52n) | (122n << 45n) | 0x3ffffn],
      ["active digit 7 invalid", (0x089n << 52n) | (25n << 45n) | (7n << 18n) | 0x3ffffn],
      ["unused digit not 7", valid & ~1n],
      [
        "pentagon deleted K-axis (leading digit 1)",
        (0x089n << 52n) | (4n << 45n) | (1n << 36n) | 0x3ffffn,
      ],
    ];
    for (const [_label, bad] of invalidCases) {
      expect(check(bad)).toBe(false);
      expect(() =>
        parseCrimeBinary(
          buildRawLcmc({
            h3Values: [bad],
            residentialRateX10: [500],
            totalRateX10: [600],
            violenceRateX10: [200],
            asbOrderRateX10: [150],
            burglaryRobberyRateX10: [80],
            vehicleRateX10: [70],
            percentileRank: [50],
            hexFlags: [0],
          }),
        ),
      ).toThrow(/resolution-9/);
      expect(() =>
        parseNeighbourhoodBinary(
          buildRawLcmn({
            h3Values: [bad],
            boroughNameIdx: [1],
            outcodeIdx: [1],
            councilTaxBandDGbp: [1500],
            parkWalkMins: [5],
            supermarketWalkMins: [4],
            gymWalkMins: [6],
            gigabitPct: [80],
            medianDownloadMbps: [100],
            no2Ugm3X10: [200],
            pm25Ugm3X10: [90],
            stringTable: ["", "SW1"],
          }),
        ),
      ).toThrow(/resolution-9/);
    }
  });
});

describe("snapshotClient immutable snapshot directories", () => {
  const latest = "https://r2.example.test/snapshots/latest";
  const idDir = (id: string) => `https://r2.example.test/snapshots/${id}`;
  const sortedBigInts = [
    latLngToCell(51.5308, -0.1238, 9),
    latLngToCell(51.5035, -0.0195, 9),
  ]
    .sort((a, b) => (BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1))
    .map((hex) => BigInt(`0x${hex}`));

  function manifestBody(snapshotId: string, extra: object = {}) {
    return JSON.stringify({
      schemaVersion: 1,
      snapshotId,
      builtAtUtc: "2026-12-31T06:15:00Z",
      modes: ["tube"],
      coverageNote: "Tube timetables",
      stations: 2,
      hexes: 2,
      delayProfiles: 3,
      ...extra,
    });
  }

  /** The four core data files, distinguished by the first rent cell. */
  function dirAssets(dir: string, firstRentGbp: number) {
    return {
      [`${dir}/timetable.bin`]: buildRawLcmt({
        numStops: 2,
        numRoutes: 2,
        numTrips: 20,
        numRouteStops: 8,
        numStopTimes: 200,
        numTransfers: 2,
        numStopRoutes: 4,
      }),
      [`${dir}/delays.bin`]: buildRawLcmd(3),
      [`${dir}/h3_walks.bin`]: buildRawLcmw({
        h3Values: [sortedBigInts[0]!, sortedBigInts[1]!],
        stationEdgeOffsets: [0, 1, 2],
        edgeHexIds: [0, 1],
        edgeWalkMins: [4, 7],
      }),
      [`${dir}/rents.bin`]: buildRawLcmr({
        h3Values: [sortedBigInts[0]!, sortedBigInts[1]!],
        medianRentGbp: [firstRentGbp, 2450],
        medianPriceKGbp: [480, 620],
      }),
    };
  }

  function pendingUntilAborted(signal: AbortSignal | undefined) {
    return new Promise<Response>((_, reject) => {
      const abort = () => reject(new DOMException("Aborted", "AbortError"));
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  function makeRecorder(
    assets: Record<string, ArrayBuffer | string>,
    onRequest?: (
      url: string,
      init: RequestInit | undefined,
    ) => Promise<Response> | undefined,
  ) {
    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      const custom = onRequest?.(url, init);
      if (custom) return custom;
      const data = assets[url];
      if (data === undefined) return new Response(null, { status: 404 });
      return new Response(typeof data === "string" ? data : data.slice(0), {
        status: 200,
      });
    };
    return { requestedUrls, fetchImpl };
  }

  it("rewrites only the latest alias for valid snapshot ids", () => {
    expect(pinnedBaseUrl(latest, "2026-12-31-v8")).toBe(idDir("2026-12-31-v8"));
    expect(pinnedBaseUrl(`${latest}/`, "2026-12-31-v8")).toBe(
      idDir("2026-12-31-v8"),
    );
    expect(pinnedBaseUrl("https://r2.example.test/v1", "2026-12-31-v8")).toBe(
      "https://r2.example.test/v1",
    );
    expect(pinnedBaseUrl(latest, undefined)).toBe(latest);
    expect(pinnedBaseUrl(latest, "../escape")).toBe(latest);
    expect(pinnedBaseUrl(latest, "2026/12/31")).toBe(latest);
  });

  it("reads manifest.json from latest and loads core and optional files from snapshots/<snapshotId>/", async () => {
    const pinnedDir = idDir("2026-12-31-v8");
    const { requestedUrls, fetchImpl } = makeRecorder({
      ...dirAssets(pinnedDir, 1110),
      ...dirAssets(latest, 1950),
      [`${pinnedDir}/h3_cycles.bin`]: buildRawLcmw({
        h3Values: [sortedBigInts[0]!, sortedBigInts[1]!],
        stationEdgeOffsets: [0, 1, 2],
        edgeHexIds: [0, 1],
        edgeWalkMins: [2, 3],
      }),
      [`${latest}/manifest.json`]: manifestBody("2026-12-31-v8", {
        hasCycles: true,
      }),
    });

    const bundle = await loadRemoteSnapshots(latest, fetchImpl);

    expect(bundle.rents.medianRentGbp[0]).toBe(1110);
    expect(bundle.cycles?.header.numHexes).toBe(2);
    expect(requestedUrls[0]).toBe(`${latest}/manifest.json`);
    expect(
      requestedUrls.filter((url) => !url.endsWith(".compact.bin")).sort(),
    ).toEqual(
      [
        `${latest}/manifest.json`,
        `${pinnedDir}/timetable.bin`,
        `${pinnedDir}/delays.bin`,
        `${pinnedDir}/h3_walks.bin`,
        `${pinnedDir}/rents.bin`,
        `${pinnedDir}/h3_cycles.bin`,
      ].sort(),
    );
  });

  it("falls back to latest when the manifest's immutable directory has been pruned", async () => {
    const pinnedDir = idDir("2026-12-31-v8");
    const { requestedUrls, fetchImpl } = makeRecorder({
      ...dirAssets(latest, 1950),
      [`${latest}/manifest.json`]: manifestBody("2026-12-31-v8"),
    });

    const bundle = await loadRemoteSnapshots(latest, fetchImpl);

    expect(bundle.rents.medianRentGbp[0]).toBe(1950);
    expect(requestedUrls).toContain(`${pinnedDir}/rents.bin`);
    expect(requestedUrls).toContain(`${latest}/timetable.bin`);
  });

  it("falls back to latest when manifest.json cannot be read", async () => {
    const { requestedUrls, fetchImpl } = makeRecorder(dirAssets(latest, 1950));
    const bundle = await loadRemoteSnapshots(latest, fetchImpl);

    expect(bundle.rents.medianRentGbp[0]).toBe(1950);
    expect(bundle.manifest).toBeUndefined();
    expect(requestedUrls).toContain(`${latest}/timetable.bin`);
  });

  it("skips the fallback fetch once a pinned asset's shared deadline expires", async () => {
    const pinnedDir = idDir("2026-12-31-v8");
    const manifest = parseSnapshotManifest(
      JSON.parse(manifestBody("2026-12-31-v8", { hasNeighbourhood: true })),
    );

    const driveRecorder = makeRecorder(
      {
        [`${latest}/h3_drives.bin`]: buildRawLcmw({
          h3Values: [sortedBigInts[0]!, sortedBigInts[1]!],
          stationEdgeOffsets: [0, 1, 2],
          edgeHexIds: [0, 1],
          edgeWalkMins: [4, 7],
        }),
      },
      (url, init) =>
        url.startsWith(`${pinnedDir}/`)
          ? pendingUntilAborted(init?.signal ?? undefined)
          : undefined,
    );
    await expect(
      loadRemoteDrives(latest, manifest, driveRecorder.fetchImpl, 20),
    ).rejects.toThrow(/Timed out fetching snapshot asset/);
    expect(
      driveRecorder.requestedUrls.some((url) => url.startsWith(`${latest}/`)),
    ).toBe(false);

    const nbRecorder = makeRecorder(
      {
        ...dirAssets(pinnedDir, 1110),
        ...dirAssets(latest, 1950),
        [`${latest}/manifest.json`]: manifestBody("2026-12-31-v8", {
          hasNeighbourhood: true,
        }),
      },
      (url, init) =>
        url === `${pinnedDir}/neighbourhood.bin`
          ? pendingUntilAborted(init?.signal ?? undefined)
          : undefined,
    );
    const bundle = await loadRemoteSnapshots(latest, nbRecorder.fetchImpl, {
      optionalNeighbourhoodTimeoutMs: 20,
    });
    expect(bundle.neighbourhood).toBeUndefined();
    expect(nbRecorder.requestedUrls).toContain(`${pinnedDir}/neighbourhood.bin`);
    expect(nbRecorder.requestedUrls).not.toContain(`${latest}/neighbourhood.bin`);
  });

  it("leaves non-latest base URLs untouched and fails fast without unhandled rejections", async () => {
    const v1 = "https://r2.example.test/v1";
    const { requestedUrls, fetchImpl } = makeRecorder({
      ...dirAssets(v1, 1950),
      [`${v1}/manifest.json`]: manifestBody("2026-12-31-v8"),
    });
    const bundle = await loadRemoteSnapshots(v1, fetchImpl);
    expect(bundle.rents.medianRentGbp[0]).toBe(1950);
    expect(requestedUrls.every((url) => url.startsWith(`${v1}/`))).toBe(true);

    let resolveManifest!: (response: Response) => void;
    const manifestGate = new Promise<Response>((resolve) => {
      resolveManifest = resolve;
    });
    const missingRent = dirAssets(v1, 1950);
    delete missingRent[`${v1}/rents.bin`];
    const failRecorder = makeRecorder(missingRent, (url) =>
      url === `${v1}/manifest.json` ? manifestGate : undefined,
    );
    const nodeProcess = (
      globalThis as {
        process?: {
          on(event: "unhandledRejection", fn: (reason: unknown) => void): void;
          off(event: "unhandledRejection", fn: (reason: unknown) => void): void;
        };
      }
    ).process;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    nodeProcess?.on("unhandledRejection", onUnhandled);
    try {
      await expect(
        loadRemoteSnapshots(v1, failRecorder.fetchImpl),
      ).rejects.toThrow(/rents\.bin.*HTTP 404/);
      resolveManifest(
        new Response(manifestBody("2026-12-31-v8"), { status: 200 }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      nodeProcess?.off("unhandledRejection", onUnhandled);
    }
  });

  it("still rejects files that do not match the manifest from an immutable directory", async () => {
    const { fetchImpl } = makeRecorder({
      ...dirAssets(idDir("2026-12-31-v8"), 1110),
      ...dirAssets(latest, 1950),
      [`${latest}/manifest.json`]: manifestBody("2026-12-31-v8", {
        compactFiles: {
          "timetable.bin": { sha256: "0".repeat(64), steps: [] },
        },
      }),
    });
    await expect(loadRemoteSnapshots(latest, fetchImpl)).rejects.toThrow(
      /timetable\.bin doesn't match its manifest/,
    );
  });

  it("loads bus snapshots and drives from the manifest's immutable directory and falls back when pruned", async () => {
    const busTimetable = buildRawLcmt({
      numStops: 5,
      numRoutes: 40,
      numTrips: 1200,
      numRouteStops: 600,
      numStopTimes: 24000,
      numTransfers: 90,
      numStopRoutes: 400,
    });
    const busWalks = buildRawLcmw({
      h3Values: [sortedBigInts[0]!, sortedBigInts[1]!],
      stationEdgeOffsets: [0, 1, 2, 2],
      edgeHexIds: [0, 1],
      edgeWalkMins: [3, 5],
    });
    const drivesRaw = buildRawLcmw({
      h3Values: [sortedBigInts[0]!, sortedBigInts[1]!],
      stationEdgeOffsets: [0, 1, 2],
      edgeHexIds: [0, 1],
      edgeWalkMins: [4, 7],
    });
    const manifest = parseSnapshotManifest(
      JSON.parse(manifestBody("2026-12-31-v8")),
    );
    const pinnedDir = idDir("2026-12-31-v8");

    const pinned = makeRecorder({
      [`${pinnedDir}/timetable_buses.bin`]: busTimetable,
      [`${pinnedDir}/h3_walks_buses.bin`]: busWalks,
      [`${pinnedDir}/h3_drives.bin`]: drivesRaw,
    });
    const bus = await loadRemoteBusSnapshots(latest, pinned.fetchImpl, manifest);
    const drives = await loadRemoteDrives(latest, manifest, pinned.fetchImpl);
    expect(bus.walks.header.numEdges).toBe(2);
    expect(drives.snapshot.header.numHexes).toBe(2);
    expect(
      pinned.requestedUrls.filter((url) => !url.endsWith(".compact.bin")).sort(),
    ).toEqual([
      `${pinnedDir}/h3_drives.bin`,
      `${pinnedDir}/h3_walks_buses.bin`,
      `${pinnedDir}/timetable_buses.bin`,
    ]);

    const pruned = makeRecorder({
      [`${latest}/timetable_buses.bin`]: busTimetable,
      [`${latest}/h3_walks_buses.bin`]: busWalks,
    });
    const fallbackBus = await loadRemoteBusSnapshots(
      latest,
      pruned.fetchImpl,
      manifest,
    );
    expect(fallbackBus.walks.header.numEdges).toBe(2);
    expect(pruned.requestedUrls).toContain(`${pinnedDir}/timetable_buses.bin`);
    expect(pruned.requestedUrls).toContain(`${latest}/timetable_buses.bin`);
  });

  it("configures must-revalidate on entry HTML routes in public/_headers", () => {
    expect(publicHeaders).toMatch(
      /^\/\n\s+Cache-Control: public, max-age=300, must-revalidate$/m,
    );
    expect(publicHeaders).toMatch(
      /^\/index\.html\n\s+Cache-Control: public, max-age=300, must-revalidate$/m,
    );
  });
});
