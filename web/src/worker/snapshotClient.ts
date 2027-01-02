import {
  restoreCompactBytes,
  sha256Hex,
  type CompactFile,
} from "./compactFiles";
import { parseRentTrends, type RentTrend } from "./rentTrends";
import type { GoingOut } from "./types";

export type SnapshotMagic =
  | "LCMT"
  | "LCMD"
  | "LCMW"
  | "LCMR"
  | "LCMC"
  | "LCMN";

export const SNAPSHOT_FORMAT_VERSION = 1;
export const LCMR_VERSION_V1 = 1;
export const LCMR_VERSION_V2 = 2;
export const LCMR_VERSION_V3 = 3;
export const LCMC_VERSION_V1 = 1;
export const LCMN_VERSION_V1 = 1;
export const LCMN_VERSION_V2 = 2;
export const LCMN_VERSION_V3 = 3;
export const LCMN_VERSION_V4 = 4;
export const LCMN_VERSION_V5 = 5;
export const LCMN_VERSION_V6 = 6;
export const LCMN_VERSION_V7 = 7;
export const LCMN_VERSION_V8 = 8;
export const SNAPSHOT_MANIFEST_SCHEMA_VERSION = 1;
export const LCMT_HEADER_BYTES = 36;
export const LCMD_HEADER_BYTES = 12;
export const LCMD_PROFILE_BYTES = 20;
export const LCMW_HEADER_BYTES = 20;
export const LCMW_MAX_HEXES = 65535;
export const LCMW_MAX_WALK_MINS = 45;
export const LCMR_HEADER_BYTES = 12;
export const LCMC_HEADER_BYTES = 16;
export const LCMC_BYTES_PER_HEX = 22;
export const LCMC_MIN_YEAR_MONTH = 2000 * 12;
export const LCMC_MAX_YEAR_MONTH = 2999 * 12 + 11;
export const CRIME_FLAG_HIGH_FOOTFALL = 1;
// Allow for slow 4G, where these files share the connection with each other and
// the street map. The page goes without any that take longer.
export const DEFAULT_OPTIONAL_CRIME_TIMEOUT_MS = 30_000;
export const DEFAULT_OPTIONAL_NEIGHBOURHOOD_TIMEOUT_MS = 30_000;
export const OPTIONAL_CYCLES_TIMEOUT_MS = 30_000;
const DRIVES_TIMEOUT_MS = 20_000;
export const LCMN_HEADER_BYTES = 16;
/** Bytes for each area, by file version. */
export const LCMN_BYTES_PER_HEX: ReadonlyMap<number, number> = new Map([
  [LCMN_VERSION_V1, 24],
  [LCMN_VERSION_V2, 27],
  [LCMN_VERSION_V3, 35],
  [LCMN_VERSION_V4, 37],
  [LCMN_VERSION_V5, 38],
  [LCMN_VERSION_V6, 40],
  [LCMN_VERSION_V7, 46],
  [LCMN_VERSION_V8, 47],
]);
// List the v3 school columns in file order. The v2 `schoolWalkMins` column
// already covers Good or better schools of any type.
export const LCMN_V3_SCHOOL_COLUMNS = [
  "good_primary",
  "good_secondary",
  "outstanding_any",
  "outstanding_primary",
  "outstanding_secondary",
  "expected_any",
  "expected_primary",
  "expected_secondary",
] as const;
export type SchoolColumnV3 = (typeof LCMN_V3_SCHOOL_COLUMNS)[number];
export const NEIGHBOURHOOD_NO_DATA_U8 = 255;
export const NEIGHBOURHOOD_NO_DATA_U16 = 65535;

export interface TimetableHeader {
  readonly magic: "LCMT";
  readonly version: number;
  readonly flags: number;
  readonly numStops: number;
  readonly numRoutes: number;
  readonly numTrips: number;
  readonly numRouteStops: number;
  readonly numStopTimes: number;
  readonly numTransfers: number;
  readonly numStopRoutes: number;
}

export interface DelaysHeader {
  readonly magic: "LCMD";
  readonly version: number;
  readonly flags: number;
  readonly numProfiles: number;
}

export interface H3WalksHeader {
  readonly magic: "LCMW";
  readonly version: number;
  readonly flags: number;
  readonly numHexes: number;
  readonly numStations: number;
  readonly numEdges: number;
}

export interface H3WalkSnapshot {
  readonly header: H3WalksHeader;
  readonly hexH3Indices: readonly string[];
  readonly stationEdgeOffsets: Uint32Array;
  readonly edgeHexIds: Uint16Array;
  readonly edgeWalkMins: Uint8Array;
}

export interface RentsHeader {
  readonly magic: "LCMR";
  readonly version: number;
  readonly flags: number;
  readonly numHexes: number;
}

export interface RentSnapshot {
  readonly header: RentsHeader;
  readonly hexH3Indices: readonly string[];
  readonly medianRentGbp: Uint16Array;
  readonly medianRent1BedGbp: Uint16Array;
  readonly medianRent2BedGbp: Uint16Array;
  readonly medianRent3BedGbp: Uint16Array;
  readonly medianPriceKGbp: Uint16Array;
  readonly priceSalesCount: Uint16Array;
  readonly lastSoldDays: Uint16Array;
}

export interface CrimeHeader {
  readonly magic: "LCMC";
  readonly version: number;
  readonly flags: number;
  readonly numHexes: number;
  readonly monthsCovered: number;
  readonly latestYearMonth: number;
}

export interface CrimeSnapshot {
  readonly header: CrimeHeader;
  readonly hexH3Indices: readonly string[];
  readonly residentialRateX10: Uint16Array;
  readonly totalRateX10: Uint16Array;
  readonly violenceRateX10: Uint16Array;
  readonly asbOrderRateX10: Uint16Array;
  readonly burglaryRobberyRateX10: Uint16Array;
  readonly vehicleRateX10: Uint16Array;
  readonly percentileRank: Uint8Array;
  readonly hexFlags: Uint8Array;
}

export interface NeighbourhoodHeader {
  readonly magic: "LCMN";
  readonly version: number;
  readonly flags: number;
  readonly numHexes: number;
  readonly stringTableBytes: number;
}

export interface NeighbourhoodSnapshot {
  readonly header: NeighbourhoodHeader;
  readonly hexH3Indices: readonly string[];
  readonly boroughNameIdx: Uint16Array;
  readonly outcodeIdx: Uint16Array;
  readonly councilTaxBandDGbp: Uint16Array;
  readonly parkWalkMins: Uint8Array;
  /** From version 5, only full-size shops of the major chains count. */
  readonly supermarketWalkMins: Uint8Array;
  readonly gymWalkMins: Uint8Array;
  readonly gigabitPct: Uint8Array;
  readonly medianDownloadMbps: Uint16Array;
  readonly no2Ugm3X10: Uint16Array;
  readonly pm25Ugm3X10: Uint16Array;
  readonly schoolWalkMins?: Uint8Array;
  readonly gpWalkMins?: Uint8Array;
  readonly hospitalWalkMins?: Uint8Array;
  readonly schoolOptionWalkMins?: Readonly<Record<SchoolColumnV3, Uint8Array>>;
  /** Typical road and rail noise in dB Lden, where 0 means below 40. */
  readonly noiseDb?: Uint8Array;
  /** Share of land with at least a 1 in 100 chance of flooding each year. */
  readonly floodPct?: Uint8Array;
  readonly convenienceWalkMins?: Uint8Array;
  readonly broadband100Pct?: Uint8Array;
  readonly broadband30Pct?: Uint8Array;
  /** Places within a 15-minute walk, or 65535 when unknown. */
  readonly goingOut?: Readonly<Record<keyof GoingOut, Uint16Array>>;
  readonly greenSpacePct?: Uint8Array;
  readonly stringTable: readonly string[];
}

/** Say which optional files a snapshot has. */
const SNAPSHOT_FLAGS = [
  "hasCycles",
  "hasDrives",
  "hasBuses",
  "hasCrime",
  "hasNeighbourhood",
] as const;
type SnapshotFlag = (typeof SNAPSHOT_FLAGS)[number];

export interface SnapshotManifest
  extends Readonly<Partial<Record<SnapshotFlag, boolean>>> {
  readonly schemaVersion: 1;
  readonly snapshotId: string;
  readonly builtAtUtc: string;
  readonly modes: readonly string[];
  readonly coverageNote: string;
  readonly stations: number;
  readonly hexes: number;
  readonly delayProfiles: number;
  /** SHA-256 of places.bin in hexadecimal, if the snapshot has one. */
  readonly placesSha256?: string;
  /** Whether the snapshot has timetable_late.bin. */
  readonly hasLateTrains?: boolean;
  readonly rentTrends?: ReadonlyMap<string, RentTrend>;
  /** H3 cell of each rail station, in the order of the walk table. */
  readonly stationAreas?: readonly string[];
  /** Files that also have a compact copy, by the original's name. */
  readonly compactFiles?: Readonly<Record<string, CompactFile>>;
  readonly sources?: Readonly<Record<string, string>>;
}

export interface RemoteBusSnapshotBundle {
  readonly timetableBytes: Uint8Array;
  readonly walksBytes: Uint8Array;
  readonly timetable: TimetableHeader;
  readonly walks: H3WalkSnapshot;
}

export interface LoadRemoteSnapshotsOptions {
  readonly optionalCrimeTimeoutMs?: number;
  readonly optionalNeighbourhoodTimeoutMs?: number;
}

export interface RemoteSnapshotBundle {
  readonly timetableBytes: Uint8Array;
  readonly delaysBytes: Uint8Array;
  readonly walksBytes: Uint8Array;
  readonly rentsBytes: Uint8Array;
  readonly cyclesBytes?: Uint8Array;
  readonly timetable: TimetableHeader;
  readonly delays: DelaysHeader;
  readonly walks: H3WalkSnapshot;
  readonly cycles?: H3WalkSnapshot;
  readonly rents: RentSnapshot;
  readonly crime?: CrimeSnapshot;
  readonly neighbourhood?: NeighbourhoodSnapshot;
  readonly neighbourhoodBytes?: Uint8Array;
  readonly manifest?: SnapshotManifest;
  /** This data with the cycling, crime and neighbourhood files, if on their way. */
  readonly complete?: Promise<RemoteSnapshotBundle>;
}

function toBytes(buffer: ArrayBuffer | Uint8Array): Uint8Array {
  return buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
}

function decodeMagic(bytes: Uint8Array): string {
  return String.fromCharCode(
    bytes[0] ?? 0,
    bytes[1] ?? 0,
    bytes[2] ?? 0,
    bytes[3] ?? 0,
  );
}

export function formatH3Index(value: bigint): string {
  return value.toString(16).padStart(15, "0");
}

// H3 pentagon base cells (12 of the 122 base cells).
const H3_PENTAGON_BASE_CELLS = new Uint8Array(122);
for (const cell of [4, 14, 24, 38, 49, 58, 63, 72, 83, 97, 107, 117]) {
  H3_PENTAGON_BASE_CELLS[cell] = 1;
}

/**
 * Validate an H3 resolution-9 cell from its little-endian 32-bit halves
 * without allocating strings or calling into h3-js.
 */
export function isValidRes9H3(lo: number, hi: number): boolean {
  // Bit 63: reserved (0), bits 62..59: mode (1), bits 58..56: reserved (0),
  // bits 55..52: resolution (9) -> top 12 bits must equal 0x089.
  if (hi >>> 20 !== 0x089) return false;
  // Unused digits 10..15 (bits 17..0) must all be 7 (0x3ffff).
  if ((lo & 0x3ffff) !== 0x3ffff) return false;
  const baseCell = (hi >>> 13) & 0x7f;
  if (baseCell > 121) return false;
  // Active digits 1..9 occupy bits 44..18 (27 bits); none may be 7 (0b111).
  const digits = ((hi & 0x1fff) << 14) | (lo >>> 18);
  if ((digits & (digits >>> 1) & (digits >>> 2) & 0x1249249) !== 0) {
    return false;
  }
  if (H3_PENTAGON_BASE_CELLS[baseCell]) {
    // Pentagon cells omit the K-axis (digit 1) at the first non-zero digit.
    for (let shift = 24; shift >= 0; shift -= 3) {
      const digit = (digits >>> shift) & 7;
      if (digit !== 0) return digit !== 1;
    }
  }
  return true;
}

const snapshotH3U64 = new WeakMap<object, BigUint64Array>();

/** Return the strictly ascending u64 H3 cells parsed from a binary snapshot. */
export function getSnapshotH3U64(snapshot: object): BigUint64Array | undefined {
  return snapshotH3U64.get(snapshot);
}

/** Associate a strictly ascending u64 H3 array with a snapshot view. */
export function setSnapshotH3U64(
  snapshot: object,
  h3U64: BigUint64Array,
): void {
  snapshotH3U64.set(snapshot, h3U64);
}

function parseCommonPrefix(
  bytes: Uint8Array,
  expectedMagic: SnapshotMagic,
  minHeaderBytes: number,
  supportedVersions: readonly number[] = [SNAPSHOT_FORMAT_VERSION],
): { view: DataView; version: number; flags: number } {
  if (bytes.byteLength < minHeaderBytes) {
    throw new Error(
      `${expectedMagic} buffer too short: expected at least ${minHeaderBytes} bytes, got ${bytes.byteLength}.`,
    );
  }

  const magicStr = decodeMagic(bytes);
  if (magicStr !== expectedMagic) {
    throw new Error(
      `Snapshot magic mismatch: expected "${expectedMagic}", got "${magicStr}".`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (!supportedVersions.includes(version)) {
    const expectedLabel =
      supportedVersions.length === 1
        ? `${supportedVersions[0]}`
        : supportedVersions.join(" or ");
    throw new Error(
      `Unsupported ${expectedMagic} snapshot version: expected ${expectedLabel}, got ${version}.`,
    );
  }

  const flags = view.getUint16(6, true);
  if (flags !== 0) {
    throw new Error(
      `Unsupported ${expectedMagic} snapshot flags: expected 0, got ${flags}.`,
    );
  }

  return { view, version, flags };
}

function readUint16Column(
  view: DataView,
  byteOffset: number,
  count: number,
): Uint16Array {
  const out = new Uint16Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getUint16(byteOffset + i * 2, true);
  }
  return out;
}

/**
 * Parse and validate the 36-byte LCMT (timetable.bin) v1 binary header.
 */
export function parseTimetableHeader(
  buffer: ArrayBuffer | Uint8Array,
): TimetableHeader {
  const bytes = toBytes(buffer);
  const { view, version, flags } = parseCommonPrefix(
    bytes,
    "LCMT",
    LCMT_HEADER_BYTES,
  );

  return {
    magic: "LCMT",
    version,
    flags,
    numStops: view.getUint32(8, true),
    numRoutes: view.getUint32(12, true),
    numTrips: view.getUint32(16, true),
    numRouteStops: view.getUint32(20, true),
    numStopTimes: view.getUint32(24, true),
    numTransfers: view.getUint32(28, true),
    numStopRoutes: view.getUint32(32, true),
  };
}

/**
 * Parse and validate the 12-byte LCMD (delays.bin) v1 header and exact length.
 */
export function parseDelaysHeader(
  buffer: ArrayBuffer | Uint8Array,
): DelaysHeader {
  const bytes = toBytes(buffer);
  const { view, version, flags } = parseCommonPrefix(
    bytes,
    "LCMD",
    LCMD_HEADER_BYTES,
  );

  const numProfiles = view.getUint32(8, true);
  const expectedLength = LCMD_HEADER_BYTES + LCMD_PROFILE_BYTES * numProfiles;
  if (bytes.byteLength !== expectedLength) {
    throw new Error(
      `LCMD byte length mismatch: expected ${expectedLength} bytes for ${numProfiles} profiles, got ${bytes.byteLength}.`,
    );
  }

  return {
    magic: "LCMD",
    version,
    flags,
    numProfiles,
  };
}

/**
 * Parse and validate an LCMW (h3_walks.bin) v1 columnar CSR binary snapshot.
 */
export function parseH3WalksBinary(
  buffer: ArrayBuffer | Uint8Array,
): H3WalkSnapshot {
  const bytes = toBytes(buffer);
  const { view, version, flags } = parseCommonPrefix(
    bytes,
    "LCMW",
    LCMW_HEADER_BYTES,
  );

  const numHexes = view.getUint32(8, true);
  const numStations = view.getUint32(12, true);
  const numEdges = view.getUint32(16, true);

  if (numHexes > LCMW_MAX_HEXES) {
    throw new Error(
      `LCMW num_hexes exceeds u16 index limit (${LCMW_MAX_HEXES}): got ${numHexes}.`,
    );
  }

  const expectedLength =
    LCMW_HEADER_BYTES + 8 * numHexes + 4 * (numStations + 1) + 3 * numEdges;
  if (bytes.byteLength !== expectedLength) {
    throw new Error(
      `LCMW byte length mismatch: expected ${expectedLength} bytes, got ${bytes.byteLength}.`,
    );
  }

  const hexH3Indices: string[] = [];
  const hexH3U64 = new BigUint64Array(numHexes);
  let prevH3 = 0n;
  for (let i = 0; i < numHexes; i += 1) {
    const h3Value = view.getBigUint64(LCMW_HEADER_BYTES + i * 8, true);
    if (i > 0 && h3Value <= prevH3) {
      throw new Error(
        `LCMW hex_h3_indices must be strictly ascending at index ${i}.`,
      );
    }
    prevH3 = h3Value;
    hexH3U64[i] = h3Value;
    hexH3Indices.push(formatH3Index(h3Value));
  }

  const offsetsStart = LCMW_HEADER_BYTES + 8 * numHexes;
  const stationEdgeOffsets = new Uint32Array(numStations + 1);
  for (let i = 0; i <= numStations; i += 1) {
    const edgeOffset = view.getUint32(offsetsStart + i * 4, true);
    stationEdgeOffsets[i] = edgeOffset;
    if (i === 0 && edgeOffset !== 0) {
      throw new Error(
        `LCMW station_edge_offsets[0] must be 0, got ${edgeOffset}.`,
      );
    }
    if (i > 0 && edgeOffset < (stationEdgeOffsets[i - 1] ?? 0)) {
      throw new Error(
        `LCMW station_edge_offsets must be monotonically non-decreasing at index ${i}.`,
      );
    }
  }
  const finalOffset = stationEdgeOffsets[numStations] ?? 0;
  if (finalOffset !== numEdges) {
    throw new Error(
      `LCMW station_edge_offsets[${numStations}] must equal num_edges (${numEdges}), got ${finalOffset}.`,
    );
  }

  const edgeHexStart = offsetsStart + 4 * (numStations + 1);
  const edgeHexIds = new Uint16Array(numEdges);
  for (let i = 0; i < numEdges; i += 1) {
    const hexId = view.getUint16(edgeHexStart + i * 2, true);
    if (hexId >= numHexes) {
      throw new Error(
        `LCMW edge_hex_ids[${i}] (${hexId}) out of range for num_hexes (${numHexes}).`,
      );
    }
    edgeHexIds[i] = hexId;
  }

  const edgeWalkStart = edgeHexStart + 2 * numEdges;
  const edgeWalkMins = new Uint8Array(numEdges);
  for (let i = 0; i < numEdges; i += 1) {
    const walkMins = view.getUint8(edgeWalkStart + i);
    if (walkMins > LCMW_MAX_WALK_MINS) {
      throw new Error(
        `LCMW edge_walk_mins[${i}] (${walkMins}) exceeds maximum ${LCMW_MAX_WALK_MINS}.`,
      );
    }
    edgeWalkMins[i] = walkMins;
  }

  const snapshot: H3WalkSnapshot = {
    header: {
      magic: "LCMW",
      version,
      flags,
      numHexes,
      numStations,
      numEdges,
    },
    hexH3Indices,
    stationEdgeOffsets,
    edgeHexIds,
    edgeWalkMins,
  };
  snapshotH3U64.set(snapshot, hexH3U64);
  return snapshot;
}

/**
 * Parse and validate an LCMR (rents.bin) v1, v2, or v3 columnar binary snapshot.
 */
export function parseRentsBinary(
  buffer: ArrayBuffer | Uint8Array,
): RentSnapshot {
  const bytes = toBytes(buffer);
  const { view, version, flags } = parseCommonPrefix(
    bytes,
    "LCMR",
    LCMR_HEADER_BYTES,
    [LCMR_VERSION_V1, LCMR_VERSION_V2, LCMR_VERSION_V3],
  );

  const numHexes = view.getUint32(8, true);
  const bytesPerHex =
    version === LCMR_VERSION_V3
      ? 22
      : version === LCMR_VERSION_V2
        ? 18
        : 12;
  const expectedLength = LCMR_HEADER_BYTES + bytesPerHex * numHexes;
  if (bytes.byteLength !== expectedLength) {
    throw new Error(
      `LCMR v${version} byte length mismatch: expected ${expectedLength} bytes for ${numHexes} hexes, got ${bytes.byteLength}.`,
    );
  }

  const hexH3Indices: string[] = [];
  const hexH3U64 = new BigUint64Array(numHexes);
  let prevH3 = 0n;
  for (let i = 0; i < numHexes; i += 1) {
    const h3Value = view.getBigUint64(LCMR_HEADER_BYTES + i * 8, true);
    if (i > 0 && h3Value <= prevH3) {
      throw new Error(
        `LCMR hex_h3_indices must be strictly ascending at index ${i}.`,
      );
    }
    prevH3 = h3Value;
    hexH3U64[i] = h3Value;
    hexH3Indices.push(formatH3Index(h3Value));
  }

  let offset = LCMR_HEADER_BYTES + 8 * numHexes;
  const medianRentGbp = readUint16Column(view, offset, numHexes);
  offset += 2 * numHexes;

  let medianRent1BedGbp: Uint16Array;
  let medianRent2BedGbp: Uint16Array;
  let medianRent3BedGbp: Uint16Array;
  if (version >= LCMR_VERSION_V2) {
    medianRent1BedGbp = readUint16Column(view, offset, numHexes);
    offset += 2 * numHexes;
    medianRent2BedGbp = readUint16Column(view, offset, numHexes);
    offset += 2 * numHexes;
    medianRent3BedGbp = readUint16Column(view, offset, numHexes);
    offset += 2 * numHexes;
  } else {
    medianRent1BedGbp = new Uint16Array(numHexes);
    medianRent2BedGbp = new Uint16Array(numHexes);
    medianRent3BedGbp = new Uint16Array(numHexes);
  }

  const medianPriceKGbp = readUint16Column(view, offset, numHexes);
  offset += 2 * numHexes;

  let priceSalesCount: Uint16Array;
  let lastSoldDays: Uint16Array;
  if (version === LCMR_VERSION_V3) {
    priceSalesCount = readUint16Column(view, offset, numHexes);
    offset += 2 * numHexes;
    lastSoldDays = readUint16Column(view, offset, numHexes);
  } else {
    priceSalesCount = new Uint16Array(numHexes);
    lastSoldDays = new Uint16Array(numHexes);
  }

  const snapshot: RentSnapshot = {
    header: {
      magic: "LCMR",
      version,
      flags,
      numHexes,
    },
    hexH3Indices,
    medianRentGbp,
    medianRent1BedGbp,
    medianRent2BedGbp,
    medianRent3BedGbp,
    medianPriceKGbp,
    priceSalesCount,
    lastSoldDays,
  };
  snapshotH3U64.set(snapshot, hexH3U64);
  return snapshot;
}

/**
 * Parse and validate an LCMC (crime.bin) v1 columnar binary snapshot.
 */
export function parseCrimeBinary(
  buffer: ArrayBuffer | Uint8Array,
): CrimeSnapshot {
  const bytes = toBytes(buffer);
  const { view, version, flags } = parseCommonPrefix(
    bytes,
    "LCMC",
    LCMC_HEADER_BYTES,
    [LCMC_VERSION_V1],
  );

  const numHexes = view.getUint32(8, true);
  if (numHexes > LCMW_MAX_HEXES) {
    throw new Error(
      `LCMC num_hexes exceeds u16 index limit (${LCMW_MAX_HEXES}): got ${numHexes}.`,
    );
  }

  const monthsCovered = view.getUint16(12, true);
  const latestYearMonth = view.getUint16(14, true);
  if (numHexes > 0 && monthsCovered < 1) {
    throw new Error(
      `LCMC months_covered must be >= 1 when num_hexes > 0, got ${monthsCovered}.`,
    );
  }
  if (
    (numHexes > 0 && latestYearMonth === 0) ||
    (latestYearMonth !== 0 &&
      (latestYearMonth < LCMC_MIN_YEAR_MONTH ||
        latestYearMonth > LCMC_MAX_YEAR_MONTH))
  ) {
    throw new Error(
      `LCMC latest_year_month (${latestYearMonth}) out of range [${LCMC_MIN_YEAR_MONTH}, ${LCMC_MAX_YEAR_MONTH}]${numHexes === 0 ? " (or 0 when num_hexes == 0)" : " when num_hexes > 0"}.`,
    );
  }

  const expectedLength = LCMC_HEADER_BYTES + LCMC_BYTES_PER_HEX * numHexes;
  if (bytes.byteLength !== expectedLength) {
    throw new Error(
      `LCMC v${version} byte length mismatch: expected ${expectedLength} bytes for ${numHexes} hexes, got ${bytes.byteLength}.`,
    );
  }

  const hexH3Indices: string[] = [];
  const hexH3U64 = new BigUint64Array(numHexes);
  let prevH3 = 0n;
  for (let i = 0; i < numHexes; i += 1) {
    const cellOffset = LCMC_HEADER_BYTES + i * 8;
    const h3Value = view.getBigUint64(cellOffset, true);
    if (i > 0 && h3Value <= prevH3) {
      throw new Error(
        `LCMC hex_h3_indices must be strictly ascending at index ${i}.`,
      );
    }
    if (
      !isValidRes9H3(
        view.getUint32(cellOffset, true),
        view.getUint32(cellOffset + 4, true),
      )
    ) {
      throw new Error(
        `LCMC hex_h3_indices[${i}] (${formatH3Index(h3Value)}) is not a valid H3 resolution-9 cell.`,
      );
    }
    prevH3 = h3Value;
    hexH3U64[i] = h3Value;
    hexH3Indices.push(formatH3Index(h3Value));
  }

  let offset = LCMC_HEADER_BYTES + 8 * numHexes;
  const residentialRateX10 = readUint16Column(view, offset, numHexes);
  offset += 2 * numHexes;
  const totalRateX10 = readUint16Column(view, offset, numHexes);
  offset += 2 * numHexes;
  const violenceRateX10 = readUint16Column(view, offset, numHexes);
  offset += 2 * numHexes;
  const asbOrderRateX10 = readUint16Column(view, offset, numHexes);
  offset += 2 * numHexes;
  const burglaryRobberyRateX10 = readUint16Column(view, offset, numHexes);
  offset += 2 * numHexes;
  const vehicleRateX10 = readUint16Column(view, offset, numHexes);
  offset += 2 * numHexes;

  const percentileRank = new Uint8Array(numHexes);
  for (let i = 0; i < numHexes; i += 1) {
    const rank = view.getUint8(offset + i);
    if (rank > 100) {
      throw new Error(
        `LCMC percentile_rank[${i}] (${rank}) exceeds maximum 100.`,
      );
    }
    percentileRank[i] = rank;
  }
  offset += numHexes;

  const hexFlags = new Uint8Array(numHexes);
  for (let i = 0; i < numHexes; i += 1) {
    const flag = view.getUint8(offset + i);
    if ((flag & ~CRIME_FLAG_HIGH_FOOTFALL) !== 0) {
      throw new Error(
        `LCMC hex_flags[${i}] (${flag}) contains unknown flag bits.`,
      );
    }
    hexFlags[i] = flag;
  }

  const snapshot: CrimeSnapshot = {
    header: {
      magic: "LCMC",
      version,
      flags,
      numHexes,
      monthsCovered,
      latestYearMonth,
    },
    hexH3Indices,
    residentialRateX10,
    totalRateX10,
    violenceRateX10,
    asbOrderRateX10,
    burglaryRobberyRateX10,
    vehicleRateX10,
    percentileRank,
    hexFlags,
  };
  snapshotH3U64.set(snapshot, hexH3U64);
  return snapshot;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const minLen = Math.min(a.byteLength, b.byteLength);
  for (let i = 0; i < minLen; i += 1) {
    const diff = a[i]! - b[i]!;
    if (diff !== 0) {
      return diff;
    }
  }
  return a.byteLength - b.byteLength;
}

/**
 * Parse and validate an LCMN (neighbourhood.bin) v1 to v8 columnar binary snapshot.
 */
export function parseNeighbourhoodBinary(
  buffer: ArrayBuffer | Uint8Array,
): NeighbourhoodSnapshot {
  const bytes = toBytes(buffer);
  const { view, version, flags } = parseCommonPrefix(
    bytes,
    "LCMN",
    LCMN_HEADER_BYTES,
    [...LCMN_BYTES_PER_HEX.keys()],
  );

  const numHexes = view.getUint32(8, true);
  if (numHexes > LCMW_MAX_HEXES) {
    throw new Error(
      `LCMN num_hexes exceeds u16 index limit (${LCMW_MAX_HEXES}): got ${numHexes}.`,
    );
  }

  const stringTableBytes = view.getUint32(12, true);
  if (stringTableBytes < 2) {
    throw new Error(
      `LCMN string_table_bytes must be >= 2, got ${stringTableBytes}.`,
    );
  }

  const bytesPerHex = LCMN_BYTES_PER_HEX.get(version)!;
  const expectedLength =
    LCMN_HEADER_BYTES + bytesPerHex * numHexes + stringTableBytes;
  if (bytes.byteLength !== expectedLength) {
    throw new Error(
      `LCMN v${version} byte length mismatch: expected ${expectedLength} bytes for ${numHexes} hexes, got ${bytes.byteLength}.`,
    );
  }

  const hexH3Indices: string[] = [];
  const hexH3U64 = new BigUint64Array(numHexes);
  let prevH3 = 0n;
  for (let i = 0; i < numHexes; i += 1) {
    const cellOffset = LCMN_HEADER_BYTES + i * 8;
    const h3Value = view.getBigUint64(cellOffset, true);
    if (i > 0 && h3Value <= prevH3) {
      throw new Error(
        `LCMN hex_h3_indices must be strictly ascending at index ${i}.`,
      );
    }
    if (
      !isValidRes9H3(
        view.getUint32(cellOffset, true),
        view.getUint32(cellOffset + 4, true),
      )
    ) {
      throw new Error(
        `LCMN hex_h3_indices[${i}] (${formatH3Index(h3Value)}) is not a valid H3 resolution-9 cell.`,
      );
    }
    prevH3 = h3Value;
    hexH3U64[i] = h3Value;
    hexH3Indices.push(formatH3Index(h3Value));
  }

  let offset = LCMN_HEADER_BYTES + 8 * numHexes;
  const boroughNameIdx = readUint16Column(view, offset, numHexes);
  offset += 2 * numHexes;
  const outcodeIdx = readUint16Column(view, offset, numHexes);
  offset += 2 * numHexes;
  const councilTaxBandDGbp = readUint16Column(view, offset, numHexes);
  offset += 2 * numHexes;

  const parkWalkMins = bytes.slice(offset, offset + numHexes);
  offset += numHexes;
  const supermarketWalkMins = bytes.slice(offset, offset + numHexes);
  offset += numHexes;
  const gymWalkMins = bytes.slice(offset, offset + numHexes);
  offset += numHexes;

  const gigabitPct = new Uint8Array(numHexes);
  for (let i = 0; i < numHexes; i += 1) {
    const pct = view.getUint8(offset + i);
    if (pct > 100 && pct !== NEIGHBOURHOOD_NO_DATA_U8) {
      throw new Error(
        `LCMN gigabit_pct[${i}] (${pct}) must be 0..=100 or ${NEIGHBOURHOOD_NO_DATA_U8}.`,
      );
    }
    gigabitPct[i] = pct;
  }
  offset += numHexes;

  const medianDownloadMbps = readUint16Column(view, offset, numHexes);
  offset += 2 * numHexes;
  const no2Ugm3X10 = readUint16Column(view, offset, numHexes);
  offset += 2 * numHexes;
  const pm25Ugm3X10 = readUint16Column(view, offset, numHexes);
  offset += 2 * numHexes;

  let schoolWalkMins: Uint8Array | undefined;
  let gpWalkMins: Uint8Array | undefined;
  let hospitalWalkMins: Uint8Array | undefined;
  if (version >= LCMN_VERSION_V2) {
    schoolWalkMins = bytes.slice(offset, offset + numHexes);
    offset += numHexes;
    gpWalkMins = bytes.slice(offset, offset + numHexes);
    offset += numHexes;
    hospitalWalkMins = bytes.slice(offset, offset + numHexes);
    offset += numHexes;
  }
  let schoolOptionWalkMins: Record<SchoolColumnV3, Uint8Array> | undefined;
  if (version >= LCMN_VERSION_V3) {
    schoolOptionWalkMins = Object.fromEntries(
      LCMN_V3_SCHOOL_COLUMNS.map((column, index) => [
        column,
        bytes.slice(offset + index * numHexes, offset + (index + 1) * numHexes),
      ]),
    ) as Record<SchoolColumnV3, Uint8Array>;
    offset += LCMN_V3_SCHOOL_COLUMNS.length * numHexes;
  }
  let noiseDb: Uint8Array | undefined;
  let floodPct: Uint8Array | undefined;
  if (version >= LCMN_VERSION_V4) {
    noiseDb = bytes.slice(offset, offset + numHexes);
    offset += numHexes;
    floodPct = bytes.slice(offset, offset + numHexes);
    offset += numHexes;
    if (floodPct.some((pct) => pct > 100 && pct !== NEIGHBOURHOOD_NO_DATA_U8)) {
      throw new Error(
        `LCMN flood_pct must be 0..=100 or ${NEIGHBOURHOOD_NO_DATA_U8}.`,
      );
    }
  }

  let convenienceWalkMins: Uint8Array | undefined;
  if (version >= LCMN_VERSION_V5) {
    convenienceWalkMins = bytes.slice(offset, offset + numHexes);
    offset += numHexes;
  }

  let broadband100Pct: Uint8Array | undefined;
  let broadband30Pct: Uint8Array | undefined;
  if (version >= LCMN_VERSION_V6) {
    const bothPcts = bytes.subarray(offset, offset + 2 * numHexes);
    if (bothPcts.some((pct) => pct > 100 && pct !== NEIGHBOURHOOD_NO_DATA_U8)) {
      throw new Error(
        `LCMN broadband percentages must be 0..=100 or ${NEIGHBOURHOOD_NO_DATA_U8}.`,
      );
    }
    broadband100Pct = bothPcts.slice(0, numHexes);
    broadband30Pct = bothPcts.slice(numHexes);
    offset += 2 * numHexes;
  }

  let goingOut: NeighbourhoodSnapshot["goingOut"];
  if (version >= LCMN_VERSION_V7) {
    goingOut = {
      pubs: readUint16Column(view, offset, numHexes),
      restaurants: readUint16Column(view, offset + 2 * numHexes, numHexes),
      cafes: readUint16Column(view, offset + 4 * numHexes, numHexes),
    };
    offset += 6 * numHexes;
  }

  let greenSpacePct: Uint8Array | undefined;
  if (version >= LCMN_VERSION_V8) {
    greenSpacePct = bytes.slice(offset, offset + numHexes);
    offset += numHexes;
    if (
      greenSpacePct.some((pct) => pct > 100 && pct !== NEIGHBOURHOOD_NO_DATA_U8)
    ) {
      throw new Error(
        `LCMN green_space_pct must be 0..=100 or ${NEIGHBOURHOOD_NO_DATA_U8}.`,
      );
    }
  }

  const strCount = view.getUint16(offset, true);
  offset += 2;
  if (strCount < 1) {
    throw new Error("LCMN string table count must be >= 1.");
  }

  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const stringTable: string[] = [];
  let prevSlice: Uint8Array | null = null;
  for (let idx = 0; idx < strCount; idx += 1) {
    if (offset >= bytes.byteLength) {
      throw new Error(`Truncated LCMN string table at entry ${idx}.`);
    }
    const byteLen = bytes[offset]!;
    offset += 1;
    if (offset + byteLen > bytes.byteLength) {
      throw new Error(`Truncated LCMN string entry ${idx}.`);
    }
    const slice = bytes.subarray(offset, offset + byteLen);
    let decoded: string;
    try {
      decoded = decoder.decode(slice);
    } catch {
      throw new Error(`Invalid UTF-8 in LCMN string entry ${idx}.`);
    }
    offset += byteLen;
    if (idx === 0) {
      if (decoded !== "") {
        throw new Error(
          `LCMN string_table[0] must be empty, got "${decoded}".`,
        );
      }
    } else if (decoded.length === 0) {
      throw new Error(`LCMN string_table[${idx}] must be non-empty.`);
    } else {
      if (idx > 1 && prevSlice !== null && compareBytes(slice, prevSlice) <= 0) {
        throw new Error(
          `LCMN string table must be unique and sorted at index ${idx}.`,
        );
      }
      prevSlice = slice;
    }
    stringTable.push(decoded);
  }

  if (offset !== bytes.byteLength) {
    throw new Error(
      `LCMN string table has ${bytes.byteLength - offset} trailing bytes.`,
    );
  }

  for (let i = 0; i < numHexes; i += 1) {
    if (boroughNameIdx[i]! >= strCount) {
      throw new Error(
        `LCMN borough_name_idx[${i}] (${boroughNameIdx[i]}) out of range for string table count ${strCount}.`,
      );
    }
    if (outcodeIdx[i]! >= strCount) {
      throw new Error(
        `LCMN outcode_idx[${i}] (${outcodeIdx[i]}) out of range for string table count ${strCount}.`,
      );
    }
  }

  const snapshot: NeighbourhoodSnapshot = {
    header: {
      magic: "LCMN",
      version,
      flags,
      numHexes,
      stringTableBytes,
    },
    hexH3Indices,
    boroughNameIdx,
    outcodeIdx,
    councilTaxBandDGbp,
    parkWalkMins,
    supermarketWalkMins,
    gymWalkMins,
    gigabitPct,
    medianDownloadMbps,
    no2Ugm3X10,
    pm25Ugm3X10,
    ...(schoolWalkMins ? { schoolWalkMins } : {}),
    ...(gpWalkMins ? { gpWalkMins } : {}),
    ...(hospitalWalkMins ? { hospitalWalkMins } : {}),
    ...(schoolOptionWalkMins ? { schoolOptionWalkMins } : {}),
    ...(noiseDb ? { noiseDb } : {}),
    ...(floodPct ? { floodPct } : {}),
    ...(convenienceWalkMins ? { convenienceWalkMins } : {}),
    ...(broadband100Pct ? { broadband100Pct } : {}),
    ...(broadband30Pct ? { broadband30Pct } : {}),
    ...(goingOut ? { goingOut } : {}),
    ...(greenSpacePct ? { greenSpacePct } : {}),
    stringTable,
  };
  snapshotH3U64.set(snapshot, hexH3U64);
  return snapshot;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseNonEmptyString(
  obj: Record<string, unknown>,
  field: string,
): string {
  const value = obj[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(
      `Invalid snapshot manifest: "${field}" must be a non-empty string.`,
    );
  }
  return value.trim();
}

function parseNonNegativeInteger(
  obj: Record<string, unknown>,
  field: string,
): number {
  const value = obj[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `Invalid snapshot manifest: "${field}" must be a non-negative integer.`,
    );
  }
  return value;
}

/**
 * Parse and strictly validate a v1 snapshot manifest.json payload.
 */
export function parseSnapshotManifest(raw: unknown): SnapshotManifest {
  if (!isPlainObject(raw)) {
    throw new Error("Invalid snapshot manifest: expected a JSON object.");
  }

  if (raw.schemaVersion !== SNAPSHOT_MANIFEST_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported snapshot manifest schemaVersion: expected ${SNAPSHOT_MANIFEST_SCHEMA_VERSION}, got ${String(raw.schemaVersion)}.`,
    );
  }

  const snapshotId = parseNonEmptyString(raw, "snapshotId");
  const builtAtUtc = parseNonEmptyString(raw, "builtAtUtc");
  const coverageNote = parseNonEmptyString(raw, "coverageNote");

  if (!Array.isArray(raw.modes)) {
    throw new Error(
      'Invalid snapshot manifest: "modes" must be an array of strings.',
    );
  }
  const modes: string[] = [];
  for (let i = 0; i < raw.modes.length; i += 1) {
    const mode = raw.modes[i];
    if (typeof mode !== "string" || mode.trim().length === 0) {
      throw new Error(
        `Invalid snapshot manifest: "modes[${i}]" must be a non-empty string.`,
      );
    }
    modes.push(mode.trim());
  }

  const stations = parseNonNegativeInteger(raw, "stations");
  const hexes = parseNonNegativeInteger(raw, "hexes");
  const delayProfiles = parseNonNegativeInteger(raw, "delayProfiles");

  const flags: { -readonly [K in SnapshotFlag]?: boolean } = {};
  for (const flag of SNAPSHOT_FLAGS) {
    const value = raw[flag];
    if (value === undefined) continue;
    if (typeof value !== "boolean") {
      throw new Error(
        `Invalid snapshot manifest: "${flag}" must be a boolean.`,
      );
    }
    flags[flag] = value;
  }

  const { placesSha256 } = raw;
  if (
    placesSha256 !== undefined &&
    (typeof placesSha256 !== "string" || !/^[0-9a-f]{64}$/.test(placesSha256))
  ) {
    throw new Error(
      'Invalid snapshot manifest: "placesSha256" must be 64 lowercase hexadecimal characters.',
    );
  }

  let sources: Record<string, string> | undefined;
  if (raw.sources !== undefined) {
    if (!isPlainObject(raw.sources)) {
      throw new Error(
        'Invalid snapshot manifest: "sources" must be an object mapping strings to strings.',
      );
    }
    sources = {};
    for (const [key, value] of Object.entries(raw.sources)) {
      const trimmedKey = key.trim();
      if (
        trimmedKey.length === 0 ||
        typeof value !== "string" ||
        value.trim().length === 0
      ) {
        throw new Error(
          `Invalid snapshot manifest: "sources.${key}" must have a non-empty string key and value.`,
        );
      }
      sources[trimmedKey] = value.trim();
    }
  }

  const rentTrends = parseRentTrends(raw.rentTrends);
  const { compactFiles, stationAreas } = raw;

  return {
    schemaVersion: SNAPSHOT_MANIFEST_SCHEMA_VERSION,
    snapshotId,
    builtAtUtc,
    modes,
    coverageNote,
    stations,
    hexes,
    delayProfiles,
    ...flags,
    ...(placesSha256 !== undefined ? { placesSha256 } : {}),
    ...(raw.hasLateTrains === true ? { hasLateTrains: true } : {}),
    ...(rentTrends ? { rentTrends } : {}),
    ...(Array.isArray(stationAreas) ? { stationAreas } : {}),
    ...(isPlainObject(compactFiles)
      ? { compactFiles: compactFiles as Record<string, CompactFile> }
      : {}),
    ...(sources ? { sources } : {}),
  };
}

function formatManifestDate(builtAtUtc: string): string {
  const trimmed = builtAtUtc.trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    const normalized = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)
      ? trimmed
      : `${trimmed}Z`;
    const parsed = Date.parse(normalized);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString().slice(0, 10);
    }
  }
  return trimmed.replace(/\s+/g, " ");
}

/** Say in the footer how old the data is. */
export function formatSnapshotManifestNotice(
  manifest: SnapshotManifest,
): string {
  return `Data updated ${formatManifestDate(manifest.builtAtUtc)}.`;
}

async function fetchBinaryAsset(
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const response = await (signal
    ? fetchImpl(url, { signal })
    : fetchImpl(url));
  if (!response.ok) {
    throw new Error(
      `Failed to fetch snapshot asset ${url} (HTTP ${response.status}).`,
    );
  }
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Fetch a file's compact copy and restore it, or fetch the original if there
 * is no copy or it isn't from the manifest's snapshot. Throw if neither is.
 */
export async function fetchCompactAsset(
  url: string,
  manifest:
    | SnapshotManifest
    | undefined
    | Promise<SnapshotManifest | undefined>,
  fetchImpl: typeof fetch,
  fetchFile = (file: string) => fetchBinaryAsset(file, fetchImpl),
): Promise<Uint8Array> {
  // Don't wait for the manifest to say whether there is a compact copy.
  const compact = fetchFile(url.replace(/\.bin$/, ".compact.bin")).catch(
    () => undefined,
  );
  const file =
    (await manifest)?.compactFiles?.[url.slice(url.lastIndexOf("/") + 1)];
  // Browsers can't check files on a page served over plain HTTP.
  if (!file || !globalThis.crypto?.subtle) {
    return fetchFile(url);
  }
  const restored = await compact;
  if (restored) {
    restoreCompactBytes(restored, file.steps);
    if ((await sha256Hex(restored)) === file.sha256) return restored;
  }
  const original = await fetchFile(url);
  if ((await sha256Hex(original)) !== file.sha256) {
    throw new Error(`Snapshot asset ${url} doesn't match its manifest.`);
  }
  return original;
}

/** Matches `SNAPSHOT_ID_RE` in etl/src/commute_etl/snapshot.py. */
const SNAPSHOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Point a snapshots/latest base URL at the immutable snapshots/<snapshotId>/
 * directory the ETL publishes beside it, whose files never change, so the
 * browser can keep them across revisits without revalidating. The ETL fills
 * that directory in before it refreshes `latest`, so any manifest read from
 * `latest` names a directory that is already complete. Other base URLs have
 * no such sibling to switch to and come back unchanged.
 */
export function pinnedBaseUrl(
  baseUrl: string,
  snapshotId: string | undefined,
): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (!snapshotId || !SNAPSHOT_ID_RE.test(snapshotId)) return trimmed;
  const lastSlash = trimmed.lastIndexOf("/");
  if (trimmed.slice(lastSlash + 1) !== "latest") return trimmed;
  return `${trimmed.slice(0, lastSlash + 1)}${snapshotId}`;
}

/** Try `load` against the manifest's immutable directory first, then `baseUrl`. */
async function fetchWithPinnedFallback<T>(
  baseUrl: string,
  snapshotId: string | undefined,
  load: (dir: string) => Promise<T>,
): Promise<T> {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const base = pinnedBaseUrl(trimmed, snapshotId);
  if (base === trimmed) return load(trimmed);
  try {
    return await load(base);
  } catch (error) {
    if (error instanceof SnapshotTimeoutError) throw error;
    return load(trimmed);
  }
}

/**
 * Fetch a file from the manifest's own immutable directory when the manifest
 * names one, falling back to the short-cached baseUrl directory. Pruned ids
 * leave their immutable directories behind, and `latest` still holds the same
 * files until the next publish replaces them.
 */
export function fetchPinnedAsset(
  baseUrl: string,
  file: string,
  manifest: SnapshotManifest | undefined,
  fetchImpl: typeof fetch,
  fetchFile?: (url: string) => Promise<Uint8Array>,
): Promise<Uint8Array> {
  return fetchWithPinnedFallback(baseUrl, manifest?.snapshotId, (dir) =>
    fetchCompactAsset(`${dir}/${file}`, manifest, fetchImpl, fetchFile),
  );
}

/**
 * Fetch a file's bytes, pinned or not, without the compact copy, for files
 * the manifest never lists among them. `end` bounds both attempts together.
 */
export function fetchPinnedBinary(
  baseUrl: string,
  file: string,
  manifest: SnapshotManifest | undefined,
  fetchImpl: typeof fetch,
  end: number,
): Promise<Uint8Array> {
  return fetchWithPinnedFallback(baseUrl, manifest?.snapshotId, (dir) =>
    fetchBinaryAssetWithTimeout(
      `${dir}/${file}`,
      fetchImpl,
      end - performance.now(),
    ),
  );
}

async function fetchOptionalManifest(
  url: string,
  fetchImpl: typeof fetch,
): Promise<SnapshotManifest | undefined> {
  // Missing or malformed manifest metadata must not block loading binary snapshots.
  try {
    const response = await fetchImpl(url);
    if (!response.ok) {
      return undefined;
    }
    const raw: unknown = await response.json();
    return parseSnapshotManifest(raw);
  } catch {
    return undefined;
  }
}

/** Times to stations by one way of getting there. */
export interface AccessTable {
  readonly bytes: Uint8Array;
  readonly snapshot: H3WalkSnapshot;
}

async function fetchAccessTable(
  baseUrl: string,
  file: string,
  manifest: SnapshotManifest | undefined,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<AccessTable> {
  // Both copies share one time limit, as people and other files wait for them.
  const end = performance.now() + timeoutMs;
  const bytes = await fetchPinnedAsset(
    baseUrl,
    file,
    manifest,
    fetchImpl,
    (url) => fetchBinaryAssetWithTimeout(url, fetchImpl, end - performance.now()),
  );
  return { bytes, snapshot: parseH3WalksBinary(bytes) };
}

/** Download the drive times. Throw if that fails or takes too long. */
export function loadRemoteDrives(
  baseUrl: string,
  manifest?: SnapshotManifest,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = DRIVES_TIMEOUT_MS,
): Promise<AccessTable> {
  return fetchAccessTable(
    baseUrl,
    "h3_drives.bin",
    manifest,
    fetchImpl,
    timeoutMs,
  );
}

class SnapshotTimeoutError extends Error {}

export async function fetchBinaryAssetWithTimeout(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<Uint8Array> {
  if (timeoutMs <= 0) {
    throw new SnapshotTimeoutError(
      `Timed out fetching snapshot asset ${url}.`,
    );
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new SnapshotTimeoutError(
          `Timed out fetching snapshot asset ${url} after ${timeoutMs} ms.`,
        ),
      );
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      fetchBinaryAsset(url, fetchImpl, controller.signal),
      timeoutPromise,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function fetchOptionalCrime(
  baseUrl: string,
  manifest: SnapshotManifest | undefined,
  fetchImpl: typeof fetch,
  timeoutMs: number = DEFAULT_OPTIONAL_CRIME_TIMEOUT_MS,
): Promise<CrimeSnapshot | undefined> {
  // Missing, malformed, or stalled crime tables must never block core snapshots.
  try {
    const bytes = await fetchPinnedBinary(
      baseUrl,
      "crime.bin",
      manifest,
      fetchImpl,
      performance.now() + timeoutMs,
    );
    return parseCrimeBinary(bytes);
  } catch {
    return undefined;
  }
}

async function fetchOptionalNeighbourhood(
  baseUrl: string,
  manifest: SnapshotManifest | undefined,
  fetchImpl: typeof fetch,
  timeoutMs: number = DEFAULT_OPTIONAL_NEIGHBOURHOOD_TIMEOUT_MS,
): Promise<{ bytes: Uint8Array; snapshot: NeighbourhoodSnapshot } | undefined> {
  // Missing, malformed, or stalled neighbourhood tables must never block core snapshots.
  try {
    const bytes = await fetchPinnedBinary(
      baseUrl,
      "neighbourhood.bin",
      manifest,
      fetchImpl,
      performance.now() + timeoutMs,
    );
    return { bytes, snapshot: parseNeighbourhoodBinary(bytes) };
  } catch {
    return undefined;
  }
}

/**
 * Load and validate the four binary snapshot files (v1 timetable/delays/walks,
 * v1, v2, or v3 rents), optional manifest.json, optional h3_cycles.bin,
 * optional crime.bin, and optional neighbourhood.bin from an R2 base URL. The
 * last three can follow in `complete`, as the first map doesn't show them.
 */
export async function loadRemoteSnapshots(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  options?: LoadRemoteSnapshotsOptions,
): Promise<RemoteSnapshotBundle> {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const optionalCrimeTimeoutMs =
    options?.optionalCrimeTimeoutMs ?? DEFAULT_OPTIONAL_CRIME_TIMEOUT_MS;
  const optionalNeighbourhoodTimeoutMs =
    options?.optionalNeighbourhoodTimeoutMs ??
    DEFAULT_OPTIONAL_NEIGHBOURHOOD_TIMEOUT_MS;
  const manifestPromise = fetchOptionalManifest(
    `${trimmed}/manifest.json`,
    fetchImpl,
  );
  const fetchFiles = (
    base: string,
    manifestForHash:
      | SnapshotManifest
      | undefined
      | Promise<SnapshotManifest | undefined>,
  ) =>
    Promise.all([
      fetchCompactAsset(`${base}/timetable.bin`, manifestForHash, fetchImpl),
      // Trips refer to delay profiles by position, so check these together.
      fetchCompactAsset(`${base}/delays.bin`, manifestForHash, fetchImpl),
      fetchCompactAsset(`${base}/h3_walks.bin`, manifestForHash, fetchImpl),
      // The manifest never lists rents.bin among its compact copies.
      fetchBinaryAsset(`${base}/rents.bin`, fetchImpl),
    ]);
  // R2 serves each publish's own snapshots/<snapshotId>/ directory with
  // immutable cache headers, so on a revisit the browser reloads those copies
  // from its cache without revalidating them, and one visit can never mix
  // files from either side of a publish.
  const isLatestAlias =
    trimmed.slice(trimmed.lastIndexOf("/") + 1) === "latest";
  let manifest: SnapshotManifest | undefined;
  let files: [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  if (!isLatestAlias) {
    // Base URLs that are not the `latest` alias have no immutable sibling
    // directory, so fetch all four alongside the manifest as before.
    [files, manifest] = await Promise.all([
      fetchFiles(trimmed, manifestPromise),
      manifestPromise,
    ]);
  } else {
    manifest = await manifestPromise;
    files = await fetchWithPinnedFallback(
      trimmed,
      manifest?.snapshotId,
      (dir) => fetchFiles(dir, manifest),
    );
  }
  const [timetableBytes, delaysBytes, walksBytes, rentsBytes] = files;

  const timetable = parseTimetableHeader(timetableBytes);
  const delays = parseDelaysHeader(delaysBytes);
  const walks = parseH3WalksBinary(walksBytes);
  const rents = parseRentsBinary(rentsBytes);
  // During a refresh the manifest can be older than the walks. Ignore its list
  // if a station was added or removed, as every later one would be misplaced.
  const stationAreas =
    manifest?.stationAreas?.length === walks.header.numStations
      ? manifest.stationAreas
      : undefined;

  const core: RemoteSnapshotBundle = {
    timetableBytes,
    delaysBytes,
    walksBytes,
    rentsBytes,
    timetable,
    delays,
    walks,
    rents,
    ...(manifest ? { manifest: { ...manifest, stationAreas } } : {}),
  };
  const loadExtras = async (): Promise<RemoteSnapshotBundle> => {
    const [cycles, crime, neighbourhood] = await Promise.all([
      manifest?.hasCycles
        ? // Without usable cycling times, carry on with walking only.
          fetchAccessTable(
            trimmed,
            "h3_cycles.bin",
            manifest,
            fetchImpl,
            OPTIONAL_CYCLES_TIMEOUT_MS,
          ).catch(() => undefined)
        : undefined,
      manifest?.hasCrime
        ? fetchOptionalCrime(
            trimmed,
            manifest,
            fetchImpl,
            optionalCrimeTimeoutMs,
          )
        : undefined,
      manifest?.hasNeighbourhood
        ? fetchOptionalNeighbourhood(
            trimmed,
            manifest,
            fetchImpl,
            optionalNeighbourhoodTimeoutMs,
          )
        : undefined,
    ]);
    return {
      ...core,
      ...(cycles
        ? { cyclesBytes: cycles.bytes, cycles: cycles.snapshot }
        : {}),
      ...(crime ? { crime } : {}),
      ...(neighbourhood
        ? {
            neighbourhood: neighbourhood.snapshot,
            neighbourhoodBytes: neighbourhood.bytes,
          }
        : {}),
    };
  };
  // Start these only now, so that they don't slow the files above. Without a
  // list of station areas, cycling times help to place the stations.
  return stationAreas &&
    (manifest?.hasCycles || manifest?.hasCrime || manifest?.hasNeighbourhood)
    ? { ...core, complete: loadExtras() }
    : loadExtras();
}

/**
 * Load and validate the optional combined rail+bus timetable and walk binaries
 * (timetable_buses.bin and h3_walks_buses.bin) in parallel.
 */
export async function loadRemoteBusSnapshots(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  manifest?: SnapshotManifest,
): Promise<RemoteBusSnapshotBundle> {
  // Load from the manifest's own immutable copies when it names them.
  const [timetableBytes, walksBytes] = await Promise.all([
    fetchPinnedAsset(baseUrl, "timetable_buses.bin", manifest, fetchImpl),
    fetchPinnedAsset(baseUrl, "h3_walks_buses.bin", manifest, fetchImpl),
  ]);

  const timetable = parseTimetableHeader(timetableBytes);
  const walks = parseH3WalksBinary(walksBytes);
  if (walks.header.numStations > timetable.numStops) {
    throw new Error(
      `Bus walks station count (${walks.header.numStations}) exceeds bus timetable stop count (${timetable.numStops}).`,
    );
  }

  return {
    timetableBytes,
    walksBytes,
    timetable,
    walks,
  };
}
