export type SnapshotMagic = "LCMT" | "LCMD" | "LCMW" | "LCMR";

export const SNAPSHOT_HEADER_BYTES = 16;
export const SNAPSHOT_FORMAT_VERSION = 1;
export const LCMW_RECORD_BYTES = 16;
export const LCMR_RECORD_BYTES = 16;

export interface SnapshotHeader {
  readonly magic: SnapshotMagic;
  readonly version: number;
  readonly flags: number;
  readonly recordCount: number;
  readonly reserved: number;
}

export interface H3WalkRecord {
  readonly h3Index: string;
  readonly stopIdx: number;
  readonly walkSecs: number;
}

export interface H3WalkSnapshot {
  readonly header: SnapshotHeader;
  readonly records: readonly H3WalkRecord[];
}

export interface RentRecord {
  readonly h3Index: string;
  readonly medianRentGbp: number;
  readonly medianPriceKGbp: number;
  readonly rentBandCode: number;
}

export interface RentSnapshot {
  readonly header: SnapshotHeader;
  readonly records: readonly RentRecord[];
}

export interface RemoteSnapshotBundle {
  readonly timetableBytes: Uint8Array;
  readonly delaysBytes: Uint8Array;
  readonly walksBytes: Uint8Array;
  readonly rentsBytes: Uint8Array;
  readonly walks: H3WalkSnapshot;
  readonly rents: RentSnapshot;
}

const VALID_MAGICS = new Set<SnapshotMagic>(["LCMT", "LCMD", "LCMW", "LCMR"]);

function decodeMagic(bytes: Uint8Array): string {
  return String.fromCharCode(
    bytes[0] ?? 0,
    bytes[1] ?? 0,
    bytes[2] ?? 0,
    bytes[3] ?? 0,
  );
}

function formatH3Index(value: bigint): string {
  return value.toString(16).padStart(15, "0");
}

function parseH3IndexToBigInt(h3Index: string): bigint {
  return BigInt(`0x${h3Index}`);
}

/**
 * Parse and validate the 16-byte v1 binary snapshot header.
 */
export function parseSnapshotHeader(
  buffer: ArrayBuffer | Uint8Array,
  expectedMagic?: SnapshotMagic,
): SnapshotHeader {
  const bytes =
    buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < SNAPSHOT_HEADER_BYTES) {
    throw new Error(
      `Snapshot buffer too short: expected at least ${SNAPSHOT_HEADER_BYTES} bytes, got ${bytes.byteLength}.`,
    );
  }

  const magicStr = decodeMagic(bytes);
  if (!VALID_MAGICS.has(magicStr as SnapshotMagic)) {
    throw new Error(`Unsupported snapshot magic header: "${magicStr}".`);
  }
  const magic = magicStr as SnapshotMagic;

  if (expectedMagic !== undefined && magic !== expectedMagic) {
    throw new Error(
      `Snapshot magic mismatch: expected "${expectedMagic}", got "${magic}".`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (version !== SNAPSHOT_FORMAT_VERSION) {
    throw new Error(
      `Unsupported ${magic} snapshot version: expected ${SNAPSHOT_FORMAT_VERSION}, got ${version}.`,
    );
  }

  const flags = view.getUint16(6, true);
  const recordCount = view.getUint32(8, true);
  const reserved = view.getUint32(12, true);

  return { magic, version, flags, recordCount, reserved };
}

/**
 * Parse an LCMW (h3_walks.bin) v1 binary snapshot into typed walk records.
 */
export function parseH3WalksBinary(
  buffer: ArrayBuffer | Uint8Array,
): H3WalkSnapshot {
  const bytes =
    buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const header = parseSnapshotHeader(bytes, "LCMW");
  const expectedLength =
    SNAPSHOT_HEADER_BYTES + header.recordCount * LCMW_RECORD_BYTES;

  if (bytes.byteLength < expectedLength) {
    throw new Error(
      `LCMW payload truncated: expected ${expectedLength} bytes for ${header.recordCount} records, got ${bytes.byteLength}.`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const records: H3WalkRecord[] = [];
  for (let i = 0; i < header.recordCount; i += 1) {
    const offset = SNAPSHOT_HEADER_BYTES + i * LCMW_RECORD_BYTES;
    const h3BigInt = view.getBigUint64(offset, true);
    const stopIdx = view.getUint32(offset + 8, true);
    const walkSecs = view.getUint16(offset + 12, true);
    records.push({
      h3Index: formatH3Index(h3BigInt),
      stopIdx,
      walkSecs,
    });
  }

  return { header, records };
}

/**
 * Parse an LCMR (rents.bin) v1 binary snapshot into typed rent/price records.
 */
export function parseRentsBinary(
  buffer: ArrayBuffer | Uint8Array,
): RentSnapshot {
  const bytes =
    buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const header = parseSnapshotHeader(bytes, "LCMR");
  const expectedLength =
    SNAPSHOT_HEADER_BYTES + header.recordCount * LCMR_RECORD_BYTES;

  if (bytes.byteLength < expectedLength) {
    throw new Error(
      `LCMR payload truncated: expected ${expectedLength} bytes for ${header.recordCount} records, got ${bytes.byteLength}.`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const records: RentRecord[] = [];
  for (let i = 0; i < header.recordCount; i += 1) {
    const offset = SNAPSHOT_HEADER_BYTES + i * LCMR_RECORD_BYTES;
    const h3BigInt = view.getBigUint64(offset, true);
    const medianRentGbp = view.getUint16(offset + 8, true);
    const medianPriceKGbp = view.getUint16(offset + 10, true);
    const rentBandCode = view.getUint8(offset + 12);
    records.push({
      h3Index: formatH3Index(h3BigInt),
      medianRentGbp,
      medianPriceKGbp,
      rentBandCode,
    });
  }

  return { header, records };
}

function writeHeader(
  view: DataView,
  bytes: Uint8Array,
  magic: SnapshotMagic,
  recordCount: number,
  flags = 0,
): void {
  for (let i = 0; i < 4; i += 1) {
    bytes[i] = magic.charCodeAt(i);
  }
  view.setUint16(4, SNAPSHOT_FORMAT_VERSION, true);
  view.setUint16(6, flags, true);
  view.setUint32(8, recordCount, true);
  view.setUint32(12, 0, true);
}

/**
 * Encode walk records into an LCMW v1 binary buffer.
 */
export function encodeH3WalksBinary(
  records: readonly H3WalkRecord[],
  flags = 0,
): Uint8Array {
  const buffer = new ArrayBuffer(
    SNAPSHOT_HEADER_BYTES + records.length * LCMW_RECORD_BYTES,
  );
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  writeHeader(view, bytes, "LCMW", records.length, flags);

  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (!record) {
      continue;
    }
    const offset = SNAPSHOT_HEADER_BYTES + i * LCMW_RECORD_BYTES;
    view.setBigUint64(offset, parseH3IndexToBigInt(record.h3Index), true);
    view.setUint32(offset + 8, record.stopIdx, true);
    view.setUint16(offset + 12, record.walkSecs, true);
    view.setUint16(offset + 14, 0, true);
  }

  return bytes;
}

/**
 * Encode rent/price records into an LCMR v1 binary buffer.
 */
export function encodeRentsBinary(
  records: readonly RentRecord[],
  flags = 0,
): Uint8Array {
  const buffer = new ArrayBuffer(
    SNAPSHOT_HEADER_BYTES + records.length * LCMR_RECORD_BYTES,
  );
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  writeHeader(view, bytes, "LCMR", records.length, flags);

  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (!record) {
      continue;
    }
    const offset = SNAPSHOT_HEADER_BYTES + i * LCMR_RECORD_BYTES;
    view.setBigUint64(offset, parseH3IndexToBigInt(record.h3Index), true);
    view.setUint16(offset + 8, record.medianRentGbp, true);
    view.setUint16(offset + 10, record.medianPriceKGbp, true);
    view.setUint8(offset + 12, record.rentBandCode);
  }

  return bytes;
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

/**
 * Load and validate the four v1 binary snapshot files from an R2 base URL.
 */
export async function loadRemoteSnapshots(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RemoteSnapshotBundle> {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const [timetableBytes, delaysBytes, walksBytes, rentsBytes] =
    await Promise.all([
      fetchBinaryAsset(`${trimmed}/timetable.bin`, fetchImpl),
      fetchBinaryAsset(`${trimmed}/delays.bin`, fetchImpl),
      fetchBinaryAsset(`${trimmed}/h3_walks.bin`, fetchImpl),
      fetchBinaryAsset(`${trimmed}/rents.bin`, fetchImpl),
    ]);

  parseSnapshotHeader(timetableBytes, "LCMT");
  parseSnapshotHeader(delaysBytes, "LCMD");
  const walks = parseH3WalksBinary(walksBytes);
  const rents = parseRentsBinary(rentsBytes);

  return {
    timetableBytes,
    delaysBytes,
    walksBytes,
    rentsBytes,
    walks,
    rents,
  };
}
