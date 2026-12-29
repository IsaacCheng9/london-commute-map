import { getResolution, isValidCell } from "h3-js";

export type SnapshotMagic = "LCMT" | "LCMD" | "LCMW" | "LCMR" | "LCMC";

export const SNAPSHOT_FORMAT_VERSION = 1;
export const LCMR_VERSION_V1 = 1;
export const LCMR_VERSION_V2 = 2;
export const LCMR_VERSION_V3 = 3;
export const LCMC_VERSION_V1 = 1;
export const SNAPSHOT_MANIFEST_SCHEMA_VERSION = 1;
export const LCMT_HEADER_BYTES = 36;
export const LCMD_HEADER_BYTES = 12;
export const LCMD_PROFILE_BYTES = 20;
export const LCMW_HEADER_BYTES = 20;
export const LCMW_MAX_HEXES = 65535;
export const LCMW_MAX_WALK_MINS = 30;
export const LCMR_HEADER_BYTES = 12;
export const LCMC_HEADER_BYTES = 16;
export const LCMC_BYTES_PER_HEX = 22;
export const LCMC_MIN_YEAR_MONTH = 2000 * 12;
export const LCMC_MAX_YEAR_MONTH = 2999 * 12 + 11;
export const CRIME_FLAG_HIGH_FOOTFALL = 1;
export const DEFAULT_OPTIONAL_CRIME_TIMEOUT_MS = 8000;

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

export interface SnapshotManifest {
  readonly schemaVersion: 1;
  readonly snapshotId: string;
  readonly builtAtUtc: string;
  readonly modes: readonly string[];
  readonly coverageNote: string;
  readonly stations: number;
  readonly hexes: number;
  readonly delayProfiles: number;
  readonly hasCycles?: boolean;
  readonly hasBuses?: boolean;
  readonly hasCrime?: boolean;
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
  readonly manifest?: SnapshotManifest;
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
  let prevH3 = 0n;
  for (let i = 0; i < numHexes; i += 1) {
    const h3Value = view.getBigUint64(LCMW_HEADER_BYTES + i * 8, true);
    if (i > 0 && h3Value <= prevH3) {
      throw new Error(
        `LCMW hex_h3_indices must be strictly ascending at index ${i}.`,
      );
    }
    prevH3 = h3Value;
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

  return {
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
  let prevH3 = 0n;
  for (let i = 0; i < numHexes; i += 1) {
    const h3Value = view.getBigUint64(LCMR_HEADER_BYTES + i * 8, true);
    if (i > 0 && h3Value <= prevH3) {
      throw new Error(
        `LCMR hex_h3_indices must be strictly ascending at index ${i}.`,
      );
    }
    prevH3 = h3Value;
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

  return {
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
    numHexes > 0 &&
    (latestYearMonth < LCMC_MIN_YEAR_MONTH ||
      latestYearMonth > LCMC_MAX_YEAR_MONTH)
  ) {
    throw new Error(
      `LCMC latest_year_month (${latestYearMonth}) out of range [${LCMC_MIN_YEAR_MONTH}, ${LCMC_MAX_YEAR_MONTH}] when num_hexes > 0.`,
    );
  }

  const expectedLength = LCMC_HEADER_BYTES + LCMC_BYTES_PER_HEX * numHexes;
  if (bytes.byteLength !== expectedLength) {
    throw new Error(
      `LCMC v${version} byte length mismatch: expected ${expectedLength} bytes for ${numHexes} hexes, got ${bytes.byteLength}.`,
    );
  }

  const hexH3Indices: string[] = [];
  let prevH3 = 0n;
  for (let i = 0; i < numHexes; i += 1) {
    const h3Value = view.getBigUint64(LCMC_HEADER_BYTES + i * 8, true);
    if (i > 0 && h3Value <= prevH3) {
      throw new Error(
        `LCMC hex_h3_indices must be strictly ascending at index ${i}.`,
      );
    }
    const h3Index = formatH3Index(h3Value);
    if (!isValidCell(h3Index) || getResolution(h3Index) !== 9) {
      throw new Error(
        `LCMC hex_h3_indices[${i}] (${h3Index}) is not a valid H3 resolution-9 cell.`,
      );
    }
    prevH3 = h3Value;
    hexH3Indices.push(h3Index);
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

  return {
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

  let hasCycles: boolean | undefined;
  if (raw.hasCycles !== undefined) {
    if (typeof raw.hasCycles !== "boolean") {
      throw new Error(
        'Invalid snapshot manifest: "hasCycles" must be a boolean.',
      );
    }
    hasCycles = raw.hasCycles;
  }

  let hasBuses: boolean | undefined;
  if (raw.hasBuses !== undefined) {
    if (typeof raw.hasBuses !== "boolean") {
      throw new Error(
        'Invalid snapshot manifest: "hasBuses" must be a boolean.',
      );
    }
    hasBuses = raw.hasBuses;
  }

  let hasCrime: boolean | undefined;
  if (raw.hasCrime !== undefined) {
    if (typeof raw.hasCrime !== "boolean") {
      throw new Error(
        'Invalid snapshot manifest: "hasCrime" must be a boolean.',
      );
    }
    hasCrime = raw.hasCrime;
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

  return {
    schemaVersion: SNAPSHOT_MANIFEST_SCHEMA_VERSION,
    snapshotId,
    builtAtUtc,
    modes,
    coverageNote,
    stations,
    hexes,
    delayProfiles,
    ...(hasCycles !== undefined ? { hasCycles } : {}),
    ...(hasBuses !== undefined ? { hasBuses } : {}),
    ...(hasCrime !== undefined ? { hasCrime } : {}),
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

/**
 * Format a concise single-line footer notice from a parsed snapshot manifest.
 */
export function formatSnapshotManifestNotice(
  manifest: SnapshotManifest,
): string {
  const dateLabel = formatManifestDate(manifest.builtAtUtc);
  const coverage = manifest.coverageNote
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.]+$/, "");
  const stations = manifest.stations.toLocaleString("en-GB");
  const hexes = manifest.hexes.toLocaleString("en-GB");
  const stationUnit = manifest.stations === 1 ? "station" : "stations";
  const hexUnit = manifest.hexes === 1 ? "hex" : "hexes";
  return `Live snapshot (${dateLabel}): ${coverage} \u00b7 ${stations} ${stationUnit}, ${hexes} ${hexUnit}.`;
}

async function fetchBinaryAsset(
  url: string,
  fetchImpl: typeof fetch,
): Promise<Uint8Array> {
  const response = await fetchImpl(url);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch snapshot asset ${url} (HTTP ${response.status}).`,
    );
  }
  return new Uint8Array(await response.arrayBuffer());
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

async function fetchOptionalCycles(
  url: string,
  fetchImpl: typeof fetch,
): Promise<{ bytes: Uint8Array; snapshot: H3WalkSnapshot } | undefined> {
  // Missing or malformed cycling access tables degrade gracefully to walk-only.
  try {
    const bytes = await fetchBinaryAsset(url, fetchImpl);
    const snapshot = parseH3WalksBinary(bytes);
    return { bytes, snapshot };
  } catch {
    return undefined;
  }
}

async function fetchBinaryAssetWithTimeout(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<Uint8Array> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new Error(
          `Timed out fetching snapshot asset ${url} after ${timeoutMs} ms.`,
        ),
      );
    }, Math.max(0, timeoutMs));
  });

  const fetchPromise = (async () => {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(
        `Failed to fetch snapshot asset ${url} (HTTP ${response.status}).`,
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  })();
  // Suppress unhandled rejections if fetch or body reading fails after timeout.
  fetchPromise.catch(() => {});

  try {
    return await Promise.race([fetchPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function fetchOptionalCrime(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number = DEFAULT_OPTIONAL_CRIME_TIMEOUT_MS,
): Promise<CrimeSnapshot | undefined> {
  // Missing, malformed, or stalled crime tables must never block core snapshots.
  try {
    const bytes = await fetchBinaryAssetWithTimeout(url, fetchImpl, timeoutMs);
    return parseCrimeBinary(bytes);
  } catch {
    return undefined;
  }
}

/**
 * Load and validate the four binary snapshot files (v1 timetable/delays/walks,
 * v1, v2, or v3 rents), optional manifest.json, optional h3_cycles.bin, and
 * optional crime.bin from an R2 base URL.
 */
export async function loadRemoteSnapshots(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  options?: LoadRemoteSnapshotsOptions,
): Promise<RemoteSnapshotBundle> {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const optionalCrimeTimeoutMs =
    options?.optionalCrimeTimeoutMs ?? DEFAULT_OPTIONAL_CRIME_TIMEOUT_MS;
  const manifestPromise = fetchOptionalManifest(
    `${trimmed}/manifest.json`,
    fetchImpl,
  );
  const cyclesPromise = manifestPromise.then((manifest) =>
    manifest?.hasCycles === true
      ? fetchOptionalCycles(`${trimmed}/h3_cycles.bin`, fetchImpl)
      : undefined,
  );
  const crimePromise = manifestPromise.then((manifest) =>
    manifest?.hasCrime === true
      ? fetchOptionalCrime(
          `${trimmed}/crime.bin`,
          fetchImpl,
          optionalCrimeTimeoutMs,
        )
      : undefined,
  );
  const [
    timetableBytes,
    delaysBytes,
    walksBytes,
    rentsBytes,
    manifest,
    cyclesResult,
    crime,
  ] = await Promise.all([
    fetchBinaryAsset(`${trimmed}/timetable.bin`, fetchImpl),
    fetchBinaryAsset(`${trimmed}/delays.bin`, fetchImpl),
    fetchBinaryAsset(`${trimmed}/h3_walks.bin`, fetchImpl),
    fetchBinaryAsset(`${trimmed}/rents.bin`, fetchImpl),
    manifestPromise,
    cyclesPromise,
    crimePromise,
  ]);

  const timetable = parseTimetableHeader(timetableBytes);
  const delays = parseDelaysHeader(delaysBytes);
  const walks = parseH3WalksBinary(walksBytes);
  const rents = parseRentsBinary(rentsBytes);

  return {
    timetableBytes,
    delaysBytes,
    walksBytes,
    rentsBytes,
    ...(cyclesResult ? { cyclesBytes: cyclesResult.bytes } : {}),
    timetable,
    delays,
    walks,
    ...(cyclesResult ? { cycles: cyclesResult.snapshot } : {}),
    rents,
    ...(crime ? { crime } : {}),
    ...(manifest ? { manifest } : {}),
  };
}

/**
 * Load and validate the optional combined rail+bus timetable and walk binaries
 * (timetable_buses.bin and h3_walks_buses.bin) in parallel.
 */
export async function loadRemoteBusSnapshots(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RemoteBusSnapshotBundle> {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const [timetableBytes, walksBytes] = await Promise.all([
    fetchBinaryAsset(`${trimmed}/timetable_buses.bin`, fetchImpl),
    fetchBinaryAsset(`${trimmed}/h3_walks_buses.bin`, fetchImpl),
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
