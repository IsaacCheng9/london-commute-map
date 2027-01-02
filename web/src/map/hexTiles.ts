export const HEX_TILES_PROTOCOL = "hexes";
export const HEX_TILES_URL = `${HEX_TILES_PROTOCOL}://{z}/{x}/{y}`;
/** Name MapLibre knows the areas by inside each hex tile. */
export const HEX_TILE_LAYER = "hexes";

export const FIT_LINE_PROTOCOL = "fit-line";
export const FIT_LINE_TILES_URL = `${FIT_LINE_PROTOCOL}://{z}/{x}/{y}`;
/** Name MapLibre knows the fit-line boundary by inside each outline tile. */
export const FIT_LINE_TILE_LAYER = "fit-line";

/** Numbers for each area: six corners as [lng, lat], and the first again. */
export const RING_LENGTH = 14;
/** Unique corners per hexagon in pre-projected Web Mercator [0, 1] space. */
const VERTICES = 6;
const MERCATOR_STRIDE = VERTICES * 2;
const BOUNDS_STRIDE = 4;
/** Almost twice as wide as any area, in Web Mercator world units. */
const AREA_WORLD = 0.01 / 360;
/** Quantisation scale for edge midpoint deduplication (~25 m at London). */
const MID_SCALE = 1e6;
const MID_STRIDE = 1e7;
/** Quantisation scale for stitching shared corners (~2.5 m at London). */
const VERT_SCALE = 1e7;
const VERT_STRIDE = 1e8;
const EXTENT = 8192;
/** Room for the outline round an area, which is under 2 pixels each side. */
const OUTLINE = 32;
/** Room past each tile edge so fit-line caps and joins are never clipped. */
const FIT_LINE_BUFFER = 64;

const MVT_CMD_MOVE_TO_1 = (1 << 3) | 1;
const MVT_CMD_CLOSE_PATH_1 = (1 << 3) | 7;
const MVT_GEOM_LINESTRING = 2;
const MVT_GEOM_POLYGON = 3;

/** Project longitude in degrees to Web Mercator X in [0, 1]. */
export function projectMercatorX(lng: number): number {
  return lng / 360 + 0.5;
}

/** Project latitude in degrees to Web Mercator Y in [0, 1]. */
export function projectMercatorY(lat: number): number {
  const sin = Math.sin((lat * Math.PI) / 180);
  const y = 0.5 - (0.25 * Math.log((1 + sin) / (1 - sin))) / Math.PI;
  return y < 0 ? 0 : y > 1 ? 1 : y;
}

function varintSize(v: number): number {
  const n = v >>> 0;
  if (n < 0x80) return 1;
  if (n < 0x4000) return 2;
  if (n < 0x200000) return 3;
  if (n < 0x10000000) return 4;
  return 5;
}

/** Growable byte buffer for encoding Mapbox Vector Tile v2 protobufs. */
class ByteWriter {
  buf: Uint8Array;
  pos = 0;

  constructor(initialCapacity: number) {
    this.buf = new Uint8Array(initialCapacity);
  }

  reset(): void {
    this.pos = 0;
  }

  ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.length) return;
    let next = this.buf.length || 1024;
    while (next < needed) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
  }

  writeByte(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v;
  }

  writeVarint(v: number): void {
    this.ensure(5);
    let n = v >>> 0;
    while (n > 0x7f) {
      this.buf[this.pos++] = (n & 0x7f) | 0x80;
      n >>>= 7;
    }
    this.buf[this.pos++] = n;
  }

  writeSVarint(v: number): void {
    this.writeVarint(((v << 1) ^ (v >> 31)) >>> 0);
  }

  writeBytes(src: Uint8Array, len: number): void {
    this.ensure(len);
    this.buf.set(src.subarray(0, len), this.pos);
    this.pos += len;
  }

  writeAscii(text: string): void {
    this.ensure(text.length);
    for (let i = 0; i < text.length; i++) {
      this.buf[this.pos++] = text.charCodeAt(i);
    }
  }
}

function writeLayerHeader(writer: ByteWriter, name: string): void {
  writer.reset();
  // Layer.version = 2 (field 15, varint).
  writer.writeByte(120);
  writer.writeByte(2);
  // Layer.name (field 1, length-delimited).
  writer.writeByte(10);
  writer.writeVarint(name.length);
  writer.writeAscii(name);
  // Layer.extent = 8192 (field 5, varint).
  writer.writeByte(40);
  writer.writeVarint(EXTENT);
}

function writeFeature(
  layerWriter: ByteWriter,
  geomWriter: ByteWriter,
  geomType: number,
  id?: number,
): void {
  const geomLen = geomWriter.pos;
  const idSize = id !== undefined ? 1 + varintSize(id) : 0;
  const featLen = idSize + 2 + 1 + varintSize(geomLen) + geomLen;
  // Layer.features (field 2, length-delimited).
  layerWriter.writeByte(18);
  layerWriter.writeVarint(featLen);
  if (id !== undefined) {
    // Feature.id (field 1, varint).
    layerWriter.writeByte(8);
    layerWriter.writeVarint(id);
  }
  // Feature.type (field 3, varint).
  layerWriter.writeByte(24);
  layerWriter.writeByte(geomType);
  // Feature.geometry (field 4, packed uint32).
  layerWriter.writeByte(34);
  layerWriter.writeVarint(geomLen);
  layerWriter.writeBytes(geomWriter.buf, geomLen);
}

function finishSingleLayerTile(layerWriter: ByteWriter): Uint8Array {
  const layerLen = layerWriter.pos;
  const headerLen = 1 + varintSize(layerLen);
  const out = new Uint8Array(headerLen + layerLen);
  let p = 0;
  // Tile.layers (field 3, length-delimited).
  out[p++] = 26;
  let n = layerLen >>> 0;
  while (n > 0x7f) {
    out[p++] = (n & 0x7f) | 0x80;
    n >>>= 7;
  }
  out[p++] = n;
  out.set(layerWriter.buf.subarray(0, layerLen), p);
  return out;
}

/**
 * Make map tiles of the areas and their fit-line boundary directly as Mapbox
 * Vector Tile v2 protobufs.
 *
 * Pre-projects hex corners to Web Mercator once on load, omits per-feature
 * string properties in favour of integer feature IDs, and serves the fit-line
 * outline as stitched vector tile polylines to avoid GeoJSON worker bloat.
 */
export class HexTiles {
  /** Each area's place in this list is its integer feature ID on the map. */
  private h3Indexes: string[] = [];
  /** Pre-projected CW Mercator corners: 6 vertices (12 floats) per hex. */
  private mercator = new Float64Array(0);
  /** Per-hex Mercator bounding boxes: [minX, maxX, minY, maxY] per hex. */
  private bounds = new Float64Array(0);
  /** Drawing order sorted by H3 index so overlapping outlines are stable. */
  private order: number[] = [];

  /** Stitched fit-line polylines stored flat as [x0, y0, x1, y1, ...]. */
  private outlineCoords = new Float64Array(0);
  /** Start/end float offsets in `outlineCoords` for each stitched polyline. */
  private outlineOffsets = new Uint32Array(0);
  /** Bounding boxes [minX, maxX, minY, maxY] for each stitched polyline. */
  private outlineBounds = new Float64Array(0);
  private outlineLoopCount = 0;

  /** Reusable scratch buffers to keep per-tile encoding allocation-free. */
  private readonly clipA = new Float64Array(24);
  private readonly clipB = new Float64Array(24);
  private readonly qPts = new Int32Array(24);
  private readonly runPts: number[] = [];
  private readonly layerWriter = new ByteWriter(8192);
  private readonly geomWriter = new ByteWriter(1024);

  /** Add areas after those already here, with `RING_LENGTH` numbers each. */
  add(h3Indexes: readonly string[], corners: Float64Array): void {
    const prevCount = this.h3Indexes.length;
    const addCount = h3Indexes.length;
    if (addCount === 0) return;
    const nextCount = prevCount + addCount;

    const nextMercator = new Float64Array(nextCount * MERCATOR_STRIDE);
    nextMercator.set(this.mercator);
    const nextBounds = new Float64Array(nextCount * BOUNDS_STRIDE);
    nextBounds.set(this.bounds);

    for (let i = 0; i < addCount; i++) {
      const src = i * RING_LENGTH;
      const dst = (prevCount + i) * MERCATOR_STRIDE;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;

      for (let v = 0; v < VERTICES; v++) {
        const x = projectMercatorX(corners[src + v * 2]!);
        const y = projectMercatorY(corners[src + v * 2 + 1]!);
        nextMercator[dst + v * 2] = x;
        nextMercator[dst + v * 2 + 1] = y;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }

      // Ensure positive signed area (clockwise in y-down tile coordinates) as
      // required for MVT v2 exterior polygon rings.
      const x0 = nextMercator[dst]!;
      const y0 = nextMercator[dst + 1]!;
      let area2 = 0;
      for (let v = 1; v < VERTICES - 1; v++) {
        const ax = nextMercator[dst + v * 2]! - x0;
        const ay = nextMercator[dst + v * 2 + 1]! - y0;
        const bx = nextMercator[dst + (v + 1) * 2]! - x0;
        const by = nextMercator[dst + (v + 1) * 2 + 1]! - y0;
        area2 += ax * by - bx * ay;
      }
      if (area2 < 0) {
        for (let a = 0, b = VERTICES - 1; a < b; a++, b--) {
          const ax = nextMercator[dst + a * 2]!;
          const ay = nextMercator[dst + a * 2 + 1]!;
          nextMercator[dst + a * 2] = nextMercator[dst + b * 2]!;
          nextMercator[dst + a * 2 + 1] = nextMercator[dst + b * 2 + 1]!;
          nextMercator[dst + b * 2] = ax;
          nextMercator[dst + b * 2 + 1] = ay;
        }
      }

      const bDst = (prevCount + i) * BOUNDS_STRIDE;
      nextBounds[bDst] = minX;
      nextBounds[bDst + 1] = maxX;
      nextBounds[bDst + 2] = minY;
      nextBounds[bDst + 3] = maxY;
    }

    this.mercator = nextMercator;
    this.bounds = nextBounds;
    this.h3Indexes = [...this.h3Indexes, ...h3Indexes];
    // Outlines overlap, so draw in the order of the map data, which is sorted.
    this.order = [...this.h3Indexes.keys()].sort((a, b) =>
      this.h3Indexes[a]! < this.h3Indexes[b]! ? -1 : 1,
    );
  }

  /** Make one hex polygon tile in Mapbox Vector Tile v2 format. */
  make(z: number, x: number, y: number): Uint8Array {
    if (this.order.length === 0) return new Uint8Array(0);

    const z2 = 2 ** z;
    const size = 1 / z2;
    // Reach past each edge by an area and its outline so nothing in sight is
    // cut short, matching MapLibre's quarter-tile buffer when zoomed in.
    const area = (AREA_WORLD / size) * EXTENT;
    const buffer = Math.min(area + OUTLINE, EXTENT / 4);
    const reach = buffer / EXTENT;
    const clipMinX = (x - reach) * size;
    const clipMaxX = (x + 1 + reach) * size;
    const clipMinY = (y - reach) * size;
    const clipMaxY = (y + 1 + reach) * size;

    const layerWriter = this.layerWriter;
    const geomWriter = this.geomWriter;
    writeLayerHeader(layerWriter, HEX_TILE_LAYER);
    let featureCount = 0;

    for (let k = 0; k < this.order.length; k++) {
      const id = this.order[k]!;
      const bOff = id * BOUNDS_STRIDE;
      const minX = this.bounds[bOff]!;
      const maxX = this.bounds[bOff + 1]!;
      const minY = this.bounds[bOff + 2]!;
      const maxY = this.bounds[bOff + 3]!;
      if (
        maxX < clipMinX ||
        minX > clipMaxX ||
        maxY < clipMinY ||
        minY > clipMaxY
      ) {
        continue;
      }

      let src: Float64Array;
      let srcOff: number;
      let count: number;
      if (
        minX >= clipMinX &&
        maxX <= clipMaxX &&
        minY >= clipMinY &&
        maxY <= clipMaxY
      ) {
        src = this.mercator;
        srcOff = id * MERCATOR_STRIDE;
        count = VERTICES;
      } else {
        count = this.clipPolygon(
          id * MERCATOR_STRIDE,
          clipMinX,
          clipMaxX,
          clipMinY,
          clipMaxY,
        );
        if (count < 3) continue;
        src = this.clipB;
        srcOff = 0;
      }

      const qCount = this.quantizeRing(src, srcOff, count, z2, x, y);
      if (qCount < 3) continue;

      geomWriter.reset();
      geomWriter.writeByte(MVT_CMD_MOVE_TO_1);
      let cx = this.qPts[0]!;
      let cy = this.qPts[1]!;
      geomWriter.writeSVarint(cx);
      geomWriter.writeSVarint(cy);
      geomWriter.writeVarint(((qCount - 1) << 3) | 2);
      for (let i = 1; i < qCount; i++) {
        const px = this.qPts[i * 2]!;
        const py = this.qPts[i * 2 + 1]!;
        geomWriter.writeSVarint(px - cx);
        geomWriter.writeSVarint(py - cy);
        cx = px;
        cy = py;
      }
      geomWriter.writeByte(MVT_CMD_CLOSE_PATH_1);

      writeFeature(layerWriter, geomWriter, MVT_GEOM_POLYGON, id);
      featureCount++;
    }

    if (featureCount === 0) return new Uint8Array(0);
    return finishSingleLayerTile(layerWriter);
  }

  /**
   * Compute and store stitched Mercator boundary polylines around `ids`.
   *
   * Any edge shared by two outlined areas cancels out, leaving only the outer
   * perimeter and hole boundaries, which are stitched into continuous chains.
   */
  setOutline(ids: ArrayLike<number>): void {
    const count = ids.length;
    if (count === 0) {
      this.outlineCoords = new Float64Array(0);
      this.outlineOffsets = new Uint32Array(0);
      this.outlineBounds = new Float64Array(0);
      this.outlineLoopCount = 0;
      return;
    }

    const maxId = this.h3Indexes.length;
    const sides = new Map<number, number>();
    for (let k = 0; k < count; k++) {
      const id = ids[k]!;
      if (id < 0 || id >= maxId) continue;
      const base = id * MERCATOR_STRIDE;
      for (let e = 0; e < VERTICES; e++) {
        const next = e === VERTICES - 1 ? 0 : e + 1;
        const x0 = this.mercator[base + e * 2]!;
        const y0 = this.mercator[base + e * 2 + 1]!;
        const x1 = this.mercator[base + next * 2]!;
        const y1 = this.mercator[base + next * 2 + 1]!;
        // Identify each shared side by its rounded midpoint in Mercator.
        const mx = Math.round((x0 + x1) * 0.5 * MID_SCALE);
        const my = Math.round((y0 + y1) * 0.5 * MID_SCALE);
        const key = mx * MID_STRIDE + my;
        if (!sides.delete(key)) {
          sides.set(key, (id << 3) | e);
        }
      }
    }

    const edgeCount = sides.size;
    if (edgeCount === 0) {
      this.outlineCoords = new Float64Array(0);
      this.outlineOffsets = new Uint32Array(0);
      this.outlineBounds = new Float64Array(0);
      this.outlineLoopCount = 0;
      return;
    }

    const edgeRefs = new Uint32Array(edgeCount);
    const nextEdge = new Int32Array(edgeCount);
    const startMap = new Map<number, number>();
    let idx = 0;
    for (const ref of sides.values()) {
      edgeRefs[idx] = ref;
      const id = ref >>> 3;
      const e = ref & 7;
      const base = id * MERCATOR_STRIDE + e * 2;
      const x0 = this.mercator[base]!;
      const y0 = this.mercator[base + 1]!;
      const vk =
        Math.round(x0 * VERT_SCALE) * VERT_STRIDE + Math.round(y0 * VERT_SCALE);
      nextEdge[idx] = startMap.get(vk) ?? -1;
      startMap.set(vk, idx);
      idx++;
    }

    const used = new Uint8Array(edgeCount);
    // Worst case: every edge is its own 2-point chain (4 floats per edge).
    const coords = new Float64Array(edgeCount * 4);
    const offsets: number[] = [];
    const bounds: number[] = [];
    let coordPos = 0;

    for (let start = 0; start < edgeCount; start++) {
      if (used[start]) continue;
      offsets.push(coordPos);

      const firstRef = edgeRefs[start]!;
      const firstBase = (firstRef >>> 3) * MERCATOR_STRIDE + (firstRef & 7) * 2;
      const sx = this.mercator[firstBase]!;
      const sy = this.mercator[firstBase + 1]!;
      coords[coordPos++] = sx;
      coords[coordPos++] = sy;
      let minX = sx;
      let maxX = sx;
      let minY = sy;
      let maxY = sy;

      let cur = start;
      while (cur !== -1) {
        used[cur] = 1;
        const ref = edgeRefs[cur]!;
        const id = ref >>> 3;
        const e = ref & 7;
        const nextV = e === VERTICES - 1 ? 0 : e + 1;
        const endBase = id * MERCATOR_STRIDE + nextV * 2;
        const ex = this.mercator[endBase]!;
        const ey = this.mercator[endBase + 1]!;
        coords[coordPos++] = ex;
        coords[coordPos++] = ey;
        if (ex < minX) minX = ex;
        if (ex > maxX) maxX = ex;
        if (ey < minY) minY = ey;
        if (ey > maxY) maxY = ey;

        const endVk =
          Math.round(ex * VERT_SCALE) * VERT_STRIDE +
          Math.round(ey * VERT_SCALE);
        let cand = startMap.get(endVk) ?? -1;
        while (cand !== -1 && used[cand]) {
          cand = nextEdge[cand]!;
        }
        if (cand !== -1) {
          startMap.set(endVk, nextEdge[cand]!);
        }
        cur = cand;
      }

      bounds.push(minX, maxX, minY, maxY);
    }

    offsets.push(coordPos);
    this.outlineCoords = coords.slice(0, coordPos);
    this.outlineOffsets = Uint32Array.from(offsets);
    this.outlineBounds = Float64Array.from(bounds);
    this.outlineLoopCount = bounds.length / BOUNDS_STRIDE;
  }

  /** Make one fit-line vector tile in Mapbox Vector Tile v2 format. */
  makeOutline(z: number, x: number, y: number): Uint8Array {
    if (this.outlineLoopCount === 0) return new Uint8Array(0);

    const z2 = 2 ** z;
    const size = 1 / z2;
    const reach = FIT_LINE_BUFFER / EXTENT;
    const clipMinX = (x - reach) * size;
    const clipMaxX = (x + 1 + reach) * size;
    const clipMinY = (y - reach) * size;
    const clipMaxY = (y + 1 + reach) * size;

    const geomWriter = this.geomWriter;
    geomWriter.reset();
    let cursorX = 0;
    let cursorY = 0;
    const runPts = this.runPts;

    const flushRun = (): void => {
      const len = runPts.length;
      if (len >= 4) {
        const x0 = runPts[0]!;
        const y0 = runPts[1]!;
        geomWriter.writeByte(MVT_CMD_MOVE_TO_1);
        geomWriter.writeSVarint(x0 - cursorX);
        geomWriter.writeSVarint(y0 - cursorY);
        cursorX = x0;
        cursorY = y0;
        const lineCount = len / 2 - 1;
        geomWriter.writeVarint((lineCount << 3) | 2);
        for (let i = 2; i < len; i += 2) {
          const px = runPts[i]!;
          const py = runPts[i + 1]!;
          geomWriter.writeSVarint(px - cursorX);
          geomWriter.writeSVarint(py - cursorY);
          cursorX = px;
          cursorY = py;
        }
      }
      runPts.length = 0;
    };

    const pushQuantized = (wx: number, wy: number): void => {
      const px = Math.round(EXTENT * (wx * z2 - x));
      const py = Math.round(EXTENT * (wy * z2 - y));
      const len = runPts.length;
      if (len >= 2 && runPts[len - 2] === px && runPts[len - 1] === py) {
        return;
      }
      runPts.push(px, py);
    };

    for (let loop = 0; loop < this.outlineLoopCount; loop++) {
      const bOff = loop * BOUNDS_STRIDE;
      if (
        this.outlineBounds[bOff + 1]! < clipMinX ||
        this.outlineBounds[bOff]! > clipMaxX ||
        this.outlineBounds[bOff + 3]! < clipMinY ||
        this.outlineBounds[bOff + 2]! > clipMaxY
      ) {
        continue;
      }

      const start = this.outlineOffsets[loop]!;
      const end = this.outlineOffsets[loop + 1]!;
      runPts.length = 0;

      for (let i = start; i + 2 < end; i += 2) {
        const ax = this.outlineCoords[i]!;
        const ay = this.outlineCoords[i + 1]!;
        const bx = this.outlineCoords[i + 2]!;
        const by = this.outlineCoords[i + 3]!;

        if (
          (ax < clipMinX && bx < clipMinX) ||
          (ax > clipMaxX && bx > clipMaxX) ||
          (ay < clipMinY && by < clipMinY) ||
          (ay > clipMaxY && by > clipMaxY)
        ) {
          if (runPts.length > 0) flushRun();
          continue;
        }

        if (
          ax >= clipMinX &&
          ax <= clipMaxX &&
          ay >= clipMinY &&
          ay <= clipMaxY &&
          bx >= clipMinX &&
          bx <= clipMaxX &&
          by >= clipMinY &&
          by <= clipMaxY
        ) {
          if (runPts.length === 0) pushQuantized(ax, ay);
          pushQuantized(bx, by);
          continue;
        }

        // Liang-Barsky clip of segment (a -> b) against the tile buffer box.
        const dx = bx - ax;
        const dy = by - ay;
        let t0 = 0;
        let t1 = 1;
        let inside = true;

        const clipEdge = (p: number, q: number): boolean => {
          if (p === 0) return q >= 0;
          const r = q / p;
          if (p < 0) {
            if (r > t1) return false;
            if (r > t0) t0 = r;
          } else {
            if (r < t0) return false;
            if (r < t1) t1 = r;
          }
          return true;
        };

        inside =
          clipEdge(-dx, ax - clipMinX) &&
          clipEdge(dx, clipMaxX - ax) &&
          clipEdge(-dy, ay - clipMinY) &&
          clipEdge(dy, clipMaxY - ay);

        if (!inside) {
          if (runPts.length > 0) flushRun();
          continue;
        }

        if (t0 > 0) {
          if (runPts.length > 0) flushRun();
          pushQuantized(ax + t0 * dx, ay + t0 * dy);
        } else if (runPts.length === 0) {
          pushQuantized(ax, ay);
        }

        pushQuantized(
          t1 < 1 ? ax + t1 * dx : bx,
          t1 < 1 ? ay + t1 * dy : by,
        );
        if (t1 < 1) flushRun();
      }

      if (runPts.length > 0) flushRun();
    }

    if (geomWriter.pos === 0) return new Uint8Array(0);

    const layerWriter = this.layerWriter;
    writeLayerHeader(layerWriter, FIT_LINE_TILE_LAYER);
    writeFeature(layerWriter, geomWriter, MVT_GEOM_LINESTRING);
    return finishSingleLayerTile(layerWriter);
  }

  /** Clip a convex 6-gon in `this.mercator` to the tile buffer rectangle. */
  private clipPolygon(
    srcOff: number,
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
  ): number {
    // Pass 1: x >= minX (mercator -> clipA).
    let n = clipHalfPlane(
      this.mercator,
      srcOff,
      VERTICES,
      this.clipA,
      0,
      minX,
      true,
    );
    if (n < 3) return 0;
    // Pass 2: x <= maxX (clipA -> clipB).
    n = clipHalfPlane(this.clipA, 0, n, this.clipB, 0, maxX, false);
    if (n < 3) return 0;
    // Pass 3: y >= minY (clipB -> clipA).
    n = clipHalfPlane(this.clipB, 0, n, this.clipA, 1, minY, true);
    if (n < 3) return 0;
    // Pass 4: y <= maxY (clipA -> clipB).
    return clipHalfPlane(this.clipA, 0, n, this.clipB, 1, maxY, false);
  }

  /** Quantise a clipped Mercator ring into `this.qPts`, enforcing CW winding. */
  private quantizeRing(
    src: Float64Array,
    srcOff: number,
    count: number,
    z2: number,
    tx: number,
    ty: number,
  ): number {
    const qPts = this.qPts;
    let qCount = 0;
    for (let i = 0; i < count; i++) {
      const px = Math.round(EXTENT * (src[srcOff + i * 2]! * z2 - tx));
      const py = Math.round(EXTENT * (src[srcOff + i * 2 + 1]! * z2 - ty));
      if (
        qCount > 0 &&
        qPts[(qCount - 1) * 2] === px &&
        qPts[(qCount - 1) * 2 + 1] === py
      ) {
        continue;
      }
      qPts[qCount * 2] = px;
      qPts[qCount * 2 + 1] = py;
      qCount++;
    }
    if (
      qCount > 1 &&
      qPts[(qCount - 1) * 2] === qPts[0] &&
      qPts[(qCount - 1) * 2 + 1] === qPts[1]
    ) {
      qCount--;
    }
    if (qCount < 3) return 0;

    // Verify positive signed area after integer rounding so MVT v2 winding holds.
    const x0 = qPts[0]!;
    const y0 = qPts[1]!;
    let area2 = 0;
    for (let i = 1; i < qCount - 1; i++) {
      const ax = qPts[i * 2]! - x0;
      const ay = qPts[i * 2 + 1]! - y0;
      const bx = qPts[(i + 1) * 2]! - x0;
      const by = qPts[(i + 1) * 2 + 1]! - y0;
      area2 += ax * by - bx * ay;
    }
    if (area2 === 0) return 0;
    if (area2 < 0) {
      for (let a = 1, b = qCount - 1; a < b; a++, b--) {
        const ax = qPts[a * 2]!;
        const ay = qPts[a * 2 + 1]!;
        qPts[a * 2] = qPts[b * 2]!;
        qPts[a * 2 + 1] = qPts[b * 2 + 1]!;
        qPts[b * 2] = ax;
        qPts[b * 2 + 1] = ay;
      }
    }
    return qCount;
  }
}

/** Sutherland-Hodgman clip against one axis-aligned half-plane. */
function clipHalfPlane(
  src: Float64Array,
  srcOff: number,
  count: number,
  dst: Float64Array,
  axis: 0 | 1,
  bound: number,
  keepGreater: boolean,
): number {
  let out = 0;
  let ax = src[srcOff + (count - 1) * 2]!;
  let ay = src[srcOff + (count - 1) * 2 + 1]!;
  let aVal = axis === 0 ? ax : ay;
  let aIn = keepGreater ? aVal >= bound : aVal <= bound;

  for (let i = 0; i < count; i++) {
    const bx = src[srcOff + i * 2]!;
    const by = src[srcOff + i * 2 + 1]!;
    const bVal = axis === 0 ? bx : by;
    const bIn = keepGreater ? bVal >= bound : bVal <= bound;

    if (aIn !== bIn) {
      const t = (bound - aVal) / (bVal - aVal);
      if (axis === 0) {
        dst[out++] = bound;
        dst[out++] = ay + (by - ay) * t;
      } else {
        dst[out++] = ax + (bx - ax) * t;
        dst[out++] = bound;
      }
    }
    if (bIn) {
      dst[out++] = bx;
      dst[out++] = by;
    }

    ax = bx;
    ay = by;
    aVal = bVal;
    aIn = bIn;
  }

  return out / 2;
}
