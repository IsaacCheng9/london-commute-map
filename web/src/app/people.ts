/**
 * Read who lives near each area, from the 2021 Census. The file ships with the
 * site, because its figures stay the same until the next census.
 */
import peopleUrl from "./people.bin?url";

/** Follow the figures in etl's people.py, in percent except for the age. */
export const PEOPLE_KEYS = [
  "under15",
  "twenties",
  "thirtiesForties",
  "over65",
  "medianAge",
  "children",
  "privateRent",
] as const;

export type PeopleKey = (typeof PEOPLE_KEYS)[number];

export interface PeopleFigure {
  readonly value: number;
  /** At least this percentage of the map's areas with a figure have a lower one. */
  readonly moreThanPct: number;
}

/**
 * Figures for one area, without any that rest on too few people. Describe them
 * as nearby, because a quiet area borrows people from its neighbours.
 */
export type PeopleNearby = Readonly<Partial<Record<PeopleKey, PeopleFigure>>>;
export type PeopleLookup = (h3Index: string) => PeopleNearby;

const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;
const FORMAT_VERSION = 1;
const FORMAT_FLAGS = 0;
const NUM_FIGURES = PEOPLE_KEYS.length;
const NUM_TENTHS = 9;
const TENTHS_OFFSET = 20;
const HEADER_SIZE = TENTHS_OFFSET + NUM_FIGURES * NUM_TENTHS;
const MISSING_VALUE = 0xff;
const MAX_VALUE = 100;
const MAX_AREA_KEY = 0xfffffffff;
const MAX_UINT32 = 0xffffffff;
const RES9_H3_PATTERN = /^89[0-9a-f]{9}ffff$/i;

/** Parse an LCMO v1 `people.bin` buffer into a compact binary-search lookup. */
export function parsePeopleBin(input: ArrayBuffer | Uint8Array): PeopleLookup {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < HEADER_SIZE) {
    throw new Error("Truncated people.bin header");
  }
  if (
    bytes[0] !== 0x4c ||
    bytes[1] !== 0x43 ||
    bytes[2] !== 0x4d ||
    bytes[3] !== 0x4f
  ) {
    throw new Error("Invalid people.bin magic");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (version !== FORMAT_VERSION) {
    throw new Error(`Unsupported people.bin version: ${version}`);
  }
  const flags = view.getUint16(6, true);
  if (flags !== FORMAT_FLAGS) {
    throw new Error(`Unsupported people.bin flags: ${flags}`);
  }

  const numAreas = view.getUint32(8, true);
  const baseKeyLo = view.getUint32(12, true);
  const baseKeyHi = view.getUint32(16, true);
  if (baseKeyHi > 0x0f) {
    throw new Error("people.bin base key exceeds 36-bit range");
  }
  const baseKey = baseKeyHi * 0x100000000 + baseKeyLo;
  if (numAreas === 0 && baseKey !== 0) {
    throw new Error("Empty people.bin must have zero base key");
  }

  const minBytes =
    HEADER_SIZE + (numAreas > 0 ? numAreas - 1 : 0) + NUM_FIGURES * numAreas;
  if (bytes.byteLength < minBytes) {
    throw new Error("Truncated people.bin payload");
  }

  const tenths = bytes.slice(TENTHS_OFFSET, HEADER_SIZE);
  for (let i = 0; i < tenths.length; i++) {
    if (tenths[i]! > MAX_VALUE) {
      throw new Error(`Invalid people.bin tenth value: ${tenths[i]}`);
    }
  }

  // Store offsets from baseKey in u32 (London spans 25 bits), widening to f64
  // if a dataset spans more than 32 bits of the 36-bit H3 key space.
  let offsets: Uint32Array | Float64Array = new Uint32Array(numAreas);
  let offset = HEADER_SIZE;
  let delta = 0;
  const maxDelta = MAX_AREA_KEY - baseKey;
  for (let i = 1; i < numAreas; i++) {
    let gap = 0;
    let factor = 1;
    for (let byteIndex = 0; ; byteIndex++) {
      if (offset >= bytes.byteLength) {
        throw new Error("Truncated people.bin area gaps");
      }
      const byte = bytes[offset++]!;
      if (byteIndex === 5 && byte > 0x01) {
        throw new Error("people.bin area gap overflows 36-bit key");
      }
      gap += (byte & 0x7f) * factor;
      if ((byte & 0x80) === 0) break;
      factor *= 128;
    }
    if (gap === 0) {
      throw new Error("people.bin area keys must be strictly ascending");
    }
    delta += gap;
    if (delta > maxDelta) {
      throw new Error("people.bin area key exceeds 36-bit range");
    }
    if (offsets instanceof Uint32Array && delta > MAX_UINT32) {
      const wide = new Float64Array(numAreas);
      wide.set(offsets.subarray(0, i));
      offsets = wide;
    }
    offsets[i] = delta;
  }

  const expectedValueBytes = NUM_FIGURES * numAreas;
  const remaining = bytes.byteLength - offset;
  if (remaining < expectedValueBytes) {
    throw new Error("Truncated people.bin figure columns");
  }
  if (remaining > expectedValueBytes) {
    throw new Error("Unexpected trailing bytes in people.bin");
  }

  // Copy only the 7 contiguous columns so the varint buffer can be collected.
  const values = bytes.slice(offset);
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    if (value > MAX_VALUE && value !== MISSING_VALUE) {
      throw new Error(`Invalid people.bin figure value: ${value}`);
    }
  }
  const maxOffset = numAreas > 0 ? offsets[numAreas - 1]! : 0;

  return (h3Index) => {
    if (numAreas === 0 || !RES9_H3_PATTERN.test(h3Index)) return {};
    const target = parseInt(h3Index.slice(2, 11), 16) - baseKey;
    if (target < 0 || target > maxOffset) return {};

    let lo = 0;
    let hi = numAreas - 1;
    let row = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const candidate = offsets[mid]!;
      if (candidate === target) {
        row = mid;
        break;
      }
      if (candidate < target) lo = mid + 1;
      else hi = mid - 1;
    }
    if (row < 0) return {};

    const result: Partial<Record<PeopleKey, PeopleFigure>> = {};
    for (let col = 0; col < NUM_FIGURES; col++) {
      const value = values[col * numAreas + row]!;
      if (value === MISSING_VALUE) continue;
      const tenthsBase = col * NUM_TENTHS;
      let lower = 0;
      for (let t = 0; t < NUM_TENTHS; t++) {
        if (tenths[tenthsBase + t]! < value) lower++;
      }
      result[PEOPLE_KEYS[col]!] = { value, moreThanPct: 10 * lower };
    }
    return result;
  };
}

/** Unpack a gzipped `people.bin` payload using the browser stream decoder. */
async function gunzip(bytes: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer> {
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }).pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

/** Download the figures, or throw so that it can be tried again. */
export async function loadPeople(): Promise<PeopleLookup> {
  const response = await fetch(peopleUrl);
  if (!response.ok) throw new Error(`people.bin failed: ${response.status}`);
  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const raw =
    bytes.byteLength >= 2 &&
    bytes[0] === GZIP_MAGIC_0 &&
    bytes[1] === GZIP_MAGIC_1
      ? await gunzip(bytes)
      : bytes;
  return parsePeopleBin(raw);
}
