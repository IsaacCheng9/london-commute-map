/**
 * Pure-TypeScript H3 utilities and main-thread hex geometry registry.
 *
 * Keeps h3-js out of the main-thread bundle while preserving exact bitfield
 * validation, WGS84 great-circle distance parity, and O(1) lookups for worker-
 * supplied hex centres and boundaries.
 */

const DEG_TO_RAD = Math.PI / 180;
/** H3's WGS84 mean earth radius in kilometres (matches EARTH_RADIUS_KM in H3). */
export const EARTH_RADIUS_KM = 6371.007180918475;

const H3_HEX_RE = /^0*[0-9a-fA-F]{1,16}$/;

// H3 pentagon base cells (12 of the 122 base cells).
const H3_PENTAGON_BASE_CELLS = new Uint8Array(122);
for (const cell of [4, 14, 24, 38, 49, 58, 63, 72, 83, 97, 107, 117]) {
  H3_PENTAGON_BASE_CELLS[cell] = 1;
}

export type DistanceUnit = "km" | "m" | "rads";

/**
 * Compute great-circle distance between two [lat, lng] coordinates in degrees
 * using the Haversine formula with H3's exact WGS84 mean earth radius.
 */
export function greatCircleDistance(
  from: readonly [number, number],
  to: readonly [number, number],
  unit: DistanceUnit = "km",
): number {
  const lat1 = from[0] * DEG_TO_RAD;
  const lat2 = to[0] * DEG_TO_RAD;
  const sinLat = Math.sin((lat2 - lat1) * 0.5);
  const sinLng = Math.sin((to[1] - from[1]) * DEG_TO_RAD * 0.5);
  const a =
    sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  const rads = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  if (unit === "rads") return rads;
  return unit === "m" ? rads * EARTH_RADIUS_KM * 1000 : rads * EARTH_RADIUS_KM;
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

function parseH3Halves(h3Index: string): readonly [number, number] | null {
  if (!H3_HEX_RE.test(h3Index)) return null;
  const normalized = h3Index.length > 16 ? h3Index.slice(-16) : h3Index;
  const len = normalized.length;
  if (len <= 8) {
    return [Number.parseInt(normalized, 16) >>> 0, 0];
  }
  const split = len - 8;
  const hi = Number.parseInt(normalized.slice(0, split), 16) >>> 0;
  const lo = Number.parseInt(normalized.slice(split), 16) >>> 0;
  return [lo, hi];
}

function readH3Digit(lo: number, hi: number, digitIndex: number): number {
  if (digitIndex <= 4) {
    return (hi >>> (13 - 3 * digitIndex)) & 7;
  }
  if (digitIndex === 5) {
    return ((hi & 1) << 2) | (lo >>> 30);
  }
  return (lo >>> (45 - 3 * digitIndex)) & 7;
}

/**
 * Return the resolution (0..15) of a valid H3 cell index, or -1 if invalid.
 * Matches h3-js getResolution() behaviour for all cell indices.
 */
export function getResolution(h3Index: string): number {
  if (typeof h3Index !== "string") return -1;
  const halves = parseH3Halves(h3Index);
  if (!halves) return -1;
  const [lo, hi] = halves;
  // Bit 63: reserved (0), bits 62..59: mode (1), bits 58..56: reserved (0).
  if (hi >>> 24 !== 0x08) return -1;
  const res = (hi >>> 20) & 0xf;
  const baseCell = (hi >>> 13) & 0x7f;
  if (baseCell > 121) return -1;
  const isPentagon = H3_PENTAGON_BASE_CELLS[baseCell] === 1;
  let foundNonZero = false;
  for (let d = 1; d <= 15; d++) {
    const digit = readH3Digit(lo, hi, d);
    if (d <= res) {
      if (digit === 7) return -1;
      if (isPentagon && !foundNonZero && digit !== 0) {
        if (digit === 1) return -1;
        foundNonZero = true;
      }
    } else if (digit !== 7) {
      return -1;
    }
  }
  return res;
}

/** Return whether an H3 hex string represents a valid H3 cell at any resolution. */
export function isValidCell(h3Index: string): boolean {
  return getResolution(h3Index) >= 0;
}

/** Return whether an H3 hex string represents a valid resolution-9 H3 cell. */
export function isValidRes9Cell(h3Index: string): boolean {
  return getResolution(h3Index) === 9;
}

export const HEX_VERTICES = 6;
export const HEX_CORNER_STRIDE = HEX_VERTICES * 2;
const BATCH_SHIFT = 0x100000;
const MAX_LAT_LNG_CACHE = 512;
// Conservative bounding box half-extents for a res-9 H3 hex (~200 m radius).
const SEARCH_LAT_PAD = 0.004;
const SEARCH_LNG_PAD = 0.007;
const EDGE_EPS_DEG = 1e-7;

export interface HexGeometryBatch {
  /**
   * H3 indices for this batch. Omitted when the batch aligns 1:1 with
   * IsochroneResponse.cells to avoid cloning 32k duplicate strings across
   * the worker boundary.
   */
  readonly h3Indexes?: readonly string[];
  /** True when the batch's H3 indices are strictly ascending lexicographically. */
  readonly sorted?: boolean;
  /** Packed [lat, lng] per hex (2 * count floats). */
  readonly centers: Float64Array;
  /** Packed [lng0, lat0, ..., lng5, lat5] per hex (12 * count floats). */
  readonly corners: Float64Array;
}

interface StoredGeometryBatch {
  readonly h3Indexes: readonly string[];
  readonly centers: Float64Array;
  readonly corners: Float64Array;
}

const sortedBatches: StoredGeometryBatch[] = [];
const unsortedBatches: StoredGeometryBatch[] = [];
const slotByH3 = new Map<string, number>();
const centerOnlyByH3 = new Map<string, readonly [number, number]>();
const latLngCellCache = new Map<string, string>();

function binarySearchH3(
  h3Indexes: readonly string[],
  target: string,
): number {
  let lo = 0;
  let hi = h3Indexes.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = h3Indexes[mid]!;
    if (val === target) return mid;
    if (val < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

function locateGeometry(
  h3Index: string,
): { readonly batch: StoredGeometryBatch; readonly idx: number } | undefined {
  for (let b = 0; b < sortedBatches.length; b++) {
    const batch = sortedBatches[b]!;
    const idx = binarySearchH3(batch.h3Indexes, h3Index);
    if (idx >= 0) return { batch, idx };
  }
  const slot = slotByH3.get(h3Index);
  if (slot !== undefined) {
    const batchIdx = Math.floor(slot / BATCH_SHIFT);
    const idx = slot - batchIdx * BATCH_SHIFT;
    return { batch: unsortedBatches[batchIdx]!, idx };
  }
  return undefined;
}

function sameH3List(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (
    a.length !== b.length ||
    a[0] !== b[0] ||
    a[a.length - 1] !== b[b.length - 1]
  ) {
    return false;
  }
  for (let i = 1; i < a.length - 1; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Register a worker-computed batch of hex centres and 6-vertex boundaries.
 * Sorted batches are stored directly for binary search with zero Map overhead.
 */
export function registerHexGeometry(
  batch: HexGeometryBatch,
  fallbackH3Indexes?: readonly string[],
): void {
  const h3Indexes = batch.h3Indexes ?? fallbackH3Indexes;
  if (!h3Indexes || h3Indexes.length === 0) return;
  if (
    batch.centers.length !== h3Indexes.length * 2 ||
    batch.corners.length !== h3Indexes.length * HEX_CORNER_STRIDE
  ) {
    return;
  }
  if (batch.sorted) {
    for (let b = 0; b < sortedBatches.length; b++) {
      if (sameH3List(sortedBatches[b]!.h3Indexes, h3Indexes)) {
        return;
      }
    }
    sortedBatches.push({
      h3Indexes,
      centers: batch.centers,
      corners: batch.corners,
    });
    return;
  }
  const count = h3Indexes.length;
  const batchIdx = unsortedBatches.length;
  let added = 0;
  for (let i = 0; i < count; i++) {
    const h3Index = h3Indexes[i]!;
    if (locateGeometry(h3Index)) continue;
    slotByH3.set(h3Index, batchIdx * BATCH_SHIFT + i);
    centerOnlyByH3.delete(h3Index);
    added += 1;
  }
  if (added > 0) {
    unsortedBatches.push({
      h3Indexes,
      centers: batch.centers,
      corners: batch.corners,
    });
  }
}

/** Register centres without boundaries (e.g. from cellsToLatLng RPC). */
export function registerHexCenters(
  h3Indexes: readonly string[],
  centers: Float64Array,
): void {
  if (centers.length !== h3Indexes.length * 2) return;
  for (let i = 0; i < h3Indexes.length; i++) {
    const h3Index = h3Indexes[i]!;
    if (locateGeometry(h3Index)) continue;
    centerOnlyByH3.set(h3Index, [centers[i * 2]!, centers[i * 2 + 1]!]);
  }
}

/** Return whether the registry holds geometry (centre + boundary) for an H3 cell. */
export function hasHexGeometry(h3Index: string): boolean {
  return locateGeometry(h3Index) !== undefined;
}

export interface H3TestFallback {
  readonly cellToLatLng: (h3Index: string) => [number, number];
  readonly cellToBoundary: (h3Index: string) => [number, number][];
  readonly latLngToCell: (lat: number, lng: number, res: number) => string;
}

const TEST_FALLBACK_KEY = "__lcmH3TestFallback__";

function getTestFallback(): H3TestFallback | undefined {
  if (import.meta.env.MODE !== "test") return undefined;
  return (
    globalThis as unknown as Record<string, H3TestFallback | undefined>
  )[TEST_FALLBACK_KEY];
}

/**
 * Install or clear a test-only h3-js fallback for unit tests that construct
 * synthetic hexes without running routerWorker. Never called in production.
 */
export function setH3TestFallbackForTests(
  fallback: H3TestFallback | null,
): void {
  if (import.meta.env.MODE !== "test") return;
  const root = globalThis as unknown as Record<
    string,
    H3TestFallback | undefined
  >;
  if (fallback) {
    root[TEST_FALLBACK_KEY] = fallback;
  } else {
    delete root[TEST_FALLBACK_KEY];
  }
}

/** Return [lat, lng] for a registered H3 cell, or undefined if unknown. */
export function tryGetHexCenter(
  h3Index: string,
): [number, number] | undefined {
  const hit = locateGeometry(h3Index);
  if (hit) {
    const { centers } = hit.batch;
    const off = hit.idx * 2;
    return [centers[off]!, centers[off + 1]!];
  }
  const only = centerOnlyByH3.get(h3Index);
  if (only) return [only[0], only[1]];
  const fallback = getTestFallback();
  return fallback && isValidCell(h3Index)
    ? fallback.cellToLatLng(h3Index)
    : undefined;
}

/** Return [lat, lng] for a registered H3 cell, throwing if not registered. */
export function getHexCenter(h3Index: string): [number, number] {
  const center = tryGetHexCenter(h3Index);
  if (!center) {
    throw new Error(`Missing hex centre for ${h3Index}.`);
  }
  return center;
}

/** Return the closed 7-point [lng, lat] boundary ring matching cellToBoundary(id, true). */
export function getHexBoundary(
  h3Index: string,
): [number, number][] | undefined {
  const hit = locateGeometry(h3Index);
  if (!hit) {
    const fallback = getTestFallback();
    return fallback && isValidCell(h3Index)
      ? fallback.cellToBoundary(h3Index)
      : undefined;
  }
  const { corners } = hit.batch;
  const off = hit.idx * HEX_CORNER_STRIDE;
  const lng0 = corners[off]!;
  const lat0 = corners[off + 1]!;
  return [
    [lng0, lat0],
    [corners[off + 2]!, corners[off + 3]!],
    [corners[off + 4]!, corners[off + 5]!],
    [corners[off + 6]!, corners[off + 7]!],
    [corners[off + 8]!, corners[off + 9]!],
    [corners[off + 10]!, corners[off + 11]!],
    [lng0, lat0],
  ];
}

function copyRing(
  corners: Float64Array,
  off: number,
  out: Float64Array,
  outOffset: number,
): void {
  for (let k = 0; k < HEX_CORNER_STRIDE; k++) {
    out[outOffset + k] = corners[off + k]!;
  }
  out[outOffset + HEX_CORNER_STRIDE] = corners[off]!;
  out[outOffset + HEX_CORNER_STRIDE + 1] = corners[off + 1]!;
}

/** Copy a closed 14-float [lng, lat] boundary ring into `out` at `outOffset`. */
export function writeHexRing(
  h3Index: string,
  out: Float64Array,
  outOffset: number,
): void {
  const hit = locateGeometry(h3Index);
  if (!hit) {
    const fallback = getTestFallback();
    if (fallback && isValidCell(h3Index)) {
      const ring = fallback.cellToBoundary(h3Index);
      for (let v = 0; v < HEX_VERTICES; v++) {
        const pt = ring[v < ring.length ? v : ring.length - 1]!;
        out[outOffset + v * 2] = pt[0];
        out[outOffset + v * 2 + 1] = pt[1];
      }
      out[outOffset + HEX_CORNER_STRIDE] = out[outOffset]!;
      out[outOffset + HEX_CORNER_STRIDE + 1] = out[outOffset + 1]!;
      return;
    }
    throw new Error(`Missing hex boundary for ${h3Index}.`);
  }
  copyRing(hit.batch.corners, hit.idx * HEX_CORNER_STRIDE, out, outOffset);
}

/**
 * Copy closed 14-float [lng, lat] rings for a list of hexes into `out`.
 * Uses a sequential cursor over sorted batches so initial 32k-hex loads avoid
 * repeated binary searches and Map lookups.
 */
export function writeHexRings(
  h3Indexes: readonly string[],
  out: Float64Array,
): void {
  const ringStride = HEX_CORNER_STRIDE + 2;
  const count = h3Indexes.length;
  // Fast cursor path when the batch matches the latest sorted batch in order.
  const latest = sortedBatches[sortedBatches.length - 1];
  if (latest && latest.h3Indexes.length === count && count > 0) {
    const srcIds = latest.h3Indexes;
    const srcCorners = latest.corners;
    let i = 0;
    for (; i < count && srcIds[i] === h3Indexes[i]; i++) {
      copyRing(srcCorners, i * HEX_CORNER_STRIDE, out, i * ringStride);
    }
    for (; i < count; i++) {
      writeHexRing(h3Indexes[i]!, out, i * ringStride);
    }
    return;
  }
  for (let i = 0; i < count; i++) {
    writeHexRing(h3Indexes[i]!, out, i * ringStride);
  }
}

function pointInHex(
  lng: number,
  lat: number,
  corners: Float64Array,
  off: number,
): boolean {
  let inside = false;
  for (let i = 0, j = HEX_VERTICES - 1; i < HEX_VERTICES; j = i++) {
    const xi = corners[off + i * 2]!;
    const yi = corners[off + i * 2 + 1]!;
    const xj = corners[off + j * 2]!;
    const yj = corners[off + j * 2 + 1]!;
    if (
      yi > lat !== yj > lat &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi
    ) {
      inside = !inside;
    }
  }
  return inside;
}

function pointNearHexEdge(
  lng: number,
  lat: number,
  corners: Float64Array,
  off: number,
): boolean {
  const epsSq = EDGE_EPS_DEG * EDGE_EPS_DEG;
  for (let i = 0, j = HEX_VERTICES - 1; i < HEX_VERTICES; j = i++) {
    const ax = corners[off + j * 2]!;
    const ay = corners[off + j * 2 + 1]!;
    const bx = corners[off + i * 2]!;
    const by = corners[off + i * 2 + 1]!;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t =
      lenSq > 0
        ? Math.max(0, Math.min(1, ((lng - ax) * dx + (lat - ay) * dy) / lenSq))
        : 0;
    const px = ax + t * dx - lng;
    const py = ay + t * dy - lat;
    if (px * px + py * py <= epsSq) return true;
  }
  return false;
}

function latLngCacheKey(lat: number, lng: number): string {
  return `${lat},${lng}`;
}

function registerLatLngCell(
  lat: number,
  lng: number,
  h3Index: string,
): void {
  const key = latLngCacheKey(lat, lng);
  if (latLngCellCache.size >= MAX_LAT_LNG_CACHE && !latLngCellCache.has(key)) {
    latLngCellCache.delete(latLngCellCache.keys().next().value!);
  }
  latLngCellCache.set(key, h3Index);
}

function getCachedLatLngCell(lat: number, lng: number): string | null {
  return latLngCellCache.get(latLngCacheKey(lat, lng)) ?? null;
}

/**
 * Find the registered H3 cell containing (lat, lng) using exact point-in-hex
 * polygon checks against worker-supplied boundaries. Returns null if the point
 * is outside every registered hex.
 */
export function findRegisteredHexAt(lat: number, lng: number): string | null {
  const cached = getCachedLatLngCell(lat, lng);
  if (cached && hasHexGeometry(cached)) {
    return cached;
  }
  let nearBest: string | null = null;
  let nearDistSq = Infinity;
  for (const list of [sortedBatches, unsortedBatches]) {
    for (let b = 0; b < list.length; b++) {
      const { h3Indexes, centers, corners } = list[b]!;
      const count = h3Indexes.length;
      for (let i = 0; i < count; i++) {
        const dLat = centers[i * 2]! - lat;
        if (dLat > SEARCH_LAT_PAD || dLat < -SEARCH_LAT_PAD) continue;
        const dLng = centers[i * 2 + 1]! - lng;
        if (dLng > SEARCH_LNG_PAD || dLng < -SEARCH_LNG_PAD) continue;
        const off = i * HEX_CORNER_STRIDE;
        if (pointInHex(lng, lat, corners, off)) {
          const hit = h3Indexes[i]!;
          registerLatLngCell(lat, lng, hit);
          return hit;
        }
        if (pointNearHexEdge(lng, lat, corners, off)) {
          const distSq = dLat * dLat + dLng * dLng;
          if (distSq < nearDistSq) {
            nearDistSq = distSq;
            nearBest = h3Indexes[i]!;
          }
        }
      }
    }
  }
  if (nearBest) {
    registerLatLngCell(lat, lng, nearBest);
    return nearBest;
  }
  const fallback = getTestFallback();
  return fallback ? fallback.latLngToCell(lat, lng, 9) : null;
}

/** Clear all registered hex geometry and caches (for isolated unit tests). */
export function resetHexRegistryForTests(): void {
  sortedBatches.length = 0;
  unsortedBatches.length = 0;
  slotByH3.clear();
  centerOnlyByH3.clear();
  latLngCellCache.clear();
}
